// Review 1206: a case-only rename of a shared notebook folder is followed.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { onDiskSpellingOf } from "../../electron/collab/notebooks/fs-ops";

test("onDiskSpellingOf reports the on-disk spelling after a case-only rename", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "libera-case-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = path.join(dir, "SharedNotes");
  mkdirSync(old);
  assert.equal(await onDiskSpellingOf(old), null, "an exact spelling is not a rename");
  renameSync(old, path.join(dir, "sharednotes"));
  if (process.platform === "win32" || process.platform === "darwin") {
    assert.equal(await onDiskSpellingOf(old), path.join(dir, "sharednotes"));
  } else assert.equal(await onDiskSpellingOf(old), null, "case-sensitive volumes use the missing-folder path");
});
