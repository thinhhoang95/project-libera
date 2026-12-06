import { copyLifecycleSidecar } from "@/lib/storage/sidecar-lifecycle";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { recordPdfAnnotationsSource } from "@/lib/storage/annotations";
import { sharedNotebookMarker } from "@/lib/collab/shared-notebook";
import { getFileType } from "@/lib/storage/file-types";
import { isCaseOnlyRename, pathExists, renameCaseAlias, writeJsonAtomically } from "@/lib/storage/fs-utils";
import { foldedFileName } from "@/lib/storage/file-names";
import { fileExistence } from "@/lib/storage/library-links";
import { DestinationTakenError, movePathExclusive, writeFileExclusive } from "../../../electron/collab/notebooks/fs-ops";
import { cachedPdfIdentity, parsePdfIdentity, type PdfIdentity } from "@/lib/storage/pdf-identity";
import {
  definitionsDirectoryPath,
  definitionsPath,
  filePathFromParts,
  notebookPath,
  notebookSystemDirectoryPath,
  orphanedSidecarsDirectoryPath,
  pdfAnnotationsDirectoryPath,
  pdfAnnotationsPath,
  pdfOutlinePath,
  pdfOutlinesDirectoryPath,
  relativeFilePath,
  splitFilePath,
} from "@/lib/storage/paths";
import { deletePdfTextCache } from "@/lib/storage/pdf-text-cache";

// A PDF's side-cars on this computer — its annotations and comment threads,
// its generated outline, its definitions cards, and the disposable text cache
// — are stored by the PDF's path. Libera takes them along when it renames,
// moves, copies, archives or deletes the PDF itself (files.ts). This module
// covers the moves it does not make:
//
// - A shared notebook's collab host moved or removed the PDF (a collaborator,
//   or this user through the host): followSharedPdfChanges, from the host's
//   tree-changed events. A removed PDF's side-cars are set aside, not deleted.
// - The PDF was renamed, moved or deleted outside Libera (Finder, Explorer, a
//   sync client): reconcilePdfSidecars, on every library refresh. A side-car
//   whose PDF is gone goes to the PDF with the same bytes (the size and
//   SHA-256 it recorded), when exactly one PDF in the notebook without that
//   kind of side-car has them. Otherwise, after a short grace period, it is
//   set aside in `.libera/orphaned-sidecars/<kind>/`, so a different PDF later
//   saved under the old name does not inherit it, and it is put back if its
//   PDF returns (from the trash, say) within ORPHAN_RETENTION_MS.

export type PdfSidecarKind = "annotations" | "outline" | "definitions";

type KindStore = {
  kind: PdfSidecarKind;
  path: (notebook: string, pathParts: string[]) => string;
  directory: (notebook: string) => string;
};

const KINDS: KindStore[] = [
  { kind: "annotations", path: pdfAnnotationsPath, directory: (notebook) => pdfAnnotationsDirectoryPath(notebook) },
  { kind: "outline", path: pdfOutlinePath, directory: (notebook) => pdfOutlinesDirectoryPath(notebook) },
  { kind: "definitions", path: definitionsPath, directory: (notebook) => definitionsDirectoryPath(notebook, []) },
];

/** A side-car whose PDF went missing is set aside only after this long, so an in-progress move is not mistaken for one. */
export const ORPHAN_GRACE_MS = 30_000;
/**
 * Set-aside side-cars are kept this long for their PDF to come back. Past it
 * they are deleted only when nothing of their PDF is left to come back to
 * (mayBeBack): a file with their bytes, or with none recorded any file at the
 * old path, keeps them for the user even when its slot is taken or the match
 * is ambiguous. Check Notebook lists what is kept.
 */
export const ORPHAN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** Set-aside side-cars are matched against the notebook at most this often when nothing new went missing. */
const STORED_ORPHAN_SCAN_MS = 60_000;

type OrphanRecord = {
  kind: PdfSidecarKind;
  /** The PDF's library path when it went missing. */
  originalPath: string;
  orphanedAt: string;
  source: PdfIdentity | null;
  sidecar: unknown;
};

/**
 * Moves a side file or folder into a slot that must be free, never replacing
 * what a save put there meanwhile; the source stays until the move has
 * published it. False when the slot is taken or the source is gone.
 */
