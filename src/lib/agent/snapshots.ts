import { notifySearchChanges } from "@/lib/storage/search-updates";
import { isSharedNotebookPath, sharedNotebookMarker } from "@/lib/collab/shared-notebook";
import { getHostStatus } from "@/lib/collab/host-client";
import { deleteSharedFileIfUntouched, listSharedEntries, lookupSharedOperation, readSharedText, SharedWriteError, withdrawSharedRun, writeSharedText } from "@/lib/collab/shared-writes";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { getStateRoot } from "@/lib/storage/paths";
import { LIBERA_SYSTEM_DIR } from "@/lib/storage/constants";
import { writeJsonState } from "@/lib/storage/json-state";
import { resolveLibraryPath } from "./library";
import { withReviewFiles } from "./review-store";
import type { UndoResult } from "./types";

// Before an agent run first writes a file, its original content is kept here
// so the run, or any single file in it, can be undone. Manifests live in the
// app's state folder, never inside a notebook.
//
// Files in a shared notebook are recorded with `shared`. Since Phase 3 the
// agent's changes there are suggestions (`mode: "suggest"`): undo withdraws
// the run's pending suggestions on the document. Runs from before recorded
// direct edits (no mode); their undo still sends inverse edits through the
// host (provenance "undo") instead of writing the working copy. That is the
// only use left of the direct-edit path.

/**
 * What undo needs to find a file the run added to a shared notebook. Saved
 * BEFORE the create request, so a lost response still leaves the operation id
 * to ask the host about. Manifests of the first version hold only `fileId`.
 */
type SharedCreation = {
  projectId?: string;
  operationId?: string;
  fileId?: string;
  /** The collaboration account that made the file: undo refuses under another one. */
  accountId?: string;
};

type SnapshotFile = {
  /** False when the run created the file. */
  existed: boolean;
  /** Content on disk before the run touched it. */
  original: string | null;
  /** Unsaved editor draft the agent started from, when it differed from disk. */
  draft?: string;
  /** Hash of the content the agent last wrote, to detect later edits. */
  written: string;
  reverted?: boolean;
  /** Where the file is now, when a notebook migration moved it after the run (recordMovedRunFiles). */
  movedTo?: string;
  /**
   * Set when the file is a shared document: undo goes through the collab
   * host. "suggest": the run made suggestions (`suggestions` lists them);
   * without a mode, an older run's direct edits. `created`: the run added
   * the file (empty, its content suggested); undo removes it while it is
   * still untouched, by its manifest file id.
   */
  shared?: { docId: string; mode?: "suggest"; suggestions?: string[]; created?: SharedCreation };
};

type Manifest = { version: 1; runId: string; createdAt: string; files: Record<string, SnapshotFile> };

const MAX_MANIFESTS = 200;
const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
const RUN_ID_PATTERN = /^[a-z0-9-]{8,64}$/i;

export function hashContent(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

export function isRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_PATTERN.test(value);
}

function runsDirectory() {
  return path.join(getStateRoot(), LIBERA_SYSTEM_DIR, "agent-runs");
}

function manifestPath(runId: string) {
  if (!isRunId(runId)) throw new Error("Invalid run id.");
  return path.join(runsDirectory(), `${runId}.json`);
}

async function writeManifest(manifest: Manifest) {
  await writeJsonState(manifestPath(manifest.runId), manifest);
}

async function readManifest(runId: string): Promise<Manifest | null> {
  try {
    const manifest = JSON.parse(await readFile(manifestPath(runId), "utf8")) as Manifest;
    return manifest?.version === 1 && manifest.files && typeof manifest.files === "object" ? manifest : null;
  } catch { return null; }
}

/** Removes old manifests so the folder cannot grow without bound. */
async function pruneManifests(keep: string) {
  let names: string[];
  try { names = (await readdir(runsDirectory())).filter((name) => name.endsWith(".json")); }
  catch { return; }
  const entries = await Promise.all(names.map(async (name) => {
    try { return { name, mtime: (await stat(path.join(runsDirectory(), name))).mtimeMs }; }
    catch { return null; }
  }));
  const sorted = entries.filter((entry): entry is { name: string; mtime: number } => !!entry && entry.name !== `${keep}.json`)
    .sort((left, right) => right.mtime - left.mtime);
  const cutoff = Date.now() - MAX_AGE_MS;
  await Promise.all(sorted.filter((entry, index) => index >= MAX_MANIFESTS - 1 || entry.mtime < cutoff)
    .map((entry) => rm(path.join(runsDirectory(), entry.name), { force: true })));
}

