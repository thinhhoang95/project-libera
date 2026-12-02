import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { embedHeightDriven, embedScrollCompensation } from "../../src/lib/embed-scroll-follow";
import {
  cachedHtmlEmbedHeight,
  flushHtmlEmbedHeights,
  HTML_EMBED_BOOTSTRAP,
  HTML_EMBED_FULL_WINDOW_HEIGHT,
  htmlEmbedHeightCacheSize,
  injectHtmlEmbedBootstrap,
  isHtmlEmbedPresenterKey,
  measureHtmlEmbedPage,
  nextHtmlEmbedHeight,
  rememberHtmlEmbedHeight,
  resetHtmlEmbedHeightCache,
  type HtmlEmbedSizerState,
} from "../../src/lib/html-embeds";

/** Plays the frame: the page reports a height, the frame becomes that tall, the page measures again. */
function settle(measure: (viewport: number) => number, initialViewport = 240) {
  let state: HtmlEmbedSizerState | null = null;
  let viewport = initialViewport;
  const reports: number[] = [];
  for (let step = 0; step < 40; step += 1) {
    const result = nextHtmlEmbedHeight(state, viewport, measure(viewport));
    state = result.state;
    if (result.height === null) return { height: viewport, reports, steps: step };
    reports.push(result.height);
    viewport = result.height;
  }
  return { height: viewport, reports, steps: 40 };
}

test("sizing: an ordinary content page keeps its measured height", () => {
  const result = settle(() => 1000);
  assert.deepEqual(result.reports, [1000]);
  assert.equal(result.height, 1000);
  const short = settle(() => 100);
  assert.deepEqual(short.reports, [100]);
});

test("sizing: body min-height 100vh with default margins settles instead of growing to the cap", () => {
  const result = settle((viewport) => viewport + 16);
  assert.ok(result.steps < 10, `settled in ${result.steps} steps`);
  assert.equal(result.height, HTML_EMBED_FULL_WINDOW_HEIGHT);
  assert.ok(result.height < 12000);
});

test("sizing: a page exactly as tall as the window (100vh, height 100%) gets a stable sensible height", () => {
  const result = settle((viewport) => viewport);
  assert.equal(result.height, HTML_EMBED_FULL_WINDOW_HEIGHT);
  assert.ok(result.steps < 10);
});

test("sizing: a content page that merely is as tall as the first frame does not flip between heights", () => {
  const result = settle(() => 240);
  assert.equal(result.height, 240);
  assert.ok(result.steps < 10, `settled in ${result.steps} steps`);
});

test("sizing: min-height 100vh with shorter content, taller content and a taller min-height", () => {
  assert.ok(settle((viewport) => Math.max(viewport, 300) + 16).steps < 10);
  const tall = settle((viewport) => Math.max(900, viewport) + 16);
  assert.ok(tall.steps < 10);
  assert.ok(tall.height >= 900 && tall.height < 12000);
});

test("sizing: content that grows later is reported, and a forced request repeats the height", () => {
  let state: HtmlEmbedSizerState | null = null;
  let step = nextHtmlEmbedHeight(state, 240, 500);
  state = step.state;
  assert.equal(step.height, 500);
  step = nextHtmlEmbedHeight(state, 500, 500);
  state = step.state;
  assert.equal(step.height, null);
  step = nextHtmlEmbedHeight(state, 500, 640);
  state = step.state;
  assert.equal(step.height, 640);
  assert.equal(nextHtmlEmbedHeight(state, 640, 640, true).height, 640);
  assert.equal(nextHtmlEmbedHeight(state, 640, 0).height, null);
});

test("sizing: a locked viewport-sized page follows real content growth", () => {
  let state: HtmlEmbedSizerState | null = null;
  const measure = (viewport: number, extra: number) => viewport + 16 + extra;
  let viewport = 240;
  for (let i = 0; i < 6; i += 1) {
    const step = nextHtmlEmbedHeight(state, viewport, measure(viewport, 0));
    state = step.state;
    if (step.height !== null) viewport = step.height;
  }
  assert.equal(viewport, HTML_EMBED_FULL_WINDOW_HEIGHT);
  // The page gains content: its gap to the viewport changes, so it reports again.
  const grown = nextHtmlEmbedHeight(state, viewport, measure(viewport, 700));
  assert.equal(grown.height, viewport + 16 + 700);
});

