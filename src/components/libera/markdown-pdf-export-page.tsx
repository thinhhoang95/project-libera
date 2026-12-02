"use client";

import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { MarkdownRenderer } from "@/components/markdown-renderer";
import { MarkdownSlidesPrintDocument } from "@/components/libera/markdown-slides-viewer";
import { useNotebookCodeBlockRenderer, useNotebookHtmlEmbedRenderer, waitForSlideBlocksReady } from "@/components/libera/slide-live-blocks";
import { parseMarkdownSlides } from "@/lib/markdown-slides";
import type { ContentTrust } from "@/lib/markdown-sanitize";
import { ensureUserFonts, whenUserFontsLoaded } from "@/lib/user-fonts";
import {
  ReferenceRenderProvider,
  referenceNotebookForPath,
  waitForReferencesReady,
} from "@/components/libera/references/reference-render-context";
import {
  DEFAULT_RENDERED_MARKDOWN_FONT_FAMILY,
  getRenderedMarkdownFontStack,
  type MarkdownPreferences,
} from "@/lib/markdown-preferences";

type MarkdownPdfExportPayload = {
  content: string;
  documentPath?: string;
  kind?: "document" | "slides";
  title?: string;
  /** Whether the note is in a shared notebook, when the caller knows; the export window cannot tell. */
  trust?: ContentTrust;
};

type PendingRender = {
  reject: (reason?: unknown) => void;
  resolve: () => void;
};

type MarkdownPdfExportPageProps = {
  markdownPreferences: MarkdownPreferences;
  /** The visual editor theme's text font; "" is the system font. */
  textFont: string;
};

function normalizePayload(payload: MarkdownPdfExportPayload): MarkdownPdfExportPayload {
  return {
    content: typeof payload.content === "string" ? payload.content : "",
    documentPath:
      typeof payload.documentPath === "string" ? payload.documentPath : undefined,
    kind: payload.kind === "slides" ? "slides" : "document",
    title: typeof payload.title === "string" ? payload.title : undefined,
    trust: payload.trust === "shared" || payload.trust === "local" ? payload.trust : undefined,
  };
}

