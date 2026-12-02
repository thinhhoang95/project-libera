import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { requestPaths } from "../../src/components/libera/notebook-migration-dialog";
import { getMarkdownImageAssetBySource, markdownImageSources } from "../../src/lib/storage/markdown-assets";
import { planMigration, runMigration, type MigrationRequest } from "../../src/lib/storage/migration";
import { pythonFigureSourcePrefix, pythonSidecarPath } from "../../src/lib/python/sidecar";
import { filePathFromParts, notebookPath, pdfAnnotationsPath, transcriptPath } from "../../src/lib/storage/paths";
import { readReferenceLibrary, updateReferenceLibrary } from "../../src/lib/storage/references";
import { findOrphanedSidecars } from "../../src/lib/storage/sidecars";
import { readWorkspaceMetadata, setFileTagsForPath, setStarredFilePath } from "../../src/lib/storage/workspace-metadata";
import type { LiberaFileNode, LiberaFolderNode, LiberaTreeNode } from "../../src/lib/types";
import { assertNotebookSound, seedNotebook, withTemporaryLibrary, writeLibraryFile, writeReferenceLibrary } from "./notebook-test-helpers";

// "Flatten source folders" in the migration dialog: the checked files are sent one by one with `flat`, so each lands directly in
// the destination folder. Only the placement changes: records, links, references, side files and uploads follow as in any migration.

const read = (target: string) => readFile(target, "utf8");
const at = (libraryPath: string) => { const [notebook, ...parts] = libraryPath.split("/"); return filePathFromParts(notebook, parts); };
/** Any path in a notebook, `_assets` included (filePathFromParts refuses those). */
const rawAt = (libraryPath: string) => { const [notebook, ...parts] = libraryPath.split("/"); return path.join(notebookPath(notebook), ...parts); };

const fileNode = (filePath: string): LiberaFileNode => {
  const [notebook, ...rest] = filePath.split("/");
  return { kind: "file", name: rest.at(-1) ?? "", path: filePath, notebook, fileType: "markdown", createdAt: "", updatedAt: "", changedAt: "", size: 1 } as LiberaFileNode;
};
const folderNode = (folderPath: string, children: LiberaTreeNode[]): LiberaFolderNode => ({ kind: "folder", name: folderPath.split("/").at(-1) ?? "", path: folderPath, children } as LiberaFolderNode);

test("flattening sends each checked file on its own, never a fully checked folder", () => {
  const tree: LiberaTreeNode[] = [folderNode("X/folder1", [fileNode("X/folder1/file1.md"), folderNode("X/folder1/deep", [fileNode("X/folder1/deep/file2.md")])]), fileNode("X/top.md")];
  const all = new Set(["X/folder1/file1.md", "X/folder1/deep/file2.md", "X/top.md"]);
  // Kept layout: the fully checked folder stands for itself (and moves with its hidden content).
  assert.deepEqual(requestPaths(null, tree, all), ["X/folder1", "X/top.md"]);
  // Flattened: every checked file, so each goes straight into the destination folder.
  assert.deepEqual(requestPaths(null, tree, all, true), ["X/folder1/deep/file2.md", "X/folder1/file1.md", "X/top.md"]);
  assert.deepEqual(requestPaths(null, tree, new Set(["X/folder1/deep/file2.md"]), true), ["X/folder1/deep/file2.md"]);
});

