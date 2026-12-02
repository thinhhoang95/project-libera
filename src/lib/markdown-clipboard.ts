import { generateJSON } from "@tiptap/core";
import { MarkdownManager } from "@tiptap/markdown";
import type { MathMarkerSettings } from "./math-markers";
import { createMathExtensions } from "./tiptap-math";
import { createMarkdownExtensions } from "./tiptap-markdown";
import { LIBERA_MARKDOWN_MIME } from "./markdown-clipboard-mime";

const serializers = new Map<string, MarkdownManager>();
const extensions = (mathMarkers: MathMarkerSettings = {}) => [
  ...createMarkdownExtensions(""),
  ...createMathExtensions(mathMarkers),
];

function serializerFor(mathMarkers: MathMarkerSettings) {
  const key = JSON.stringify([
    mathMarkers.inlineMathMarkers,
    mathMarkers.blockMathMarkers,
  ]);
  let serializer = serializers.get(key);
  if (!serializer) {
    serializer = new MarkdownManager({ extensions: extensions(mathMarkers) });
    serializers.set(key, serializer);
  }
  return serializer;
}

/** Convert rich clipboard HTML through the same schema used by the visual
 * editor, retaining supported structure and formatting while discarding DOM
 * that cannot be represented in a Markdown document. */
export function convertClipboardHtmlToMarkdown(
  html: string,
  mathMarkers: MathMarkerSettings = {},
): string {
  if (!html.trim()) return "";
  const configured = extensions(mathMarkers);
  return serializerFor(mathMarkers).serialize(generateJSON(html, configured));
}

// Code editors (VS Code, Cursor) put styled lines on the clipboard beside the
// plain text: divs and spans for colour only, which carry no document structure.
const SOURCE_WRAPPER_TAGS = new Set(["HTML", "HEAD", "BODY", "META", "STYLE", "DIV", "SPAN", "BR"]);

/** Clipboard HTML that only wraps plain source text, so its text/plain is the
 * thing to read as Markdown. */
export function isSourceWrapperHtml(html: string): boolean {
  const body = new window.DOMParser().parseFromString(html, "text/html").documentElement;
  return Array.from(body.querySelectorAll("*")).every((element) => SOURCE_WRAPPER_TAGS.has(element.tagName));
}

