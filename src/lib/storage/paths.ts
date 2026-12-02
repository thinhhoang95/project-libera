import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  directoryModeStatePath,
  directoryMachineKey,
  directoryStateRoot,
  readDirectoryModeState,
} from "../../../electron/directory-mode.cjs";
import {
  ADMIN_USER,
  ANNOTATIONS_DIR,
  AUDIO_PEAKS_DIR,
  DEFINITIONS_DIR,
  ORPHANED_SIDECARS_DIR,
  PDF_OUTLINES_DIR,
  IMAGE_ANNOTATIONS_SUFFIX,
  INK_DIR,
  LIBERA_SYSTEM_DIR,
  MARKDOWN_ASSETS_DIR,
  NOTEBOOK_METADATA_FILE,
  PDF_ANNOTATIONS_SUFFIX,
  PDF_TEXT_CACHE_DIR,
  TRANSCRIPTS_DIR,
  WORKSPACE_METADATA_FILE,
} from "@/lib/storage/constants";
import { StorageError } from "@/lib/storage/errors";
import { isAssetSidecarPath, markdownAssetSafeSegment, markdownAssetsDirectoryName, markdownAssetsFolder } from "@/lib/storage/asset-names";
import { joinPath, workingDirectory } from "@/lib/runtime-path";

export function getDataRoot() {
  const configuredDataRoot = process.env.LIBERA_DATA_DIR;

  if (!configuredDataRoot) {
    return joinPath(workingDirectory(), "data", "libera");
  }

  return path.isAbsolute(configuredDataRoot)
    ? configuredDataRoot
    : joinPath(workingDirectory(), configuredDataRoot);
}

export function getAdminRoot() {
  return path.join(getDataRoot(), "users", ADMIN_USER);
}

export async function ensureAdminRoot() {
  await mkdir(getAdminRoot(), { recursive: true });
}

export function assertSafeSegment(segment: string, label: string) {
  // Only the end is trimmed: the shared manifest accepts a name that starts
  // with whitespace but never one that ends with it (manifestPathError), so
  // trimming the start here would route that name to a different file.
  const trimmed = segment.trimEnd();

  if (!segment.trim()) {
    throw new StorageError(`${label} is required.`);
  }

  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new StorageError(`${label} contains unsupported characters.`);
  }

  return trimmed;
}

/**
 * A sidecar's file name (`<name>.json`). One more suffix on a name at the
 * 255-byte limit cannot be created by the file system, so say so plainly
 * instead of failing with ENAMETOOLONG deep inside a save.
 */
export function sidecarName(name: string, suffix = ".json") {
  if (Buffer.byteLength(name + suffix) > 255) {
    throw new StorageError("This file name is too long to keep its annotations.");
  }

  return name + suffix;
}

export function assertSafeUserSegment(segment: string, label: string) {
  const trimmed = assertSafeSegment(segment, label);

  if (
    trimmed.startsWith(".") ||
    trimmed.startsWith("._") ||
    trimmed === "__MACOSX" ||
    trimmed === MARKDOWN_ASSETS_DIR ||
    trimmed === INK_DIR
  ) {
    throw new StorageError(`${label} is reserved.`);
  }

  return trimmed;
}

export function assertInsideAdminRoot(targetPath: string) {
  assertInsideRoot(getAdminRoot(), targetPath);
}

function assertInsideRoot(rootPath: string, targetPath: string) {
  const relative = path.relative(rootPath, targetPath);

  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new StorageError("Path escapes the Libera data directory.");
  }
}

/** An external folder linked into the library. It is addressed like a notebook. */
export type LinkedFolder = {
  /** The unique top-level name that addresses the folder, e.g. `name/notes.md`. */
  name: string;
  path: string;
  /** App-owned state for this folder, kept in the data directory. */
  stateRoot: string;
  /** The folder has not yet been located on this computer. */
  unresolved?: boolean;
};

