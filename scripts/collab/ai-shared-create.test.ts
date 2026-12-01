// The agent's create path in a shared notebook, against a fake control API
// (the pattern of ai-shared-writes.test.ts): Write of a new path has the host
// add the file empty (idempotent create), finds the new document by its file
// id, and submits the content as one pending AI suggestion. Roles and
// permissions, how the host decides "new file or existing", a lost create
// answer, a host-chosen name, a concurrent move, failures between the create
// and the suggestion (cleanup only while the host finds the file untouched),
// withdrawing with an empty Write, abort, oversize content, a notebook that is
// unshared mid-run, and the run-scoped replacement of earlier suggestions.

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as Y from "yjs";

import { RunSnapshots } from "../../src/lib/agent/snapshots";
import { ALL_TOOLS, assertWritable, type ToolContext } from "../../src/lib/agent/tools";
import type { AgentEvent, AgentPermission } from "../../src/lib/agent/types";
import { ControlRoutes, type CreateSuggestionsRequest, type FileOpRequest, type FileOpResult, type ResolvedDoc } from "../../src/lib/collab/local-api";
import type { Role } from "../../src/lib/collab/protocol/roles";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { getSuggestion, suggestionsFromSnapshotEdits, supersedeOwnAiSuggestions } from "../../src/lib/collab/suggestions/model";
import type { Actor } from "../../src/lib/collab/protocol";
import { pythonSidecarPath } from "../../src/lib/python/sidecar";

const PROJECT = "prj_create";

type FakeDoc = ResolvedDoc & { text: string };
type FakeSuggestion = { id: string; docId: string; request: CreateSuggestionsRequest; status: "pending" | "withdrawn" };

class FakeHost {
  readonly token = "fake-create-token";
  readonly docs = new Map<string, FakeDoc>();
  readonly blobs = new Set<string>();
  readonly folders = new Set<string>();
  /** Extra manifest entries (companions of a removed file). */
  readonly extraEntries: string[] = [];
  readonly fileOps: FileOpRequest[] = [];
  readonly suggestions: FakeSuggestion[] = [];
  readonly requests: string[] = [];
  private readonly results = new Map<string, FileOpResult>();
  role: Role = "editor";
  revoked = false;
  /** This many creates lose their answer: the file is made, the connection drops. */
  loseCreateAnswers = 0;
  /** The host places every new file at "name (2)" (another file took the name meanwhile). */
  placeWithSuffix = false;
  /** Runs right after a create, before it answers: a concurrent move or merge. */
  afterCreate: ((doc: FakeDoc) => void) | null = null;
  /** Suggestion requests fail with this status. */
  suggestFailure: number | null = null;
  /** The text read that follows a suggestion fails. */
  failTextReadAfterSuggest = false;
  /** The host refuses to delete "untouched" files (someone added to it). */
  refuseUntouchedDelete = false;
  url = "";
  private server: Server | null = null;
  private next = 1;
  private suggested = false;

  constructor(private readonly library: string) {}

  addDoc(liberaPath: string, text = ""): FakeDoc {
    const docId = `doc_${this.next++}`;
    const doc: FakeDoc = { docId, projectId: PROJECT, fileId: `fil_${docId}`, path: liberaPath, kind: "markdown", role: this.role, readOnly: false, text };
    this.docs.set(liberaPath, doc);
    return doc;
  }

  pending(docId: string) {
    return this.suggestions.filter((item) => item.docId === docId && item.status === "pending");
  }

