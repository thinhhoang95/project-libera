import { mkdir, open, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertImageFileName,
  assertMarkdownFileName,
  assertSupportedFileName,
  ensureImageName,
  normalizeAssetFileName,
  getContentType,
} from "@/lib/storage/file-types";
import { copyFileIfExists, findAvailableFilePath, isCaseOnlyRename, moveFileIfExists, moveWithoutReplacing, pathExists, renameCaseAlias } from "@/lib/storage/fs-utils";
import {
  ensureAdminRoot,
  filePathFromParts,
  markdownAssetPath,
  markdownAssetsDirectoryName,
  markdownAssetsDirectoryPathFromParts,
  markdownAssetsPathPrefix,
  notebookPath,
  normalizeMarkdownAssetPath,
  rawFileUrl,
  relativeFilePath,
  splitFilePath,
} from "@/lib/storage/paths";
import { StorageError } from "@/lib/storage/errors";
import { MARKDOWN_ASSETS_DIR, MARKDOWN_EXTENSIONS } from "@/lib/storage/constants";
import type { MarkdownImageAssetPayload } from "@/lib/types";
import { assertNotSharedItem, isSharedNotebookPath } from "@/lib/collab/shared-notebook";
import { readSharedAuthorityBytes } from "@/lib/storage/shared-source";
import { markdownImageSources, rawFileSourcePath, rewriteMarkdownImageSources } from "@/lib/markdown-image-sources";
import { isInkBlockRenderingName } from "@/lib/ink/block";
import { legacyPythonSidecarPath, ownsPythonFigureSource, parsePythonFigureSource, previousPythonFigureSources, pythonFigureFolder, pythonFigureSourcePrefix, pythonSidecarPath, withPreviousPythonFigureSources } from "@/lib/python/sidecar";
import { assertNotMigrating } from "@/lib/storage/migration-fence";
import { libraryNotebookNames, offlineLinkedFolderNames } from "@/lib/storage/library-links";
import { foldedFileName } from "@/lib/storage/file-names";

export { markdownImageSources } from "@/lib/markdown-image-sources";

export function markdownAssetSourceTarget(documentPath: string, source: string) {
  if (source.startsWith("/api/markdown-assets/raw")) {
    const url = new URL(source, "http://libera.local");
    return {
      documentPath: url.searchParams.get("document") ?? documentPath,
      assetPath: normalizeMarkdownAssetPath(url.searchParams.get("asset") ?? ""),
    };
  }

  if (
    source.startsWith("#") ||
    source.startsWith("/") ||
    /^[a-z][a-z0-9+.-]*:/i.test(source)
  ) {
    return null;
  }

  return {
    documentPath,
    assetPath: normalizeMarkdownAssetPath(source.split(/[?#]/, 1)[0]),
  };
}

function referencedMarkdownAssetPaths(documentPath: string, markdown: string) {
  const assetPaths = new Set<string>();

  for (const source of markdownImageSources(markdown)) {
    try {
      const target = markdownAssetSourceTarget(documentPath, source);

      if (target && splitFilePath(target.documentPath).notebook === splitFilePath(documentPath).notebook) {
        assetPaths.add(target.assetPath);
      }
    } catch {
      // Ignore malformed image URLs while pruning; rendering will surface them.
    }
  }

  return assetPaths;
}

function referencedRawFilePaths(markdown: string) {
  const rawPaths = new Set<string>();

  for (const source of markdownImageSources(markdown)) {
    let rawPath: string | null;
    try { rawPath = rawFileSourcePath(source); } catch { continue; }

    if (rawPath) {
      rawPaths.add(rawPath);
    }
  }

  return rawPaths;
}

/**
 * A note's local image embeds and where each is on disk, for checks
 * (storage/integrity.ts). `absolutePath` is null when the address can't be
 * read as a library image.
 */
/**
 * Where a library path a `/api/files/raw/...` address names is on the disk.
 * A notebook's own `_assets` folder is not a user path (filePathFromParts
 * refuses it) but its images are served by that address too.
 */
export function rawFileDiskPath(libraryPath: string) {
  const [notebook, ...pathParts] = libraryPath.split("/");
  if (pathParts[0] === MARKDOWN_ASSETS_DIR) return markdownAssetPath(notebook, pathParts.join("/")).targetPath;
  const split = splitFilePath(libraryPath);
  return filePathFromParts(split.notebook, split.pathParts);
}

export function markdownImageTargets(documentPath: string, markdown: string) {
  const targets: { source: string; libraryPath: string | null; absolutePath: string | null }[] = [];
  for (const source of markdownImageSources(markdown)) {
    let raw: string | null = null;
    try {
      raw = rawFileSourcePath(source);
      if (raw) {
        targets.push({ source, libraryPath: raw, absolutePath: rawFileDiskPath(raw) });
        continue;
      }
      const target = markdownAssetSourceTarget(documentPath, source);
      if (!target) continue;
      const notebook = splitFilePath(target.documentPath).notebook;
      targets.push({ source, libraryPath: `${notebook}/${target.assetPath}`, absolutePath: markdownAssetPath(notebook, target.assetPath).targetPath });
    } catch {
      // A library address that names no user path (an image kept in `_assets`) is still read: the unused-image scan counts it.
      targets.push({ source, libraryPath: raw, absolutePath: null });
    }
  }
  return targets;
}

/**
 * Files in a notebook's `_assets` that no saved note embeds and that are not
 * in an existing note's own folders (where unsaved uploads and a note's
 * Python code live): what cleanupMarkdownImageAssets would consider unused,
 * reported instead of removed. Null when the notes could not all be read.
 */
export async function unreferencedMarkdownAssets(notebook: string, scan?: { documents: MarkdownDocument[]; complete: boolean }) {
  const { documents, complete } = scan ?? await readMarkdownAssetDocuments(notebook);
  if (!complete) return null;
  const referenced = new Set<string>();
  const owned: { prefix: string }[] = [];
  for (const document of documents) {
    // One extraction for every address form, shared with the cleanup that prunes.
    for (const key of notebookAssetReferenceKeys(notebook, document.documentPath, document.content)) referenced.add(key);
    for (const prefix of ownedPrefixes(document.documentPath)) owned.push({ prefix });
  }
  const unused: string[] = [];
  const root = path.join(notebookPath(notebook), MARKDOWN_ASSETS_DIR);
  const sameFolder = sameFolderOnDisk(notebook);
  const walk = async (directory: string, relative: string) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const assetPath = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), assetPath);
      else if (entry.isFile() && !JUNK_FILES.has(entry.name)) {
        if (!referenced.has(assetPathKey(assetPath)) && !(await isInOwnedFolder(assetPath, owned, sameFolder))) unused.push(`${notebook}/${assetPath}`);
      }
    }
  };
  await walk(root, MARKDOWN_ASSETS_DIR);
  return unused.sort();
}

