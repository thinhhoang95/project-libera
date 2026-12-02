import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyNotebookCleanup, planNotebookCleanup } from "../../src/lib/storage/cleanup";
import { deleteFile, updateMarkdownFile } from "../../src/lib/storage/files";
import { writeMarkdownHtmlEmbed } from "../../src/lib/storage/html-embeds";
import { verifyNotebook } from "../../src/lib/storage/integrity";
import {
  cleanupMarkdownImageAssets,
  deleteMarkdownImageSource,
  HTML_EMBED_PRUNE_GRACE_MS,
  HTML_EMBED_RETIRED_KEEP_MS,
  htmlEmbedBundlesWithoutPage,
  pruneUnusedMarkdownImageAssets,
  removeAgentCreatedFile,
  unreferencedMarkdownAssets,
} from "../../src/lib/storage/markdown-assets";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { filePathFromParts, notebookPath } from "../../src/lib/storage/paths";

const DAY = 24 * 60 * 60 * 1000;
const PAGE = `<!doctype html><html><head><title>T</title><script src="app.js"></script></head><body></body></html>`;

async function withLibrary(run: () => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-html-lifecycle-"));
  const previous = process.env.LIBERA_DATA_DIR;
  process.env.LIBERA_DATA_DIR = directory;
  try {
    await createNotebook("Notes");
    await createNotebook("Other");
    await run();
  } finally {
    if (previous === undefined) delete process.env.LIBERA_DATA_DIR;
    else process.env.LIBERA_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

async function note(relative: string, content = "# Note\n") {
  const [notebook, ...parts] = relative.split("/");
  const target = filePathFromParts(notebook, parts);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

/** A bundle written straight to disk (a folder dropped by sync, or left by an earlier version). */
async function bundle(notebook: string, folder: string, files: Record<string, string>) {
  const root = path.join(notebookPath(notebook), "_assets", ...folder.split("/"));
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(root, ...name.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  return root;
}

function upload(name: string, body: string, filePath = name) {
  return { file: new File([body], name), path: filePath };
}

test("a save while a page is being uploaded does not make the upload delete its own bundle", () => withLibrary(async () => {
  const target = await note("Notes/a.md");
  const slow = upload("chart.html", PAGE);
  const read = slow.file.arrayBuffer.bind(slow.file);
  // The note is saved the way every save is: written aside and renamed over it (a new inode).
  slow.file.arrayBuffer = async () => {
    await writeFile(`${target}.tmp`, "# Saved meanwhile\n");
    await rename(`${target}.tmp`, target);
    return read();
  };
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [slow, upload("app.js", "1")]);
  assert.ok(existsSync(path.join(notebookPath("Notes"), "_assets", "a", "chart@html", "chart.html")));
  assert.equal(payload.assetPath, "_assets/a/chart@html/chart.html");
}));

test("an upload whose note is deleted meanwhile still removes its bundle and fails", () => withLibrary(async () => {
  const target = await note("Notes/a.md");
  const slow = upload("chart.html", PAGE);
  const read = slow.file.arrayBuffer.bind(slow.file);
  slow.file.arrayBuffer = async () => { await rm(target); return read(); };
  await assert.rejects(writeMarkdownHtmlEmbed("Notes/a.md", [slow]), /document has changed/);
  assert.ok(!existsSync(path.join(notebookPath("Notes"), "_assets", "a", "chart@html")));
}));

test("a fresh bundle survives a save made from an older draft; it goes once the grace has passed", () => withLibrary(async () => {
  await note("Notes/a.md");
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE), upload("app.js", "1")]);
  const folder = path.join(notebookPath("Notes"), "_assets", "a", "chart@html");
  // An older draft (it never had the embed) is saved: the note on disk does not show the bundle yet.
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# Old draft\n", `# Old draft\n\n${payload.markdown}\n`);
  assert.ok(existsSync(path.join(folder, "chart.html")), "kept: brand new");
  assert.ok(!(await unreferencedMarkdownAssets("Notes"))?.length, "not reported either: an unsaved drop in its note's folder");
  // Later, still unsaved: abandoned.
  const later = Date.now() + HTML_EMBED_PRUNE_GRACE_MS + 1000;
  assert.deepEqual(await unreferencedMarkdownAssets("Notes", undefined, { now: later }), ["Notes/_assets/a/chart@html"], "one finding for the bundle");
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# Old draft\n", `# Old draft\n\n${payload.markdown}\n`, { now: later });
  assert.ok(!existsSync(folder));
}));

