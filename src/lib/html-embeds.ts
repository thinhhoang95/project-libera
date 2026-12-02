import { MARKDOWN_ASSETS_DIR } from "@/lib/storage/constants";
import { HTML_EMBED_FOLDER_SUFFIX, markdownAssetSafeSegment } from "@/lib/storage/asset-names";

// HTML embeds (docs/features/charts-and-live-html.md): a complete HTML page
// kept beside a note and shown, running, where the note embeds it. The note
// embeds it as an image of an .html file, `![Title](_assets/…/name@html/name.html)`,
// so the asset rules that keep, move and check images keep its page too.
// The page's own scripts, styles and data sit in the same `…@html` folder (its
// bundle), and the frame may load any file of that folder. Free of Node
// imports: the editor, the preview and the server all use it.

// A bundle folder's name ends with HTML_EMBED_FOLDER_SUFFIX (`@html`). No
// note's assets folder can: those keep only letters, digits, ".", "_" and "-".
export { HTML_EMBED_FOLDER_SUFFIX };

const HTML_EXTENSION = /\.html?$/i;

/** Whether a file name is an HTML page (`.html` or `.htm`). */
export function isHtmlFileName(name: string) {
  return HTML_EXTENSION.test(name.trim());
}

/** One percent-decoding of a Markdown source's path segment; a lone `%` (not an escape) stays as written. */
function decodePath(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The asset path (decoded, `_assets/…`, as the serving side resolves it) a
 * relative source or the asset route's `asset` names, or null when serving
 * would refuse it: not under `_assets`, too short, or with an empty, `.` or
 * `..` segment. The one reading of a note's asset source that detection
 * (isHtmlEmbedSource) and serving (storage `embeddedPagePath`) share.
 */
export function htmlEmbedAssetPath(source: string) {
  const parts = source.trim().replace(/^\.\/+/, "").split("/").map(decodePath);
  if (parts.length < 3 || parts[0] !== MARKDOWN_ASSETS_DIR) return null;
  if (parts.some((part) => !part || part === "." || part === ".." || /[\\/\0]/.test(part))) return null;
  return parts.join("/");
}

/**
 * Whether a Markdown image source names an HTML page to embed, as the server
 * can serve it: a note's asset (`_assets/…`, or the asset route) or a library
 * file (`/api/files/raw/…`) ending in `.html` or `.htm`. A relative path
 * outside `_assets` (`site/index.html`) is an ordinary image link, not an
 * embed: serving only knows a note's assets and library raw addresses. Web
 * addresses are never embedded.
 */
export function isHtmlEmbedSource(source: string | null | undefined) {
  const value = String(source ?? "").trim();
  if (!value || value.startsWith("#") || value.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  if (value.startsWith("/api/markdown-assets/raw")) {
    try {
      const asset = htmlEmbedAssetPath(new URL(value, "http://libera.local").searchParams.get("asset") ?? "");
      return asset !== null && isHtmlFileName(asset);
    } catch {
      return false;
    }
  }
  if (value.startsWith("/")) {
    if (!value.startsWith("/api/files/raw/")) return false;
    return isHtmlFileName(decodePath(value.split(/[?#]/, 1)[0].split("/").at(-1) ?? ""));
  }
  const asset = htmlEmbedAssetPath(value.split(/[?#]/, 1)[0]);
  return asset !== null && isHtmlFileName(asset);
}

/** A bundle folder's name for a page or folder called `stem`: `chart` → `chart@html`. */
export function htmlEmbedFolderName(stem: string, attempt = 1) {
  const safe = markdownAssetSafeSegment(stem, "page");
  return `${attempt > 1 ? `${safe}-${attempt}` : safe}${HTML_EMBED_FOLDER_SUFFIX}`;
}

/** Whether a folder name is a bundle folder's (`…@html`). */
export function isHtmlEmbedFolderName(name: string) {
  return name.length > HTML_EMBED_FOLDER_SUFFIX.length && name.endsWith(HTML_EMBED_FOLDER_SUFFIX);
}

/**
 * The bundle folder an asset path sits in, as an asset path
 * (`_assets/notes/chart@html`), or null when it is in none.
 */
export function htmlEmbedBundleFolder(assetPath: string) {
  const parts = assetPath.split("/");
  if (parts[0] !== MARKDOWN_ASSETS_DIR) return null;
  const index = parts.findIndex((part, at) => at > 0 && at < parts.length - 1 && isHtmlEmbedFolderName(part));
  return index < 0 ? null : parts.slice(0, index + 1).join("/");
}

/**
 * An asset path as a Markdown destination: each segment percent-encoded, so
 * spaces and parentheses cannot end it, with `@` left readable.
 */
export function htmlEmbedMarkdownPath(assetPath: string) {
  return assetPath
    .split("/")
    .map((part) => encodeURIComponent(part).replace(/%40/g, "@").replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

/** The file name a source ends with, decoded once (`_assets/a/100%25@html/100%25.html` → `100%.html`). */
export function htmlEmbedFileName(source: string) {
  const value = source.startsWith("/api/markdown-assets/raw")
    ? (() => {
        try {
          return new URL(source, "http://libera.local").searchParams.get("asset") ?? "";
        } catch {
          return "";
        }
      })()
    : source.split(/[?#]/, 1)[0];
  return decodePath(value.split("/").filter(Boolean).at(-1) ?? "");
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

/**
 * A page's `<title>`, as text, or "" when it has none. Only the head is read:
 * a `<title>` in the body belongs to an SVG drawing, not to the page.
 */
export function htmlDocumentTitle(html: string) {
  const headEnd = html.search(/<\/head\s*>|<body\b|<svg\b/i);
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(headEnd < 0 ? html : html.slice(0, headEnd));
  if (!match) return "";
  return match[1]
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, entity: string) => {
      if (entity[0] !== "#") return NAMED_ENTITIES[entity.toLowerCase()] ?? original;
      const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : original;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The alt text a dropped page gets: its title, else its file name as words
 * (`route_graph-steps.html` → "route graph steps"). Brackets would end it.
 */
export function htmlEmbedAltText(title: string, fileName: string) {
  const text = (title || fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ")).replace(/[[\]\\]/g, "").replace(/\s+/g, " ").trim();
  return text.slice(0, 200);
}

/** What embedding a dropped page returns (POST /api/html-embeds). */
export type HtmlEmbedPayload = {
  /** The page's asset path, as written in the note. */
  assetPath: string;
  /** The page's `<title>`, or its file name: the embed's alt text. */
  alt: string;
  markdown: string;
};

/** Messages a frame's page sends its parent, tagged so other messages are not mistaken for them. */
export type HtmlEmbedFrameMessage =
  | { liberaHtmlEmbed: 1; type: "height"; height: number }
  | { liberaHtmlEmbed: 1; type: "ready" }
  | { liberaHtmlEmbed: 1; type: "error"; message: string }
  | { liberaHtmlEmbed: 1; type: "key"; key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean };

/** What the parent posts to a frame to have it measure and report again. */
export const HTML_EMBED_REPORT_REQUEST = "libera:report";

/** The class of an embed's box (placeholder or frame wrapper) in every view. */
export const HTML_EMBED_BOX_CLASS = "libera-html-embed-frame-box";

/**
 * Dispatched on an embed's box to have it mount now, however far it sits from
 * the viewport: a scroll restore sends it to the embeds in the block it
 * anchors to, whose provisional box may lie outside the observer's reach.
 */
export const HTML_EMBED_MOUNT_EVENT = "libera:html-embed-mount";

const HEIGHT_CACHE_LIMIT = 300;
const WIDTH_STEP = 16;

// Each embed's last measured height, so a remount (a tab or mode switch, a
// reload) starts every frame at its real height and a restored scroll position
// lands where it was saved. Keyed by note, source and rounded frame width: the
// same page at another width wraps differently. A bounded LRU. The width a
// remounting frame will have is not known while it renders, so the lookup uses
// the width of the last frame measured, which in one editor is every frame's.
const heightCache = new Map<string, number>();
let lastFrameWidth = 0;

function heightCacheKey(documentPath: string | undefined, source: string, width: number) {
  return `${documentPath ?? ""}\n${source}\n${Math.round(width / WIDTH_STEP) * WIDTH_STEP}`;
}

type HeightStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const HEIGHT_STORAGE_KEY = "libera:html-embed-heights";
const HEIGHT_PERSIST_DELAY_MS = 400;

// Persisted, so a cold start (an app reload) reserves measured heights before
// the saved scroll position is restored. Every access is guarded: storage can
// be missing, full or refuse access.
let heightStorage: HeightStorage | null | undefined;
let heightsLoaded = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function storage() {
  if (heightStorage === undefined) {
    try {
      heightStorage = typeof localStorage === "undefined" ? null : localStorage;
    } catch {
      heightStorage = null;
    }
  }
  return heightStorage;
}

function loadHeights() {
  if (heightsLoaded) return;
  heightsLoaded = true;
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(HEIGHT_STORAGE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return;
    const { width, entries } = parsed as { width?: unknown; entries?: unknown };
    if (typeof width === "number" && width > 0 && Array.isArray(entries)) {
      lastFrameWidth = width;
      for (const entry of entries.slice(-HEIGHT_CACHE_LIMIT)) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number" && entry[1] > 0) heightCache.set(entry[0], entry[1]);
      }
    }
  } catch {
    // Unreadable or corrupt: start empty.
  }
}

/** Writes the remembered heights now (they are written shortly after a change otherwise). */
export function flushHtmlEmbedHeights() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  try {
    storage()?.setItem(HEIGHT_STORAGE_KEY, JSON.stringify({ width: lastFrameWidth, entries: [...heightCache] }));
  } catch {
    // Full or blocked: the in-memory cache still works.
  }
}

function persistHeights() {
  if (persistTimer || !storage()) return;
  persistTimer = setTimeout(flushHtmlEmbedHeights, HEIGHT_PERSIST_DELAY_MS);
}

/** The height this page last measured at the current frame width, or null. */
export function cachedHtmlEmbedHeight(documentPath: string | undefined, source: string) {
  loadHeights();
  if (!lastFrameWidth) return null;
  const key = heightCacheKey(documentPath, source, lastFrameWidth);
  const height = heightCache.get(key);
  if (height === undefined) return null;
  heightCache.delete(key);
  heightCache.set(key, height);
  return height;
}

/** Remembers a page's measured height at a frame width (px). */
export function rememberHtmlEmbedHeight(documentPath: string | undefined, source: string, width: number, height: number) {
  if (!(width > 0) || !(height > 0)) return;
  loadHeights();
  const widthChanged = lastFrameWidth !== width;
  lastFrameWidth = width;
  const key = heightCacheKey(documentPath, source, width);
  if (!widthChanged && heightCache.get(key) === height) return;
  heightCache.delete(key);
  heightCache.set(key, height);
  while (heightCache.size > HEIGHT_CACHE_LIMIT) {
    const oldest = heightCache.keys().next().value;
    if (oldest === undefined) break;
    heightCache.delete(oldest);
  }
  persistHeights();
}

/** Forgets every remembered height in memory; `store` replaces the storage (tests), null for none. */
export function resetHtmlEmbedHeightCache(store?: HeightStorage | null) {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  heightCache.clear();
  lastFrameWidth = 0;
  heightsLoaded = false;
  if (store !== undefined) heightStorage = store;
}

export function htmlEmbedHeightCacheSize() {
  loadHeights();
  return heightCache.size;
}

/** The height a page that fills its frame's window (`100vh`, `height: 100%`) settles at. */
export const HTML_EMBED_FULL_WINDOW_HEIGHT = 480;

/**
 * The sizing rule, as ES5 source: the bootstrap runs it inside the page, and
 * `nextHtmlEmbedHeight` compiles the same text for tests, so they cannot drift.
 * (A string, not a function whose source is read back, because the build
 * rewrites function bodies.)
 *
 * `liberaNextHeight(state, viewport, content, force)` takes the previous state
 * (null at first), the frame's viewport height and the page's measured height,
 * and returns `{ state, height }`, `height` being what to report or null for
 * nothing. A page whose height follows the frame's own viewport (`min-height:
 * 100vh` plus margins grows by its margins at each step) is seen when a
 * viewport change comes back as the same change in the page: the height then
 * locks at FULL_WINDOW or the measured height if larger, and stays until the
 * page's height stops tracking the viewport. A page exactly as tall as the
 * frame is probed once with FULL_WINDOW, which tells a full-window app from a
 * page that is merely that tall. Ordinary pages report their measured height.
 */
const HTML_EMBED_SIZER_SOURCE = `function liberaNextHeight(state, viewport, content, force) {
  var FULL = ${HTML_EMBED_FULL_WINDOW_HEIGHT};
  var v = Math.round(viewport), m = Math.ceil(content);
  if (!(m > 0)) return { state: state, height: null };
  if (!state) {
    if (v > 0 && Math.abs(m - v) <= 1 && v < FULL) return { state: { v: v, m: m, reported: FULL, probed: true, lockGap: null }, height: FULL };
    return { state: { v: v, m: m, reported: m, probed: false, lockGap: null }, height: m };
  }
  var next = { v: v, m: m, reported: state.reported, probed: state.probed, lockGap: state.lockGap };
  if (state.lockGap !== null && Math.abs(m - v - state.lockGap) <= 1) return { state: next, height: force ? next.reported : null };
  next.lockGap = null;
  var viewportChange = v - state.v, contentChange = m - state.m;
  var height = m;
  if (viewportChange !== 0 && Math.abs(contentChange - viewportChange) <= 1) {
    next.lockGap = m - v;
    height = Math.max(m, FULL);
  }
  if (height === next.reported && !force) return { state: next, height: null };
  next.reported = height;
  return { state: next, height: height };
}`;

export type HtmlEmbedSizerState = { v: number; m: number; reported: number; probed: boolean; lockGap: number | null };
type HtmlEmbedSizer = (
  state: HtmlEmbedSizerState | null,
  viewport: number,
  content: number,
  force?: boolean,
) => { state: HtmlEmbedSizerState | null; height: number | null };

let compiledSizer: HtmlEmbedSizer | null = null;

/** The sizing rule the bootstrap applies (see HTML_EMBED_SIZER_SOURCE), for tests and tools. */
export function nextHtmlEmbedHeight(state: HtmlEmbedSizerState | null, viewport: number, content: number, force = false) {
  // Compiled on first use, so the browser bundle never evaluates code.
  compiledSizer ??= new Function(`${HTML_EMBED_SIZER_SOURCE}\nreturn liberaNextHeight;`)() as HtmlEmbedSizer;
  return compiledSizer(state, viewport, content, force);
}

/**
 * The page's height as ES5 source (the bootstrap runs it; `measureHtmlEmbedPage`
 * compiles the same text for tests): the lowest edge of the page, counting the
 * body's own offset and margin, the root's box, the body's scrollable overflow
 * and every laid-out element, so absolutely positioned content that grows
 * inside a fixed-size body is measured. Elements under a fixed-position
 * ancestor are skipped: they follow the window, not the page (a toast or a
 * hidden drawer below the window would otherwise count). Only elements that
 * would raise the result are checked for a fixed ancestor, so the scan stays
 * cheap, and it stops at SCAN_LIMIT elements.
 */
const HTML_EMBED_MEASURE_SOURCE = `function liberaMeasure(win, doc) {
  var SCAN_LIMIT = 4000;
  var body = doc.body, root = doc.documentElement;
  if (!body) return 0;
  var scrollY = win.pageYOffset || 0;
  var bodyRect = body.getBoundingClientRect();
  var bodyStyle = win.getComputedStyle(body);
  var best = bodyRect.bottom + scrollY + (parseFloat(bodyStyle.marginBottom) || 0);
  best = Math.max(best, bodyRect.top + scrollY + body.scrollHeight);
  if (root) best = Math.max(best, root.getBoundingClientRect().bottom + scrollY);
  var all = root ? root.getElementsByTagName("*") : [];
  var count = Math.min(all.length, SCAN_LIMIT);
  for (var i = 0; i < count; i++) {
    var element = all[i];
    if (element === body) continue;
    var rect = element.getBoundingClientRect();
    if (!rect.width && !rect.height) continue;
    var bottom = rect.bottom + scrollY;
    if (bottom <= best) continue;
    var fixed = false;
    for (var node = element; node && node !== body && node !== root; node = node.parentElement) {
      if (win.getComputedStyle(node).position === "fixed") { fixed = true; break; }
    }
    if (!fixed) best = bottom;
  }
  return Math.ceil(best);
}`;

type HtmlEmbedMeasure = (win: unknown, doc: unknown) => number;
let compiledMeasure: HtmlEmbedMeasure | null = null;

/** The measurement the bootstrap takes (see HTML_EMBED_MEASURE_SOURCE), for tests; `win` and `doc` are a window and document, or fakes. */
export function measureHtmlEmbedPage(win: unknown, doc: unknown) {
  compiledMeasure ??= new Function(`${HTML_EMBED_MEASURE_SOURCE}\nreturn liberaMeasure;`)() as HtmlEmbedMeasure;
  return compiledMeasure(win, doc);
}

/**
 * The keys a page may pass on to a presentation: its navigation keys. The
 * parent applies this again, so a page cannot reach the deck's other
 * shortcuts (overview, blank screen, speaker view, timer).
 */
export function isHtmlEmbedPresenterKey(message: { key?: unknown; altKey?: unknown; ctrlKey?: unknown; metaKey?: unknown }) {
  if (message.altKey || message.ctrlKey || message.metaKey) return false;
  return typeof message.key === "string" && PRESENTER_KEYS.has(message.key);
}

const PRESENTER_KEYS = new Set([" ", "Enter", "ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "PageDown", "PageUp", "Home", "End", "Backspace", "Escape", "n", "N", "p", "P"]);

/**
 * The script put at the top of an embedded page. It tells the note how tall
 * the page is (so the frame fits it), when it has loaded (PDF export waits),
 * its script errors, failed resources and unhandled rejections (a handful per
 * load), and navigation keys pressed outside interactive controls (so a
 * presentation still moves). It runs before the page's own scripts and adds
 * to the page only its listeners and `window.libera`, whose `hold()` and
 * `release()` let a page keep PDF export waiting while it works (see the docs,
 * "Embedded HTML pages"). It measures again when the frame resizes, fonts and
 * images load, and the page's DOM changes.
 */
export const HTML_EMBED_BOOTSTRAP = `(function () {
  if (window.parent === window) return;
  ${HTML_EMBED_SIZER_SOURCE}
  ${HTML_EMBED_MEASURE_SOURCE}
  var post = function (message) { message.liberaHtmlEmbed = 1; try { window.parent.postMessage(message, "*"); } catch (error) {} };
  var sizer = null;
  var report = function (force) {
    var step = liberaNextHeight(sizer, window.innerHeight, liberaMeasure(window, document), force === true);
    sizer = step.state;
    if (step.height !== null) post({ type: "height", height: step.height });
  };
  var pending = 0;
  var schedule = function () {
    if (pending) return;
    pending = setTimeout(function () { pending = 0; report(false); }, 50);
  };
  var observe = function () {
    if (!document.body) return;
    var observer = new ResizeObserver(function () { report(false); });
    observer.observe(document.documentElement);
    observer.observe(document.body);
    if (typeof MutationObserver === "function") {
      new MutationObserver(schedule).observe(document.documentElement, { attributes: true, characterData: true, childList: true, subtree: true });
    }
    report(false);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", observe); else observe();
  document.addEventListener("load", schedule, true);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule, function () {});
  var loaded = false, holds = 0;
  var maybeReady = function () { if (loaded && holds === 0) { report(false); post({ type: "ready" }); } };
  window.addEventListener("load", function () { setTimeout(function () { loaded = true; maybeReady(); }, 60); });
  var release = function () { if (holds > 0) { holds--; maybeReady(); } };
  var hold = function () {
    holds++;
    var released = false;
    return function () { if (!released) { released = true; release(); } };
  };
  try { if (!window.libera) window.libera = { hold: hold, release: release }; } catch (error) {}
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent || event.data !== ${JSON.stringify(HTML_EMBED_REPORT_REQUEST)}) return;
    report(true);
    if (loaded && holds === 0) post({ type: "ready" });
  });
  var diagnostics = 0;
  var diagnose = function (message) {
    if (diagnostics >= 5) return;
    diagnostics++;
    post({ type: "error", message: String(message).slice(0, 300) });
  };
  window.addEventListener("error", function (event) { diagnose(event.message || "Script error"); });
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    diagnose("Unhandled promise rejection: " + (reason && reason.message ? reason.message : reason));
  });
  document.addEventListener("error", function (event) {
    var target = event.target;
    if (!target || !/^(SCRIPT|LINK|IMG|AUDIO|VIDEO)$/.test(target.tagName || "")) return;
    diagnose("Failed to load " + String(target.tagName).toLowerCase() + " " + (target.currentSrc || target.src || target.href || ""));
  }, true);
  var interactive = function (target) {
    var tabindex = target.getAttribute && target.getAttribute("tabindex");
    if (tabindex !== null && tabindex !== undefined && parseInt(tabindex, 10) >= 0) return true;
    for (var node = target; node && node.nodeType === 1; node = node.parentElement) {
      if (node.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|A|SUMMARY|VIDEO|AUDIO|IFRAME|OBJECT|EMBED)$/.test(node.tagName || "")) return true;
      var role = node.getAttribute && node.getAttribute("role");
      if (role && /^(button|textbox|searchbox|combobox|listbox|option|slider|spinbutton|menuitem|menuitemcheckbox|menuitemradio|tab|switch|checkbox|radio|link|scrollbar|tree|treeitem|grid|gridcell|application)$/.test(role)) return true;
    }
    return false;
  };
  window.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.isComposing || interactive(event.target || document.body)) return;
    post({ type: "key", key: event.key, shiftKey: event.shiftKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey });
  });
})();`;

/** Elements that can precede `<head>`, or sit in a head that has no `<head>` tag. */
const HEAD_PREFIX_TAGS = new Set(["html", "head", "meta", "link", "base"]);

/**
 * Where the bootstrap goes: just after the real `<head …>` tag, else after
 * `<html …>`, else after the doctype, else 0. Comments are skipped, and a
 * `>` inside a quoted attribute does not end a tag.
 */
function htmlEmbedInsertionPoint(html: string) {
  let doctypeEnd = -1;
  let htmlEnd = -1;
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close < 0) break;
      at = close + 3;
      continue;
    }
    const tag = /^<(!doctype|\/?[a-z][a-z0-9-]*)/i.exec(html.slice(open, open + 40));
    if (!tag) {
      at = open + 1;
      continue;
    }
    let end = open + tag[0].length;
    let quote = "";
    for (; end < html.length; end += 1) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === ">") {
        break;
      }
    }
    if (end >= html.length) break;
    end += 1;
    const name = tag[1].toLowerCase();
    if (name === "!doctype") doctypeEnd = end;
    else if (name === "head") return end;
    else if (name === "html") htmlEnd = end;
    else if (!HEAD_PREFIX_TAGS.has(name.replace(/^\//, ""))) break;
    at = end;
  }
  return htmlEnd >= 0 ? htmlEnd : doctypeEnd >= 0 ? doctypeEnd : 0;
}

/**
 * The page with the bootstrap script first in its head (after `<head>`, else
 * after `<html>` or the doctype), so the doctype still comes first and the
 * page keeps standards mode.
 */
export function injectHtmlEmbedBootstrap(html: string, script = HTML_EMBED_BOOTSTRAP) {
  const tag = `<script data-libera-embed>${script}</script>`;
  const at = htmlEmbedInsertionPoint(html);
  return `${html.slice(0, at)}${tag}${html.slice(at)}`;
}

/**
 * The file a bundle copied out of a shared notebook carries in its root
 * (`{"shared": true}`): the page is still a collaborator's, so it gets no
 * network wherever the copy sits. Hidden, so the file route never serves it.
 */
export const HTML_EMBED_ORIGIN_MARKER = ".libera-embed-origin.json";

/**
 * The iframe `sandbox` (and the CSP `sandbox`) of a page. Scripts always. A
 * page that may use the network (own notebooks) also gets forms and popups
 * (links with `target=_blank` go to the system browser in the app). A page
 * with no network gets scripts alone. `allow-modals` is never granted: an
 * alert() or confirm() from a page would block the note's window, and
 * `allow-same-origin` and `allow-top-navigation` never are.
 */
export function htmlEmbedSandbox(network: boolean) {
  return network ? "allow-scripts allow-forms allow-popups" : "allow-scripts";
}

/**
 * The iframe `allow` (permissions policy) of a page: fullscreen (a
 * presentation) and clipboard-write (a copy button) for own notebooks only;
 * nothing for a page with no network. Camera, microphone, geolocation and
 * the rest are never delegated.
 */
export function htmlEmbedFrameAllow(network: boolean) {
  return network ? "fullscreen; clipboard-write" : "";
}

/**
 * A `Range: bytes=…` request against a file of `size` bytes: the inclusive
 * range to send, "unsatisfiable" (416), or null when the header is absent,
 * not a single byte range, or malformed (the whole file is sent).
 */
export function parseByteRange(header: string | null | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header ?? "");
  if (!match) return null;
  const [, first, last] = match;
  if (!first && !last) return null;
  if (!first) {
    const suffix = Number(last);
    if (suffix === 0) return "unsatisfiable";
    return size === 0 ? "unsatisfiable" : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  if (last && Number(last) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end };
}

/**
 * The Content-Security-Policy of an embedded page. `sandbox` keeps it in an
 * opaque origin even when opened on its own. `base` is the bundle's address
 * ending in `/`: as a source with a path it matches every URL under it and
 * nothing else on the server (`'self'` would let a page reach the app's own
 * API); relative addresses in the page resolve there. `allowNetwork` adds
 * https: (own notebooks only).
 */
export function htmlEmbedContentSecurityPolicy({ allowNetwork, base }: { allowNetwork: boolean; base: string }) {
  const self = base.endsWith("/") ? base : `${base}/`;
  const net = allowNetwork ? " https:" : "";
  return [
    `sandbox ${htmlEmbedSandbox(allowNetwork)}`,
    "default-src 'none'",
    `script-src ${self} 'unsafe-inline' 'unsafe-eval' blob: data:${net}`,
    `style-src ${self} 'unsafe-inline' data:${net}`,
    `img-src ${self} data: blob:${net}`,
    `font-src ${self} data:${net}`,
    `media-src ${self} data: blob:${net}`,
    `connect-src ${self} data: blob:${net}`,
    `worker-src ${self} blob:`,
    `frame-src ${self} data: blob:${net}`,
    `form-action ${self}`,
  ].join("; ");
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".pdf": "application/pdf",
};

/** The Content-Type a bundle file is served with. */
export function htmlEmbedContentType(name: string) {
  const extension = /\.[^./]+$/.exec(name.toLowerCase())?.[0] ?? "";
  return CONTENT_TYPES[extension] ?? "application/octet-stream";
}