/**
 * An asset path as one name for comparing: each segment under the round's one
 * name rule (NFC and case folding, storage/file-names.ts), so an NFD name on
 * disk and its NFC reference are the same image.
 */
export function assetPathKey(assetPath: string) {
  return assetPath.split("/").map(foldedFileName).join("/");
}

/**
 * Whether an asset sits inside a folder a note owns (its own images, its
 * Python code). Folded equality of the folder is enough only when it is one
 * folder on disk: on a case-sensitive volume `Analysis.md` and `analysis.md`
 * are two, and code left in the first after a case-only rename is nobody's.
 * `sameFolder` asks the disk: true (the same folder), false (another), null
 * (could not tell: kept as owned, never offered for removal on a guess).
 */
export async function isInOwnedFolder(
  assetPath: string,
  owned: { prefix: string }[],
  sameFolder: (assetPath: string, prefix: string) => Promise<boolean | null>,
) {
  const key = assetPathKey(assetPath);
  const exact = assetPath.normalize("NFC");
  for (const { prefix } of owned) {
    if (!key.startsWith(`${assetPathKey(prefix)}/`)) continue;
    if (exact.startsWith(`${prefix.normalize("NFC")}/`)) return true;
    if ((await sameFolder(assetPath, prefix)) !== false) return true;
  }
  return false;
}

/** Whether the first folders of an asset's path, as spelled on disk, are the folder `prefix` names: one inode, asked of the disk once per pair. */
function sameFolderOnDisk(notebook: string) {
  const answers = new Map<string, Promise<boolean | null>>();
  return (assetPath: string, prefix: string) => {
    const depth = prefix.split("/").length;
    const actual = assetPath.split("/").slice(0, depth);
    const id = `${prefix}\0${actual.join("/")}`;
    if (!answers.has(id)) {
      answers.set(id, (async () => {
        try {
          const [a, b] = await Promise.all([
            stat(path.join(notebookPath(notebook), ...actual), { bigint: true }),
            stat(path.join(notebookPath(notebook), ...prefix.split("/")), { bigint: true }),
          ]);
          if (!a.ino || !b.ino) return null;
          return a.dev === b.dev && a.ino === b.ino;
        } catch (error) {
          return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? false : null;
        }
      })());
    }
    return answers.get(id)!;
  };
}

const JUNK_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

async function removeEmptyDirectory(targetPath: string) {
  try {
    await rmdir(targetPath);
    return true;
  } catch {
    // The directory is either absent or still contains referenced assets.
    return !(await pathExists(targetPath));
  }
}

async function removeEmptyAssetParents(notebook: string, start: string) {
  const root = path.join(notebookPath(notebook), MARKDOWN_ASSETS_DIR);
  let directory = start;
  // Only derived asset folders may be removed; never ascend into the notebook.
  while (directory === root || directory.startsWith(`${root}${path.sep}`)) {
    if (!(await removeEmptyDirectory(directory)) || directory === root) break;
    directory = path.dirname(directory);
  }
}

type MarkdownDocument = { documentPath: string; content: string };

/** Include archived notes, but never descend into assets, dependencies or symlinks. */
export async function readMarkdownAssetDocuments(notebook: string) {
  const documents: MarkdownDocument[] = [];
  let remaining = 20_000;
  let complete = true;
  async function visit(parts: string[]) {
    try {
      for (const entry of await readdir(path.join(notebookPath(notebook), ...parts), { withFileTypes: true })) {
        if (--remaining < 0) { complete = false; return; }
        if (entry.name.startsWith(".") || [MARKDOWN_ASSETS_DIR, "node_modules", "__pycache__", "bower_components"].includes(entry.name)) continue;
        const next = [...parts, entry.name];
        if (entry.isDirectory()) await visit(next);
        else if (entry.isFile() && MARKDOWN_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          documents.push({ documentPath: relativeFilePath(notebook, next), content: await readFile(filePathFromParts(notebook, next), "utf8") });
        }
      }
    } catch {
      // An incomplete scan cannot establish that an image is unused.
      complete = false;
    }
  }
  await visit([]);
  return { documents, complete };
}

