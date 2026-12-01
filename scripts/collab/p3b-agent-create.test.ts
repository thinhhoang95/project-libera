// The agent adds files to a shared notebook (an editor's agent, real hosts
// and the real server): Write of a new path has the host add the file empty,
// through the manifest, and its content is one pending AI suggestion. The
// text appears only when a collaborator accepts it. Undo withdraws the
// suggestion and removes the file while it is still empty and untouched;
// a file with an accepted suggestion or a collaborator's suggestion is kept.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RunSnapshots, undoRun } from "../../src/lib/agent/snapshots";
import { ALL_TOOLS, type ToolContext } from "../../src/lib/agent/tools";
import type { AgentEvent, AgentPermission } from "../../src/lib/agent/types";
import { ControlRoutes, type DecideSuggestionsLocalResponse, type DocText, type ResolvedDoc } from "../../src/lib/collab/local-api";
import type { SuggestionInfo } from "../../src/lib/collab/protocol/api";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { joinNotebook, resolvePath, shareNotebook, startPeer, until, type P2Peer } from "./support/p2-peers";
import { removeDataDir, startServerProcess } from "./support/server-process";

const ENV_KEYS = ["LIBERA_DATA_DIR", "LIBERA_COLLAB_HOST_URL", "LIBERA_COLLAB_HOST_TOKEN"] as const;

function tool(name: string) {
  const found = ALL_TOOLS.find((candidate) => candidate.name === name);
  assert.ok(found, name);
  return found;
}

function agentContext(permission: AgentPermission, notebook: string, openFiles: string[] = []): { context: ToolContext; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  return {
    events,
    context: {
      permission, skills: [], loadedSkills: new Set(), skillState: new Map(), notebook, notebooks: [notebook],
      openFiles: new Set(openFiles), drafts: new Map(), fileState: new Map(), tasks: [],
      snapshots: new RunSnapshots(`run-${Math.random().toString(36).slice(2, 12)}`), changed: new Map(),
      maxResultChars: 40_000, signal: new AbortController().signal, emit: (event) => events.push(event), model: "test/p3b-agent-create",
    },
  };
}

