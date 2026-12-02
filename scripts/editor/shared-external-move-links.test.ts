// Regressions for the file-integrity review (2026-12-02), "Shared external moves leave shared note links behind":
// a shared rename the host inferred from an external move (Finder, Explorer, a sync client) has no mover that
// rewrote the shared notes, so the drain follows the links of shared notes through the host too, and
// acknowledges the transition only when that finished. Check Notebook decides a shared link's target by the host's
// list, so an old copy left at the retired path does not make the link good. The host is a stub that keeps the
// manifest, the shared documents' text and the durable transition log.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

import type { FileListEntry, FileOpRequest, ManifestTransition, TextEdit } from "../../src/lib/collab/local-api";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { moveSharedFile } from "../../src/lib/collab/shared-writes";
import { resetBibMirrorScheduler } from "../../src/lib/references/bib-mirror";
import { resetBibTethers } from "../../src/lib/references/bib-tether";
import { verifyNotebook } from "../../src/lib/storage/integrity";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { drainSharedRecordTransitions } from "../../src/lib/storage/shared-record-follow";

class Watcher extends EventEmitter {
  close() { /* nothing watched */ }
}

class StubHost {
  readonly texts = new Map<string, string>();
  readonly blobs = new Set<string>();
  /** Paths whose text the host was asked to edit, in order. */
  readonly edited: string[] = [];
  log: ManifestTransition[] = [];
  acked: number[] = [];
  role = "editor";
  private seq = 0;
  private server: Server | null = null;
  url = "";
  readonly token = "test-token";

  constructor(readonly root: string) {}

