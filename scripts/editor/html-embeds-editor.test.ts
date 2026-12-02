import "./setup.cjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { MarkdownRenderer } from "../../src/components/markdown-renderer";
import { htmlEmbedErrorInfo } from "../../src/components/libera/html-embed-errors";
import { embedSourcesToBringAlong, holdsRelativeHtmlEmbed } from "../../src/components/libera/html-embed-paste";
import { isHtmlEmbedSource } from "../../src/lib/html-embeds";
import { safeImageUrl } from "../../src/lib/markdown-sanitize";
import { rewriteMarkdownImageSources } from "../../src/lib/markdown-image-sources";
import { copyHtmlEmbedsForPaste, htmlEmbedFrameUrl, planHtmlEmbedBundle, writeMarkdownHtmlEmbed } from "../../src/lib/storage/html-embeds";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { filePathFromParts } from "../../src/lib/storage/paths";
import { DroppedFolderTooLargeError, holdsHtmlPage, isSkippedDroppedDirectory, readDroppedEntries } from "../../src/components/libera/html-embed-drop";
import { htmlEmbedLibraryPath, htmlEmbedSourceHref } from "../../src/components/libera/tiptap-html-embed-view";
import { htmlEmbedBundleLibraryPath } from "../../src/lib/html-embed-links";

// Fake FileSystemEntry trees, as a folder drop gives them.
type Node = { name: string; children?: Node[] };

function entry(node: Node): FileSystemEntry {
  if (node.children) {
    return {
      name: node.name,
      isFile: false,
      isDirectory: true,
      createReader: () => {
        let done = false;
        return {
          readEntries: (resolve: (entries: FileSystemEntry[]) => void) => {
            const batch = done ? [] : (node.children ?? []).map(entry);
            done = true;
            resolve(batch);
          },
        };
      },
    } as unknown as FileSystemEntry;
  }
  return {
    name: node.name,
    isFile: true,
    isDirectory: false,
    file: (resolve: (file: File) => void) => resolve(new File(["x"], node.name)),
  } as unknown as FileSystemEntry;
}

test("Edit HTML names a bundle page by its library path, from every kind of source", () => {
  const doc = "Notes/sub/analysis.md";
  const bundle = "Notes/_assets/sub/analysis/chart@html/chart.html";
  assert.equal(htmlEmbedLibraryPath(doc, "_assets/sub/analysis/chart@html/chart.html"), bundle);
  assert.equal(htmlEmbedLibraryPath(doc, "_assets/sub/analysis/chart%40html/my%20chart.html"), "Notes/_assets/sub/analysis/chart@html/my chart.html");
  assert.equal(
    htmlEmbedLibraryPath(doc, `/api/markdown-assets/raw?document=${encodeURIComponent(doc)}&asset=${encodeURIComponent("_assets/sub/analysis/chart@html/chart.html")}`),
    bundle,
  );
  assert.equal(htmlEmbedLibraryPath(doc, "/api/files/raw/Other/pages/report.html"), "Other/pages/report.html");
  assert.equal(htmlEmbedLibraryPath(doc, "/elsewhere/page.html"), null);
  assert.equal(htmlEmbedLibraryPath(doc, "../../escape.html"), null);
});

test("the href is percent-encoded and opens through the library path check", () => {
  const href = htmlEmbedSourceHref("Notes/a.md", "_assets/a/my%20chart@html/my%20chart.html");
  assert.equal(href, "Notes/_assets/a/my%20chart%40html/my%20chart.html");
  assert.equal(htmlEmbedBundleLibraryPath(href ?? ""), "Notes/_assets/a/my chart@html/my chart.html");
  assert.equal(htmlEmbedBundleLibraryPath("Notes/_assets/a/a.py"), "Notes/_assets/a/a.py");
  // Anything else is for the file tree.
  assert.equal(htmlEmbedBundleLibraryPath("Notes/sub/other.md"), null);
  assert.equal(htmlEmbedBundleLibraryPath("../Notes/_assets/a/chart@html/chart.html"), null);
});

test("a dropped folder skips hidden folders before entering them", async () => {
  let entered = false;
  const hidden = entry({ name: ".cache", children: [{ name: "big.bin" }] });
  const original = (hidden as unknown as { createReader: () => unknown }).createReader;
  (hidden as unknown as { createReader: () => unknown }).createReader = () => {
    entered = true;
    return original();
  };
  const site = entry({
    name: "site",
    children: [{ name: "index.html" }, { name: "app.js" }, { name: ".DS_Store" }, { name: "node_modules", children: [{ name: "x.js" }] }, { name: "__MACOSX", children: [{ name: "._a" }] }, { name: "css", children: [{ name: "a.css" }] }],
  });
  // The hidden folder sits beside the page, inside the dropped folder.
  const root = {
    name: "root",
    isFile: false,
    isDirectory: true,
    createReader: () => {
      let done = false;
      return { readEntries: (resolve: (entries: FileSystemEntry[]) => void) => { const batch = done ? [] : [site, hidden]; done = true; resolve(batch); } };
    },
  } as unknown as FileSystemEntry;
  const files = await readDroppedEntries([root]);
  assert.deepEqual(files.map((file) => file.path).sort(), ["root/site/app.js", "root/site/css/a.css", "root/site/index.html"]);
  assert.equal(entered, false);
  assert.equal(isSkippedDroppedDirectory(".git"), true);
  assert.equal(isSkippedDroppedDirectory("assets"), false);
});

