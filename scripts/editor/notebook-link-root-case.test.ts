import assert from "node:assert/strict";
import { rename, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { resolveMarkdownFileLink } from "../../src/lib/markdown-file-links";
import { verifyNotebook } from "../../src/lib/storage/integrity";
import { notebookPath } from "../../src/lib/storage/paths";
import { getTree } from "../../src/lib/storage/tree";
import { withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";

// Check Notebook and the editor must agree on where a link goes. The oracle
// checks names against exact directory listings below the notebook root; the
// notebook's own name is held to the same rule (review of 2026-12-02).

async function volumeIgnoresCase(notebook: string) {
  const original = notebookPath(notebook);
  const aliased = path.join(path.dirname(original), path.basename(original).toLowerCase());
  const [first, alias] = await Promise.all([stat(original), stat(aliased).catch(() => null)]);
  return alias !== null && first.dev === alias.dev && first.ino === alias.ino;
}

const problems = async (notebook: string) =>
  (await verifyNotebook(notebook)).findings.filter((finding) => finding.severity !== "info").map((finding) => finding.code);

test("a link to a notebook renamed outside the app by case only reports no file, as the editor finds none", (context) => withTemporaryLibrary(["RootName", "Reader"], async () => {
  if (!(await volumeIgnoresCase("RootName"))) { context.skip("The fixture requires a case-insensitive volume."); return; }
  await writeLibraryFile("RootName/paper.md", "# Paper\n");
  await writeLibraryFile("Reader/index.md", "[Old](RootName/paper.md)\n[New](rootname/paper.md)\n");
  await rename(notebookPath("RootName"), path.join(path.dirname(notebookPath("RootName")), "rootname"));
  const tree = await getTree();
  const files = tree.notebooks.find((notebook) => notebook.name === "rootname")!.children.filter((node) => node.kind === "file");
  assert.equal(resolveMarkdownFileLink("RootName/paper.md", "Reader/index.md", files), null);
  assert.equal(resolveMarkdownFileLink("rootname/paper.md", "Reader/index.md", files)?.file.path, "rootname/paper.md");
  const report = await verifyNotebook("Reader");
  const missing = report.findings.filter((finding) => finding.code === "linkNoFile");
  // Only the old spelling is reported; the correct-case link passes.
  assert.equal(missing.length, 1);
  assert.match(missing[0].message, /RootName\/paper\.md/);
}));

test("an ordinary library-path link and a note-relative link are not flagged", () => withTemporaryLibrary(["Nb", "Docs"], async () => {
  await writeLibraryFile("Docs/paper.md", "# Library\n");
  await writeLibraryFile("Nb/folder/local.md", "# Local\n");
  await writeLibraryFile("Nb/folder/index.md", "[Lib](Docs/paper.md)\n[Rel](local.md)\n");
  assert.deepEqual(await problems("Nb"), []);
}));
