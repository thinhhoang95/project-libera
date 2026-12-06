import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { signPurposeValue, verifyPurposeValue } from "@/lib/auth";
import { assertNotSharedItem, isSharedNotebookPath } from "@/lib/collab/shared-notebook";
import {
  htmlDocumentTitle,
  htmlEmbedAltText,
  htmlEmbedBundleFolder,
  htmlEmbedFolderName,
  htmlEmbedMarkdownPath,
  HTML_EMBED_ORIGIN_MARKER,
  isHtmlEmbedSource,
  isHtmlFileName,
  type HtmlEmbedPayload,
} from "@/lib/html-embeds";
import { rawFileSourcePath } from "@/lib/markdown-image-sources";
import { MARKDOWN_ASSETS_DIR } from "@/lib/storage/constants";
import { StorageError } from "@/lib/storage/errors";
import { foldedFileName } from "@/lib/storage/file-names";
import { assertMarkdownFileName } from "@/lib/storage/file-types";
import { markdownAssetSourceTarget, rawFileDiskPath } from "@/lib/storage/markdown-assets";
import { assertNotMigrating } from "@/lib/storage/migration-fence";
import {
  ensureAdminRoot,
  filePathFromParts,
  markdownAssetPath,
  markdownAssetsDirectoryPathFromParts,
  markdownAssetsPathPrefix,
  notebookPath,
  splitFilePath,
} from "@/lib/storage/paths";

// HTML embeds on disk (lib/html-embeds.ts): a dropped page, with the scripts,
// styles and data dropped with it, is written to its own `…@html` folder in
// the note's assets; a frame showing it gets an address that serves the
// files of that folder alone, signed so it needs no session cookie (a
// sandboxed frame's opaque origin cannot send one).

const MAX_FILES = 500;
const MAX_BYTES = 100 * 1024 * 1024;
/** The largest upload request worth reading: the files' bytes, plus the multipart framing and fields of up to MAX_FILES files. */
export const HTML_EMBED_MAX_REQUEST_BYTES = MAX_BYTES + MAX_FILES * 4096 + 1024 * 1024;
/** The mark a bundle copied out of a shared notebook carries in its root: `{"shared":true,"notebook":"<source notebook>"}`. Not part of the inventory (dotfiles are left out of it). */
export const HTML_EMBED_ORIGIN_FILE = HTML_EMBED_ORIGIN_MARKER;
const TOKEN_PURPOSE = "html-embed";
/**
 * A token lives a few hours; the lookup says when (`expiresAt`) and the frame
 * looks the page up again after that. A token that has expired, or that has
 * no bundle identity (made before tokens were bound to one), is refused with
 * a plain 404: nothing keeps working past its time.
 */
const TOKEN_MAX_AGE_MS = 4 * 60 * 60 * 1000;
const TOKEN_VERSION = 2;
const JUNK_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini", "__MACOSX"]);

export type HtmlEmbedUpload = { file: File; path: string };

/**
 * A refusal the interface words itself: `clientCode` (and `clientParams` for
 * its placeholders) travel in the route's JSON as `code` and `params`, and the
 * client maps them to its translations (components/libera/html-embed-errors.ts).
 * The English message stays for the agent and logs.
 */
export function htmlEmbedError(message: string, status: number, clientCode: string, clientParams?: Record<string, string | number>) {
  return Object.assign(new StorageError(message, status), { clientCode, ...(clientParams ? { clientParams } : {}) });
}

/** The JSON a route answers a failed embed request with: the message, and the stable code and parameters when the refusal has them. */
export function htmlEmbedErrorBody(error: StorageError) {
  const { clientCode, clientParams } = error as { clientCode?: unknown; clientParams?: unknown };
  return { error: error.message, ...(typeof clientCode === "string" ? { code: clientCode } : {}), ...(clientParams && typeof clientParams === "object" ? { params: clientParams } : {}) };
}

/** An untitled note's id has no notebook: it has no assets folder to hold a page. */
function assertSavedNote(documentPath: string) {
  if (!documentPath.includes("/")) throw htmlEmbedError("Save the note before embedding an HTML page.", 400, "htmlEmbedUntitled");
}


