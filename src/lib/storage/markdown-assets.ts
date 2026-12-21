import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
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
  notebookSystemDirectoryPath,
  decodeMarkdownAssetSource,
  normalizeMarkdownAssetPath,
  rawFileUrl,
  relativeFilePath,
  splitFilePath,
} from "@/lib/storage/paths";
import { StorageError } from "@/lib/storage/errors";
import { MARKDOWN_ASSETS_DIR, MARKDOWN_EXTENSIONS, RETIRED_HTML_EMBEDS_DIR } from "@/lib/storage/constants";
import type { MarkdownImageAssetPayload } from "@/lib/types";
import { assertNotSharedItem, isSharedNotebookPath } from "@/lib/collab/shared-notebook";
import { readSharedAuthorityBytes } from "@/lib/storage/shared-source";
import { markdownImageSources, noteRelativeImagePath, noteRelativeImageSource, rawFileSourcePath, rewriteMarkdownImageSources } from "@/lib/markdown-image-sources";
import { isInkBlockRenderingName } from "@/lib/ink/block";
import { legacyPythonSidecarPath, ownsPythonFigureSource, parsePythonFigureSource, previousPythonFigureSources, pythonFigureFolder, pythonFigureSourcePrefix, pythonSidecarPath, withPreviousPythonFigureSources } from "@/lib/python/sidecar";
import { assertNotMigrating } from "@/lib/storage/migration-fence";
import { libraryNotebookNames, linkCandidates, offlineLinkedFolderNames } from "@/lib/storage/library-links";
import { markdownPathOccurrences } from "@/lib/move-rewrites";
import { foldedFileName } from "@/lib/storage/file-names";
import { htmlEmbedBundleFolder, htmlEmbedMarkdownPath, isHtmlEmbedFolderName, isHtmlEmbedSource, isHtmlFileName } from "@/lib/html-embeds";
import type { HtmlBundleCache, HtmlBundleRecord } from "@/lib/storage/html-embeds";

export { markdownImageSources } from "@/lib/markdown-image-sources";

/**
 * The note and the asset path (decoded: a file path) a Markdown image source
 * names, or null for a source that is not a note's asset. The source's
 * percent-encoding is decoded here, once; so is the raw route's `asset`
 * parameter, which carries a source (the query's own encoding is already gone).
 */