/** `markers` is what each cached folder's `.libera-folder.json` looked like (a stat, not a read) when the folders were read. */
type LinkedFoldersCache = { key: string; folders: LinkedFolder[]; markers: Array<[string, string]> };
const LINKED_FOLDERS_CACHE = Symbol.for("libera.linkedFolders");
const READ_ONLY_STORAGE = Symbol.for("libera.readOnlyStorage");
const readOnlyStorage = (globalThis as { [READ_ONLY_STORAGE]?: AsyncLocalStorage<true> })[READ_ONLY_STORAGE] ??= new AsyncLocalStorage<true>();

/**
 * Runs `task` so that finding where things are never writes: the linked
 * folders' state is read without its upgrades (an older state file rewritten,
 * a folder's identity marker created, its location recorded). For the
 * notebook check (storage/integrity.ts), which only reads.
 */
export function withReadOnlyStorage<T>(task: () => Promise<T>): Promise<T> {
  return readOnlyStorage.run(true, task);
}

/** What a folder's identity marker is on disk right now: one stat, never a read. A changed answer means the folder (or its marker) was replaced. */
function markerStamp(folderPath: string) {
  try {
    const stats = statSync(path.join(folderPath, ".libera-folder.json"));
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  } catch {
    return "missing";
  }
}

function stateKey(statePath: string) {
  try {
    const stats = statSync(statePath);
    return `${statePath}:${directoryMachineKey()}:${stats.ino}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`;
  } catch {
    // No state file means no linked folders.
    return `${statePath}:${directoryMachineKey()}:missing`;
  }
}

/**
 * Read the linked folders. The state file can be written by another server
 * worker, so cache only while its identity on disk is unchanged. The cache
 * also holds only while every folder's marker stat is unchanged (a stat of
 * `.libera-folder.json` per linked folder, a read only when that stat moved):
 * a folder moved away and replaced by an unrelated one at the same path while
 * Libera runs leaves the state file untouched, and the replacement must not
 * pass for the linked folder. The reading that follows judges the marker
 * (electron/directory-mode.cjs readDirectoryModeState) and marks a mismatch
 * `unresolved`, so every consumer treats the folder as not connected.
 */
export function getLinkedFolders(): LinkedFolder[] {
  const adminRoot = getAdminRoot();
  const statePath = directoryModeStatePath(adminRoot);
  const key = stateKey(statePath);
  const cache = globalThis as { [LINKED_FOLDERS_CACHE]?: LinkedFoldersCache };
  const cached = cache[LINKED_FOLDERS_CACHE];

  if (cached?.key === key && cached.markers.every(([folderPath, stamp]) => markerStamp(folderPath) === stamp)) {
    return cached.folders;
  }

  // The stamps follow the reading, so a marker this reading just wrote is the one recorded (no second reading for it).
  const readOnly = readOnlyStorage.getStore() === true;
  const state = readDirectoryModeState(adminRoot, { readOnly });
  const markers = state.folders.map((folder): [string, string] => [folder.path, markerStamp(folder.path)]);
  const folders = state.folders.map((folder) => ({
    name: folder.name,
    path: folder.path,
    stateRoot: directoryStateRoot(adminRoot, folder.path, folder.id),
    ...(folder.unresolved ? { unresolved: true } : {}),
  }));
  // Not kept: the next reading upgrades what this one left as it was.
  if (readOnly) return folders;
  // Reading may migrate an older state file, which changes its identity.
  cache[LINKED_FOLDERS_CACHE] = { key: stateKey(statePath), folders, markers };
  return folders;
}

/**
 * One linked folder as it is found without upgrading anything (the state a
 * check or a plan sees): for guards that run before a plan's token is checked.
 */
export function getLinkedFolderReadOnly(name: string): LinkedFolder | null {
  return readOnlyStorage.run(true, () => getLinkedFolder(name));
}

export function getLinkedFolder(name: string): LinkedFolder | null {
  return getLinkedFolders().find((folder) => folder.name === name) ?? null;
}

