// Moving and copying HTML embed bundles between notebooks (docs/features/charts-and-live-html.md, "Lifecycle"):
// one copy per source bundle, no partial copies, a migration that retires a source only after the destination
// holds every member, owned bundles of unsaved drafts, and the shared-notebook copy rules.

import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";
import { copyFileIntoSharedDirectory } from "../../src/lib/collab/shared-writes";
import { copyFileToDirectory, moveFile } from "../../src/lib/storage/files";
import { writeMarkdownHtmlEmbed } from "../../src/lib/storage/html-embeds";
import { copyMarkdownImageAssets, markdownImageSources, type MarkdownAssetBatch } from "../../src/lib/storage/markdown-assets";
import { listInterruptedMigrations, planMigration, resumeMigration, runMigration, setMigrationFaultForTests, type MigrationRequest } from "../../src/lib/storage/migration";
import { filePathFromParts, getAdminRoot, notebookPath } from "../../src/lib/storage/paths";

const withLibrary = (run: () => Promise<void>) => withTemporaryLibrary(["Src", "Dst"], run);
const file = writeLibraryFile;
/** A file anywhere in a notebook, `_assets` included (the library path rules refuse that name). */
async function asset(relative: string, content: string) {
  const [notebook, ...parts] = relative.split("/");
  const target = path.join(notebookPath(notebook), ...parts);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}
const read = (target: string) => readFile(target, "utf8");
const upload = (name: string, body: string) => ({ file: new File([body], name), path: name });
const PAGE = (title: string) => `<!doctype html><html><head><title>${title}</title><script src="app.js"></script></head><body></body></html>`;
const assets = (notebook: string, ...parts: string[]) => path.join(notebookPath(notebook), "_assets", ...parts);
const bundlesIn = async (directory: string) => (await readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith("@html"));

/** A note in Src embedding two pages of one bundle (index.html and other.html, sharing app.js). */
async function noteWithTwoPages() {
  await file("Src/a.md", "# A\n");
  const payload = await writeMarkdownHtmlEmbed("Src/a.md", [upload("index.html", PAGE("One")), upload("other.html", PAGE("Two")), upload("app.js", "script"), upload("data/x.json", "{}")]);
  const folder = payload.assetPath.split("/").slice(0, -1).join("/");
  const text = `# A\n\n${payload.markdown}\n\n![Two](${folder}/other.html)\n`;
  await file("Src/a.md", text);
  return { text, folder, bundle: assets("Src", ...folder.split("/").slice(1)) };
}

test("two pages of one bundle copy the bundle once", () => withLibrary(async () => {
  await noteWithTwoPages();
  await copyFileToDirectory("Src/a.md", "Dst", "copy.md");
  const copied = await read(filePathFromParts("Dst", ["copy.md"]));
  const [first, second] = markdownImageSources(copied);
  assert.equal(path.dirname(first), path.dirname(second), "both pages are in one folder");
  assert.equal((await bundlesIn(assets("Dst", "copy"))).length, 1, "one bundle in the destination");
  const folder = assets("Dst", "copy", (await bundlesIn(assets("Dst", "copy")))[0]);
  for (const member of ["index.html", "other.html", "app.js", "data/x.json"]) assert.ok(existsSync(path.join(folder, member)), member);
  assert.match(first, /index\.html$/);
  assert.match(second, /other\.html$/);
}));

test("a bundle that carries the shared-origin mark keeps it in its copy, outside the inventory", () => withLibrary(async () => {
  const { bundle } = await noteWithTwoPages();
  await writeFile(path.join(bundle, ".libera-embed-origin.json"), JSON.stringify({ shared: true, notebook: "Team" }));
  await copyFileToDirectory("Src/a.md", "Dst", "copy.md");
  const folder = assets("Dst", "copy", (await bundlesIn(assets("Dst", "copy")))[0]);
  assert.deepEqual(JSON.parse(await read(path.join(folder, ".libera-embed-origin.json"))), { shared: true, notebook: "Team" });
  // A bundle without the mark gets none.
  await rm(path.join(bundle, ".libera-embed-origin.json"));
  await copyFileToDirectory("Src/a.md", "Dst", "plain.md");
  const plain = assets("Dst", "plain", (await bundlesIn(assets("Dst", "plain")))[0]);
  assert.ok(!existsSync(path.join(plain, ".libera-embed-origin.json")));
}));

test("a page already missing stays in its original namespace and the note still copies", () => withLibrary(async () => {
  const { bundle } = await noteWithTwoPages();
  await rm(bundle, { recursive: true });
  await copyFileToDirectory("Src/a.md", "Dst", "copy.md");
  const copied = await read(filePathFromParts("Dst", ["copy.md"]));
  for (const source of markdownImageSources(copied)) assert.match(source, /^\/api\/markdown-assets\/raw\?document=Src%2Fa\.md&asset=/);
  assert.deepEqual(await bundlesIn(assets("Dst", "copy")), []);
}));