test("an explicit removal does not wait for the grace", () => withLibrary(async () => {
  const payload = (await note("Notes/a.md"), await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE)]));
  const folder = path.join(notebookPath("Notes"), "_assets", "a", "chart@html");
  await cleanupMarkdownImageAssets("Notes", [{ documentPath: "Notes/a.md", content: payload.markdown }], [], { keepRecentBundles: false });
  assert.ok(!existsSync(folder));
}));

test("deleting the note removes its fresh bundle; a save keeps a draft's bundle that was not saved yet", () => withLibrary(async () => {
  await note("Notes/a.md");
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE)]);
  const folder = path.join(notebookPath("Notes"), "_assets", "a", "chart@html");
  await updateMarkdownFile("Notes/a.md", `# A\n\n${payload.markdown}\n`);
  assert.ok(existsSync(folder));
  await deleteFile("Notes/a.md");
  assert.ok(!existsSync(folder), "the note is gone: so is its bundle, whatever its age");
}));

test("a bundle with nested pages, or no entry page, is found by its folder and listed once", () => withLibrary(async () => {
  await bundle("Notes", "gone/site@html", { "pages/index.html": PAGE, "js/app.js": "1", "tools/helper.py": "print(1)" });
  await bundle("Notes", "gone/data@html", { "data.json": "{}", "style.css": "a{}" });
  assert.deepEqual(await unreferencedMarkdownAssets("Notes"), ["Notes/_assets/gone/data@html", "Notes/_assets/gone/site@html"]);
  const report = await verifyNotebook("Notes");
  const findings = report.findings.filter((finding) => finding.check === "assets");
  assert.deepEqual(findings.map((finding) => finding.path).sort(), ["Notes/_assets/gone/data@html", "Notes/_assets/gone/site@html"]);
  assert.ok(findings.every((finding) => finding.code === "htmlEmbedUnused" && finding.clear?.length === 1), "the helper.py is no note's Python sidecar");
}));

test("a shown bundle is in use through any of its files, from any address form", () => withLibrary(async () => {
  await bundle("Notes", "a/site@html", { "pages/index.html": PAGE, "js/app.js": "1" });
  await note("Notes/a.md", "![Site](_assets/a/site@html/pages/index.html)\n");
  assert.deepEqual(await unreferencedMarkdownAssets("Notes"), []);
  await note("Notes/a.md", "# a\n");
  await bundle("Notes", "gone/site@html", { "index.html": PAGE, "app.js": "1" });
  await bundle("Notes", "b/site@html", { "index.html": PAGE, "app.js": "1" });
  await note("Other/o.md", "![x](/api/files/raw/Notes/_assets/b/site@html/app.js)\n");
  // Acknowledge: the other notebook shows one file of it, so the whole bundle stays.
  const plan = await planNotebookCleanup("Notes");
  assert.ok(!plan.items.some((item) => item.path.includes("b/site@html")), "held as a whole");
  assert.ok(plan.items.some((item) => item.path === "Notes/_assets/gone/site@html"));
  await applyNotebookCleanup("Notes", plan.token);
  assert.ok(existsSync(path.join(notebookPath("Notes"), "_assets", "b", "site@html", "app.js")));
  assert.ok(existsSync(path.join(notebookPath("Notes"), "_assets", "b", "site@html", "index.html")));
  assert.ok(!existsSync(path.join(notebookPath("Notes"), "_assets", "gone", "site@html")), "an unshown bundle is removed whole, files and folders");
}));

