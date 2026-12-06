import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { applyNotebookCleanup, planNotebookCleanup } from "../../src/lib/storage/cleanup";
import { verifyNotebook } from "../../src/lib/storage/integrity";
import { filePathFromParts, pdfAnnotationsPath, workspaceMetadataPath } from "../../src/lib/storage/paths";
import { planNotebookRepair } from "../../src/lib/storage/repair";
import { setStarredFilePath } from "../../src/lib/storage/workspace-metadata";
import { withTemporaryLibrary, writeAt, writeLibraryFile } from "./notebook-test-helpers";

const at = (relative: string) => { const [notebook, ...parts] = relative.split("/"); return filePathFromParts(notebook, parts); };
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
async function finderMove(from: string, to: string) {
  await mkdir(path.dirname(at(to)), { recursive: true });
  await rename(at(from), at(to));
}
async function annotatedPdf(relative: string, bytes: string) {
  await writeLibraryFile(relative, bytes);
  const [notebook, ...parts] = relative.split("/");
  await writeAt(pdfAnnotationsPath(notebook, parts), JSON.stringify({ annotations: [], comments: [], source: { size: bytes.length, contentHash: digest(bytes) }, seed: relative }));
}

test("records of a PDF moved to another notebook are not held as ambiguous: Acknowledge may clear them", () => withTemporaryLibrary(["Src", "Dst"], async () => {
  const bytes = "%PDF-1.4 the real document";
  await annotatedPdf("Src/first/Paper.pdf", bytes);
  await setStarredFilePath("Src/first/Paper.pdf", true);
  await finderMove("Src/first/Paper.pdf", "Dst/Paper.pdf");
  const plan = await planNotebookCleanup("Src");
  assert.ok(plan.items.some((item) => item.path === "Src/first/Paper.pdf"), "the star is offered");
  assert.ok(!plan.notes.some((note) => /more than one file/i.test(note)), plan.notes.join("|"));
  await applyNotebookCleanup("Src", plan.token);
  assert.deepEqual((await planNotebookCleanup("Src")).items, []);
}));

test("an unused @html bundle that a note's missing page moved to is kept, not offered for removal", () => withTemporaryLibrary(["Nb"], async () => {
  await writeLibraryFile("Nb/a.md", "![3](_assets/a/renamed@html/index.html)\n");
  await writeLibraryFile("Nb/_assets/a/renamed-2@html/index.html", "<!doctype html><p>x</p>");
  await writeLibraryFile("Nb/_assets/a/other@html/index2.html", "<!doctype html><p>y</p>");
  const report = await verifyNotebook("Nb", { now: Date.now() + 3 * 24 * 60 * 60 * 1000 });
  const unused = report.findings.filter((finding) => finding.code === "htmlEmbedUnused");
  const moved = unused.find((finding) => finding.path === "Nb/_assets/a/renamed-2@html");
  const other = unused.find((finding) => finding.path === "Nb/_assets/a/other@html");
  assert.ok(moved, "the renamed bundle is reported");
  assert.equal(moved.clear, undefined, "not offered for removal");
  assert.ok(other?.clear?.length, "an unrelated unused bundle still can be cleared");
}));

test("an unreadable stars-and-tags file stops a pairing that its records could change", () => withTemporaryLibrary(["Nb"], async () => {
  await annotatedPdf("Nb/old/a.pdf", "%PDF-1.4 doc");
  await finderMove("Nb/old/a.pdf", "Nb/new/a.pdf");
  assert.equal((await planNotebookRepair("Nb")).moves.length, 1);
  await writeFile(workspaceMetadataPath(), "{ not json");
  const plan = await planNotebookRepair("Nb");
  assert.deepEqual(plan.moves, []);
  assert.deepEqual(plan.unmatched.map((item) => item.reason), ["unread"]);
}));
