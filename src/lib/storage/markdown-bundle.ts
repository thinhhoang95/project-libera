import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { assertMarkdownFileName } from "@/lib/storage/file-types";
import { StorageError } from "@/lib/storage/errors";
import { ensureAdminRoot, splitFilePath } from "@/lib/storage/paths";
import { readSharedAuthorityBytes } from "@/lib/storage/shared-source";
import { markdownImageTarget, rawFileDiskPath } from "@/lib/storage/markdown-assets";
import { readLiberaFile } from "@/lib/storage/files";
import { sanitizeZipName } from "@/lib/storage/download";
import { htmlEmbedBundleFolder, isHtmlEmbedSource } from "@/lib/html-embeds";
import { resolveDeckRelativePath } from "@/lib/slide-charts";
import { markdownPathOccurrences, rewriteMovedPaths, writeChartValue, writeDestinationPath, type MovedPathRewrite } from "@/lib/move-rewrites";

// "Download Markdown with images": a note and the files it shows, in one zip.
// What is packed is what the note embeds, found as a move finds it
// (markdownPathOccurrences): its images (Markdown and `<img>`), its embedded
// HTML pages with their whole bundle folder (scripts, styles, data), and its
// charts' data files. Links to other files are left as they are: a note can
// link half the library. The note sits at the zip's root and each file at its
// place in the notebook, so `_assets/…` sources read the same; any other
// source is rewritten to the file's place in the zip.

type Packed = { zipPath: string; libraryPath: string; absolutePath: string };

const OTHER_NOTEBOOKS_DIR = "_other-notebooks";

/** The zip path of a library file: its path in the note's notebook, or under `_other-notebooks/` for another notebook's. */
function zipPathFor(notebook: string, libraryPath: string) {
  const [owner, ...rest] = libraryPath.split("/");
  return owner === notebook ? rest.join("/") : [OTHER_NOTEBOOKS_DIR, owner, ...rest].join("/");
}

/** A file's bytes: the shared host's current version in a shared notebook, else the disk's; null when it is missing. */
async function readPackedBytes(libraryPath: string, absolutePath: string) {
  const authority = await readSharedAuthorityBytes(libraryPath).catch(() => null);
  if (authority) return authority;
  try {
    return await readFile(absolutePath);
  } catch {
    return null;
  }
}

async function folderFiles(absoluteFolder: string, libraryFolder: string): Promise<{ libraryPath: string; absolutePath: string }[]> {
  const entries = await readdir(absoluteFolder, { withFileTypes: true }).catch(() => []);
  const files: { libraryPath: string; absolutePath: string }[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const absolutePath = path.join(absoluteFolder, entry.name);
    const libraryPath = `${libraryFolder}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await folderFiles(absolutePath, libraryPath));
    else if (entry.isFile()) files.push({ libraryPath, absolutePath });
  }
  return files;
}

export async function createMarkdownBundleZip(documentPath: string, draft?: string) {
  await ensureAdminRoot();
  const { notebook, name } = splitFilePath(documentPath);
  assertMarkdownFileName(name);
  const markdown = typeof draft === "string" ? draft : (await readLiberaFile(documentPath, { requireContent: true })).content;
  if (typeof markdown !== "string") throw new StorageError("The note could not be read.", 500);

  const packed = new Map<string, Packed>();
  const pack = (libraryPath: string, absolutePath: string) => {
    const zipPath = zipPathFor(notebook, libraryPath);
    if (!packed.has(zipPath)) packed.set(zipPath, { zipPath, libraryPath, absolutePath });
    return zipPath;
  };
  // Each rewrite waits for its file: a source whose file is missing is left as written.
  const rewrites: { kind: "image" | "html-image" | "chart"; written: string; text: string; zipPath: string }[] = [];
  const rewriteTo = (kind: "image" | "html-image" | "chart", written: string, text: string, zipPath: string) => {
    if (text !== written) rewrites.push({ kind, written, text, zipPath });
  };

  for (const occurrence of markdownPathOccurrences(markdown)) {
    const { kind, written, value } = occurrence;
    if (kind === "chart") {
      const libraryPath = resolveDeckRelativePath(documentPath, value);
      let absolutePath: string;
      try { absolutePath = rawFileDiskPath(libraryPath); } catch { continue; }
      const zipPath = pack(libraryPath, absolutePath);
      rewriteTo(kind, written, writeChartValue(written, zipPath), zipPath);
      continue;
    }
    if (kind !== "image" && kind !== "html-image") continue;
    const target = markdownImageTarget(documentPath, value);
    if (!target?.libraryPath || !target.absolutePath) continue;
    // An embedded page brings its whole bundle folder: the page's scripts, styles and data.
    const [owner, ...rest] = target.libraryPath.split("/");
    const bundle = isHtmlEmbedSource(value) ? htmlEmbedBundleFolder(rest.join("/")) : null;
    if (bundle) {
      const depth = rest.length - bundle.split("/").length;
      const absoluteFolder = path.resolve(target.absolutePath, ...Array<string>(depth).fill(".."));
      for (const file of await folderFiles(absoluteFolder, `${owner}/${bundle}`)) pack(file.libraryPath, file.absolutePath);
    }
    const zipPath = pack(target.libraryPath, target.absolutePath);
    // An app address (`/api/files/raw/…`, `/api/markdown-assets/raw?document=…&asset=…`) becomes the zip path alone: its query names the file, not part of it.
    const next = value.startsWith("/api/")
      ? writeDestinationPath("file", "file", zipPath, kind === "html-image")
      : writeDestinationPath(written, value, zipPath, kind === "html-image");
    if (next) rewriteTo(kind, written, next.written, zipPath);
  }

  const zip = new JSZip();
  const rootName = sanitizeZipName(name.replace(/\.(?:md|markdown)$/i, ""));
  const root = zip.folder(rootName);
  if (!root) throw new StorageError("Could not prepare the download.", 500);

  const missing = new Set<string>();
  for (const file of packed.values()) {
    const bytes = await readPackedBytes(file.libraryPath, file.absolutePath);
    if (bytes) root.file(file.zipPath, bytes);
    else missing.add(file.zipPath);
  }
  const rewrite: MovedPathRewrite = {};
  for (const { kind, written, text, zipPath } of rewrites) if (!missing.has(zipPath)) (rewrite[kind] ??= {})[written] = text;
  root.file(name, rewriteMovedPaths(markdown, name, rewrite));

  return {
    fileName: `${rootName}.zip`,
    files: packed.size - missing.size,
    missing: [...missing],
    body: await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } }),
  };
}