/** A dropped file's path inside its bundle, as segments; null for a file left out (system junk, hidden files). */
function uploadPathParts(value: string) {
  const parts = value.replace(/\\/g, "/").split("/").filter((part) => part && part !== ".");
  if (!parts.length) throw new StorageError("A dropped file has no name.");
  for (const part of parts) {
    if (part === ".." || part.includes("\0") || /[\u0000-\u001f]/.test(part)) throw new StorageError("A dropped file's name is not supported.");
    if (JUNK_NAMES.has(part) || part.startsWith(".")) return null;
  }
  return parts;
}

/**
 * The files of one drop, laid out as they will be in the bundle. A dropped
 * folder's own name is left out (it names the bundle instead), so its
 * `index.html` sits at the top. The page is the shallowest `index.html`,
 * else the shallowest HTML file.
 */
export function planHtmlEmbedBundle(uploads: { path: string; size: number }[]) {
  const seen = new Map<string, string>();
  let files: { parts: string[]; index: number }[] = [];
  uploads.forEach((upload, index) => {
    const parts = uploadPathParts(upload.path);
    if (!parts) return;
    const written = parts.join("/");
    const key = written.toLowerCase();
    const earlier = seen.get(key);
    // The same path twice is one file; names that differ only by case would be one file on a case-insensitive disk.
    if (earlier !== undefined) {
      if (earlier === written) return;
      throw htmlEmbedError(`"${earlier}" and "${written}" differ only by letter case, so one would overwrite the other on some systems. Rename one and try again.`, 400, "htmlEmbedCaseClash", { first: earlier, second: written });
    }
    seen.set(key, written);
    files.push({ parts, index });
  });
  let root: string | null = null;
  const first = files[0]?.parts[0];
  if (first && files.every((file) => file.parts.length > 1 && file.parts[0] === first)) {
    root = first;
    files = files.map((file) => ({ ...file, parts: file.parts.slice(1) }));
  }
  const pages = files
    .filter((file) => isHtmlFileName(file.parts.at(-1) ?? ""))
    .sort((a, b) => a.parts.length - b.parts.length
      || Number(!/^index\.html?$/i.test(a.parts.at(-1)!)) - Number(!/^index\.html?$/i.test(b.parts.at(-1)!))
      || a.index - b.index);
  const entry = pages[0];
  if (!entry) throw htmlEmbedError("Choose an HTML page (.html) to embed.", 400, "htmlEmbedNoPage");
  if (files.length > MAX_FILES) throw htmlEmbedError(`An HTML embed can hold up to ${MAX_FILES} files.`, 400, "htmlEmbedTooManyFiles", { limit: MAX_FILES });
  const bytes = files.reduce((sum, file) => sum + uploads[file.index].size, 0);
  if (bytes > MAX_BYTES) throw htmlEmbedError("An HTML embed can hold up to 100 MB.", 413, "htmlEmbedTooLarge", { mb: MAX_BYTES / 1024 / 1024 });
  const stem = root ?? entry.parts.at(-1)!.replace(/\.[^.]+$/, "");
  return { files, entry, stem };
}

