// Regressions for the 2026-12-06 review: concurrent chained local moves (finding 12) and
// external shared-notebook renames (finding 17).

import assert from "node:assert/strict";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { addReviewThreads, findReview } from "../../src/lib/storage/markdown-reviews";
import { recordRootTransition } from "../../src/lib/collab/root-transitions";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { moveLayout } from "../../src/lib/storage/move-links";
import { getAdminRoot, notebookPath } from "../../src/lib/storage/paths";
import { applyPendingRootTransitions } from "../../src/lib/storage/root-transitions";
import { withTemporaryLibrary, writeLibraryFile } from "./notebook-test-helpers";

test("12: a chained move A->B->C keeps the direct arrival of C (B), not the composed one (A)", () => {
  // followMovedLinks passes this operation's move first, then the composed chain of the pending ones.
  const layout = moveLayout([{ from: "Nb/b.md", to: "Nb/c.md" }, { from: "Nb/a.md", to: "Nb/c.md" }]);
  assert.equal(layout.backward("Nb/c.md"), "Nb/b.md");
  assert.equal(layout.forward("Nb/a.md"), "Nb/c.md");
  assert.equal(layout.forward("Nb/b.md"), "Nb/c.md");
});

const marker = (projectId: string) => JSON.stringify({ projectId, serverUrl: "https://collab.example", accountId: "acc_1", manifestDocId: "doc_m", sharedAt: "2026-11-01T00:00:00.000Z", folderId: "fld_1" });

test("17: A->B and b->C of different projects are ordered by folded names, records are not merged", () => withTemporaryLibrary(["beta", "Alpha"], async () => {
  const lifecycle = path.join(getAdminRoot(), "..", `lifecycle-${Date.now()}`);
  const previous = process.env.LIBERA_COLLAB_LIFECYCLE_DIR;
  process.env.LIBERA_COLLAB_LIFECYCLE_DIR = lifecycle;
  invalidateSharedNotebookCache();
  try {
    await writeLibraryFile("beta/n.md", "beta text\n");
    await writeLibraryFile("Alpha/n.md", "alpha text\n");
    await addReviewThreads("beta/n.md", "beta text\n", [{ range: { start: 0, end: 4 }, text: "beta comment" }]);
    await addReviewThreads("Alpha/n.md", "alpha text\n", [{ range: { start: 0, end: 5 }, text: "alpha comment" }]);
    await rename(notebookPath("beta"), notebookPath("Gamma"));
    await rename(notebookPath("Alpha"), notebookPath("Beta"));
    await writeFile(path.join(notebookPath("Gamma"), ".libera-shared.json"), marker("prj_2"));
    await writeFile(path.join(notebookPath("Beta"), ".libera-shared.json"), marker("prj_1"));
    invalidateSharedNotebookCache();
    recordRootTransition(lifecycle, { projectId: "prj_1", from: "Alpha", to: "Beta" });
    recordRootTransition(lifecycle, { projectId: "prj_2", from: "beta", to: "Gamma" });
    await applyPendingRootTransitions();
    assert.equal((await findReview("Gamma/n.md"))?.threads[0].messages[0].text, "beta comment");
    assert.equal((await findReview("Beta/n.md"))?.threads[0].messages[0].text, "alpha comment");
  } finally {
    if (previous === undefined) delete process.env.LIBERA_COLLAB_LIFECYCLE_DIR; else process.env.LIBERA_COLLAB_LIFECYCLE_DIR = previous;
    invalidateSharedNotebookCache();
  }
}));
