import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { cleanupMarkdownImageAssets } from "../../src/lib/storage/markdown-assets";
import { notebookPath } from "../../src/lib/storage/paths";
import { withTemporaryLibrary, writeAt, writeLibraryFile } from "./notebook-test-helpers";

// Review 2026-12-02: an upload a moving note embeds as `_assets/...` may be
// shown by another note under any other address form. Pruning the source copy
// must count every saved consumer: staying notes of the same notebook, notes of
// other notebooks, and archived notes.

const exists = (target: string) => stat(target).then(() => true, () => false);
const image = (notebook: string) => path.join(notebookPath(notebook), "_assets", "owner", "photo.png");
const raw = (notebook: string) => `/api/files/raw/${notebook}/_assets/owner/photo.png`;
const owner = "![p](_assets/owner/photo.png)\n";

async function prune(notebook: string) {
  // The owner note has left the notebook: its previous text is the only candidate source.
  return cleanupMarkdownImageAssets(notebook, [{ documentPath: `${notebook}/owner.md`, content: owner }]);
}

test("a staying note of the same notebook that shows the image by its raw address keeps it", () => withTemporaryLibrary(["Src"], async () => {
  await writeLibraryFile("Src/stays.md", `![s](${raw("Src")})\n`);
  await writeAt(image("Src"), "png");
  await prune("Src");
  assert.ok(await exists(image("Src")), "the staying note still shows it");
}));

test("an archived note of the same notebook that shows the image by its raw address keeps it", () => withTemporaryLibrary(["Src"], async () => {
  await writeLibraryFile("Src/_archive/old.md", `![s](${raw("Src")})\n`);
  await writeAt(image("Src"), "png");
  await prune("Src");
  assert.ok(await exists(image("Src")), "the archived note still shows it");
}));

test("a note of a third notebook that shows the image by its raw address keeps it", () => withTemporaryLibrary(["Src", "Third"], async () => {
  await writeLibraryFile("Third/t.md", `![s](${raw("Src")})\n`);
  await writeAt(image("Src"), "png");
  await prune("Src");
  assert.ok(await exists(image("Src")), "the other notebook still shows it");
}));

test("a staying note that shows the image by the asset API address keeps it", () => withTemporaryLibrary(["Src"], async () => {
  await writeLibraryFile("Src/stays.md", "![s](/api/markdown-assets/raw?document=Src%2Fstays.md&asset=_assets%2Fowner%2Fphoto.png)\n");
  await writeAt(image("Src"), "png");
  await prune("Src");
  assert.ok(await exists(image("Src")));
}));

test("an image no saved note shows is still pruned", () => withTemporaryLibrary(["Src", "Third"], async () => {
  await writeLibraryFile("Src/stays.md", "# Nothing\n");
  await writeLibraryFile("Third/t.md", "# Nothing\n");
  await writeAt(image("Src"), "png");
  await prune("Src");
  assert.equal(await exists(image("Src")), false);
}));