export function markdownAssetSourceTarget(documentPath: string, source: string) {
  if (source.startsWith("/api/markdown-assets/raw")) {
    const url = new URL(source, "http://libera.local");
    return {
      documentPath: url.searchParams.get("document") ?? documentPath,
      assetPath: normalizeMarkdownAssetPath(decodeMarkdownAssetSource(url.searchParams.get("asset") ?? "")),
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
    assetPath: normalizeMarkdownAssetPath(decodeMarkdownAssetSource(source.split(/[?#]/, 1)[0])),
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
  const targets: MarkdownImageTarget[] = [];
  for (const source of markdownImageSources(markdown)) {
    const target = markdownImageTarget(documentPath, source);
    if (target) targets.push(target);
  }
  return targets;
}

export type MarkdownImageTarget = { source: string; libraryPath: string | null; absolutePath: string | null };

/** Where one image source of a note is (markdownImageTargets), or null for a source that names no local file (a web address, a data URI). */
export function markdownImageTarget(documentPath: string, source: string): MarkdownImageTarget | null {
  let raw: string | null = null;
  try {
    raw = rawFileSourcePath(source);
    if (raw) return { source, libraryPath: raw, absolutePath: rawFileDiskPath(raw) };
    // An image file of the notebook, named from the note's folder.
    const file = noteRelativeImagePath(documentPath, source);
    if (file) return { source, libraryPath: file, absolutePath: rawFileDiskPath(file) };
    const target = markdownAssetSourceTarget(documentPath, source);
    if (!target) return null;
    const notebook = splitFilePath(target.documentPath).notebook;
    return { source, libraryPath: `${notebook}/${target.assetPath}`, absolutePath: markdownAssetPath(notebook, target.assetPath).targetPath };
  } catch {
    // A library address that names no user path (an image kept in `_assets`) is still read: the unused-image scan counts it.
    return { source, libraryPath: raw, absolutePath: null };
  }
}

/**
 * Files in a notebook's `_assets` that no saved note embeds and that are not
 * in an existing note's own folders (where unsaved uploads and a note's
 * Python code live): what cleanupMarkdownImageAssets would consider unused,
 * reported instead of removed. An embedded page's bundle (`…@html`,
 * lib/html-embeds.ts) is one unit, found by its folder whatever its layout or
 * entry page: it is listed once, as the folder's path, and its files (a `.py`
 * among them) are never listed one by one. A bundle in a folder an existing
 * note owns is an unsaved drop until HTML_EMBED_PRUNE_GRACE_MS has passed.
 * Null when the notes could not all be read.
 */
export async function unreferencedMarkdownAssets(notebook: string, scan?: { documents: MarkdownDocument[]; complete: boolean }, options: { now?: number } = {}) {
  const { documents, complete } = scan ?? await readMarkdownAssetDocuments(notebook);
  if (!complete) return null;
  const now = options.now ?? Date.now();
  const referenced = new Set<string>();
  const owned: { prefix: string }[] = [];
  for (const document of documents) {
    // One extraction for every address form, shared with the cleanup that prunes.
    for (const key of notebookAssetReferenceKeys(notebook, document.documentPath, document.content)) referenced.add(key);
    for (const prefix of ownedPrefixes(document.documentPath)) owned.push({ prefix });
  }
  const unused: string[] = [];
  // A shown page's bundle (lib/html-embeds.ts) is in use as a whole: its scripts and styles are named by the page, not by a note.
  const shownBundles = new Set([...referenced].map((key) => htmlEmbedBundleFolder(key)).filter((folder): folder is string => folder !== null));
  const root = path.join(notebookPath(notebook), MARKDOWN_ASSETS_DIR);
  const sameFolder = sameFolderOnDisk(notebook);
  const walk = async (directory: string, relative: string) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const assetPath = `${relative}/${entry.name}`;
      if (entry.isDirectory() && isHtmlEmbedFolderName(entry.name)) {
        const state = await htmlEmbedBundleState(path.join(directory, entry.name));
        if (!state.files || shownBundles.has(assetPathKey(assetPath))) continue;
        if (isRecentBundle(state, now) && await isInOwnedFolder(assetPath, owned, sameFolder)) continue;
        unused.push(`${notebook}/${assetPath}`);
      } else if (entry.isDirectory()) await walk(path.join(directory, entry.name), assetPath);
      else if (entry.isFile() && !JUNK_FILES.has(entry.name)) {
        if (!referenced.has(assetPathKey(assetPath)) && !(await isInOwnedFolder(assetPath, owned, sameFolder))) unused.push(`${notebook}/${assetPath}`);
      }
    }
  };
  await walk(root, MARKDOWN_ASSETS_DIR);
  return unused.sort();
}

/**
 * How long a bundle that no saved note shows is kept before it is pruned or
 * reported as abandoned. A save made from an older draft (another window, a
 * request already in flight, a device whose copy has the bundle before the
 * note's edit) sees a brand-new bundle as unused; the note that embeds it is
 * saved a moment later. A day is far longer than any of those, and short
 * enough that an abandoned drop does not linger.
 */
export const HTML_EMBED_PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * What the disk says about a bundle folder: how many files it holds (system
 * junk aside), how many are pages, and when it last changed on this computer.
 * The newest of each entry's mtime and ctime is used: mtime alone is whatever
 * a sync client or an unzip carried over (often an old date), while ctime is
 * when the entry arrived here, which no tool sets. Both are on the disk, so
 * the grace survives a restart without a marker file. `newest` is Infinity
 * when the folder could not be read in full: never old enough to prune.
 */
export async function htmlEmbedBundleState(folder: string): Promise<{ files: number; pages: number; newest: number }> {
  const state = { files: 0, pages: 0, newest: 0 };
  const touch = (info: { mtimeMs: number; ctimeMs: number }) => { state.newest = Math.max(state.newest, info.mtimeMs, info.ctimeMs); };
  const visit = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) { touch(await lstat(target)); await visit(target); continue; }
      if (JUNK_FILES.has(entry.name)) continue;
      touch(await lstat(target));
      state.files += 1;
      if (isHtmlFileName(entry.name)) state.pages += 1;
    }
  };
  try { touch(await lstat(folder)); await visit(folder); } catch { state.newest = Number.POSITIVE_INFINITY; }
  return state;
}

function isRecentBundle(state: { newest: number }, now: number) {
  return now - state.newest < HTML_EMBED_PRUNE_GRACE_MS;
}

/** The bundle folder (as an assetPathKey `notebook/_assets/…@html`) a library path is, or is inside; null when it is in none. */
function libraryBundleKey(libraryPath: string) {
  const [notebook, ...rest] = assetPathKey(libraryPath).split("/");
  const last = rest.at(-1) ?? "";
  if (isHtmlEmbedFolderName(last) && rest[0] === MARKDOWN_ASSETS_DIR) return [notebook, ...rest].join("/");
  const bundle = htmlEmbedBundleFolder(rest.join("/"));
  return bundle ? `${notebook}/${bundle}` : null;
}

/**
 * Whether a library path (`notebook/_assets/…`: a file, or a bundle folder)
 * is shown by an address in `embeds` (rawEmbedsInOtherNotebooks, as assetPathKey
 * keys). A bundle is one unit: it is shown when any of its files is.
 */
export function isShownByAddress(embeds: ReadonlySet<string>, libraryPath: string) {
  if (embeds.has(assetPathKey(libraryPath))) return true;
  const bundle = libraryBundleKey(libraryPath);
  return bundle !== null && [...embeds].some((embedded) => embedded === bundle || embedded.startsWith(`${bundle}/`));
}

/** Whether an unused-asset path `unreferencedMarkdownAssets` returned is a whole bundle folder. */
export function isHtmlEmbedBundlePath(libraryPath: string) {
  return isHtmlEmbedFolderName(libraryPath.slice(libraryPath.lastIndexOf("/") + 1));
}

/**
 * Bundles (folder paths, `notebook/_assets/…@html`) that notes of `notebook`
 * show, by any member, with no entry page left in them: the page the note
 * names is missing from a folder that still holds other files (the Images
 * check says a note shows a missing image only when that one file is gone).
 */
export async function htmlEmbedBundlesWithoutPage(notebook: string, documents: MarkdownDocument[]) {
  const found = new Set<string>();
  const seen = new Set<string>();
  for (const document of documents) {
    for (const asset of exactAssetReferences(notebook, document)) {
      const bundle = htmlEmbedBundleFolder(asset);
      if (!bundle || seen.has(bundle)) continue;
      seen.add(bundle);
      // As spelled on the disk: the reference's own spelling may differ in case (a case-sensitive disk has no folder by that name).
      const actual = await assetSpellingOnDisk(notebook, bundle);
      if (!actual) continue;
      const state = await htmlEmbedBundleState(path.dirname(markdownAssetPath(notebook, `${actual}/placeholder`).targetPath));
      if (state.files && !state.pages) found.add(`${notebook}/${actual}`);
    }
  }
  return [...found].sort();
}

/** The asset paths (as spelled in the note, decoded) a note shows in `notebook`'s `_assets`, by any address form. */
function exactAssetReferences(notebook: string, document: MarkdownDocument) {
  const found = new Set(referencedMarkdownAssetPaths(document.documentPath, document.content));
  for (const raw of referencedRawFilePaths(document.content)) {
    const [owner, ...rest] = raw.split("/");
    if (foldedFileName(owner) === foldedFileName(notebook) && rest[0] === MARKDOWN_ASSETS_DIR && rest.length > 1) found.add(rest.join("/"));
  }
  return found;
}

/**
 * An asset path as it is spelled on the disk, when the disk has an entry for
 * it under the round's name rule (case, Unicode form) even if not under the
 * exact spelling asked for; null when nothing is there. Equal to `assetPath`
 * when it is spelled exactly.
 */
export async function assetSpellingOnDisk(notebook: string, assetPath: string): Promise<string | null> {
  let directory = notebookPath(notebook);
  const actual: string[] = [];
  for (const part of assetPath.split("/")) {
    const names = await readdir(directory).catch(() => null);
    if (!names) return null;
    const hit = names.includes(part) ? part : names.find((name) => foldedFileName(name) === foldedFileName(part));
    if (hit === undefined) return null;
    actual.push(hit);
    directory = path.join(directory, hit);
  }
  return actual.join("/");
}

async function isFileOnDisk(notebook: string, assetPath: string) {
  try { return (await lstat(markdownAssetPath(notebook, assetPath).targetPath)).isFile(); } catch { return false; }
}

/** The HTML pages of a bundle as paths in it, depth first. */
async function bundlePages(folder: string, relative = ""): Promise<string[]> {
  const pages: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) pages.push(...await bundlePages(path.join(folder, entry.name), name));
    else if (entry.isFile() && isHtmlFileName(entry.name)) pages.push(name);
  }
  return pages;
}