test("Acknowledge removes an unused bundle whole, and one in use nowhere is the only one", () => withLibrary(async () => {
  const root = await bundle("Notes", "gone/chart@html", { "index.html": PAGE, "app.js": "1", "data/data.json": "{}" });
  const plan = await planNotebookCleanup("Notes");
  assert.equal(plan.items.length, 1);
  assert.match(plan.items[0].consequence, /all its files/);
  const result = await applyNotebookCleanup("Notes", plan.token);
  assert.equal(result.outcomes.removed, 1);
  assert.ok(!existsSync(root));
}));

test("Check Notebook says a shown bundle has no page when its folder holds only other files", () => withLibrary(async () => {
  await bundle("Notes", "a/chart@html", { "app.js": "1" });
  await note("Notes/a.md", "![Chart](_assets/a/chart@html/app.js)\n");
  const report = await verifyNotebook("Notes");
  assert.ok(report.findings.some((finding) => finding.code === "htmlEmbedNoPage" && finding.path === "Notes/_assets/a/chart@html"));
}));

test("removing an embed from the note through the image route removes the bundle whole", () => withLibrary(async () => {
  await note("Notes/a.md");
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE), upload("app.js", "1")]);
  const folder = path.join(notebookPath("Notes"), "_assets", "a", "chart@html");
  await note("Notes/a.md", "# A\n");
  assert.deepEqual(await deleteMarkdownImageSource({ documentPath: "Notes/a.md", imageSource: payload.assetPath, nextMarkdown: "# A\n" }), { deleted: false }, "kept while brand new");
  assert.deepEqual(await deleteMarkdownImageSource({ documentPath: "Notes/a.md", imageSource: payload.assetPath, nextMarkdown: "# A\n", now: Date.now() + 2 * DAY }), { deleted: true });
  assert.ok(!existsSync(folder));
}));

test("a bundle that arrived here recently is kept even when its files carry old dates", () => withLibrary(async () => {
  const root = await bundle("Notes", "a/chart@html", { "index.html": PAGE });
  const old = new Date(Date.now() - 30 * DAY);
  await utimes(path.join(root, "index.html"), old, old);
  // utimes sets ctime to now: what the grace reads is when the entry changed here, not the date it carries.
  await note("Notes/a.md");
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# Note\n", "# Note\n");
  assert.ok(existsSync(root));
}));

test("a note in a shared notebook's local archive cannot put a bundle in the shared assets", () => withLibrary(async () => {
  await mkdir(path.join(notebookPath("Notes"), "_archive"), { recursive: true });
  await writeFile(path.join(notebookPath("Notes"), "_archive", "old.md"), "# old\n");
  await writeFile(path.join(notebookPath("Notes"), ".libera-shared.json"), JSON.stringify({ projectId: "prj_test", serverUrl: "https://collab.example", accountId: "acc_me", manifestDocId: "doc_manifest", sharedAt: new Date().toISOString() }));
  await assert.rejects(writeMarkdownHtmlEmbed("Notes/_archive/old.md", [upload("chart.html", PAGE)]), /shared/i);
  assert.ok(!existsSync(path.join(notebookPath("Notes"), "_assets")), "nothing was written");
}));

const retiredFolder = (notebook: string) => path.join(notebookPath(notebook), ".libera", "retired-html-embeds");