/** Runs started in this process keep their manifest in memory; a migration updates it there (recordMovedRunFiles). */
const ACTIVE_RUNS = Symbol.for("libera.activeRunSnapshots");
const MAX_ACTIVE_RUNS = 20;
function activeRuns() {
  const holder = globalThis as { [ACTIVE_RUNS]?: Map<string, RunSnapshots> };
  return holder[ACTIVE_RUNS] ??= new Map();
}

/**
 * One chain of tasks per run id and purpose, in this process: a failed task
 * does not stop the ones queued after it, and its caller still gets the error.
 * "manifest": every read-modify-write of a run's manifest file (the run's own
 * saves, undo's progress marks, migrations). "undo": whole Undo requests of
 * one run, so two requests never act on the same file at once.
 */
const CHAINS = Symbol.for("libera.runSnapshotChains");
function serialized<T>(kind: "manifest" | "undo", runId: string, task: () => Promise<T>): Promise<T> {
  const holder = globalThis as { [CHAINS]?: Map<string, Promise<unknown>> };
  const chains = holder[CHAINS] ??= new Map();
  const key = `${kind}:${runId}`;
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(task);
  chains.set(key, run);
  void run.finally(() => { if (chains.get(key) === run) chains.delete(key); }).catch(() => undefined);
  return run;
}

/** The manifest to change: the live one for a run of this process (its next save keeps the change), else the file's, reloaded now. */
async function currentManifest(runId: string): Promise<Manifest | null> {
  return activeRuns().get(runId)?.liveManifest() ?? await readManifest(runId);
}

/** Change one file's entry and save, in order with the run's own saves, on the manifest as it is now. */
function patchFile(runId: string, key: string, change: (file: SnapshotFile) => void): Promise<void> {
  return serialized("manifest", runId, async () => {
    const manifest = await currentManifest(runId);
    const file = manifest?.files[key];
    if (!manifest || !file) return;
    change(file);
    await writeManifest(structuredClone(manifest));
  });
}

export class RunSnapshots {
  private manifest: Manifest;

  constructor(readonly runId: string) {
    this.manifest = { version: 1, runId, createdAt: new Date().toISOString(), files: {} };
    const runs = activeRuns();
    runs.set(runId, this);
    for (const id of [...runs.keys()].slice(0, Math.max(0, runs.size - MAX_ACTIVE_RUNS))) runs.delete(id);
  }

  /** Apply a change to the live manifest and save it, in order with the run's own saves. */
  async update(change: (manifest: Manifest) => boolean | Promise<boolean>) {
    if (!Object.keys(this.manifest.files).length) return;
    if (await change(this.manifest)) await this.flush();
  }

  has(filePath: string) {
    return filePath in this.manifest.files;
  }

  /** For undo of a run of this process: it changes this object, not a copy that the next save would overwrite. */
  liveManifest() {
    return this.manifest;
  }

  /** The entry already recording a shared document, so a later suggestion through a renamed path lands on it. */
  keyForDoc(docId: string): string | undefined {
    if (!docId) return undefined;
    return Object.keys(this.manifest.files).find((key) => this.manifest.files[key].shared?.docId === docId);
  }

  /** Call before the first write to a file in this run. */
  async recordOriginal(filePath: string, original: string | null, draft?: string, shared?: { docId: string; mode?: "suggest"; created?: { fileId: string } }) {
    if (this.has(filePath)) return;
    this.manifest.files[filePath] = {
      existed: original !== null,
      original,
      ...(draft !== undefined && draft !== original ? { draft } : {}),
      written: "",
      ...(shared ? { shared: { docId: shared.docId, ...(shared.mode ? { mode: shared.mode, suggestions: [] } : {}), ...(shared.created ? { created: { fileId: shared.created.fileId } } : {}) } } : {}),
    };
    await this.flush();
    if (Object.keys(this.manifest.files).length === 1) void pruneManifests(this.runId).catch(() => undefined);
  }

