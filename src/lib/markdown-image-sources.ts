import { unified } from "unified";
import remarkParse from "remark-parse";
import { decodeNamedCharacterReference } from "decode-named-character-reference";
import { IMAGE_EXTENSIONS, MARKDOWN_ASSETS_DIR } from "@/lib/storage/constants";

type Node = {
  type: string;
  url?: string;
  identifier?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: Node[];
};
type ImageSource = { source: string; start: number; end: number };
const parser = unified().use(remarkParse);

/** An HTML attribute's value as a browser reads it (character references decoded). */
export function decodeAttribute(value: string) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z][\da-z]+);/gi, (original, entity: string) => {
    if (!entity.startsWith("#")) return decodeNamedCharacterReference(entity) || original;
    const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}

/** The index of the last backtick of the code span opening at `index`, or -1 when the run never closes (it is then literal backticks). */
function codeSpanEnd(text: string, index: number) {
  let run = 0;
  while (text[index + run] === "`") run++;
  for (let at = index + run; at < text.length; at++) {
    if (text[at] !== "`") continue;
    let length = 0;
    while (text[at + length] === "`") length++;
    if (length === run) return at + length - 1;
    at += length - 1;
  }
  return -1;
}

/** Locate the destination without changing alt text, titles or surrounding Markdown. Brackets inside code spans are not the text's own. */
export function destinationRange(text: string, definition: boolean) {
  let index = definition ? 1 : 2;
  let brackets = 1;
  for (; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if (text[index] === "`") {
      const end = codeSpanEnd(text, index);
      if (end >= 0) index = end;
      else while (text[index + 1] === "`") index++;
    }
    else if (text[index] === "[") brackets++;
    else if (text[index] === "]" && --brackets === 0) break;
  }
  return destinationFrom(text, index + 2); // `]:` for a definition, `](` for an inline image.
}

/** The destination starting at `index` (just after `](` or `]:`): inside angle brackets, or up to whitespace or an unbalanced parenthesis. */
export function destinationFrom(text: string, index: number) {
  while (/\s/.test(text[index] ?? "") && index < text.length) index++;
  const angle = text[index] === "<";
  const start = angle ? ++index : index;
  let parentheses = 0;
  for (; index < text.length; index++) {
    const char = text[index];
    if (char === "\\") { index++; continue; }
    if (angle) { if (char === ">") break; }
    else if (/\s/.test(char) || (char === ")" && parentheses === 0)) break;
    else if (char === "(") parentheses++;
    else if (char === ")") parentheses--;
  }
  return { start, end: index };
}

