// The agent's shared create and undo from a sync-folder FOLLOWER: two Libera
// installations of one account (Bob, an editor of Alice's notebook) share a
// notebook folder through a sync client. Install 1 is the folder's writer;
// install 2 is a follower, and its Next side is the one the agent runs in.
//
// The sync client is played by this test: the two installations have
// separate library folders, and the test copies files from the writer's to the
// follower's when (and only when) it chooses. That holds "the working copy has
// not reached the follower's disk yet" deterministically, with no sleeps. The
// follower still learns the manifest and the documents from the server.
//
// What this proves for the F8 fix: whether a path is new or existing is
// decided by the host's manifest (sharedPathState), never by the follower's
// disk, which is behind (or, after a delete, ahead of) the manifest.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startControlApp, type ControlApp } from "../../electron/collab/control";
import type { SecretCodec } from "../../electron/collab/control/account";
import type { NotebookServiceImpl } from "../../electron/collab/notebooks/service";
import { RunSnapshots, undoRun } from "../../src/lib/agent/snapshots";
import { ALL_TOOLS, type ToolContext } from "../../src/lib/agent/tools";
import type { AgentEvent, AgentPermission } from "../../src/lib/agent/types";
import { ControlRoutes, type DocText, type FileListResponse, type HostStatus, type ResolvedDoc } from "../../src/lib/collab/local-api";
import type { SuggestionInfo } from "../../src/lib/collab/protocol/api";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { joinNotebook, resolvePath, shareNotebook, startPeer, until, type P2Peer } from "./support/p2-peers";
import { removeDataDir, startServerProcess } from "./support/server-process";

const ENV_KEYS = ["LIBERA_DATA_DIR", "LIBERA_COLLAB_HOST_URL", "LIBERA_COLLAB_HOST_TOKEN"] as const;
const MARKER = ".libera-shared.json";

