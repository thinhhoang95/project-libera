// Review 2026-12-06: a folder's own entry decides its disk spelling even when an older child entry still carries the old
// case, and Acknowledge may clear unused shared images/HTML bundles (never host-owned Python code).

import assert from "node:assert/strict";
import test from "node:test";

import { computeLayout } from "../../electron/collab/notebooks/layout";
import type { ManifestEntry } from "../../src/lib/collab/protocol/schema";
import { sharedMayClear } from "../../src/lib/storage/integrity";

function entry(fileId: string, filePath: string, createdAt: number, kind: ManifestEntry["kind"] = "doc"): ManifestEntry {
  return { fileId, path: filePath, kind, createdAt, updatedAt: createdAt } as unknown as ManifestEntry;
}

test("a respelled folder entry is not snapped back by an older child's spelling", () => {
  const layout = computeLayout([entry("fil_child", "Foo/a.md", 1), entry("fil_folder", "foo", 5, "folder")]);
  assert.equal(layout.paths.get("fil_folder"), "foo");
  assert.equal(layout.paths.get("fil_child"), "foo/a.md");
});

test("Acknowledge may clear an unused shared image or HTML bundle, not Python code", () => {
  assert.equal(sharedMayClear({ type: "asset", path: "_assets/gone/pic.png" }, "Shared"), true);
  assert.equal(sharedMayClear({ type: "asset", path: "_assets/gone/gone.py" }, "Shared"), false);
});
