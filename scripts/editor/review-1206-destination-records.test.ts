import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import test from "node:test";
import { destinationRecords } from "../../src/lib/storage/destination-records";
import { assertNoLeftoverFolderRecords } from "../../src/lib/storage/files";
import { referenceLibraryPath } from "../../src/lib/storage/paths";
import { SIDECAR_KINDS } from "../../src/lib/storage/sidecars";
import { updateWorkspaceMetadata } from "../../src/lib/storage/workspace-metadata";
import { withTemporaryLibrary, writeAt, writeLibraryFile } from "./notebook-test-helpers";

const star = (relative: string) => updateWorkspaceMetadata((current) => ({ ...current, starredFilePaths: [...current.starredFilePaths, relative] }));

test("a reference library whose bytes can't be read is a blocker, not a match for every name", () => withTemporaryLibrary(["Lib"], async () => {
  // A directory where library.json should be: readFile fails (EISDIR) like an EACCES or a sync lock.
  await mkdir(referenceLibraryPath("Lib"), { recursive: true });
  const records = await destinationRecords();
  // Either the store reads as clean, or it is a blocker; it never occupies every candidate with no blocker set.
  if (!records.blocker) assert.deepEqual(await records.at("Lib", ["fresh-name.md"], "markdown"), []);
  else assert.match(records.blocker, /can't be read/);
}));

test("folder leftovers are found under another spelling of the folder name", () => withTemporaryLibrary(["Lib"], async () => {
  await writeLibraryFile("Lib/x.md", "x");
  await star("Lib/Docs/a.md");
  await assert.rejects(assertNoLeftoverFolderRecords("Lib", ["docs"]), (error: unknown) => (error as { status?: number }).status === 409 && /star/.test((error as Error).message));
  // Its own spelling (a case-only rename) keeps the exact rule.
  await assertNoLeftoverFolderRecords("Lib", ["docs"], true);
}));

test("host-owned sidecars under a folder don't block its rename", () => withTemporaryLibrary(["Lib"], async () => {
  const ink = SIDECAR_KINDS.find((kind) => kind.id === "ink")!;
  await writeAt(`${ink.directoryPath("Lib", ["fresh"])}/page-0001.x.ink`, "stroke");
  await assert.rejects(assertNoLeftoverFolderRecords("Lib", ["fresh"]), (error: unknown) => (error as { status?: number }).status === 409);
  await assertNoLeftoverFolderRecords("Lib", ["fresh"], false, [], (kind) => kind === "ink");
}));