function ownedPrefixes(documentPath: string) {
  const { pathParts, name } = splitFilePath(documentPath);
  return new Set([pythonFigureFolder(documentPath), markdownAssetsPathPrefix(pathParts), `${MARKDOWN_ASSETS_DIR}/${markdownAssetsDirectoryName(name)}`]);
}

/**
 * The library paths a note embeds by address rather than by its own relative
 * path: `/api/files/raw/...`, and `/api/markdown-assets/raw?document=` naming
 * a note of another notebook (the way a note keeps showing an image that
 * stayed behind when it moved there).
 */
function libraryAddressedPaths(documentPath: string, markdown: string) {
  const paths = new Set(referencedRawFilePaths(markdown));
  for (const source of markdownImageSources(markdown)) {
    if (!source.startsWith("/api/markdown-assets/raw")) continue;
    try {
      const target = markdownAssetSourceTarget(documentPath, source);
      const owner = target && splitFilePath(target.documentPath).notebook;
      if (target && owner !== splitFilePath(documentPath).notebook) paths.add(`${owner}/${target.assetPath}`);
    } catch { /* A malformed address shows nothing. */ }
  }
  return paths;
}

/**
 * Every image a saved note shows in `notebook`'s `_assets`, whatever address
 * form names it (relative, the asset API, or `/api/files/raw/<notebook>/...`),
 * as assetPathKey keys relative to the notebook. The one extraction that
 * every check of "is this image still shown" uses for the notebook's own notes.
 */
function notebookAssetReferenceKeys(notebook: string, documentPath: string, markdown: string) {
  const keys = new Set<string>();
  for (const asset of referencedMarkdownAssetPaths(documentPath, markdown)) keys.add(assetPathKey(asset));
  const ownName = foldedFileName(notebook);
  for (const address of libraryAddressedPaths(documentPath, markdown)) {
    const [owner, ...rest] = address.split("/");
    if (foldedFileName(owner) === ownName && rest.length) keys.add(assetPathKey(rest.join("/")));
  }
  return keys;
}

/**
 * Library paths (as assetPathKey) that notes of the other local notebooks embed
 * by address (see libraryAddressedPaths). `includeOwn` adds the notebook's own
 * notes, whose raw addresses its relative-path scan doesn't see. Null when one
 * of those notebooks could not be read in full, or a linked folder that is not
 * connected on this computer may hold such notes: it can't be searched, so it
 * can't be said that nothing there shows the image.
 */
export async function rawEmbedsInOtherNotebooks(notebook: string, { includeOwn = false }: { includeOwn?: boolean } = {}) {
  if (offlineLinkedFolderNames().length) return null;
  const embeds = new Set<string>();
  for (const other of await libraryNotebookNames()) {
    if (other === notebook && !includeOwn) continue;
    const { documents, complete } = await readMarkdownAssetDocuments(other).catch(() => ({ documents: [] as MarkdownDocument[], complete: false }));
    if (!complete) return null;
    for (const document of documents) for (const raw of libraryAddressedPaths(document.documentPath, document.content)) embeds.add(assetPathKey(raw));
  }
  return embeds;
}

/** Remove only affected assets, keeping every image referenced by another saved note. */
export async function cleanupMarkdownImageAssets(notebook: string, previous: MarkdownDocument[], overrides: MarkdownDocument[] = []) {
  // The local archive remains writable inside a shared notebook, but its
  // shared assets belong to the host and cannot be collected by local deletes.
  if (isSharedNotebookPath(`${notebook}/${MARKDOWN_ASSETS_DIR}`)) return true;
  const { documents, complete } = await readMarkdownAssetDocuments(notebook);
  // False when a notebook could not be read in full: nothing was pruned, so a caller can say so.
  if (!complete) return false;
  const references = new Set<string>();
  // A save can be superseded while this scan runs. Keep both the text on disk
  // and the caller's references; an older request must not prune a newer save.
  for (const document of [...documents, ...overrides]) {
    for (const key of notebookAssetReferenceKeys(notebook, document.documentPath, document.content)) references.add(key);
  }
  const candidates = new Set<string>();
  const directories = new Set<string>();
  for (const document of previous) {
    for (const asset of referencedMarkdownAssetPaths(document.documentPath, document.content)) candidates.add(asset);
    for (const prefix of ownedPrefixes(document.documentPath)) {
      // Sanitized note names can collide. Never bulk-prune another note's
      // uploads, including uploads that have not yet reached its saved text.
      const ambiguous = documents.some((other) => other.documentPath !== document.documentPath &&
        [...ownedPrefixes(other.documentPath)].some((owned) => assetPathKey(owned) === assetPathKey(prefix)));
      if (ambiguous) continue;
      const directory = markdownAssetPath(notebook, `${prefix}/placeholder`).targetPath;
      const assetDirectory = path.dirname(directory);
      directories.add(assetDirectory);
      if (!(await pathExists(assetDirectory))) continue;
      const noteExists = documents.some((other) => other.documentPath === document.documentPath);
      for (const entry of await readdir(assetDirectory, { withFileTypes: true })) {
        // Child folders may belong to other notes with the same stem. Python
        // sidecars go with their note's moves and deletes, not its images.
        if (!entry.isFile() || entry.name.toLowerCase().endsWith(".py")) continue;
        // A figure the note's Python just made waits for the agent (or the
        // editor's Re-run) to put it in the note; a save meanwhile keeps it.
        // A deleted note's figures go with it, placed or not. Ink block
        // renderings are kept the same way: Undo can bring a block back, and a
        // new block's rendering is written before the note is saved with it.
        if (noteExists && (parsePythonFigureSource(entry.name) || isInkBlockRenderingName(entry.name))) continue;
        candidates.add(`${prefix}/${entry.name}`);
      }
    }
  }
  const pruned: string[] = [];
  for (const candidate of candidates) {
    if (references.has(assetPathKey(candidate))) continue;
    // ProseMirror history can refer to any prior version, regardless of its age.
    if ((parsePythonFigureSource(candidate) || isInkBlockRenderingName(path.basename(candidate))) && previous.some((document) => documents.some((saved) => saved.documentPath === document.documentPath))) continue;
    pruned.push(candidate);
  }
  // A note of another notebook can embed an upload by its library address
  // (`/api/files/raw/...`), as a moved note's image is. Looked for only when
  // something is about to go; a notebook that can't be read in full keeps them all.
  let embeddedElsewhere = new Set<string>();
  if (pruned.length) {
    const elsewhere = await rawEmbedsInOtherNotebooks(notebook);
    if (!elsewhere) return false;
    embeddedElsewhere = elsewhere;
  }
  for (const candidate of pruned) {
    if (embeddedElsewhere.has(assetPathKey(`${notebook}/${candidate}`))) continue;
    const asset = markdownAssetPath(notebook, candidate);
    await rm(asset.targetPath, { force: true });
    directories.add(path.dirname(asset.targetPath));
  }
  for (const directory of directories) await removeEmptyAssetParents(notebook, directory);
  return true;
}