class FakeObserver {
  static all: FakeObserver[] = [];
  constructor(readonly callback: () => void) {
    FakeObserver.all.push(this);
  }
  observe() {}
}

/** Runs the real bootstrap string in a fake page whose body height follows `bodyHeight(viewport)`. */
function runBootstrap(bodyHeight: (viewport: number) => number) {
  const posted: Array<{ type: string; height?: number; message?: string }> = [];
  const listeners: Record<string, Array<(event: unknown) => void>> = {};
  const timers: Array<() => void> = [];
  const parent = { postMessage: (message: { type: string; height?: number; message?: string }) => posted.push(message) };
  const windowObject: Record<string, unknown> = {
    parent,
    innerHeight: 240,
    pageYOffset: 0,
    getComputedStyle: () => ({ marginTop: "8px", marginBottom: "8px", position: "static" }),
    addEventListener: (name: string, listener: (event: unknown) => void) => {
      (listeners[name] ??= []).push(listener);
    },
  };
  const body = {
    scrollHeight: 0,
    getBoundingClientRect: () => ({ top: 8, bottom: 8 + bodyHeight(windowObject.innerHeight as number), width: 600, height: bodyHeight(windowObject.innerHeight as number) }),
  };
  const documentObject = {
    readyState: "complete",
    body,
    documentElement: { getBoundingClientRect: () => ({ top: 0, bottom: 0, width: 600, height: 0 }), getElementsByTagName: () => [] },
    fonts: { ready: { then: (resolve: () => void) => timers.push(resolve) } },
    addEventListener: (name: string, listener: (event: unknown) => void) => {
      (listeners[`document:${name}`] ??= []).push(listener);
    },
  };
  FakeObserver.all = [];
  const context = vm.createContext({
    window: windowObject,
    document: documentObject,
    ResizeObserver: FakeObserver,
    MutationObserver: FakeObserver,
    setTimeout: (callback: () => void) => timers.push(callback),
    parseFloat,
    parseInt,
    Math,
    String,
  });
  vm.runInContext(HTML_EMBED_BOOTSTRAP, context);
  const heights = () => posted.filter((message) => message.type === "height").map((message) => message.height as number);
  /** The frame applies the last reported height, then every observer fires. */
  const resizeFrame = () => {
    const reported = heights().at(-1);
    if (reported !== undefined) windowObject.innerHeight = reported;
    for (const observer of FakeObserver.all) observer.callback();
    while (timers.length) timers.shift()?.();
  };
  const fire = (name: string, event: unknown) => {
    for (const listener of listeners[name] ?? []) listener(event);
  };
  const flushTimers = () => {
    while (timers.length) timers.shift()?.();
  };
  return { fire, flushTimers, heights, listeners, posted, resizeFrame, windowObject };
}

test("bootstrap: a body min-height 100vh page with margins converges (the real script)", () => {
  const page = runBootstrap((viewport) => viewport);
  for (let i = 0; i < 12; i += 1) page.resizeFrame();
  const heights = page.heights();
  assert.ok(heights.length <= 4, heights.join(","));
  assert.equal(heights.at(-1), HTML_EMBED_FULL_WINDOW_HEIGHT);
});

test("bootstrap: an ordinary page reports once, and re-measures after late content or a request", () => {
  let content = 800;
  const page = runBootstrap(() => content);
  for (let i = 0; i < 4; i += 1) page.resizeFrame();
  assert.deepEqual(page.heights(), [816]);
  content = 1200;
  page.resizeFrame(); // a mutation, image or font settling fires the observers and the debounced timer
  assert.deepEqual(page.heights(), [816, 1216]);
  for (const listener of page.listeners.message ?? []) listener({ source: page.windowObject.parent, data: "libera:report" });
  assert.deepEqual(page.heights(), [816, 1216, 1216]);
  assert.ok((page.listeners["document:load"] ?? []).length > 0, "late resources are listened for");
});

