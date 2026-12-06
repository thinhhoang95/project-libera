// File-system helpers for the shared notebook working copy: atomic writes,
// containment checks, and the walk the watcher and the import share.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fs, realpath as realpathCallback, type Stats } from "node:fs";
import path from "node:path";

import { manifestPathError } from "../../../src/lib/collab/protocol/schema";

/** Marker in a shared notebook's root (read by the Next write guard too). */
export const SHARED_MARKER_FILE = ".libera-shared.json";
/** Share plan, kept until the share finishes so an interrupted share resumes with the same ids. */
export const SHARE_PENDING_FILE = ".libera-share-pending.json";
/** Per-notebook host state lives in Libera's existing per-notebook system folder. */
export const STATE_DIRECTORY = [".libera", "collab"] as const;
/** Libera's archive folder (storage/constants ARCHIVE_DIR). Local-only in shared notebooks. */
export const ARCHIVE_DIRECTORY = "_archive";
/** Prefix of this module's temp files; ".libera" names are never shared. */
const TEMP_PREFIX = ".libera-tmp-";

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("base64url")}`;
}

/**
 * Names the watcher and the import never share: hidden entries (Libera hides
 * them, and .libera* is its own state), editor and OS droppings, and the
 * temp files of atomic writes, Libera's included (`<name>.<pid>.<uuid>.tmp`).
 */
export function isIgnoredName(name: string): boolean {
  if (name.startsWith(".") || name.startsWith("~$")) return true;
  const lower = name.toLowerCase();
  if (lower === "thumbs.db" || lower === "desktop.ini" || lower === "__macosx") return true;
  if (isSqliteSidecar(name)) return true;
  return /(\.tmp|\.swp|\.swx|\.crdownload|\.part|~)$/i.test(name);
}

/**
 * The write-ahead log, shared-memory and rollback-journal files of a SQLite
 * database (`app.db-wal`). Copying them apart from their database, or over an
 * open connection, corrupts it, so they are never shared or materialized.
 */
export function isSqliteSidecar(name: string): boolean {
  return /\.(db|db3|sqlite|sqlite3|sdb|s3db|sl3)-(wal|shm|journal)$/i.test(name);
}

/**
 * Whether a file is a SQLite database that is open right now, judged by a
 * sidecar (`-wal`, `-shm`, `-journal`) beside it. Such a database is not
 * imported; a closed one (no sidecar) is shared like any other file.
 */
export function isActiveSqliteDatabase(root: string, relative: string): boolean {
  if (!/\.(db|db3|sqlite|sqlite3|sdb|s3db|sl3)$/i.test(relative)) return false;
  const absolute = path.join(root, ...relative.split("/"));
  return ["-wal", "-shm", "-journal"].some((suffix) => existsSync(absolute + suffix));
}

/**
 * Whether a change at this notebook-relative path is outside what the import
 * ever shares (an ignored name in any segment, or the top-level archive), so
 * the watcher need not schedule a scan for it. Shared by the watcher and walk.
 */
export function isExcludedPath(relative: string): boolean {
  const segments = relative.split("/").filter(Boolean);
  if (segments.length > 0 && segments[0].toLowerCase() === ARCHIVE_DIRECTORY) return true;
  return segments.some(isIgnoredName);
}

/**
 * Build products of LaTeX and its tools, written next to the sources by an
 * external build (latexmk, TeXShop, VS Code): rebuilt on every compile, so
 * importing them would upload a new version each time. Libera's own builds
 * put them outside the notebook.
 */
const GENERATED_EXTENSIONS = new Set([
  "aux", "log", "out", "toc", "lof", "lot", "loa", "lol", "fls", "fdb_latexmk", "synctex", "xdv", "dvi",
  "bbl", "blg", "bcf", "nav", "snm", "vrb", "idx", "ilg", "ind", "glo", "gls", "glg", "ist", "acn", "acr", "alg",
  "thm", "figlist", "auxlock", "ptc", "tdo", "brf", "spl", "soc", "run.xml", "synctex.gz", "synctex(busy)",
]);

/**
 * Whether a new file found on disk is a generated build product (above) or
 * lives in one's output folder (`_minted-*`). The scan does not share these
 * on its own; one added explicitly through Libera, or already shared, stays.
 */
export function isGeneratedPath(relative: string): boolean {
  const segments = relative.split("/");
  if (segments.slice(0, -1).some((segment) => /^_minted/i.test(segment))) return true;
  const name = segments[segments.length - 1].toLowerCase();
  for (let dot = name.indexOf("."); dot > 0; dot = name.indexOf(".", dot + 1)) {
    if (GENERATED_EXTENSIONS.has(name.slice(dot + 1))) return true;
  }
  return false;
}

/** Whether a manifest-style relative path ("a/b.md") may be shared from this notebook. */
export function isShareablePath(relative: string): boolean {
  if (manifestPathError(relative) !== null) return false;
  const segments = relative.split("/");
  if (segments[0].toLowerCase() === ARCHIVE_DIRECTORY) return false;
  return !segments.some(isIgnoredName);
}

export function toRelative(root: string, absolute: string): string {
  return path.relative(root, absolute).split(path.sep).join("/");
}

/**
 * Resolves a manifest path inside the notebook root, refusing anything that
 * could land outside it: invalid manifest paths, and any existing component
 * that is a symlink or junction (a collaborator's file must never be written
 * through a link the local user created, wherever it points).
 */
export async function resolveInside(root: string, relative: string): Promise<string> {
  const problem = manifestPathError(relative);
  if (problem) throw new PathRefusedError(relative, problem);
  const absolute = path.resolve(root, ...relative.split("/"));
  const inside = path.relative(root, absolute);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) {
    throw new PathRefusedError(relative, "Path escapes the notebook folder.");
  }
  let current = root;
  for (const segment of inside.split(path.sep)) {
    current = path.join(current, segment);
    let stats: Stats;
    try {
      stats = await fs.lstat(current);
    } catch {
      break;
    }
    if (stats.isSymbolicLink()) throw new PathRefusedError(relative, "Path goes through a symbolic link.");
  }
  return absolute;
}

export class PathRefusedError extends Error {
  constructor(
    readonly relative: string,
    reason: string,
  ) {
    super(`${relative}: ${reason}`);
    this.name = "PathRefusedError";
  }
}

export async function readIfExists(absolute: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(absolute);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function statIfExists(absolute: string): Promise<Stats | null> {
  try {
    return await fs.lstat(absolute);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export function isNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Windows refuses to replace a file another program holds open (antivirus, indexers, viewers). */
function isBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

export interface WriteGuard {
  /** Existing notebook root: parent creation must never recreate this directory. */
  root: string;
  canCommit(): Promise<boolean>;
}

export class WriteCancelledError extends Error {
  constructor() { super("The notebook changed or stopped before the disk operation could finish."); }
}

export async function checkWriteGuard(guard?: WriteGuard): Promise<void> {
  if (guard && !(await guard.canCommit())) throw new WriteCancelledError();
}

/** Longest a content guard waits on the disk before it refuses the commit (a stalled provider). */
export const guardTimings = { readMs: 10_000 };

/** Fence the exact destination observation across IO and busy-file retries. */
export function contentGuard(absolute: string, expected: string | null, guard: WriteGuard): WriteGuard {
  return { root: guard.root, canCommit: async () => {
    if (!(await guard.canCommit())) return false;
    await resolveInside(guard.root, toRelative(guard.root, absolute));
    // Bounded: a provider that stalls must not hold the project queue (and
    // with it stopping). Nothing is committed on a timeout; the caller retries later.
    const observation = (async () => {
      const before = await statIfExists(absolute);
      const bytes = await readIfExists(absolute);
      // A file replaced or rewritten while it was being read and hashed is not
      // the observation that hash describes: the longest part of the check-then-act window.
      const after = await statIfExists(absolute);
      if (before?.mtimeMs !== after?.mtimeMs || before?.size !== after?.size || before?.ino !== after?.ino) return false;
      return (bytes === null ? null : sha256(bytes)) === expected;
    })();
    // A read given up on must not surface later as an unhandled rejection.
    observation.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), guardTimings.readMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([observation, slow]);
    } finally {
      clearTimeout(timer);
    }
  } };
}

/** Create descendants one level at a time, without recursively resurrecting a root. */
export async function ensureDirectory(directory: string, guard?: WriteGuard): Promise<void> {
  await checkWriteGuard(guard);
  if (!guard) { await fs.mkdir(directory, { recursive: true }); return; }
  const relative = path.relative(guard.root, directory);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new WriteCancelledError();
  let current = guard.root;
  const root = await statIfExists(current);
  if (!root?.isDirectory() || root.isSymbolicLink()) throw new WriteCancelledError();
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    await checkWriteGuard(guard);
    current = path.join(current, segment);
    try { await fs.mkdir(current); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stats = await fs.lstat(current);
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new WriteCancelledError();
  }
}

/**
 * The target stayed locked (antivirus, a sync client, a viewer) through every
 * rename retry. Nothing was written to it. It is a WriteCancelledError so the
 * callers that already retry a cancelled write later (re-materializing from
 * the shared state, which still holds the complete bytes) do so.
 */
export class FileBusyError extends WriteCancelledError {
  constructor(readonly target: string) {
    super();
    this.message = `${path.basename(target)} is in use by another program; it was not replaced and will be retried.`;
    this.name = "FileBusyError";
  }
}

/**
 * Writes bytes atomically: a temp file in the same directory, then rename,
 * so readers (search, latexmk, the PDF viewer) never see a half-written file.
 * The existing file's mode is kept. If the rename keeps failing because the
 * target is held open, FileBusyError is thrown and the live file is left as it
 * was (never overwritten in place); the staged temp file is removed, since
 * callers hold the complete bytes and retry from them.
 */
export async function writeFileAtomic(absolute: string, bytes: Uint8Array, guard?: WriteGuard): Promise<Stats> {
  const directory = path.dirname(absolute);
  await ensureDirectory(directory, guard);
  const previous = await statIfExists(absolute);
  const temporary = path.join(directory, `${TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
  try {
    await checkWriteGuard(guard);
    await fs.writeFile(temporary, bytes, { flag: "wx", ...(previous ? { mode: previous.mode & 0o7777 } : {}) });
    if (previous) await fs.chmod(temporary, previous.mode & 0o7777).catch(() => undefined);
    let renamed = false;
    for (let attempt = 0; attempt < 8 && !renamed; attempt += 1) {
      try {
        await checkWriteGuard(guard);
        await fs.rename(temporary, absolute);
        renamed = true;
      } catch (error) {
        if (!isBusy(error)) throw error;
        await sleep(25 * 2 ** attempt);
      }
    }
    if (!renamed) throw new FileBusyError(absolute);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
  return fs.lstat(absolute);
}

/** Moves a file or folder, creating the destination's parent. */
export async function movePath(from: string, to: string, guard?: WriteGuard): Promise<void> {
  await ensureDirectory(path.dirname(to), guard);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await checkWriteGuard(guard);
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (!isBusy(error) || attempt >= 6) throw error;
      await sleep(25 * 2 ** attempt);
    }
  }
}