// A note's Python sidecar sits in its assets folder (lib/python/sidecar.ts),
// at a path made from the note's own. It is moved, copied and deleted with the
// note itself (files.ts), since image sources, unlike the sidecar's path, stay
// where they are when a note moves inside its notebook.

function pythonSidecarFile(documentPath: string) {
  const { notebook, pathParts } = splitFilePath(pythonSidecarPath(documentPath));
  return { notebook, absolutePath: filePathFromParts(notebook, pathParts) };
}

const sidecarMigrations = new Map<string, Promise<void>>();

/** Migrate the original lossy layout only when its owner can be established. */
export function migratePythonSidecar(documentPath: string, alsoMoving?: string): Promise<void> {
  const existing = sidecarMigrations.get(documentPath);
  if (existing) return existing;
  const task = migrateLegacyPythonSidecar(documentPath, alsoMoving);
  sidecarMigrations.set(documentPath, task);
  void task.finally(() => { if (sidecarMigrations.get(documentPath) === task) sidecarMigrations.delete(documentPath); }).catch(() => undefined);
  return task;
}

async function migrateLegacyPythonSidecar(documentPath: string, alsoMoving?: string) {
  // A shared notebook's files change only through the host: this would write and delete inside its _assets/.
  if (isSharedNotebookPath(documentPath)) return;
  const canonical = pythonSidecarFile(documentPath);
  if (await pathExists(canonical.absolutePath)) return;
  const legacyPath = legacyPythonSidecarPath(documentPath);
  const legacy = splitFilePath(legacyPath);
  const legacyFile = filePathFromParts(legacy.notebook, legacy.pathParts);
  if (!(await pathExists(legacyFile))) return;
  const scan = await readMarkdownAssetDocuments(legacy.notebook);
  const prefix = legacyPath.split("/").slice(1, -1).join("/");
  if (!scan.complete || scan.documents.some((other) => other.documentPath !== documentPath && other.documentPath !== alsoMoving &&
    legacyPythonSidecarPath(other.documentPath).split("/").slice(1, -1).join("/").toLowerCase() === prefix.toLowerCase())) {
    throw new StorageError(`The legacy Python folder of ${documentPath} is shared by multiple note names. Copy its code to ${pythonSidecarPath(documentPath)} to choose its owner.`, 409);
  }
  const source = await readFile(legacyFile, "utf8");
  const figures = (await readdir(path.dirname(legacyFile))).filter((name) => parsePythonFigureSource(name)).map((name) => `${prefix}/${name}`);
  await mkdir(path.dirname(canonical.absolutePath), { recursive: true });
  try { await writeFile(canonical.absolutePath, withPreviousPythonFigureSources(source, [...previousPythonFigureSources(source), ...figures]), { flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await rm(legacyFile, { force: true });
}

/**
 * Moves a note's Python code with the note. By default it replaces the code
 * at the destination; with `replace: false` (Try to fix) it never does:
 * false, and the code stays where it is, when the destination has some.
 * With `exclusive` (a move in the app) code that arrives at the destination
 * meanwhile is never replaced: the move is refused (409) and the code stays.
 * True when it moved or there was nothing to move.
 */
export async function movePythonSidecar(from: string, to: string, { replace = true, exclusive = false }: { replace?: boolean; exclusive?: boolean } = {}) {
  await migratePythonSidecar(from, to);
  const source = pythonSidecarFile(from);
  if (!(await pathExists(source.absolutePath))) return true;
  const destination = pythonSidecarFile(to);
  if (source.absolutePath === destination.absolutePath) return true;
  const code = await readFile(source.absolutePath, "utf8");
  const figures = (await readdir(path.dirname(source.absolutePath))).filter((name) => parsePythonFigureSource(name)).map((name) => `${pythonFigureSourcePrefix(from)}/${name}`);
  const previous = source.notebook === destination.notebook ? [...previousPythonFigureSources(code), ...figures] : [];
  // The destination is the source under another spelling (a case-only rename on a case-insensitive disk): it is not "taken", it is respelled in place.
  if (await isCaseOnlyRename(source.absolutePath, destination.absolutePath)) {
    await respellPythonSidecar(source.notebook, destination.absolutePath);
    await writeFile(destination.absolutePath, withPreviousPythonFigureSources(code, previous));
    return true;
  }
  if (!replace && await pathExists(destination.absolutePath)) return false;
  // The source is never written before the move has succeeded: a refused move leaves the code exactly as it was.
  if (exclusive) await moveWithoutReplacing(source.absolutePath, destination.absolutePath);
  else if (replace) await moveFileIfExists(source.absolutePath, destination.absolutePath);
  else {
    // Created exclusively: code saved there meanwhile is never replaced.
    try { await copyFileIfExists(source.absolutePath, destination.absolutePath, { exclusive: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    await rm(source.absolutePath, { force: true });
  }
  // The moved code now carries which figures it owns; if that can't be written the code goes back unchanged, not half-moved.
  try { await writeFile(destination.absolutePath, withPreviousPythonFigureSources(code, previous)); }
  catch (error) {
    await moveWithoutReplacing(destination.absolutePath, source.absolutePath).catch(() => undefined);
    throw error;
  }
  await removeEmptyAssetParents(source.notebook, path.dirname(source.absolutePath));
  return true;
}

/** Whether a folder holds nothing but Python code (an image or any other file of a note keeps its folder's spelling). */
async function holdsOnlyPythonCode(directory: string): Promise<boolean> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.isDirectory() ? !(await holdsOnlyPythonCode(path.join(directory, entry.name))) : !entry.name.toLowerCase().endsWith(".py")) return false;
  }
  return true;
}

/**
 * The code file of a case-only rename spelled as its destination, folder by folder from `_assets` down:
 * a folder is respelled only when it holds nothing but Python code (the images of a note stay where
 * their paths say, so their folder keeps its spelling); the file itself always is. Never replaces.
 */
async function respellPythonSidecar(notebook: string, destinationFile: string) {
  const root = path.join(notebookPath(notebook), MARKDOWN_ASSETS_DIR);
  const wanted = path.relative(root, destinationFile).split(path.sep);
  let directory = root;
  for (let index = 0; index < wanted.length; index += 1) {
    const names = await readdir(directory);
    const want = wanted[index];
    const actual = names.includes(want) ? want : names.find((name) => name.toLowerCase() === want.toLowerCase());
    if (actual === undefined) throw new StorageError("The Python code was not found where it was expected.", 409);
    const last = index === wanted.length - 1;
    let name = actual;
    if (actual !== want && (last || await holdsOnlyPythonCode(path.join(directory, actual)))) {
      await renameCaseAlias(path.join(directory, actual), path.join(directory, want));
      name = want;
    }
    directory = path.join(directory, name);
  }
}

export async function copyPythonSidecar(from: string, to: string) {
  await migratePythonSidecar(from);
  await copyFileIfExists(pythonSidecarFile(from).absolutePath, pythonSidecarFile(to).absolutePath, { exclusive: true });
  const target = pythonSidecarFile(to).absolutePath;
  if (await pathExists(target)) await writeFile(target, withPreviousPythonFigureSources(await readFile(target, "utf8"), []));
}

export async function deletePythonSidecar(documentPath: string) {
  const sidecar = pythonSidecarFile(documentPath);
  if (await pathExists(sidecar.absolutePath)) {
    const sources = previousPythonFigureSources(await readFile(sidecar.absolutePath, "utf8"));
    if (sources.length) await cleanupMarkdownImageAssets(sidecar.notebook, [{ documentPath, content: sources.map((src) => `![](<${src}>)`).join("\n") }]);
  } else {
    // Never delete an ambiguous legacy sidecar belonging to a surviving note.
    const legacy = splitFilePath(legacyPythonSidecarPath(documentPath));
    const scan = await readMarkdownAssetDocuments(legacy.notebook);
    if (scan.complete && !scan.documents.some((note) => legacyPythonSidecarPath(note.documentPath).toLowerCase() === legacyPythonSidecarPath(documentPath).toLowerCase())) {
      await rm(filePathFromParts(legacy.notebook, legacy.pathParts), { force: true });
    }
  }
  await rm(sidecar.absolutePath, { force: true });
  await removeEmptyAssetParents(sidecar.notebook, path.dirname(sidecar.absolutePath));
}

/**
 * Library paths of the Markdown notes in a folder and its subfolders. A folder
 * that can't be listed, or more entries than the scan cap, refuses (409): the
 * notes it missed would keep their Python code and images behind a move or delete.
 */
export async function markdownPathsInFolder(notebook: string, folderParts: string[]) {
  const paths: string[] = [];
  let remaining = 20_000;
  async function visit(parts: string[]) {
    let entries;
    try { entries = await readdir(path.join(notebookPath(notebook), ...parts), { withFileTypes: true }); }
    catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw new StorageError(`${relativeFilePath(notebook, parts)} could not be read in full, so the notes inside it and their code were not found. Nothing was changed.`, 409);
    }
    for (const entry of entries) {
      if (--remaining < 0) throw new StorageError(`${relativeFilePath(notebook, folderParts)} has too many items to find every note in it. Nothing was changed.`, 409);
      if (entry.name.startsWith(".") || entry.name === MARKDOWN_ASSETS_DIR) continue;
      if (entry.isDirectory()) await visit([...parts, entry.name]);
      else if (entry.isFile() && MARKDOWN_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) paths.push(relativeFilePath(notebook, [...parts, entry.name]));
    }
  }
  await visit(folderParts);
  return paths;
}

/** The notes of a folder with their text, for a delete's asset cleanup; refuses like markdownPathsInFolder, and when a note can't be read. */
export async function markdownDocumentsInFolder(notebook: string, folderParts: string[]): Promise<MarkdownDocument[]> {
  const documents: MarkdownDocument[] = [];
  for (const documentPath of await markdownPathsInFolder(notebook, folderParts)) {
    const { notebook: owner, pathParts } = splitFilePath(documentPath);
    try { documents.push({ documentPath, content: await readFile(filePathFromParts(owner, pathParts), "utf8") }); }
    catch { throw new StorageError(`${documentPath} could not be read, so its code and images can't be cleaned up. Nothing was deleted.`, 409); }
  }
  return documents;
}

/** The notes among `documentPaths` that already have Python code at their path (either layout): code of files that were there before. */
export async function pythonCodeAt(documentPaths: string[]) {
  const found: string[] = [];
  for (const documentPath of documentPaths) {
    const legacy = splitFilePath(legacyPythonSidecarPath(documentPath));
    if (await pathExists(pythonSidecarFile(documentPath).absolutePath) || await pathExists(filePathFromParts(legacy.notebook, legacy.pathParts))) found.push(documentPath);
  }
  return found;
}

async function writeAvailableAsset(directory: string, name: string, body: Buffer, verify?: () => Promise<void>) {
  const createdRoot = await mkdir(directory, { recursive: true });
  try {
    await verify?.();
    for (;;) {
      const available = await findAvailableFilePath(directory, name);
      let handle;
      try { handle = await open(available.path, "wx"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        await handle.writeFile(body);
        await handle.close();
        await verify?.();
        return available;
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(available.path, { force: true });
        throw error;
      }
    }
  } catch (error) {
    // A deleted notebook may race mkdir. Remove only empty folders this write
    // created, including the notebook itself if this call recreated it.
    if (createdRoot) {
      const root = path.toNamespacedPath(createdRoot);
      let current = path.toNamespacedPath(directory);
      while (current === root || current.startsWith(`${root}${path.sep}`)) {
        if (!(await removeEmptyDirectory(current)) || current === root) break;
        current = path.dirname(current);
      }
    }
    throw error;
  }
}

/**
 * Shared by the notes of one batch move between notebooks (storage/migration.ts):
 * `moved` maps library paths of files moving in the same batch to their new
 * paths, so a note embedding one points at it instead of copying it; `copied`
 * lets notes that embed the same image share one copy in the destination.
 */
export type MarkdownAssetBatch = {
  moved: ReadonlyMap<string, string>;
  copied: Map<string, string>;
  /** Called with each image file as soon as the copy created it, so a caller can record what is its own. */
  onCreated?: (target: string) => Promise<void>;
};

/** Copies have independent image files and destinations never overwrite existing images. */
export async function copyMarkdownImageAssets(from: string, to: string, markdown: string, includeOwnedUploads = false, batch?: MarkdownAssetBatch) {
  await migratePythonSidecar(from);
  const destination = splitFilePath(to);
  assertNotSharedItem(destination.notebook, [MARKDOWN_ASSETS_DIR]);
  const imageSources: Record<string, string> = {};
  const created: string[] = [];
  const sources = new Set(markdownImageSources(markdown));
  // A moved editor can have images in an unsaved draft. Carry its uploads too
  // and return their URL map so the draft follows the move without being saved.
  if (includeOwnedUploads) {
    for (const prefix of ownedPrefixes(from)) {
      const directory = path.dirname(markdownAssetPath(splitFilePath(from).notebook, `${prefix}/placeholder`).targetPath);
      if (!(await pathExists(directory))) continue;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isFile()) sources.add(`${prefix}/${entry.name}`);
      }
    }
  }
  const discard = async () => {
    for (const target of created) await rm(target, { force: true });
    await removeEmptyAssetParents(destination.notebook, markdownAssetsDirectoryPathFromParts(destination.notebook, destination.pathParts));
    await removeEmptyAssetParents(destination.notebook, path.dirname(pythonSidecarFile(to).absolutePath));
  };
  try {
    const sidecar = pythonSidecarFile(from);
    const previousSources = await readFile(sidecar.absolutePath, "utf8").then(previousPythonFigureSources, () => []);
    const copied = new Map<string, string>();
    for (const source of sources) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(source)) continue;
      if (source.startsWith("/") && !source.startsWith("/api/markdown-assets/raw") && !source.startsWith("/api/files/raw/")) continue;
      // An address that can't be decoded names no image to copy: it stays as written.
      let rawPath: string | null;
      try { rawPath = rawFileSourcePath(source); } catch { continue; }
      // What the address asks of its image (`?query`, `#fragment`) is kept; an asset address keeps its own query.
      const suffix = source.startsWith("/api/markdown-assets/raw") ? /#.*$/.exec(source)?.[0] ?? "" : /[?#].*$/.exec(source)?.[0] ?? "";
      // A notebook image moving in the same batch: follow it rather than copy it.
      const movedImage = batch ? batch.moved.get(rawPath ?? "") : undefined;
      if (movedImage) { imageSources[source] = rawFileUrl(movedImage) + suffix; continue; }
      let asset;
      try { asset = await getMarkdownImageAssetBySource(from, source, { authoritative: true }); }
      catch (error) {
        if (error instanceof URIError) continue;
        // An already missing image must not prevent moving the note itself.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          const target = markdownAssetSourceTarget(from, source);
          // Keep its original namespace so an unrelated destination image at
          // the same relative path cannot silently replace the missing image.
          if (target) imageSources[source] = `/api/markdown-assets/raw?document=${encodeURIComponent(target.documentPath)}&asset=${encodeURIComponent(target.assetPath)}${suffix}`;
          continue;
        }
        // A host that cannot answer (409 and up) is not a missing image: the copy waits rather than leave a stale or absent one.
        if (error instanceof StorageError && error.status < 409) continue;
        throw error;
      }
      const target = markdownAssetSourceTarget(from, source);
      const key = source.startsWith("/api/files/raw/") ? `raw:${asset.assetPath}`
        : `asset:${splitFilePath(target?.documentPath ?? from).notebook}/${asset.assetPath}`;
      const ownFigure = ownsPythonFigureSource(from, source, previousSources);
      // A note's own Python figures are pruned with the note, so they are never shared with another note.
      const existing = copied.get(key) ?? (ownFigure ? undefined : batch?.copied.get(key));
      if (existing) { imageSources[source] = existing + suffix; continue; }
      const directory = ownFigure ? path.dirname(pythonSidecarFile(to).absolutePath) : markdownAssetsDirectoryPathFromParts(destination.notebook, destination.pathParts);
      const sameFigure = ownFigure && await readFile(path.join(directory, asset.fileName)).then((body) => body.equals(asset.body), () => false);
      const available = sameFigure ? { path: path.join(directory, asset.fileName), name: asset.fileName }
        : await writeAvailableAsset(directory, normalizeAssetFileName(asset.fileName), asset.body);
      if (!sameFigure) { created.push(available.path); await batch?.onCreated?.(available.path); }
      const address = `${ownFigure ? pythonFigureSourcePrefix(to) : markdownAssetsPathPrefix(destination.pathParts)}/${available.name}`;
      imageSources[source] = address + suffix;
      copied.set(key, address);
      if (!ownFigure) batch?.copied.set(key, address);
    }
    return { content: rewriteMarkdownImageSources(markdown, imageSources), imageSources, discard, created: [...created] };
  } catch (error) {
    await discard();
    throw error;
  }
}