test("injection: comments, quoted attributes and missing head tags", () => {
  const marker = (html: string) => injectHtmlEmbedBootstrap(html, "/*b*/");
  const tag = "<script data-libera-embed>/*b*/</script>";
  assert.equal(
    marker("<!-- an example: <head> here --><!doctype html><html><head><title>x</title></head><body></body></html>"),
    `<!-- an example: <head> here --><!doctype html><html><head>${tag}<title>x</title></head><body></body></html>`,
  );
  assert.equal(
    marker('<!doctype html><html lang="en" data-x="a>b"><head data-note=\'>\'><meta charset="utf-8"></head><body></body></html>'),
    `<!doctype html><html lang="en" data-x="a>b"><head data-note='>'>${tag}<meta charset="utf-8"></head><body></body></html>`,
  );
  assert.equal(marker("<!doctype html><html><!-- <head> --><body>x</body></html>"), `<!doctype html><html>${tag}<!-- <head> --><body>x</body></html>`);
  assert.equal(marker("<!DOCTYPE html>\n<title>t</title><p>x</p>"), `<!DOCTYPE html>${tag}\n<title>t</title><p>x</p>`);
  assert.equal(marker("<p>bare <head></p>"), `${tag}<p>bare <head></p>`);
  assert.equal(marker("<!-- never closed <head>"), `${tag}<!-- never closed <head>`);
  assert.equal(marker("<script>var s='<head>'</script>"), `${tag}<script>var s='<head>'</script>`);
  assert.equal(marker("<HTML><HEAD></HEAD></HTML>"), `<HTML><HEAD>${tag}</HEAD></HTML>`);
});

test("height cache: remembers per page and width, and stays bounded", () => {
  resetHtmlEmbedHeightCache(null);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html"), null);
  rememberHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html", 700, 1800);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html"), 1800);
  assert.equal(cachedHtmlEmbedHeight("Notes/b.md", "_assets/a/x@html/x.html"), null, "another note");
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/y@html/y.html"), null, "another source");
  // A different layout width does not reuse a height measured at another.
  rememberHtmlEmbedHeight("Notes/a.md", "_assets/a/y@html/y.html", 300, 90);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html"), null);
  rememberHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html", 703, 1750);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html"), 1750, "widths round together");
  rememberHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html", 0, 5);
  rememberHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html", 700, 0);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html"), 1750, "unmeasured sizes are ignored");
  for (let i = 0; i < 400; i += 1) rememberHtmlEmbedHeight("Notes/a.md", `page-${i}.html`, 700, 100 + i);
  assert.ok(htmlEmbedHeightCacheSize() <= 300);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "page-399.html"), 499);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "page-0.html"), null, "the oldest are dropped");
  resetHtmlEmbedHeightCache(null);
});

test("height cache: persists across a reload through storage, and survives broken storage", () => {
  const stored = new Map<string, string>();
  const store = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  resetHtmlEmbedHeightCache(store);
  rememberHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html", 700, 1800);
  flushHtmlEmbedHeights();
  assert.equal(stored.size, 1);
  // A cold start: memory is empty, storage is not.
  resetHtmlEmbedHeightCache(store);
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html"), 1800);
  // Corrupt, oversized or throwing storage leaves an empty, working cache.
  for (const raw of ["{", "[]", '{"width":"x","entries":5}', '{"width":700,"entries":[["k","h"],[1,2],null]}']) {
    stored.set("libera:html-embed-heights", raw);
    resetHtmlEmbedHeightCache(store);
    assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "_assets/a/x@html/x.html"), null, raw);
    assert.equal(htmlEmbedHeightCacheSize(), 0);
  }
  const broken = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("full");
    },
    removeItem: () => {},
  };
  resetHtmlEmbedHeightCache(broken);
  rememberHtmlEmbedHeight("Notes/a.md", "p.html", 700, 100);
  flushHtmlEmbedHeights();
  assert.equal(cachedHtmlEmbedHeight("Notes/a.md", "p.html"), 100);
  const big = new Map<string, string>();
  resetHtmlEmbedHeightCache({ getItem: (key) => big.get(key) ?? null, setItem: (key, value) => void big.set(key, value), removeItem: () => {} });
  for (let i = 0; i < 400; i += 1) rememberHtmlEmbedHeight("Notes/a.md", `p-${i}.html`, 700, 50 + i);
  flushHtmlEmbedHeights();
  assert.ok((JSON.parse(big.get("libera:html-embed-heights") ?? "{}").entries as unknown[]).length <= 300);
  resetHtmlEmbedHeightCache(null);
});