/** Make the bundle folder at the first free `name@html`, `name-2@html`, … */
async function createBundleFolder(directory: string, stem: string) {
  await mkdir(directory, { recursive: true });
  for (let attempt = 1; attempt < 1000; attempt++) {
    const name = htmlEmbedFolderName(stem, attempt);
    try {
      await mkdir(path.join(directory, name));
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new StorageError("There is no free name for the HTML embed.", 409);
}

/**
 * Writes a dropped page and its companion files to a new bundle folder in
 * the note's assets, and returns how the note embeds it. Not for shared
 * notebooks: their assets are shared blobs, written through the host.
 */
export async function writeMarkdownHtmlEmbed(documentPath: string, uploads: HtmlEmbedUpload[]): Promise<HtmlEmbedPayload> {
  assertSavedNote(documentPath);
  await assertNotMigrating(documentPath);
  await ensureAdminRoot();
  const { notebook, name, pathParts } = splitFilePath(documentPath);
  assertMarkdownFileName(name);
  if (isSharedNotebookPath(documentPath)) throw htmlEmbedError("HTML pages can't be embedded in a shared notebook yet.", 400, "htmlEmbedShared");
  // The bundle lands in the notebook's `_assets`: for a note in a shared notebook's local `_archive` the note's own path is not shared, but that tree is (it syncs to collaborators).
  assertNotSharedItem(notebook, [MARKDOWN_ASSETS_DIR]);
  const plan = planHtmlEmbedBundle(uploads.map((upload) => ({ path: upload.path, size: upload.file.size })));
  const sourcePath = filePathFromParts(notebook, pathParts);
  // The note is the same note as long as it is still a Markdown file at its path. Its inode and birth time are not used: every save
  // replaces the file by an atomic rename (a new inode), so they would make a save during an upload fail the upload. A note that was
  // deleted or moved meanwhile is gone from its path, and that is what the upload must not outlive.
  async function assertSourceExists() {
    const current = await stat(sourcePath).catch((error: NodeJS.ErrnoException) => {
      if (["ENOENT", "ENOTDIR"].includes(error.code ?? "")) return null;
      throw error;
    });
    if (!current?.isFile()) throw new StorageError("The page's document has changed.", 409);
  }
  await assertSourceExists();

  const assetDirectory = markdownAssetsDirectoryPathFromParts(notebook, pathParts);
  const folder = await createBundleFolder(assetDirectory, plan.stem);
  const bundleDirectory = path.join(assetDirectory, folder);
  let entryText = "";
  try {
    for (const file of plan.files) {
      const target = path.join(bundleDirectory, ...file.parts);
      if (!target.startsWith(`${bundleDirectory}${path.sep}`)) throw new StorageError("A dropped file's name is not supported.");
      const body = Buffer.from(await uploads[file.index].file.arrayBuffer());
      if (file === plan.entry) entryText = body.toString("utf8");
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body, { flag: "wx" });
    }
    await assertSourceExists();
  } catch (error) {
    await rm(bundleDirectory, { recursive: true, force: true });
    throw error;
  }

  const assetPath = `${markdownAssetsPathPrefix(pathParts)}/${folder}/${plan.entry.parts.join("/")}`;
  const alt = htmlEmbedAltText(htmlDocumentTitle(entryText), plan.entry.parts.at(-1)!);
  return { assetPath: htmlEmbedMarkdownPath(assetPath), alt, markdown: `![${alt}](${htmlEmbedMarkdownPath(assetPath)})` };
}

/**
 * What a frame may load: the files under `folder` (a bundle), or the one file
 * `file` in it (a page outside any bundle loads alone). `folder` is a library
 * path, `notebook/…`.
 */
type HtmlEmbedScope = {
  v: number;
  folder: string;
  file?: string;
  expires: number;
  /** Whether the page may use the network: decided at lookup, from where the page and its note live. */
  network: boolean;
  /** The identity of what the token was made for (the bundle folder, or the lone page file): a replacement at the same path does not match. */
  id: string;
};

/** A directory's or file's identity: its inode and creation time, which a replacement at the same path does not share. */
function identityOf(stats: { ino: number | bigint; birthtimeMs: number }) {
  return `${stats.ino}-${Math.round(stats.birthtimeMs)}`;
}

function encodeScope(scope: HtmlEmbedScope) {
  const payload = Buffer.from(JSON.stringify(scope)).toString("base64url");
  return `${payload}.${signPurposeValue(TOKEN_PURPOSE, payload)}`;
}

function decodeScope(token: string): HtmlEmbedScope | null {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined || !verifyPurposeValue(TOKEN_PURPOSE, payload, signature)) return null;
  try {
    const scope = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<HtmlEmbedScope>;
    if (scope.v !== TOKEN_VERSION || typeof scope.id !== "string" || typeof scope.network !== "boolean") return null;
    if (typeof scope.folder !== "string" || typeof scope.expires !== "number" || scope.expires < Date.now()) return null;
    if (scope.file !== undefined && typeof scope.file !== "string") return null;
    return scope as HtmlEmbedScope;
  } catch {
    return null;
  }
}