/** Library-level state (sessions, stars, tags, reviews) is shared by notebooks and linked folders. */
export function getStateRoot() {
  return getAdminRoot();
}

/**
 * Where process (PID) lock files live: this machine's temp directory, keyed by
 * a hash of the library path. A lock inside the synced library would travel
 * through OneDrive and be judged by a PID that means nothing on another
 * computer, and two devices could each hold their own copy of it.
 */
export function getLocalLockDir() {
  const key = createHash("sha256").update(getAdminRoot()).digest("hex").slice(0, 16);
  return path.join(tmpdir(), "libera-locks", key);
}

function notebookRootPath(safeNotebook: string) {
  const folder = getLinkedFolder(safeNotebook);

  if (folder) {
    if (folder.unresolved) throw new StorageError("Open this linked folder on this computer to reconnect it.", 404);
    return folder.path;
  }

  const targetPath = path.join(getAdminRoot(), safeNotebook);
  assertInsideAdminRoot(targetPath);
  return targetPath;
}

function notebookChildPath(safeNotebook: string, ...parts: string[]) {
  const rootPath = notebookRootPath(safeNotebook);
  const targetPath = path.join(rootPath, ...parts);
  assertInsideRoot(rootPath, targetPath);
  return targetPath;
}

/** Libera's per-notebook system folder. A linked folder keeps it in the data directory. */
function notebookSystemPath(safeNotebook: string, ...parts: string[]) {
  const folder = getLinkedFolder(safeNotebook);

  if (!folder) {
    return notebookChildPath(safeNotebook, LIBERA_SYSTEM_DIR, ...parts);
  }

  const systemRoot = path.join(folder.stateRoot, LIBERA_SYSTEM_DIR);
  const targetPath = path.join(systemRoot, ...parts);
  assertInsideRoot(systemRoot, targetPath);
  return targetPath;
}

export function notebookSystemDirectoryPath(name: string) {
  return notebookSystemPath(assertSafeSegment(name, "Notebook name"));
}

/** The notebook's reference library (docs/references/plan.md §2). */
export function referenceLibraryPath(name: string) {
  return notebookSystemPath(assertSafeSegment(name, "Notebook name"), "references", "library.json");
}

export function notebookPath(name: string) {
  return notebookRootPath(assertSafeSegment(name, "Notebook name"));
}

export function workspaceMetadataPath() {
  return path.join(getStateRoot(), WORKSPACE_METADATA_FILE);
}

export function itemPath(
  notebook: string,
  pathParts: string[],
  itemLabel = "Path segment",
) {
  const safeNotebook = assertSafeSegment(notebook, "Notebook name");
  return notebookChildPath(safeNotebook, ...safeUserPathParts(pathParts, itemLabel));
}

export function filePath(notebook: string, name: string) {
  return itemPath(notebook, [name], "File name");
}

export function filePathFromParts(notebook: string, pathParts: string[]) {
  if (!pathParts.length) {
    throw new StorageError("File path is invalid.");
  }

  return itemPath(notebook, pathParts, "File path segment");
}

/** Versioned, path-scoped sidecars cannot collide with the old flat filenames. */
export function pdfAnnotationsDirectoryPath(notebook: string, pathParts: string[] = []) {
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), ANNOTATIONS_DIR, "pdf", "by-path",
    ...pathParts.map((part) => assertSafeUserSegment(part, "Folder path segment")));
}

export function pdfAnnotationsPath(notebook: string, nameOrParts: string | string[]) {
  const parts = Array.isArray(nameOrParts) ? nameOrParts : [nameOrParts];
  if (!parts.length) throw new StorageError("PDF annotation path is invalid.");
  const safeParts = parts.map((part) => assertSafeUserSegment(part, "File path segment"));
  return path.join(pdfAnnotationsDirectoryPath(notebook, safeParts.slice(0, -1)), sidecarName(safeParts.at(-1) as string));
}

