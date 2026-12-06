import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { canEditSharedContent, listSharedEntries, readSharedBlob, readSharedEntryBytes, readSharedText, saveSharedFileText, SharedWriteError, writeSharedText } from "@/lib/collab/shared-writes";
import type { FileListEntry } from "@/lib/collab/local-api";
import { isSharedNotebookPath } from "@/lib/collab/shared-notebook";
import { applyPathEdits, movedPathEdits, type MovedPathRewrite } from "@/lib/move-rewrites";
import { ARCHIVE_DIR, MARKDOWN_ASSETS_DIR, MARKDOWN_EXTENSIONS } from "@/lib/storage/constants";
import { filePathFromParts, notebookPath, relativeFilePath } from "@/lib/storage/paths";
import {
  applyMovedLinks,
  diskLinkSource,
  followLinkRewrites,
  hashText,
  mayNameMoved,
  planMovedLinks,
  replanMovedNote,
  type AppliedLinkRewrite,
  type LinkExistence,
  type LinkSource,
  type PathMove,
  type PlannedLinkRewrite,
} from "@/lib/storage/move-links";
import { getFileType } from "@/lib/storage/file-types";
import type { LiberaLinkRewrites, LiberaLinkSkipReason } from "@/lib/types";

// Links follow a move inside a shared notebook as they follow a local one
// (docs/features/move-link-refactor.md, "Shared notebooks"), with three
// differences: the plan is made against the layout the host committed (its
// manifest, not the working copy on disk, which can lag); a shared note's text
// is read from the host and changes only through it, with the text just read
// as a precondition; a note this account cannot edit is reported, not written.
// Local notes (in this notebook's neighbours) are written on disk as a local
// move writes them, and a shared note linking out follows the same rules.

type Skip = LiberaLinkRewrites["skipped"][number];

const HIDDEN_FOLDERS = new Set([MARKDOWN_ASSETS_DIR, "node_modules", "__pycache__", "bower_components"]);
const READS_AT_ONCE = 8;

const notebookOf = (libraryPath: string) => libraryPath.split("/")[0];
const sharedIn = (libraryPath: string) => isSharedNotebookPath(libraryPath);