type FakeBox = { top: number; bottom: number; width?: number; height?: number; position?: string; parent?: FakeBox };

function fakePage(bodyBottom: number, boxes: FakeBox[], extra: { rootBottom?: number; bodyScroll?: number; scrollY?: number } = {}) {
  const styles = new Map<unknown, { position: string; marginBottom: string }>();
  const body = {
    scrollHeight: extra.bodyScroll ?? 0,
    parentElement: null as unknown,
    getBoundingClientRect: () => ({ top: 8, bottom: bodyBottom - (extra.scrollY ?? 0), width: 600, height: bodyBottom - 16 }),
  };
  const root = { getBoundingClientRect: () => ({ top: 0, bottom: (extra.rootBottom ?? 0) - (extra.scrollY ?? 0), width: 600, height: extra.rootBottom ?? 0 }), getElementsByTagName: () => elements };
  const wrap = (box: FakeBox): unknown => {
    const element = {
      parentElement: box.parent ? wrap(box.parent) : body,
      getBoundingClientRect: () => ({ top: box.top - (extra.scrollY ?? 0), bottom: box.bottom - (extra.scrollY ?? 0), width: box.width ?? 100, height: box.height ?? box.bottom - box.top }),
    };
    styles.set(element, { position: box.position ?? "static", marginBottom: "0px" });
    return element;
  };
  const elements: unknown[] = boxes.map(wrap);
  styles.set(body, { position: "static", marginBottom: "8px" });
  const win = { pageYOffset: extra.scrollY ?? 0, getComputedStyle: (element: unknown) => styles.get(element) ?? { position: "static", marginBottom: "0px" } };
  return { win, doc: { body, documentElement: root } };
}

test("measurement: body offset and margin, root box, overflow and out-of-flow content", () => {
  const plain = fakePage(816, []);
  assert.equal(measureHtmlEmbedPage(plain.win, plain.doc), 824, "bottom plus the body's margin");
  const rooted = fakePage(300, [], { rootBottom: 360 });
  assert.equal(measureHtmlEmbedPage(rooted.win, rooted.doc), 360, "the root's own box counts");
  const scrolling = fakePage(300, [], { bodyScroll: 500 });
  assert.equal(measureHtmlEmbedPage(scrolling.win, scrolling.doc), 508, "overflow of the body, from its offset");
  // A fixed-size body whose absolutely positioned child sticks out below it.
  const absolute = fakePage(200, [{ top: 50, bottom: 700 }]);
  assert.equal(measureHtmlEmbedPage(absolute.win, absolute.doc), 700);
  const scrolled = fakePage(200, [{ top: 50, bottom: 700 }], { scrollY: 120 });
  assert.equal(measureHtmlEmbedPage(scrolled.win, scrolled.doc), 700, "page coordinates, not the scrolled window's");
  // Hidden (no box), and fixed-position elements and their children, are not content.
  const fixedParent: FakeBox = { top: 0, bottom: 50, position: "fixed" };
  const noise = fakePage(200, [
    { top: 0, bottom: 5000, width: 0, height: 0 },
    { top: 900, bottom: 1000, position: "fixed" },
    fixedParent,
    { top: 2000, bottom: 2100, parent: { top: 3000, bottom: 3100, position: "fixed" } },
  ]);
  assert.equal(measureHtmlEmbedPage(noise.win, noise.doc), 208);
});