test("a folder over the file limit is refused, not cut short", async () => {
  const children = Array.from({ length: 6 }, (_, index) => ({ name: `f${index}.js` }));
  await assert.rejects(readDroppedEntries([entry({ name: "big", children })], 5), (error) => error instanceof DroppedFolderTooLargeError && error.limit === 5);
  const exact = await readDroppedEntries([entry({ name: "ok", children: children.slice(0, 5) })], 5);
  assert.equal(exact.length, 5);
});

test("only an .html among the files makes an embed", () => {
  assert.equal(holdsHtmlPage([{ name: "a.png" }, { name: "b.png" }]), false);
  assert.equal(holdsHtmlPage([{ name: "a.png" }, { name: "page.html" }]), true);
  assert.equal(holdsHtmlPage([{ name: "x", path: "site/index.htm" }]), true);
});

// ---- Round two: renderer nesting, one source parser, paste across notebooks, error codes ----

const dom = new JSDOM("<!doctype html><html><body></body></html>");
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "DOMParser", "MutationObserver", "getComputedStyle"] as const) Object.defineProperty(globalThis, key, { value: key === "getComputedStyle" ? dom.window.getComputedStyle.bind(dom.window) : dom.window[key], configurable: true });
after(() => dom.window.close());

const PAGE_SRC = "_assets/a/chart@html/chart.html";
const VOID = new Set(["img", "br", "hr", "input", "col", "meta", "link", "source", "wbr"]);
const TEXT_ONLY = new Set(["p", "span", "a", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em"]);

/** Block elements and buttons found inside an element that takes text only (static markup, so no parser has fixed it up). */
function nestingViolations(html: string) {
  const stack: string[] = [];
  const violations: string[] = [];
  for (const match of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*?(\/?)>/gi)) {
    const [, closing, name, selfClosing] = match;
    const tag = name.toLowerCase();
    if (VOID.has(tag) || selfClosing) continue;
    if (closing) {
      stack.splice(stack.lastIndexOf(tag) >= 0 ? stack.lastIndexOf(tag) : stack.length);
      continue;
    }
    if ((tag === "div" || tag === "button") && stack.some((open) => TEXT_ONLY.has(open))) violations.push(`<${tag}> inside <${stack.filter((open) => TEXT_ONLY.has(open)).join("><")}>`);
    stack.push(tag);
  }
  return violations;
}

const render = (content: string, extra: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(MarkdownRenderer, {
  content,
  documentPath: "Notes/a.md",
  renderHtmlEmbed: ({ title }: { title: string }) => createElement("div", { className: "frame" }, createElement("button", null, `run ${title}`)),
  ...extra,
}));

test("a page on a line of its own, or several, is a block with nothing invalid around it", () => {
  assert.equal(nestingViolations("<p>a<div><button>x</button></div></p><a><span><div></div></span></a>").length, 3, "the check itself sees invalid nesting");
  const one = render(`![One](${PAGE_SRC})`);
  assert.ok(one.includes("run One"), one);
  assert.deepEqual(nestingViolations(one), []);
  assert.ok(!/<p[ >]/.test(one), "no paragraph wraps a block");
  const two = render(`![One](${PAGE_SRC}) ![Two](_assets/a/other@html/other.html)`);
  assert.ok(two.includes("run One") && two.includes("run Two"), two);
  assert.deepEqual(nestingViolations(two), []);
});

test("an embed among text, in a link or in a heading is named, not run, and nests validly", () => {
  const among = render(`See ![Chart](${PAGE_SRC}) here`);
  assert.ok(among.includes("[Chart]") && !among.includes("run Chart"), among);
  assert.deepEqual(nestingViolations(among), []);
  const linked = render(`[![Chart](${PAGE_SRC})](https://example.com/x)`);
  assert.ok(linked.includes("[Chart]") && !linked.includes("run Chart"), linked);
  assert.deepEqual(nestingViolations(linked), []);
  const heading = render(`# ![Chart](${PAGE_SRC})`);
  assert.ok(heading.includes("[Chart]") && !heading.includes("run Chart"), heading);
  assert.deepEqual(nestingViolations(heading), []);
  const mixed = render(`![One](${PAGE_SRC}) and ![Two](_assets/a/other@html/other.html)`);
  assert.deepEqual(nestingViolations(mixed), []);
  assert.ok(!mixed.includes("run One") && mixed.includes("[One]") && mixed.includes("[Two]"), mixed);
});

test("where images are not drawn (AI chat), an embed still shows as its [title]", () => {
  const chat = render(`![Chart](${PAGE_SRC})`, { renderImages: false });
  assert.ok(chat.includes("[Chart]") && !chat.includes("run Chart"), chat);
  const untitled = render("![](" + PAGE_SRC + ")", { renderImages: false });
  assert.ok(untitled.includes("[chart.html]"), untitled);
  assert.ok(!render("![Photo](_assets/a/photo.png)", { renderImages: false }).includes("[Photo]"), "ordinary images stay out of text-only renders");
});

test("detection accepts what serving accepts: an embed is a note asset or a library raw address", () => {
  assert.equal(isHtmlEmbedSource("site/index.html"), false);
  assert.equal(isHtmlEmbedSource("../x.html"), false);
  assert.equal(isHtmlEmbedSource("_assets/x.html"), false, "too short to name a note's asset");
  assert.equal(isHtmlEmbedSource("_assets/a/../b/x.html"), false);
  assert.equal(isHtmlEmbedSource("./_assets/a/x@html/x.html"), true);
  assert.equal(isHtmlEmbedSource("_assets/a/x@html/100%25.html"), true);
  assert.equal(isHtmlEmbedSource(`/api/markdown-assets/raw?document=Notes%2Fa.md&asset=${encodeURIComponent("site/index.html")}`), false);
  assert.equal(isHtmlEmbedSource(`/api/markdown-assets/raw?document=Notes%2Fa.md&asset=${encodeURIComponent("_assets/a/x@html/x.html")}`), true);
  assert.equal(isHtmlEmbedSource("/api/files/raw/Notes/site/index.html"), true);
  // The ordinary image beside it is untouched.
  assert.equal(isHtmlEmbedSource("site/photo.png"), false);
});

test("the preview sanitizer keeps a library page's raw address for an embed, and no other raw file", () => {
  assert.equal(safeImageUrl("/api/files/raw/Notes/site/index.html", "shared"), "/api/files/raw/Notes/site/index.html");
  assert.equal(safeImageUrl("/api/files/raw/Notes/photo.png", "shared"), null);
  assert.equal(safeImageUrl("/api/files/raw/Notes/site/index.html", "local"), "/api/files/raw/Notes/site/index.html");
});

test("names that differ only by case are refused, naming the clash; the same path twice is one file", () => {
  assert.throws(
    () => planHtmlEmbedBundle([{ path: "site/index.html", size: 1 }, { path: "site/Data.json", size: 1 }, { path: "site/data.json", size: 1 }]),
    (error: unknown) => (error as { clientCode?: string }).clientCode === "htmlEmbedCaseClash" && /Data\.json/.test((error as Error).message) && /data\.json/.test((error as Error).message),
  );
  const plan = planHtmlEmbedBundle([{ path: "index.html", size: 1 }, { path: "index.html", size: 1 }]);
  assert.equal(plan.files.length, 1);
});

test("the embed routes' refusals carry stable codes the interface translates", () => {
  const code = (run: () => unknown) => {
    try { run(); } catch (error) { return error as { clientCode?: string; clientParams?: Record<string, number> }; }
    return assert.fail("did not throw");
  };
  assert.equal(code(() => planHtmlEmbedBundle([{ path: "a.js", size: 1 }])).clientCode, "htmlEmbedNoPage");
  const many = code(() => planHtmlEmbedBundle([{ path: "index.html", size: 1 }, ...Array.from({ length: 600 }, (_, index) => ({ path: `f${index}.js`, size: 1 }))]));
  assert.equal(many.clientCode, "htmlEmbedTooManyFiles");
  assert.equal(many.clientParams?.limit, 500);
  const big = code(() => planHtmlEmbedBundle([{ path: "index.html", size: 101 * 1024 * 1024 }]));
  assert.equal(big.clientCode, "htmlEmbedTooLarge");
  assert.equal(big.clientParams?.mb, 100);
  for (const clientCode of ["htmlEmbedTooManyFiles", "htmlEmbedTooLarge", "htmlEmbedNoPage", "htmlEmbedUntitled", "htmlEmbedShared", "htmlEmbedPageMissing", "htmlEmbedInvalidAddress", "htmlEmbedCaseClash"]) {
    assert.ok(htmlEmbedErrorInfo({ clientCode })?.key, clientCode);
  }
  assert.equal(htmlEmbedErrorInfo(new Error("other")), null);
  assert.deepEqual(htmlEmbedErrorInfo({ clientCode: "htmlEmbedTooManyFiles", clientParams: { limit: 500 } }), { key: "errorTooManyFiles", values: { limit: 500 } });
});

async function withLibrary(run: () => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-html-embeds-editor-"));
  const previous = process.env.LIBERA_DATA_DIR;
  process.env.LIBERA_DATA_DIR = directory;
  try {
    await createNotebook("Notes");
    await createNotebook("Other");
    await run();
  } finally {
    if (previous === undefined) delete process.env.LIBERA_DATA_DIR;
    else process.env.LIBERA_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

async function note(relative: string, content = "# Note\n") {
  const [notebook, ...parts] = relative.split("/");
  const target = filePathFromParts(notebook, parts);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

test("an untitled note, a missing page and a bad address give codes, not storage errors", () => withLibrary(async () => {
  await assert.rejects(writeMarkdownHtmlEmbed("untitled-1234.md", [{ file: new File(["<p>x</p>"], "x.html"), path: "x.html" }]), (error: unknown) => (error as { clientCode?: string }).clientCode === "htmlEmbedUntitled");
  await assert.rejects(htmlEmbedFrameUrl("untitled-1234.md", PAGE_SRC), (error: unknown) => (error as { clientCode?: string }).clientCode === "htmlEmbedUntitled");
  await note("Notes/a.md");
  await assert.rejects(htmlEmbedFrameUrl("Notes/a.md", PAGE_SRC), (error: unknown) => (error as { clientCode?: string }).clientCode === "htmlEmbedPageMissing");
  await assert.rejects(htmlEmbedFrameUrl("Notes/a.md", "site/index.html"), (error: unknown) => (error as { clientCode?: string }).clientCode === "htmlEmbedInvalidAddress");
}));

test("copying an embed into a note of another notebook brings its bundle along, once, and rewrites the source", () => withLibrary(async () => {
  await note("Notes/a.md");
  await note("Other/b.md");
  const page = await writeMarkdownHtmlEmbed("Notes/a.md", [
    { file: new File(["<script src=app.js></script>"], "index.html"), path: "site/index.html" },
    { file: new File(["window.x = 1;"], "app.js"), path: "site/app.js" },
    { file: new File(["<p>two</p>"], "two.html"), path: "site/two.html" },
  ]);
  const markdown = `Before\n\n![Site](${page.assetPath})\n\n![Two](${page.assetPath.replace("index.html", "two.html")})\n`;
  assert.ok(holdsRelativeHtmlEmbed(markdown));
  // Same notebook, or the same note: nothing to bring.
  assert.deepEqual(embedSourcesToBringAlong(markdown, "Notes/a.md", "Notes/a.md"), []);
  assert.deepEqual(embedSourcesToBringAlong(markdown, "Notes/a.md", "Notes/sub/c.md"), []);
  assert.deepEqual(embedSourcesToBringAlong(markdown, undefined, "Other/b.md"), []);
  const sources = embedSourcesToBringAlong(markdown, "Notes/a.md", "Other/b.md");
  assert.equal(sources.length, 2);

  const { sources: copied } = await copyHtmlEmbedsForPaste("Notes/a.md", "Other/b.md", sources);
  const rewritten = rewriteMarkdownImageSources(markdown, copied);
  const [first, second] = sources.map((source) => copied[source]);
  assert.match(first, /^_assets\/b\/site@html\/index\.html$/);
  assert.match(second, /^_assets\/b\/site@html\/two\.html$/, "one copy of the bundle serves both pages");
  assert.ok(rewritten.includes(first) && rewritten.includes(second) && !rewritten.includes("_assets/a/"));
  assert.equal(await readFile(filePathFromParts("Other", ["_assets", "b", "site@html", "app.js"]), "utf8"), "window.x = 1;");
  // The source is untouched.
  assert.equal(await readFile(filePathFromParts("Notes", ["_assets", "a", "site@html", "app.js"]), "utf8"), "window.x = 1;");
}));

test("a paste that cannot bring its page leaves nothing behind", () => withLibrary(async () => {
  await note("Notes/a.md");
  await note("Other/b.md");
  const page = await writeMarkdownHtmlEmbed("Notes/a.md", [{ file: new File(["<p>x</p>"], "x.html"), path: "x.html" }]);
  await assert.rejects(
    copyHtmlEmbedsForPaste("Notes/a.md", "Other/b.md", [page.assetPath, "_assets/a/gone@html/gone.html"]),
    (error: unknown) => (error as { clientCode?: string }).clientCode === "htmlEmbedPageMissing",
  );
  await assert.rejects(readFile(filePathFromParts("Other", ["_assets", "b", "x@html", "x.html"])), /ENOENT/);
  await assert.rejects(copyHtmlEmbedsForPaste("Notes/a.md", "untitled-1.md", [page.assetPath]), (error: unknown) => (error as { clientCode?: string }).clientCode === "htmlEmbedUntitled");
}));
