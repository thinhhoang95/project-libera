import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { ReviewDocument } from "../../src/lib/markdown-review";
import { pythonSidecarPath } from "../../src/lib/python/sidecar";
import { moveFilesToDirectory } from "../../src/lib/storage/batch-files";
import { localFileIdentity } from "../../src/lib/storage/file-identity";
import { copyFileToDirectory, createFolder } from "../../src/lib/storage/files";
import { writeMarkdownHtmlEmbed } from "../../src/lib/storage/html-embeds";
import { markdownImageSources } from "../../src/lib/storage/markdown-assets";
import { addReviewThreads } from "../../src/lib/storage/markdown-reviews";
import { filePathFromParts, getAdminRoot, getStateRoot } from "../../src/lib/storage/paths";
import { inspectReviewDocuments } from "../../src/lib/storage/review-files";
import { getFileNode } from "../../src/lib/storage/tree";
import { splitLibraryPath, withTemporaryLibrary, writeAt, writeLibraryFile } from "./notebook-test-helpers";

const pythonCode = (note: string) => path.join(getAdminRoot(), ...pythonSidecarPath(note).split("/"));
async function item(relative: string) {
  const { notebook, parts } = splitLibraryPath(relative);
  return { path: relative, fileId: localFileIdentity(await getFileNode(notebook, parts)) };
}

test("a copied note's review snapshot follows the copied images", () => withTemporaryLibrary(["Src", "Dst"], async () => {
  await writeLibraryFile("Src/a.md", "# A\n");
  const payload = await writeMarkdownHtmlEmbed("Src/a.md", [{ file: new File(["<html></html>"], "index.html"), path: "index.html" }]);
  const text = `# A\n\n${payload.markdown}\n`;
  await writeLibraryFile("Src/a.md", text);
  await addReviewThreads("Src/a.md", text, [{ range: { start: 0, end: 3 }, text: "c" }]);
  await copyFileToDirectory("Src/a.md", "Dst", "copy.md");
  const copied = await readFile(filePathFromParts("Dst", ["copy.md"]), "utf8");
  const [newSource] = markdownImageSources(copied);
  const [oldSource] = markdownImageSources(text);
  assert.notEqual(newSource, oldSource);
  const review = (await inspectReviewDocuments<ReviewDocument>(getStateRoot(), "Dst/copy.md"))?.[0];
  assert.ok(review, "the copy has a review");
  assert.ok(review.snapshot.includes(newSource), "snapshot points at the copied image");
  assert.ok(!review.snapshot.includes(oldSource), "snapshot no longer points at the original image");
}));

test("a batch move carries links to a moved note's Python code", () => withTemporaryLibrary(["Nb"], async () => {
  await createFolder("Nb", "dest");
  await writeLibraryFile("Nb/n.md", "x\n");
  await writeAt(pythonCode("Nb/n.md"), "print(1)\n");
  const oldLink = `/api/files/raw/${pythonSidecarPath("Nb/n.md")}`;
  await writeLibraryFile("Nb/ref.md", `[code](${oldLink})\n`);
  await moveFilesToDirectory([await item("Nb/n.md")], "Nb/dest");
  const ref = await readFile(filePathFromParts("Nb", ["ref.md"]), "utf8");
  assert.ok(ref.includes(pythonSidecarPath("Nb/dest/n.md")), `link follows the moved code: ${ref}`);
}));
