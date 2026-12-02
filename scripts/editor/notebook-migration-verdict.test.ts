import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import fsp, { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ResultStep } from "../../src/components/libera/notebook-migration-dialog";
import { planMigration, runMigration, setMigrationFaultForTests, type MigrationResult } from "../../src/lib/storage/migration";
import { filePathFromParts, notebookPath, pdfAnnotationsPath, referenceLibraryPath } from "../../src/lib/storage/paths";
import { withTemporaryLibrary, writeLibraryFile, writeReferenceLibrary } from "./notebook-test-helpers";

// The final verdict of a migration says "clean" only when no integrity work is unfinished or skipped
// (docs/features/notebook-integrity.md, "Migration result").

const at = (value: string) => {
  const [owner, ...parts] = value.split("/");
  return filePathFromParts(owner, parts);
};
const withLibrary = (run: () => Promise<void>) => withTemporaryLibrary(["Src", "Dst"], run);
const FENCE = "`".repeat(3);

test("a chart left behind by its moved CSV is done but needs attention, not clean", () => withLibrary(async () => {
  await writeLibraryFile("Src/data.csv", "x,y\nA,1\n");
  await writeLibraryFile("Src/chart.md", ["# Chart", "", `${FENCE}chart`, "type: bar", "data: data.csv", FENCE, ""].join("\n"));
  const request = { source: "Src", paths: ["Src/data.csv"], destination: { notebook: "Dst" } };
  const plan = await planMigration(request);
  const result = await runMigration(request, plan.token);
  assert.equal(result.state, "done");
  assert.ok(result.links?.skipped.some((skip) => skip.reason === "chart-notebook"));
  assert.equal(result.check, "attention");
}));

test("an unreadable destination side file that followed the file is not clean", () => withLibrary(async () => {
  await writeLibraryFile("Src/Paper.pdf", "%PDF-1.4 A");
  const from = pdfAnnotationsPath("Src", ["Paper.pdf"]);
  const to = pdfAnnotationsPath("Dst", ["Paper.pdf"]);
  await mkdir(path.dirname(from), { recursive: true });
  await writeFile(from, JSON.stringify({ annotations: [], comments: [] }));
  const request = { source: "Src", paths: ["Src/Paper.pdf"], destination: { notebook: "Dst" } };
  const plan = await planMigration(request);
  setMigrationFaultForTests((point) => { if (point === "finalizing:notify") writeFileSync(to, "{broken annotations"); });
  const result = await runMigration(request, plan.token);
  assert.equal(result.check, "incomplete");
  assert.ok(result.missing?.some((line) => line.startsWith("Dst/Paper.pdf") && /pdf-annotations/.test(line)), JSON.stringify(result.missing));
}));

test("a failed reference-entry copy is not clean and not a record success", () => withLibrary(async () => {
  await writeLibraryFile("Src/Paper.pdf", "%PDF-1.4 A");
  await writeReferenceLibrary("Src", [{ key: "MovedPaper", attachments: ["Src/Paper.pdf"] }]);
  const request = { source: "Src", paths: ["Src/Paper.pdf"], destination: { notebook: "Dst" } };
  const plan = await planMigration(request);
  const read = fsp.readFile;
  mock.method(fsp, "readFile", async (...args: Parameters<typeof read>) => {
    if (args[0] === referenceLibraryPath("Dst") && new Error().stack?.includes("copyReferenceEntries")) {
      throw Object.assign(new Error("fixture reference library read failed"), { code: "EACCES" });
    }
    return read(...args);
  });
  let result: MigrationResult;
  try { result = await runMigration(request, plan.token); } finally { mock.restoreAll(); }
  assert.match(result.referenceEntries.error ?? "", /fixture reference library read failed/);
  assert.equal(result.check, "incomplete");
  const html = renderToStaticMarkup(createElement(ResultStep, { result, busy: false, onResume: () => undefined }));
  assert.doesNotMatch(html, /No record update failed/);
  assert.match(html, /fixture reference library read failed/);
}));

test("a different PDF of the same size at the destination fails the final check", () => withLibrary(async () => {
  await writeLibraryFile("Src/Paper.pdf", "%PDF-1.4 A");
  const request = { source: "Src", paths: ["Src/Paper.pdf"], destination: { notebook: "Dst" } };
  const plan = await planMigration(request);
  setMigrationFaultForTests((point) => {
    if (point !== "finalizing:notify") return;
    const replacement = path.join(notebookPath("Dst"), ".replacement");
    writeFileSync(replacement, "%PDF-1.4 B", { flag: "wx" });
    renameSync(replacement, at("Dst/Paper.pdf"));
  });
  const result = await runMigration(request, plan.token);
  assert.equal(result.check, "incomplete");
  assert.ok(result.missing?.some((line) => line.startsWith("Dst/Paper.pdf")), JSON.stringify(result.missing));
}));

test("the preview warns when a moving relative link would point elsewhere after the move", () => withLibrary(async () => {
  await writeLibraryFile("Src/base.pdf", "%PDF-1.4 a");
  await writeLibraryFile("Src/folder/note.md", "# Note\n");
  await symlink("../base.pdf", path.join(notebookPath("Src"), "folder", "paper-alias"));
  const plan = await planMigration({ source: "Src", paths: ["Src/folder"], destination: { notebook: "Dst" } });
  const warning = plan.warnings.find((item) => item.kind === "symlink-target");
  assert.ok(warning, JSON.stringify(plan.warnings));
  assert.deepEqual(warning.paths, ["Src/folder/paper-alias"]);
}));

test("a relative link whose target moves with it gets no warning", () => withLibrary(async () => {
  await writeLibraryFile("Src/folder/base.pdf", "%PDF-1.4 a");
  await symlink("base.pdf", path.join(notebookPath("Src"), "folder", "paper-alias"));
  const plan = await planMigration({ source: "Src", paths: ["Src/folder"], destination: { notebook: "Dst" } });
  assert.equal(plan.warnings.some((item) => item.kind === "symlink-target"), false);
}));

const base: MigrationResult = {
  id: "abcdefgh", state: "done", source: "Src", destination: "Dst", createdNotebook: false,
  moved: [{ from: "Src/a.pdf", to: "Dst/a.pdf", fileType: "pdf" }], remaining: [], folders: [], references: null,
  referenceEntries: { copied: 0, reused: 0 }, bookkeeping: [], leftovers: [], missing: [], check: "attention",
  links: { rewritten: [], skipped: [{ path: "Src/chart.md", written: "data.csv", reason: "chart-notebook" }], unchecked: ["Other"] },
};

test("the result dialog shows skipped and unchecked link work and the expected destination files with the transfer result", () => {
  const html = renderToStaticMarkup(createElement(ResultStep, { result: base, busy: false, onResume: () => undefined }));
  assert.match(html, /Src\/chart\.md/);
  assert.match(html, /Other/);
  assert.match(html, /Dst\/a\.pdf/);
  assert.doesNotMatch(html, /Checked: every moved item/);
  assert.match(html, /Check notebooks/);
});

test("a clean result still says so", () => {
  const html = renderToStaticMarkup(createElement(ResultStep, { result: { ...base, check: "clean", links: undefined }, busy: false, onResume: () => undefined }));
  assert.match(html, /Checked: every moved item/);
  assert.match(html, /No record update failed/);
});