/**
 * Where a page a note shows (`assetPath` in `notebook`'s `_assets`) is, when it
 * is not at that exact path but is plainly the same page: `case` (the file is
 * there spelled differently: a rename in letter case, or a sync that changed it),
 * or `moved` (in its bundle but at another path, or in a sibling bundle of the
 * same note folder holding the same relative path: the bundle was renamed).
 * Only a single candidate is offered; null when there is none or it is ambiguous.
 * `shown` keeps sibling bundles that a note shows (as assetPathKey keys) from being
 * taken for this one.
 */
export async function htmlEmbedPageCandidate(notebook: string, assetPath: string, shown: ReadonlySet<string> = new Set()): Promise<{ assetPath: string; kind: "case" | "moved" } | null> {
  const present = await assetSpellingOnDisk(notebook, assetPath);
  if (present !== null) return present !== assetPath && await isFileOnDisk(notebook, present) ? { assetPath: present, kind: "case" } : null;
  const bundle = htmlEmbedBundleFolder(assetPath);
  if (!bundle) return null;
  const relative = assetPath.slice(bundle.length + 1);
  const bundleActual = await assetSpellingOnDisk(notebook, bundle);
  if (bundleActual) {
    const pages = await bundlePages(path.dirname(markdownAssetPath(notebook, `${bundleActual}/placeholder`).targetPath));
    const name = foldedFileName(relative.slice(relative.lastIndexOf("/") + 1));
    const same = pages.filter((page) => foldedFileName(page.slice(page.lastIndexOf("/") + 1)) === name);
    const pick = same.length === 1 ? same[0] : !same.length && pages.length === 1 ? pages[0] : null;
    return pick ? { assetPath: `${bundleActual}/${pick}`, kind: "moved" } : null;
  }
  const parent = await assetSpellingOnDisk(notebook, bundle.split("/").slice(0, -1).join("/"));
  if (!parent) return null;
  const matches: string[] = [];
  for (const entry of await readdir(path.dirname(markdownAssetPath(notebook, `${parent}/placeholder`).targetPath), { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !isHtmlEmbedFolderName(entry.name)) continue;
    const sibling = `${parent}/${entry.name}`;
    const siblingKey = `${assetPathKey(sibling)}/`;
    if ([...shown].some((key) => key.startsWith(siblingKey))) continue;
    const there = await assetSpellingOnDisk(notebook, `${sibling}/${relative}`);
    if (there && await isFileOnDisk(notebook, there)) matches.push(there);
  }
  return matches.length === 1 ? { assetPath: matches[0], kind: "moved" } : null;
}

const CONFLICT_SUFFIX = /^(?: \(\d+\)| \([^)]*conflict[^)]*\)| conflicted copy[^.]*|-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*)$/i;
// A device suffix (`-DESKTOP-4F2`, `-MACBOOK`) is capitals only: a lower-case `-final` is a name.
const isConflictSuffix = (suffix: string) => /^-/.test(suffix) ? /^-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/.test(suffix) : CONFLICT_SUFFIX.test(suffix);

/**
 * Copies a sync service made of a bundle's entries: `chart (1).html`,
 * `chart-DESKTOP.html` inside a bundle with `chart.html` beside it, or a folder
 * `chart@html (1)` beside `chart@html`. Library paths, sorted. Only a name whose
 * original is there is reported.
 */