export async function moveToFreeSlot(from: string, to: string): Promise<boolean> {
  try { await movePathExclusive(from, to); return true; }
  catch (error) {
    if (error instanceof DestinationTakenError || (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    // Windows refuses to rename a folder onto a folder with its own error: a slot that is now taken, with the source still here, is that.
    if (await pathExists(to) && await pathExists(from)) return false;
    throw error;
  }
}

const isPdfSidecarName = (name: string) => /\.pdf\.json$/i.test(name);

async function readJson(file: string): Promise<unknown> {
  try { return JSON.parse(await readFile(file, "utf8")); } catch { return null; }
}

const sidecarIdentity = (json: unknown) => parsePdfIdentity((json as { source?: unknown } | null)?.source);

/** Bytes allowed for the side-car's own name inside a set-aside name: 255 less the `<ms>-<uuid8>-` prefix (23) and the `.<pid>.<uuid>.tmp` the atomic write appends (up to 52), with margin. */
const SET_ASIDE_NAME_BYTES = 170;

/** A side-car's file name shortened to fit a set-aside name, keeping its `.pdf.json` ending and a hash of the whole name so two long names never collide; the original path stays in the record. */
export function setAsideBaseName(base: string) {
  if (Buffer.byteLength(base) <= SET_ASIDE_NAME_BYTES) return base;
  const ending = /\.pdf\.json$/i.test(base) ? base.slice(-9) : ".json";
  const digest = createHash("sha256").update(base).digest("hex").slice(0, 12);
  const room = SET_ASIDE_NAME_BYTES - Buffer.byteLength(ending) - digest.length - 1;
  let head = "";
  for (const character of base) {
    if (Buffer.byteLength(head + character) > room) break;
    head += character;
  }
  return `${head}-${digest}${ending}`;
}

/** Sets a side-car aside, with where it came from. */
async function setAside(notebook: string, store: KindStore, sidecarPath: string, originalPath: string) {
  const text = await readFile(sidecarPath, "utf8").catch(() => null);
  if (text === null) return;
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { return; }
  if (json === null) return;
  const record: OrphanRecord = { kind: store.kind, originalPath, orphanedAt: new Date().toISOString(), source: sidecarIdentity(json), sidecar: json };
  const name = `${Date.now()}-${randomUUID().slice(0, 8)}-${setAsideBaseName(path.basename(sidecarPath))}`;
  const stored = path.join(orphanedSidecarsDirectoryPath(notebook, store.kind), name);
  await writeJsonAtomically(stored, record);
  // Newer bytes written while the record was saved are not what was set aside: keep them, and drop the record, which would come back later as a stale copy.
  if (await readFile(sidecarPath, "utf8").catch(() => null) !== text) { await rm(stored, { force: true }).catch(() => undefined); return; }
  await rm(sidecarPath, { force: true });
}

/**
 * Follows the collab host's moves and removals of PDFs in a shared notebook.
 * A path-only event proves nothing about which file is which, so nothing is
 * overwritten or erased: each side-car is copied to the new path only when
 * the PDF there has the bytes the side-car records, and only into a free
 * destination; the original is retired only once the old name has no PDF.
 * A removal sets them aside (retireRemovedPdf), or leaves them when the PDF at the name has the bytes they record. A rename moves them: the old name keeps nothing once its PDF is gone.
 * A legacy side-car (no recorded bytes) follows by legacySidecarFollows: a
 * move this user made through the host (`explicit`) carries it, since the
 * readers already trusted it at the old path; a collaborator's move carries it
 * only when the PDF has not changed since the notes were saved. Otherwise it
 * is held where it is, and listed by heldLegacyPdfSidecars (with the host's
 * file ID when the event has one), never attributed by guess.
 * Returns how many side-cars it copied.
 */
export async function followSharedPdfChanges(moves: Array<{ from: string; to: string; fileId?: string }>, removed: string[], options: { explicit?: boolean; manifestRemoved?: boolean } = {}) {
  const explicit = options.explicit === true;
  let changed = await replayPendingPdfMoves();
  // Destinations are exclusive and sources are retained. Occupied paths and
  // swaps wait for identity-based reconciliation rather than destroying work.
  for (const { from, to, fileId } of moves) {
    // A second hop before the first one's PDF arrived: the first still waits, and now ends at the new path.
    retargetPendingMoves(from, to);
    const result = await followOneMove(from, to, explicit, fileId);
    changed += result.changed;
    if (result.waiting) rememberPendingMove(from, to, explicit, fileId);
  }
  // A removed PDF's notes are set aside (recoverable, and put back with the same
  // bytes under the same name), so a new PDF saved at that name starts clean.
  for (const libraryPath of removed) await retireRemovedPdf(libraryPath, options.manifestRemoved === true);
  return changed;
}

/**
 * Sets aside the side-cars of a PDF the host removed, unless the file at that
 * path still has the bytes they record (a rename back, a re-delivery). Nothing
 * is erased: setAside keeps the full record in `orphaned-sidecars`.
 */
async function retireRemovedPdf(libraryPath: string, manifestRemoved = false) {
  try {
    if (getFileType(libraryPath) !== "pdf") return;
    const { notebook, pathParts } = splitFilePath(libraryPath);
    // `manifestRemoved`: the host's manifest, not the disk, is the authority for a shared notebook; a cloud folder may still hold the stale copy.
    const present = manifestRemoved ? false : await pdfExists(libraryPath);
    if (present === null) return; // Unreadable: not known to be gone.
    const pdf = filePathFromParts(notebook, pathParts);
    for (const store of KINDS) {
      const sidecarPath = store.path(notebook, pathParts);
      // Gone: the host confirmed the delete (this runs after the server acknowledged it), so the notes are retired
      // like a local delete's: set aside, recoverable and put back with the same bytes under the same name, and
      // never left to block the path for a new file. Legacy notes (no recorded bytes) go too: there is no PDF for them.
      if (!present) { await setAside(notebook, store, sidecarPath, libraryPath); continue; }
      const identity = sidecarIdentity(await readJson(sidecarPath));
      const current = identity ? await cachedPdfIdentity(pdf).catch(() => null) : null;
      // Same bytes: still this PDF's. Different bytes: the name was reused. A legacy
      // side-car with no identity cannot be told apart: it stays (the readers trust it too).
      if (!identity || !current || (current.contentHash === identity.contentHash && current.size === identity.size)) continue;
      await setAside(notebook, store, sidecarPath, libraryPath);
    }
  } catch { /* Left in place for identity reconciliation. */ }
}

/**
 * Copies the side-cars of one moved PDF. `waiting` is true when a side-car was
 * left behind only because the PDF at the destination is not there yet (or not
 * these bytes yet): a cloud folder delivers the moved file late.
 */
async function followOneMove(from: string, to: string, explicit = false, fileId?: string): Promise<{ changed: number; waiting: boolean }> {
  let changed = 0;
  let waiting = false;
  try {
    if (getFileType(from) !== "pdf" || getFileType(to) !== "pdf" || from === to) return { changed, waiting };
    const source = splitFilePath(from);
    const target = splitFilePath(to);
    const pdf = filePathFromParts(target.notebook, target.pathParts);
    for (const store of KINDS) {
      let mismatch = false;
      const sidecarFrom = store.path(source.notebook, source.pathParts);
      const held = heldKey(store.kind, from, to);
      if (await copyLifecycleSidecar(sidecarFrom, store.path(target.notebook, target.pathParts), notebookPath(target.notebook), async (bytes) => {
        const identity = sidecarIdentity(JSON.parse(bytes.toString("utf8")));
        if (!identity) {
          // A legacy side-car: decided by the one rule, never by guess.
          const verdict = await legacyVerdict(from, to, pdf, sidecarFrom, explicit);
          if (verdict === "held") heldLegacy.set(held, { kind: store.kind, from, to, ...(fileId ? { fileId } : {}), at: Date.now() });
          else if (verdict === "waits") mismatch = true;
          return verdict === "follows";
        }
        const current = await cachedPdfIdentity(pdf).catch(() => null);
        const matches = current !== null && current.contentHash === identity.contentHash && current.size === identity.size;
        if (!matches) mismatch = true;
        return matches;
      }, {
        // A rename moves the notes: nothing stays at the old name once the PDF is not there any more (a copy of the PDF, or a name another file took, keeps them).
        retireSource: async () => (await pdfExists(from)) === false,
      })) { changed += 1; heldLegacy.delete(held); }
      else if (mismatch) waiting = true;
    }
  } catch { /* Unavailable or ambiguous inputs stay in their original sidecar. */ }
  return { changed, waiting };
}

/**
 * Whether a legacy PDF side-car (it records no bytes) follows its PDF to a new
 * path: "follows", "waits" (the PDF is not there yet) or "held" (nothing says
 * the notes are this file's, or the old name still has a PDF). The one rule,
 * for Check Notebook to predict too. A move this user made (`explicit`) is
 * their own act on the file the side-car sat beside. A collaborator's move
 * carries it only with the PDF not newer than the notes (the live import's own
 * legacy rule): a file saved after them was not annotated by them.
 */
export function legacySidecarFollows(input: { explicit: boolean; pdfPresent: boolean | null; oldNameHasPdf: boolean | null; pdfModifiedMs: number; notesModifiedMs: number }): "follows" | "waits" | "held" {
  if (!input.pdfPresent) return "waits";
  if (input.oldNameHasPdf !== false) return "held";
  if (input.explicit) return "follows";
  return input.pdfModifiedMs <= input.notesModifiedMs + 2_000 ? "follows" : "held";
}

async function legacyVerdict(from: string, to: string, pdf: string, sidecar: string, explicit: boolean) {
  const existence = fileExistence();
  const [pdfPresent, oldNameHasPdf, pdfStats, notes] = await Promise.all([existence.isFile(to), existence.isFile(from), stat(pdf).catch(() => null), stat(sidecar).catch(() => null)]);
  return legacySidecarFollows({ explicit, pdfPresent, oldNameHasPdf, pdfModifiedMs: pdfStats?.mtimeMs ?? 0, notesModifiedMs: notes?.mtimeMs ?? 0 });
}

/** Legacy side-cars a move did not carry, kept in memory for Check Notebook and the user. */
const HELD_LEGACY = Symbol.for("libera.heldLegacyPdfSidecars");
type HeldLegacy = { kind: PdfSidecarKind; from: string; to: string; fileId?: string; at: number };
const heldState = globalThis as { [HELD_LEGACY]?: Map<string, HeldLegacy> };
const heldLegacy = heldState[HELD_LEGACY] ??= new Map<string, HeldLegacy>();
const heldKey = (kind: PdfSidecarKind, from: string, to: string) => `${kind}\u0000${from}\u0000${to}`;

/** The legacy side-cars held back after a shared move (all notebooks when `notebook` is omitted); each stays at `from`, with the host's file ID when the event had one. */
export function heldLegacyPdfSidecars(notebook?: string) {
  return [...heldLegacy.values()].filter((held) => notebook === undefined || splitFilePath(held.from).notebook === notebook);
}

/** Moves whose destination PDF had not arrived (or matched) when the host reported them; replayed later. */
const PENDING_MOVES = Symbol.for("libera.pendingPdfSidecarMoves");
type PendingMove = { from: string; to: string; at: number; explicit?: boolean; fileId?: string };
const pendingState = globalThis as { [PENDING_MOVES]?: Map<string, PendingMove> };
const pendingMoves = pendingState[PENDING_MOVES] ??= new Map<string, PendingMove>();
const PENDING_MOVE_LIMIT = 2_000;
const PENDING_MOVE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function rememberPendingMove(from: string, to: string, explicit = false, fileId?: string) {
  const key = `${from}\u0000${to}`;
  if (pendingMoves.size >= PENDING_MOVE_LIMIT && !pendingMoves.has(key)) return;
  pendingMoves.set(key, { from, to, at: Date.now(), ...(explicit ? { explicit } : {}), ...(fileId ? { fileId } : {}) });
}

/** A pending move into `from` (its PDF not arrived) now ends where the file went next: A to B, then B to C, is A to C. */
function retargetPendingMoves(from: string, to: string) {
  for (const [key, move] of [...pendingMoves]) {
    if (move.to !== from) continue;
    pendingMoves.delete(key);
    if (move.from !== to) rememberPendingMove(move.from, to, move.explicit, move.fileId);
  }
}

/**
 * Retries the pending moves of `notebook` (all when omitted). A move is done
 * once its side-cars were copied, or its source side-car is gone or its
 * destination already has one; it expires after PENDING_MOVE_TTL_MS.
 */
export async function replayPendingPdfMoves(notebook?: string) {
  let changed = 0;
  for (const [key, move] of [...pendingMoves]) {
    if (Date.now() - move.at > PENDING_MOVE_TTL_MS) { pendingMoves.delete(key); continue; }
    try { if (notebook !== undefined && splitFilePath(move.to).notebook !== notebook) continue; } catch { pendingMoves.delete(key); continue; }
    const result = await followOneMove(move.from, move.to, move.explicit === true, move.fileId);
    changed += result.changed;
    if (!result.waiting) pendingMoves.delete(key);
  }
  return changed;
}

/** Deletes a PDF's side-cars on this computer, as deleting it in Libera does. */
export async function deletePdfSidecars(libraryPath: string) {
  const { notebook, pathParts } = splitFilePath(libraryPath);
  for (const store of KINDS) await rm(store.path(notebook, pathParts), { force: true });
  await deletePdfTextCache(notebook, pathParts);
}

// ---------------------------------------------------------------------------
// Library refresh
// ---------------------------------------------------------------------------

/** When each orphaned side-car was first seen without its PDF, by side-car path. */
const missingSince = new Map<string, number>();
/** When set-aside records were last matched, and against which PDFs: a changed set of PDFs is new evidence, so it is matched at once. */
const lastStoredScan = new Map<string, { at: number; signature: string }>();
const backfilled = new Set<string>();

/** A library path under the round's one name rule: each segment NFC and case folded. */
const foldedLibraryPath = (libraryPath: string) => libraryPath.split("/").map(foldedFileName).join("/");

/**
 * The one PDF among `candidates` that is `libraryPath` under another spelling
 * (a case-only or Unicode-normalization-only rename), never the path itself;
 * null when none or several.
 */
export function pdfSpellingOf(libraryPath: string, candidates: Array<{ path: string }>): string | null {
  const folded = foldedLibraryPath(libraryPath);
  const found = candidates.filter((candidate) => candidate.path !== libraryPath && foldedLibraryPath(candidate.path) === folded);
  return found.length === 1 ? found[0].path : null;
}

const sameRecord = async (from: string, to: string) => {
  try {
    const [a, b] = await Promise.all([stat(from, { bigint: true }), stat(to, { bigint: true })]);
    return a.ino !== BigInt(0) && a.ino === b.ino && a.dev === b.dev;
  } catch { return false; }
};

/**
 * Renames one record (a side-car or its folder) to another spelling of its
 * name. One slot on a case-insensitive disk (or a normalization-insensitive
 * one), so it goes through a temporary name; two slots elsewhere, so it moves
 * into the free one. False, with nothing changed, when the slot holds
 * something else.
 */
async function respellRecord(from: string, to: string): Promise<boolean> {
  if (from === to) return true;
  if (await isCaseOnlyRename(from, to)) { await renameCaseAlias(from, to); return true; }
  if (await sameRecord(from, to)) {
    const aside = `${from}.${process.pid}.${randomUUID()}.alias`;
    await rename(from, aside);
    if (await moveToFreeSlot(aside, to)) return true;
    await rename(aside, from).catch(() => undefined);
    return false;
  }
  return moveToFreeSlot(from, to);
}

/** Moves a side-car (and the folders on its way) from the spelling of a PDF's old path to the one its PDF has now. */
async function respellSidecar(store: KindStore, notebook: string, sidecarPath: string, targetLibraryPath: string): Promise<boolean> {
  const { notebook: owner, pathParts } = splitFilePath(targetLibraryPath);
  if (owner !== notebook) return false;
  const root = store.directory(notebook);
  const from = path.relative(root, sidecarPath).split(path.sep);
  const to = path.relative(root, store.path(owner, pathParts)).split(path.sep);
  if (from.length !== to.length) return false;
  let current = root;
  for (let index = 0; index < from.length; index += 1) {
    if (!(await respellRecord(path.join(current, from[index]), path.join(current, to[index])))) return false;
    current = path.join(current, to[index]);
  }
  return true;
}

type Found = { store: KindStore; sidecarPath: string; libraryPath: string };

async function listSidecars(notebook: string, store: KindStore): Promise<Found[]> {
  const found: Found[] = [];
  async function visit(directory: string, parts: string[]) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target, [...parts, entry.name]);
      else if (entry.isFile() && isPdfSidecarName(entry.name)) {
        found.push({ store, sidecarPath: target, libraryPath: relativeFilePath(notebook, [...parts, entry.name.slice(0, -5)]) });
      }
    }
  }
  await visit(store.directory(notebook), []);
  return found;
}