test("a bundle pruned on save is retired, not deleted; a later save that shows it again restores it; it is purged after a month", () => withLibrary(async () => {
  await note("Notes/a.md");
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE), upload("app.js", "1")]);
  const folder = path.join(notebookPath("Notes"), "_assets", "a", "chart@html");
  const shown = `# A\n\n${payload.markdown}\n`;
  await note("Notes/a.md", shown);
  const later = Date.now() + 2 * DAY;
  // The embed is removed and saved: pruned, but recoverable.
  await note("Notes/a.md", "# A\n");
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# A\n", shown, { now: later });
  assert.ok(!existsSync(folder), "no longer a live asset");
  assert.ok(existsSync(retiredFolder("Notes")));
  assert.deepEqual(await unreferencedMarkdownAssets("Notes", undefined, { now: later }), [], "the retired area is not an unused asset");
  // Undo in the editor brings the embed back; the next save restores the bundle.
  await note("Notes/a.md", shown);
  await pruneUnusedMarkdownImageAssets("Notes/a.md", shown, "# A\n", { now: later });
  assert.equal(await readFile(path.join(folder, "app.js"), "utf8"), "1");
  assert.ok(existsSync(path.join(folder, "chart.html")));
  assert.deepEqual(await readdir(retiredFolder("Notes")), [], "nothing left retired");
  // Retired again, then left for longer than the retention: purged.
  await note("Notes/a.md", "# A\n");
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# A\n", shown, { now: later });
  assert.equal((await readdir(retiredFolder("Notes"))).length, 1);
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# A\n", "# A\n", { now: later + HTML_EMBED_RETIRED_KEEP_MS + DAY });
  assert.deepEqual(await readdir(retiredFolder("Notes")), []);
}));

test("an explicit removal deletes at once and retires nothing", () => withLibrary(async () => {
  const payload = (await note("Notes/a.md"), await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE)]));
  await cleanupMarkdownImageAssets("Notes", [{ documentPath: "Notes/a.md", content: payload.markdown }], [], { keepRecentBundles: false });
  assert.ok(!existsSync(retiredFolder("Notes")));
}));

test("a previous raw address of this notebook's bundle seeds its removal", () => withLibrary(async () => {
  await bundle("Notes", "old/chart@html", { "index.html": PAGE, "app.js": "1" });
  const content = "![x](/api/files/raw/Notes/_assets/old/chart@html/index.html)\n";
  await cleanupMarkdownImageAssets("Notes", [{ documentPath: "Notes/gone.md", content }], [], { keepRecentBundles: false });
  assert.ok(!existsSync(path.join(notebookPath("Notes"), "_assets", "old", "chart@html")));
}));

test("deleting a bundle's page by its raw address removes the whole bundle, with the reference check", () => withLibrary(async () => {
  const root = await bundle("Notes", "a/chart@html", { "index.html": PAGE, "app.js": "1" });
  const source = "/api/files/raw/Notes/_assets/a/chart@html/index.html";
  await note("Other/o.md", "![x](/api/files/raw/Notes/_assets/a/chart@html/app.js)\n");
  assert.deepEqual(await deleteMarkdownImageSource({ documentPath: "Notes/a.md", imageSource: source, nextMarkdown: "# A\n", keepRecentBundles: false }), { deleted: false });
  assert.ok(existsSync(root), "another notebook shows a file of it");
  await rm(filePathFromParts("Other", ["o.md"]));
  assert.deepEqual(await deleteMarkdownImageSource({ documentPath: "Notes/a.md", imageSource: source, nextMarkdown: "# A\n", keepRecentBundles: false }), { deleted: true });
  assert.ok(!existsSync(root));
}));

test("removing a file an agent created keeps what a note shows or links to, and takes a created note's own assets", () => withLibrary(async () => {
  const root = await bundle("Notes", "a/chart@html", { "index.html": PAGE, "app.js": "1" });
  const page = path.join(root, "index.html");
  await note("Other/o.md", "[the chart](/api/files/raw/Notes/_assets/a/chart@html/app.js)\n");
  assert.equal(await removeAgentCreatedFile("Notes/_assets/a/chart@html/index.html", page, PAGE), "in-use", "a link to any file of the bundle keeps it");
  assert.ok(existsSync(page));
  await rm(filePathFromParts("Other", ["o.md"]));
  assert.equal(await removeAgentCreatedFile("Notes/_assets/a/chart@html/index.html", page, PAGE), "removed");
  assert.ok(!existsSync(page));
  // A created note goes with its bundle.
  const created = await note("Notes/b.md");
  const payload = await writeMarkdownHtmlEmbed("Notes/b.md", [upload("chart.html", PAGE)]);
  assert.equal(await removeAgentCreatedFile("Notes/b.md", created, payload.markdown), "removed");
  assert.ok(!existsSync(path.join(notebookPath("Notes"), "_assets", "b", "chart@html")));
}));

