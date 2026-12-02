import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { StorageError } from "@/lib/storage/errors";
import { foldedFileName } from "@/lib/storage/file-names";
import { notebookPath, splitDirectoryPath } from "@/lib/storage/paths";

/**
 * The folders of a destination as the directory listing spells them.
 *
 * On a disk that ignores case, a typed path or a folder row that is a little
 * out of date (`docs` for `Docs`) still opens the folder, so the file lands in
 * it, but every record, mapping and link rewrite made from the requested
 * spelling would point at a path the listing doesn't have. Resolving each
 * existing ancestor to its listed name first makes the requested spelling
 * irrelevant. The listing is the authority, not `stat`, which accepts any
 * spelling.
 *
 * - An ancestor listed under exactly the requested name keeps it.
 * - One listed under a single other spelling the disk also opens (a disk that
 *   ignores case or normalization) takes the listed spelling. On a disk that
 *   keeps cases apart that is another folder, so the requested name is kept
 *   and the caller's own checks speak (it does not exist).
 * - Two listed names that fold to the requested one, with none exactly it, are
 *   ambiguous: `ambiguous` names them, and nothing should be published.
 * - Ancestors that don't exist (yet) keep the requested spelling, and so does
 *   everything below the first one that doesn't.
 */
export async function listedSpelling(root: string, parts: string[]): Promise<{ parts: string[]; ambiguous: string | null }> {
  const spelled: string[] = [];
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    let names: string[];
    try { names = await readdir(current); } catch { return { parts: [...spelled, ...parts.slice(index)], ambiguous: null }; }
    let name = part;
    if (!names.includes(part)) {
      const folded = foldedFileName(part);
      const matches = names.filter((candidate) => foldedFileName(candidate) === folded);
      if (matches.length > 1) return { parts, ambiguous: `${[...spelled, part].join("/")} (${matches.join(", ")})` };
      if (matches.length === 1 && await lstat(path.join(current, part)).then(() => true, () => false)) name = matches[0];
      else return { parts: [...spelled, ...parts.slice(index)], ambiguous: null };
    }
    spelled.push(name);
    current = path.join(current, name);
  }
  return { parts: spelled, ambiguous: null };
}

/** `splitDirectoryPath` with every existing folder under the spelling the disk lists; throws (409) on an ambiguous one, before anything is published. */
export async function splitListedDirectoryPath(directory: string) {
  const split = splitDirectoryPath(directory);
  const { parts, ambiguous } = await listedSpelling(notebookPath(split.notebook), split.pathParts);
  if (ambiguous) throw new StorageError(`${directory} matches more than one folder that differs only in case: ${ambiguous}. Rename one of them first.`, 409);
  return { notebook: split.notebook, pathParts: parts };
}