// Markdown that only shows as literal characters when an app displays the
// source rather than rendering it. Inline math needs no space inside its
// dollars, so prices such as "$5 and $10" do not count.
const LITERAL_MARKDOWN = [
  /\$[^\s$][^$\n]*?(?<=\S)\$/,
  /\\\(|\\\[/,
  /\*\*\S|__\S|`[^`\n]+`/,
  /\[[^\]\n]+\]\([^)\s]+\)/,
  /^\s{0,3}(?:#{1,6}\s|>\s|[-*+]\s+\S|\d+[.)]\s+\S|\|.*\|)/m,
];

// Markdown a word processor's plain text never holds: inline formatting,
// links, headings and math. List markers alone do not count, since Word and
// web pages write "1." and "-" into their plain text too.
const MARKDOWN_SOURCE = [...LITERAL_MARKDOWN.slice(0, 4), /^\s{0,3}#{1,6}\s/m];

const compact = (text: string) => text.replace(/[\s ​]+/g, "");

/** Text with the characters Markdown spends on syntax removed, so a rendered
 * page and its Markdown source read the same. */
function wording(text: string, markdown: boolean) {
  if (markdown) {
    text = text
      .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, "")
      .replace(/!?\[([^\]\n]*)\]\([^)\s]*(?:\s+"[^"\n]*")?\)/g, "$1");
  }
  return compact(text).replace(/[*_`#>$\\|:~-]+/g, "");
}

function visibleText(html: string) {
  const body = new window.DOMParser().parseFromString(html, "text/html").body;
  body.querySelectorAll("script, style, template").forEach((element) => element.remove());
  return body.textContent ?? "";
}

/** Clipboard HTML whose text/plain is the Markdown source of the same words:
 * an editor showing `$N_{crit}$` or `**bold**` literally, or an AI chat such
 * as Gemini that copies its rendered answer beside the Markdown it came from.
 * Converting that HTML would escape unrendered math into `$N\_{crit}$` and
 * keep the page's colours, so the plain text is the paste. */
export function isLiteralMarkdownHtml(html: string, plain: string | undefined): boolean {
  if (!plain || !LITERAL_MARKDOWN.some((pattern) => pattern.test(plain))) return false;
  const shown = visibleText(html);
  if (compact(shown) === compact(plain)) return true;
  return MARKDOWN_SOURCE.some((pattern) => pattern.test(plain)) && wording(shown, false) === wording(plain, true);
}

/** The clipboard HTML to convert to Markdown, or "" when the plain text is
 * the Markdown to paste (source wrapped in styling, shown literally, or
 * copied beside its rendering). */
export function clipboardHtmlToConvert(html: string | undefined, plain: string | undefined): string {
  if (!html?.trim()) return "";
  if (!plain?.trim()) return html;
  return isSourceWrapperHtml(html) || isLiteralMarkdownHtml(html, plain) ? "" : html;
}

/** Rendered citations, copied back as their source tokens. The Markdown
 * serializer would escape a token's brackets, so the clone carries a
 * placeholder of letters and digits that `restoreCitations` swaps back. */
type CitationTokens = { marker: string; raw: string[] };

function citationTokens(): CitationTokens {
  return { marker: `liberacite${Math.random().toString(36).slice(2, 10)}n`, raw: [] };
}

function restoreCitations(markdown: string, tokens: CitationTokens) {
  if (!tokens.raw.length) return markdown;
  return markdown.replace(new RegExp(`${tokens.marker}(\\d+)x`, "g"), (_, index: string) => tokens.raw[Number(index)] ?? "");
}

/** Clone only selected content, retaining its formatting ancestors. Math is an
 * atomic selection: copying any part copies the underlying LaTeX expression.
 * Citations are atomic too, and the generated bibliography is not source. */
function cloneSelected(node: Node, range: Range, citations: CitationTokens): Node | null {
  if (!range.intersectsNode(node)) return null;
  if (node.nodeType === Node.TEXT_NODE) {
    const start = range.startContainer === node ? range.startOffset : 0;
    let end = range.endContainer === node ? range.endOffset : node.textContent!.length;
    // Markdown rendering adds a final newline inside <pre><code>; Tiptap's
    // serializer supplies that newline itself.
    if (node.parentElement?.matches("pre > code") && end === node.textContent!.length && node.textContent!.endsWith("\n")) end--;
    return end > start ? node.ownerDocument!.createTextNode(node.textContent!.slice(start, end)) : null;
  }
  // By node type, not instanceof: a chat in a detached window has that window's element classes.
  if (node.nodeType !== Node.ELEMENT_NODE || (node as Element).namespaceURI !== "http://www.w3.org/1999/xhtml") return null;
  return cloneSelectedElement(node as HTMLElement, range, citations);
}

function cloneSelectedElement(node: HTMLElement, range: Range, citations: CitationTokens): Node | null {
  if (node.matches("[data-libera-bibliography]")) return null;
  if (node.matches("[data-libera-citation]")) {
    // getAttribute returns the token with the attribute's HTML escaping undone.
    citations.raw.push(node.getAttribute("data-libera-citation") ?? "");
    return node.ownerDocument.createTextNode(`${citations.marker}${citations.raw.length - 1}x`);
  }
  if (node.matches(".katex-display, .katex")) {
    const latex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (latex == null) return null;
    const math = node.ownerDocument.createElement(node.matches(".katex-display") ? "div" : "span");
    math.setAttribute("data-type", node.matches(".katex-display") ? "block-math" : "inline-math");
    math.setAttribute("data-latex", latex);
    return math;
  }
  const clone = node.cloneNode(false) as HTMLElement;
  for (const child of node.childNodes) {
    const selected = cloneSelected(child, range, citations);
    if (selected) clone.append(selected);
  }
  if (!clone.hasChildNodes() && !node.matches("br, hr, img, input")) return null;
  // ReactMarkdown's task-list markup differs from Tiptap's HTML schema.
  if (node.matches("li.task-list-item")) {
    clone.dataset.type = "taskItem";
    clone.dataset.checked = String(node.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked ?? false);
    clone.querySelector('input[type="checkbox"]')?.remove();
  }
  if (node.matches("ul.contains-task-list")) clone.dataset.type = "taskList";
  // Preserve numbering when a selection starts midway through an ordered list.
  if (node.matches("ol")) {
    const first = Array.from(node.children).findIndex((child) => range.intersectsNode(child) && cloneSelected(child, range, citationTokens()));
    clone.setAttribute("start", String(Number(node.getAttribute("start") ?? 1) + Math.max(0, first)));
  }
  if (node.matches("mark[data-markdown-highlight-color]")) clone.dataset.color = node.getAttribute("data-markdown-highlight-color")!;
  return clone;
}

export function getRenderedSelectionMarkdown(
  container: HTMLElement,
  range: Range,
  mathMarkers: MathMarkerSettings = {},
): string {
  const citations = citationTokens();
  const clone = cloneSelected(container, range, citations) as HTMLElement | null;
  if (!clone) return "";
  return restoreCitations(convertClipboardHtmlToMarkdown(clone.innerHTML, mathMarkers), citations);
}

type CopyEvent = Pick<ClipboardEvent, "clipboardData" | "preventDefault">;

export { LIBERA_MARKDOWN_MIME };

export function writeMarkdownClipboard(event: CopyEvent, markdown: string): boolean {
  if (!event.clipboardData || !markdown) return false;
  event.clipboardData.clearData();
  event.clipboardData.setData("text/plain", markdown);
  event.clipboardData.setData(LIBERA_MARKDOWN_MIME, markdown);
  event.preventDefault();
  return true;
}

/** Called on the chat log so a selection can span multiple responses. */
export function copyRenderedMarkdownSelection(
  container: HTMLElement,
  event: CopyEvent,
  mathMarkers: MathMarkerSettings = {},
): boolean {
  const selection = container.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return false;
  const markdown = Array.from(container.querySelectorAll<HTMLElement>("[data-copy-markdown]"))
    .filter((message) => range.intersectsNode(message))
    .map((message) => getRenderedSelectionMarkdown(message, range, mathMarkers))
    .filter(Boolean)
    .join("\n\n");
  return writeMarkdownClipboard(event, markdown);
}
