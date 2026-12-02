import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/html-embeds/route";
import { RunSnapshots } from "../../src/lib/agent/snapshots";
import { ALL_TOOLS, type ToolContext } from "../../src/lib/agent/tools";
import { createSessionToken, SESSION_COOKIE_NAME } from "../../src/lib/auth";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { filePathFromParts, notebookPath } from "../../src/lib/storage/paths";

// Trust of embedded HTML pages: the lookup decides from the paths (a shared
// note, or a shared page embedded by any address), and the agent edits only the
// bundles the open note embeds.

const PAGE = "<!doctype html><title>Page</title><p>Hello</p>";

async function withLibrary(run: () => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-html-trust-"));
  const previous = process.env.LIBERA_DATA_DIR;
  process.env.LIBERA_DATA_DIR = directory;
  invalidateSharedNotebookCache();
  try {
    await createNotebook("Local");
    await createNotebook("Shared");
    await put(path.join(notebookPath("Shared"), ".libera-shared.json"), JSON.stringify({ projectId: "prj_test", manifestDocId: "doc_manifest", serverUrl: "https://collab.test", accountId: "acc_test", sharedAt: "2026-11-07T00:00:00Z", folderId: "fld_test", writer: "inst_other" }));
    invalidateSharedNotebookCache();
    await run();
  } finally {
    invalidateSharedNotebookCache();
    if (previous === undefined) delete process.env.LIBERA_DATA_DIR;
    else process.env.LIBERA_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

async function put(target: string, content: string) {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

const file = (library: string) => {
  const [notebook, ...parts] = library.split("/");
  return filePathFromParts(notebook, parts);
};

async function lookup(document: string, source: string, consent = false) {
  const query = new URLSearchParams({ document, source });
  if (consent) query.set("consent", "1");
  const request = new NextRequest(`http://localhost/api/html-embeds?${query}`, { headers: { cookie: `${SESSION_COOKIE_NAME}=${createSessionToken()}` } });
  const response = await GET(request);
  return { status: response.status, body: (await response.json()) as { url?: string; shared?: boolean; error?: string } };
}

const raw = (library: string) => `/api/files/raw/${library.split("/").map(encodeURIComponent).join("/")}`;

test("lookup: a local note and a local page get a URL", () => withLibrary(async () => {
  await put(file("Local/a.md"), "# A\n");
  await put(file("Local/_assets/a/p@html/page.html"), PAGE);
  const result = await lookup("Local/a.md", "_assets/a/p@html/page.html");
  assert.equal(result.status, 200);
  assert.match(result.body.url ?? "", /^\/api\/html-embeds\//);
  assert.equal(result.body.shared, undefined);
}));

test("lookup: a shared note's page is gated until consent", () => withLibrary(async () => {
  await put(file("Shared/a.md"), "# A\n");
  await put(file("Shared/_assets/a/p@html/page.html"), PAGE);
  const gated = await lookup("Shared/a.md", "_assets/a/p@html/page.html");
  assert.deepEqual(gated.body, { shared: true });
  const allowed = await lookup("Shared/a.md", "_assets/a/p@html/page.html", true);
  assert.match(allowed.body.url ?? "", /^\/api\/html-embeds\//);
}));

test("lookup: a local note embedding a shared page by raw address is gated", () => withLibrary(async () => {
  await put(file("Local/a.md"), "# A\n");
  await put(file("Shared/_assets/b/p@html/page.html"), PAGE);
  const source = raw("Shared/_assets/b/p@html/page.html");
  assert.deepEqual((await lookup("Local/a.md", source)).body, { shared: true });
  assert.ok((await lookup("Local/a.md", source, true)).body.url);
  const viaAssetRoute = `/api/markdown-assets/raw?document=${encodeURIComponent("Shared/b.md")}&asset=${encodeURIComponent("_assets/b/p@html/page.html")}`;
  assert.deepEqual((await lookup("Local/a.md", viaAssetRoute)).body, { shared: true });
}));

test("lookup: a shared note embedding a local page is gated", () => withLibrary(async () => {
  await put(file("Shared/a.md"), "# A\n");
  await put(file("Local/_assets/c/p@html/page.html"), PAGE);
  assert.deepEqual((await lookup("Shared/a.md", raw("Local/_assets/c/p@html/page.html"))).body, { shared: true });
}));

test("lookup: a missing page is still 404, shared or not", () => withLibrary(async () => {
  await put(file("Shared/a.md"), "# A\n");
  assert.equal((await lookup("Shared/a.md", "_assets/a/none@html/page.html")).status, 404);
}));

function makeContext(overrides: Partial<ToolContext> = {}) {
  const context: ToolContext = {
    permission: "open-files",
    skills: [],
    loadedSkills: new Set(),
    skillState: new Map(),
    notebook: "Local",
    notebooks: ["Local", "Shared"],
    openFiles: new Set(["Local/Renamed.md"]),
    drafts: new Map(),
    fileState: new Map(),
    tasks: [],
    snapshots: new RunSnapshots(`run-${Math.random().toString(36).slice(2, 12)}`),
    changed: new Map(),
    maxResultChars: 40_000,
    signal: new AbortController().signal,
    emit: () => {},
    model: "test/html-embeds-trust",
    ...overrides,
  };
  return context;
}

const editTool = ALL_TOOLS.find((tool) => tool.name === "Edit")!;
const readTool = ALL_TOOLS.find((tool) => tool.name === "Read")!;
async function attempt(context: ToolContext, target: string) {
  await readTool.run({ file_path: target }, context);
  return editTool.run({ file_path: target, old_string: "Hello", new_string: "Edited" }, context);
}

test("agent: edits only the bundles the open note embeds, after a rename and for twin names", () => withLibrary(async () => {
  // The note was "Old.md" when its page was dropped; the folder kept that name.
  await put(file("Local/Renamed.md"), "# N\n\n![Old page](_assets/Old/p@html/page.html)\n");
  await put(file("Local/_assets/Old/p@html/page.html"), PAGE);
  await put(file("Local/_assets/Old/other@html/page.html"), PAGE);
  await put(file("Local/_assets/Renamed/mine@html/page.html"), PAGE);
  const context = makeContext();
  await attempt(context, "Local/_assets/Old/p@html/page.html");
  await assert.rejects(() => attempt(context, "Local/_assets/Old/other@html/page.html"), /only modify files that are open/);
  await assert.rejects(() => attempt(context, "Local/_assets/Renamed/mine@html/page.html"), /only modify files that are open/);
}));

test("agent: the open draft decides what the note embeds", () => withLibrary(async () => {
  await put(file("Local/Renamed.md"), "# N\n");
  await put(file("Local/_assets/Renamed/p@html/page.html"), PAGE);
  const saved = makeContext();
  await assert.rejects(() => attempt(saved, "Local/_assets/Renamed/p@html/page.html"), /only modify files that are open/);
  const drafted = makeContext({ drafts: new Map([["Local/Renamed.md", "# N\n\n![P](_assets/Renamed/p@html/page.html)\n"]]) });
  await attempt(drafted, "Local/_assets/Renamed/p@html/page.html");
}));