/** A path-scoped sidecar of an audio file, like a PDF's annotations: `<dir>/by-path/<folders>/<name>.json`. */
function audioSidecarPath(directory: string, notebook: string, pathParts: string[]) {
  if (!pathParts.length) throw new StorageError("Audio sidecar path is invalid.");
  const safeParts = pathParts.map((part) => assertSafeUserSegment(part, "File path segment"));
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), directory, "by-path",
    ...safeParts.slice(0, -1), sidecarName(safeParts.at(-1) as string));
}

/** A voice memo's transcript. */
export function transcriptPath(notebook: string, pathParts: string[]) {
  return audioSidecarPath(TRANSCRIPTS_DIR, notebook, pathParts);
}

/** A recording's waveform overview, rebuilt when the audio changes. */
export function audioPeaksPath(notebook: string, pathParts: string[]) {
  return audioSidecarPath(AUDIO_PEAKS_DIR, notebook, pathParts);
}

/** Every sidecar an audio file can have, so moves, copies and deletions take them along. */
export function audioSidecarPaths(notebook: string, pathParts: string[]) {
  return [transcriptPath(notebook, pathParts), audioPeaksPath(notebook, pathParts)];
}

/** The folders holding the audio sidecars of everything inside a notebook folder. */
export function audioSidecarDirectories(notebook: string, folderParts: string[]) {
  const safeNotebook = assertSafeSegment(notebook, "Notebook name");
  const safeParts = folderParts.map((part) => assertSafeUserSegment(part, "Folder path segment"));
  return [TRANSCRIPTS_DIR, AUDIO_PEAKS_DIR].map((directory) => notebookSystemPath(safeNotebook, directory, "by-path", ...safeParts));
}

/** A document's definitions and notation cards (Outlines → Definitions): `definitions/by-path/<folders>/<name>.json`. */
export function definitionsPath(notebook: string, pathParts: string[]) {
  if (!pathParts.length) throw new StorageError("Definitions path is invalid.");
  const safeParts = pathParts.map((part) => assertSafeUserSegment(part, "File path segment"));
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), DEFINITIONS_DIR, "by-path",
    ...safeParts.slice(0, -1), sidecarName(safeParts.at(-1) as string));
}

/** The folder holding the definitions of everything inside a notebook folder. */
export function definitionsDirectoryPath(notebook: string, folderParts: string[]) {
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), DEFINITIONS_DIR, "by-path",
    ...folderParts.map((part) => assertSafeUserSegment(part, "Folder path segment")));
}

/** A PDF's generated outline (Outlines tab): `outlines/by-path/<folders>/<name>.json`. */
export function pdfOutlinePath(notebook: string, pathParts: string[]) {
  if (!pathParts.length) throw new StorageError("PDF outline path is invalid.");
  const safeParts = pathParts.map((part) => assertSafeUserSegment(part, "File path segment"));
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), PDF_OUTLINES_DIR, "by-path",
    ...safeParts.slice(0, -1), sidecarName(safeParts.at(-1) as string));
}

/** The folder holding the generated outlines of every PDF inside a notebook folder. */
export function pdfOutlinesDirectoryPath(notebook: string, folderParts: string[] = []) {
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), PDF_OUTLINES_DIR, "by-path",
    ...folderParts.map((part) => assertSafeUserSegment(part, "Folder path segment")));
}

/** Where a notebook keeps side-cars of one kind whose file went away outside Libera (pdf-sidecars.ts). */
export function orphanedSidecarsDirectoryPath(notebook: string, kind: string) {
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), ORPHANED_SIDECARS_DIR, assertSafeSegment(kind, "Side-car kind"));
}

export function legacyFlatPdfAnnotationsPath(notebook: string, name: string) {
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), ANNOTATIONS_DIR, "pdf",
    `${assertSafeSegment(name, "File name")}.json`);
}