const secrets: SecretCodec = {
  encrypt: async (plaintext) => `enc:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext) => Buffer.from(ciphertext.slice(4), "base64").toString(),
};

function tool(name: string) {
  const found = ALL_TOOLS.find((candidate) => candidate.name === name);
  assert.ok(found, name);
  return found;
}

function agentContext(permission: AgentPermission, notebook: string): { context: ToolContext; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  return {
    events,
    context: {
      permission, skills: [], loadedSkills: new Set(), skillState: new Map(), notebook, notebooks: [notebook],
      openFiles: new Set(), drafts: new Map(), fileState: new Map(), tasks: [],
      snapshots: new RunSnapshots(`run-${Math.random().toString(36).slice(2, 12)}`), changed: new Map(),
      maxResultChars: 40_000, signal: new AbortController().signal, emit: (event) => events.push(event), model: "test/p3b-agent-create-follower",
    },
  };
}

/** The sync client for one file: copies it from one library to the other. */
function deliver(from: string, to: string, notebook: string, relative: string): void {
  const target = path.join(to, notebook, ...relative.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(path.join(from, notebook, ...relative.split("/")), target);
}

const onDisk = (library: string, notebook: string, relative: string) => existsSync(path.join(library, notebook, ...relative.split("/")));

type Call = P2Peer["call"];

test("an editor's agent creates and undoes shared files from a sync-folder follower", { timeout: 300_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "libera-p3b-agent-follower-"));
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const server = await startServerProcess();
  const peers: P2Peer[] = [];
  let twin: ControlApp | null = null;
  try {
    const alice = await startPeer(root, "Alice", server);
    // Install 1 of Bob: the folder's writer (it joins, so it takes the lease).
    const writer = await startPeer(root, "Bob", server);
    peers.push(alice, writer);
    const projectId = await shareNotebook(alice, "Shared", { "notes.md": "Hello.\n" });
    const notebook = await joinNotebook(alice, writer, projectId, "editor");
    await resolvePath(writer, `${notebook}/notes.md`);
    assert.ok(existsSync(path.join(writer.library, notebook, MARKER)), "the writer's folder has the marker");

    // Install 2 of the same account: its library is where Libera's Next code
    // runs. The sync client has delivered the marker and the first file.
    const dataDir = path.join(root, "twin-data");
    const twinLibrary = path.join(dataDir, "users", "admin");
    mkdirSync(path.join(twinLibrary, notebook), { recursive: true });
    deliver(writer.library, twinLibrary, notebook, MARKER);
    deliver(writer.library, twinLibrary, notebook, "notes.md");
    twin = await startControlApp({
      collabDir: path.join(root, "twin-collab"),
      libraryRoot: twinLibrary,
      appVersion: "test",
      installationId: "inst_BobTwin_p3b",
      secrets,
      emit: () => undefined,
      logger: { warn() {}, error() {} },
      host: { compaction: false, hubIdleMs: 60_000, limits: { backoffBaseMs: 50, backoffMaxMs: 400 } },
    });
    const twinApp = twin;
    const authorization = `Bearer ${twinApp.address.token}`;
    const twinCall: Call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await fetch(`${twinApp.address.url}${route}`, { method, headers: { authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
    };
    const signedIn = await twinCall<HostStatus>("POST", ControlRoutes.signIn, { serverUrl: server.url, email: "bob@example.test", password: "correct horse battery" });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    await until(() => twinApp.runtime.status().projects.some((project) => project.projectId === projectId), "the twin to adopt the folder");
    const resolvedBy = async (call: Call, liberaPath: string) => (await call<ResolvedDoc | null>("GET", `${ControlRoutes.resolve}?path=${encodeURIComponent(liberaPath)}`)).body;
    await until(async () => !!(await resolvedBy(twinCall, `${notebook}/notes.md`)), "the twin to index the first document");
    assert.equal(twinApp.runtime.status().projects.find((project) => project.projectId === projectId)?.role, "editor");

    process.env.LIBERA_DATA_DIR = dataDir;
    process.env.LIBERA_COLLAB_HOST_URL = twinApp.address.url;
    process.env.LIBERA_COLLAB_HOST_TOKEN = twinApp.address.token;
    invalidateSharedNotebookCache();

    const entries = async (call: Call) => (await call<FileListResponse>("GET", ControlRoutes.fileEntries(projectId))).body.entries;
    const entriesAt = async (relative: string) => (await entries(writer.call)).filter((entry) => entry.path === relative);
    const overlay = async (docId: string) => (await writer.call<SuggestionInfo[]>("GET", ControlRoutes.docSuggestions(docId))).body;
    const pendingOf = async (docId: string) => (await overlay(docId)).filter((info) => info.status === "pending");
    const writerProject = () => (writer.app.runtime.notebooks as NotebookServiceImpl).project(projectId);

    await t.test("the second installation is a follower: its file operations go through the writer, and only the sync client brings files to its disk", async () => {
      const probe = await twinCall("POST", ControlRoutes.files(projectId), { op: "create-file", path: "probe.md", content: "" });
      assert.equal(probe.status, 200, JSON.stringify(probe.body));
      await until(() => onDisk(writer.library, notebook, "probe.md"), "the writer to write the follower's file");
      assert.equal(onDisk(twinLibrary, notebook, "probe.md"), false, "a follower never writes the working copy itself");
    });

    let plan: ResolvedDoc;
    const { context, events } = agentContext("notebook", notebook);
    await t.test("Write of a new path adds the file through the host before the working copy reaches the follower's disk", async () => {
      assert.equal(onDisk(twinLibrary, notebook, "plan.md"), false);
      const written = await tool("Write").run({ file_path: `${notebook}/plan.md`, content: "# Plan\n\nStep one.\n" }, context);
      assert.equal(written.isError, false, written.text);
      assert.match(written.text, /Added .*plan\.md to the shared notebook\. Its content is submitted as a suggestion, pending review \(1 suggestion/);
      assert.ok(events.some((event) => event.type === "file_changed" && event.created && event.shared && event.suggested));
      assert.equal(onDisk(twinLibrary, notebook, "plan.md"), false, "Next wrote nothing to the follower's disk");
      // The writer learns of the follower's create through the server.
      await until(async () => (await entriesAt("plan.md")).length === 1, "the writer's manifest to list plan.md");
      assert.equal((await entriesAt("plan.md")).length, 1, "one manifest entry");
      plan = await resolvePath(writer, `${notebook}/plan.md`);
      assert.equal((await writer.call<DocText>("GET", ControlRoutes.docText(plan.docId))).body.text, "", "empty until accepted");
      await until(async () => (await pendingOf(plan.docId)).length === 1, "one pending suggestion");
      const [pending] = await pendingOf(plan.docId);
      assert.deepEqual([pending.actor.kind, pending.createdBy.id, pending.replacement], ["ai", writer.account.id, "# Plan\n\nStep one.\n"]);
    });

    await t.test("Read-then-Write while the file has not arrived takes the existing-file flow, not a second create", async () => {
      assert.equal(onDisk(twinLibrary, notebook, "plan.md"), false, "the follower's disk is still behind the manifest");
      const read = await tool("Read").run({ file_path: `${notebook}/plan.md` }, context);
      assert.equal(read.isError, false, read.text);
      const rewritten = await tool("Write").run({ file_path: `${notebook}/plan.md`, content: "# Plan\n\nStep one.\nStep two.\n" }, context);
      assert.equal(rewritten.isError, false, rewritten.text);
      assert.doesNotMatch(rewritten.text, /already exists|Added .* to the shared notebook/);
      assert.equal((await entries(writer.call)).filter((entry) => /^plan/.test(entry.path)).length, 1, "no second file, no suffixed copy");
      await until(async () => {
        const pending = await pendingOf(plan.docId);
        return pending.length === 1 && pending[0].replacement === "# Plan\n\nStep one.\nStep two.\n";
      }, "the new suggestion to replace the earlier one");
      assert.equal(onDisk(twinLibrary, notebook, "plan.md"), false, "Next still wrote nothing to the follower's disk");
    });

    await t.test("a copy on the follower's disk that the notebook does not list is refused, not created over", async () => {
      // The other direction of F8: the disk is ahead of (or kept after) the manifest.
      deliver(writer.library, twinLibrary, notebook, "notes.md");
      copyFileSync(path.join(twinLibrary, notebook, "notes.md"), path.join(twinLibrary, notebook, "leftover.md"));
      const refused = await tool("Write").run({ file_path: `${notebook}/leftover.md`, content: "x\n" }, agentContext("notebook", notebook).context).then(() => null, (error: unknown) => error as Error);
      assert.ok(refused, "refused");
      assert.match(refused.message, /does not list it/);
      assert.equal((await entriesAt("leftover.md")).length, 0, "nothing was created in the manifest");
      rmSync(path.join(twinLibrary, notebook, "leftover.md"));
    });

    await t.test("undo from the follower removes an untouched created file for everyone, and no scan brings it back", async () => {
      const run = agentContext("notebook", notebook).context;
      const written = await tool("Write").run({ file_path: `${notebook}/draft.md`, content: "Draft.\n" }, run);
      assert.equal(written.isError, false, written.text);
      await until(() => onDisk(writer.library, notebook, "draft.md"), "the writer's working copy");
      const draft = await resolvePath(writer, `${notebook}/draft.md`);
      await until(async () => (await pendingOf(draft.docId)).length === 1, "the draft's suggestion");
      assert.equal(onDisk(twinLibrary, notebook, "draft.md"), false, "never delivered to the follower");
      const [result] = await undoRun(run.snapshots.runId);
      assert.equal(result.status, "deleted", JSON.stringify(result));
      assert.equal(result.withdrawn, 1);
      await until(async () => !(await resolvedBy(writer.call, `${notebook}/draft.md`)) && !(await resolvedBy(twinCall, `${notebook}/draft.md`)), "the file to leave both hosts");
      assert.equal((await entriesAt("draft.md")).length, 0, "gone from the manifest");
      // The writer removes its working copy by the normal delete rules.
      await until(() => !onDisk(writer.library, notebook, "draft.md"), "the writer's working copy to go");
      await writerProject()?.whenIdle();
      assert.equal(onDisk(writer.library, notebook, "draft.md"), false, "not brought back by the writer's scan");
      assert.equal(await resolvedBy(writer.call, `${notebook}/draft.md`), null);
      assert.equal((await entries(twinCall)).some((entry) => entry.path === "draft.md"), false);
      assert.equal(onDisk(twinLibrary, notebook, "draft.md"), false);
    });

    await t.test("the folder moved by the sync client between create and undo: undo is a retryable conflict, and deletes nothing else", async () => {
      const run = agentContext("notebook", notebook).context;
      const written = await tool("Write").run({ file_path: `${notebook}/moved.md`, content: "Moved.\n" }, run);
      assert.equal(written.isError, false, written.text);
      const created = await resolvePath(writer, `${notebook}/moved.md`);
      await until(async () => (await pendingOf(created.docId)).length === 1, "the suggestion");
      const bystander = (await resolvedBy(writer.call, `${notebook}/notes.md`))!;
      // The sync client renames the follower's copy of the folder; the writer's keeps its name.
      renameSync(path.join(twinLibrary, notebook), path.join(twinLibrary, `${notebook} (moved)`));
      invalidateSharedNotebookCache();
      const [first] = await undoRun(run.snapshots.runId);
      // Observed behavior: Next addresses the file by its path in the library, and the moved folder is no longer there,
      // so undo is refused (a conflict) rather than guessing. It does not find the file by id from another folder name.
      assert.equal(first.status, "conflict", JSON.stringify(first));
      assert.match(first.message ?? "", /not in a shared notebook on this computer now/);
      assert.equal((await entriesAt("moved.md")).length, 1, "a refused undo leaves the file");
      assert.equal((await resolvedBy(writer.call, `${notebook}/notes.md`))!.fileId, bystander.fileId, "the other file is untouched");
      assert.ok(readdirSync(writer.library).includes(notebook), "the writer's folder is untouched");
      // Retryable: once the folder is back (the sync client finishes), the same undo removes the file.
      renameSync(path.join(twinLibrary, `${notebook} (moved)`), path.join(twinLibrary, notebook));
      invalidateSharedNotebookCache();
      const [retry] = await undoRun(run.snapshots.runId);
      assert.equal(retry.status, "deleted", JSON.stringify(retry));
      await until(async () => (await entriesAt("moved.md")).length === 0, "the file to leave the manifest");
      assert.equal((await resolvedBy(writer.call, `${notebook}/notes.md`))!.fileId, bystander.fileId, "the other file is still there");
    });
  } finally {
    await twin?.close().catch(() => undefined);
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