test("a flattened migration puts nested files in the destination folder with their records, links, references and side files", () => withTemporaryLibrary(["Src", "Dst", "Third"], async () => {
  await seedNotebook("Src");
  // A second note named n.md in another folder: flattening makes the names meet, so one is renamed.
  await writeLibraryFile("Src/other/n.md", "# Other\n\nSee [the paper](../papers/a.pdf) and [the note](../notes/n.md). Cites [@lee2018].\n");
  await writeLibraryFile("Src/stays.md", "[Paper](papers/a.pdf) and [other](other/n.md)\n");
  await writeLibraryFile("Third/reader.md", "[Paper](Src/papers/a.pdf)\n");
  await updateReferenceLibrary("Src", null, [{ op: "put", entry: {
    id: "lee", key: "lee2018", aliases: [], csl: { type: "article-journal", author: [{ family: "Lee", given: "A." }], issued: { "date-parts": [[2018]] as [number][] }, title: "Graph methods" },
    identifiers: {}, provenance: {}, status: "confirmed", attachments: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", fieldUpdatedAt: {},
  } }]);
  await writeReferenceLibrary("Third", [{ key: "Paper", attachments: ["Src/papers/a.pdf"] }]);
  await setStarredFilePath("Src/papers/a.pdf", true);
  await setFileTagsForPath("Src/other/n.md", ["draft"]);
  await mkdir(path.join(notebookPath("Dst"), "inbox"), { recursive: true });

  const files = ["Src/audio/memo.m4a", "Src/notes/n.md", "Src/other/n.md", "Src/papers/a.pdf", "Src/papers/fig.png"];
  const request: MigrationRequest = { source: "Src", paths: files, destination: { notebook: "Dst", folder: "inbox", flat: true } };
  const plan = await planMigration(request);
  assert.deepEqual(plan.blockers, []);
  const placed = Object.fromEntries(plan.items.filter((item) => item.kind === "file").map((item) => [item.from, item.to]));
  assert.deepEqual(placed, {
    "Src/audio/memo.m4a": "Dst/inbox/memo.m4a",
    "Src/notes/n.md": "Dst/inbox/n.md",
    "Src/other/n.md": "Dst/inbox/n-1.md",
    "Src/papers/a.pdf": "Dst/inbox/a.pdf",
    "Src/papers/fig.png": "Dst/inbox/fig.png",
  });
  assert.ok(plan.warnings.some((warning) => warning.kind === "renamed"), "the review says which file was renamed");

  const result = await runMigration(request, plan.token);
  assert.equal(result.state, "done");
  assert.equal(result.check, "clean", JSON.stringify({ missing: result.missing, bookkeeping: result.bookkeeping, links: result.links }));

  // Side files and uploads went with their files.
  assert.match(await read(pdfAnnotationsPath("Dst", ["inbox", "a.pdf"])), /m1/);
  assert.ok(existsSync(transcriptPath("Dst", ["inbox", "memo.m4a"])));
  const note = await read(at("Dst/inbox/n.md"));
  const upload = markdownImageSources(note).find((source) => !source.startsWith("/api/files/raw/"))!;
  assert.equal((await getMarkdownImageAssetBySource("Dst/inbox/n.md", upload)).body.toString(), "photo-bytes");
  assert.match(note, /\/api\/files\/raw\/Dst\/inbox\/fig\.png/, "the embed follows the flattened image");

  // Records follow the new places.
  const metadata = await readWorkspaceMetadata();
  assert.deepEqual(metadata.starredFilePaths, ["Dst/inbox/a.pdf"]);
  assert.deepEqual(metadata.fileTags, { "Dst/inbox/n-1.md": ["draft"] });
  const attachments = Object.values((await readReferenceLibrary("Third")).entries).flatMap((entry) => entry.attachments.flatMap((attachment) => attachment.kind === "url" ? [] : [attachment.path]));
  assert.deepEqual(attachments, ["Dst/inbox/a.pdf"]);
  // The cited reference came along to the destination library.
  assert.ok(Object.values((await readReferenceLibrary("Dst")).entries).some((entry) => entry.key === "lee2018"));

  // Links: inbound ones from the source and a third notebook, and the moved note's own relative links, all reach the new places.
  assert.doesNotMatch(await read(at("Src/stays.md")), /\(papers\/a\.pdf\)|\(other\/n\.md\)/);
  assert.doesNotMatch(await read(at("Third/reader.md")), /Src\/papers\/a\.pdf/);
  assert.doesNotMatch(await read(at("Dst/inbox/n-1.md")), /\.\.\/papers|\.\.\/notes/);

  assert.deepEqual(await findOrphanedSidecars("Src"), []);
  assert.deepEqual(await findOrphanedSidecars("Dst"), []);
  // The notebook check agrees for every notebook the migration touched.
  await assertNotebookSound("Src");
  await assertNotebookSound("Dst");
  await assertNotebookSound("Third");
}));