export async function writeMarkdownImageAsset(
  documentPath: string,
  upload: File,
): Promise<MarkdownImageAssetPayload> {
  // A file a notebook migration is moving is written after the migration.
  await assertNotMigrating(documentPath);
  await ensureAdminRoot();
  const { notebook, name, pathParts } = splitFilePath(documentPath);
  assertMarkdownFileName(name);
  // _assets in a shared notebook are shared blobs; they are added through the host.
  assertNotSharedItem(notebook, [MARKDOWN_ASSETS_DIR]);
  const sourcePath = filePathFromParts(notebook, pathParts);
  const original = await stat(sourcePath, { bigint: true });
  async function assertSourceExists() {
    const current = await stat(sourcePath, { bigint: true });
    if (current.dev !== original.dev || current.ino !== original.ino || current.birthtimeNs !== original.birthtimeNs) {
      throw new StorageError("The image's document has changed.", 409);
    }
  }

  const safeName = normalizeAssetFileName(ensureImageName(upload.name));
  const assetDirectory = markdownAssetsDirectoryPathFromParts(notebook, pathParts);
  const body = Buffer.from(await upload.arrayBuffer());
  await assertSourceExists();
  const available = await writeAvailableAsset(assetDirectory, safeName, body, assertSourceExists);

  const assetPath = `${markdownAssetsPathPrefix(pathParts)}/${available.name}`;

  return {
    assetPath,
    markdown: `![${path.basename(available.name, path.extname(available.name))}](${assetPath})`,
    rawUrl: `/api/markdown-assets/raw?document=${encodeURIComponent(
      relativeFilePath(notebook, pathParts),
    )}&asset=${encodeURIComponent(assetPath)}`,
  };
}

