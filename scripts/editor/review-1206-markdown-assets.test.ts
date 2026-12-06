// Review 1206, markdown-assets.ts: a bundle deleted in the editor is judged by the note's next text (not its saved
// copy), and a migration never takes uploads of a same-stem note in another folder.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";
import { writeMarkdownHtmlEmbed } from "../../src/lib/storage/html-embeds";
import { copyMarkdownImageAssets, deleteMarkdownImageSource } from "../../src/lib/storage/markdown-assets";
import { notebookPath } from "../../src/lib/storage/paths";

const withLibrary = (run: () => Promise<void>) => withTemporaryLibrary(["Notes"], run);
const DAY = 24 * 60 * 60 * 1000;
const PAGE = "<!doctype html><html><head><title>T</title></head><body></body></html>";
const upload = (name: string, body: string) => ({ file: new File([body], name), path: name });

test("a bundle the saved note shows by raw address is removed once the next text drops it", () => withLibrary(async () => {
  await writeLibraryFile("Notes/a.md", "# A\n");
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE)]);
  const raw = `/api/files/raw/Notes/${payload.assetPath}`;
  await writeLibraryFile("Notes/a.md", `# A\n\n![Chart](${raw})\n`);
  const result = await deleteMarkdownImageSource({ documentPath: "Notes/a.md", imageSource: payload.assetPath, nextMarkdown: "# A\n", now: Date.now() + 2 * DAY });
  assert.deepEqual(result, { deleted: true });
  // Another note still showing it keeps it.
  const again = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE)]);
  await writeLibraryFile("Notes/a.md", `# A\n\n![Chart](/api/files/raw/Notes/${again.assetPath})\n`);
  await writeLibraryFile("Notes/b.md", `![Chart](/api/files/raw/Notes/${again.assetPath})\n`);
  assert.deepEqual(await deleteMarkdownImageSource({ documentPath: "Notes/a.md", imageSource: again.assetPath, nextMarkdown: "# A\n", now: Date.now() + 2 * DAY }), { deleted: false });
}));

test("a migration copies only a note's own uploads when another folder has a same-stem note", () => withLibrary(async () => {
  await writeLibraryFile("Notes/doc.md", "# A\n");
  await writeLibraryFile("Notes/B/doc.md", "# B\n");
  const folder = path.join(notebookPath("Notes"), "_assets", "doc");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "mine.png"), "png");
  await writeFile(path.join(folder, "theirs.png"), "png");
  const result = await copyMarkdownImageAssets("Notes/doc.md", "Notes/moved.md", "![m](_assets/doc/mine.png)\n", true);
  const { readdir } = await import("node:fs/promises");
  const all = (await readdir(path.join(notebookPath("Notes"), "_assets"), { recursive: true })).map(String);
  assert.ok(all.some((name) => name.endsWith("mine.png") && !name.startsWith("doc")), "the referenced image is carried");
  assert.ok(!all.some((name) => name.endsWith("theirs.png") && !name.startsWith("doc")), "the other note's upload is not taken");
}));