/** Whether the PDF was modified after its annotations were last saved; true too when that can't be told (never recorded as known). */
async function changedSinceNotes(notebook: string, pathParts: string[]) {
  try {
    const [pdf, notes] = await Promise.all([stat(filePathFromParts(notebook, pathParts)), stat(pdfAnnotationsPath(notebook, pathParts))]);
    return pdf.mtimeMs > notes.mtimeMs;
  } catch { return true; }
}

/** Whether the PDF is there by the exact names its folders list (as the tree and the notebook check see it, not as `stat` aliases a case-only or Unicode-normalization rename); null when unreadable (offline drive, permissions): not known to be gone. */
function pdfExists(libraryPath: string, existence = fileExistence()): Promise<boolean | null> {
  return existence.isFile(libraryPath);
}

/** The side-cars set aside in `.libera/orphaned-sidecars/` for PDFs that went missing; reads only (the notebook check lists them too). */
export async function readOrphans(notebook: string) {
  const orphans: Array<{ file: string; record: OrphanRecord }> = [];
  for (const store of KINDS) {
    const directory = orphanedSidecarsDirectoryPath(notebook, store.kind);
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(directory, name);
      const record = await readJson(file) as OrphanRecord | null;
      if (record && typeof record.originalPath === "string" && record.kind === store.kind) orphans.push({ file, record: { ...record, source: parsePdfIdentity(record.source) } });
    }
  }
  return orphans;
}