export async function htmlEmbedConflictCopies(notebook: string): Promise<string[]> {
  const found: string[] = [];
  let remaining = 20_000;
  const stem = (name: string, directory: boolean) => {
    const dot = directory ? -1 : name.lastIndexOf(".");
    return dot > 0 ? [name.slice(0, dot), name.slice(dot)] as const : [name, ""] as const;
  };
  const walk = async (directory: string, relative: string, inBundle: boolean) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.map((entry) => foldedFileName(entry.name)));
    for (const entry of entries) {
      if (--remaining < 0) return;
      const assetPath = `${relative}/${entry.name}`;
      const isBundle = entry.isDirectory() && isHtmlEmbedFolderName(entry.name);
      // Beside a bundle: `name@html (1)`; inside one: any entry with a conflict suffix whose original is a neighbour.
      const copyOfBundle = entry.isDirectory() && !isBundle && /@html/.test(entry.name) && (() => {
        const at = entry.name.indexOf("@html") + "@html".length;
        return isConflictSuffix(entry.name.slice(at)) && names.has(foldedFileName(entry.name.slice(0, at)));
      })();
      let copy = copyOfBundle;
      if (!copy && inBundle) {
        const [base, extension] = stem(entry.name, entry.isDirectory());
        for (let at = base.length - 1; at > 0 && !copy; at -= 1) {
          if (isConflictSuffix(base.slice(at)) && names.has(foldedFileName(base.slice(0, at) + extension))) copy = true;
        }
      }
      if (copy) found.push(`${notebook}/${assetPath}`);
      if (entry.isDirectory() && !copyOfBundle) await walk(path.join(directory, entry.name), assetPath, inBundle || isBundle);
    }
  };
  await walk(path.join(notebookPath(notebook), MARKDOWN_ASSETS_DIR), MARKDOWN_ASSETS_DIR, false);
  return found.sort();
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
 * The library paths a note embeds other than as its own `_assets` image:
 * `/api/files/raw/...`, an image file of the notebook named from the note's
 * folder (`figures/a.png`), and `/api/markdown-assets/raw?document=` naming
 * a note of another notebook (the way a note keeps showing an image that
 * stayed behind when it moved there).
 */
