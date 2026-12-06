// Review 1206, integrity link checks: links across notebooks, annotation deep links across the shared boundary, and /api/files/raw addresses.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

import type { FileListEntry } from "../../src/lib/collab/local-api";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { createMarkdownFileLinkDestination } from "../../src/lib/markdown-file-links";
import { applyNotebookCleanup, planNotebookCleanup } from "../../src/lib/storage/cleanup";
import { verifyNotebook, type IntegrityReport } from "../../src/lib/storage/integrity";
import { reconcilePdfSidecars } from "../../src/lib/storage/pdf-sidecars";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { imageAnnotationsPath, pdfAnnotationsPath } from "../../src/lib/storage/paths";
import { applyNotebookRepair, planNotebookRepair } from "../../src/lib/storage/repair";
import { readWorkspaceMetadata, setFileTagsForPath, setStarredFilePath } from "../../src/lib/storage/workspace-metadata";

class Watcher extends EventEmitter {
  close() { /* nothing watched */ }
}

class StubHost {
  entries: FileListEntry[] = [];
  /** The host's answer to the file list: 200, or another status. */
  listStatus = 200;
  /** Called with each listing (1-based): may change `entries` to simulate a view that moves during the check. */
  onList: ((count: number) => void) | null = null;
  lists = 0;
  connection: "connected" | "offline" = "connected";
  reconcilePending = 0;
  statusAvailable = true;
  /** Ids of the live PDF's marks; null: the snapshot fails. */
  marks: string[] | null = [];
  snapshots = 0;
  private server: Server | null = null;
  url = "";
  readonly token = "test-token";