/** A free name in `directory` for `name`: "name.ext", then "name (2).ext", … */
export async function availableName(directory: string, name: string, taken?: (candidate: string) => boolean): Promise<string> {
  const extension = path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = index === 1 ? name : `${stem} (${index})${extension}`;
    if (taken?.(candidate)) continue;
    if (!(await statIfExists(path.join(directory, candidate)))) return candidate;
  }
  throw new Error(`No free name for ${name} in ${directory}`);
}

/** Another actor created the chosen name first; the caller picks another. */
export class DestinationTakenError extends Error {
  constructor(readonly destination: string) { super(`${destination} already exists.`); this.name = "DestinationTakenError"; }
}

const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "EINVAL", "ENOSYS"]);

/** Hard-links `source` to `destination`, which fails instead of replacing. False: this filesystem has no hard links. */
async function linkExclusive(source: string, destination: string): Promise<boolean> {
  try {
    await fs.link(source, destination);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") throw new DestinationTakenError(destination);
    if (LINK_UNSUPPORTED.has(code)) return false;
    // A cloud provider can refuse a link for reasons of its own (an
    // online-only placeholder, a provider-specific errno). The claim-and-rename
    // path still moves such a file, and reports a genuinely missing source.
    return false;
  }
}

/** Claims `destination` with an empty file so nobody else can create it; a later rename replaces the claim. Returns the claim's identity. */
async function claimName(destination: string): Promise<{ ino: number; dev: number }> {
  try {
    const handle = await fs.open(destination, "wx");
    try {
      const { ino, dev } = await handle.stat();
      return { ino, dev };
    } finally { await handle.close(); }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DestinationTakenError(destination);
    throw error;
  }
}