export function legacyPdfAnnotationsPath(notebook: string, name: string) {
  const safeNotebook = assertSafeSegment(notebook, "Notebook name");
  const safeName = assertSafeSegment(name, "File name");
  return notebookChildPath(safeNotebook, `.${safeName}${PDF_ANNOTATIONS_SUFFIX}`);
}

export function pdfTextCachePath(notebook: string, pathParts: string[]) {
  if (!pathParts.length) {
    throw new StorageError("PDF cache path is invalid.");
  }

  const safeNotebook = assertSafeSegment(notebook, "Notebook name");
  const safePathParts = pathParts.map((part) =>
    assertSafeUserSegment(part, "File path segment"),
  );
  return notebookSystemPath(
    safeNotebook,
    PDF_TEXT_CACHE_DIR,
    ...safePathParts.slice(0, -1),
    `${safePathParts.at(-1)}.json`,
  );
}

export function pdfTextCacheDirectoryPath(notebook: string, pathParts: string[]) {
  const safeNotebook = assertSafeSegment(notebook, "Notebook name");
  const safePathParts = pathParts.map((part) =>
    assertSafeUserSegment(part, "Folder path segment"),
  );
  return notebookSystemPath(safeNotebook, PDF_TEXT_CACHE_DIR, ...safePathParts);
}

export function imageAnnotationsDirectoryPath(notebook: string, parts: string[] = []) {
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), ANNOTATIONS_DIR, "image", "by-path",
    ...parts.map((part) => assertSafeUserSegment(part, "Folder path segment")));
}

export function imageAnnotationsPath(notebook: string, nameOrParts: string | string[]) {
  const parts = Array.isArray(nameOrParts) ? nameOrParts : [nameOrParts];
  if (!parts.length) throw new StorageError("Image annotation path is invalid.");
  const safeParts = parts.map((part) => assertSafeUserSegment(part, "File path segment"));
  return path.join(imageAnnotationsDirectoryPath(notebook, safeParts.slice(0, -1)), sidecarName(safeParts.at(-1) as string));
}

export function legacyFlatImageAnnotationsPath(notebook: string, name: string) {
  return notebookSystemPath(assertSafeSegment(notebook, "Notebook name"), ANNOTATIONS_DIR, "image",
    `${assertSafeSegment(name, "File name")}.json`);
}

export function legacyImageAnnotationsPath(notebook: string, name: string) {
  const safeNotebook = assertSafeSegment(notebook, "Notebook name");
  const safeName = assertSafeSegment(name, "File name");
  return notebookChildPath(safeNotebook, `.${safeName}${IMAGE_ANNOTATIONS_SUFFIX}`);
}

export { markdownAssetsDirectoryName };

export function markdownAssetsDirectoryPathFromParts(
  notebook: string,
  markdownPathParts: string[],
) {
  if (!markdownPathParts.length) {
    throw new StorageError("Markdown asset path is invalid.");
  }

  const folderParts = markdownPathParts
    .slice(0, -1)
    .map((part) => markdownAssetSafeSegment(part));
  return notebookChildPath(
    assertSafeSegment(notebook, "Notebook name"),
    MARKDOWN_ASSETS_DIR,
    ...folderParts,
    markdownAssetsDirectoryName(markdownPathParts.at(-1) ?? ""),
  );
}

export function markdownAssetsDirectoryPathForDirectory(
  notebook: string,
  pathParts: string[],
) {
  return notebookChildPath(
    assertSafeSegment(notebook, "Notebook name"),
    MARKDOWN_ASSETS_DIR,
    ...pathParts.map((part) => markdownAssetSafeSegment(part)),
  );
}

export function markdownAssetsPathPrefix(markdownPathParts: string[]) {
  if (!markdownPathParts.length) {
    throw new StorageError("Markdown asset path is invalid.");
  }

  return markdownAssetsFolder(markdownPathParts);
}

