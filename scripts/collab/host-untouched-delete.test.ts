// The host's conditional ("untouched") delete, with real hosts and the real
// server: an agent's Undo may remove a file it created only while the host
// itself, right before committing the removal, finds it untouched (empty, no
// pending or stale suggestion, no comments, no companions, no unimported bytes
// on the working copy). Otherwise 409 "not-untouched" and nothing is removed.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ControlRoutes, type CreateThreadAtRangeResponse, type FileOpRequest, type FileOpResult, type ResolvedDoc } from "../../src/lib/collab/local-api";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { deleteSharedFileIfUntouched, SharedWriteError } from "../../src/lib/collab/shared-writes";
import { joinNotebook, resolvePath, shareNotebook, startPeer, until, type P2Peer } from "./support/p2-peers";
import { removeDataDir, startServerProcess } from "./support/server-process";

const ENV_KEYS = ["LIBERA_DATA_DIR", "LIBERA_COLLAB_HOST_URL", "LIBERA_COLLAB_HOST_TOKEN"] as const;

test("the host deletes a created file only while it is untouched", { timeout: 240_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "libera-untouched-delete-"));
  const dataDir = path.join(root, "bob-data");
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const server = await startServerProcess();
  const peers: P2Peer[] = [];
  try {
    const alice = await startPeer(root, "Alice", server);
    const bob = await startPeer(root, "Bob", server, { library: path.join(dataDir, "users", "admin") });
    peers.push(alice, bob);
    const projectId = await shareNotebook(alice, "Shared", { "notes.md": "Hello.\n" });
    const notebook = await joinNotebook(alice, bob, projectId, "editor");
    await resolvePath(bob, `${notebook}/notes.md`);
    process.env.LIBERA_DATA_DIR = dataDir;
    process.env.LIBERA_COLLAB_HOST_URL = bob.app.address.url;
    process.env.LIBERA_COLLAB_HOST_TOKEN = bob.app.address.token;
    invalidateSharedNotebookCache();

    const op = (peer: P2Peer, request: FileOpRequest) => peer.call<FileOpResult & { code?: string; message?: string; error?: { code?: string; message?: string } }>("POST", ControlRoutes.files(projectId), request);
    const codeOf = (body: { code?: string; error?: { code?: string } }) => body.code ?? body.error?.code;
    /** A file added to the manifest by `alice`, resolved on both hosts. */
    const create = async (name: string, content = ""): Promise<{ doc: ResolvedDoc; fileId: string }> => {
      const created = await op(alice, { op: "create-file", path: name, content });
      assert.equal(created.status < 300, true, JSON.stringify(created.body));
      const doc = await resolvePath(alice, `Shared/${name}`);
      await resolvePath(bob, `${notebook}/${name}`);
      return { doc, fileId: created.body.fileId! };
    };
    const untouchedDelete = (peer: P2Peer, name: string, made: { doc: ResolvedDoc; fileId: string }, overrides: Partial<FileOpRequest> = {}) =>
      op(peer, { op: "delete", path: name, expectedFileId: made.fileId, untouched: { docId: made.doc.docId }, ...overrides });
    const present = async (peer: P2Peer, liberaPath: string) => !!(await peer.call<ResolvedDoc | null>("GET", `${ControlRoutes.resolve}?path=${encodeURIComponent(liberaPath)}`)).body;
    const refused = (response: { status: number; body: { code?: string; error?: { code?: string; message?: string }; message?: string } }, pattern: RegExp) => {
      assert.equal(response.status, 409, JSON.stringify(response.body));
      assert.equal(codeOf(response.body), "not-untouched", JSON.stringify(response.body));
      assert.match(response.body.message ?? response.body.error?.message ?? "", pattern);
    };

    await t.test("an empty untouched file is removed for both peers, and the host says whether the server has it", async () => {
      const made = await create("empty.md");
      await until(async () => (await alice.call<{ text: string }>("GET", ControlRoutes.docText(made.doc.docId))).body.text === "", "empty text");
      const result = await untouchedDelete(alice, "empty.md", made);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(typeof result.body.acknowledged, "boolean");
      assert.equal(result.body.moves?.length, 1);
      await until(async () => !(await present(alice, "Shared/empty.md")) && !(await present(bob, `${notebook}/empty.md`)), "the file to leave both hosts");
    });

    await t.test("the Next helper deletes through the follower's host and reports the host's acknowledgement", async () => {
      const made = await create("helper.md");
      // Under load Bob's hub can lag the create; the host then fails closed ("cannot confirm"), which is a retryable answer.
      const outcome: { result?: Awaited<ReturnType<typeof deleteSharedFileIfUntouched>> } = {};
      await until(async () => {
        try {
          outcome.result = await deleteSharedFileIfUntouched(`${notebook}/helper.md`, { expectedFileId: made.fileId, docId: made.doc.docId });
          return true;
        } catch (error) {
          if (error instanceof SharedWriteError && error.code === "not-untouched" && /cannot confirm/.test(error.message)) return false;
          throw error;
        }
      }, "Bob's host to confirm the new file is untouched");
      const result = outcome.result;
      assert.ok(result);
      assert.equal(result.path, `${notebook}/helper.md`);
      assert.equal(typeof result.acknowledged, "boolean");
      assert.deepEqual(result.unfinished, []);
      await until(async () => !(await present(alice, "Shared/helper.md")) && !(await present(bob, `${notebook}/helper.md`)), "the file to leave both hosts");
    });

    await t.test("the helper surfaces a refusal as SharedWriteError(409, not-untouched) with the host's reason", async () => {
      const made = await create("busy.md", "Written.\n");
      await assert.rejects(
        deleteSharedFileIfUntouched(`${notebook}/busy.md`, { expectedFileId: made.fileId, docId: made.doc.docId }),
        (error: unknown) => error instanceof SharedWriteError && error.status === 409 && error.code === "not-untouched" && /text in it/.test(error.message) && !/Could not change/.test(error.message),
      );
      assert.ok(await present(alice, "Shared/busy.md"));
    });

    await t.test("a file with text is kept", async () => {
      const made = await create("text.md", "Words.\n");
      refused(await untouchedDelete(alice, "text.md", made), /text in it/);
      assert.ok(await present(alice, "Shared/text.md"));
    });

    await t.test("a suggestion created on this host a moment ago, not yet mirrored anywhere, keeps the file", async () => {
      const made = await create("pending.md");
      const suggested = await alice.call("POST", ControlRoutes.docSuggestions(made.doc.docId), { edits: [{ start: 0, end: 0, text: "Idea.\n" }] });
      assert.equal(suggested.status < 300, true, JSON.stringify(suggested.body));
      refused(await untouchedDelete(alice, "pending.md", made), /suggestion/);
      assert.ok(await present(alice, "Shared/pending.md"));
    });

    await t.test("a suggestion whose passage no longer matches (stale) keeps the file", async () => {
      const made = await create("stale.md");
      const suggested = await alice.call("POST", ControlRoutes.docSuggestions(made.doc.docId), { edits: [{ start: 0, end: 4, text: "x", before: "gone" }] });
      assert.equal(suggested.status < 300, true, JSON.stringify(suggested.body));
      refused(await untouchedDelete(alice, "stale.md", made), /suggestion/);
    });

    await t.test("a comment thread keeps the file", async () => {
      // A comment needs text to anchor to; the text is removed afterwards, which leaves the thread behind on an empty file.
      const made = await create("commented.md", "Words.\n");
      const commented = await alice.call<CreateThreadAtRangeResponse>("POST", ControlRoutes.threadsAtRange(made.doc.docId), { range: { start: 0, end: 5 }, body: "A note." });
      assert.equal(commented.status < 300, true, JSON.stringify(commented.body));
      const emptied = await alice.call("POST", ControlRoutes.docEdits(made.doc.docId), { edits: [{ start: 0, end: 7, text: "" }], provenance: { source: "external-file" } });
      assert.equal(emptied.status < 300, true, JSON.stringify(emptied.body));
      await until(async () => (await alice.call<{ text: string }>("GET", ControlRoutes.docText(made.doc.docId))).body.text === "", "the emptied text");
      // Until the host writes the empty text to the working copy, the copy still holds the old bytes and the check refuses for that reason instead.
      await until(() => statSync(path.join(alice.library, "Shared", "commented.md")).size === 0, "the working copy to follow");
      refused(await untouchedDelete(alice, "commented.md", made), /comments/);
      assert.ok(await present(alice, "Shared/commented.md"));
    });

    await t.test("a companion (ink) keeps the file", async () => {
      const made = await create("inked.md");
      const ink = await op(alice, { op: "write-blob", path: "_ink/inked.md/a.json", contentBase64: Buffer.from("{}").toString("base64"), createOnly: true, ownerFileId: made.fileId });
      assert.equal(ink.status < 300, true, JSON.stringify(ink.body));
      refused(await untouchedDelete(alice, "inked.md", made), /attached/);
      assert.ok(await present(alice, "Shared/inked.md"));
    });

    await t.test("bytes in the writer's working copy that were not imported yet keep the file; an emptied copy does not", async () => {
      const made = await create("finder.md");
      const onDisk = path.join(alice.library, "Shared", "finder.md");
      await until(() => existsSync(onDisk), "the working copy");
      // Written straight to disk: the scanner imports it only after its settle time, long after this check.
      writeFileSync(onDisk, "Typed in an editor.\n");
      refused(await untouchedDelete(alice, "finder.md", made), /disk/);
      assert.ok(await present(alice, "Shared/finder.md"));
      truncateSync(onDisk, 0);
      const result = await untouchedDelete(alice, "finder.md", made);
      assert.equal(result.status, 200, JSON.stringify(result.body));
    });

    await t.test("another file at the path is refused as a conflict", async () => {
      const made = await create("identity.md");
      const wrong = await untouchedDelete(alice, "identity.md", made, { expectedFileId: "not-the-file" });
      assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
      assert.ok(await present(alice, "Shared/identity.md"));
      const mismatched = await untouchedDelete(alice, "identity.md", made, { untouched: { docId: "not-the-doc" } });
      refused(mismatched, /not the file/);
      const unnamed = await op(alice, { op: "delete", path: "identity.md", untouched: { docId: made.doc.docId } });
      refused(unnamed, /identity/);
      assert.ok(await present(alice, "Shared/identity.md"));
    });
  } finally {
    for (const peer of peers) await peer.close().catch(() => undefined);
    await server.stop().catch(() => undefined);
    removeDataDir(server.dataDir);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    invalidateSharedNotebookCache();
    try { rmSync(root, { recursive: true, force: true }); } catch { /* left for the OS */ }
  }
});
