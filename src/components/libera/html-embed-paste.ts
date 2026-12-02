import { isHtmlEmbedSource } from "@/lib/html-embeds";
import { markdownImageSources } from "@/lib/markdown-image-sources";

// Copying an embed in the Visual editor puts the note it came from on the
// clipboard beside the Markdown, because the Markdown's `_assets/…` path is
// relative to the notebook: pasted into another notebook it names nothing.
// The paste then asks the server (POST /api/html-embeds/paste) to copy the
// bundles into the destination note's assets and rewrites the sources.

/** The note a copied selection came from; Chromium keeps custom types for pastes within the app. */
export const HTML_EMBED_SOURCE_NOTE_MIME = "application/x-libera-embed-source-note";

const notebookOf = (documentPath: string) => documentPath.split("/")[0];

/** Whether a copied selection holds an embed that a paste elsewhere may have to bring along. */
export function holdsRelativeHtmlEmbed(markdown: string) {
  return markdownImageSources(markdown).some(isRelativeEmbedSource);
}

function isRelativeEmbedSource(source: string) {
  return !source.startsWith("/") && isHtmlEmbedSource(source);
}

/**
 * The embed sources of pasted Markdown that the destination note cannot reach
 * as written: a note's own `_assets/…` path, pasted into a note of another
 * notebook. Pasting into the same note, or into one of the same notebook
 * (which reaches the bundle by the same path), needs nothing; nor do the asset
 * route and library addresses, which name their notebook.
 */
export function embedSourcesToBringAlong(markdown: string, fromDocument: string | null | undefined, toDocument: string) {
  if (!fromDocument || !fromDocument.includes("/") || notebookOf(fromDocument) === notebookOf(toDocument)) return [];
  return markdownImageSources(markdown).filter(isRelativeEmbedSource);
}