test("a failure while copying removes the partial bundle and fails the copy", async (t) => {
  for (const [name, damage] of [
    ["a member changes", async (member: string) => appendFile(member, "more")],
    ["a member vanishes", async (member: string) => rm(member)],
  ] as const) {
    await t.test(name, () => withLibrary(async () => {
      const { text, bundle } = await noteWithTwoPages();
      const batch: MarkdownAssetBatch = {
        moved: new Map(), copied: new Map(), bundles: new Map(),
        // Between the inventory and the first write: the fault.
        onBundle: async () => { await damage(path.join(bundle, "data", "x.json")); },
      };
      await assert.rejects(copyMarkdownImageAssets("Src/a.md", "Dst/copy.md", text, false, batch), (error: Error & { status?: number }) => error.status === 409 && /could not be copied completely/.test(error.message));
      assert.deepEqual(await bundlesIn(assets("Dst", "copy")), [], "no partial bundle is left");
      assert.ok(!existsSync(assets("Dst", "copy")) || (await readdir(assets("Dst", "copy"))).length === 0);
    }));
  }
});

test("a bundle owned by an unsaved draft moves with its note, as a unit", () => withLibrary(async () => {
  await file("Src/a.md", "# A\n");
  const payload = await writeMarkdownHtmlEmbed("Src/a.md", [upload("my page.html", PAGE("Draft")), upload("app.js", "script")]);
  // The saved text does not embed it (the drop is only in the editor's draft).
  const result = await copyMarkdownImageAssets("Src/a.md", "Dst/b.md", "# A\n", true);
  const [folder] = await bundlesIn(assets("Dst", "b"));
  assert.ok(folder, "the bundle was copied");
  assert.ok(existsSync(path.join(assets("Dst", "b", folder), "app.js")));
  const address = result.imageSources[payload.assetPath];
  assert.ok(address, "the draft's address (percent-encoded as dropped) maps to the copy");
  assert.match(address, new RegExp(`${folder}/my%20page\\.html$`));
  await result.discard();
  assert.deepEqual(await bundlesIn(assets("Dst", "b")), []);
}));

test("copying a note with HTML pages into a shared notebook is refused before anything is written", () => withLibrary(async () => {
  const { text } = await noteWithTwoPages();
  await assert.rejects(copyFileIntoSharedDirectory("Src/a.md", "Dst"), (error: Error & { clientCode?: string; status?: number }) => error.clientCode === "htmlEmbedSharedCopy" && error.status === 409 && /embeds HTML pages/.test(error.message));
  assert.deepEqual(await readdir(notebookPath("Dst")).then((names) => names.filter((name) => !name.startsWith("."))), []);
  assert.equal(await read(filePathFromParts("Src", ["a.md"])), text);
}));

const request = (paths: string[]): MigrationRequest => ({ source: "Src", paths, destination: { notebook: "Dst" } });

test("migration: a bundle is copied once for two notes and the source bundle goes with the notes", () => withLibrary(async () => {
  const { bundle, folder } = await noteWithTwoPages();
  await file("Src/b.md", `# B\n\n![One](${folder}/index.html)\n`);
  const plan = await planMigration(request(["Src/a.md", "Src/b.md"]));
  assert.deepEqual(plan.blockers, []);
  const result = await runMigration(request(["Src/a.md", "Src/b.md"]), plan.token);
  assert.equal(result.check, "clean", JSON.stringify([result.missing, result.leftovers, result.bookkeeping]));
  assert.ok(!existsSync(bundle), "the source bundle was pruned");
  const [a, b] = await Promise.all([read(filePathFromParts("Dst", ["a.md"])), read(filePathFromParts("Dst", ["b.md"]))]);
  const folders = new Set([...markdownImageSources(a), ...markdownImageSources(b)].map((source) => path.dirname(source)));
  assert.equal(folders.size, 1, "one destination folder for the bundle");
}));

test("migration: a member lost at the destination keeps the source bundle and is reported incomplete", () => withLibrary(async () => {
  const { bundle } = await noteWithTwoPages();
  const plan = await planMigration(request(["Src/a.md"]));
  setMigrationFaultForTests((point) => { if (point === "published:Src/a.md") throw Object.assign(new Error("simulated crash"), { crash: true }); });
  try { await runMigration(request(["Src/a.md"]), plan.token); } catch (error) { assert.match((error as Error).message, /simulated crash/); } finally { setMigrationFaultForTests(null); }
  const [interrupted] = await listInterruptedMigrations();
  const [folder] = await bundlesIn(assets("Dst", "a"));
  assert.ok(folder, "the bundle was copied before the note was published");
  await rm(path.join(assets("Dst", "a", folder), "app.js"));
  const resumed = await resumeMigration(interrupted.id, "continue");
  assert.equal(resumed.state, "done");
  assert.notEqual(resumed.check, "clean");
  assert.ok((resumed.missing ?? []).some((entry) => /app\.js \(missing\)/.test(entry)), JSON.stringify(resumed.missing));
  assert.ok(existsSync(path.join(bundle, "app.js")), "the source bundle was not pruned");
  assert.ok(resumed.bookkeeping.some((entry) => /HTML page files were not all copied/.test(entry)));
}));

