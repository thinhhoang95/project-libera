import assert from "node:assert/strict";
import fs, { mkdir, readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import { moveFilesToDirectory } from "../../src/lib/storage/batch-files";
import { moveFileToDirectory, renameFolder } from "../../src/lib/storage/files";
import { filePathFromParts } from "../../src/lib/storage/paths";
import { assertNotebookSound, splitLibraryPath, withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";

// A file moved twice before the first move's link follow-up has read the notes
// (the first move's scan paused after its file committed): the link written
// against the first path must end at the last one, whichever move is a batch.

const disk = (relative: string) => { const { notebook, parts } = splitLibraryPath(relative); return filePathFromParts(notebook, parts); };
const single = (from: string, directory: string) => () => moveFileToDirectory(from, directory);
const batch = (from: string, directory: string) => () => moveFilesToDirectory([{ path: from }], directory);
type Mover = (from: string, directory: string) => () => Promise<unknown>;

/** Runs `first`, holds its link scan on the first read of the note, runs `second` to the end, then lets `first` finish. */
async function interleave(note: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const read = fs.readFile;
  let paused = false;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  mock.method(fs, "readFile", async (...args: Parameters<typeof read>) => {
    if (!paused && args[0] === disk(note) && new Error().stack?.includes("readMarkdownAssetDocuments")) {
      paused = true;
      enter();
      await hold;
    }
    return read(...args);
  });
  try {
    const firstMove = first();
    try {
      await Promise.race([entered, firstMove.then(() => { throw new Error("the link scan was not intercepted"); })]);
      await second();
    } finally { release(); }
    await firstMove;
  } finally { mock.restoreAll(); }
}

async function setup() {
  await writeLibraryFile("Nb/start/paper.pdf", "%PDF-1.4 A");
  await writeLibraryFile("Nb/index.md", "[Paper](start/paper.pdf)\n");
  await mkdir(disk("Nb/middle"));
  await mkdir(disk("Nb/final"));
}

const cases: [string, Mover, Mover][] = [
  ["a single move, then a single move", single, single],
  ["a batch, then a single move", batch, single],
  ["a single move, then a batch", single, batch],
  ["a batch, then a batch", batch, batch],
];

for (const [name, first, second] of cases) {
  test(`${name} before the first one's links follow: the link ends at the last place`, () => withTemporaryLibrary(["Nb"], async () => {
    await setup();
    await interleave("Nb/index.md", first("Nb/start/paper.pdf", "Nb/middle"), second("Nb/middle/paper.pdf", "Nb/final"));
    assert.equal(await readFile(disk("Nb/index.md"), "utf8"), "[Paper](final/paper.pdf)\n");
    await assertNotebookSound("Nb");
  }));
}

test("a file move, then its destination folder renamed, before the file links follow: the link ends in the renamed folder", () => withTemporaryLibrary(["Nb"], async () => {
  await setup();
  await interleave("Nb/index.md", single("Nb/start/paper.pdf", "Nb/middle"), () => renameFolder("Nb/middle", "Renamed"));
  assert.equal(await readFile(disk("Nb/index.md"), "utf8"), "[Paper](Renamed/paper.pdf)\n");
  await assertNotebookSound("Nb");
}));