/** The library path (`notebook/…`) of the page an embed source names in `documentPath`. */
export function embeddedPagePath(documentPath: string, source: string) {
  if (!isHtmlEmbedSource(source)) throw htmlEmbedError("The embed is not an HTML page.", 400, "htmlEmbedInvalidAddress");
  let raw: string | null;
  try {
    raw = rawFileSourcePath(source);
  } catch {
    throw htmlEmbedError("The embed's address is not valid.", 400, "htmlEmbedInvalidAddress");
  }
  if (raw) return raw;
  const target = markdownAssetSourceTarget(documentPath, source);
  if (!target) throw htmlEmbedError("The embed is not an HTML page.", 400, "htmlEmbedInvalidAddress");
  return `${splitFilePath(target.documentPath).notebook}/${target.assetPath}`;
}

/** Where on disk the page an embed source names in `documentPath` is (whether or not it exists). */
export function htmlEmbedPageDiskPath(documentPath: string, source: string) {
  return rawFileDiskPath(embeddedPagePath(documentPath, source));
}

/** The scope a page's frame gets, and the page's path inside it. */
export function htmlEmbedScopeFor(pagePath: string) {
  const [notebook, ...parts] = pagePath.split("/");
  const bundle = htmlEmbedBundleFolder(parts.join("/"));
  if (bundle) return { folder: `${notebook}/${bundle}`, entry: parts.slice(bundle.split("/").length).join("/"), file: undefined };
  return { folder: [notebook, ...parts.slice(0, -1)].join("/"), entry: parts.at(-1)!, file: parts.at(-1)! };
}

/** The disk path of a scope's folder (a bundle, or the folder of a lone page). */
function scopeFolderDiskPath(folder: string) {
  return path.dirname(rawFileDiskPath(`${folder}/placeholder`));
}

/** Whether a bundle's root carries the mark of a copy out of a shared notebook; a mark that cannot be read counts. */
async function markedShared(folderDisk: string) {
  let handle;
  try {
    handle = await open(path.join(folderDisk, HTML_EMBED_ORIGIN_MARKER), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > 4096) return true;
    return (JSON.parse(await handle.readFile("utf8")) as { shared?: unknown } | null)?.shared === true;
  } catch {
    return true;
  } finally {
    await handle.close();
  }
}

/**
 * The address a frame shows the page an embed names, under
 * `/api/html-embeds/<token>/`; relative addresses in the page resolve to its
 * bundle's other files. The token is bound to the bundle's identity, lives a
 * few hours (`expiresAt`), and carries whether the page may use the network:
 * not when the note or the page is in a shared notebook, nor when the bundle
 * was copied out of one (the mark in its root).
 */
export async function htmlEmbedFrameUrl(documentPath: string, source: string) {
  assertSavedNote(documentPath);
  await ensureAdminRoot();
  assertMarkdownFileName(splitFilePath(documentPath).name);
  const pagePath = embeddedPagePath(documentPath, source);
  const scope = htmlEmbedScopeFor(pagePath);
  let id: string;
  const folderDisk = scopeFolderDiskPath(scope.folder);
  try {
    // A symlink is no page: the file route would refuse to serve it.
    const page = await lstat(rawFileDiskPath(pagePath));
    if (!page.isFile()) throw new Error("not a file");
    id = identityOf(scope.file !== undefined ? page : await stat(folderDisk));
  } catch {
    throw htmlEmbedError("The embedded page is missing.", 404, "htmlEmbedPageMissing");
  }
  const network = !(isSharedNotebookPath(documentPath) || isSharedNotebookPath(pagePath)) && !(await markedShared(folderDisk));
  const expiresAt = Date.now() + TOKEN_MAX_AGE_MS;
  const token = encodeScope({ v: TOKEN_VERSION, folder: scope.folder, file: scope.file, expires: expiresAt, network, id });
  return {
    url: `/api/html-embeds/${token}/${scope.entry.split("/").map(encodeURIComponent).join("/")}`,
    pagePath,
    expiresAt,
    network,
  };
}