  put(relative: string, content: string) {
    const target = path.join(this.root, ...relative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    if (relative.endsWith(".md")) this.texts.set(relative, content);
    else this.blobs.add(relative);
  }

  /** A move the host inferred from the disk (or one made by a wrapper): the manifest, the disk and the log. */
  move(from: string, to: string, onDisk = true) {
    if (this.texts.has(from)) { this.texts.set(to, this.texts.get(from)!); this.texts.delete(from); }
    else { this.blobs.delete(from); this.blobs.add(to); }
    if (onDisk) renameSync(path.join(this.root, ...from.split("/")), path.join(this.root, ...to.split("/")));
    this.log.push({ seq: ++this.seq, projectId: "prj_test", fileId: `fil_${from}`, kind: "file", from: `Shared/${from}`, to: `Shared/${to}`, at: Date.now() });
  }

  private entries(): FileListEntry[] {
    return [
      ...[...this.texts.keys()].map((relative): FileListEntry => ({ fileId: `fil_${relative}`, path: relative, kind: "doc", docId: relative, docKind: "markdown", updatedAt: 1 })),
      ...[...this.blobs].map((relative): FileListEntry => ({ fileId: `fil_${relative}`, path: relative, kind: "blob", updatedAt: 1 })),
    ];
  }

  async start() {
    this.server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const send = (status: number, payload: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(payload));
        };
        const url = new URL(request.url ?? "", "http://host");
        if (url.pathname === "/status") return send(200, { connection: "connected", projects: [{ projectId: "prj_test", role: this.role, revoked: false }] });
        if (request.headers.authorization !== `Bearer ${this.token}`) return send(404, { error: { code: "not-found", message: "No route." } });
        if (/\/projects\/[^/]+\/file-entries$/.test(url.pathname)) return send(200, { entries: this.entries() });
        if (/\/projects\/[^/]+\/transitions$/.test(url.pathname)) return send(200, { transitions: this.log, more: false });
        if (/\/projects\/[^/]+\/transitions\/ack$/.test(url.pathname)) {
          const { seqs } = JSON.parse(body) as { seqs: number[] };
          this.acked.push(...seqs);
          this.log = this.log.filter((item) => !seqs.includes(item.seq));
          return send(200, { removed: seqs.length });
        }
        if (url.pathname === "/docs/resolve") {
          const relative = (url.searchParams.get("path") ?? "").split("/").slice(1).join("/");
          if (!this.texts.has(relative)) return send(200, null);
          return send(200, { docId: relative, projectId: "prj_test", fileId: `fil_${relative}`, path: `Shared/${relative}`, kind: "markdown", role: this.role, readOnly: this.role === "viewer" });
        }
        const doc = /^\/docs\/([^/]+)\/(text|edits)$/.exec(url.pathname);
        if (doc) {
          const relative = decodeURIComponent(doc[1]);
          const current = this.texts.get(relative);
          if (current === undefined) return send(404, { error: { code: "not-found", message: "Unknown document." } });
          if (doc[2] === "text") return send(200, { docId: relative, text: current, status: "synced" });
          const { edits } = JSON.parse(body) as { edits: TextEdit[] };
          if (edits.some((edit) => current.slice(edit.start, edit.end) !== edit.before)) return send(200, { applied: false, text: current, conflictAt: 0 });
          let next = current;
          for (const edit of [...edits].sort((a, b) => b.start - a.start)) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
          this.edited.push(relative);
          this.texts.set(relative, next);
          writeFileSync(path.join(this.root, ...relative.split("/")), next);
          return send(200, { applied: true, text: next });
        }
        if (!/\/projects\/[^/]+\/files$/.test(url.pathname)) return send(404, { error: { code: "not-found", message: "No route." } });
        const op = JSON.parse(body) as FileOpRequest;
        if (op.op === "rename" && op.to) this.move(op.path, op.to);
        return send(200, { paths: [`Shared/${op.to ?? op.path}`] });
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop() {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}

async function withShared(run: (fixture: { host: StubHost; local: (relative: string, content: string) => void; read: (libraryPath: string) => string; copy: (relative: string, content: string) => void }) => Promise<void>) {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "libera-shared-external-move-")));
  const keys = ["LIBERA_DATA_DIR", "LIBERA_COLLAB_HOST_URL", "LIBERA_COLLAB_HOST_TOKEN"] as const;
  const saved = keys.map((key) => process.env[key]);
  const root = path.join(dataDir, "users", "admin");
  const notebook = path.join(root, "Shared");
  mkdirSync(notebook, { recursive: true });
  writeFileSync(path.join(notebook, ".libera-shared.json"), JSON.stringify({ projectId: "prj_test", serverUrl: "https://collab.example", accountId: "acc_me", manifestDocId: "doc_manifest", sharedAt: new Date().toISOString() }));
  invalidateSharedNotebookCache();
  const host = new StubHost(notebook);
  await host.start();
  process.env.LIBERA_DATA_DIR = dataDir;
  process.env.LIBERA_COLLAB_HOST_URL = host.url;
  process.env.LIBERA_COLLAB_HOST_TOKEN = host.token;
  mock.method(fs, "watch", () => new Watcher());
  try {
    await createNotebook("Local");
    await run({
      host,
      local: (relative, content) => { const target = path.join(root, ...relative.split("/")); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, content); },
      read: (libraryPath) => readFileSync(path.join(root, ...libraryPath.split("/")), "utf8"),
      // A stale copy left on the disk only (not in the manifest or the host's texts).
      copy: (relative, content) => writeFileSync(path.join(notebook, ...relative.split("/")), content),
    });
  } finally {
    resetBibTethers();
    resetBibMirrorScheduler();
    mock.restoreAll();
    await host.stop();
    keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
    invalidateSharedNotebookCache();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const linkFindings = async () => (await verifyNotebook("Shared")).findings.filter((finding) => finding.code === "linkNoFile").map((finding) => finding.path);

test("an externally inferred shared rename is followed by the shared note's link, and acknowledged", () => withShared(async ({ host, local, read }) => {
  host.put("paper.pdf", "%PDF-1.4 A");
  host.put("reader.md", "[Paper](paper.pdf)\n");
  local("Local/reader.md", "[Paper](Shared/paper.pdf)\n");
  host.move("paper.pdf", "moved.pdf");

  const drained = await drainSharedRecordTransitions("Shared");

  assert.equal(drained.applied, 1);
  assert.deepEqual(host.acked, [1]);
  assert.equal(host.texts.get("reader.md"), "[Paper](moved.pdf)\n", "the shared note follows through the host");
  assert.deepEqual(host.edited, ["reader.md"]);
  assert.equal(read("Local/reader.md"), "[Paper](Shared/moved.pdf)\n", "a local note follows on disk");
  assert.deepEqual(await linkFindings(), []);
}));

test("a shared note the drain could not update keeps the transition unacknowledged; the next drain follows the links", () => withShared(async ({ host }) => {
  host.put("paper.pdf", "%PDF-1.4 A");
  host.put("reader.md", "[Paper](paper.pdf)\n");
  host.move("paper.pdf", "moved.pdf");
  // The note cannot be read for now (the host does not know it).
  const kept = host.texts.get("reader.md")!;
  host.texts.delete("reader.md");
  host.blobs.add("reader.md");

  const first = await drainSharedRecordTransitions("Shared");

  assert.deepEqual(host.acked, [], "not acknowledged while the links are behind");
  assert.equal(first.applied, 0);
  assert.ok(first.unfinished.length > 0);

  host.blobs.delete("reader.md");
  host.texts.set("reader.md", kept);
  const second = await drainSharedRecordTransitions("Shared");

  assert.equal(second.applied, 1);
  assert.deepEqual(host.acked, [1]);
  assert.equal(host.texts.get("reader.md"), "[Paper](moved.pdf)\n");
}));

test("a shared note this account cannot edit is reported by Check Notebook, and the transition is still acknowledged", () => withShared(async ({ host }) => {
  host.put("paper.pdf", "%PDF-1.4 A");
  host.put("reader.md", "[Paper](paper.pdf)\n");
  host.role = "viewer";
  host.move("paper.pdf", "moved.pdf");

  const drained = await drainSharedRecordTransitions("Shared");

  assert.equal(drained.applied, 1);
  assert.deepEqual(host.edited, []);
  assert.deepEqual(await linkFindings(), ["Shared/reader.md"]);
}));

test("Check Notebook reports a shared link to a path the manifest retired even when an old copy is on disk", () => withShared(async ({ host, copy }) => {
  host.put("paper.pdf", "%PDF-1.4 A");
  host.put("reader.md", "[Paper](paper.pdf)\n");
  host.move("paper.pdf", "moved.pdf");
  copy("paper.pdf", "%PDF-1.4 B");

  assert.deepEqual(await linkFindings(), ["Shared/reader.md"]);
}));

test("a shared note linking to a file the manifest lists is not reported", () => withShared(async ({ host }) => {
  host.put("paper.pdf", "%PDF-1.4 A");
  host.put("reader.md", "[Paper](paper.pdf)\n");

  assert.deepEqual(await linkFindings(), []);
}));

test("a move made through the app's own wrapper is rewritten once, not again by the drain", () => withShared(async ({ host, read }) => {
  host.put("a/other.md", "# Other\n");
  host.put("a/note.md", "[other](other.md)\n");

  await moveSharedFile("Shared/a/other.md", "Shared", "other.md");
  assert.equal(host.texts.get("a/note.md"), "[other](../other.md)\n");
  const editsAfterMove = [...host.edited];
  const drained = await drainSharedRecordTransitions("Shared");

  assert.deepEqual(host.edited, editsAfterMove, "the drain wrote nothing more");
  assert.equal(host.texts.get("a/note.md"), "[other](../other.md)\n");
  assert.equal(drained.unfinished.length, 0);
  void read;
}));