  /**
   * Call BEFORE asking the host to create a file in a shared notebook: if the
   * answer is lost, Undo still knows which operation to look up. Repeating the
   * call for the same operation is a no-op; another operation at a path this
   * run already recorded would make one entry stand for two files.
   */
  async recordSharedCreation(filePath: string, created: { projectId: string; operationId: string; accountId?: string }) {
    const existing = this.manifest.files[filePath];
    if (existing) {
      if (existing.shared?.created?.operationId === created.operationId) return;
      throw new Error(`${filePath} was already used by this run for another file, so a new file cannot be recorded there. Choose a different file name.`);
    }
    this.manifest.files[filePath] = {
      existed: false,
      original: null,
      written: "",
      shared: { docId: "", mode: "suggest", suggestions: [], created: { projectId: created.projectId, operationId: created.operationId, ...(created.accountId ? { accountId: created.accountId } : {}) } },
    };
    await this.flush();
    if (Object.keys(this.manifest.files).length === 1) void pruneManifests(this.runId).catch(() => undefined);
  }

  /**
   * The host answered: remember the file id. When it placed the file at another
   * path (a name clash), the entry follows to that path, the key later
   * suggestions and the run's changes list use; if that key is taken, the entry
   * keeps its key and records the placed path as `movedTo`. Returns the key.
   */
  async completeSharedCreation(filePath: string, result: { fileId: string; placedPath?: string }): Promise<string> {
    const entry = this.manifest.files[filePath];
    if (!entry?.shared?.created) throw new Error(`No file creation was recorded for ${filePath}.`);
    entry.shared.created.fileId = result.fileId;
    let key = filePath;
    const placed = result.placedPath;
    if (placed && placed !== filePath) {
      if (placed in this.manifest.files) entry.movedTo = placed;
      else {
        delete this.manifest.files[filePath];
        this.manifest.files[placed] = entry;
        key = placed;
      }
    }
    await this.flush();
    return key;
  }

  /** The document id once known (it may have been "" when the creation was recorded). */
  async setSharedDoc(filePath: string, docId: string) {
    const shared = this.manifest.files[filePath]?.shared;
    if (!shared) return;
    shared.docId = docId;
    await this.flush();
  }

  /** The suggestions a write to a shared file created, so the run's summary and undo know them. */
  async recordSuggestions(filePath: string, suggestionIds: string[]) {
    const shared = this.manifest.files[filePath]?.shared;
    if (!shared || shared.mode !== "suggest") return;
    shared.suggestions = [...new Set([...(shared.suggestions ?? []), ...suggestionIds])];
    await this.flush();
  }

  async recordWritten(filePath: string, content: string) {
    const file = this.manifest.files[filePath];
    if (!file) return;
    file.written = hashContent(content);
    await this.flush();
  }

  // Through the same chain as undo's progress marks, and as the latest state when it runs: an older copy never overwrites a newer save.
  private flush() {
    return serialized("manifest", this.runId, () => writeManifest(structuredClone(this.manifest)));
  }
}

