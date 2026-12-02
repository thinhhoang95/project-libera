import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { htmlBundleMembersNotShared } from "../../electron/collab/notebooks/fs-ops";
import { pendingRootTransitions, recordRootTransition } from "../../src/lib/collab/root-transitions";
import { invalidateSharedNotebookCache } from "../../src/lib/collab/shared-notebook";
import { encodeInkSamples, sampleBounds } from "../../src/lib/ink/codec";
import { inkFolderPath, reconcileInkFolders, resetInkStorageForTests, writeInk } from "../../src/lib/storage/ink";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { getAdminRoot, notebookPath, orphanedSidecarsDirectoryPath } from "../../src/lib/storage/paths";
import { ORPHAN_GRACE_MS, ORPHAN_RETENTION_MS } from "../../src/lib/storage/pdf-sidecars";
import { applyPendingRootTransitions } from "../../src/lib/storage/root-transitions";

// Sharing a notebook that holds embedded pages names the bundle members it leaves out; a shared
// notebook rebound to a renamed folder makes the notes' addresses follow.

test("bundle members that sharing leaves out are listed, the rest are not", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "libera-html-sharing-"));
  try {
    const bundle = path.join(root, "_assets", "n", "p@html");
    await mkdir(path.join(bundle, "lib"), { recursive: true });
    await writeFile(path.join(bundle, "page.html"), "<p>x</p>");
    await writeFile(path.join(bundle, "lib", "app.js"), "1");
    await writeFile(path.join(bundle, ".env.json"), "{}");
    await writeFile(path.join(bundle, "data.csv.part"), "a,b");
    await writeFile(path.join(bundle, "big.bin"), Buffer.alloc(2048));
    await symlink(path.join(bundle, "page.html"), path.join(bundle, "link.html"));
    const walked = [
      { relative: "_assets", kind: "folder" }, { relative: "_assets/n", kind: "folder" }, { relative: "_assets/n/p@html", kind: "folder" },
      { relative: "note.md", kind: "file" },
    ];
    const left = await htmlBundleMembersNotShared(root, walked, 1024);
    assert.deepEqual(left, [
      "_assets/n/p@html/.env.json (hidden or temporary file)",
      "_assets/n/p@html/big.bin (over 0 MB)",
      "_assets/n/p@html/data.csv.part (hidden or temporary file)",
      "_assets/n/p@html/link.html (a link)",
    ]);
    assert.deepEqual(await htmlBundleMembersNotShared(root, [{ relative: "note.md", kind: "file" }], 1024), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a rebind rewrites asset-route addresses and keeps the link step pending when the host is away", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-html-rebind-"));
  const keys = ["LIBERA_DATA_DIR", "LIBERA_COLLAB_LIFECYCLE_DIR"] as const;
  const saved = keys.map((key) => process.env[key]);
  const lifecycle = path.join(directory, "lifecycle");
  process.env.LIBERA_DATA_DIR = directory;
  process.env.LIBERA_COLLAB_LIFECYCLE_DIR = lifecycle;
  invalidateSharedNotebookCache();
  try {
    const root = getAdminRoot();
    await mkdir(path.join(root, "New", "_assets", "p@html"), { recursive: true });
    await writeFile(path.join(root, "New", "_assets", "p@html", "page.html"), "<p>x</p>");
    await writeFile(path.join(root, "New", "b.md"), "# B\n");
    await writeFile(path.join(root, "New", ".libera-shared.json"), JSON.stringify({ projectId: "prj_1", serverUrl: "https://collab.example", accountId: "acc_1", manifestDocId: "doc_m", sharedAt: "2026-11-01T00:00:00.000Z", folderId: "fld_1" }));
    await mkdir(path.join(root, "Refs"), { recursive: true });
    const note = path.join(root, "Refs", "a.md");
    await writeFile(note, [
      "![Page](/api/files/raw/Old/_assets/p@html/page.html)",
      "![Alt](/api/markdown-assets/raw?document=Old%2Fb.md&asset=_assets%2Fp%40html%2Fpage.html)",
      "",
    ].join("\n"));
    invalidateSharedNotebookCache();
    recordRootTransition(lifecycle, { projectId: "prj_1", from: "Old", to: "New" });
    const outcome = await applyPendingRootTransitions();
    const text = await readFile(note, "utf8");
    // The asset-route address is rewritten on disk; the link step needs the collaboration host, which is not running here:
    // it is reported, and the rebind stays pending so the next look repeats it.
    assert.match(text, /document=New%2Fb\.md/);
    assert.match(outcome?.unfinished.join(" ") ?? "", /collaboration is not running/);
    assert.equal(pendingRootTransitions(lifecycle).length, 1, "kept for a retry");
  } finally {
    keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
    invalidateSharedNotebookCache();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a note's ink set aside after its folder moved outside Libera is never expired", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-html-ink-"));
  const previous = { data: process.env.LIBERA_DATA_DIR, config: process.env.LIBERA_CONFIG_PATH };
  process.env.LIBERA_DATA_DIR = path.join(directory, "master");
  process.env.LIBERA_CONFIG_PATH = path.join(directory, "user-data", "config.json");
  resetInkStorageForTests();
  try {
    await createNotebook("Notes");
    await mkdir(path.join(notebookPath("Notes"), "Lab"), { recursive: true });
    await writeFile(path.join(notebookPath("Notes"), "Lab", "n.md"), "# N\n");
    const samples = [{ x: 1, y: 1, pressure: 0.5 }, { x: 5, y: 6, pressure: 0.5 }];
    const stroke = { id: "s1", brush: "pen", color: "#000000", opacity: 1, width: 1, lineStyle: "solid", points: encodeInkSamples(samples), bounds: sampleBounds(samples), createdAt: new Date(1_700_000_000_000).toISOString() } as never;
    await writeInk("Notes/Lab/n.md", "text", { add: [stroke] }, { unit: "px", width: 600, height: 800 });
    assert.ok(existsSync(inkFolderPath("Notes", ["Lab", "n.md"])));
    // Finder renames Lab to Results: the note is at a new path and its ink is at the old one.
    await rename(path.join(notebookPath("Notes"), "Lab"), path.join(notebookPath("Notes"), "Results"));
    const now = Date.now();
    await reconcileInkFolders("Notes", [], { now });
    await reconcileInkFolders("Notes", [], { now: now + ORPHAN_GRACE_MS });
    assert.ok(!existsSync(inkFolderPath("Notes", ["Lab", "n.md"])), "set aside");
    const aside = orphanedSidecarsDirectoryPath("Notes", "ink");
    assert.equal((await readdir(aside)).length, 1);
    await reconcileInkFolders("Notes", [], { now: now + ORPHAN_GRACE_MS + ORPHAN_RETENTION_MS + 1000 });
    assert.equal((await readdir(aside)).length, 1, "still kept after the retention period");
  } finally {
    for (const [key, value] of [["LIBERA_DATA_DIR", previous.data], ["LIBERA_CONFIG_PATH", previous.config]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetInkStorageForTests();
    await rm(directory, { recursive: true, force: true });
  }
});