/**
 * Re-attaches or sets aside the side-cars of PDFs that were renamed, moved or
 * deleted outside Libera. `pdfFiles` are the notebook's PDFs (library path and
 * size). Cheap when nothing is missing: a directory listing and a stat per
 * side-car; PDFs are hashed only when their size matches a missing PDF's.
 */
export async function reconcilePdfSidecars(notebook: string, pdfFiles: Array<{ path: string; size: number }>, { now = Date.now() }: { now?: number } = {}) {
  const missing: Found[] = [];
  const lacksIdentity: string[] = [];
  const existence = fileExistence();
  for (const store of KINDS) {
    for (const found of await listSidecars(notebook, store)) {
      const exists = await pdfExists(found.libraryPath, existence);
      if (exists === false) missing.push(found);
      else if (exists && store.kind === "annotations" && !backfilled.has(notebook)) lacksIdentity.push(found.libraryPath);
    }
  }
  // Annotations saved before they recorded their PDF's identity get it once. This runs inside
  // the caller's notebook fence (the tree's upkeep holds it), so no move or repair interleaves.
  if (!backfilled.has(notebook)) {
    backfilled.add(notebook);
    for (const libraryPath of lacksIdentity) {
      try {
        const { notebook: owner, pathParts } = splitFilePath(libraryPath);
        const json = await readJson(pdfAnnotationsPath(owner, pathParts));
        // Notes older than their PDF's last change may be for an earlier file under this name: what the PDF is now is no evidence of what they were made for, so they stay without an identity.
        if (!sidecarIdentity(json) && !(await changedSinceNotes(owner, pathParts))) await recordPdfAnnotationsSource(libraryPath).catch(() => undefined);
      } catch { /* One unreadable record does not stop the others. */ }
    }
  }
  for (const key of missingSince.keys()) if (!missing.some((found) => found.sidecarPath === key) && key.startsWith(notebookPrefix(notebook))) missingSince.delete(key);

  const signature = createHash("sha1").update(pdfFiles.map((file) => `${file.path}\u0000${file.size}`).sort().join("\n")).digest("hex");
  const previous = lastStoredScan.get(notebook);
  const scanStored = missing.length > 0 || !previous || previous.signature !== signature || now - previous.at >= STORED_ORPHAN_SCAN_MS;
  const stored = scanStored ? await readOrphans(notebook) : [];
  if (scanStored) lastStoredScan.set(notebook, { at: now, signature });
  if (!missing.length && !stored.length) return { reattached: 0, setAside: 0 };

  const hashes = new Map<string, Promise<string | null>>();
  const slotTaken = (store: KindStore, libraryPath: string) => slotTakenBy(store.path)(libraryPath);
  /** The one PDF without this kind of side-car whose bytes are `identity`; null when none or several. */
  const match = (store: KindStore, identity: PdfIdentity) => matchByIdentity(identity, pdfFiles, slotTakenBy(store.path), hashes);

  let reattached = 0;
  let setAsideCount = 0;
  // A shared notebook's files have stable identities and its absences may be cloud lag:
  // content matching must not pick another PDF, and nothing is set aside or expires
  // here. Moves and removals reach it through followSharedPdfChanges.
  const shared = !upkeepReattachesByContent(notebook);
  // A moved PDF's bytes may have arrived since the host reported the move: reattach its side-cars at the active path.
  if (shared) reattached += await replayPendingPdfMoves(notebook);
  for (const found of shared ? [] : missing) {
    // One side-car's trouble (a name too long, a file that vanished) never stops the others.
    try {
      // The same file under another spelling (a case-only or normalization-only rename) is the same name under the round's rule: its side-car takes the new spelling.
      const spelling = pdfSpellingOf(found.libraryPath, pdfFiles);
      if (spelling && await respellSidecar(found.store, notebook, found.sidecarPath, spelling)) {
        missingSince.delete(found.sidecarPath);
        reattached += 1;
        continue;
      }
      const identity = sidecarIdentity(await readJson(found.sidecarPath));
      const target = identity ? await match(found.store, identity) : null;
      if (target) {
        const { notebook: owner, pathParts } = splitFilePath(target);
        // Exclusive: an annotation saved there since the check above is kept, and the source stays until the move has published it.
        if (await moveToFreeSlot(found.sidecarPath, found.store.path(owner, pathParts))) {
          missingSince.delete(found.sidecarPath);
          reattached += 1;
          continue;
        }
      }
      const first = missingSince.get(found.sidecarPath) ?? now;
      missingSince.set(found.sidecarPath, first);
      if (now - first >= ORPHAN_GRACE_MS) {
        await setAside(notebook, found.store, found.sidecarPath, found.libraryPath);
        missingSince.delete(found.sidecarPath);
        setAsideCount += 1;
      }
    } catch { /* Tried again on a later pass. */ }
  }

  for (const { file, record } of stored) {
   try {
    const store = KINDS.find((candidate) => candidate.kind === record.kind)!;
    let target: string | null = null;
    if (shared) {
      // Only back under its old path, and only as the same bytes.
      const original = splitFilePath(record.originalPath);
      const current = record.source && await pdfExists(record.originalPath, existence) ? await cachedPdfIdentity(filePathFromParts(original.notebook, original.pathParts)).catch(() => null) : null;
      if (current && record.source && current.contentHash === record.source.contentHash && !(await slotTaken(store, record.originalPath))) target = record.originalPath;
    } else if (record.source) target = await match(store, record.source);
    // Without a recorded identity, only the PDF coming back under its old path is its own.
    else {
      // ... or under another spelling of that path (a case-only or normalization-only rename).
      const back = await pdfExists(record.originalPath, existence) ? record.originalPath : pdfSpellingOf(record.originalPath, pdfFiles);
      if (back && !(await slotTaken(store, back))) target = back;
    }
    if (target) {
      const { notebook: owner, pathParts } = splitFilePath(target);
      const destination = store.path(owner, pathParts);
      const bytes = Buffer.from(`${JSON.stringify(record.sidecar, null, 2)}\n`);
      // Exclusive, and the record is dropped only once the destination reads back as what was set aside.
      const published = await writeFileExclusive(destination, bytes).then(() => true, (error) => { if (error instanceof DestinationTakenError) return false; throw error; });
      if (published && (await readFile(destination).catch(() => null))?.equals(bytes)) {
        await rm(file, { force: true });
        reattached += 1;
        continue;
      }
    }
    if (!shared && now - Date.parse(record.orphanedAt) > ORPHAN_RETENTION_MS && !(await mayBeBack(record, pdfFiles, hashes, pdfExists))) await rm(file, { force: true });
   } catch { /* Tried again on a later pass. */ }
  }
  return { reattached, setAside: setAsideCount };
}