function libraryAddressedPaths(documentPath: string, markdown: string) {
  const paths = new Set(referencedRawFilePaths(markdown));
  // One pass over the note's images: this runs for every note when a scan looks for embeds.
  for (const source of markdownImageSources(markdown)) {
    const file = noteRelativeImagePath(documentPath, source);
    if (file) { paths.add(file); continue; }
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
export function notebookAssetReferenceKeys(notebook: string, documentPath: string, markdown: string) {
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
export async function rawEmbedsInOtherNotebooks(notebook: string, { includeOwn = false, excludeDocumentPath }: { includeOwn?: boolean; excludeDocumentPath?: string } = {}) {
  if (offlineLinkedFolderNames().length) return null;
  const embeds = new Set<string>();
  for (const other of await libraryNotebookNames()) {
    if (other === notebook && !includeOwn) continue;
    const { documents, complete } = await readMarkdownAssetDocuments(other).catch(() => ({ documents: [] as MarkdownDocument[], complete: false }));
    if (!complete) return null;
    for (const document of documents) {
      // The note being edited is judged by its next text, not its saved copy.
      if (other === notebook && excludeDocumentPath !== undefined && document.documentPath === excludeDocumentPath) continue;
      for (const raw of libraryAddressedPaths(document.documentPath, document.content)) embeds.add(assetPathKey(raw));
    }
  }
  return embeds;
}

export type AssetCleanupOptions = {
  /**
   * Default true: a bundle (…@html) no saved note shows is still kept while it
   * is newer than HTML_EMBED_PRUNE_GRACE_MS (see there), because the save or
   * scan that finds it unused may be older than the note that embeds it. Pass
   * false from an explicit removal (the note itself deleted, a migration that
   * just moved the referencing notes): the bundle goes now.
   */
  keepRecentBundles?: boolean;
  /** For tests: the clock the grace is measured against. */
  now?: number;
};

/**
 * How long a pruned bundle stays in the notebook's retired area
 * (`.libera/retired-html-embeds/`) before it is deleted for good. The editor's
 * Undo history and an older draft can bring back a note that embeds it; a month
 * is longer than any session or sync delay, and short enough that disk space
 * comes back.
 */
export const HTML_EMBED_RETIRED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

type RetiredBundle = { directory: string; assetPath: string; retiredAt: number };

const retiredRoot = (notebook: string) => path.join(notebookSystemDirectoryPath(notebook), RETIRED_HTML_EMBEDS_DIR);

/** The bundles in the notebook's retired area, newest first. An entry whose record is missing or unreadable gets its folder's time and no address (never restored, purged with the rest). */
async function readRetiredBundles(notebook: string): Promise<RetiredBundle[]> {
  const root = retiredRoot(notebook);
  const found: RetiredBundle[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    try {
      const record = JSON.parse(await readFile(path.join(directory, "record.json"), "utf8")) as { assetPath?: unknown; retiredAt?: unknown };
      if (typeof record.assetPath === "string" && typeof record.retiredAt === "number") { found.push({ directory, assetPath: record.assetPath, retiredAt: record.retiredAt }); continue; }
    } catch { /* A record not written (yet) or damaged: below. */ }
    found.push({ directory, assetPath: "", retiredAt: (await stat(directory).catch(() => null))?.mtimeMs ?? 0 });
  }
  return found.sort((a, b) => b.retiredAt - a.retiredAt);
}

/**
 * Moves a bundle folder to the retired area instead of deleting it. The record
 * is written first, so a crash leaves a recoverable entry, never a folder
 * nobody can place. False when the folder could not be moved (another volume,
 * permissions): it is then left where it is, never deleted.
 */
async function retireBundleFolder(notebook: string, bundle: string, folder: string, now: number) {
  const directory = path.join(retiredRoot(notebook), `${now}-${randomUUID().slice(0, 8)}`);
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "record.json"), JSON.stringify({ assetPath: bundle, retiredAt: now }));
    await rename(folder, path.join(directory, "bundle"));
    return true;
  } catch {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Brings back retired bundles that a saved note shows again (an Undo that
 * restored the embed, a draft saved late), unless a folder with that name has
 * been made since: the newest retired copy of each address is restored. Also
 * deletes retired bundles older than HTML_EMBED_RETIRED_KEEP_MS.
 */
async function restoreAndPurgeRetiredBundles(notebook: string, references: ReadonlySet<string>, now: number) {
  const retired = await readRetiredBundles(notebook);
  if (!retired.length) return;
  const restored = new Set<string>();
  for (const entry of retired) {
    if (now - entry.retiredAt > HTML_EMBED_RETIRED_KEEP_MS) { await rm(entry.directory, { recursive: true, force: true }); continue; }
    if (!entry.assetPath) continue;
    const key = `${assetPathKey(entry.assetPath)}/`;
    if (restored.has(key) || ![...references].some((reference) => reference.startsWith(key))) continue;
    try {
      const folder = path.dirname(markdownAssetPath(notebook, `${entry.assetPath}/placeholder`).targetPath);
      if (await pathExists(folder)) continue;
      await mkdir(path.dirname(folder), { recursive: true });
      await rename(path.join(entry.directory, "bundle"), folder);
      restored.add(key);
      await rm(entry.directory, { recursive: true, force: true });
    } catch { /* Left retired: nothing is lost, a later save tries again. */ }
  }
}

/** One bundle prune or restore at a time per notebook, so a restore never meets a retire of the same folder. */
const bundleTurns = new Map<string, Promise<unknown>>();
async function withBundleTurn<T>(notebook: string, work: () => Promise<T>): Promise<T> {
  const key = foldedFileName(notebook);
  const before = bundleTurns.get(key) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(work);
  bundleTurns.set(key, mine);
  try { return await mine; } finally { if (bundleTurns.get(key) === mine) bundleTurns.delete(key); }
}

/** Remove only affected assets, keeping every image referenced by another saved note. */
export function cleanupMarkdownImageAssets(notebook: string, previous: MarkdownDocument[], overrides: MarkdownDocument[] = [], options: AssetCleanupOptions = {}) {
  return withBundleTurn(notebook, () => cleanupMarkdownImageAssetsNow(notebook, previous, overrides, options));
}

async function cleanupMarkdownImageAssetsNow(notebook: string, previous: MarkdownDocument[], overrides: MarkdownDocument[], options: AssetCleanupOptions) {
  const keepRecentBundles = options.keepRecentBundles ?? true;
  const now = options.now ?? Date.now();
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
  // A note that shows a bundle retired earlier (an Undo, a late draft) has it back; old retired bundles are purged.
  await restoreAndPurgeRetiredBundles(notebook, references, now);
  const candidates = new Set<string>();
  // Bundle folders (asset paths), each one unit.
  const bundleCandidates = new Set<string>();
  const directories = new Set<string>();
  for (const document of previous) {
    const named = new Set(referencedMarkdownAssetPaths(document.documentPath, document.content));
    // An address `/api/files/raw/<this notebook>/_assets/…` is as much a reference to an upload as a relative one: it seeds removal too.
    for (const raw of referencedRawFilePaths(document.content)) {
      const [owner, ...rest] = raw.split("/");
      if (foldedFileName(owner) === foldedFileName(notebook) && rest[0] === MARKDOWN_ASSETS_DIR && rest.length > 1) named.add(rest.join("/"));
    }
    for (const asset of named) {
      const bundle = htmlEmbedBundleFolder(asset);
      if (bundle) bundleCandidates.add(bundle);
      else candidates.add(asset);
    }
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
        // An embedded page's bundle (lib/html-embeds.ts) is the note's own,
        // like its images: one candidate as a whole, found by its folder
        // (whatever its pages), and kept while any of its files is shown.
        if (entry.isDirectory() && isHtmlEmbedFolderName(entry.name)) {
          bundleCandidates.add(`${prefix}/${entry.name}`);
          continue;
        }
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
  const bundleInUse = (bundle: string, keys: ReadonlySet<string>, prefix = "") => {
    const key = `${assetPathKey(`${prefix}${bundle}`)}/`;
    return [...keys].some((reference) => reference.startsWith(key));
  };
  const unusedBundles = [...bundleCandidates].filter((bundle) => !bundleInUse(bundle, references));
  let embeddedElsewhere = new Set<string>();
  if (pruned.length || unusedBundles.length) {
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
  // A bundle goes whole, once no note shows any file of it (a page, a script, its data), here or by address in another notebook.
  for (const bundle of unusedBundles) {
    if (bundleInUse(bundle, embeddedElsewhere, `${notebook}/`)) continue;
    const folder = path.dirname(markdownAssetPath(notebook, `${bundle}/placeholder`).targetPath);
    if (!(await pathExists(folder))) continue;
    // Brand new: the note that embeds it may be saved a moment later (see HTML_EMBED_PRUNE_GRACE_MS).
    if (keepRecentBundles && isRecentBundle(await htmlEmbedBundleState(folder), now)) continue;
    // Looked at again right before the delete: a note saved while this ran (or this caller's own text) may show it now.
    const latest = await readMarkdownAssetDocuments(notebook);
    if (!latest.complete) return false;
    const current = new Set<string>();
    for (const document of [...latest.documents, ...overrides]) {
      for (const key of notebookAssetReferenceKeys(notebook, document.documentPath, document.content)) current.add(key);
    }
    if (bundleInUse(bundle, current)) continue;
    // A prune on save is recoverable: the bundle is retired, and a later save that shows it again brings it back. An explicit removal is immediate.
    if (keepRecentBundles) { if (!(await retireBundleFolder(notebook, bundle, folder, now))) continue; }
    else await rm(folder, { recursive: true, force: true });
    directories.add(path.dirname(folder));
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
  /** The HTML bundles copied so far, by source bundle (one copy per bundle, however many pages or notes embed it). */
  bundles?: HtmlBundleCache;
  /** Called with a bundle's inventory once its destination folder exists and before any file is written (also for a bundle another note of the batch copied and this one reuses). */
  onBundle?: (record: HtmlBundleRecord) => Promise<void>;
};

/** The HTML pages of an owned bundle folder, as paths in it (hidden and junk entries left out, as the bundle copy does). */
async function ownedBundlePages(directory: string, relative: string): Promise<string[]> {
  const pages: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith(".")) continue;
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) pages.push(...await ownedBundlePages(path.join(directory, entry.name), name));
    else if (entry.isFile() && isHtmlFileName(entry.name)) pages.push(name);
  }
  return pages;
}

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
    // Sanitized note names can collide (`A/doc.md`, `B/doc.md` share `_assets/doc`): when another note
    // could own the folder, only what this note references is copied (same guard as the cleanup).
    const siblings = await readMarkdownAssetDocuments(splitFilePath(from).notebook).catch(() => null);
    for (const prefix of ownedPrefixes(from)) {
      const ambiguous = !siblings?.complete || siblings.documents.some((other) => other.documentPath !== from &&
        [...ownedPrefixes(other.documentPath)].some((owned) => assetPathKey(owned) === assetPathKey(prefix)));
      if (ambiguous) continue;
      const directory = path.dirname(markdownAssetPath(splitFilePath(from).notebook, `${prefix}/placeholder`).targetPath);
      if (!(await pathExists(directory))) continue;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isFile()) sources.add(`${prefix}/${entry.name}`);
        // An embedded page's bundle the note owns moves with it as one unit, also when no saved text embeds it yet (a draft's drop).
        // Every page of it is a source, so a draft that embeds any of them follows.
        else if (entry.isDirectory() && isHtmlEmbedFolderName(entry.name)) {
          for (const page of await ownedBundlePages(path.join(directory, entry.name), "")) sources.add(htmlEmbedMarkdownPath(`${prefix}/${entry.name}/${page}`));
        }
      }
    }
    // Figures the note's Python made at an earlier note path (a rename left them where they were; the code lists them as its own):
    // they move too, into the copy's own figure folder, instead of staying behind once the source is pruned.
    const history = await readFile(pythonSidecarFile(from).absolutePath, "utf8").then(previousPythonFigureSources, () => []);
    for (const entry of history) {
      try {
        const target = markdownAssetSourceTarget(from, entry);
        if (target && await pathExists(markdownAssetPath(splitFilePath(target.documentPath).notebook, target.assetPath).targetPath)) sources.add(entry);
      } catch { /* An address that names nothing is not carried. */ }
    }
  }
  // Embedded pages' bundles copied so far (lib/html-embeds.ts), removed as wholes on a rollback.
  const createdFolders: string[] = [];
  const bundleCache: HtmlBundleCache = batch?.bundles ?? new Map();
  const discard = async () => {
    for (const target of created) await rm(target, { force: true });
    for (const folder of createdFolders) await rm(folder, { recursive: true, force: true });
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
      // An image file of the notebook named from the note's folder: named from the note's new folder
      // while both are in one notebook (following the image when it moves in the same batch);
      // otherwise copied into the destination's `_assets` below, as a library address is.
      const file = noteRelativeImagePath(from, source);
      if (file) {
        const followed = batch?.moved.get(file) ?? file;
        const relative = noteRelativeImageSource(to, followed);
        if (relative !== null) { if (relative + suffix !== source) imageSources[source] = relative + suffix; continue; }
        if (followed !== file) { imageSources[source] = rawFileUrl(followed) + suffix; continue; }
      }
      // An embedded page brings its whole bundle (its scripts, styles and data).
      if (isHtmlEmbedSource(source)) {
        let address: string;
        try {
          const { copyHtmlEmbedForNote } = await import("@/lib/storage/html-embeds");
          // One copy per source bundle: the cache is keyed by it, and each page of it gets its own path in the copy.
          address = await copyHtmlEmbedForNote(from, source, to, {
            onCreated: async (file) => { await batch?.onCreated?.(file); },
            onBundle: async (record) => { await batch?.onBundle?.(record); },
          }, createdFolders, bundleCache);
        } catch (error) {
          // A page that is already missing before the copy stays linked to where it was (its own namespace, as a missing
          // image does), so it can't bind to an unrelated file of the destination; the note itself still moves.
          // A copy that failed part way is not that: it removed its partial bundle and fails the copy (409).
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            if (!rawPath) {
              const target = markdownAssetSourceTarget(from, source);
              const hash = /#.*$/.exec(source)?.[0] ?? "";
              if (target) imageSources[source] = `/api/markdown-assets/raw?document=${encodeURIComponent(target.documentPath)}&asset=${encodeURIComponent(htmlEmbedMarkdownPath(target.assetPath))}${hash}`;
            }
            continue;
          }
          if (error instanceof StorageError && error.status < 409) continue;
          throw error;
        }
        imageSources[source] = address + suffix;
        continue;
      }
      let asset;
      try { asset = await getMarkdownImageAssetBySource(from, source, { authoritative: true }); }
      catch (error) {
        if (error instanceof URIError) continue;
        // An already missing image must not prevent moving the note itself.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          // A missing notebook file stays named where it was, by its library address.
          if (file) { imageSources[source] = rawFileUrl(file) + suffix; continue; }
          const target = markdownAssetSourceTarget(from, source);
          // Keep its original namespace so an unrelated destination image at
          // the same relative path cannot silently replace the missing image.
          if (target) imageSources[source] = `/api/markdown-assets/raw?document=${encodeURIComponent(target.documentPath)}&asset=${encodeURIComponent(htmlEmbedMarkdownPath(target.assetPath))}${suffix}`;
          continue;
        }
        // A host that cannot answer (409 and up) is not a missing image: the copy waits rather than leave a stale or absent one.
        if (error instanceof StorageError && error.status < 409) continue;
        throw error;
      }
      const target = file ? null : markdownAssetSourceTarget(from, source);
      const key = source.startsWith("/api/files/raw/") || file ? `raw:${asset.assetPath}`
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

  const file = noteRelativeImagePath(documentPath, source);
  if (file) return getNotebookImageFile(file, read);

  return getMarkdownImageAsset(documentPath, markdownAssetSourceTarget(documentPath, source)?.assetPath ?? source, read);
}