/**
 * `authoritative`: the bytes of an asset of a shared notebook come from the
 * collaboration host, which can be ahead of this disk (a copy must not mix a
 * current note with stale images). Without it the disk is read, as a viewer does.
 */
export type MarkdownAssetRead = { authoritative?: boolean };

async function readAssetBytes(libraryPath: string, absolutePath: string, read: MarkdownAssetRead): Promise<Buffer<ArrayBuffer>> {
  const authority = read.authoritative ? await readSharedAuthorityBytes(libraryPath) : null;
  // Copied into an ArrayBuffer-backed Buffer: the body type a Response accepts.
  return authority ? Buffer.from(authority) : await readFile(absolutePath);
}

export async function getMarkdownImageAsset(documentPath: string, assetPath: string, read: MarkdownAssetRead = {}) {
  await ensureAdminRoot();
  const { notebook, name } = splitFilePath(documentPath);
  assertMarkdownFileName(name);
  // The document selects the notebook namespace. An image may still be used
  // by another note after the original document has moved or been deleted.

  const asset = markdownAssetPath(notebook, assetPath);
  const fileName = path.basename(asset.normalized);
  // An ink block's rendering (lib/ink/block.ts) is the one SVG a note shows;
  // it is written by Libera from strokes and served with scripts disabled.
  if (isInkBlockRenderingName(fileName)) {
    return { body: await readAssetBytes(`${notebook}/${asset.normalized}`, asset.targetPath, read), contentType: "image/svg+xml", assetPath: asset.normalized, fileName };
  }
  const fileType = assertSupportedFileName(fileName);

  if (fileType !== "image") {
    throw new StorageError("Markdown asset is not an image.");
  }

  return {
    body: await readAssetBytes(`${notebook}/${asset.normalized}`, asset.targetPath, read),
    contentType: getContentType(fileName, fileType),
    assetPath: asset.normalized,
    fileName,
  };
}

