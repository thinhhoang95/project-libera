import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { withTemporaryLibrary, writeLibraryFile, writeReferenceLibrary } from "./notebook-test-helpers";
import { renameNotebook } from "../../src/lib/storage/notebooks";
import { notebookPath } from "../../src/lib/storage/paths";
import { readWorkspaceMetadata, updateWorkspaceMetadata } from "../../src/lib/storage/workspace-metadata";

const star = (relative: string) => updateWorkspaceMetadata((current) => ({ ...current, starredFilePaths: [...current.starredFilePaths, relative] }));
const tag = (relative: string) => updateWorkspaceMetadata((current) => ({ ...current, fileTags: { ...current.fileTags, [relative]: ["x"] } }));
const moveAway = (name: string) => rename(notebookPath(name), path.join(path.dirname(notebookPath(name)), `former-${name}`));
const refused = (error: unknown) => {
  const failure = error as { status?: number; message?: string };
  assert.equal(failure.status, 409);
  assert.match(failure.message ?? "", /still has the .* of a notebook that was there before\. Check the notebook .* then rename again\./);
  return true;
};

test("renaming a notebook onto a name whose stale star is left is refused", () => withTemporaryLibrary(["Fresh", "Old"], async () => {
  await writeLibraryFile("Fresh/paper.pdf", "%PDF-1.4 A");
  await writeLibraryFile("Old/paper.pdf", "%PDF-1.4 B");
  await star("Old/paper.pdf");
  await moveAway("Old");
  await assert.rejects(renameNotebook("Fresh", "Old"), refused);
  assert.deepEqual((await readWorkspaceMetadata()).starredFilePaths, ["Old/paper.pdf"]);
  // Nothing moved.
  await writeLibraryFile("Fresh/still-here.md", "x");
}));

test("renaming a notebook onto a name whose stale tags are left is refused", () => withTemporaryLibrary(["Fresh", "Old"], async () => {
  await writeLibraryFile("Old/a.md", "a");
  await tag("Old/a.md");
  await moveAway("Old");
  await assert.rejects(renameNotebook("Fresh", "Old"), refused);
}));

test("renaming a notebook onto a name another library still attaches files of is refused", () => withTemporaryLibrary(["Fresh", "Old", "Other"], async () => {
  await writeLibraryFile("Old/paper.pdf", "%PDF-1.4 B");
  await writeReferenceLibrary("Other", [{ key: "k", attachments: ["Old/paper.pdf"] }]);
  await moveAway("Old");
  await assert.rejects(renameNotebook("Fresh", "Old"), refused);
}));

test("a case-only notebook rename keeps working with its own star", () => withTemporaryLibrary(["Old"], async () => {
  await writeLibraryFile("Old/paper.pdf", "%PDF-1.4 B");
  await star("Old/paper.pdf");
  await renameNotebook("Old", "old");
  assert.deepEqual((await readWorkspaceMetadata()).starredFilePaths, ["old/paper.pdf"]);
}));

test("a rename onto a clean name still works and moves its star", () => withTemporaryLibrary(["Fresh"], async () => {
  await writeLibraryFile("Fresh/paper.pdf", "%PDF-1.4 A");
  await star("Fresh/paper.pdf");
  await renameNotebook("Fresh", "Brand");
  assert.deepEqual((await readWorkspaceMetadata()).starredFilePaths, ["Brand/paper.pdf"]);
}));