/** A verified, open file of a frame's scope: the caller reads or streams it and must close the handle. */
export type OpenedHtmlEmbedFile = { handle: FileHandle; size: number; name: string; network: boolean };

/**
 * A file a frame asks for: `segments` (decoded) inside the token's scope,
 * opened and verified (see `openContainedFile`). Null when the token (its
 * signature, expiry, bundle identity) or the path is not valid; a missing
 * file throws ENOENT.
 */
export async function openHtmlEmbedFile(token: string, segments: string[]): Promise<OpenedHtmlEmbedFile | null> {
  const scope = decodeScope(token);
  if (!scope || !segments.length) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".") || /[\\/\0]/.test(segment)) return null;
  }
  if (scope.file !== undefined && (segments.length !== 1 || segments[0] !== scope.file)) return null;
  const libraryPath = `${scope.folder}/${segments.join("/")}`;
  const [notebook, ...parts] = libraryPath.split("/");
  // `_assets` paths go through the asset rules, other paths through the user path rules.
  const absolutePath = parts[0] === MARKDOWN_ASSETS_DIR ? markdownAssetPath(notebook, parts.join("/")).targetPath : rawFileDiskPath(libraryPath);
  const opened = await openContainedFile(absolutePath, segments.length, notebook, scope.file !== undefined, scope.id);
  if (!opened) return null;
  // The token's decision, not the page's path: a bundle copied out of a shared notebook still says no.
  return { ...opened, name: segments.at(-1)!, network: scope.network };
}

/** The whole file, for callers that need it in memory (a page the bootstrap is injected into). */
export async function readHtmlEmbedFile(token: string, segments: string[]) {
  const file = await openHtmlEmbedFile(token, segments);
  if (!file) return null;
  try {
    return { body: await file.handle.readFile(), name: file.name, allowNetwork: file.network };
  } finally {
    await file.handle.close();
  }
}

function isInside(root: string, target: string) {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

/**
 * Opens the regular file at `absolutePath`, `depth` names below the bundle
 * folder, only when it really lies in that folder, which really lies in the
 * notebook `notebook`, and the token's identity `id` still names what it was
 * made for (the folder, or with `lone` the file itself): a symlink (the file,
 * or any folder on the way) that leads elsewhere gives null, as does anything
 * that is not a regular file, and a bundle replaced since the lookup. The
 * file is opened without following a final symlink and checked through the
 * open handle, so it cannot be swapped between the check and the read; the
 * handle is the caller's to read and close. A missing file throws ENOENT.
 */
async function openContainedFile(absolutePath: string, depth: number, notebook: string, lone: boolean, id: string) {
  let folder = absolutePath;
  for (let step = 0; step < depth; step++) folder = path.dirname(folder);
  const realFolder = await realpath(folder);
  const realNotebook = await realpath(notebookPath(notebook));
  if (!isInside(realNotebook, realFolder)) return null;
  if (!lone && identityOf(await stat(realFolder)) !== id) return null;
  let handle: FileHandle;
  try {
    handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    // ELOOP (or EMLINK): the last name is a symlink.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") return null;
    throw error;
  }
  let ok = false;
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return null;
    if (lone && identityOf(opened) !== id) return null;
    const real = await realpath(absolutePath);
    if (real === realFolder || !isInside(realFolder, real)) return null;
    const there = await stat(real);
    if (there.dev !== opened.dev || there.ino !== opened.ino) return null;
    ok = true;
    return { handle, size: opened.size };
  } finally {
    if (!ok) await handle.close();
  }
}

/** One file of a bundle, as recorded before it is copied: its path in the bundle (`/` separators), size and sha256. */
export type HtmlBundleFile = { path: string; size: number; hash: string };

/**
 * What a bundle copy did, kept by a migration's journal: the source and
 * destination folders and the source's inventory, taken before anything was
 * written, so the copy can be checked later (`verifyHtmlBundle`) and the
 * source retired only when the destination holds all of it.
 */
