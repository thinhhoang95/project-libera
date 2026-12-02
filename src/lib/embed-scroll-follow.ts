import { HTML_EMBED_BOX_CLASS } from "./html-embeds";

/** Events that mean the reader has taken over the scroll position. */
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * How far to scroll when an embed's box changes height. A box that ended at or
 * above the viewport's top edge pushes everything the reader sees down or up
 * by its change, so the scroll position moves with it; a box that is in or
 * below the viewport leaves what is above it alone.
 */
export function embedScrollCompensation({
  boxTop,
  newHeight,
  oldHeight,
  viewportTop,
}: {
  /** The box's top edge (it does not move when the box itself resizes). */
  boxTop: number;
  newHeight: number;
  oldHeight: number;
  viewportTop: number;
}) {
  const change = newHeight - oldHeight;
  if (!change) return 0;
  return boxTop + oldHeight <= viewportTop ? change : 0;
}

/**
 * Whether a change of a content's height came from its embeds alone: the
 * embeds changed, and the rest of the content did not (within a pixel).
 */
export function embedHeightDriven(previous: { embed: number; total: number }, next: { embed: number; total: number }) {
  const embedChange = next.embed - previous.embed;
  return embedChange !== 0 && Math.abs(next.total - previous.total - embedChange) <= 1;
}

/** The combined height of the embed boxes under `content`. */
export function embedBoxesHeight(content: HTMLElement) {
  let total = 0;
  for (const box of content.querySelectorAll<HTMLElement>(`.${HTML_EMBED_BOX_CLASS}`)) total += box.offsetHeight;
  return total;
}

/**
 * Keeps the reader's place in a scroller whose embed boxes settle their
 * height late (a page's frame reports its size after it loads): each box that
 * grows or shrinks above the viewport moves the scroll position by the same
 * amount. It follows until the reader scrolls, clicks or types, `cancel()` is
 * called, or `maxMs` passes. `beforeScroll` runs before each adjustment (to
 * mark it as not the reader's). Returns the cancel function.
 */
export function followEmbedHeights(
  container: HTMLElement,
  { beforeScroll, content = container, maxMs = 30000 }: { beforeScroll?: () => void; content?: HTMLElement; maxMs?: number } = {},
) {
  const ownerWindow = container.ownerDocument.defaultView;
  if (!ownerWindow || !("ResizeObserver" in ownerWindow)) return () => {};
  const heights = new WeakMap<Element, number>();
  const observed = new WeakSet<Element>();
  const resize = new ownerWindow.ResizeObserver((entries) => {
    // Read every box before scrolling, so one adjustment does not move the next one's measurement.
    const viewportTop = container.getBoundingClientRect().top;
    let total = 0;
    for (const entry of entries) {
      const box = entry.target as HTMLElement;
      const oldHeight = heights.get(box);
      const newHeight = box.offsetHeight;
      heights.set(box, newHeight);
      if (oldHeight === undefined) continue;
      total += embedScrollCompensation({ boxTop: box.getBoundingClientRect().top, newHeight, oldHeight, viewportTop });
    }
    if (!total) return;
    beforeScroll?.();
    container.scrollTop += total;
  });
  const observeBoxes = () => {
    for (const box of content.querySelectorAll<HTMLElement>(`.${HTML_EMBED_BOX_CLASS}`)) {
      if (observed.has(box)) continue;
      observed.add(box);
      heights.set(box, box.offsetHeight);
      resize.observe(box);
    }
  };
  observeBoxes();
  const mutations = new ownerWindow.MutationObserver(observeBoxes);
  mutations.observe(content, { childList: true, subtree: true });
  for (const type of USER_SCROLL_EVENTS) container.addEventListener(type, cancel, { passive: true, capture: true });
  const timer = ownerWindow.setTimeout(cancel, maxMs);
  let active = true;

  function cancel() {
    if (!active) return;
    active = false;
    resize.disconnect();
    mutations.disconnect();
    for (const type of USER_SCROLL_EVENTS) container.removeEventListener(type, cancel, { capture: true });
    ownerWindow?.clearTimeout(timer);
  }
  return cancel;
}