/** Removes `destination` only while it is still the empty file `claimName` made: anything else there is another actor's. */
async function releaseClaim(destination: string, claim: { ino: number; dev: number }): Promise<void> {
  try {
    const current = await fs.lstat(destination);
    if (current.isFile() && current.size === 0 && current.ino === claim.ino && current.dev === claim.dev) await fs.rm(destination, { force: true });
  } catch { /* gone, or unreadable: nothing of ours to remove */ }
}

/** Where hard links are unavailable: claims `to`, then renames `from` over the claim; a failed rename gives the claim back, never another file. */
async function renameOverClaim(from: string, to: string, guard?: WriteGuard): Promise<void> {
  const claim = await claimName(to);
  try { await renameWithRetry(from, to, guard); }
  catch (error) { await releaseClaim(to, claim); throw error; }
}

async function renameWithRetry(from: string, to: string, guard?: WriteGuard): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await checkWriteGuard(guard);
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (!isBusy(error) || attempt >= 6) throw error;
      await sleep(25 * 2 ** attempt);
    }
  }
}

/**
 * Moves `from` to a destination that must not exist yet, so an archive never
 * overwrites a file that appeared meanwhile. Node has no rename-noreplace:
 * files are published with a hard link (exclusive) and the source is then
 * unlinked; folders claim the name with mkdir and are renamed over that empty
 * folder (Windows refuses to replace a folder, which is exclusive already).
 * Where hard links are unavailable the name is claimed with an empty file
 * first: a narrower race than before, not an exclusive one.
 */