  async start() {
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => this.send(response, 500, { error: { code: "fake-error", message: String(error) } }));
    });
    await new Promise<void>((done) => this.server!.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop() {
    await new Promise<void>((done) => this.server?.close(() => done()) ?? done());
  }

  private send(response: ServerResponse, status: number, body?: unknown) {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body === undefined ? "" : JSON.stringify(body));
  }

  private publicDoc(doc: FakeDoc): ResolvedDoc {
    const { text: _text, ...rest } = doc;
    return { ...rest, role: this.role, readOnly: this.revoked || this.role === "viewer" || this.role === "commenter", ...(this.revoked ? { revoked: true } : {}) };
  }

  private disk(liberaPath: string) {
    return path.join(this.library, ...liberaPath.split("/"));
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    if (request.headers.authorization !== `Bearer ${this.token}`) return this.send(response, 401, { error: { code: "unauthorized", message: "Bad token." } });
    const url = new URL(request.url ?? "/", this.url);
    this.requests.push(`${request.method} ${url.pathname}`);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const byId = (docId: string) => [...this.docs.values()].find((doc) => doc.docId === docId);

    if (request.method === "GET" && url.pathname === ControlRoutes.resolve) {
      const doc = this.docs.get(url.searchParams.get("path") ?? "");
      return this.send(response, 200, doc ? this.publicDoc(doc) : null);
    }
    if (request.method === "GET" && url.pathname === ControlRoutes.projects) {
      return this.send(response, 200, [{ projectId: PROJECT, name: "Shared", role: this.role, notebook: "Shared", revoked: this.revoked, reconcilePending: 0 }]);
    }
    if (request.method === "GET" && segments[0] === "docs" && segments.length === 2) {
      const doc = byId(segments[1]);
      return doc ? this.send(response, 200, this.publicDoc(doc)) : this.send(response, 404, { error: { code: "unknown-doc", message: "Unknown document." } });
    }
    if (request.method === "GET" && segments[0] === "projects" && segments[2] === "file-entries") {
      const entries = [
        ...[...this.docs.values()].map((doc) => ({ fileId: doc.fileId, path: doc.path.replace(/^Shared\//, ""), kind: "doc", docId: doc.docId, docKind: "markdown", updatedAt: 0 })),
        ...[...this.blobs].map((blob, index) => ({ fileId: `fil_blob_${index}`, path: blob.replace(/^Shared\//, ""), kind: "blob", updatedAt: 0 })),
        ...[...this.folders].map((folder, index) => ({ fileId: `fil_folder_${index}`, path: folder.replace(/^Shared\//, ""), kind: "folder", updatedAt: 0 })),
        ...this.extraEntries.map((extra, index) => ({ fileId: `fil_extra_${index}`, path: extra.replace(/^Shared\//, ""), kind: "blob", updatedAt: 0 })),
      ];
      return this.send(response, 200, { entries });
    }
    if (request.method === "GET" && segments[0] === "docs" && segments[2] === "text") {
      const doc = byId(segments[1]);
      if (!doc) return this.send(response, 404, { error: { code: "unknown-doc", message: "Unknown document." } });
      if (this.suggested && this.failTextReadAfterSuggest) return this.send(response, 500, { error: { code: "fake-error", message: "Could not read the text." } });
      return this.send(response, 200, { docId: doc.docId, text: doc.text, status: { state: "saved-remote", pending: 0, oldestPendingAgeMs: 0, lastAckAt: Date.now(), connected: true } });
    }
    if (request.method === "POST" && segments[0] === "docs" && segments[2] === "suggestions" && segments.length === 3) {
      const doc = byId(segments[1]);
      if (!doc) return this.send(response, 404, { error: { code: "unknown-doc", message: "Unknown document." } });
      if (this.suggestFailure) return this.send(response, this.suggestFailure, { error: { code: this.suggestFailure < 500 ? "forbidden" : "fake-error", message: "The suggestion was not accepted." } });
      const asked = body as CreateSuggestionsRequest;
      this.suggested = true;
      const suggestionIds = asked.edits.map(() => {
        const id = `sg_${this.suggestions.length + 1}`;
        this.suggestions.push({ id, docId: doc.docId, request: asked, status: "pending" });
        return id;
      });
      return this.send(response, 201, { suggestionIds, staleIndexes: [] });
    }
    if (request.method === "POST" && segments[0] === "docs" && segments[2] === "suggestions" && segments[3] === "withdraw") {
      const withdrawn: string[] = [];
      for (const item of this.suggestions.filter((suggestion) => suggestion.docId === segments[1] && suggestion.request.ai?.runId === body.runId && suggestion.status === "pending")) {
        item.status = "withdrawn";
        withdrawn.push(item.id);
      }
      return this.send(response, 200, { withdrawn, skipped: [] });
    }
    if (request.method === "POST" && segments[0] === "projects" && segments[2] === "files") {
      const op = body as FileOpRequest;
      if (this.role !== "owner" && this.role !== "editor") return this.send(response, 403, { error: { code: "forbidden", message: "Your role cannot add, rename or delete files." } });
      this.fileOps.push(op);
      if (op.op === "create-file") {
        const known = op.operationId ? this.results.get(op.operationId) : undefined;
        if (known) {
          if (this.loseCreateAnswers > 0) { this.loseCreateAnswers--; response.socket?.destroy(); return; }
          return this.send(response, 200, known);
        }
        let liberaPath = `Shared/${op.path}`;
        if (this.docs.has(liberaPath) || this.blobs.has(liberaPath) || existsSync(this.disk(liberaPath))) {
          return this.send(response, 409, { error: { code: "conflict", message: `${op.path} already exists.` } });
        }
        if (this.placeWithSuffix) liberaPath = liberaPath.replace(/(\.[^.]+)$/, " (2)$1");
        const doc = this.addDoc(liberaPath, op.content ?? "");
        mkdirSync(path.dirname(this.disk(liberaPath)), { recursive: true });
        writeFileSync(this.disk(liberaPath), op.content ?? "");
        const result: FileOpResult = { paths: [liberaPath], fileId: doc.fileId };
        if (op.operationId) this.results.set(op.operationId, result);
        this.afterCreate?.(doc);
        if (this.loseCreateAnswers > 0) {
          this.loseCreateAnswers--;
          response.socket?.destroy();
          return;
        }
        return this.send(response, 200, result);
      }
      if (op.op === "delete") {
        const liberaPath = `Shared/${op.path}`;
        const doc = this.docs.get(liberaPath);
        if (!doc || (op.expectedFileId && doc.fileId !== op.expectedFileId)) return this.send(response, 409, { error: { code: "conflict", message: "Not the file you saw." } });
        if (op.untouched && (this.refuseUntouchedDelete || doc.text !== "" || this.pending(doc.docId).some((item) => item.request.ai?.runId === undefined))) {
          return this.send(response, 409, { error: { code: "not-untouched", message: "It has a suggestion that has not been accepted or rejected, so it was left in place." } });
        }
        this.docs.delete(liberaPath);
        const archive = path.join(this.library, "Shared", "_archive", ...op.path.split("/"));
        mkdirSync(path.dirname(archive), { recursive: true });
        if (existsSync(this.disk(liberaPath))) renameSync(this.disk(liberaPath), archive);
        return this.send(response, 200, { paths: [liberaPath], moves: [{ fileId: doc.fileId, from: liberaPath, to: null }], acknowledged: true });
      }
    }
    return this.send(response, 404, { error: { code: "not-found", message: `No route ${request.method} ${url.pathname}` } });
  }
}

// ------------------------------------------------------------ fixtures

const ENV_KEYS = ["LIBERA_DATA_DIR", "LIBERA_COLLAB_HOST_URL", "LIBERA_COLLAB_HOST_TOKEN"] as const;

interface Fixture {
  root: string;
  host: FakeHost;
  disk(relative: string): string;
  hasDisk(relative: string): boolean;
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "libera-ai-shared-create-"));
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const root = path.join(dataDir, "users", "admin");
  mkdirSync(path.join(root, "Shared"), { recursive: true });
  mkdirSync(path.join(root, "Local"), { recursive: true });
  writeFileSync(path.join(root, "Local", "note.md"), "# Local\n");
  writeFileSync(path.join(root, "Shared", "notes.md"), "Hello\n");
  writeFileSync(path.join(root, "Shared", ".libera-shared.json"), JSON.stringify({ projectId: PROJECT, serverUrl: "https://collab.example", accountId: "acc_me", manifestDocId: "doc_manifest", sharedAt: new Date().toISOString() }));
  invalidateSharedNotebookCache();
  const host = new FakeHost(root);
  host.addDoc("Shared/notes.md", "Hello\n");
  await host.start();
  process.env.LIBERA_DATA_DIR = dataDir;
  process.env.LIBERA_COLLAB_HOST_URL = host.url;
  process.env.LIBERA_COLLAB_HOST_TOKEN = host.token;
  try {
    await run({ root, host, disk: (relative) => readFileSync(path.join(root, ...relative.split("/")), "utf8"), hasDisk: (relative) => existsSync(path.join(root, ...relative.split("/"))) });
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await host.stop();
    invalidateSharedNotebookCache();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function makeContext(permission: AgentPermission = "notebook", overrides: Partial<ToolContext> = {}) {
  const events: AgentEvent[] = [];
  const context: ToolContext = {
    permission,
    skills: [],
    loadedSkills: new Set(),
    skillState: new Map(),
    notebook: "Shared",
    notebooks: ["Local", "Shared"],
    openFiles: new Set(["Shared/notes.md", "Local/note.md"]),
    drafts: new Map(),
    fileState: new Map(),
    tasks: [],
    snapshots: new RunSnapshots(`run-${Math.random().toString(36).slice(2, 12)}`),
    changed: new Map(),
    maxResultChars: 40_000,
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    model: "test/ai-shared-create",
    ...overrides,
  };
  return { context, events };
}

function tool(name: string) {
  const found = ALL_TOOLS.find((candidate) => candidate.name === name);
  assert.ok(found, name);
  return found;
}

const write = (context: ToolContext, file: string, content: string) => tool("Write").run({ file_path: file, content }, context);

// ------------------------------------------------------------ roles and permissions

test("owners and editors add shared files; commenters, viewers and revoked access are refused before any create", async () => {
  for (const role of ["owner", "editor"] as const) {
    await withFixture(async ({ host }) => {
      host.role = role;
      const { context, events } = makeContext();
      const written = await write(context, "Shared/plan.md", "# Plan\n");
      assert.equal(written.isError, false, written.text);
      assert.match(written.text, /Added Shared\/plan\.md to the shared notebook\. Its content is submitted as a suggestion, pending review \(1 suggestion/);
      assert.match(written.text, /appears for collaborators once it has synced/);
      assert.doesNotMatch(written.text, /at once/);
      assert.equal(host.docs.get("Shared/plan.md")!.text, "", "the file stays empty until accepted");
      assert.ok(events.some((event) => event.type === "file_changed" && event.created && event.shared && event.suggested));
      assert.deepEqual(context.changed.get("Shared/plan.md"), { created: true });
    });
  }
  for (const [role, revoked, message] of [["commenter", false, /cannot add files/], ["viewer", false, /cannot add files/], ["editor", true, /revoked/]] as const) {
    await withFixture(async ({ host }) => {
      host.role = role;
      host.revoked = revoked;
      const { context, events } = makeContext();
      await assert.rejects(write(context, "Shared/plan.md", "x"), message);
      assert.equal(host.fileOps.length, 0);
      assert.equal(events.length, 0);
    });
  }
});

test("shared creation needs the notebook permission, the .py sidecar exception is local only, and types stored as blobs are refused", async () => {
  await withFixture(async ({ host }) => {
    const open = makeContext("open-files").context;
    await assert.rejects(write(open, "Shared/other.md", "x"), /only modify files that are open/);
    // A Python sidecar of an open note: allowed for a local notebook, not as a new shared file.
    const shared = makeContext("open-files", { openFiles: new Set(["Shared/notes.md"]) }).context;
    const sidecar = pythonSidecarPath("Shared/notes.md");
    await assert.rejects(write(shared, sidecar, "print(1)"), /only modify files that are open/);
    const local = makeContext("open-files", { openFiles: new Set(["Local/note.md"]) }).context;
    assert.doesNotThrow(() => assertWritable(local, { path: pythonSidecarPath("Local/note.md"), notebook: "Local", pathParts: pythonSidecarPath("Local/note.md").split("/").slice(1), absolutePath: "" } as never, { creating: true }));
    // Read Only
    assert.throws(() => assertWritable(makeContext("read-only").context, { path: "Shared/x.md", notebook: "Shared", pathParts: ["x.md"], absolutePath: "" } as never, { creating: true }), /Read Only/);
    // The host stores .log as a blob: a new one cannot be a document, an existing one is not edited.
    const wide = makeContext("notebook").context;
    await assert.rejects(write(wide, "Shared/new.log", "x"), /cannot be (created|written)/);
    host.blobs.add("Shared/old.log");
    await assert.rejects(write(makeContext("notebook").context, "Shared/old.log", "x"), /as a file, not as a shared text document|cannot be written/);
    assert.equal(host.fileOps.length, 0);
  });
});

// ------------------------------------------------------------ new or existing: the host decides

test("the host's manifest decides between a new file and an existing one, not this computer's disk", async () => {
  await withFixture(async ({ host, hasDisk, root }) => {
    // A follower's host has indexed the document before the disk copy arrived.
    host.addDoc("Shared/ghost.md", "Ghost text\n");
    await assert.rejects(write(makeContext().context, "Shared/ghost.md", "x"), /already exists\. Read the whole file/);
    assert.equal(host.fileOps.length, 0, "no second create");
    // A leftover copy of a file the notebook no longer holds.
    writeFileSync(path.join(root, "Shared", "stale.md"), "old\n");
    await assert.rejects(write(makeContext().context, "Shared/stale.md", "x"), /does not list it/);
    // A folder or a file stored as a blob at the path.
    host.folders.add("Shared/dir.md");
    await assert.rejects(write(makeContext().context, "Shared/dir.md", "x"), /is a folder in the shared notebook/);
    host.blobs.add("Shared/big.md");
    await assert.rejects(write(makeContext().context, "Shared/big.md", "x"), /as a file, not as a shared text document/);
    assert.equal(hasDisk("Shared/ghost.md"), false);
    assert.equal(host.fileOps.length, 0);
  });
  await withFixture(async ({ host }) => {
    // The host cannot be reached.
    process.env.LIBERA_COLLAB_HOST_URL = "http://127.0.0.1:1";
    await assert.rejects(write(makeContext().context, "Shared/plan.md", "x"), /collaboration service is not running/);
    assert.equal(host.fileOps.length, 0);
  });
});

// ------------------------------------------------------------ create, recovery and cleanup

test("a lost create answer is recovered by repeating it with the same operation id", async () => {
  await withFixture(async ({ host }) => {
    host.loseCreateAnswers = 1;
    const { context } = makeContext();
    const written = await write(context, "Shared/plan.md", "# Plan\n");
    assert.equal(written.isError, false, written.text);
    const creates = host.fileOps.filter((op) => op.op === "create-file");
    assert.equal(creates.length, 2);
    assert.ok(creates[0].operationId);
    assert.equal(creates[0].operationId, creates[1].operationId);
    assert.equal([...host.docs.keys()].filter((key) => key.includes("plan")).length, 1, "created once");
  });
});

test("an unconfirmed create is reported as possibly created, and the record stays", async () => {
  await withFixture(async ({ host }) => {
    host.loseCreateAnswers = 2;
    const { context } = makeContext();
    await assert.rejects(write(context, "Shared/plan.md", "x"), /may have been created/);
    assert.ok(context.snapshots.has("Shared/plan.md"), "undo still knows the operation");
    assert.equal(host.fileOps.filter((op) => op.op === "create-file").length, 2);
    // A later Write at the path is the existing file now (the host made it), not a second create.
    await assert.rejects(write(context, "Shared/plan.md", "x"), /already exists\. Read the whole file/);
  });
});

test("a name the host changes is reported, and the content goes to the placed file", async () => {
  await withFixture(async ({ host }) => {
    host.placeWithSuffix = true;
    const { context, events } = makeContext();
    const written = await write(context, "Shared/plan.md", "# Plan\n");
    assert.equal(written.isError, false, written.text);
    assert.match(written.text, /Added Shared\/plan \(2\)\.md .*\(it is at Shared\/plan \(2\)\.md, not Shared\/plan\.md/);
    const placed = host.docs.get("Shared/plan (2).md")!;
    assert.equal(host.pending(placed.docId).length, 1);
    assert.deepEqual(context.changed.get("Shared/plan (2).md"), { created: true });
    assert.ok(events.some((event) => event.type === "file_changed" && event.path === "Shared/plan (2).md"));
    assert.equal(context.snapshots.keyForDoc(placed.docId), "Shared/plan (2).md");
  });
  // The placed name still has the companion records of a file that was there before: the new empty file is taken back.
  await withFixture(async ({ host }) => {
    host.placeWithSuffix = true;
    host.extraEntries.push(pythonSidecarPath("Shared/plan (2).md"));
    const { context, events } = makeContext();
    await assert.rejects(write(context, "Shared/plan.md", "# Plan\n"), /still has the Python code of a file that was there before[\s\S]*removed again/);
    assert.equal(host.docs.has("Shared/plan (2).md"), false);
    assert.equal(host.suggestions.length, 0);
    assert.equal(events.some((event) => event.type === "file_changed"), false);
  });
});

test("a concurrent move: the new document is found by its file id, never the file now at the path", async () => {
  await withFixture(async ({ host }) => {
    let impostor: FakeDoc | null = null;
    host.afterCreate = (doc) => {
      // A collaborator moves the new file away and puts another file at its path before anyone resolves it.
      host.docs.delete(doc.path);
      const moved = { ...doc, path: "Shared/moved-away.md" };
      host.docs.set(moved.path, moved);
      impostor = host.addDoc(doc.path, "Someone else's file\n");
    };
    const { context } = makeContext();
    const written = await write(context, "Shared/plan.md", "# Plan\n");
    assert.equal(written.isError, false, written.text);
    const moved = host.docs.get("Shared/moved-away.md")!;
    assert.equal(host.pending(moved.docId).length, 1, "the suggestion is on the file the create returned");
    assert.equal(host.pending(impostor!.docId).length, 0, "nothing was suggested into the other file");
    assert.match(written.text, /it is at Shared\/moved-away\.md, not Shared\/plan\.md/);
    assert.equal(context.snapshots.keyForDoc(moved.docId) !== undefined, true);
  });
});

test("a failure between create and suggestion: cleanup only when surely not applied and untouched, otherwise the file is kept and reported", async () => {
  // Refused suggestion, host agrees the file is untouched: removed again, nothing reported as changed.
  await withFixture(async ({ host }) => {
    host.suggestFailure = 403;
    const { context, events } = makeContext();
    await assert.rejects(write(context, "Shared/plan.md", "x"), /removed again/);
    assert.equal(host.docs.has("Shared/plan.md"), false);
    assert.ok(host.fileOps.some((op) => op.op === "delete" && op.untouched?.docId));
    assert.equal(events.some((event) => event.type === "file_changed"), false);
  });
  // Refused suggestion, but the host finds the file touched: kept, and reported as a change of the run.
  await withFixture(async ({ host }) => {
    host.suggestFailure = 403;
    host.refuseUntouchedDelete = true;
    const { context, events } = makeContext();
    await assert.rejects(write(context, "Shared/plan.md", "x"), /could not be removed safely .* and was kept/);
    assert.ok(host.docs.has("Shared/plan.md"));
    assert.ok(events.some((event) => event.type === "file_changed" && event.created && event.path === "Shared/plan.md"));
    assert.deepEqual(context.changed.get("Shared/plan.md"), { created: true });
    assert.ok(context.snapshots.has("Shared/plan.md"), "the undo record stays");
  });
  // An unanswered suggestion may have applied: no delete is even attempted.
  await withFixture(async ({ host }) => {
    host.suggestFailure = 500;
    const { context, events } = makeContext();
    await assert.rejects(write(context, "Shared/plan.md", "x"), /not certain that its content was submitted/);
    assert.equal(host.fileOps.some((op) => op.op === "delete"), false);
    assert.ok(events.some((event) => event.type === "file_changed" && event.created));
  });
  // The suggestion was made but the read afterwards failed: the file is never deleted, the write counts.
  await withFixture(async ({ host }) => {
    host.failTextReadAfterSuggest = true;
    const { context, events } = makeContext();
    const written = await write(context, "Shared/plan.md", "# Plan\n");
    assert.equal(written.isError, false, written.text);
    assert.equal(host.fileOps.some((op) => op.op === "delete"), false);
    assert.equal(host.pending(host.docs.get("Shared/plan.md")!.docId).length, 1);
    assert.ok(events.some((event) => event.type === "file_changed" && event.suggested));
  });
});

test("later bookkeeping failing after the file is live still shows the change", async () => {
  await withFixture(async ({ host }) => {
    const { context, events } = makeContext();
    context.snapshots.recordSuggestions = async () => { throw new Error("The undo history could not be saved."); };
    await assert.rejects(write(context, "Shared/plan.md", "# Plan\n"), /undo history could not be saved/);
    assert.ok(host.docs.has("Shared/plan.md"));
    assert.ok(events.some((event) => event.type === "file_changed" && event.created && event.suggested));
    assert.deepEqual(context.changed.get("Shared/plan.md"), { created: true });
  });
});

test("empty content adds an empty file; Write of the current text withdraws the run's pending suggestion", async () => {
  await withFixture(async ({ host }) => {
    const empty = makeContext().context;
    const made = await write(empty, "Shared/blank.md", "");
    assert.match(made.text, /Added Shared\/blank\.md.* It is empty\./);
    assert.equal(host.pending(host.docs.get("Shared/blank.md")!.docId).length, 0);

    const { context } = makeContext();
    await write(context, "Shared/plan.md", "# Plan\n");
    const doc = host.docs.get("Shared/plan.md")!;
    assert.equal(host.pending(doc.docId).length, 1);
    await tool("Read").run({ file_path: "Shared/plan.md" }, context);
    const cleared = await write(context, "Shared/plan.md", "");
    assert.equal(cleared.isError, false, cleared.text);
    assert.match(cleared.text, /Withdrew your 1 pending suggestion on Shared\/plan\.md/);
    assert.equal(host.pending(doc.docId).length, 0);
    // Nothing pending now: the repeat is the plain no-op.
    const again = await write(context, "Shared/plan.md", "");
    assert.match(again.text, /already has this content/);
  });
});

test("the path is checked against the host every time: a replaced file needs a fresh Read", async () => {
  await withFixture(async ({ host }) => {
    const { context } = makeContext();
    await tool("Read").run({ file_path: "Shared/notes.md" }, context);
    // A collaborator moves notes.md away and puts a different file at the path.
    const old = host.docs.get("Shared/notes.md")!;
    host.docs.delete("Shared/notes.md");
    host.docs.set("Shared/archive.md", { ...old, path: "Shared/archive.md" });
    host.addDoc("Shared/notes.md", "Hello\n");
    await assert.rejects(tool("Edit").run({ file_path: "Shared/notes.md", old_string: "Hello", new_string: "Hi" }, context), /Read Shared\/notes\.md before editing/);
    await assert.rejects(write(context, "Shared/notes.md", "Other\n"), /already exists\. Read the whole file/);
    assert.equal(host.suggestions.length, 0);
  });
});

// ------------------------------------------------------------ abort, size, unsharing

test("an aborted run creates nothing; oversize content is refused before the create", async () => {
  await withFixture(async ({ host }) => {
    const controller = new AbortController();
    controller.abort();
    const { context } = makeContext("notebook", { signal: controller.signal });
    await assert.rejects(write(context, "Shared/plan.md", "x"));
    assert.equal(host.fileOps.length, 0);
    const big = makeContext().context;
    await assert.rejects(write(big, "Shared/big.md", "x".repeat(3 * 1024 * 1024)), /more than a shared notebook takes in one change/);
    assert.equal(host.fileOps.length, 0);
    assert.equal(big.snapshots.has("Shared/big.md"), false);
  });
});

test("a notebook that is unshared during the run is not written to", async () => {
  await withFixture(async ({ host, hasDisk, root }) => {
    const { context } = makeContext("notebook", { sharedNotebooksAtStart: new Set(["Shared"]) });
    rmSync(path.join(root, "Shared", ".libera-shared.json"));
    invalidateSharedNotebookCache();
    await assert.rejects(write(context, "Shared/new.md", "Full body\n"), /sharing of the notebook "Shared" changed/);
    assert.equal(hasDisk("Shared/new.md"), false, "nothing was written locally");
    assert.equal(host.fileOps.length, 0);
    await assert.rejects(tool("Edit").run({ file_path: "Shared/notes.md", old_string: "Hello", new_string: "Hi" }, context), /sharing of the notebook "Shared" changed/);
  });
});

// ------------------------------------------------------------ the host-side replacement is scoped to a run

test("an agent's revised suggestion replaces only its own run's earlier proposal", () => {
  const text = "The cat sat.";
  const content = new Y.Doc();
  const ytext = content.getText("source");
  ytext.insert(0, text);
  const annotations = new Y.Doc();
  const agent = (runId: string): Actor => ({ kind: "ai", onBehalfOf: "alice", feature: "agent", model: "m", runId });
  const make = (runId: string, after: string, id: string) => suggestionsFromSnapshotEdits(text, text, [{ start: 4, end: 7, before: "cat", after }], { ytext, actor: agent(runId), createdBy: "alice", makeId: () => id, now: 1 }).suggestions;
  const [first] = make("run-a", "fox", "sg_a");
  annotations.getMap("suggestions").set(first.id, first);
  // Run B revises the same passage: with its run id, run A's proposal is left alone.
  const [second] = make("run-b", "lynx", "sg_b");
  const scoped = supersedeOwnAiSuggestions(annotations, ytext, [second], { createdBy: "alice", feature: "agent", runId: "run-b", now: 2 });
  assert.deepEqual(scoped.withdrawn, []);
  assert.equal(getSuggestion(annotations, "sg_a")!.status, "pending");
  // Within one run the revision still replaces the earlier version.
  const [third] = make("run-a", "wolf", "sg_c");
  const same = supersedeOwnAiSuggestions(annotations, ytext, [third], { createdBy: "alice", feature: "agent", runId: "run-a", now: 3 });
  assert.deepEqual(same.withdrawn, ["sg_a"]);
  // Without a run id the old behaviour (any run of the feature) stays.
  const [fourth] = make("run-c", "bear", "sg_d");
  const any = supersedeOwnAiSuggestions(annotations, ytext, [fourth], { createdBy: "alice", feature: "agent", now: 4 });
  assert.equal(any.withdrawn.length, 0, "run-a's earlier version was already withdrawn; nothing else is pending");
});