/**
 * Whether the tree's upkeep reattaches side files by content in this notebook.
 * It does not in a shared notebook: its files have stable identities, absences
 * may be cloud lag, and moves reach the records through the host. The notebook
 * check predicts reattachment only where this says so.
 */
export function upkeepReattachesByContent(notebook: string) {
  return !sharedNotebookMarker(notebook);
}

/**
 * Whether a file's slot for one kind of side file is taken, by the file
 * system's own rules: `Foo.pdf` and `foo.pdf` are one slot on a case-insensitive
 * disk and two on a case-sensitive one. `sidecarPath` is the kind's path for a
 * file (`pdfAnnotationsPath`, `inkFolderPath`, ...). The one test of occupancy:
 * the tree's upkeep, ink's and the notebook check's prediction all use it.
 */
export function slotTakenBy(sidecarPath: (notebook: string, pathParts: string[]) => string) {
  return (libraryPath: string) => {
    const { notebook, pathParts } = splitFilePath(libraryPath);
    return pathExists(sidecarPath(notebook, pathParts));
  };
}

/**
 * The one file among `candidates` whose bytes are `identity` (its size, then
 * its SHA-256), leaving out those whose slot is `taken` (see `slotTakenBy`);
 * null when none or several. Only files of that size are hashed, each
 * once per `hashes`. The rule by which side files follow a file moved outside
 * Libera, here and in ink.ts; the notebook check (storage/integrity.ts) reports it.
 */