test("Check Notebook reports sync conflict copies in and beside a bundle", () => withLibrary(async () => {
  await bundle("Notes", "a/chart@html", { "chart.html": PAGE, "chart (1).html": PAGE, "chart-DESKTOP-4F2.html": PAGE, "data-2024.json": "{}", "data.json": "{}" });
  await bundle("Notes", "a/x@html", { "index.html": PAGE });
  await bundle("Notes", "a/x@html (1)", { "index.html": PAGE });
  await note("Notes/a.md", "![c](_assets/a/chart@html/chart.html)\n![x](_assets/a/x@html/index.html)\n");
  const report = await verifyNotebook("Notes");
  const copies = report.findings.filter((finding) => finding.code === "htmlEmbedConflictCopy").map((finding) => finding.path).sort();
  assert.deepEqual(copies, ["Notes/_assets/a/chart@html/chart (1).html", "Notes/_assets/a/chart@html/chart-DESKTOP-4F2.html", "Notes/_assets/a/x@html (1)"]);
}));

test("a page spelled differently on disk, moved in its bundle, or in a renamed bundle gets a repoint suggestion", () => withLibrary(async () => {
  await bundle("Notes", "a/case@html", { "Chart.html": PAGE });
  await bundle("Notes", "a/moved@html", { "pages/page.html": PAGE, "app.js": "1" });
  await bundle("Notes", "a/renamed-2@html", { "index.html": PAGE });
  await note("Notes/a.md", "![1](_assets/a/case@html/chart.html)\n![2](_assets/a/moved@html/page.html)\n![3](_assets/a/renamed@html/index.html)\n");
  const report = await verifyNotebook("Notes");
  const by = (code: string) => report.findings.filter((finding) => finding.code === code);
  assert.equal(by("htmlEmbedMovedPage").length, 2);
  assert.ok(by("htmlEmbedMovedPage").some((finding) => finding.params?.actual === "Notes/_assets/a/moved@html/pages/page.html"));
  assert.ok(by("htmlEmbedMovedPage").some((finding) => finding.params?.actual === "Notes/_assets/a/renamed-2@html/index.html"));
  assert.equal(by("htmlEmbedCaseMismatch").length, 1);
  assert.equal(by("htmlEmbedCaseMismatch")[0].params?.actual, "Notes/_assets/a/case@html/Chart.html");
  assert.ok(by("htmlEmbedCaseMismatch")[0].fix?.includes("Chart.html"));
}));

test("a shown bundle with only other files is found whatever the case of its address", () => withLibrary(async () => {
  await bundle("Notes", "a/chart@html", { "app.js": "1" });
  const content = "![c](_assets/A/Chart@html/app.js)\n";
  await note("Notes/a.md", content);
  assert.deepEqual(await htmlEmbedBundlesWithoutPage("Notes", [{ documentPath: "Notes/a.md", content }]), ["Notes/_assets/a/chart@html"]);
}));

test("Check Notebook and Acknowledge can be given the clock: an unsaved drop in its note's folder is abandoned a day on", () => withLibrary(async () => {
  await note("Notes/a.md");
  await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE)]);
  assert.deepEqual((await planNotebookCleanup("Notes")).items, []);
  const later = Date.now() + 2 * DAY;
  const plan = await planNotebookCleanup("Notes", { now: later });
  assert.equal(plan.items.length, 1);
  assert.equal((await applyNotebookCleanup("Notes", plan.token, { now: later })).outcomes.removed, 1);
  assert.ok(!existsSync(path.join(notebookPath("Notes"), "_assets", "a", "chart@html")));
}));