  async start() {
    this.server = createServer((request, response) => {
      request.on("data", () => undefined);
      request.on("end", () => {
        const send = (status: number, payload: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(payload)); };
        if (request.headers.authorization !== `Bearer ${this.token}`) return send(404, { error: { code: "not-found", message: "No route." } });
        const url = new URL(request.url ?? "", "http://host");
        if (/\/projects\/[^/]+\/file-entries$/.test(url.pathname)) {
          this.lists += 1;
          this.onList?.(this.lists);
          return this.listStatus === 200 ? send(200, { entries: this.entries }) : send(this.listStatus, { error: { code: "offline", message: "The notebook's file list has not loaded yet." } });
        }
        if (url.pathname === "/status") {
          if (!this.statusAvailable) return send(503, { error: { code: "offline", message: "No status." } });
          return send(200, { hostVersion: 1, connection: this.connection, account: null, pendingCommands: 0, projects: [{ projectId: "prj_test", name: "Shared", role: "owner", notebook: "Shared", revoked: false, reconcilePending: this.reconcilePending }] });
        }
        if (url.pathname === "/pdf-docs/resolve") return send(200, { docId: "doc_pdf", projectId: "prj_test", fileId: "fil_pdf", path: "Shared/p.pdf", role: "owner", readOnly: false, accountId: "acc_me" });
        if (url.pathname === "/pdf-docs/doc_pdf/snapshot") {
          this.snapshots += 1;
          return this.marks ? send(200, { marks: this.marks.map((id) => ({ id })) }) : send(503, { error: { code: "offline", message: "Not loaded." } });
        }
        return send(404, { error: { code: "not-found", message: "No route." } });
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop() { await new Promise<void>((resolve) => this.server?.close(() => resolve())); }
}

const OLD = 1;
const entry = (relative: string, extra: Partial<FileListEntry> = {}): FileListEntry => ({ fileId: `fil_${relative}`, path: relative, kind: "doc", updatedAt: OLD, ...extra });

async function withShared(options: { pdfLive?: boolean }, run: (fixture: { host: StubHost; root: string }) => Promise<void>) {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "libera-shared-oracle-")));
  const keys = ["LIBERA_DATA_DIR", "LIBERA_COLLAB_HOST_URL", "LIBERA_COLLAB_HOST_TOKEN"] as const;
  const saved = keys.map((key) => process.env[key]);
  const root = path.join(dataDir, "users", "admin", "Shared");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, ".libera-shared.json"), JSON.stringify({ projectId: "prj_test", serverUrl: "https://collab.example", accountId: "acc_me", manifestDocId: "doc_manifest", sharedAt: new Date().toISOString(), ...(options.pdfLive ? { pdfLive: true } : {}) }));
  const other = path.join(dataDir, "users", "admin", "SharedB");
  mkdirSync(other, { recursive: true });
  copyFileSync(path.join(root, ".libera-shared.json"), path.join(other, ".libera-shared.json"));
  invalidateSharedNotebookCache();
  const host = new StubHost();
  await host.start();
  process.env.LIBERA_DATA_DIR = dataDir;
  process.env.LIBERA_COLLAB_HOST_URL = host.url;
  process.env.LIBERA_COLLAB_HOST_TOKEN = host.token;
  mock.method(fs, "watch", () => new Watcher());
  try {
    await createNotebook("Local");
    await run({ host, root });
  } finally {
    mock.restoreAll();
    await host.stop();
    keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
    invalidateSharedNotebookCache();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function put(file: string, text: string | Buffer = "x") {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const linkFindings = (report: IntegrityReport) => report.findings.filter((finding) => finding.check === "links").map((finding) => `${finding.code}:${finding.path}`);

test("1206-3: a link from one shared notebook into another is not retired by the first one's file list", () => withShared({}, async ({ host, root }) => {
  put(path.join(root, "a.md"), "[Doc](SharedB/doc.md)\n");
  put(path.join(root, "..", "SharedB", "doc.md"), "doc\n");
  host.entries = [entry("a.md")];
  assert.deepEqual(linkFindings(await verifyNotebook("Shared")), []);
}));

test("1206-4: an annotation link into a live shared PDF from a local note is judged by the live marks", () => withShared({ pdfLive: true }, async ({ host, root }) => {
  const link = (id: string) => createMarkdownFileLinkDestination({ sourcePath: "Local/n.md", targetPath: "Shared/p.pdf", metadata: { v: 1, fileType: "pdf", viewState: { pdf: { selectedAnnotationId: id } } } });
  put(path.join(root, "p.pdf"), "%PDF-1");
  host.entries = [entry("p.pdf", { kind: "blob", blobHash: "b".repeat(64), size: 6 })];
  host.marks = ["live-1"];
  put(path.join(root, "..", "Local", "n.md"), `[a](${link("live-1")}) [b](${link("removed")})\n`);
  const report = await verifyNotebook("Local");
  assert.deepEqual(linkFindings(report), ["linkAnnotationGone:Local/n.md"]);
  assert.equal(host.snapshots, 1);
}));

test("1206-21: a /api/files/raw link needs the exact spelling and a file the shared list still has", () => withShared({}, async ({ host, root }) => {
  put(path.join(root, "a.md"), "[x](/api/files/raw/Shared/old.md) [y](/api/files/raw/Shared/keep.md)\n");
  put(path.join(root, "old.md"), "stale\n");
  put(path.join(root, "keep.md"), "keep\n");
  host.entries = [entry("a.md"), entry("keep.md")];
  const messages = (await verifyNotebook("Shared")).findings.filter((finding) => finding.check === "links").map((finding) => finding.message);
  assert.equal(messages.length, 1, messages.join("\n"));
  assert.ok(messages[0].includes("old.md"), "a retired copy is not the file");
  put(path.join(root, "..", "Local", "n.md"), "[p](/api/files/raw/Local/PIC.png) [q](/api/files/raw/Local/pic.png)\n");
  put(path.join(root, "..", "Local", "pic.png"), "png");
  const local = (await verifyNotebook("Local")).findings.filter((finding) => finding.check === "links").map((finding) => finding.message);
  assert.equal(local.length, 1, local.join("\n"));
  assert.ok(local[0].includes("PIC.png"), "a case-renamed target is not the file");
}));
