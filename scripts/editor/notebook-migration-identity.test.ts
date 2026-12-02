import assert from "node:assert/strict";
import { mkdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";
import { localFileIdentity } from "../../src/lib/storage/file-identity";
import { moveFileToDirectory } from "../../src/lib/storage/files";
import { planMigration, runMigration, type MigrationRequest } from "../../src/lib/storage/migration";
import { notebookPath } from "../../src/lib/storage/paths";

// A cross-notebook move names its files by path; the screen showed a particular file. When the path holds
// another file by the time the plan is made, the plan is refused, as an identity-bound local move is.

const withLibrary = (run: () => Promise<void>) => withTemporaryLibrary(["Src", "Dst"], run);
const diskPath = (library: string) => { const [notebook, ...parts] = library.split("/"); return path.join(notebookPath(notebook), ...parts); };
const identityOf = async (library: string) => {
  const stats = await stat(diskPath(library));
  return localFileIdentity({ createdAt: stats.birthtime.toISOString(), size: stats.size });
};
type Failure = { status?: number; message: string };

test("a replacement at a selected path is refused by the plan and the run when the request carries the selected identity", () => withLibrary(async () => {
  await writeLibraryFile("Src/chosen.md", "original body\n");
  await mkdir(diskPath("Src/local"), { recursive: true });
  const fileId = await identityOf("Src/chosen.md");
  await rename(diskPath("Src/chosen.md"), diskPath("Src/local/original.md"));
  await writeLibraryFile("Src/chosen.md", "replacement, longer than the original\n");
  // The same-notebook move is identity-bound and refuses.
  await assert.rejects(moveFileToDirectory("Src/chosen.md", "Src/local", undefined, { expectedFileId: fileId }), /changed|no longer/);
  const request: MigrationRequest = { source: "Src", paths: ["Src/chosen.md"], destination: { notebook: "Dst", flat: true }, expectedFileIds: { "Src/chosen.md": fileId } };
  await assert.rejects(planMigration(request), (error: Failure) => error.status === 409 && /Src\/chosen\.md/.test(error.message) && /changed/.test(error.message));
  await assert.rejects(runMigration(request, "any-token"), (error: Failure) => error.status === 409);
  assert.equal(await readFile(diskPath("Src/chosen.md"), "utf8"), "replacement, longer than the original\n", "nothing moved");
}));

test("a matching identity plans and moves the file; files without an identity are planned as before", () => withLibrary(async () => {
  await writeLibraryFile("Src/a.md", "a\n");
  await writeLibraryFile("Src/b.md", "b\n");
  const request: MigrationRequest = { source: "Src", paths: ["Src/a.md", "Src/b.md"], destination: { notebook: "Dst", flat: true }, expectedFileIds: { "Src/a.md": await identityOf("Src/a.md") } };
  const plan = await planMigration(request);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.items.map((item) => item.to).sort(), ["Dst/a.md", "Dst/b.md"]);
  await runMigration(request, plan.token);
  assert.equal(await readFile(diskPath("Dst/a.md"), "utf8"), "a\n");
}));

test("one replaced file among several selected refuses the whole plan, and a malformed identity map is a 400", () => withLibrary(async () => {
  await writeLibraryFile("Src/a.md", "a\n");
  await writeLibraryFile("Src/b.md", "b\n");
  const ids = { "Src/a.md": await identityOf("Src/a.md"), "Src/b.md": await identityOf("Src/b.md") };
  await writeLibraryFile("Src/b.md", "b grew\n");
  await assert.rejects(planMigration({ source: "Src", paths: ["Src/a.md", "Src/b.md"], destination: { notebook: "Dst" }, expectedFileIds: ids }), (error: Failure) => error.status === 409 && /Src\/b\.md/.test(error.message));
  await assert.rejects(planMigration({ source: "Src", paths: ["Src/a.md"], destination: { notebook: "Dst" }, expectedFileIds: { "Src/a.md": 5 } as unknown as Record<string, string> }), (error: Failure) => error.status === 400);
}));