export async function matchByIdentity(identity: { size: number; contentHash: string }, candidates: Array<{ path: string; size: number }>, taken: (libraryPath: string) => Promise<boolean>, hashes: Map<string, Promise<string | null>>) {
  const matches: string[] = [];
  for (const candidate of candidates) {
    if (candidate.size !== identity.size) continue;
    if (await taken(candidate.path)) continue;
    if (await hashOf(candidate.path, hashes) === identity.contentHash) matches.push(candidate.path);
  }
  return matches.length === 1 ? matches[0] : null;
}

function hashOf(libraryPath: string, hashes: Map<string, Promise<string | null>>) {
  if (!hashes.has(libraryPath)) {
    const { notebook, pathParts } = splitFilePath(libraryPath);
    hashes.set(libraryPath, cachedPdfIdentity(filePathFromParts(notebook, pathParts)).then((found) => found.contentHash, () => null));
  }
  return hashes.get(libraryPath)!;
}

/**
 * Whether the file a set-aside record was made for may still come back, so its
 * work outlives the retention. The one rule for "the owner is back", used by
 * the upkeep's expiry, the notebook check's protection of set-aside work and
 * (at the removal) Acknowledge's hold: a file is at the old path or cannot be
 * told to be gone, or a file with its bytes exists, whatever its slot or the
 * ambiguity (one that cannot be read counts). `exists` is the presence test
 * (`fileExistence().isFile`; null: cannot be told).
 */
