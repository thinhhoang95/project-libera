import assert from "node:assert/strict";
import { readFile, rename } from "node:fs/promises";
import test, { mock } from "node:test";
import { writeUploadedFile } from "../../src/lib/storage/files";
import { filePathFromParts } from "../../src/lib/storage/paths";
import { readReferenceLibrary } from "../../src/lib/storage/references";
import { readWorkspaceMetadata, updateWorkspaceMetadata } from "../../src/lib/storage/workspace-metadata";
import { withTemporaryLibrary, writeLibraryFile, writeReferenceLibrary } from "./notebook-test-helpers";

const at = (notebook: string, name: string) => filePathFromParts(notebook, [name]);

test("a local upload refuses a name that still holds the records of a file that moved away", () => withTemporaryLibrary(["Nb"], async () => {
  const old = await writeLibraryFile("Nb/Paper.pdf", "%PDF-1.4 A");
  await updateWorkspaceMetadata((current) => ({ ...current, starredFilePaths: [...current.starredFilePaths, "Nb/Paper.pdf"] }));
  await writeReferenceLibrary("Nb", [{ key: "Original", attachments: ["Nb/Paper.pdf"] }]);
  await rename(old, at("Nb", "Old Paper.pdf"));

  await assert.rejects(writeUploadedFile("Nb", new File(["%PDF-1.4 B"], "Paper.pdf")), /still has the .* of a file that was there before/);

  await assert.rejects(readFile(at("Nb", "Paper.pdf")), /ENOENT/);
  assert.equal(await readFile(at("Nb", "Old Paper.pdf"), "utf8"), "%PDF-1.4 A");
  const entries = Object.values((await readReferenceLibrary("Nb")).entries);
  assert.deepEqual(entries.flatMap((entry) => entry.attachments.flatMap((a) => (a.kind === "url" ? [] : [a.path]))), ["Nb/Paper.pdf"]);
  assert.deepEqual((await readWorkspaceMetadata()).starredFilePaths, ["Nb/Paper.pdf"]);
}));

test("a file arriving while the upload's bytes are read is not replaced", () => withTemporaryLibrary(["Nb"], async () => {
  const upload = new File(["dropped bytes"], "new.md");
  const bytes = upload.arrayBuffer.bind(upload);
  mock.method(upload, "arrayBuffer", async () => {
    await writeLibraryFile("Nb/new.md", "arrived from sync");
    return bytes();
  });
  try {
    await assert.rejects(writeUploadedFile("Nb", upload), /already exists/);
    assert.equal(await readFile(at("Nb", "new.md"), "utf8"), "arrived from sync");
  } finally { mock.restoreAll(); }
}));

test("an upload to a free name still lands", () => withTemporaryLibrary(["Nb"], async () => {
  const node = await writeUploadedFile("Nb", new File(["hello"], "fresh.md"));
  assert.equal(node.path, "Nb/fresh.md");
  assert.equal(await readFile(at("Nb", "fresh.md"), "utf8"), "hello");
}));
