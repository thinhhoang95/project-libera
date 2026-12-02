"use client";

import { Play, TriangleAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { apiRequest } from "@/components/libera/api-client";
import { htmlEmbedErrorInfo } from "@/components/libera/html-embed-errors";
import { useContentTrust } from "@/components/markdown-renderer";
import {
  cachedHtmlEmbedHeight,
  HTML_EMBED_BOX_CLASS,
  HTML_EMBED_MOUNT_EVENT,
  HTML_EMBED_REPORT_REQUEST,
  htmlEmbedFileName,
  htmlEmbedFrameAllow,
  htmlEmbedSandbox,
  isHtmlEmbedPresenterKey,
  rememberHtmlEmbedHeight,
  type HtmlEmbedFrameMessage,
} from "@/lib/html-embeds";
import type { ContentTrust } from "@/lib/markdown-sanitize";

/** Set on a frame until its page has loaded; PDF export waits for none to remain (slide-live-blocks.tsx). */
export const HTML_EMBED_PENDING_ATTRIBUTE = "data-slide-block-pending";
/** Identifies an embed (not one frame of it) on its pending placeholder or frame, so PDF export counts readiness per embed. */
export const HTML_EMBED_ID_ATTRIBUTE = "data-html-embed";
/** Dispatched (bubbling) on a pending element by PDF export when the embed's time ran out: the embed shows its fallback. */
export const HTML_EMBED_GIVE_UP_EVENT = "libera:html-embed-give-up";
const FRAME_READY_TIMEOUT_MS = 8000;
const INITIAL_HEIGHT = 240;
const MAX_HEIGHT = 12000;
/** How far outside the scroller an embed still mounts, measures and reports (px). */
const NEAR_VIEWPORT_MARGIN = "800px 0px";
/** Waits before looking a missing page up again (a page that arrives late through sync). */
const MISSING_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000, 30000];
const MIN_FOCUS_RETRY_MS = 1500;

