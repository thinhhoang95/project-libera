import assert from "node:assert/strict";
import fs, { readFile, writeFile } from "node:fs/promises";
import test, { mock } from "node:test";
import { planMigration, runMigration } from "../../src/lib/storage/migration";
import { filePathFromParts } from "../../src/lib/storage/paths";
import { updateReferenceLibrary } from "../../src/lib/storage/references";
import { withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";

const at = (value: string) => {
  const [owner, ...parts] = value.split("/");
  return filePathFromParts(owner, parts);
};

const build = (id: string, family: string, title: string) => ({
  id, key: "lee2018", aliases: [], csl: { type: "article-journal" as const, author: [{ family, given: "A." }], issued: { "date-parts": [[2018]] as [number][] }, title },
  identifiers: {}, provenance: {}, status: "confirmed" as const, attachments: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", fieldUpdatedAt: {},
});

test("a note edited after the citation rewrite read it keeps the edit, and the migration reports the citation update as unfinished", () => withTemporaryLibrary(["Src", "Dst"], async () => {
  await updateReferenceLibrary("Src", null, [{ op: "put", entry: build("source", "Lee", "Graph methods for proteins") }]);
  await updateReferenceLibrary("Dst", null, [{ op: "put", entry: build("destination", "Leeway", "Cooking with seaweed") }]);
  const original = "# Paper\n\nSee [@lee2018].\n";
  await writeLibraryFile("Src/paper.md", original);
  const request = { source: "Src", paths: ["Src/paper.md"], destination: { notebook: "Dst" } };
  const plan = await planMigration(request);
  const real = fs.readFile;
  const external = original + "External edit arrived.\n";
  let edited = false;
  // The external edit lands right after the citation step read the note, before it replaces it.
  mock.method(fs, "readFile", async (...args: Parameters<typeof real>) => {
    const value = await real(...args);
    if (!edited && args[0] === at("Dst/paper.md") && new Error().stack?.includes("applyCitationRewrites")) {
      edited = true;
      await writeFile(at("Dst/paper.md"), external);
    }
    return value;
  });
  let result;
  try { result = await runMigration(request, plan.token); } finally { mock.restoreAll(); }
  assert.equal(edited, true);
  assert.equal(await readFile(at("Dst/paper.md"), "utf8"), external);
  assert.notEqual(result.check, "clean");
  assert.ok(result.bookkeeping.some((item) => item.includes("Dst/paper.md")), JSON.stringify(result.bookkeeping));
}));