export async function getMarkdownImageAssetBySource(
  documentPath: string,
  imageSource: string,
  read: MarkdownAssetRead = {},
) {
  const source = imageSource.trim();

  if (!source) {
    throw new StorageError("Image source is required.");
  }

  if (source.startsWith("/api/markdown-assets/raw")) {
    const url = new URL(source, "http://libera.local");
    const sourceDocumentPath = url.searchParams.get("document") ?? documentPath;
    const assetPath = url.searchParams.get("asset") ?? "";
    return getMarkdownImageAsset(sourceDocumentPath, assetPath, read);
  }

  if (source.startsWith("/api/files/raw/")) {
    const rawPath = rawFileSourcePath(source) ?? "";
    const { notebook, name, pathParts } = splitFilePath(rawPath);
    assertImageFileName(name);

    return {
      body: await readAssetBytes(rawPath, filePathFromParts(notebook, pathParts), read),
      contentType: getContentType(name, "image"),
      assetPath: rawPath,
      fileName: name,
    };
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(source)) {
    throw new StorageError("Only local Markdown images can be converted.");
  }

  return getMarkdownImageAsset(documentPath, markdownAssetSourceTarget(documentPath, source)?.assetPath ?? source, read);
}

export async function pruneUnusedMarkdownImageAssets(
  documentPath: string,
  markdown: string,
  previousMarkdown = markdown,
) {
  await ensureAdminRoot();
  const { notebook, name, pathParts } = splitFilePath(documentPath);
  assertMarkdownFileName(name);
  assertNotSharedItem(notebook, [MARKDOWN_ASSETS_DIR]);
  await stat(filePathFromParts(notebook, pathParts));

  await cleanupMarkdownImageAssets(notebook, [{ documentPath, content: previousMarkdown }], [{ documentPath, content: markdown }]);
}