async function moveExclusive(from: string, to: string, guard?: WriteGuard): Promise<void> {
  const stats = await fs.lstat(from);
  if (stats.isDirectory()) {
    if (process.platform === "win32") {
      // Windows refuses to replace a folder, which is exclusive already; the refusal is the destination being taken, not a failure.
      if (await statIfExists(to)) throw new DestinationTakenError(to);
      try { await renameWithRetry(from, to, guard); }
      catch (error) {
        if (["EEXIST", "EPERM", "EACCES", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") && await statIfExists(to)) throw new DestinationTakenError(to);
        throw error;
      }
      return;
    }
    try { await fs.mkdir(to); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DestinationTakenError(to);
      throw error;
    }
    try { await renameWithRetry(from, to, guard); }
    catch (error) { await fs.rmdir(to).catch(() => undefined); throw error; }
    return;
  }
  await checkWriteGuard(guard);
  if (stats.isFile() && await linkExclusive(from, to)) {
    // Both names hold the bytes now; dropping the source completes the move.
    for (let attempt = 0; ; attempt += 1) {
      try {
        // A different file now under the source's name is newer input: leave it.
        const current = await fs.lstat(from);
        if (current.ino !== stats.ino || current.dev !== stats.dev) return;
        await fs.unlink(from);
        return;
      }
      catch (error) {
        if (isNotFound(error)) return;
        if (!isBusy(error) || attempt >= 6) {
          // The source stays, so the move did not happen: drop the link made for it, or `to` and `from` would share one inode.
          await fs.unlink(to).catch(() => undefined);
          throw error;
        }
        await sleep(25 * 2 ** attempt);
      }
    }
  }
  await renameOverClaim(from, to, guard);
}

/**
 * Moves `from` to exactly `to` and never replaces anything there: when `to`
 * exists, or appears while the move runs, DestinationTakenError is thrown and
 * `from` is left where it is. A case-only rename on a case-insensitive volume
 * reports the destination as taken (both names are one file), so callers that
 * allow those use movePath for that case.
 */
export async function movePathExclusive(from: string, to: string, guard?: WriteGuard): Promise<void> {
  await ensureDirectory(path.dirname(to), guard);
  await moveExclusive(from, to, guard);
}

/**
 * Publishes new bytes at exactly `absolute` without ever replacing a file
 * there: the bytes are staged in a temp file, then hard-linked into place
 * (exclusive), or, without hard links, renamed over a name claimed with an
 * empty file. Throws DestinationTakenError when the name is already in use.
 */
export async function writeFileExclusive(absolute: string, bytes: Uint8Array, guard?: WriteGuard): Promise<Stats> {
  const directory = path.dirname(absolute);
  await ensureDirectory(directory, guard);
  const temporary = path.join(directory, `${TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
  try {
    await checkWriteGuard(guard);
    await fs.writeFile(temporary, bytes, { flag: "wx" });
    await checkWriteGuard(guard);
    if (!await linkExclusive(temporary, absolute)) {
      await renameOverClaim(temporary, absolute, guard);
    }
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
  return fs.lstat(absolute);
}

/** Moves `from` into `directory` under a free name derived from `name`; the name is claimed exclusively. */
export async function movePathUnique(from: string, directory: string, name: string, guard?: WriteGuard): Promise<string> {
  await ensureDirectory(directory, guard);
  for (let round = 0; round < 100; round += 1) {
    const to = path.join(directory, await availableName(directory, name));
    try { await moveExclusive(from, to, guard); return to; }
    catch (error) { if (!(error instanceof DestinationTakenError)) throw error; }
  }
  throw new Error(`No free name for ${name} in ${directory}`);
}

/** Publishes new bytes under a free name in `directory` without ever replacing an existing file. */
export async function writeFileUnique(directory: string, name: string, bytes: Uint8Array, guard?: WriteGuard): Promise<string> {
  await ensureDirectory(directory, guard);
  const temporary = path.join(directory, `${TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
  try {
    await checkWriteGuard(guard);
    await fs.writeFile(temporary, bytes, { flag: "wx" });
    for (let round = 0; round < 100; round += 1) {
      const to = path.join(directory, await availableName(directory, name));
      try {
        await checkWriteGuard(guard);
        if (!await linkExclusive(temporary, to)) {
          await renameOverClaim(temporary, to, guard);
        }
        return to;
      } catch (error) { if (!(error instanceof DestinationTakenError)) throw error; }
    }
    throw new Error(`No free name for ${name} in ${directory}`);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Errors that mean "this filesystem or platform cannot fsync that", not "the data is not safe". */
const FLUSH_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EACCES", "EISDIR", "EBADF", "ENOSYS"]);

async function flushOne(target: string, directory: boolean): Promise<void> {
  // Windows cannot open a directory and needs write access to fsync a file.
  if (directory && process.platform === "win32") return;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    try { handle = await fs.open(target, directory ? "r" : "r+"); }
    catch (error) {
      if (directory || !FLUSH_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      handle = await fs.open(target, "r"); // a read-only file
    }
    await handle.sync();
  } catch (error) {
    if (directory && (isNotFound(error) || FLUSH_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? ""))) return;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * A durability barrier for the takedown export only (ordinary writes do not
 * fsync): flushes each file's contents, then the folders holding them, so a
 * power loss after the server project is deleted cannot lose the exported
 * bytes. Online-only placeholders (no local bytes) are skipped; any other
 * file failure is thrown. Folder syncs the platform does not support are ignored.
 */
export async function flushToDisk(files: string[], directories: Iterable<string>): Promise<void> {
  const run = async (items: string[], directory: boolean) => {
    for (let index = 0; index < items.length; index += 8) {
      await Promise.all(items.slice(index, index + 8).map(async (item) => {
        if (!directory) {
          const stats = await statIfExists(item);
          if (!stats?.isFile() || isDataless(stats)) return;
        }
        await flushOne(item, directory);
      }));
    }
  };
  await run(files, false);
  await run([...new Set(directories)], true);
}

export interface WalkEntry {
  /** Manifest-style relative path. */
  relative: string;
  kind: "file" | "folder";
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
  birthtimeMs?: number;
  /** An online-only placeholder (see isDataless): reading it downloads it. */
  dataless?: boolean;
}

/**
 * Whether a file is an online-only placeholder of a cloud provider (OneDrive
 * Files On-Demand, iCloud "Optimize Storage"): bytes it claims, none on disk.
 * Reading one waits for a download. Not judged on Windows, where Node reports
 * no block counts.
 */
export function isDataless(stats: { size: number; blocks?: number }): boolean {
  return process.platform !== "win32" && stats.size > 0 && stats.blocks === 0;
}

/**
 * On a case-insensitive volume (NTFS, APFS) a folder renamed only in case or
 * Unicode form still stats under its old spelling. The spelling the directory
 * entry really has, when it differs from `root`'s last segment only that way:
 * one realpath of the folder (no listing, no file reads), null otherwise.
 */
export async function onDiskSpellingOf(root: string): Promise<string | null> {
  if (process.platform !== "win32" && process.platform !== "darwin") return null;
  const real = await new Promise<string | null>((resolve) => realpathCallback.native(root, (error, resolved) => resolve(error ? null : resolved)));
  if (!real) return null;
  const actual = path.basename(real);
  const asked = path.basename(root);
  if (actual === asked || actual.normalize("NFC").toLowerCase() !== asked.normalize("NFC").toLowerCase()) return null;
  return path.join(path.dirname(root), actual);
}

/** readWithin's answer when the read did not finish in time (a download, a stalled provider). */
export const SLOW_READ = Symbol("slow-read");

/**
 * readIfExists that stops waiting after `ms`. The read itself cannot be
 * cancelled; it carries on (and the provider keeps downloading), so a later
 * attempt usually finds the bytes local. Callers retry rather than hold a
 * queue that other work, stopping, and lease changes wait on.
 */
export async function readWithin(absolute: string, ms: number): Promise<Buffer | null | typeof SLOW_READ> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<typeof SLOW_READ>((resolve) => {
    timer = setTimeout(() => resolve(SLOW_READ), ms);
    timer.unref?.();
  });
  const read = readIfExists(absolute);
  // A read given up on must not surface later as an unhandled rejection.
  read.catch(() => undefined);
  try {
    return await Promise.race([read, slow]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The creation date Finder gives a file while it copies into it (its "busy"
 * date, 24 January 1984). The file keeps its name, starts empty, and gets its
 * real creation and modified dates when the copy ends.
 */
const FINDER_BUSY_BIRTH_MS = Date.UTC(1984, 0, 24, 8);
/** How long a new empty file may still be the start of a copy by another program. */
const EMPTY_FILE_SETTLE_MS = 3000;

/** Whether Finder is still copying into this file. */
export function isFinderCopy(entry: Pick<WalkEntry, "birthtimeMs">): boolean {
  return entry.birthtimeMs !== undefined && Math.abs(entry.birthtimeMs - FINDER_BUSY_BIRTH_MS) < 1000;
}

/**
 * Milliseconds until a new empty file stops looking like the start of a copy
 * (0: it already does, or it is not empty). An mtime in the future says nothing
 * about when the file was written (a copy keeps its source's, a skewed clock
 * writes one), so it never counts as "just now"; a recent ctime still defers
 * the file through the scan's quiet-period check.
 */
export function emptyFileWaitMs(entry: Pick<WalkEntry, "size" | "mtimeMs">, now: number): number {
  if (entry.size !== 0 || entry.mtimeMs > now) return 0;
  return Math.max(0, EMPTY_FILE_SETTLE_MS - (now - entry.mtimeMs));
}

/** Whether a file not yet shared may still be arriving, so its bytes mean nothing yet. */
export function mayStillBeCopying(entry: Pick<WalkEntry, "size" | "mtimeMs" | "birthtimeMs">, now: number): boolean {
  return isFinderCopy(entry) || emptyFileWaitMs(entry, now) > 0;
}

export interface NotebookWalk {
  entries: WalkEntry[];
  skipped: string[];
  /** False means unvisited paths are unknown, never confirmed deletions. */
  complete: boolean;
  /** The walk stopped at its entry cap (the tree is too large), not because something vanished. */
  truncated?: boolean;
}

/**
 * Lists what the notebook folder holds that could be shared. Symlinks are
 * skipped (never followed), as are ignored names and the local archive.
 */
export async function walkNotebook(root: string, limit = 50_000): Promise<NotebookWalk> {
  const entries: WalkEntry[] = [];
  const skipped: string[] = [];
  let complete = true;
  let truncated = false;
  const visit = async (directory: string, prefix: string) => {
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch (error) {
      if (isNotFound(error)) { complete = false; return; }
      throw error;
    }
    names.sort();
    for (const name of names) {
      if (entries.length >= limit) { complete = false; truncated = true; return; }
      const relative = prefix ? `${prefix}/${name}` : name;
      if (isIgnoredName(name)) continue;
      if (!prefix && name.toLowerCase() === ARCHIVE_DIRECTORY) continue;
      const absolute = path.join(directory, name);
      const stats = await statIfExists(absolute);
      if (!stats) { complete = false; continue; }
      if (stats.isSymbolicLink()) { skipped.push(relative); continue; }
      if (!isShareablePath(relative)) {
        skipped.push(relative);
        continue;
      }
      if (stats.isDirectory()) {
        entries.push({ relative, kind: "folder", size: 0, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs });
        await visit(absolute, relative);
      } else if (stats.isFile()) {
        entries.push({ relative, kind: "file", size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, birthtimeMs: stats.birthtimeMs, ...(isDataless(stats) ? { dataless: true } : {}) });
      }
    }
  };
  await visit(root, "");
  return { entries, skipped, complete, ...(truncated ? { truncated } : {}) };
}

/** Removes empty directories from `relative` upwards, stopping at the root or a non-empty one. */
export async function pruneEmptyDirectories(root: string, relative: string, keep: (relative: string) => boolean | Promise<boolean>, guard?: WriteGuard): Promise<void> {
  let current = relative;
  while (current && current !== ".") {
    if (await keep(current)) return;
    try {
      // Fence each removal: the root may have been replaced since the caller's checks.
      await checkWriteGuard(guard);
      await fs.rmdir(path.join(root, ...current.split("/")));
    } catch {
      return;
    }
    const parent = path.posix.dirname(current);
    current = parent === "." ? "" : parent;
  }
}

/** Text a shared document can hold for these bytes, or null when they are not faithful UTF-8 text. */
export function decodeText(bytes: Uint8Array): string | null {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  if (text.includes("\u0000")) return null;
  // Invalid sequences decode to U+FFFD; the round trip then differs.
  if (text.includes("�") && !Buffer.from(text, "utf8").equals(Buffer.from(bytes))) return null;
  return text;
}

export function encodeText(text: string): Buffer {
  return Buffer.from(text, "utf8");
}

/**
 * Members of embedded-page bundles (`...@html` folders, lib/html-embeds.ts) that
 * sharing leaves out, as `path (reason)`: hidden and ignored names, symlinks,
 * names a manifest cannot hold and files over `maxBytes`. A page that loads such
 * a file from its folder would lose it for everyone else, so the share result
 * lists them. Reporting only: what is shareable does not change.
 */
export async function htmlBundleMembersNotShared(root: string, walked: { relative: string; kind: string }[], maxBytes: number): Promise<string[]> {
  const left: string[] = [];
  const bundles = walked.filter((item) => item.kind === "folder" && /@html$/i.test(item.relative.split("/").at(-1) ?? ""));
  const visit = async (directory: string, relative: string) => {
    let names: string[];
    try {
      names = (await fs.readdir(directory)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const member = `${relative}/${name}`;
      const stats = await statIfExists(path.join(directory, name));
      if (!stats) continue;
      if (stats.isSymbolicLink()) left.push(`${member} (a link)`);
      else if (isIgnoredName(name)) left.push(`${member} (hidden or temporary file)`);
      else if (manifestPathError(member) !== null) left.push(`${member} (a name sharing cannot hold)`);
      else if (stats.isDirectory()) await visit(path.join(directory, name), member);
      else if (stats.isFile() && stats.size > maxBytes) left.push(`${member} (over ${Math.round(maxBytes / (1024 * 1024))} MB)`);
    }
  };
  for (const bundle of bundles) await visit(path.join(root, ...bundle.relative.split("/")), bundle.relative);
  return left;
}