function nextFrame() {
  return new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

async function waitForImages(root: HTMLElement) {
  const images = Array.from(root.querySelectorAll("img"));

  await Promise.all(
    images.map(
      (image) =>
        new Promise<void>((resolve) => {
          if (image.complete) {
            resolve();
            return;
          }

          image.addEventListener("load", () => resolve(), { once: true });
          image.addEventListener("error", () => resolve(), { once: true });
        }),
    ),
  );
}

function fitOversizedDisplayMath(root: HTMLElement) {
  const displayMathElements = Array.from(
    root.querySelectorAll<HTMLElement>(".katex-display"),
  );

  for (const displayMathElement of displayMathElements) {
    displayMathElement.style.removeProperty("font-size");
  }

  for (const displayMathElement of displayMathElements) {
    const mathElement =
      displayMathElement.querySelector<HTMLElement>(".katex-html") ??
      displayMathElement.querySelector<HTMLElement>(".katex");
    const availableWidth =
      displayMathElement.clientWidth || displayMathElement.getBoundingClientRect().width;
    const contentWidth =
      mathElement?.scrollWidth || mathElement?.getBoundingClientRect().width || 0;

    if (availableWidth <= 0 || contentWidth <= availableWidth) {
      continue;
    }

    displayMathElement.style.fontSize = `${(availableWidth - 1) / contentWidth}em`;
  }
}

async function waitForExportReady(root: HTMLElement) {
  await nextFrame();
  // Citations need the notebook's library and style, then formatting; the
  // printed PDF must show formatted citations and the bibliography.
  await waitForReferencesReady(root);
  await nextFrame();
  await nextFrame();
  // Windows per-user fonts are registered from their files; wait for them too.
  await whenUserFontsLoaded();
  await document.fonts?.ready;
  await waitForImages(root);
  // Slide charts and live HTML frames draw after their data and scripts load.
  await waitForSlideBlocksReady(root);
  fitOversizedDisplayMath(root);
  await nextFrame();
}

export function MarkdownPdfExportPage({
  markdownPreferences,
  textFont,
}: MarkdownPdfExportPageProps) {
  const t = useTranslations("markdownPdfExportPage");
  const [payload, setPayload] = useState<MarkdownPdfExportPayload | null>(null);
  const pendingRendersRef = useRef<PendingRender[]>([]);
  const rootRef = useRef<HTMLElement | null>(null);
  const deck = useMemo(
    () => (payload?.kind === "slides" ? parseMarkdownSlides(payload.content) : null),
    [payload],
  );
  const documentFontFamily = getRenderedMarkdownFontStack(textFont || DEFAULT_RENDERED_MARKDOWN_FONT_FAMILY);
  const renderCodeBlock = useNotebookCodeBlockRenderer(payload?.documentPath, documentFontFamily, "export");
  const renderHtmlEmbed = useNotebookHtmlEmbedRenderer(payload?.documentPath, "export", payload?.trust);

  useEffect(() => {
    void ensureUserFonts([textFont]);
  }, [textFont]);

  useEffect(() => {
    const { documentElement } = document;
    const previousColorScheme = documentElement.style.colorScheme;
    const hadDarkClass = documentElement.classList.contains("dark");

    documentElement.classList.add("libera-markdown-export-mode");
    documentElement.classList.remove("dark");
    documentElement.style.colorScheme = "light";

    window.liberaMarkdownPdfExport = {
      render: (nextPayload) =>
        new Promise<void>((resolve, reject) => {
          pendingRendersRef.current.push({ reject, resolve });
          setPayload(normalizePayload(nextPayload));
        }),
    };

    return () => {
      documentElement.classList.remove("libera-markdown-export-mode");
      documentElement.classList.toggle("dark", hadDarkClass);
      documentElement.style.colorScheme = previousColorScheme;
      delete window.liberaMarkdownPdfExport;
    };
  }, []);

  useEffect(() => {
    if (!payload) {
      return;
    }

    if (payload.title) {
      document.title = payload.title;
    }

    let canceled = false;

    async function resolvePendingRenders() {
      try {
        const root = rootRef.current;

        if (!root) {
          throw new Error("Markdown export root is unavailable.");
        }

        await waitForExportReady(root);

        if (canceled) {
          return;
        }

        const pendingRenders = pendingRendersRef.current.splice(0);
        pendingRenders.forEach(({ resolve }) => resolve());
      } catch (error) {
        const pendingRenders = pendingRendersRef.current.splice(0);
        pendingRenders.forEach(({ reject }) => reject(error));
      }
    }

    void resolvePendingRenders();

    return () => {
      canceled = true;
    };
  }, [payload]);

  if (deck && payload) {
    return (
      <main ref={rootRef} className="markdown-slides-export-page">
        <ReferenceRenderProvider notebook={referenceNotebookForPath(payload.documentPath)}>
          <MarkdownSlidesPrintDocument
            baseLineHeight={markdownPreferences.baseLineHeight}
            deck={deck}
            documentPath={payload.documentPath}
            fontFamily={documentFontFamily}
            mathMarkers={markdownPreferences}
            trust={payload.trust}
          />
        </ReferenceRenderProvider>
      </main>
    );
  }

  return (
    <main className="markdown-pdf-export-page">
      <article ref={rootRef} className="markdown-pdf-export-document">
        {payload ? (
          <ReferenceRenderProvider notebook={referenceNotebookForPath(payload.documentPath)}>
            <MarkdownRenderer
              mathMarkers={markdownPreferences}
              baseFontSize={markdownPreferences.pdfExportBaseFontSize}
              baseLineHeight={markdownPreferences.pdfExportBaseLineHeight}
              content={payload.content}
              documentPath={payload.documentPath}
              fontFamily={documentFontFamily}
              renderCodeBlock={renderCodeBlock}
              renderHtmlEmbed={renderHtmlEmbed}
            />
          </ReferenceRenderProvider>
        ) : (
          <p className="markdown-pdf-export-loading">{t("preparing")}</p>
        )}
      </article>
    </main>
  );
}
