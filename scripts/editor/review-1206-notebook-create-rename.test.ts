import assert from "node:assert/strict";
import { readFile, rename } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { assertNotebookSound, withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";
import { createNotebook, renameNotebook } from "../../src/lib/storage/notebooks";
import { createFolder, createMarkdownFile } from "../../src/lib/storage/files";
import { filePathFromParts, notebookPath } from "../../src/lib/storage/paths";
import { updateWorkspaceMetadata } from "../../src/lib/storage/workspace-metadata";

const star = (relative: string) => updateWorkspaceMetadata((current) => ({ ...current, starredFilePaths: [...current.starredFilePaths, relative] }));
const moveAway = (name: string) => rename(notebookPath(name), path.join(path.dirname(notebookPath(name)), `former-${name}`));
const refused = (error: unknown) => {
  const failure = error as { status?: number; message?: string };
  assert.equal(failure.status, 409);
  assert.match(failure.message ?? "", /still has the .* of/);
  return true;
};

test("creating a note at a name that still holds a deleted note's star is refused", () => withTemporaryLibrary(["Book"], async () => {
  await star("Book/gone.md");
  await assert.rejects(createMarkdownFile("Book", "gone.md", "# new"), refused);
  await assert.rejects(readFile(filePathFromParts("Book", ["gone.md"])), { code: "ENOENT" });
  // A clean name still works.
  await createMarkdownFile("Book", "fresh.md", "# fresh");
  assert.equal(await readFile(filePathFromParts("Book", ["fresh.md"]), "utf8"), "# fresh");
}));

test("creating a folder at a name that still holds a deleted folder's records is refused", () => withTemporaryLibrary(["Book"], async () => {
  await star("Book/Old/note.md");
  await assert.rejects(createFolder("Book", "Old"), refused);
  await createFolder("Book", "Clean");
}));

test("creating a notebook at a name that still holds a deleted notebook's records is refused", () => withTemporaryLibrary(["Old"], async () => {
  await star("Old/paper.md");
  await moveAway("Old");
  await assert.rejects(createNotebook("Old"), refused);
  await createNotebook("Clean");
  await assertNotebookSound("Clean", { allow: ["vanishedNotebookRecords"] });
}));

test("a notebook rename onto a name that only folds alike is checked for leftover records as another notebook's", () => withTemporaryLibrary(["Straße", "Strasse"], async () => {
  await star("Strasse/paper.md");
  await moveAway("Strasse");
  await assert.rejects(renameNotebook("Straße", "Strasse"), refused);
}));

test("a notebook rename rewrites asset addresses (also +-encoded spaces) and reports them to the open tabs", () => withTemporaryLibrary(["My Book", "Other"], async () => {
  const address = (document: string) => `![x](/api/markdown-assets/raw?document=${document}&asset=a.png)`;
  await writeLibraryFile("My Book/a.md", "# a");
  await writeLibraryFile("Other/plus.md", address("My+Book%2Fa.md"));
  await writeLibraryFile("Other/encoded.md", address("My%20Book%2Fa.md"));
  const result = await renameNotebook("My Book", "Renamed");
  const expected = address("Renamed%2Fa.md");
  assert.equal(await readFile(filePathFromParts("Other", ["plus.md"]), "utf8"), expected);
  assert.equal(await readFile(filePathFromParts("Other", ["encoded.md"]), "utf8"), expected);
  assert.deepEqual(result.links?.rewritten.map((note) => note.path).sort(), ["Other/encoded.md", "Other/plus.md"]);
  const plus = result.links?.rewritten.find((note) => note.path === "Other/plus.md");
  assert.deepEqual(plus?.rewrite.image, { "/api/markdown-assets/raw?document=My+Book%2Fa.md&asset=a.png": "/api/markdown-assets/raw?document=Renamed%2Fa.md&asset=a.png" });
}));