/**
 * An image file of the notebook a note names from its folder
 * (markdown-image-sources.ts noteRelativeImagePath), as the asset route
 * serves it. `assetPath` is its library path.
 */
export async function getNotebookImageFile(libraryPath: string, read: MarkdownAssetRead = {}) {
  await ensureAdminRoot();
  const { notebook, name, pathParts } = splitFilePath(libraryPath);
  assertImageFileName(name);
  return {
    body: await readAssetBytes(libraryPath, filePathFromParts(notebook, pathParts), read),
    contentType: getContentType(name, "image"),
    assetPath: libraryPath,
    fileName: name,
  };
}

export async function pruneUnusedMarkdownImageAssets(
  documentPath: string,
  markdown: string,
  previousMarkdown = markdown,
  options: AssetCleanupOptions = {},
) {
  await ensureAdminRoot();
  const { notebook, name, pathParts } = splitFilePath(documentPath);
  assertMarkdownFileName(name);
  assertNotSharedItem(notebook, [MARKDOWN_ASSETS_DIR]);
  await stat(filePathFromParts(notebook, pathParts));

  await cleanupMarkdownImageAssets(notebook, [{ documentPath, content: previousMarkdown }], [{ documentPath, content: markdown }], options);
}

export async function deleteMarkdownImageSource({
  documentPath,
  imageSource,
  nextMarkdown,
  keepRecentBundles = true,
  now,
}: {
  documentPath: string;
  imageSource: string;
  nextMarkdown?: string;
} & AssetCleanupOptions) {
  await ensureAdminRoot();

  const source = imageSource.trim();

  if (!source || parseDataImageSource(source) || /^[a-z][a-z0-9+.-]*:/i.test(source)) {
    return { deleted: false };
  }

  const rawPath = rawFileSourcePath(source);

  if (rawPath) {
    // A page's bundle is one unit however it is addressed: the whole bundle, with the reference check of a relative address.
    const [rawNotebook, ...rawRest] = rawPath.split("/");
    if (rawRest[0] === MARKDOWN_ASSETS_DIR && htmlEmbedBundleFolder(rawRest.join("/"))) {
      const normalized = markdownAssetPath(rawNotebook, rawRest.join("/")).normalized;
      assertNotSharedItem(rawNotebook, normalized.split("/"));
      return removeBundleOf({ documentPath, notebook: rawNotebook, assetPath: normalized, nextMarkdown, keepRecentBundles, now });
    }
    // Only a note's own image (in a notebook's `_assets`) goes with the image: a
    // notebook file the note showed by its address is the user's file, and stays.
    if (rawRest[0] !== MARKDOWN_ASSETS_DIR) return { deleted: false };
    const normalized = markdownAssetPath(rawNotebook, rawRest.join("/")).normalized;
    if (nextMarkdown && notebookAssetReferenceKeys(rawNotebook, documentPath, nextMarkdown).has(assetPathKey(normalized))) {
      return { deleted: false };
    }
    assertNotSharedItem(rawNotebook, normalized.split("/"));
    // Any note of any notebook may show it, by any address: kept unless none does (and every note could be read).
    if (await libraryPathInUseByNotes(`${rawNotebook}/${normalized}`, [documentPath]) !== false) return { deleted: false };
    const asset = markdownAssetPath(rawNotebook, normalized);
    await rm(asset.targetPath, { force: true });
    await removeEmptyAssetParents(rawNotebook, path.dirname(asset.targetPath));
    return { deleted: true };
  }

  // An image file of the notebook named from the note's folder is the user's file, never the image's to delete.
  if (noteRelativeImagePath(documentPath, source)) return { deleted: false };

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
  if (htmlEmbedBundleFolder(asset.normalized)) return removeBundleOf({ documentPath, notebook, assetPath: asset.normalized, nextMarkdown, keepRecentBundles, now });
  const scan = await readMarkdownAssetDocuments(notebook);
  if (!scan.complete || scan.documents.some((document) => document.documentPath !== documentPath &&
    [...referencedMarkdownAssetPaths(document.documentPath, document.content)].some((reference) => reference.toLowerCase() === asset.normalized.toLowerCase()))) {
    return { deleted: false };
  }
  // A note of another notebook may show it by its address (a moved note's image does), as the save-time cleanup checks too.
  const elsewhere = await rawEmbedsInOtherNotebooks(notebook);
  if (!elsewhere || isShownByAddress(elsewhere, `${notebook}/${asset.normalized}`)) return { deleted: false };

  await rm(asset.targetPath, { force: true });
  await removeEmptyAssetParents(notebook, path.dirname(asset.targetPath));

  return { deleted: true };
}