export type HtmlBundleRecord = {
  /** The source bundle's library path (`notebook/_assets/…/name@html`), or the page's own path for a page outside any bundle. */
  key: string;
  /** Absolute folders. */
  source: string;
  destination: string;
  /** The source's bundle folder as a library path, when it is a note's `…@html` folder in `_assets` (the only kind a cleanup retires). */
  sourceAsset?: string;
  files: HtmlBundleFile[];
  /** A copy another note of the batch made, reused: only the first one's discard removes the folder. */
  reused?: boolean;
};

/** The bundles copied so far, by `HtmlBundleRecord.key`: `prefix` is the copy's notebook-relative asset folder. */
export type HtmlBundleCache = Map<string, { prefix: string; record: HtmlBundleRecord }>;

export type HtmlEmbedCopyHooks = {
  /** Told every file written. */
  onCreated?: (file: string) => Promise<void> | void;
  /** Told, with the bundle's inventory, after the destination folder was made and before any file is written; also for a bundle an earlier note already copied (`reused`). */
  onBundle?: (record: HtmlBundleRecord) => Promise<void> | void;
};

async function fileSha256(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The regular files of a folder (not hidden, not system junk, no links), by path relative to it, sorted. `hashed`: with sizes and hashes. */
async function bundleFiles(root: string, hashed: boolean): Promise<HtmlBundleFile[]> {
  const files: HtmlBundleFile[] = [];
  const walk = async (directory: string, relative: string) => {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (JUNK_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
      const absolute = path.join(directory, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(absolute, name);
      else if (entry.isFile()) files.push(hashed ? { path: name, size: (await lstat(absolute)).size, hash: await fileSha256(absolute) } : { path: name, size: 0, hash: "" });
    }
  };
  await walk(root, "");
  return files;
}

const memberPath = (root: string, file: string) => path.join(root, ...file.split("/"));

/**
 * Checks a bundle copy against its recorded inventory. `destination`: every
 * member is there, with its size and content. `source`: no member changed and
 * none was added since the copy (a source that is gone, or members deleted,
 * lose nothing). Returns what does not match, as `path (reason)`; none: fine.
 */
export async function verifyHtmlBundle(record: HtmlBundleRecord, side: "source" | "destination"): Promise<string[]> {
  const root = record[side];
  const problems: string[] = [];
  const rootStats = await lstat(root).catch(() => null);
  if (!rootStats) return side === "source" ? [] : record.files.map((file) => `${file.path} (missing)`);
  if (!rootStats.isDirectory()) return [`${path.basename(root)} (is not a folder)`];
  for (const file of record.files) {
    const stats = await lstat(memberPath(root, file.path)).catch(() => null);
    if (!stats) { if (side === "destination") problems.push(`${file.path} (missing)`); continue; }
    if (!stats.isFile() || stats.size !== file.size || await fileSha256(memberPath(root, file.path)).catch(() => "") !== file.hash) problems.push(`${file.path} (changed)`);
  }
  // A lone page (key `file:`) records its parent folder as the source but only the page as a member: its neighbours are not its to inventory.
  if (side === "source" && !record.key.startsWith("file:")) {
    const known = new Set(record.files.map((file) => file.path));
    for (const file of await bundleFiles(root, false)) if (!known.has(file.path)) problems.push(`${file.path} (added after it was copied)`);
  }
  return problems;
}

/**
 * Copies the bundle of the page `source` names (in `from`) into the note
 * `to`'s assets, for a copy or a move to another notebook, and returns the
 * new source. A bundle is copied once however many of its pages are embedded
 * (`cache`, by source bundle); every page gets its own path in that copy.
 * Throws ENOENT when the page is already missing before anything is made (the
 * caller keeps the link as written). A failure while copying removes the
 * partial destination bundle and fails with a clear error.
 */
export async function copyHtmlEmbedForNote(from: string, source: string, to: string, hooks: HtmlEmbedCopyHooks, createdFolders: string[], cache: HtmlBundleCache = new Map()) {
  const pagePath = embeddedPagePath(from, source);
  const scope = htmlEmbedScopeFor(pagePath);
  const destination = splitFilePath(to);
  const key = scope.file ? `file:${pagePath}` : `bundle:${scope.folder}`;
  const missing = () => Object.assign(new Error(`${pagePath} is missing.`), { code: "ENOENT" });
  const known = cache.get(key);
  if (known) {
    if (!known.record.files.some((file) => file.path === scope.entry)) throw missing();
    await hooks.onBundle?.({ ...known.record, reused: true });
    return htmlEmbedMarkdownPath(`${known.prefix}/${scope.entry}`);
  }
  const assetDirectory = markdownAssetsDirectoryPathFromParts(destination.notebook, destination.pathParts);
  const [sourceNotebook, ...folderParts] = scope.folder.split("/");
  const sourceFolder = folderParts[0] === MARKDOWN_ASSETS_DIR
    ? path.dirname(markdownAssetPath(sourceNotebook, `${folderParts.join("/")}/placeholder`).targetPath)
    : path.dirname(rawFileDiskPath(pagePath));
  const stem = scope.file ? scope.file.replace(/\.[^.]+$/, "") : (folderParts.at(-1) ?? "page").replace(/@html$/, "");
  const sharedSource = isSharedNotebookPath(scope.file ? pagePath : `${sourceNotebook}/${MARKDOWN_ASSETS_DIR}`);
  // A shared notebook's bundle is read from the collaboration host (its manifest and bytes), not from a working copy that can lag:
  // `authority` holds the members' bytes. Null when there is no shared authority to ask (the disk is the only copy).
  let authority: Map<string, Buffer> | null = null;
  if (sharedSource) {
    const { listSharedAuthorityEntries, readSharedAuthorityEntry } = await import("@/lib/storage/shared-source");
    const entries = await listSharedAuthorityEntries(sourceNotebook);
    if (entries) {
      const prefix = scope.file ? pagePath : `${folderParts.join("/")}/`;
      authority = new Map();
      for (const entry of entries) {
        if (entry.kind === "folder") continue;
        const full = entry.path;
        const relative = scope.file ? (foldedFileName(full) === foldedFileName(pagePath) ? scope.file : null) : full.startsWith(`${sourceNotebook}/${prefix}`) ? full.slice(sourceNotebook.length + 1 + prefix.length) : null;
        if (!relative || relative.split("/").some((part) => JUNK_NAMES.has(part) || part.startsWith("."))) continue;
        const body = await readSharedAuthorityEntry(entry);
        if (!body) throw new StorageError(`${full} left the shared notebook while it was being read, so ${pagePath} was not copied. Try again.`, 409);
        authority.set(relative, body);
      }
      // The host says the page is not there: that is an answer, whatever a lagging disk still holds.
      if (!authority.has(scope.entry)) throw missing();
    }
  }
  if (!authority) {
    // A page that is already missing throws ENOENT before anything is made.
    try { if (!(await stat(rawFileDiskPath(pagePath))).isFile()) throw missing(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOTDIR") throw missing(); throw error; }
  }
  // Where the content came from: a bundle copied out of a shared notebook, or from a copy that carries the mark already, keeps it
  // (a marker file in the copy's root, read by the server so it serves such a page without network access).
  let origin: { shared: true; notebook: string } | null = sharedSource ? { shared: true, notebook: sourceNotebook } : null;
  if (!origin && !scope.file) {
    try {
      const carried = JSON.parse(await readFile(path.join(sourceFolder, HTML_EMBED_ORIGIN_FILE), "utf8")) as { shared?: unknown; notebook?: unknown };
      if (carried.shared === true) origin = { shared: true, notebook: typeof carried.notebook === "string" ? carried.notebook : sourceNotebook };
    } catch { /* No mark. */ }
  }
  // The inventory is taken before the destination exists: a journal can record it before anything is written.
  let files: HtmlBundleFile[];
  if (authority) {
    files = [...authority].map(([name, body]) => ({ path: name, size: body.length, hash: createHash("sha256").update(body).digest("hex") })).sort((x, y) => (x.path < y.path ? -1 : 1));
  } else if (scope.file) {
    const page = rawFileDiskPath(pagePath);
    files = [{ path: scope.file, size: (await lstat(page)).size, hash: await fileSha256(page) }];
  } else {
    try { files = await bundleFiles(sourceFolder, true); }
    catch (error) { throw new StorageError(`The files of ${pagePath}'s bundle could not be read (${(error as Error).message}), so it was not copied.`, 409); }
  }
  if (!files.some((file) => file.path === scope.entry)) throw missing();
  const folder = await createBundleFolder(assetDirectory, stem);
  const target = path.join(assetDirectory, folder);
  createdFolders.push(target);
  const record: HtmlBundleRecord = {
    key,
    source: sourceFolder,
    destination: target,
    ...(folderParts[0] === MARKDOWN_ASSETS_DIR && !scope.file ? { sourceAsset: scope.folder } : {}),
    files,
  };
  try {
    await hooks.onBundle?.(record);
    for (const file of files) {
      const sourceFile = scope.file ? rawFileDiskPath(pagePath) : memberPath(sourceFolder, file.path);
      const into = memberPath(target, file.path);
      await mkdir(path.dirname(into), { recursive: true });
      const body = authority ? authority.get(file.path)! : await readFile(sourceFile);
      // What is written is what the inventory recorded: a file that changed meanwhile fails the copy instead of landing half-old.
      if (body.length !== file.size || createHash("sha256").update(body).digest("hex") !== file.hash) throw new Error(`${file.path} changed while it was being copied`);
      await writeFile(into, body, { flag: "wx" });
      await hooks.onCreated?.(into);
    }
    if (origin) {
      const mark = path.join(target, HTML_EMBED_ORIGIN_FILE);
      await writeFile(mark, JSON.stringify(origin), { flag: "wx" });
      await hooks.onCreated?.(mark);
    }
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    const at = createdFolders.indexOf(target);
    if (at >= 0) createdFolders.splice(at, 1);
    if ((error as { crash?: boolean }).crash) throw error;
    throw new StorageError(`The HTML page ${pagePath} could not be copied completely (${error instanceof Error ? error.message : String(error)}). Nothing of it was copied.`, 409);
  }
  const prefix = `${markdownAssetsPathPrefix(destination.pathParts)}/${folder}`;
  cache.set(key, { prefix, record });
  return htmlEmbedMarkdownPath(`${prefix}/${scope.entry}`);
}
/**
 * Pasting a copied embed into another note (POST /api/html-embeds/paste):
 * the pages `sources` name in the note `from` are copied, once per bundle, into
 * the assets of the note `to`, and the result maps each source to the address
 * the pasted Markdown should use. Nothing stays behind when one page fails.
 * Not into a shared notebook (its assets are blobs written through the host).
 */
export async function copyHtmlEmbedsForPaste(from: string, to: string, sources: string[]) {
  assertSavedNote(from);
  assertSavedNote(to);
  await assertNotMigrating(to);
  await ensureAdminRoot();
  const destination = splitFilePath(to);
  assertMarkdownFileName(destination.name);
  if (isSharedNotebookPath(to)) throw htmlEmbedError("HTML pages can't be embedded in a shared notebook yet.", 400, "htmlEmbedShared");
  assertNotSharedItem(destination.notebook, [MARKDOWN_ASSETS_DIR]);
  const current = await stat(filePathFromParts(destination.notebook, destination.pathParts)).catch(() => null);
  if (!current?.isFile()) throw new StorageError("The note the page is pasted into has changed.", 409);
  const createdFolders: string[] = [];
  const cache: HtmlBundleCache = new Map();
  const addresses: Record<string, string> = {};
  try {
    for (const source of new Set(sources)) {
      // What the address asks of its page (`?query`, `#fragment`) is kept.
      const suffix = /[?#].*$/.exec(source)?.[0] ?? "";
      try {
        addresses[source] = (await copyHtmlEmbedForNote(from, source, to, {}, createdFolders, cache)) + suffix;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw htmlEmbedError("The embedded page is missing.", 404, "htmlEmbedPageMissing");
        throw error;
      }
    }
  } catch (error) {
    for (const folder of createdFolders) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return { sources: addresses };
}
