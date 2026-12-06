// Review 12-06: migrating notes that embed a lone .html page, and verifying a lone page's record.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";
import { verifyHtmlBundle } from "../../src/lib/storage/html-embeds";
import { planMigration, runMigration, type MigrationRequest } from "../../src/lib/storage/migration";
import { notebookPath } from "../../src/lib/storage/paths";

test("migration: a note embedding a lone .html page migrates although other files sit beside the page", () => withTemporaryLibrary(["Src", "Dst"], async () => {
  await writeLibraryFile("Src/Source/demo.html", "<!doctype html><title>x</title>");
  await writeLibraryFile("Src/Source/other.txt", "neighbour");
  await writeLibraryFile("Src/Source/note.md", "# N\n\n![Demo](/api/files/raw/Src/Source/demo.html)\n");
  const request: MigrationRequest = { source: "Src", paths: ["Src/Source/note.md"], destination: { notebook: "Dst" } };
  const plan = await planMigration(request);
  assert.deepEqual(plan.blockers, []);
  const result = await runMigration(request, plan.token);
  assert.equal(result.check, "clean", JSON.stringify([result.missing, result.leftovers, result.bookkeeping]));
  assert.ok(existsSync(path.join(notebookPath("Dst"), "note.md")) || existsSync(path.join(notebookPath("Dst"), "Source", "note.md")));
}));

test("verifyHtmlBundle: a lone page's source folder may hold other files; a changed page is still caught", () => withTemporaryLibrary(["Src"], async () => {
  const folder = path.join(notebookPath("Src"), "Source");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "demo.html"), "abc");
  await writeFile(path.join(folder, "other.txt"), "x");
  const record = { key: "file:Src/Source/demo.html", source: folder, destination: folder, files: [{ path: "demo.html", size: 3, hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" }] };
  assert.deepEqual(await verifyHtmlBundle(record, "source"), []);
  await writeFile(path.join(folder, "demo.html"), "abd");
  assert.deepEqual(await verifyHtmlBundle(record, "source"), ["demo.html (changed)"]);
  assert.equal(await readFile(path.join(folder, "other.txt"), "utf8"), "x");
}));