/** A lookup's `expiresAt` (epoch ms or seconds, or a date string) in ms, or undefined. */
function expiryTime(value: unknown) {
  const time = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

/** The nearest ancestor that scrolls: the root an observer needs for its margin to reach past that clip. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

function nearViewportObserver(element: HTMLElement, callback: IntersectionObserverCallback) {
  return new IntersectionObserver(callback, { root: scrollParent(element), rootMargin: NEAR_VIEWPORT_MARGIN });
}

export type HtmlEmbedMode = "export" | "presenter" | "preview";

function EmbedMessage({ children }: { children: string }) {
  return (
    <div className="markdown-slide-block-message">
      <TriangleAlert aria-hidden className="h-4 w-4 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

/**
 * An embedded HTML page (lib/html-embeds.ts): the page a note embeds as
 * `![Title](…@html/page.html)`, running in a sandboxed frame with its own
 * opaque origin. It may load the files of its bundle folder, and https: in the
 * user's own notebooks; it grows to fit its page. In a shared notebook it
 * runs only when the reader asks, and never with network access.
 */
export function HtmlEmbedFrame({
  context = "note",
  documentPath,
  mode = "preview",
  reloadKey = 0,
  source,
  theme,
  title,
  trust: knownTrust,
  forwardKeys = false,
}: {
  /** Where the page sits, for its labels: a note, or a slide. */
  context?: "note" | "slide";
  documentPath?: string;
  mode?: HtmlEmbedMode;
  /** A change reloads the page (the Visual editor's Reload). */
  reloadKey?: number;
  source: string;
  /** The color scheme the page is told the reader prefers. */
  theme: "dark" | "light";
  title?: string;
  /** Whether the note is in a shared notebook, when the caller knows (PDF export); else detected. The lookup says so too. */
  trust?: ContentTrust;
  /** Presenter only: pass the page's navigation keys on to the deck. True just for the active slide of the presenting view. */
  forwardKeys?: boolean;
}) {
  const t = useTranslations("htmlEmbed");
  const trust = useContentTrust(documentPath, knownTrust);
  const key = `${documentPath ?? ""}\n${source}`;
  // The reader's consent is for this note and source alone.
  const [ranKey, setRanKey] = useState<string | null>(null);
  const runShared = ranKey === key;
  const allowed = trust === "local" || runShared;
  // A source change or Reload looks the page up again.
  const lookupKey = `${key}\n${reloadKey}`;
  const [resolved, setResolved] = useState<{
    key: string;
    url?: string;
    network?: boolean;
    shared?: boolean;
    error?: string;
    errorInfo?: { key: string; values: Record<string, string | number> };
    /** The page was not found: it may still arrive (sync), so the lookup is retried. */
    missing?: boolean;
    failures?: number;
    expiresAt?: number;
  } | null>(null);
  const frameUrl = resolved?.key === lookupKey ? resolved.url : undefined;
  // The server decides whether the page gets the network; until it says, the strictest grants.
  const frameNetwork = resolved?.key === lookupKey && resolved.network === true;
  const loadError = resolved?.key === lookupKey ? resolved.error : undefined;
  const loadErrorInfo = resolved?.key === lookupKey ? resolved.errorInfo : undefined;
  // The server found the page shared and has not been given consent.
  const serverGated = resolved?.key === lookupKey && resolved.shared === true && !runShared;
  const missing = resolved?.key === lookupKey && resolved.missing === true;
  const failures = resolved?.key === lookupKey ? (resolved.failures ?? 0) : 0;
  const expiresAt = resolved?.key === lookupKey ? resolved.expiresAt : undefined;
  // Bumped to look the page up again (a retry, an expired address).
  const [refresh, setRefresh] = useState(0);
  const lookupRef = useRef({ key: "", failures: 0, at: 0 });
  const embedId = useId();
  // The last measured height stays through a reload; a remount starts from the cache.
  const [height, setHeight] = useState<number | null>(() => cachedHtmlEmbedHeight(documentPath, source));
  // Keyed by the frame's load, so an error goes away when the page reloads.
  const [scriptError, setScriptError] = useState<{ load: string; message: string } | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  // A frame that starts hidden or offscreen can be left without layout, so it
  // mounts once it is first in view (PDF export scrolls each one into view),
  // and one that never reports a size after coming into view is replaced.
  const [inView, setInView] = useState(false);
  const [generation, setGeneration] = useState(0);
  // The load that PDF export gave up on: it shows a message instead of a blank box.
  const [gaveUp, setGaveUp] = useState<string | null>(null);
  const sizedRef = useRef(false);
  const replacementsRef = useRef(0);
  const load = `${frameUrl ?? ""}#${reloadKey}:${generation}`;
  const label = title || htmlEmbedFileName(source) || t("page");

  // The page is looked up once the embed is near the viewport, not at mount, and the lookup is canceled with it.
  useEffect(() => {
    if (!allowed || !documentPath || !inView) return;
    if (lookupRef.current.key !== lookupKey) lookupRef.current = { key: lookupKey, failures: 0, at: 0 };
    lookupRef.current.at = Date.now();
    const controller = new AbortController();
    let canceled = false;
    replacementsRef.current = 0;
    const query = new URLSearchParams({ document: documentPath, source });
    if (runShared) query.set("consent", "1");
    apiRequest<{ url?: string; network?: boolean; shared?: boolean; expiresAt?: unknown }>(`/api/html-embeds?${query}`, { signal: controller.signal })
      .then(({ url, network, shared, expiresAt: expires }) => {
        if (canceled) return;
        lookupRef.current.failures = 0;
        setResolved({ key: lookupKey, url, network, shared, expiresAt: expiryTime(expires) });
      })
      .catch((reason: unknown) => {
        if (canceled) return;
        lookupRef.current.failures += 1;
        const notFound = (reason as { status?: number } | null)?.status === 404;
        setResolved({
          key: lookupKey,
          error: reason instanceof Error ? reason.message : String(reason),
          errorInfo: htmlEmbedErrorInfo(reason) ?? undefined,
          missing: notFound,
          failures: lookupRef.current.failures,
        });
      });
    return () => {
      canceled = true;
      controller.abort();
    };
  }, [allowed, documentPath, inView, lookupKey, refresh, runShared, source]);

  // A page that is missing may arrive late (sync): look again after a short
  // backoff for a while, and whenever the window regains focus. An address
  // that has expired is looked up again on focus the same way, unless its
  // page is already running: that one is not reloaded under the reader
  // (Reload gets a fresh address).
  useEffect(() => {
    if (!missing && !expiresAt) return;
    const again = (throttle: boolean) => {
      if (missing ? throttle && Date.now() - lookupRef.current.at < MIN_FOCUS_RETRY_MS : !expiresAt || Date.now() < expiresAt || sizedRef.current) return;
      setRefresh((current) => current + 1);
    };
    const timer = missing && failures >= 1 && failures <= MISSING_RETRY_DELAYS_MS.length
      ? window.setTimeout(() => again(false), MISSING_RETRY_DELAYS_MS[failures - 1])
      : 0;
    const handleFocus = () => again(true);
    const handleVisibility = () => {
      if (document.visibilityState === "visible") again(true);
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [expiresAt, failures, missing]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (inView || !wrapper) return;
    const observer = nearViewportObserver(wrapper, (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setInView(true);
    });
    observer.observe(wrapper);
    // A scroll restore asks the embed it anchors to to mount, wherever its box is.
    const mountNow = () => setInView(true);
    wrapper.addEventListener(HTML_EMBED_MOUNT_EVENT, mountNow);
    return () => {
      observer.disconnect();
      wrapper.removeEventListener(HTML_EMBED_MOUNT_EVENT, mountNow);
    };
  }, [inView, allowed, loadError]);

  // PDF export gives up on an embed that is not ready in time.
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const giveUp = () => setGaveUp(load);
    wrapper.addEventListener(HTML_EMBED_GIVE_UP_EVENT, giveUp);
    return () => wrapper.removeEventListener(HTML_EMBED_GIVE_UP_EVENT, giveUp);
  }, [allowed, inView, load, loadError]);

  // A layout effect, so the listener is in place before the frame can report.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    sizedRef.current = false;
    frame.setAttribute(HTML_EMBED_PENDING_ATTRIBUTE, "true");
    if (!frameUrl) return;
    // Ready means the page said so, with a valid size, and a render turn has passed since.
    let pageReady = false;
    let released = false;
    const turns: number[] = [];
    const release = () => {
      if (pageReady && sizedRef.current && !released) {
        released = true;
        turns.push(
          window.requestAnimationFrame(() => {
            turns.push(window.requestAnimationFrame(() => frame.removeAttribute(HTML_EMBED_PENDING_ATTRIBUTE)));
          }),
        );
      }
    };
    const timeout = window.setTimeout(() => {
      if (released) return;
      frame.removeAttribute(HTML_EMBED_PENDING_ATTRIBUTE);
      if (mode === "export") setGaveUp(load);
    }, FRAME_READY_TIMEOUT_MS);

    function handleMessage(event: MessageEvent) {
      const data = event.data as Partial<HtmlEmbedFrameMessage> | null;
      if (!frame || event.source !== frame.contentWindow || data?.liberaHtmlEmbed !== 1) return;
      if (data.type === "height" && typeof data.height === "number" && Number.isFinite(data.height)) {
        sizedRef.current = true;
        const measured = Math.min(Math.max(Math.ceil(data.height), 24), MAX_HEIGHT);
        rememberHtmlEmbedHeight(documentPath, source, frame.clientWidth, measured);
        setHeight(measured);
        release();
      } else if (data.type === "ready") {
        pageReady = true;
        release();
      } else if (data.type === "error") {
        setScriptError({ load, message: String(data.message) });
      } else if (data.type === "key" && forwardKeys && mode === "presenter" && isHtmlEmbedPresenterKey(data)) {
        // The page's navigation keys still drive the presentation (the deck's other keys stay out of its reach).
        window.dispatchEvent(new KeyboardEvent("keydown", { key: data.key, shiftKey: data.shiftKey === true, bubbles: true, cancelable: true }));
      }
    }

    window.addEventListener("message", handleMessage);
    // Coming into view: have the page measure again.
    let replaceTimer = 0;
    const visibility = nearViewportObserver(frame, (entries) => {
      if (!(entries.at(-1)?.isIntersecting ?? false)) {
        // Out of range: a frame that cannot be measured there is not at fault.
        window.clearTimeout(replaceTimer);
        return;
      }
      frame.contentWindow?.postMessage(HTML_EMBED_REPORT_REQUEST, "*");
      window.clearTimeout(replaceTimer);
      replaceTimer = window.setTimeout(() => {
        if (!sizedRef.current && replacementsRef.current < 2) {
          replacementsRef.current += 1;
          setGeneration((current) => current + 1);
        }
      }, 2500);
    });
    visibility.observe(frame);
    return () => {
      visibility.disconnect();
      window.clearTimeout(replaceTimer);
      window.clearTimeout(timeout);
      for (const turn of turns) window.cancelAnimationFrame(turn);
      window.removeEventListener("message", handleMessage);
      frame.removeAttribute(HTML_EMBED_PENDING_ATTRIBUTE);
    };
  }, [documentPath, forwardKeys, frameUrl, inView, load, mode, source]);

  if (!documentPath) return <EmbedMessage>{t("saveToShow")}</EmbedMessage>;

  if (!allowed || serverGated) {
    return (
      <div className="markdown-slide-live-gate">
        <p>{t("gate", { context, title: label })}</p>
        {mode === "export" ? null : (
          <button type="button" onClick={() => setRanKey(key)}>
            <Play aria-hidden className="h-3.5 w-3.5" />
            {t("runIt")}
          </button>
        )}
      </div>
    );
  }

  if (loadError) return <EmbedMessage>{t("loadError", { title: label, message: loadErrorInfo ? t(loadErrorInfo.key, loadErrorInfo.values) : loadError })}</EmbedMessage>;

  const frameHeight = height ?? INITIAL_HEIGHT;
  const gaveUpHere = gaveUp === load && mode === "export";
  if (!inView || !frameUrl) {
    return (
      <div
        ref={wrapperRef}
        className={`markdown-slide-live ${HTML_EMBED_BOX_CLASS}`}
        style={{ height: frameHeight }}
        {...{ [HTML_EMBED_ID_ATTRIBUTE]: embedId }}
        {...(mode === "export" ? { [HTML_EMBED_PENDING_ATTRIBUTE]: "true" } : {})}
      >
        {gaveUpHere ? <EmbedMessage>{t("notReady", { title: label })}</EmbedMessage> : null}
      </div>
    );
  }

  return (
    <div ref={wrapperRef} className={`markdown-slide-live ${HTML_EMBED_BOX_CLASS}`}>
      <iframe
        key={load}
        ref={frameRef}
        {...{ [HTML_EMBED_ID_ATTRIBUTE]: embedId }}
        allow={htmlEmbedFrameAllow(frameNetwork)}
        className="markdown-slide-live-frame"
        referrerPolicy="no-referrer"
        sandbox={htmlEmbedSandbox(frameNetwork)}
        src={frameUrl}
        onLoad={(event) => event.currentTarget.contentWindow?.postMessage(HTML_EMBED_REPORT_REQUEST, "*")}
        style={{ colorScheme: theme, height: frameHeight }}
        title={t("frameTitle", { title: label })}
      />
      {gaveUpHere ? <EmbedMessage>{t("notReady", { title: label })}</EmbedMessage> : null}
      {scriptError?.load === load && mode !== "export" ? <EmbedMessage>{t("scriptError", { message: scriptError.message })}</EmbedMessage> : null}
    </div>
  );
}