/**
 * Whether any note of any local notebook shows or links to a library path
 * (`notebook/…`), other than the notes in `except`. A file inside an embedded
 * page's bundle counts as used when any file of that bundle is. Null when the
 * notes could not all be read (a notebook that is cut or offline): not "unused".
 */
export async function libraryPathInUseByNotes(libraryPath: string, except: readonly string[] = []): Promise<boolean | null> {
  if (offlineLinkedFolderNames().length) return null;
  const key = assetPathKey(libraryPath);
  const bundle = libraryBundleKey(libraryPath);
  const matches = (candidate: string) => {
    const other = assetPathKey(candidate);
    return other === key || (bundle !== null && (other === bundle || other.startsWith(`${bundle}/`)));
  };
  for (const notebook of await libraryNotebookNames()) {
    const { documents, complete } = await readMarkdownAssetDocuments(notebook).catch(() => ({ documents: [] as MarkdownDocument[], complete: false }));
    if (!complete) return null;
    for (const document of documents) {
      if (except.includes(document.documentPath)) continue;
      for (const asset of referencedMarkdownAssetPaths(document.documentPath, document.content)) if (matches(`${notebook}/${asset}`)) return true;
      for (const address of libraryAddressedPaths(document.documentPath, document.content)) if (matches(address)) return true;
      for (const occurrence of markdownPathOccurrences(document.content)) {
        if (occurrence.kind !== "link" && occurrence.kind !== "html-link") continue;
        let candidates: string[] = [];
        try { candidates = linkCandidates(occurrence.value, document.documentPath); } catch { /* A link that can't be read points nowhere. */ }
        // A link written as the file route's address names its library path too.
        try { const raw = rawFileSourcePath(occurrence.value); if (raw) candidates.push(raw); } catch { /* Not an address. */ }
        if (candidates.some(matches)) return true;
      }
    }
  }
  return false;
}

