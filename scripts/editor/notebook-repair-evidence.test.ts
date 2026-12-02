import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { movesToApply, nameOnlyMoves } from "../../src/components/libera/repair-plan-selection";
import { filePathFromParts, pdfAnnotationsPath } from "../../src/lib/storage/paths";
import { applyNotebookRepair, planNotebookRepair, type RepairPlan } from "../../src/lib/storage/repair";
import { readWorkspaceMetadata, setStarredFilePath } from "../../src/lib/storage/workspace-metadata";
import { withTemporaryLibrary, writeAt, writeLibraryFile } from "./notebook-test-helpers";

// Try to fix says what a pairing rests on: `identity` (the bytes the side
// files recorded are the bytes of the file found) or `name` (the name is all
// there is, so it may be a different file). A name-only pairing is applied
// only when it is confirmed one by one, and a file that really moved to
// another notebook (by its bytes) is offered instead of a same-named bystander.

const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const at = (relative: string) => { const [notebook, ...parts] = relative.split("/"); return filePathFromParts(notebook, parts); };
const exists = (target: string) => stat(target).then(() => true, () => false);

async function finderMove(from: string, to: string) {
  await mkdir(path.dirname(at(to)), { recursive: true });
  await rename(at(from), at(to));
}

/** A PDF with annotations that record its bytes (size and SHA-256), as the app saves them. */
async function annotatedPdf(relative: string, bytes: string) {
  await writeLibraryFile(relative, bytes);
  const [notebook, ...parts] = relative.split("/");
  await writeAt(pdfAnnotationsPath(notebook, parts.slice()), JSON.stringify({ annotations: [], comments: [], source: { size: bytes.length, contentHash: digest(bytes) }, seed: relative }));
}

const BYTES = "%PDF-1.4 the real document";

test("a same-named file with other bytes is a name-only pairing, labelled and not applied unconfirmed", () => withTemporaryLibrary(["Nb"], async () => {
  await annotatedPdf("Nb/old/a.pdf", BYTES);
  await setStarredFilePath("Nb/old/a.pdf", true);
  await rm(at("Nb/old/a.pdf"));
  await writeLibraryFile("Nb/other/a.pdf", "%PDF-1.4 something else entirely");
  const plan = await planNotebookRepair("Nb");
  assert.deepEqual(plan.moves.map((move) => [move.from, move.to, move.evidence]), [["Nb/old/a.pdf", "Nb/other/a.pdf", "name"]]);
  assert.deepEqual(nameOnlyMoves(plan).map((move) => move.from), ["Nb/old/a.pdf"]);
  assert.deepEqual(movesToApply(plan, new Set()), [], "nothing is selected by default");

  // A bulk apply with no confirmation changes nothing.
  const refused = await applyNotebookRepair("Nb", plan.token, []);
  assert.deepEqual(refused.moved, []);
  assert.ok(refused.outcomes.length > 0 && refused.outcomes.every((outcome) => outcome.status === "stayed"));
  assert.ok(refused.problems.some((problem) => problem.includes("Nb/old/a.pdf")));
  assert.ok((await readWorkspaceMetadata()).starredFilePaths.includes("Nb/old/a.pdf"));
  assert.equal(await exists(pdfAnnotationsPath("Nb", ["other", "a.pdf"])), false);

  // Confirmed for that pair, it is applied.
  const result = await applyNotebookRepair("Nb", plan.token, ["Nb/old/a.pdf"]);
  assert.deepEqual(result.moved.map((move) => move.to), ["Nb/other/a.pdf"]);
  assert.ok((await readWorkspaceMetadata()).starredFilePaths.includes("Nb/other/a.pdf"));
  assert.ok(await exists(pdfAnnotationsPath("Nb", ["other", "a.pdf"])));
}));

test("a file with the recorded bytes under the same name is an identity match, applied without a confirmation", () => withTemporaryLibrary(["Nb"], async () => {
  await annotatedPdf("Nb/old/a.pdf", BYTES);
  await finderMove("Nb/old/a.pdf", "Nb/new/a.pdf");
  const plan = await planNotebookRepair("Nb");
  assert.deepEqual(plan.moves.map((move) => [move.from, move.to, move.evidence]), [["Nb/old/a.pdf", "Nb/new/a.pdf", "identity"]]);
  assert.deepEqual(nameOnlyMoves(plan), []);
  assert.deepEqual(movesToApply(plan, new Set()).map((move) => move.to), ["Nb/new/a.pdf"]);
  const result = await applyNotebookRepair("Nb", plan.token, []);
  assert.deepEqual(result.moved.map((move) => move.to), ["Nb/new/a.pdf"]);
  assert.ok(await exists(pdfAnnotationsPath("Nb", ["new", "a.pdf"])));
}));

test("the file that moved to another notebook is offered, not the same-named file left behind", () => withTemporaryLibrary(["Src", "Dst"], async () => {
  await annotatedPdf("Src/first/Paper.pdf", BYTES);
  await setStarredFilePath("Src/first/Paper.pdf", true);
  await writeLibraryFile("Src/second/Paper.pdf", "%PDF-1.4 a different paper");
  await finderMove("Src/first/Paper.pdf", "Dst/Paper.pdf");
  const plan: RepairPlan = await planNotebookRepair("Src");
  assert.deepEqual(plan.moves, [], "the bystander is not paired");
  assert.deepEqual(plan.unmatched.map((item) => [item.from, item.reason, item.candidates]), [["Src/first/Paper.pdf", "elsewhere", ["Dst/Paper.pdf"]]]);
  const result = await applyNotebookRepair("Src", plan.token, []);
  assert.deepEqual(result.moved, []);
  assert.ok((await readWorkspaceMetadata()).starredFilePaths.includes("Src/first/Paper.pdf"), "the star is kept for the file that moved");
  assert.equal(await exists(pdfAnnotationsPath("Src", ["second", "Paper.pdf"])), false);
}));

test("a same-named bystander still pairs by name when the bytes are found nowhere else", () => withTemporaryLibrary(["Src", "Dst"], async () => {
  await annotatedPdf("Src/first/Paper.pdf", BYTES);
  await rm(at("Src/first/Paper.pdf"));
  await writeLibraryFile("Src/second/Paper.pdf", "%PDF-1.4 a different paper");
  await writeLibraryFile("Dst/Paper.pdf", "%PDF-1.4 another different paper");
  const plan = await planNotebookRepair("Src");
  assert.deepEqual(plan.moves.map((move) => [move.to, move.evidence]), [["Src/second/Paper.pdf", "name"]]);
}));