export async function deleteMarkdownImageSource({
  documentPath,
  imageSource,
  nextMarkdown,
}: {
  documentPath: string;
  imageSource: string;
  nextMarkdown?: string;
}) {
  await ensureAdminRoot();

  const source = imageSource.trim();

  if (!source || parseDataImageSource(source) || /^[a-z][a-z0-9+.-]*:/i.test(source)) {
    return { deleted: false };
  }

  const rawPath = rawFileSourcePath(source);

  if (rawPath) {
    if (nextMarkdown && referencedRawFilePaths(nextMarkdown).has(rawPath)) {
      return { deleted: false };
    }

    const { notebook, name, pathParts } = splitFilePath(rawPath);
    assertImageFileName(name);
    assertNotSharedItem(notebook, pathParts);
    const scan = await readMarkdownAssetDocuments(notebook);
    if (!scan.complete || scan.documents.some((document) => document.documentPath !== documentPath &&
      referencedRawFilePaths(document.content).has(rawPath))) return { deleted: false };
    // Use the file lifecycle so annotations, references, tags and search follow
    // this deletion too. Loaded lazily because file saves also prune assets.
    const { deleteFile } = await import("@/lib/storage/files");
    if (await pathExists(filePathFromParts(notebook, pathParts))) await deleteFile(rawPath);
    return { deleted: true };
  }

  const target = markdownAssetSourceTarget(documentPath, source);

  if (!target) {
    return { deleted: false };
  }

  if (nextMarkdown) {
    const referencedAssets = referencedMarkdownAssetPaths(target.documentPath, nextMarkdown);

    if (referencedAssets.has(target.assetPath)) {
      return { deleted: false };
    }
  }

  const { notebook } = splitFilePath(target.documentPath);
  const asset = markdownAssetPath(notebook, target.assetPath);
  assertNotSharedItem(notebook, asset.normalized.split("/"));
  const scan = await readMarkdownAssetDocuments(notebook);
  if (!scan.complete || scan.documents.some((document) => document.documentPath !== documentPath &&
    [...referencedMarkdownAssetPaths(document.documentPath, document.content)].some((reference) => reference.toLowerCase() === asset.normalized.toLowerCase()))) {
    return { deleted: false };
  }

  await rm(asset.targetPath, { force: true });
  await removeEmptyAssetParents(notebook, path.dirname(asset.targetPath));

  return { deleted: true };
}

function parseDataImageSource(source: string) {
  return /^data:image\/[a-z0-9.+-]+;base64,/i.test(source);
}