/** The Markdown notes under a shared notebook's local `_archive/`, read from disk and kept when `keep` says they can name a moved item. */
async function readArchivedNotes(notebook: string, keep: (libraryPath: string, content: string) => boolean) {
  const documents: { documentPath: string; content: string }[] = [];
  let complete = true;
  let remaining = 20_000;
  async function visit(parts: string[]) {
    let names;
    try { names = await readdir(path.join(notebookPath(notebook), ...parts), { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") complete = false; return; }
    for (const entry of names) {
      if (--remaining < 0) { complete = false; return; }
      if (entry.name.startsWith(".") || HIDDEN_FOLDERS.has(entry.name)) continue;
      const next = [...parts, entry.name];
      if (entry.isDirectory()) await visit(next);
      else if (entry.isFile() && MARKDOWN_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        try {
          const content = await readFile(filePathFromParts(notebook, next), "utf8");
          const documentPath = relativeFilePath(notebook, next);
          if (keep(documentPath, content)) documents.push({ documentPath, content });
        } catch { complete = false; }
      }
    }
  }
  await visit([ARCHIVE_DIR]);
  return { documents, complete };
}

/**
 * The disk for local notebooks, the host's manifest and live text for shared ones.
 * `localOnly`: the shared notebooks' own notes are not read (a collaborator's move, whose shared notes the mover followed): only local notes are planned.
 */
function sharedLinkSource(localOnly = false): LinkSource {
  const disk = diskLinkSource();
  const listings = new Map<string, Promise<FileListEntry[]>>();
  const entriesOf = (notebook: string) => {
    if (!listings.has(notebook)) listings.set(notebook, listSharedEntries(notebook));
    return listings.get(notebook)!;
  };
  const files = new Map<string, Set<string>>();
  // Judged by the path itself: a shared notebook's `_archive/` is local and lives on disk, not in the manifest.
  const existence: LinkExistence = {
    async check(libraryPaths) {
      const local: string[] = [];
      for (const libraryPath of libraryPaths) {
        if (!sharedIn(libraryPath)) { local.push(libraryPath); continue; }
        const notebook = notebookOf(libraryPath);
        if (files.has(notebook)) continue;
        // A shared notebook that cannot be listed (revoked, disconnected) leaves its links alone; the failure is cached for the pass, not retried per link.
        try { files.set(notebook, new Set((await entriesOf(notebook)).filter((entry) => entry.kind !== "folder").map((entry) => entry.path))); }
        catch (error) { console.error(`[shared-move-links] Could not list ${notebook}:`, error); files.set(notebook, new Set()); }
      }
      await disk.existence.check(local);
    },
    exists: (libraryPath) => sharedIn(libraryPath) ? files.get(notebookOf(libraryPath))?.has(libraryPath) ?? false : disk.existence.exists(libraryPath),
  };
  const textOf = async (entry: FileListEntry) => {
    if (entry.kind === "doc") return (await readSharedText(entry.path)).text;
    const bytes = await readSharedEntryBytes(entry);
    if (!bytes) throw new Error(`${entry.path} could not be read.`);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${entry.path} is not UTF-8 text.`);
    return text;
  };
  return {
    existence,
    async documents(notebook, hint) {
      if (!sharedIn(notebook)) return disk.documents(notebook, hint);
      // The notebook's link index lags the live text (and never lists `/api/files/raw/` embeds, HTML anchors or chart data), so it does not narrow the
      // search. Every Markdown note the host lists is read (a few at a time) and kept only when its own text can name a moved item: it moved, it
      // holds a moved or arriving name, or a `%`, `&` or `\` that could spell one (the test the plan applies too).
      const candidate = (file: string, content: string) => hint.was(file) !== file || mayNameMoved(content, hint.names);
      const entries = (await entriesOf(notebook)).filter((entry) =>
        !localOnly
        && entry.kind !== "folder"
        && MARKDOWN_EXTENSIONS.has(entry.path.slice(entry.path.lastIndexOf(".")).toLowerCase())
        && !entry.path.split("/").slice(1).some((part) => part.startsWith(".") || HIDDEN_FOLDERS.has(part)));
      const documents: { documentPath: string; content: string }[] = [];
      let complete = true;
      for (let index = 0; index < entries.length; index += READS_AT_ONCE) {
        await Promise.all(entries.slice(index, index + READS_AT_ONCE).map(async (entry) => {
          try {
            const content = await textOf(entry);
            if (candidate(entry.path, content)) documents.push({ documentPath: entry.path, content });
          } catch (error) { console.error(`[shared-move-links] Could not read ${entry.path}:`, error); complete = false; }
        }));
      }
      // The shared notebook's local notes (`_archive/`) are on disk only, never in the manifest.
      const archived = await readArchivedNotes(notebook, candidate);
      documents.push(...archived.documents);
      if (!archived.complete) complete = false;
      return { documents, complete };
    },
    async files(notebook) {
      if (!sharedIn(notebook)) return disk.files(notebook);
      return { files: (await entriesOf(notebook)).filter((entry) => entry.kind !== "folder" && getFileType(entry.path.split("/").at(-1)!)).map((entry) => entry.path), truncated: false };
    },
    async read(libraryPath) {
      if (!sharedIn(libraryPath)) return disk.read(libraryPath);
      const entry = (await entriesOf(notebookOf(libraryPath))).find((candidate) => candidate.path === libraryPath);
      return entry ? textOf(entry) : (await readSharedText(libraryPath)).text;
    },
  };
}

const skipsOf = (note: PlannedLinkRewrite, reason: LiberaLinkSkipReason): Skip[] =>
  Object.values(note.rewrite).flatMap((map) => Object.keys(map ?? {})).map((written) => ({ path: note.path, written, reason }));

type SharedNote = { text: string; editable: boolean; write: (next: string) => Promise<{ conflict: boolean; applied: boolean }> };

/**
 * One shared note as it is now at the host: a document through its live text, or a text file the notebook holds
 * as a blob (too large, or added as a file) through a replacement bound to the blob version just read.
 */
async function openSharedNote(notePath: string): Promise<SharedNote> {
  try {
    const { doc, text } = await readSharedText(notePath);
    return {
      text,
      editable: canEditSharedContent(doc),
      write: async (next) => {
        const result = await writeSharedText(notePath, next, { source: "system" }, { doc, expectedBefore: text });
        return { conflict: result.conflict, applied: result.applied };
      },
    };
  } catch (error) {
    if (!(error instanceof SharedWriteError) || error.code !== "not-shared-document") throw error;
  }
  const blob = await readSharedBlob(notePath);
  if (blob.contentBase64 === null || !blob.fileId || !blob.blobHash) throw new Error(`${notePath} could not be read.`);
  const bytes = Buffer.from(blob.contentBase64, "base64");
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${notePath} is not UTF-8 text.`);
  const { fileId, blobHash } = blob;
  return {
    text,
    editable: true,
    write: async (next) => {
      try { await saveSharedFileText(notePath, next, { expectedFileId: fileId, expectedBlobHash: blobHash }); }
      catch (error) {
        if (error instanceof SharedWriteError && error.status === 409) return { conflict: true, applied: false };
        throw error;
      }
      return { conflict: false, applied: true };
    },
  };
}

/**
 * Writes each planned shared note through the host: its text read now, the
 * rewrite (planned afresh when the text is not what was planned) applied to
 * it, and written only if the text is still the one just read. A note that
 * changed again is read and planned once more, then reported (`edited`).
 */
async function applySharedNotes(notes: readonly PlannedLinkRewrite[], replan: (text: string, note: PlannedLinkRewrite) => Promise<MovedPathRewrite>) {
  const applied: AppliedLinkRewrite[] = [];
  const skipped: Skip[] = [];
  for (const note of notes) {
    const from = note.from ? { from: note.from } : {};
    try {
      for (let attempt = 0; ; attempt += 1) {
        const current = await openSharedNote(note.path);
        const { text } = current;
        if (!current.editable) { skipped.push(...skipsOf(note, "read-only")); break; }
        const hash = hashText(text);
        // Already at the rewritten text (a collaborator, or an earlier run of this step): nothing to write.
        if (hash === note.after) break;
        const rewrite = hash === note.before ? note.rewrite : await replan(text, note);
        const edits = movedPathEdits(text, note.path, rewrite);
        if (!edits.length) break;
        const next = applyPathEdits(text, edits);
        const result = await current.write(next);
        if (result.conflict) {
          if (attempt >= 1) skipped.push(...skipsOf({ ...note, rewrite }, "edited"));
          else continue;
          break;
        }
        if (result.applied) applied.push({ path: note.path, ...from, rewrite, before: hash, after: hashText(next), textBefore: text, edits });
        break;
      }
    } catch (error) {
      if (error instanceof SharedWriteError && error.status === 403) { skipped.push(...skipsOf(note, "read-only")); continue; }
      console.error(`[shared-move-links] Could not update the links of ${note.path}:`, error);
      skipped.push(...skipsOf(note, "unreadable"));
    }
  }
  return { applied, skipped };
}

/**
 * After the host committed a move or folder rename in a shared notebook:
 * plans against the committed layout and rewrites the paths that would no
 * longer open the file they opened (notes of shared notebooks through the
 * host, local notes on disk). Never throws (the move cannot be taken back):
 * `links` is the report a local move returns, and `unfinished` has one plain
 * sentence for each step that stayed behind.
 */
export async function followSharedMovedLinks(moves: readonly PathMove[], { localOnly = false }: { localOnly?: boolean } = {}): Promise<{ links: LiberaLinkRewrites; unfinished: string[] }> {
  const real = moves.filter((move) => move.from !== move.to);
  if (!real.length) return { links: { rewritten: [], skipped: [], unchecked: [] }, unfinished: [] };
  try {
    const plan = await planMovedLinks(real, { source: sharedLinkSource(localOnly) });
    const replan = replanMovedNote(plan.layout);
    const local = await applyMovedLinks(plan.notes.filter((note) => !sharedIn(note.path)), replan);
    const shared = localOnly ? { applied: [], skipped: [] } : await applySharedNotes(plan.notes.filter((note) => sharedIn(note.path)), replan);
    const applied = [...local.applied, ...shared.applied];
    const failures = await followLinkRewrites(applied, { history: (filePath) => !sharedIn(filePath), replan });
    const skipped = [...plan.skipped, ...local.failed, ...shared.skipped];
    const broken = new Set([...local.failed, ...shared.skipped.filter((skip) => skip.reason === "unreadable")].map((skip) => skip.path));
    return {
      links: { rewritten: applied.map((note) => ({ path: note.path, rewrite: note.rewrite })), skipped, unchecked: plan.unchecked },
      unfinished: [
        ...(broken.size ? [`links in ${broken.size} ${broken.size === 1 ? "note" : "notes"} could not be updated`] : []),
        ...failures.map((failure) => `links followed the move, but ${failure}`),
      ],
    };
  } catch (error) {
    console.error("[shared-move-links] Links did not follow the move:", error);
    return {
      links: { rewritten: [], skipped: [], unchecked: [] },
      unfinished: [`links could not follow the move: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

/**
 * Rewrites a shared note's text through the host: `rewrite` gets the text just read and returns the next
 * one (the same when nothing changes), and the write lands only if the note is still the text just read
 * (read and planned once more when it moved, then refused). Returns whether the note changed.
 */
export async function rewriteSharedNoteText(notePath: string, rewrite: (text: string) => string): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    const note = await openSharedNote(notePath);
    if (!note.editable) throw new Error("This account cannot edit the note.");
    const next = rewrite(note.text);
    if (next === note.text) return false;
    const result = await note.write(next);
    if (!result.conflict) return result.applied;
    if (attempt >= 1) throw new Error("The note changed while its images were being updated.");
  }
}