export function markdownAssetsDirectoryPath(notebook: string, markdownName: string) {
  return notebookChildPath(
    assertSafeSegment(notebook, "Notebook name"),
    MARKDOWN_ASSETS_DIR,
    markdownAssetsDirectoryName(markdownName),
  );
}

export function notebookMetadataPath(name: string) {
  const safeName = assertSafeSegment(name, "Notebook name");
  const folder = getLinkedFolder(safeName);

  if (folder) {
    return path.join(folder.stateRoot, NOTEBOOK_METADATA_FILE);
  }

  return notebookChildPath(safeName, NOTEBOOK_METADATA_FILE);
}

export function splitStoragePath(relativePath: string) {
  if (!relativePath || relativePath.includes("\\") || relativePath.includes("\0")) {
    throw new StorageError("Path is invalid.");
  }

  const parts = relativePath.split("/").filter(Boolean);

  if (parts.length < 1) {
    throw new StorageError("Path must include a notebook.");
  }

  const [notebook, ...pathParts] = parts;

  return {
    notebook: assertSafeSegment(notebook, "Notebook name"),
    pathParts: safeUserPathParts(pathParts, "Path segment"),
  };
}

/** User path segments; `_assets` only leads a note's Python sidecar (isAssetSidecarPath). */
function safeUserPathParts(pathParts: string[], label: string) {
  const sidecar = isAssetSidecarPath(pathParts);
  return pathParts.map((part, index) => sidecar && index === 0 ? part : assertSafeUserSegment(part, label));
}

export function splitFilePath(relativePath: string) {
  const parsed = splitStoragePath(relativePath);

  if (!parsed.pathParts.length) {
    throw new StorageError("File path must be in notebook/file format.");
  }

  return {
    ...parsed,
    name: parsed.pathParts.at(-1) ?? "",
  };
}

export function splitDirectoryPath(relativePath: string) {
  return splitStoragePath(relativePath);
}

export function relativeItemPath(notebook: string, pathParts: string[]) {
  return [notebook, ...pathParts].join("/");
}

export function relativeFilePath(notebook: string, nameOrPathParts: string | string[]) {
  return relativeItemPath(
    notebook,
    Array.isArray(nameOrPathParts) ? nameOrPathParts : [nameOrPathParts],
  );
}

export function rawFileUrl(relativePath: string) {
  return `/api/files/raw/${relativePath.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * A Markdown image source's path as the file path it names: the source is
 * percent-encoded once (spaces, `%`, parentheses), so each segment is decoded
 * once, here, and nowhere after. A segment that is not valid percent-encoding
 * stays as written; one that decodes to a separator is refused.
 */
export function decodeMarkdownAssetSource(source: string) {
  return source
    .trim()
    .replace(/^\.\/+/, "")
    .split("/")
    .map((part) => {
      let decoded = part;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        // Not percent-encoded (a lone `%`): the name as written.
      }
      if (/[\\/]/.test(decoded)) throw new StorageError("Markdown asset path is invalid.");
      return decoded;
    })
    .join("/");
}

/** Checks an asset path that is already decoded (a file path, not a Markdown source); it decodes nothing. */
export function normalizeMarkdownAssetPath(assetPath: string) {
  const normalized = assetPath.trim().replace(/^\.\/+/, "");

  if (
    !normalized ||
    normalized.includes("\\") ||
    normalized.includes("\0") ||
    path.isAbsolute(normalized)
  ) {
    throw new StorageError("Markdown asset path is invalid.");
  }

  const parts = normalized.split("/");

  if (
    parts.length < 3 ||
    parts[0] !== MARKDOWN_ASSETS_DIR ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new StorageError("Markdown asset path is invalid.");
  }

  return parts.join("/");
}

export function markdownAssetPath(notebook: string, assetPath: string) {
  const normalized = normalizeMarkdownAssetPath(assetPath);
  const targetPath = notebookChildPath(
    assertSafeSegment(notebook, "Notebook name"),
    ...normalized.split("/"),
  );
  return {
    normalized,
    targetPath,
  };
}