async function readCurrent(absolutePath: string) {
  try { return await readFile(absolutePath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Undo of the run's suggestions on one shared document: the pending ones are
 * withdrawn. One already accepted changed the text through a decision, which
 * only "Undo acceptance" in the Suggestions panel reverts; it is reported.
 */
async function withdrawSharedSuggestions(runId: string, filePath: string, file: SnapshotFile): Promise<UndoResult> {
  const docId = file.shared!.docId;
  try {
    const result = await withdrawSharedRun(filePath, docId, runId);
    const decided = result.skipped.filter((item) => item.status === "accepted" || item.status === "rejected");
    const accepted = decided.filter((item) => item.status === "accepted").length;
    if (accepted) {
      return {
        path: filePath,
        status: "conflict",
        shared: true,
        withdrawn: result.withdrawn.length,
        message: `${accepted === 1 ? "A suggestion" : `${accepted} suggestions`} the agent made in ${filePath} ${accepted === 1 ? "was" : "were"} already accepted, so ${accepted === 1 ? "it was" : "they were"} not undone; use Undo acceptance in the Suggestions panel.${result.withdrawn.length ? ` ${result.withdrawn.length} pending ${result.withdrawn.length === 1 ? "suggestion was" : "suggestions were"} withdrawn.` : ""}`,
      };
    }
    return { path: filePath, status: "restored", shared: true, withdrawn: result.withdrawn.length };
  } catch (error) {
    return { path: filePath, status: "conflict", shared: true, message: error instanceof Error ? error.message : `The agent's suggestions in ${filePath} could not be withdrawn.` };
  }
}

/** What undoing one shared creation concluded; `revert` is whether the entry is finished (a later Undo answers already-reverted). */
type CreationUndo = { result: UndoResult; revert: boolean };

/**
 * Undo of a file the run added to a shared notebook, outside the review lock:
 * the host's delete follows the committed change, which takes that lock itself.
 *
 * The file is identified by its manifest file id, from the authoritative list,
 * so an absent entry means it is gone (a repeat of Undo, or someone deleted
 * it) and a missing local doc index entry never does. Then the run's pending
 * suggestions are withdrawn and the host deletes the file only while it is
 * untouched, which it checks itself right before committing. Anything that
 * stops us from being sure (host down, notebook unshared, another account)
 * is a conflict that keeps the snapshot, so Undo can be tried again.
 */
async function undoSharedCreation(runId: string, filePath: string, file: SnapshotFile): Promise<CreationUndo> {
  const created = file.shared!.created!;
  const where = file.movedTo ?? filePath;
  const conflict = (message: string, extra: Partial<UndoResult> = {}): CreationUndo => ({
    revert: false,
    result: { path: filePath, ...(where !== filePath ? { currentPath: where } : {}), status: "conflict", shared: true, message, ...extra },
  });
  if (!isSharedNotebookPath(where)) return conflict(`${where} is not in a shared notebook on this computer now, so it was not undone.`);
  const notebook = where.split("/")[0];
  const marker = sharedNotebookMarker(notebook);
  const projectId = created.projectId ?? marker?.projectId;
  if (!marker || (created.projectId && marker.projectId !== created.projectId)) {
    return conflict(`${notebook} is not the shared notebook the agent created ${where} in, so it was not undone.`);
  }
  try {
    // Another account's host would delete the file as someone else, and a withdrawal of "my" suggestions would skip them.
    if (created.accountId) {
      const account = (await getHostStatus()).account;
      if (account?.id !== created.accountId) {
        return conflict(`${where} was added while signed in to collaboration as a different account than now, so it was not undone. Sign in as that account and try again.`);
      }
    }
    let fileId = created.fileId;
    if (!fileId) {
      // The create response was lost: the host's receipt says whether it ever made the file.
      if (!created.operationId || !projectId) return conflict(`Libera cannot tell whether ${where} was created, so it was not undone.`);
      const receipt = await lookupSharedOperation(notebook, projectId, created.operationId);
      if (!receipt) return { revert: true, result: { path: filePath, status: "deleted", shared: true, message: `${where}: the file was never created, so there is nothing to undo.` } };
      fileId = receipt.fileId;
      if (!fileId) return conflict(`${where} was created, but Libera could not identify it, so it was not undone.`);
      const known = fileId;
      await patchFile(runId, filePath, (entry) => { if (entry.shared?.created) entry.shared.created.fileId = known; });
    }
    const entry = (await listSharedEntries(notebook)).find((item) => item.fileId === fileId);
    // Not in the manifest any more: removed already (an earlier Undo, or a collaborator).
    if (!entry) return { revert: true, result: { path: filePath, status: "deleted", shared: true, withdrawn: 0 } };
    const current = entry.path;
    const docId = entry.docId ?? file.shared!.docId;
    if (!docId) return conflict(`${current} is not a text document in the shared notebook, so it was not undone.`);
    const moved = current !== filePath ? { currentPath: current } : {};

    const withdrawal = await withdrawSharedRun(current, docId, runId);
    const withdrawn = withdrawal.withdrawn.length;
    if (withdrawal.skipped.some((item) => item.reason === "not-owner")) {
      return conflict(`Some of the agent's suggestions in ${current} belong to another account, so ${current} was not undone.`, { ...moved, withdrawn });
    }
    const accepted = withdrawal.skipped.filter((item) => item.status === "accepted").length;
    if (accepted) {
      return conflict(`${accepted === 1 ? "A suggestion" : `${accepted} suggestions`} the agent made in ${filePath} ${accepted === 1 ? "was" : "were"} already accepted, so ${accepted === 1 ? "it was" : "they were"} not undone; use Undo acceptance in the Suggestions panel.${withdrawn ? ` ${withdrawn} pending ${withdrawn === 1 ? "suggestion was" : "suggestions were"} withdrawn.` : ""}`, { ...moved, withdrawn });
    }
    let deletion: Awaited<ReturnType<typeof deleteSharedFileIfUntouched>>;
    try {
      deletion = await deleteSharedFileIfUntouched(current, { expectedFileId: fileId, docId });
    } catch (error) {
      if (error instanceof SharedWriteError && error.code === "not-untouched") {
        // The host client prefixes its errors ("Could not change X in the shared notebook: <reason>"); the reason is what matters here.
        const why = error.message.replace(/^Could not change .*? in the shared notebook:\s*/, "").replace(/[.\s]+$/, "");
        return conflict(`${withdrawn ? "The agent's pending suggestions were withdrawn, but " : ""}${current} was kept because ${why}.`, { ...moved, withdrawn });
      }
      throw error;
    }
    notifySearchChanges([current]);
    const done = { path: filePath, ...moved, status: "deleted" as const, shared: true, withdrawn };
    if (deletion.unfinished.length) {
      // The deletion is committed; only records kept on this computer remain.
      return { revert: true, result: { ...done, message: `${current} was deleted, but its ${deletion.unfinished.join(", ")} could not be removed. Run Check Notebook to settle them.` } };
    }
    if (!deletion.acknowledged) {
      // The server may still roll it back: not final, so a later Undo looks again.
      return { revert: false, result: { ...done, unconfirmed: true, message: `${current} was deleted here, and the collaboration server has not confirmed it yet. Undo again later if it comes back.` } };
    }
    return { revert: true, result: done };
  } catch (error) {
    return conflict(error instanceof Error ? error.message : `${where} could not be removed from the shared notebook.`);
  }
}

/** Undo of an older run's direct edits to one shared document: inverse edits through the host, only while it still holds exactly what the agent wrote. */
async function undoSharedFile(runId: string, filePath: string, file: SnapshotFile): Promise<UndoResult> {
  if (!isSharedNotebookPath(filePath)) {
    return { path: filePath, status: "conflict", message: `${filePath} is no longer in a shared notebook on this computer, so it was not undone.` };
  }
  let current: string;
  try { current = (await readSharedText(filePath)).text; }
  catch (error) { return { path: filePath, status: "conflict", message: error instanceof Error ? error.message : `${filePath} could not be read from the shared notebook.` }; }
  if (file.written && hashContent(current) !== file.written) {
    return { path: filePath, status: "conflict", message: `${filePath} changed after the agent edited it (in the shared notebook), so it was not undone.` };
  }
  try {
    // expectedBefore: a collaborator's edit between the read and the write
    // makes this a conflict instead of reverting their text too.
    const result = await writeSharedText(filePath, file.original ?? "", { source: "undo", feature: "agent", runId }, { expectedBefore: current });
    if (result.conflict) return { path: filePath, status: "conflict", message: `${filePath} changed while undoing (in the shared notebook), so it was not undone.` };
    return { path: filePath, status: "restored", content: result.text, shared: true };
  } catch (error) {
    return { path: filePath, status: "conflict", message: error instanceof Error ? error.message : `${filePath} could not be undone in the shared notebook.` };
  }
}

/** Restore files changed by a run: all of them, or only `paths`. Files edited after the run are left alone. */
export async function undoRun(runId: string, paths?: string[]): Promise<UndoResult[]> {
  // One Undo of a run at a time: a second request reads what the first has finished.
  return serialized("undo", runId, async () => {
    const manifest = await currentManifest(runId);
    if (!manifest) throw new Error("This run's undo history is no longer available.");
    const targets = Object.keys(manifest.files).filter((filePath) => !paths || paths.includes(filePath));
    const creation = (filePath: string) => manifest.files[filePath].shared?.mode === "suggest" && !!manifest.files[filePath].shared?.created;
    const byPath = new Map<string, UndoResult>();
    const others = targets.filter((filePath) => !creation(filePath));
    if (others.length) {
      const results = await withReviewFiles(others.map((filePath) => manifest.files[filePath].movedTo ?? filePath), () => undoFiles(runId, manifest, others));
      for (const result of results) byPath.set(result.path, result);
    }
    // Outside the review lock: the host's delete follows the change under that lock itself.
    for (const filePath of targets.filter(creation)) {
      const file = manifest.files[filePath];
      if (file.reverted) { byPath.set(filePath, { path: filePath, status: "already-reverted" }); continue; }
      const { result, revert } = await undoSharedCreation(runId, filePath, file);
      if (revert) await markReverted(runId, filePath, file);
      byPath.set(filePath, result);
    }
    return targets.map((filePath) => byPath.get(filePath)!);
  });
}

/** One file's undo is final: saved at once, so a failure on a later file cannot lose it. */
async function markReverted(runId: string, filePath: string, file: SnapshotFile) {
  file.reverted = true;
  await patchFile(runId, filePath, (entry) => { entry.reverted = true; });
}

async function undoFiles(runId: string, manifest: Manifest, targets: string[]): Promise<UndoResult[]> {
  const results: UndoResult[] = [];
  for (const filePath of targets) {
    const file = manifest.files[filePath];
    if (file.reverted) { results.push({ path: filePath, status: "already-reverted" }); continue; }
    if (file.shared) {
      const result = file.shared.mode !== "suggest" ? await undoSharedFile(runId, filePath, file) : await withdrawSharedSuggestions(runId, filePath, file);
      results.push(result);
      if (result.status === "restored" || result.status === "deleted") await markReverted(runId, filePath, file);
      continue;
    }
    // A file migrated to another notebook after the run is undone where it is now.
    const diskPath = file.movedTo ?? filePath;
    const moved = file.movedTo ? { currentPath: file.movedTo } : {};
    let absolutePath: string;
    try { absolutePath = (await resolveLibraryPath(diskPath)).absolutePath; }
    catch (error) { results.push({ path: filePath, ...moved, status: "missing", message: error instanceof Error ? error.message : "The file's notebook is unavailable." }); continue; }
    if (isSharedNotebookPath(diskPath)) {
      // The notebook was shared after the run, and the file may have been renamed since (the host moves it; its history follows: shared-record-follow.ts).
      // Restoring text goes through the host, as for a run made after sharing, and only while the document still holds what the agent wrote.
      if (file.existed) {
        const result = await undoSharedFile(runId, diskPath, file);
        results.push({ ...result, path: filePath, ...moved });
        if (result.status === "restored") await markReverted(runId, filePath, file);
        continue;
      }
      // Deleting a file the agent created would bypass the collab host.
      results.push({ path: filePath, ...moved, status: "conflict", message: `${diskPath} is in a shared notebook now, so it was not undone.` });
      continue;
    }
    const current = await readCurrent(absolutePath);
    if (current === null && file.existed) {
      results.push({ path: filePath, ...moved, status: "missing", message: `${diskPath} no longer exists.` });
      continue;
    }
    if (current !== null && file.written && hashContent(current) !== file.written) {
      results.push({ path: filePath, ...moved, status: "conflict", message: `${diskPath} changed after the agent edited it, so it was not undone.` });
      continue;
    }
    if (!file.existed) {
      // A file the agent created may be something another note shows or links to by now (a page, a bundle's script): then it stays.
      // A note it created is removed with its own assets, code and ink, through the note's sidecar lifecycle, not just the file.
      if (current !== null) {
        const { removeAgentCreatedFile } = await import("@/lib/storage/markdown-assets");
        if (await removeAgentCreatedFile(diskPath, absolutePath, current) === "in-use") {
          results.push({ path: filePath, ...moved, status: "conflict", message: `${diskPath} is shown or linked by a note now (or the notes could not all be read), so it was not removed.` });
          continue;
        }
      } else await rm(absolutePath, { force: true });
      results.push({ path: filePath, ...moved, status: "deleted" });
    } else {
      await writeFile(absolutePath, file.original ?? "", "utf8");
      results.push({ path: filePath, ...moved, status: "restored", content: file.original ?? "", ...(file.draft !== undefined ? { draft: file.draft } : {}) });
    }
    await markReverted(runId, filePath, file);
    notifySearchChanges([diskPath]);
  }
  return results;
}

/** How a notebook migration changed a file a run may have edited (recordMovedRunFiles). */
export type MovedRunFile = {
  to: string;
  /** Rewrites applied to the file (image paths, citation keys): applied to the original and draft, so Undo restores text that works where the file is now. */
  transform?: (text: string) => string | Promise<string>;
  /** The file's hash before and after those rewrites: a run that wrote `before` counts as having written `after`. */
  hashes?: { before: string; after: string };
};

async function applyMoves(manifest: Manifest, moves: ReadonlyMap<string, MovedRunFile>) {
  let changed = false;
  for (const [key, file] of Object.entries(manifest.files)) {
    if (file.shared) continue;
    const move = moves.get(file.movedTo ?? key);
    if (!move) continue;
    if (move.to === key) delete file.movedTo;
    else file.movedTo = move.to;
    if (move.transform) {
      if (file.original !== null) file.original = await move.transform(file.original);
      if (file.draft !== undefined) file.draft = await move.transform(file.draft);
    }
    if (move.hashes && file.written === move.hashes.before) file.written = move.hashes.after;
    changed = true;
  }
  return changed;
}

/**
 * Files moved to new paths by a notebook migration: a run that changed them
 * can still be undone, where they are now. Manifests keep the recorded path
 * as the key, since the run's changes list (in chat history) names it. Runs
 * of this process are updated in memory, so their next save keeps the change.
 */
export async function recordMovedRunFiles(moves: ReadonlyMap<string, MovedRunFile>) {
  if (!moves.size) return;
  const live = activeRuns();
  for (const run of live.values()) await run.update(async (manifest: Manifest) => applyMoves(manifest, moves));
  let names: string[];
  try { names = (await readdir(runsDirectory())).filter((name) => name.endsWith(".json")); }
  catch { return; }
  for (const name of names) {
    const runId = name.slice(0, -".json".length);
    if (!isRunId(runId) || live.has(runId)) continue;
    const manifest = await readManifest(runId);
    if (!manifest) continue;
    await serialized("manifest", runId, async () => {
      const latest = await readManifest(runId);
      if (latest && await applyMoves(latest, moves)) await writeManifest(latest);
    });
  }
}

/** A folder moved in the app (rename, archive): every file the runs recorded under it follows. */
export async function recordMovedRunFolder(from: string, to: string) {
  const moves = new Map<string, MovedRunFile>();
  for (const file of (await listRunFiles()).files) {
    if (file.path.startsWith(`${from}/`)) moves.set(file.path, { to: to + file.path.slice(from.length) });
  }
  await recordMovedRunFiles(moves);
}

/** The files undo history can restore, where each is now: for checks. Read only. */
export async function listRunFiles(): Promise<{ files: { runId: string; path: string; recordedPath: string; reverted: boolean; shared: boolean }[]; unreadable: number }> {
  let names: string[];
  try { names = (await readdir(runsDirectory())).filter((name) => name.endsWith(".json")); }
  catch { return { files: [], unreadable: 0 }; }
  const files: { runId: string; path: string; recordedPath: string; reverted: boolean; shared: boolean }[] = [];
  let unreadable = 0;
  for (const name of names) {
    const runId = name.slice(0, -".json".length);
    const manifest = isRunId(runId) ? await readManifest(runId) : null;
    if (!manifest) { unreadable += 1; continue; }
    for (const [key, file] of Object.entries(manifest.files)) {
      files.push({ runId, path: file.movedTo ?? key, recordedPath: key, reverted: !!file.reverted, shared: !!file.shared });
    }
  }
  return { files, unreadable };
}
