import { isHtmlFileName } from "@/lib/html-embeds";

// What a drop on a note holds, for HTML embeds (lib/html-embeds.ts): its files
// with their paths, so a dropped folder (a page with its scripts and styles)
// keeps its layout.

export type DroppedFile = { file: File; path: string };

/**
 * The drop's entries when it holds a folder, else null (its files are then
 * enough). Taken during the drop event: the entries are only readable then.
 */
export function droppedFolderEntries(dataTransfer: DataTransfer | null | undefined): FileSystemEntry[] | null {
  const items = Array.from(dataTransfer?.items ?? []).filter((item) => item.kind === "file");
  const entries = items.map((item) => item.webkitGetAsEntry?.() ?? null);
  if (!entries.length || entries.some((entry) => !entry)) return null;
  return entries.some((entry) => entry!.isDirectory) ? (entries as FileSystemEntry[]) : null;
}

function entryFile(entry: FileSystemFileEntry) {
  return new Promise<File>((resolve, reject) => entry.file(resolve, reject));
}

function directoryEntries(entry: FileSystemDirectoryEntry) {
  const reader = entry.createReader();
  const all: FileSystemEntry[] = [];
  // readEntries returns a batch at a time; an empty batch is the end.
  return new Promise<FileSystemEntry[]>((resolve, reject) => {
    const next = () => reader.readEntries((batch) => {
      if (!batch.length) resolve(all);
      else {
        all.push(...batch);
        next();
      }
    }, reject);
    next();
  });
}

/** A dropped folder holds more files than an embed takes; nothing is uploaded. */
export class DroppedFolderTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`The dropped folder holds more than ${limit} files.`);
    this.name = "DroppedFolderTooLargeError";
  }
}

/** Folders a page's bundle never needs: dot-folders (version control, caches), macOS's `__MACOSX`, and `node_modules`. */
export function isSkippedDroppedDirectory(name: string) {
  return name.startsWith(".") || name === "__MACOSX" || name === "node_modules";
}

/** Finder's litter files, which are never part of a page. */
function isSkippedDroppedFile(name: string) {
  return name === ".DS_Store" || name.startsWith("._");
}

/**
 * Every file under the dropped entries, with its path from the drop
 * (`site/index.html`). Hidden folders below a dropped one are not entered;
 * more than `limit` files throws DroppedFolderTooLargeError rather than
 * returning part of a bundle. The default is a bundle's own limit (500 files,
 * storage/html-embeds.ts), so a folder the server would refuse is never sent.
 */
export async function readDroppedEntries(entries: FileSystemEntry[], limit = 500): Promise<DroppedFile[]> {
  const files: DroppedFile[] = [];
  const visit = async (entry: FileSystemEntry, prefix: string) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      if (prefix && isSkippedDroppedFile(entry.name)) return;
      if (files.length >= limit) throw new DroppedFolderTooLargeError(limit);
      files.push({ file: await entryFile(entry as FileSystemFileEntry), path });
    } else if (entry.isDirectory) {
      if (prefix && isSkippedDroppedDirectory(entry.name)) return;
      for (const child of await directoryEntries(entry as FileSystemDirectoryEntry)) await visit(child, path);
    }
  };
  for (const entry of entries) await visit(entry, "");
  return files;
}

/** Whether dropped or pasted files hold an HTML page, and so make an embed rather than images. */
export function holdsHtmlPage(files: { name?: string; path?: string }[]) {
  return files.some((file) => isHtmlFileName(file.path ?? file.name ?? ""));
}