test("measurement: the fixed point holds when the page tracks its frame (body 100vh, margins)", () => {
  // The real measurement feeds the sizer: body box = viewport, plus 16 px of margin.
  let state: HtmlEmbedSizerState | null = null;
  let viewport = 240;
  const reports: number[] = [];
  for (let i = 0; i < 12; i += 1) {
    const page = fakePage(viewport + 8, []);
    const step = nextHtmlEmbedHeight(state, viewport, measureHtmlEmbedPage(page.win, page.doc));
    state = step.state;
    if (step.height !== null) {
      reports.push(step.height);
      viewport = step.height;
    }
  }
  assert.ok(reports.length <= 4, reports.join(","));
  assert.equal(viewport, HTML_EMBED_FULL_WINDOW_HEIGHT);
});

test("bootstrap: keys are forwarded only from non-interactive targets", () => {
  const page = runBootstrap(() => 400);
  const keyMessages = () => page.posted.filter((message) => message.type === "key");
  const press = (target: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    page.fire("keydown", { key: "ArrowRight", target, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...extra });
  const element = (tagName: string, attributes: Record<string, string> = {}, parentElement: unknown = null, isContentEditable = false) => ({
    tagName,
    nodeType: 1,
    isContentEditable,
    parentElement,
    getAttribute: (name: string) => attributes[name] ?? null,
  });
  press(element("BODY"));
  assert.equal(keyMessages().length, 1, "a plain body forwards");
  press(element("DIV"));
  assert.equal(keyMessages().length, 2);
  for (const target of [
    element("INPUT"),
    element("TEXTAREA"),
    element("SELECT"),
    element("BUTTON"),
    element("A"),
    element("SPAN", {}, element("BUTTON")),
    element("DIV", { role: "slider" }),
    element("DIV", { role: "textbox" }),
    element("DIV", {}, null, true),
    element("DIV", { tabindex: "0" }),
    element("DIV", { tabindex: "3" }),
  ]) {
    press(target);
  }
  assert.equal(keyMessages().length, 2, "interactive controls keep their keys");
  press(element("DIV", { tabindex: "-1" }));
  assert.equal(keyMessages().length, 3, "tabindex -1 is not a key handler");
  press(element("DIV"), { defaultPrevented: true });
  assert.equal(keyMessages().length, 3, "a key the page handled is not forwarded");
});

test("presenter keys: only the deck's navigation keys, without modifiers", () => {
  for (const key of ["ArrowRight", "ArrowLeft", "PageDown", "PageUp", "Home", "End", " ", "Enter", "Backspace", "Escape", "n", "p"]) {
    assert.ok(isHtmlEmbedPresenterKey({ key }), key);
  }
  for (const key of ["s", "g", "o", "b", "w", "t", "h", "?", ".", ",", "F5", "a"]) assert.ok(!isHtmlEmbedPresenterKey({ key }), key);
  assert.ok(!isHtmlEmbedPresenterKey({ key: "ArrowRight", metaKey: true }));
  assert.ok(!isHtmlEmbedPresenterKey({ key: "ArrowRight", ctrlKey: true }));
  assert.ok(!isHtmlEmbedPresenterKey({ key: 5 }));
});

test("bootstrap: ready waits for the page's holds, and diagnostics are bounded", () => {
  const page = runBootstrap(() => 400);
  const libera = page.windowObject.libera as { hold: () => () => void; release: () => void };
  assert.equal(typeof libera.hold, "function");
  const release = libera.hold();
  const second = libera.hold();
  page.fire("load", {});
  page.flushTimers();
  assert.ok(!page.posted.some((message) => message.type === "ready"), "held: not ready");
  release();
  release(); // idempotent
  assert.ok(!page.posted.some((message) => message.type === "ready"), "one hold left");
  second();
  assert.equal(page.posted.filter((message) => message.type === "ready").length, 1);
  // A forced report while ready and unheld repeats ready; while held it does not.
  const again = libera.hold();
  const before = page.posted.length;
  for (const listener of page.listeners.message ?? []) listener({ source: page.windowObject.parent, data: "libera:report" });
  assert.ok(!page.posted.slice(before).some((message) => message.type === "ready"));
  again();

  for (let i = 0; i < 20; i += 1) page.fire("error", { message: `boom ${i}` });
  page.fire("unhandledrejection", { reason: new Error("late") });
  assert.equal(page.posted.filter((message) => message.type === "error").length, 5, "a handful per load");
});

test("bootstrap: failed resources and rejections are reported", () => {
  const page = runBootstrap(() => 400);
  page.fire("document:error", { target: { tagName: "IMG", src: "missing.png" } });
  page.fire("document:error", { target: { tagName: "DIV" } });
  page.fire("unhandledrejection", { reason: new Error("nope") });
  const errors = page.posted.filter((message) => message.type === "error");
  assert.deepEqual(errors.map((error) => error.message), ["Failed to load img missing.png", "Unhandled promise rejection: nope"]);
});

test("scroll follow: embed boxes above the viewport move the scroll position, others do not", () => {
  assert.equal(embedScrollCompensation({ boxTop: -900, oldHeight: 240, newHeight: 1000, viewportTop: 0 }), 760);
  assert.equal(embedScrollCompensation({ boxTop: -900, oldHeight: 240, newHeight: 100, viewportTop: 0 }), -140);
  assert.equal(embedScrollCompensation({ boxTop: -100, oldHeight: 240, newHeight: 1000, viewportTop: 0 }), 0, "straddling the top edge");
  assert.equal(embedScrollCompensation({ boxTop: 300, oldHeight: 240, newHeight: 1000, viewportTop: 0 }), 0, "below the top edge");
  assert.equal(embedScrollCompensation({ boxTop: -240, oldHeight: 240, newHeight: 500, viewportTop: 0 }), 260, "ending exactly at the top edge");
  assert.equal(embedScrollCompensation({ boxTop: -900, oldHeight: 240, newHeight: 240, viewportTop: 0 }), 0);
  assert.ok(embedHeightDriven({ embed: 480, total: 2000 }, { embed: 1240, total: 2760 }), "only the embeds changed");
  assert.ok(!embedHeightDriven({ embed: 480, total: 2000 }, { embed: 480, total: 2100 }), "no embed change");
  assert.ok(!embedHeightDriven({ embed: 480, total: 2000 }, { embed: 1240, total: 3000 }), "something else grew too (typing, an image)");
});

test("scroll restore: the embeds in the anchored block are told to mount", async () => {
  const { mountAnchorEmbeds } = await import("../../src/lib/tiptap-scroll-anchor");
  const { HTML_EMBED_MOUNT_EVENT } = await import("../../src/lib/html-embeds");
  const received: string[] = [];
  const box = (name: string) => ({
    dispatchEvent: (event: Event) => received.push(`${name}:${event.type}`),
  });
  const block = {
    nodeType: 1,
    matches: () => false,
    querySelectorAll: () => [box("a"), box("b")],
  };
  const view = { isDestroyed: false, nodeDOM: (pos: number) => (pos === 10 ? block : null), state: { doc: { content: { size: 100 } } } };
  const anchor = { pos: 10, offset: -900 };
  assert.ok(mountAnchorEmbeds(view as never, anchor));
  assert.deepEqual(received, [`a:${HTML_EMBED_MOUNT_EVENT}`, `b:${HTML_EMBED_MOUNT_EVENT}`]);
  assert.ok(!mountAnchorEmbeds(view as never, { pos: 11, offset: 0 }), "no block there");
  assert.ok(!mountAnchorEmbeds(view as never, { pos: 500, offset: 0 }), "past the document");
  assert.ok(!mountAnchorEmbeds({ ...view, isDestroyed: true } as never, anchor));
});