/**
 * Removes a file an agent run created (Undo of the run, or rejecting its
 * review), unless a note shows or links to it by now (`in-use`: it stays). A
 * note it created goes through the note's own lifecycle: its side files, Python
 * code and ink, and the images and bundles only it showed.
 */
export async function removeAgentCreatedFile(libraryPath: string, absolutePath: string, content: string | null): Promise<"removed" | "in-use"> {
  const isNote = /\.(md|markdown)$/i.test(libraryPath);
  if (!isNote && await libraryPathInUseByNotes(libraryPath) !== false) return "in-use";
  await rm(absolutePath, { force: true });
  try {
    // A file inside a notebook's `_assets` is no user path (it has no side files); anything else may.
    const { notebook, pathParts, name } = splitFilePath(libraryPath);
    const { removeFileSidecars } = await import("@/lib/storage/sidecars");
    const { getFileType } = await import("@/lib/storage/file-types");
    const fileType = getFileType(name);
    // A file of no known type has no side files.
    if (fileType) await removeFileSidecars(notebook, pathParts, fileType);
    if (isNote) await cleanupMarkdownImageAssets(notebook, [{ documentPath: libraryPath, content: content ?? "" }], [], { keepRecentBundles: false });
  } catch { /* Nothing more to remove, or not a user path. */ }
  return "removed";
}

/**
 * Removes the bundle a file at `assetPath` is in (a delete from the editor,
 * whatever address named the file): kept when any note, or any address in
 * another notebook, shows any file of it; retired (recoverable) unless
 * `keepRecentBundles` is false, and kept while brand new when it is true.
 */
async function removeBundleOf({ documentPath, notebook, assetPath, nextMarkdown, keepRecentBundles = true, now }: { documentPath: string; notebook: string; assetPath: string; nextMarkdown?: string } & AssetCleanupOptions) {
  const bundle = htmlEmbedBundleFolder(assetPath)!;
  return withBundleTurn(notebook, async () => {
    const own = notebookAssetReferenceKeys(notebook, documentPath, nextMarkdown ?? "");
    const scan = await readMarkdownAssetDocuments(notebook);
    const elsewhere = await rawEmbedsInOtherNotebooks(notebook, { includeOwn: true, excludeDocumentPath: documentPath });
    const key = `${assetPathKey(bundle)}/`;
    const shown = (keys: Iterable<string>) => [...keys].some((reference) => reference.startsWith(key));
    if (!scan.complete || !elsewhere || shown(own) || isShownByAddress(elsewhere, `${notebook}/${assetPath}`) ||
      scan.documents.some((document) => document.documentPath !== documentPath && shown(notebookAssetReferenceKeys(notebook, document.documentPath, document.content)))) return { deleted: false };
    const folder = path.dirname(markdownAssetPath(notebook, `${bundle}/placeholder`).targetPath);
    if (!(await pathExists(folder))) return { deleted: true };
    const at = now ?? Date.now();
    if (keepRecentBundles) {
      if (isRecentBundle(await htmlEmbedBundleState(folder), at)) return { deleted: false };
      if (!(await retireBundleFolder(notebook, bundle, folder, at))) return { deleted: false };
    } else await rm(folder, { recursive: true, force: true });
    await removeEmptyAssetParents(notebook, path.dirname(folder));
    return { deleted: true };
  });
}

function parseDataImageSource(source: string) {
  return /^data:image\/[a-z0-9.+-]+;base64,/i.test(source);
}