test("an editor's agent adds shared files empty, with their content suggested; undo removes untouched ones", { timeout: 240_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "libera-p3b-agent-create-"));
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
    const text = async (docId: string) => (await alice.call<DocText>("GET", ControlRoutes.docText(docId))).body.text;
    const overlay = async (docId: string) => (await alice.call<SuggestionInfo[]>("GET", ControlRoutes.docSuggestions(docId))).body;
    const resolvedAt = async (peer: P2Peer, liberaPath: string) => (await peer.call<ResolvedDoc | null>("GET", `${ControlRoutes.resolve}?path=${encodeURIComponent(liberaPath)}`)).body;

    const { context, events } = agentContext("notebook", notebook);
    let plan: ResolvedDoc;
    await t.test("Write of a new path adds the file empty and suggests its content", async () => {
      const written = await tool("Write").run({ file_path: `${notebook}/plan.md`, content: "# Plan\n\nStep one.\n" }, context);
      assert.equal(written.isError, false, written.text);
      assert.match(written.text, /Added .*plan\.md to the shared notebook\. Its content is submitted as a suggestion, pending review \(1 suggestion/);
      assert.ok(events.some((event) => event.type === "file_changed" && event.created && event.shared && event.suggested));
      assert.deepEqual(context.changed.get(`${notebook}/plan.md`), { created: true });
      plan = await resolvePath(alice, "Shared/plan.md");
      assert.equal(await text(plan.docId), "", "empty until accepted");
      await until(async () => (await overlay(plan.docId)).some((info) => info.status === "pending"), "Alice to see the suggestion");
      const pending = (await overlay(plan.docId)).filter((info) => info.status === "pending");
      assert.equal(pending.length, 1);
      assert.deepEqual([pending[0].actor.kind, pending[0].createdBy.id, pending[0].replacement], ["ai", bob.account.id, "# Plan\n\nStep one.\n"]);
    });

    await t.test("Write again replaces the pending suggestion instead of adding another", async () => {
      await tool("Read").run({ file_path: `${notebook}/plan.md` }, context);
      const rewritten = await tool("Write").run({ file_path: `${notebook}/plan.md`, content: "# Plan\n\nStep one.\nStep two.\n" }, context);
      assert.equal(rewritten.isError, false, rewritten.text);
      assert.match(rewritten.text, /suggested, pending review/);
      await until(async () => {
        // One overlay response per check, so both conditions describe the same moment.
        const pending = (await overlay(plan.docId)).filter((info) => info.status === "pending");
        return pending.length === 1 && pending[0].replacement === "# Plan\n\nStep one.\nStep two.\n";
      }, "one pending suggestion with the new content");
      assert.deepEqual(context.changed.get(`${notebook}/plan.md`), { created: true }, "still a created file");
    });

    await t.test("accepting fills the file; undo then keeps it", async () => {
      const pending = (await overlay(plan.docId)).find((info) => info.status === "pending")!;
      const accepted = await alice.call<DecideSuggestionsLocalResponse>("POST", ControlRoutes.docSuggestionDecisions(plan.docId), { decisions: [{ suggestionId: pending.id, decision: "accept" }] });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      await until(async () => (await text(plan.docId)) === "# Plan\n\nStep one.\nStep two.\n", "the accepted text");
      const [result] = await undoRun(context.snapshots.runId);
      assert.equal(result.status, "conflict");
      assert.match(result.message ?? "", /already accepted/);
      assert.ok(await resolvedAt(alice, "Shared/plan.md"), "the file stays");
    });

    await t.test("undo removes a file that is still empty and untouched, for everyone", async () => {
      const run = agentContext("notebook", notebook).context;
      const written = await tool("Write").run({ file_path: `${notebook}/draft.md`, content: "Draft.\n" }, run);
      assert.equal(written.isError, false, written.text);
      const draft = await resolvePath(alice, "Shared/draft.md");
      await until(async () => (await overlay(draft.docId)).some((info) => info.status === "pending"), "the draft's suggestion");
      const [result] = await undoRun(run.snapshots.runId);
      assert.equal(result.status, "deleted", JSON.stringify(result));
      assert.equal(result.withdrawn, 1);
      await until(async () => !(await resolvedAt(alice, "Shared/draft.md")) && !(await resolvedAt(bob, `${notebook}/draft.md`)), "the file to leave both hosts");
      const [again] = await undoRun(run.snapshots.runId);
      // A deletion the server has not acknowledged yet is not final (unconfirmed): a repeat looks again and finds it gone.
      assert.equal(again.status, result.unconfirmed ? "deleted" : "already-reverted");
    });

    await t.test("undo keeps a file a collaborator has suggested in", async () => {
      const run = agentContext("notebook", notebook).context;
      await tool("Write").run({ file_path: `${notebook}/shared-idea.md`, content: "Idea.\n" }, run);
      const idea = await resolvePath(alice, "Shared/shared-idea.md");
      const suggested = await alice.call("POST", ControlRoutes.docSuggestions(idea.docId), { edits: [{ start: 0, end: 0, text: "Alice's idea.\n" }] });
      assert.equal(suggested.status < 300, true, JSON.stringify(suggested.body));
      await until(async () => (await overlay(idea.docId)).filter((info) => info.status === "pending").length === 2, "both suggestions");
      const [result] = await undoRun(run.snapshots.runId);
      assert.equal(result.status, "conflict");
      assert.match(result.message ?? "", /withdrawn, but .*shared-idea\.md was kept because .*suggestion that has not been accepted or rejected/);
      assert.ok(await resolvedAt(alice, "Shared/shared-idea.md"));
    });

    await t.test("open-files mode and types the host does not share as text cannot be created", async () => {
      const narrow = agentContext("open-files", notebook, [`${notebook}/notes.md`]).context;
      await assert.rejects(tool("Write").run({ file_path: `${notebook}/other.md`, content: "x" }, narrow), /only modify files that are open/);
      const wide = agentContext("notebook", notebook).context;
      await assert.rejects(tool("Write").run({ file_path: `${notebook}/data.xyz`, content: "x" }, wide), /cannot be (written|created)/);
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