function imageOccurrences(markdown: string): ImageSource[] {
  const root = parser.parse(markdown) as Node;
  const definitions = new Map<string, Node>();
  const occurrences: ImageSource[] = [];
  function walk(node: Node, visit: (node: Node) => void) {
    visit(node);
    node.children?.forEach((child) => walk(child, visit));
  }
  walk(root, (node) => {
    if (node.type === "definition" && node.identifier && !definitions.has(node.identifier.toUpperCase())) {
      definitions.set(node.identifier.toUpperCase(), node);
    }
  });
  walk(root, (node) => {
    const target = node.type === "image" ? node
      : node.type === "imageReference" && node.identifier ? definitions.get(node.identifier.toUpperCase()) : undefined;
    if (target?.url && target.position) {
      const offset = target.position.start.offset ?? 0;
      const range = destinationRange(markdown.slice(offset, target.position.end.offset), target.type === "definition");
      occurrences.push({ source: target.url, start: offset + range.start, end: offset + range.end });
    }
    if (node.type === "html" && node.position) {
      const offset = node.position.start.offset ?? 0;
      const html = markdown.slice(offset, node.position.end.offset);
      const tags = /<!--[\s\S]*?-->|<(script|style|pre|code)\b[\s\S]*?<\/\1\s*>|<img\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
      for (const tag of html.matchAll(tags)) {
        if (!/^<img\b/i.test(tag[0])) continue;
        const attributes = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
        for (const attribute of tag[0].slice(4).matchAll(attributes)) {
          if (attribute[1].toLowerCase() !== "src" || !attribute[0].includes("=")) continue;
          const raw = attribute[2] ?? attribute[3] ?? attribute[4] ?? "";
          const valueOffset = attribute.index! + attribute[0].indexOf("=") + 1;
          const prefix = attribute[0].slice(attribute[0].indexOf("=") + 1).match(/^\s*["']?/)![0];
          const start = offset + tag.index! + 4 + valueOffset + prefix.length;
          occurrences.push({ source: decodeAttribute(raw), start, end: start + raw.length });
          break;
        }
      }
    }
  });
  return occurrences;
}

/**
 * The library path a `/api/files/raw/...` address names, or null for any
 * other address. Throws on a malformed one. Shared by the image checks
 * (storage/markdown-assets.ts) and the link rewrite of moves (move-rewrites.ts).
 */
export function rawFileSourcePath(source: string) {
  if (!source.startsWith("/api/files/raw/")) {
    return null;
  }

  return new URL(source, "http://libera.local").pathname
    .slice("/api/files/raw/".length)
    .split("/")
    .map(decodeURIComponent)
    .join("/");
}

/**
 * The notebook file a relative image source names, read as a link is: from
 * its note's folder, never past the note's notebook (`Notebook/figures/a.png`
 * for `figures/a.png` in `Notebook/post.md`). Null for a source that is not
 * such a path: an address, a data URI, an `_assets/…` path (the notebook's
 * own images, read from the notebook root: markdown-assets.ts), a path into
 * `_assets` or past the notebook, or a file that is not an image. The
 * source's percent-encoding is decoded here, once; `?query` and `#fragment`
 * are not part of the path.
 */
export function noteRelativeImagePath(documentPath: string, source: string): string | null {
  const value = source.trim();
  if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/|\\|#)/i.test(value)) return null;
  const segments = value.split(/[?#]/, 1)[0].split("/").map((segment) => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  });
  if (segments.some((segment) => /[\\/\0]/.test(segment))) return null;
  const meaningful = segments.filter((segment) => segment && segment !== ".");
  if (!meaningful.length || meaningful[0] === MARKDOWN_ASSETS_DIR) return null;
  const parts = documentPath.replace(/^\/+/, "").split("/").slice(0, -1);
  if (!parts.length || !parts[0]) return null;
  for (const segment of meaningful) {
    if (segment !== "..") parts.push(segment);
    else if (parts.length > 1) parts.pop();
    else return null;
  }
  const name = parts.at(-1)!;
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
  if (parts.length < 2 || parts[1] === MARKDOWN_ASSETS_DIR || !IMAGE_EXTENSIONS.has(extension)) return null;
  return parts.join("/");
}

/** The source that names `libraryPath` from `documentPath`'s folder (each segment percent-encoded as Markdown needs), or null when it is in another notebook. */
export function noteRelativeImageSource(documentPath: string, libraryPath: string): string | null {
  const from = documentPath.replace(/^\/+/, "").split("/").slice(0, -1);
  const to = libraryPath.replace(/^\/+/, "").split("/");
  if (!from.length || from[0] !== to[0] || to[1] === MARKDOWN_ASSETS_DIR) return null;
  let shared = 0;
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++;
  const relative = [...from.slice(shared).map(() => ".."), ...to.slice(shared)];
  const source = relative.map((segment) => segment === ".." ? segment : encodeURIComponent(segment).replace(/[()]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
  return noteRelativeImagePath(documentPath, source) === to.join("/") ? source : null;
}

/** A library file dragged from the notebook tree (notebook-panel.tsx) carries its library path as this type. */
export const LIBRARY_FILE_DRAG_MIME = "application/x-libera-file-path";

export function hasLibraryFileDrag(data: DataTransfer | null | undefined) {
  return Boolean(data && Array.from(data.types ?? []).includes(LIBRARY_FILE_DRAG_MIME));
}

/**
 * How a note names a library image it shows: from the note's folder when both
 * are in one notebook (the file itself, nothing copied), otherwise by the
 * image's library address.
 */
export function libraryImageSource(documentPath: string | null | undefined, libraryPath: string) {
  return (documentPath ? noteRelativeImageSource(documentPath, libraryPath) : null)
    ?? `/api/files/raw/${libraryPath.split("/").map(encodeURIComponent).join("/")}`;
}

/** An image dragged from the notebook tree onto a note, as the note names it, or null when what is dragged is not one. */
export function draggedLibraryImage(data: DataTransfer | null | undefined, documentPath: string | null | undefined): { src: string; alt: string } | null {
  const libraryPath = data?.getData(LIBRARY_FILE_DRAG_MIME)?.trim();
  return libraryPath ? libraryImage(documentPath, libraryPath) : null;
}

/** The image node for a library image file shown in a note (named from its folder when they share a notebook), or null when it is not an image. */
export function libraryImage(documentPath: string | null | undefined, libraryPath: string): { src: string; alt: string } | null {
  const name = libraryPath.split("/").at(-1) ?? "";
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
  if (!IMAGE_EXTENSIONS.has(extension)) return null;
  return { src: libraryImageSource(documentPath, libraryPath), alt: name.replace(/\.[^.]+$/, "") || "image" };
}

/** `![name](source)` for an image dragged from the notebook tree onto a note, or null when what is dragged is not one. */
export function draggedLibraryImageMarkdown(data: DataTransfer | null | undefined, documentPath: string | null | undefined): string | null {
  const image = draggedLibraryImage(data, documentPath);
  return image ? `![${image.alt.replace(/[[\]\\]/g, "\\$&")}](${image.src})` : null;
}

/** Includes reference images and HTML images, and excludes code examples. */
/** Every image's source, once per occurrence, in document order. */
export function markdownImageSourceOccurrences(markdown: string) {
  return imageOccurrences(markdown).map((image) => image.source);
}

export function markdownImageSources(markdown: string) {
  return [...new Set(imageOccurrences(markdown).map((image) => image.source))];
}

export function rewriteMarkdownImageSources(markdown: string, sources: Record<string, string>) {
  if (!Object.keys(sources).length) return markdown;
  const edits = new Map<number, ImageSource>();
  for (const image of imageOccurrences(markdown)) {
    if (Object.hasOwn(sources, image.source)) edits.set(image.start, image);
  }
  for (const image of [...edits.values()].sort((a, b) => b.start - a.start)) {
    markdown = markdown.slice(0, image.start) + sources[image.source] + markdown.slice(image.end);
  }
  return markdown;
}