export async function mayBeBack(record: { originalPath: string; source: { size: number; contentHash: string } | null }, candidates: Array<{ path: string; size: number }>, hashes: Map<string, Promise<string | null>>, exists: (libraryPath: string) => Promise<boolean | null>) {
  if ((await exists(record.originalPath)) !== false) return true;
  // The file under another spelling of its path (case-only or normalization-only rename) is the owner back.
  if (pdfSpellingOf(record.originalPath, candidates)) return true;
  const source = record.source;
  if (!source) return false;
  for (const candidate of candidates) {
    if (candidate.size !== source.size) continue;
    const hash = await hashOf(candidate.path, hashes);
    if (hash === null || hash === source.contentHash) return true;
  }
  return false;
}

function notebookPrefix(notebook: string) {
  try { return notebookSystemDirectoryPath(notebook); } catch { return "\0"; }
}

/** Library paths and sizes of the PDFs in a tree's nodes. */
export function pdfFilesOf(nodes: Array<{ kind: string; path: string; size?: number; fileType?: string; children?: unknown[] }>, into: Array<{ path: string; size: number }> = []) {
  for (const node of nodes) {
    if (node.kind === "file" && node.fileType === "pdf" && typeof node.size === "number") into.push({ path: node.path, size: node.size });
    else if (Array.isArray(node.children)) pdfFilesOf(node.children as typeof nodes, into);
  }
  return into;
}

/**
 * The PDF in `notebook` whose bytes are `identity`, other than `except`: where
 * a PDF went when it was renamed or moved while something was working on it.
 */
export async function findPdfByIdentity(notebook: string, identity: PdfIdentity, except?: string): Promise<string | null> {
  const root = notebookPath(notebook);
  const matches: string[] = [];
  async function visit(directory: string, parts: string[]) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target, [...parts, entry.name]);
      else if (entry.isFile() && getFileType(entry.name) === "pdf") {
        const libraryPath = relativeFilePath(notebook, [...parts, entry.name]);
        if (libraryPath === except) continue;
        const stats = await stat(target).catch(() => null);
        if (stats?.size !== identity.size) continue;
        if ((await cachedPdfIdentity(target).catch(() => null))?.contentHash === identity.contentHash) matches.push(libraryPath);
      }
    }
  }
  await visit(root, []);
  return matches.length === 1 ? matches[0] : null;
}
