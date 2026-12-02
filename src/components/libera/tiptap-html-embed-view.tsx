"use client";

import type { NodeViewRenderer } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { AppWindow, FileCode, RotateCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { HtmlEmbedFrame } from "@/components/libera/html-embed-frame";
import { useAppSlideTheme } from "@/components/libera/slide-live-blocks";
import { htmlEmbedFileName, isHtmlEmbedSource } from "@/lib/html-embeds";
import { rawFileSourcePath } from "@/lib/markdown-image-sources";

// The Visual editor's HTML embeds (lib/html-embeds.ts): an image whose source
// is an .html page shows the page running, under a bar with its title,
// Reload and Edit HTML. Clicking the bar selects the embed (Backspace removes
// it); the page itself takes its own clicks and keys.

/** Sent (bubbling) by Edit HTML with `{ href }`, the page's library path (percent-encoded); the workspace opens it from the library, as the file tree leaves `_assets` out. */
export const HTML_EMBED_OPEN_SOURCE_EVENT = "libera:html-embed-open-source";

function safeDecode(part: string) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The library path of the page an embed shows (`Notebook/_assets/note/chart@html/chart.html`), or null when it cannot be told. */
export function htmlEmbedLibraryPath(documentPath: string, source: string) {
  const notebook = documentPath.split("/")[0];
  const join = (root: string, path: string) => {
    const parts: string[] = [];
    for (const part of path.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") return null;
      parts.push(part);
    }
    return root && parts.length ? [root, ...parts].join("/") : null;
  };
  if (source.startsWith("/api/markdown-assets/raw")) {
    try {
      const params = new URL(source, "http://libera.local").searchParams;
      const document = params.get("document") ?? documentPath;
      return join(document.split("/")[0], params.get("asset") ?? "");
    } catch {
      return null;
    }
  }
  if (source.startsWith("/api/files/raw/")) {
    try {
      const [rawNotebook, ...parts] = (rawFileSourcePath(source) ?? "").split("/");
      return join(rawNotebook, parts.join("/"));
    } catch {
      return null;
    }
  }
  if (source.startsWith("/")) return null;
  // An asset path starts at the notebook's root, not at the note.
  return join(notebook, source.split(/[?#]/, 1)[0].split("/").map(safeDecode).join("/"));
}

/** The page an embed shows as a library path, each segment percent-encoded (what Edit HTML sends), or null. */
export function htmlEmbedSourceHref(documentPath: string, source: string) {
  const path = htmlEmbedLibraryPath(documentPath, source);
  return path ? path.split("/").map(encodeURIComponent).join("/") : null;
}

function HtmlEmbedView({ documentPath, untitled, node, selected }: ReactNodeViewProps & { documentPath: string; untitled: boolean }) {
  const t = useTranslations("htmlEmbed");
  const theme = useAppSlideTheme();
  const [reloadKey, setReloadKey] = useState(0);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const source = String(node.attrs.src ?? "");
  const title = String(node.attrs.alt ?? "").trim();
  const fileName = htmlEmbedFileName(source);
  const href = untitled ? null : htmlEmbedSourceHref(documentPath, source);

  return (
    <NodeViewWrapper ref={wrapperRef} className="libera-html-embed" data-selected={selected ? "true" : undefined}>
      <div className="libera-html-embed-bar" contentEditable={false}>
        <AppWindow aria-hidden className="size-3.5 shrink-0" />
        <span className="libera-html-embed-title">{title || fileName}</span>
        {title && fileName ? <span className="libera-html-embed-file">{fileName}</span> : null}
        <span className="flex-1" />
        <button type="button" title={t("reloadTitle")} aria-label={t("reloadTitle")} onClick={() => setReloadKey((key) => key + 1)}>
          <RotateCw aria-hidden className="size-3.5" />
        </button>
        {href ? (
          <button
            type="button"
            title={t("editSourceTitle", { file: fileName })}
            aria-label={t("editSourceTitle", { file: fileName })}
            onClick={() => wrapperRef.current?.dispatchEvent(new CustomEvent(HTML_EMBED_OPEN_SOURCE_EVENT, { bubbles: true, detail: { href } }))}
          >
            <FileCode aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>
      <div contentEditable={false}>
        <HtmlEmbedFrame documentPath={untitled ? "" : documentPath} reloadKey={reloadKey} source={source} theme={theme} title={title} />
      </div>
    </NodeViewWrapper>
  );
}

/**
 * The image node view for one document: HTML embeds get the view above,
 * every other image `fallback`'s. A source that changes between a page and
 * an image recreates the view.
 */
export function createHtmlEmbedImageNodeView(documentPath: string, fallback: NodeViewRenderer, untitled = false): NodeViewRenderer {
  function View(props: ReactNodeViewProps) {
    return <HtmlEmbedView {...props} documentPath={documentPath} untitled={untitled} />;
  }
  const embed = ReactNodeViewRenderer(View, {
    update: ({ newNode, updateProps }) => {
      if (!isHtmlEmbedSource(String(newNode.attrs.src ?? ""))) return false;
      updateProps();
      return true;
    },
  });
  return (props) => {
    if (isHtmlEmbedSource(String(props.node.attrs.src ?? ""))) return embed(props);
    const view = fallback(props);
    const update = view.update?.bind(view);
    if (update) {
      view.update = (node, ...rest) => (isHtmlEmbedSource(String(node.attrs.src ?? "")) ? false : update(node, ...rest));
    }
    return view;
  };
}