test("a flattened migration keeps Python code and figures, chart data, LaTeX includes and deep links working", () => withTemporaryLibrary(["Src", "Dst"], async () => {
  await writeLibraryFile("Src/paper/main.tex", "\\documentclass{article}\n\\begin{document}\n\\input{chapters/intro}\n\\includegraphics{figs/plot}\n\\bibliography{refs}\n\\end{document}\n");
  await writeLibraryFile("Src/paper/chapters/intro.tex", "Intro \\includegraphics{figs/plot.png}\n");
  await writeLibraryFile("Src/paper/figs/plot.png", Buffer.from("png"));
  await writeLibraryFile("Src/paper/refs.bib", "@article{a, title={A}}\n");
  // Two notes named analysis.md, each with its Python code and a figure: one is renamed, and its code and figure go with the new name.
  for (const folder of ["lab", "lab2"]) {
    const note = `Src/${folder}/analysis.md`;
    await writeLibraryFile(note, `# ${folder}\n\n![Fig](${pythonFigureSourcePrefix(note)}/py-plot.1.aaaaaaaaaa.png)\n`);
    await mkdir(path.dirname(rawAt(pythonSidecarPath(note))), { recursive: true });
    await writeFile(rawAt(pythonSidecarPath(note)), `# %% [plot]\nprint("${folder}")\n`);
    await writeFile(path.join(path.dirname(rawAt(pythonSidecarPath(note))), "py-plot.1.aaaaaaaaaa.png"), `png-${folder}`);
  }
  await writeLibraryFile("Src/deck/talk.md", "# Talk\n\n```chart\ntype: bar\ndata: data/x.csv\n```\n");
  await writeLibraryFile("Src/deck/data/x.csv", "label,value\na,1\n");
  await writeLibraryFile("Src/deep/target.md", "# T\n\n## Section\n");
  await writeLibraryFile("Src/stays.md", "[deep](deep/target.md#section)\n");
  await assertNotebookSound("Src");

  const files = ["Src/deck/data/x.csv", "Src/deck/talk.md", "Src/deep/target.md", "Src/lab/analysis.md", "Src/lab2/analysis.md",
    "Src/paper/chapters/intro.tex", "Src/paper/figs/plot.png", "Src/paper/main.tex", "Src/paper/refs.bib"];
  const request: MigrationRequest = { source: "Src", paths: files, destination: { notebook: "Dst", folder: "", flat: true } };
  const plan = await planMigration(request);
  assert.deepEqual(plan.blockers, []);
  // The LaTeX references are rewritten to the flattened places, so the review does not say they will find another file.
  assert.ok(!plan.warnings.some((warning) => warning.kind.startsWith("latex-")), JSON.stringify(plan.warnings));
  const result = await runMigration(request, plan.token);
  assert.equal(result.check, "clean", JSON.stringify({ missing: result.missing, bookkeeping: result.bookkeeping, links: result.links }));

  const main = await read(at("Dst/main.tex"));
  assert.match(main, /\\input\{intro\}/);
  assert.match(main, /\\includegraphics\{plot\}/);
  assert.match(main, /\\bibliography\{refs\}/);
  assert.match(await read(at("Dst/intro.tex")), /\\includegraphics\{plot\.png\}/);
  for (const [note, folder] of [["Dst/analysis.md", "lab"], ["Dst/analysis-1.md", "lab2"]]) {
    const sidecar = rawAt(pythonSidecarPath(note));
    assert.match(await read(sidecar), new RegExp(`print\\("${folder}"\\)`), `${note} keeps its own code`);
    assert.equal(await read(path.join(path.dirname(sidecar), "py-plot.1.aaaaaaaaaa.png")), `png-${folder}`);
    assert.ok((await read(at(note))).includes(`](${pythonFigureSourcePrefix(note)}/py-plot.1.aaaaaaaaaa.png)`), `${note} shows its own figure`);
  }
  assert.match(await read(at("Dst/talk.md")), /data: x\.csv/);
  assert.equal(await read(at("Src/stays.md")), "[deep](../Dst/target.md#section)\n", "the heading of a deep link is kept");

  assert.deepEqual(await findOrphanedSidecars("Src"), []);
  assert.deepEqual(await findOrphanedSidecars("Dst"), []);
  await assertNotebookSound("Src");
  await assertNotebookSound("Dst");
}));
