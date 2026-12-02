"use client";

import { TriangleAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { encodeFilePath } from "@/components/libera/api-client";
import {
  HTML_EMBED_GIVE_UP_EVENT,
  HTML_EMBED_ID_ATTRIBUTE,
  HTML_EMBED_PENDING_ATTRIBUTE,
  HtmlEmbedFrame,
  type HtmlEmbedMode,
} from "@/components/libera/html-embed-frame";
import { useContentTrust, type MarkdownCodeBlock } from "@/components/markdown-renderer";
import { safeImageUrl, type ContentTrust } from "@/lib/markdown-sanitize";
import {
  SLIDE_THEME_TOKENS,
  buildSlideChartConfig,
  isSlideChartDataFile,
  parseSlideChartCsv,
  parseSlideChartSpec,
  resolveDeckRelativePath,
  slideChartInlineTable,
  type SlideChartTable,
} from "@/lib/slide-charts";
import { buildSlideDiagramConfig, slideDiagramErrorDetail } from "@/lib/slide-diagrams";

export type SlideBlockMode = "export" | "presenter" | "preview";

type SlideBlockProps = {
  /** Where the block sits, for its labels: a slide, or a note in a notebook. */
  context?: "note" | "slide";
  documentPath?: string;
  fontFamily?: string;
  mode: SlideBlockMode;
  source: string;
  theme: string;
  /** Whether the note is in a shared notebook, when the caller knows (PDF export). */
  trust?: ContentTrust;
};

/** Set on a chart, diagram or embedded page until it has drawn; PDF export waits for none to remain. */
export const SLIDE_BLOCK_PENDING_ATTRIBUTE = HTML_EMBED_PENDING_ATTRIBUTE;

function themeTokens(theme: string) {
  return SLIDE_THEME_TOKENS[theme] ?? SLIDE_THEME_TOKENS.light;
}

/** Canvas resolution: slides are scaled up in the presenter and printed in export. */
function chartPixelRatio(mode: SlideBlockMode) {
  const base = typeof window === "undefined" ? 1 : Math.max(1, window.devicePixelRatio || 1);
  return mode === "preview" ? base : Math.min(4, Math.max(3, base * 2));
}

function BlockMessage({ children }: { children: string }) {
  return (
    <div className="markdown-slide-block-message">
      <TriangleAlert aria-hidden className="h-4 w-4 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

/** The chart's data as a table for screen readers (identity is never color alone). */
function ChartDataTable({ table, title }: { table: SlideChartTable; title?: string }) {
  return (
    <table className="sr-only">
      {title ? <caption>{title}</caption> : null}
      <thead>
        <tr>
          <th />
          {table.series.map((series) => (
            <th key={series.name}>{series.name}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {table.labels.map((label, row) => (
          <tr key={`${label}:${row}`}>
            <th>{label}</th>
            {table.series.map((series) => (
              <td key={series.name}>{series.values[row] ?? ""}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * A ```chart block: settings and data in YAML or JSON, drawn with Chart.js
 * in the slide's theme. Data only, so it renders in every notebook.
 */
export function SlideChart({ documentPath, fontFamily, mode, source, theme }: SlideBlockProps) {
  const t = useTranslations("slideLiveBlocks");
  const parsed = useMemo(() => parseSlideChartSpec(source), [source]);
  const spec = "spec" in parsed ? parsed.spec : null;
  const inlineTable = useMemo(() => (spec ? slideChartInlineTable(spec) : null), [spec]);
  const dataFile = spec && isSlideChartDataFile(spec.data) ? spec.data!.trim() : null;
  const [fileData, setFileData] = useState<{ key: string; table?: SlideChartTable; error?: string } | null>(null);
  const fileKey = dataFile && documentPath ? resolveDeckRelativePath(documentPath, dataFile) : null;
  const fileState = fileData && fileData.key === fileKey ? fileData : null;
  const table = dataFile ? fileState?.table ?? null : inlineTable;
  const error = "error" in parsed ? parsed.error : dataFile && !documentPath ? t("saveDeckToRead") : fileState?.error;
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!fileKey) return;
    let canceled = false;

    fetch(`/api/files/raw/${encodeFilePath(fileKey)}`)
      .then(async (response) => {
        if (!response.ok) throw new Error(t("couldNotReadFile", { file: dataFile ?? "", status: response.status }));
        return parseSlideChartCsv(await response.text());
      })
      .then((nextTable) => {
        if (!canceled) setFileData({ key: fileKey, table: nextTable });
      })
      .catch((reason: unknown) => {
        if (!canceled) setFileData({ key: fileKey, error: reason instanceof Error ? reason.message : String(reason) });
      });

    return () => {
      canceled = true;
    };
  }, [dataFile, fileKey, t]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;

    if (!spec || !canvas || !wrapper || (!table && !spec.datasets)) {
      return;
    }

    let canceled = false;
    let chart: { destroy: () => void } | null = null;
    wrapper.setAttribute(SLIDE_BLOCK_PENDING_ATTRIBUTE, "true");

    void import("chart.js/auto").then(({ Chart }) => {
      if (canceled) return;
      const tokens = themeTokens(theme);
      const config = buildSlideChartConfig(spec, table, tokens, { animate: mode === "presenter" });

      Chart.defaults.font.family = fontFamily ?? getComputedStyle(wrapper).fontFamily;
      (config.options as Record<string, unknown>).devicePixelRatio = chartPixelRatio(mode);
      chart = new Chart(canvas, config as never);
      requestAnimationFrame(() => wrapper.removeAttribute(SLIDE_BLOCK_PENDING_ATTRIBUTE));
    });

    return () => {
      canceled = true;
      chart?.destroy();
      wrapper.removeAttribute(SLIDE_BLOCK_PENDING_ATTRIBUTE);
    };
  }, [fontFamily, mode, spec, table, theme]);

  if (error) {
    return <BlockMessage>{error}</BlockMessage>;
  }

  return (
    <div
      ref={wrapperRef}
      className="markdown-slide-chart"
      style={{ height: spec?.height }}
      {...{ [SLIDE_BLOCK_PENDING_ATTRIBUTE]: "true" }}
    >
      <canvas ref={canvasRef} role="img" aria-label={spec?.title ?? t("chartDefault")} />
      {table ? <ChartDataTable table={table} title={spec?.title} /> : null}
    </div>
  );
}

let diagramQueue: Promise<unknown> = Promise.resolve();
let diagramSequence = 0;

const DIAGRAM_IMAGE_ATTRIBUTES = ["src", "href", "xlink:href"];

/**
 * Whether an image in a diagram label may load. Strict mode still allows
 * <img> in labels, so a shared notebook's diagrams load only https: images
 * (as with its Markdown images, a collaborator cannot make readers fetch a
 * local route); a relative path would resolve against the app, not the
 * notebook, so it never loads.
 */
function diagramImageAllowed(url: string, trust: ContentTrust) {
  if (trust === "shared") return /^https:\/\//i.test(url.trim());
  return safeImageUrl(url, "local") !== null;
}

/**
 * One diagram's SVG. Mermaid's configuration is global, so renders take
 * turns: configure for this block's theme, then draw. The SVG goes into the
 * page, so on top of Mermaid's strict mode it is sanitized again here.
 */
function renderDiagram(source: string, config: ReturnType<typeof buildSlideDiagramConfig>, trust: ContentTrust) {
  const run = diagramQueue.then(async () => {
    const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([import("mermaid"), import("dompurify")]);
    mermaid.initialize(config);
    const { svg } = await mermaid.render(`libera-diagram-${++diagramSequence}`, source);
    // The hook is DOMPurify's global state; sanitizing is synchronous, so it applies to this call only.
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (!/^(img|image)$/i.test(node.nodeName)) return;
      for (const name of DIAGRAM_IMAGE_ATTRIBUTES) {
        const value = node.getAttribute(name);
        if (value !== null && !diagramImageAllowed(value, trust)) node.removeAttribute(name);
      }
    });
    try {
      return DOMPurify.sanitize(svg, {
        ADD_TAGS: ["foreignObject"],
        HTML_INTEGRATION_POINTS: { foreignobject: true },
        USE_PROFILES: { html: true, svg: true, svgFilters: true },
      });
    } finally {
      DOMPurify.removeHook("afterSanitizeAttributes");
    }
  });
  diagramQueue = run.catch(() => undefined);
  return run;
}

/**
 * A ```mermaid block: a flowchart, sequence, class, state, ER, Gantt, pie,
 * mind map, timeline or other Mermaid diagram, drawn as SVG in the slide's
 * theme. Mermaid runs in strict mode (no scripts, click handlers or HTML in
 * labels), so diagrams render in every notebook, shared ones included.
 */
export function SlideDiagram({ documentPath, fontFamily, source, theme, trust: knownTrust }: SlideBlockProps) {
  const t = useTranslations("lib.slideDiagrams");
  const trust = useContentTrust(documentPath, knownTrust);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const key = `${theme}\n${trust}\n${fontFamily ?? ""}\n${source}`;
  // The last drawing stays up while the next one renders, so editing does not flicker.
  const [result, setResult] = useState<{ key: string; svg?: string; error?: string } | null>(null);

  useEffect(() => {
    let canceled = false;
    // Lettered like the text around it: a slide's body size, or a note's.
    const style = wrapperRef.current ? getComputedStyle(wrapperRef.current) : null;
    const family = fontFamily ?? style?.fontFamily ?? "sans-serif";

    renderDiagram(source, buildSlideDiagramConfig(themeTokens(theme), family, style?.fontSize), trust).then(
      (svg) => {
        if (!canceled) setResult({ key, svg });
      },
      (reason: unknown) => {
        if (!canceled) setResult({ key, error: slideDiagramErrorDetail(reason) });
      },
    );

    return () => {
      canceled = true;
    };
  }, [fontFamily, key, source, theme, trust]);

  return (
    <div
      ref={wrapperRef}
      className="markdown-slide-diagram"
      {...(result?.key === key ? {} : { [SLIDE_BLOCK_PENDING_ATTRIBUTE]: "true" })}
    >
      {result?.error !== undefined ? <BlockMessage>{t("error", { detail: result.error || "none" })}</BlockMessage> : null}
      {result?.svg ? <div dangerouslySetInnerHTML={{ __html: result.svg }} /> : null}
    </div>
  );
}

/**
 * Whether a fenced block draws something: ```chart or ```mermaid. (Pages that
 * run are HTML embeds, html-embed-frame.tsx, not code blocks.)
 */
export function isLiveCodeBlock(language: string | undefined) {
  return language === "chart" || language === "mermaid";
}

/** The renderer for a live block (see isLiveCodeBlock), in a slide or a note; null for any other block. */
export function SlideLiveBlock({ language, ...props }: SlideBlockProps & { language?: string; meta?: string }) {
  if (language === "chart") return <SlideChart {...props} />;
  if (language === "mermaid") return <SlideDiagram {...props} />;
  return null;
}

function subscribeAppTheme(listener: () => void) {
  // ThemeSync and PDF export both toggle the root's `dark` class.
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributeFilter: ["class"], attributes: true });
  return () => observer.disconnect();
}

/** The app's light or dark theme, as a slide theme name (notes follow the app). */
export function useAppSlideTheme(): "dark" | "light" {
  return useSyncExternalStore(
    subscribeAppTheme,
    () => (document.documentElement.classList.contains("dark") ? "dark" : "light"),
    () => "light",
  );
}

/**
 * A ```chart or ```mermaid block in a note: the slide renderers, themed like
 * the app instead of a deck.
 */
export function NotebookLiveBlock({
  block,
  documentPath,
  fontFamily,
  mode = "preview",
}: {
  block: MarkdownCodeBlock;
  documentPath?: string;
  fontFamily?: string;
  mode?: SlideBlockMode;
}) {
  const theme = useAppSlideTheme();
  const props = { context: "note" as const, documentPath, fontFamily, mode, source: block.code, theme };

  return (
    <div className="markdown-notebook-block">
      <SlideLiveBlock {...props} language={block.language} meta={block.meta} />
    </div>
  );
}

/** MarkdownRenderer's renderCodeBlock for notes: live blocks render, other code stays code. */
export function useNotebookCodeBlockRenderer(documentPath: string | undefined, fontFamily: string | undefined, mode: SlideBlockMode = "preview") {
  return useCallback(
    (block: MarkdownCodeBlock) =>
      isLiveCodeBlock(block.language) ? (
        <NotebookLiveBlock block={block} documentPath={documentPath} fontFamily={fontFamily} mode={mode} />
      ) : null,
    [documentPath, fontFamily, mode],
  );
}

/** An HTML page a note or slide embeds (`![Title](…@html/page.html)`), as MarkdownRenderer's renderHtmlEmbed passes it. */
export type MarkdownHtmlEmbed = { source: string; title: string };

/** MarkdownRenderer's renderHtmlEmbed for notes: the page runs in its frame, themed like the app. */
export function useNotebookHtmlEmbedRenderer(documentPath: string | undefined, mode: HtmlEmbedMode = "preview", trust?: ContentTrust) {
  const theme = useAppSlideTheme();
  return useCallback(
    (embed: MarkdownHtmlEmbed) => (
      // A block: MarkdownRenderer calls this only where a block fits (an embed among text is named instead).
      <div className="markdown-notebook-block markdown-html-embed">
        <HtmlEmbedFrame documentPath={documentPath} mode={mode} source={embed.source} theme={theme} title={embed.title} trust={trust} />
      </div>
    ),
    [documentPath, mode, theme, trust],
  );
}

function waitUntil(done: () => boolean, timeoutMs: number) {
  return new Promise<boolean>((resolve) => {
    const startedAt = Date.now();
    const check = () => {
      if (done()) resolve(true);
      else if (Date.now() - startedAt > timeoutMs) resolve(false);
      else window.setTimeout(check, 100);
    };
    check();
  });
}

/** Tells an embed that PDF export is done waiting for it, so it shows its fallback instead of a blank box. */
function giveUpOn(block: HTMLElement) {
  block.removeAttribute(SLIDE_BLOCK_PENDING_ATTRIBUTE);
  block.dispatchEvent(new CustomEvent(HTML_EMBED_GIVE_UP_EVENT, { bubbles: true }));
}

/**
 * Resolve once no chart or frame under `root` is still drawing (PDF export).
 * Live frames only lay out on screen, so each pending block is scrolled into
 * view in turn. Readiness counts per embed, not per DOM element: a frame that
 * is replaced shares its predecessor's `perBlockMs`, and an embed given up on
 * stays given up on. One that never finishes shows a visible fallback.
 */
export async function waitForSlideBlocksReady(root: HTMLElement, { perBlockMs = 6000, totalMs = 90000 } = {}) {
  const selector = `[${SLIDE_BLOCK_PENDING_ATTRIBUTE}]`;
  const deadline = Date.now() + totalMs;
  const spent = new Map<string, number>();
  const givenUp = new Set<string>();
  let gaveUp = false;

  for (let pending = root.querySelector<HTMLElement>(selector); pending && Date.now() < deadline; pending = root.querySelector<HTMLElement>(selector)) {
    const block = pending;
    const id = block.getAttribute(HTML_EMBED_ID_ATTRIBUTE);
    if (id && givenUp.has(id)) {
      giveUpOn(block);
      gaveUp = true;
      continue;
    }
    block.scrollIntoView({ block: "center" });
    const allowance = Math.min(perBlockMs - (id ? (spent.get(id) ?? 0) : 0), deadline - Date.now());
    const startedAt = Date.now();
    const finished = await waitUntil(() => !block.isConnected || !block.hasAttribute(SLIDE_BLOCK_PENDING_ATTRIBUTE), allowance);
    if (id) spent.set(id, (spent.get(id) ?? 0) + Date.now() - startedAt);
    if (!finished) {
      if (id) givenUp.add(id);
      giveUpOn(block);
      gaveUp = true;
    }
  }

  // The fallbacks need a render turn before they are printed.
  if (gaveUp) await new Promise<void>((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));
  window.scrollTo(0, 0);
}