test("migration: a source member changed after staging stops the note before it is published", () => withLibrary(async () => {
  const { bundle } = await noteWithTwoPages();
  const plan = await planMigration(request(["Src/a.md"]));
  setMigrationFaultForTests((point) => {
    if (point !== "staged:Src/a.md") return;
    // Synchronously, between staging and publication.
    appendFileSync(path.join(bundle, "app.js"), " changed");
  });
  let outcome: { state?: string; error?: string } | Error;
  try { outcome = await runMigration(request(["Src/a.md"]), plan.token); } catch (error) { outcome = error as Error; } finally { setMigrationFaultForTests(null); }
  const message = outcome instanceof Error ? outcome.message : outcome.error ?? "";
  assert.match(message, /do not match its source/);
  assert.ok(existsSync(filePathFromParts("Src", ["a.md"])), "the note is still in the source");
  assert.ok(!existsSync(filePathFromParts("Dst", ["a.md"])), "and was not published");
  assert.ok(existsSync(path.join(bundle, "app.js")));
}));

test("migration: an older journal without bundle records still resumes", () => withLibrary(async () => {
  await noteWithTwoPages();
  const plan = await planMigration(request(["Src/a.md"]));
  setMigrationFaultForTests((point) => { if (point === "published:Src/a.md") throw Object.assign(new Error("simulated crash"), { crash: true }); });
  try { await runMigration(request(["Src/a.md"]), plan.token); } catch { /* the crash */ } finally { setMigrationFaultForTests(null); }
  const [interrupted] = await listInterruptedMigrations();
  const journalPath = path.join(getAdminRoot(), ".libera", "migrations", `${interrupted.id}.json`);
  const journal = JSON.parse(await read(journalPath)) as { items: { bundles?: unknown }[] };
  assert.ok(journal.items[0].bundles, "the new journal records the bundle");
  for (const item of journal.items) delete item.bundles;
  await mkdir(path.dirname(journalPath), { recursive: true });
  await writeFile(journalPath, JSON.stringify(journal));
  const resumed = await resumeMigration(interrupted.id, "continue");
  assert.equal(resumed.state, "done");
}));

test("a literal raw link to a note's Python script follows a rename of the note", () => withLibrary(async () => {
  await file("Src/a.md", "# A\n");
  await asset("Src/_assets/a.md/a.py", "print(1)\n");
  await file("Src/b.md", "[code](/api/files/raw/Src/_assets/a.md/a.py)\n");
  await moveFile("Src/a.md", "Src", "c.md");
  assert.ok(existsSync(path.join(notebookPath("Src"), "_assets", "c.md", "c.py")), "the script moved");
  assert.equal(await read(filePathFromParts("Src", ["b.md"])), "[code](/api/files/raw/Src/_assets/c.md/c.py)\n");
}));

test("migration: a literal raw link to a moved note's Python script follows it to the new notebook", () => withLibrary(async () => {
  await file("Src/a.md", "# A\n");
  await asset("Src/_assets/a.md/a.py", "print(1)\n");
  await file("Src/b.md", "[code](/api/files/raw/Src/_assets/a.md/a.py)\n");
  const plan = await planMigration(request(["Src/a.md"]));
  const result = await runMigration(request(["Src/a.md"]), plan.token);
  assert.equal(result.state, "done");
  assert.ok(existsSync(path.join(notebookPath("Dst"), "_assets", "a.md", "a.py")), "the script moved");
  assert.equal(await read(filePathFromParts("Src", ["b.md"])), "[code](/api/files/raw/Dst/_assets/a.md/a.py)\n");
}));

test("figures the note's Python made at an earlier path are carried with it", () => withLibrary(async () => {
  const figure = "_assets/old/py-c1.1.abcdef0123.png";
  await asset("Src/_assets/a.md/a.py", `print(1)\n\n# Libera Python figure sources: ${JSON.stringify([figure])}\n`);
  await asset(`Src/${figure}`, "png");
  await file("Src/a.md", "# A\n");
  const result = await copyMarkdownImageAssets("Src/a.md", "Dst/a.md", "# A\n", true);
  assert.ok(result.imageSources[figure], "the historical figure is carried");
  assert.ok(existsSync(path.join(notebookPath("Dst"), "_assets", "a.md", "py-c1.1.abcdef0123.png")), "into the copy's own figure folder");
}));
