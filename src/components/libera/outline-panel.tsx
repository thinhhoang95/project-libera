"use client";

import { DefinitionsPanel } from "@/components/libera/definitions-panel";
import { OUTLINE_VIEW_EVENT, readStoredOutlineView, storeOutlineView, type OutlinePanelView } from "@/components/libera/outline-view";
import { LatexOutline } from "@/components/libera/latex/latex-outline";
import { PdfDocumentOutline } from "@/components/libera/pdf-outline-panel";
import {
  ChevronDown,
  ChevronRight,
  ListTree,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { createPortal } from "react-dom";
import { startTransition, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, MouseEvent as ReactMouseEvent, RefObject } from "react";
import { useMarkdownDisplayPreference, useMarkdownDisplayPreferenceActions } from "@/components/libera/markdown-display-preferences";
import { MarkdownSlidesOutlinePreview } from "@/components/libera/markdown-slides-outline-preview";
import { SidebarNameTooltipButton } from "@/components/libera/sidebar-name-tooltip";
import type { OpenTab } from "@/components/libera/types";
import { isMarkdownSlidesPath } from "@/lib/markdown-slides";
import { scrollTextareaToOffset } from "@/lib/textarea-position";
import { MARKDOWN_OUTLINE_NAVIGATE_EVENT, type MarkdownOutlineNavigateDetail } from "@/lib/markdown-outline-navigation";
import type { MathMarkerSettings } from "@/lib/math-markers";
import type { LiberaFileNode } from "@/lib/types";
import { editedTextFor } from "@/lib/collab/client/edited-text";
import { getSharedDocRegistry } from "@/lib/collab/client/registry";
import { useLiveMarkdownLine } from "./live-reading-position";

type OutlinePanelProps = {
  activeTab?: OpenTab;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onOpenFile: (
    file: LiberaFileNode,
    options?: { viewState?: OpenTab["viewState"] },
  ) => Promise<void>;
  onSetDraft: (value: string) => void;
  mathMarkers?: MathMarkerSettings;
};

type MarkdownHeading = {
  id: string;
  level: number;
  line: number;
  offset: number;
  text: string;
};

const MARKDOWN_OUTLINE_PARSE_DELAY_MS = 250;

type MarkdownOutlineState = {
  draft: string;
  headings: MarkdownHeading[];
  tabId: string;
};

type MarkdownSectionDropPlacement = "after" | "before";

type MarkdownSectionMoveResult = {
  nextLine: number;
  nextMarkdown: string;
  nextOffset: number;
};

type MarkdownOutlineDropTarget = {
  headingId: string;
  placement: MarkdownSectionDropPlacement;
};

type MarkdownOutlineContextMenuState = {
  headingId: string;
  x: number;
  y: number;
};

function stripInlineMarkdown(value: string) {
  return value
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_~]/g, "")
    .trim();
}

function parseMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  const lines = markdown.split("\n");
  let offset = 0;
  let fence: string | null = null;

  lines.forEach((line, index) => {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);

    if (fenceMatch) {
      const marker = fenceMatch[1]?.[0] ?? null;

      if (!fence) {
        fence = marker;
      } else if (marker === fence) {
        fence = null;
      }
    }

    if (!fence) {
      const headingMatch = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
      const text = stripInlineMarkdown(headingMatch?.[2] ?? "");

      if (headingMatch && text) {
        headings.push({
          id: `${index + 1}:${offset}`,
          level: headingMatch[1]?.length ?? 1,
          line: index + 1,
          offset,
          text,
        });
      }
    }

    offset += line.length + 1;
  });

  return headings;
}

function getMarkdownHeadingSectionEnd(
  markdown: string,
  headings: MarkdownHeading[],
  headingIndex: number,
) {
  const heading = headings[headingIndex];

  if (!heading) {
    return markdown.length;
  }

  const nextSection = headings
    .slice(headingIndex + 1)
    .find((candidate) => candidate.level <= heading.level);

  return nextSection?.offset ?? markdown.length;
}

function lineForOffset(value: string, offset: number) {
  return value.slice(0, Math.max(0, Math.min(offset, value.length))).split("\n")
    .length;
}

function getActiveMarkdownHeadingId(
  headings: MarkdownHeading[],
  activeLine: number | undefined,
) {
  if (activeLine === undefined) {
    return null;
  }

  let activeHeadingId: string | null = null;

  for (const heading of headings) {
    if (heading.line > activeLine) {
      break;
    }

    activeHeadingId = heading.id;
  }

  return activeHeadingId;
}

function insertMarkdownSection(
  markdown: string,
  insertionOffset: number,
  section: string,
) {
  const before = markdown.slice(0, insertionOffset);
  const after = markdown.slice(insertionOffset);
  const prefix = before && !before.endsWith("\n") ? "\n" : "";
  const suffix = after && !section.endsWith("\n") ? "\n" : "";
  const nextOffset = before.length + prefix.length;

  return {
    nextMarkdown: `${before}${prefix}${section}${suffix}${after}`,
    nextOffset,
  };
}

function moveMarkdownHeadingSection(
  markdown: string,
  headings: MarkdownHeading[],
  sourceHeadingId: string,
  targetHeadingId: string,
  placement: MarkdownSectionDropPlacement,
): MarkdownSectionMoveResult | null {
  const sourceIndex = headings.findIndex((heading) => heading.id === sourceHeadingId);
  const targetIndex = headings.findIndex((heading) => heading.id === targetHeadingId);

  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
    return null;
  }

  const sourceHeading = headings[sourceIndex];
  const targetHeading = headings[targetIndex];
  const sourceStart = sourceHeading.offset;
  const sourceEnd = getMarkdownHeadingSectionEnd(markdown, headings, sourceIndex);
  const targetSectionEnd = getMarkdownHeadingSectionEnd(markdown, headings, targetIndex);

  if (
    targetHeading.offset >= sourceStart &&
    targetHeading.offset < sourceEnd
  ) {
    return null;
  }

  const sourceSection = markdown.slice(sourceStart, sourceEnd);
  const markdownWithoutSource = `${markdown.slice(0, sourceStart)}${markdown.slice(
    sourceEnd,
  )}`;
  const targetInsertionOffset =
    placement === "before" ? targetHeading.offset : targetSectionEnd;
  const insertionOffset =
    targetInsertionOffset > sourceStart
      ? targetInsertionOffset - sourceSection.length
      : targetInsertionOffset;
  const insertion = insertMarkdownSection(
    markdownWithoutSource,
    insertionOffset,
    sourceSection,
  );

  if (insertion.nextMarkdown === markdown) {
    return null;
  }

  return {
    ...insertion,
    nextLine: lineForOffset(insertion.nextMarkdown, insertion.nextOffset),
  };
}

function deleteMarkdownHeadingSection(
  markdown: string,
  headings: MarkdownHeading[],
  headingId: string,
): MarkdownSectionMoveResult | null {
  const headingIndex = headings.findIndex((heading) => heading.id === headingId);

  if (headingIndex < 0) {
    return null;
  }

  const heading = headings[headingIndex];
  const sectionEnd = getMarkdownHeadingSectionEnd(markdown, headings, headingIndex);
  const nextMarkdown = `${markdown.slice(0, heading.offset)}${markdown.slice(
    sectionEnd,
  )}`;
  const nextOffset = Math.min(heading.offset, nextMarkdown.length);

  if (nextMarkdown === markdown) {
    return null;
  }

  return {
    nextLine: lineForOffset(nextMarkdown, nextOffset),
    nextMarkdown,
    nextOffset,
  };
}

function canMoveMarkdownHeadingSection(
  markdown: string,
  headings: MarkdownHeading[],
  sourceHeadingId: string,
  targetHeadingId: string,
) {
  const sourceIndex = headings.findIndex((heading) => heading.id === sourceHeadingId);
  const targetIndex = headings.findIndex((heading) => heading.id === targetHeadingId);

  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
    return false;
  }

  const sourceHeading = headings[sourceIndex];
  const targetHeading = headings[targetIndex];
  const sourceEnd = getMarkdownHeadingSectionEnd(markdown, headings, sourceIndex);

  return !(
    targetHeading.offset >= sourceHeading.offset &&
    targetHeading.offset < sourceEnd
  );
}

function getDropPlacement(event: DragEvent<HTMLElement>) {
  const rect = event.currentTarget.getBoundingClientRect();

  return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
}

function restoreMarkdownTextareaToSection(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  offset: number,
) {
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;

      if (!textarea) {
        return;
      }

      textarea.focus();
      textarea.setSelectionRange(offset, offset);
      scrollTextareaToOffset(textarea, offset, { block: "start" });
    });
  });
}

function useMarkdownOutline(activeTab?: OpenTab) {
  const hasActiveTab = Boolean(activeTab);
  const tabId = activeTab?.id ?? "";
  const draft = activeTab?.draft ?? "";
  const updateSequenceRef = useRef(0);
  const [outlineState, setOutlineState] = useState<MarkdownOutlineState>(() => ({
    draft,
    headings: activeTab ? parseMarkdownHeadings(draft) : [],
    tabId,
  }));

  useEffect(() => {
    updateSequenceRef.current += 1;
    const updateSequence = updateSequenceRef.current;

    if (!hasActiveTab) {
      const timeout = window.setTimeout(() => {
        startTransition(() => {
          setOutlineState((current) =>
            updateSequenceRef.current !== updateSequence ||
            (current.tabId === "" &&
              current.draft === "" &&
              current.headings.length === 0)
              ? current
              : { draft: "", headings: [], tabId: "" },
          );
        });
      }, 0);

      return () => window.clearTimeout(timeout);
    }

    if (outlineState.tabId === tabId && outlineState.draft === draft) {
      return;
    }

    const parseDelay =
      outlineState.tabId === tabId ? MARKDOWN_OUTLINE_PARSE_DELAY_MS : 0;
    const timeout = window.setTimeout(() => {
      startTransition(() => {
        setOutlineState((current) => {
          if (
            updateSequenceRef.current !== updateSequence ||
            (current.tabId === tabId && current.draft === draft)
          ) {
            return current;
          }

          return {
            draft,
            headings: parseMarkdownHeadings(draft),
            tabId,
          };
        });
      });
    }, parseDelay);

    return () => window.clearTimeout(timeout);
  }, [
    draft,
    hasActiveTab,
    outlineState.draft,
    outlineState.tabId,
    tabId,
  ]);

  return outlineState.tabId === tabId
    ? outlineState
    : { draft: "", headings: [], tabId: "" };
}

export function OutlinePanel({
  activeTab,
  textareaRef,
  onOpenFile,
  onSetDraft,
  mathMarkers,
}: OutlinePanelProps) {
  const outlineExpansionLevel = useMarkdownDisplayPreference("outlineExpansionLevel");
  const { updatePreferences, flushPreferences } = useMarkdownDisplayPreferenceActions();
  const t = useTranslations("outlinePanel");
  const [view, setView] = useState<OutlinePanelView>(readStoredOutlineView);

  function chooseView(next: OutlinePanelView) {
    setView(next);
    storeOutlineView(next);
  }

  // The command palette can switch the view while the panel is open.
  useEffect(() => {
    function handleView(event: Event) {
      const next = (event as CustomEvent<OutlinePanelView>).detail;
      if (next === "outline" || next === "definitions") setView(next);
    }
    window.addEventListener(OUTLINE_VIEW_EVENT, handleView);
    return () => window.removeEventListener(OUTLINE_VIEW_EVENT, handleView);
  }, []);

  const viewTab = (id: OutlinePanelView, label: string) => (
    <button
      type="button"
      role="tab"
      id={`outline-view-tab-${id}`}
      aria-controls="outline-view-panel"
      aria-selected={view === id}
      className={`inline-flex items-center rounded-md px-2.5 py-1 text-xs font-medium ${view === id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
      onClick={() => chooseView(id)}
    >
      {label}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-[52px] items-center justify-between gap-2 px-3 py-3">
        <h2 className="text-sm font-semibold text-foreground">
          {t("outlines")}
        </h2>
        <div className="flex gap-1 rounded-lg bg-muted p-1" role="tablist" aria-label={t("outlineViews")}>
          {viewTab("outline", t("outlineTab"))}
          {viewTab("definitions", t("definitionsTab"))}
        </div>
      </div>
      <div id="outline-view-panel" role="tabpanel" aria-labelledby={`outline-view-tab-${view}`} className="min-h-0 flex-1 space-y-4 overflow-auto px-3 py-3">
        {view === "definitions" ? (
          <DefinitionsPanel activeTab={activeTab} mathMarkers={mathMarkers} onOpenFile={onOpenFile} />
        ) : activeTab?.file.fileType === "markdown" &&
        isMarkdownSlidesPath(activeTab.file.path) ? (
          <MarkdownSlidesOutlinePreview
            activeTab={activeTab}
            textareaRef={textareaRef}
            onOpenFile={onOpenFile}
          />
        ) : activeTab?.file.fileType === "markdown" ? (
          <MarkdownOutline
            key={activeTab.id}
            activeTab={activeTab}
            expansionLevel={outlineExpansionLevel}
            onExpansionLevelChange={(level) => {
              updatePreferences({ outlineExpansionLevel: level });
              flushPreferences();
            }}
            textareaRef={textareaRef}
            onOpenFile={onOpenFile}
            onSetDraft={onSetDraft}
          />
        ) : activeTab?.file.fileType === "latex" ? (
          <LatexOutline
            key={activeTab.id}
            activeTab={activeTab}
            expansionLevel={outlineExpansionLevel}
            onExpansionLevelChange={(level) => {
              updatePreferences({ outlineExpansionLevel: level });
              flushPreferences();
            }}
            onOpenFile={onOpenFile}
          />
        ) : activeTab?.file.fileType === "pdf" && !activeTab.gallery ? (
          <PdfDocumentOutline
            key={activeTab.file.path}
            activeTab={activeTab}
            expansionLevel={outlineExpansionLevel}
            onExpansionLevelChange={(level) => {
              updatePreferences({ outlineExpansionLevel: level });
              flushPreferences();
            }}
            onOpenFile={onOpenFile}
          />
        ) : (
          <EmptyOutline />
        )}
      </div>
    </div>
  );
}

function EmptyOutline() {
  const t = useTranslations("outlinePanel");
  return (
    <p className="rounded-lg border border-dashed border-input px-3 py-4 text-sm text-muted-foreground">
      {t("emptyState")}
    </p>
  );
}

function MarkdownOutline({
  activeTab,
  expansionLevel,
  onExpansionLevelChange,
  textareaRef,
  onOpenFile,
  onSetDraft,
}: {
  activeTab?: OpenTab;
  expansionLevel: number;
  onExpansionLevelChange: (level: number) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onOpenFile: (
    file: LiberaFileNode,
    options?: { viewState?: OpenTab["viewState"] },
  ) => Promise<void>;
  onSetDraft: (value: string) => void;
}) {
  const t = useTranslations("outlinePanel");
  const outlineState = useMarkdownOutline(activeTab);
  const headings = outlineState.headings;
  const [query, setQuery] = useState("");
  const [expandedHeadings, setExpandedHeadings] = useState<Record<string, boolean>>({});
  const normalizedQuery = query.trim().toLowerCase();
  const filteredHeadings = useMemo(
    () => {
      let collapsedLevel: number | null = null;
      const visible: Array<{ heading: MarkdownHeading; hasChildren: boolean; expanded: boolean }> = [];

      for (const [index, heading] of headings.entries()) {
        const hasChildren = (headings[index + 1]?.level ?? 0) > heading.level;
        const expanded = expandedHeadings[heading.id] ?? heading.level < expansionLevel;

        // Search includes matches inside collapsed branches.
        if (normalizedQuery) {
          if (heading.text.toLowerCase().includes(normalizedQuery)) {
            visible.push({ heading, hasChildren: false, expanded });
          }
          continue;
        }

        if (collapsedLevel !== null && heading.level > collapsedLevel) {
          continue;
        }

        collapsedLevel = hasChildren && !expanded ? heading.level : null;
        visible.push({ heading, hasChildren, expanded });
      }

      return visible;
    },
    [headings, normalizedQuery, expansionLevel, expandedHeadings],
  );
  const outlineIsCurrent = outlineState.draft === (activeTab?.draft ?? "");
  // The line scrolling reports lives here until it is stored at a pause.
  const liveMarkdownLine = useLiveMarkdownLine(activeTab?.id);
  const activeMarkdownLine =
    liveMarkdownLine ??
    activeTab?.viewState?.markdown?.line ??
    (typeof activeTab?.viewState?.markdown?.selectionStart === "number"
      ? lineForOffset(activeTab.draft, activeTab.viewState.markdown.selectionStart)
      : undefined);
  const activeHeadingId = outlineIsCurrent
    ? getActiveMarkdownHeadingId(headings, activeMarkdownLine)
    : null;
  const [draggingHeadingId, setDraggingHeadingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<MarkdownOutlineDropTarget | null>(
    null,
  );
  const [contextMenu, setContextMenu] =
    useState<MarkdownOutlineContextMenuState | null>(null);

  useEffect(() => {
    if (!contextMenu) {
      return;
    }

    function closeContextMenu() {
      setContextMenu(null);
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        closeContextMenu();
      }
    }

    window.addEventListener("pointerdown", closeContextMenu);
    window.addEventListener("scroll", closeContextMenu, true);
    window.addEventListener("resize", closeContextMenu);
    window.addEventListener("keydown", handleKeyDown);

    return () => {
      window.removeEventListener("pointerdown", closeContextMenu);
      window.removeEventListener("scroll", closeContextMenu, true);
      window.removeEventListener("resize", closeContextMenu);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [contextMenu]);

  async function navigateToHeading(heading: MarkdownHeading) {
    if (!activeTab || !outlineIsCurrent) {
      return;
    }

    await onOpenFile(activeTab.file, {
      viewState: {
        markdown: {
          line: heading.line,
          selectionEnd: heading.offset,
          selectionStart: heading.offset,
        },
      },
    });

    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;

      if (!textarea) {
        window.dispatchEvent(new CustomEvent<MarkdownOutlineNavigateDetail>(MARKDOWN_OUTLINE_NAVIGATE_EVENT, {
          detail: { documentPath: activeTab.file.path, markdown: outlineState.draft, offset: heading.offset },
        }));
        return;
      }

      // The outline is of the shared text; its editor may show the edited file.
      const edited = editedTextFor(getSharedDocRegistry().sessionForTab(activeTab.id));
      const offset = edited?.fromShared({ start: heading.offset, end: heading.offset }).start ?? heading.offset;
      textarea.focus();
      textarea.setSelectionRange(offset, offset);
      scrollTextareaToOffset(textarea, offset, { block: "start" });
    });
  }

  function handleHeadingDragStart(
    event: DragEvent<HTMLButtonElement>,
    heading: MarkdownHeading,
  ) {
    setContextMenu(null);

    if (!outlineIsCurrent) {
      event.preventDefault();
      return;
    }

    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", heading.id);
    setDraggingHeadingId(heading.id);
    setDropTarget(null);
  }

  function handleHeadingDragOver(
    event: DragEvent<HTMLButtonElement>,
    heading: MarkdownHeading,
  ) {
    const sourceHeadingId = draggingHeadingId ?? event.dataTransfer.getData("text/plain");

    if (
      !outlineIsCurrent ||
      !sourceHeadingId ||
      !canMoveMarkdownHeadingSection(
        outlineState.draft,
        headings,
        sourceHeadingId,
        heading.id,
      )
    ) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = "move";

    const placement = getDropPlacement(event);
    setDropTarget((current) =>
      current?.headingId === heading.id && current.placement === placement
        ? current
        : { headingId: heading.id, placement },
    );
  }

  function handleHeadingDragLeave(
    event: DragEvent<HTMLButtonElement>,
    heading: MarkdownHeading,
  ) {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return;
    }

    setDropTarget((current) =>
      current?.headingId === heading.id ? null : current,
    );
  }

  function handleHeadingDrop(
    event: DragEvent<HTMLButtonElement>,
    heading: MarkdownHeading,
  ) {
    event.preventDefault();

    const sourceHeadingId = draggingHeadingId ?? event.dataTransfer.getData("text/plain");
    const placement = dropTarget?.headingId === heading.id
      ? dropTarget.placement
      : getDropPlacement(event);

    setDraggingHeadingId(null);
    setDropTarget(null);

    if (!activeTab || !outlineIsCurrent || !sourceHeadingId) {
      return;
    }

    const moveResult = moveMarkdownHeadingSection(
      outlineState.draft,
      headings,
      sourceHeadingId,
      heading.id,
      placement,
    );

    if (!moveResult) {
      return;
    }

    onSetDraft(moveResult.nextMarkdown);

    void onOpenFile(activeTab.file, {
      viewState: {
        markdown: {
          line: moveResult.nextLine,
          selectionEnd: moveResult.nextOffset,
          selectionStart: moveResult.nextOffset,
        },
      },
    });
    restoreMarkdownTextareaToSection(textareaRef, moveResult.nextOffset);
  }

  function handleHeadingDragEnd() {
    setDraggingHeadingId(null);
    setDropTarget(null);
  }

  function openHeadingContextMenu(
    event: ReactMouseEvent<HTMLButtonElement>,
    heading: MarkdownHeading,
  ) {
    if (!outlineIsCurrent) {
      return;
    }

    event.preventDefault();
    const menuWidth = 192;
    const menuHeight = 44;

    setContextMenu({
      headingId: heading.id,
      x: Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8)),
      y: Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8)),
    });
  }

  function deleteHeadingSection(headingId: string) {
    if (!activeTab || !outlineIsCurrent) {
      setContextMenu(null);
      return;
    }

    const deleteResult = deleteMarkdownHeadingSection(
      outlineState.draft,
      headings,
      headingId,
    );

    setContextMenu(null);

    if (!deleteResult) {
      return;
    }

    onSetDraft(deleteResult.nextMarkdown);

    void onOpenFile(activeTab.file, {
      viewState: {
        markdown: {
          line: deleteResult.nextLine,
          selectionEnd: deleteResult.nextOffset,
          selectionStart: deleteResult.nextOffset,
        },
      },
    });
    restoreMarkdownTextareaToSection(textareaRef, deleteResult.nextOffset);
  }

  return (
    <section>
      <div className="relative mb-3">
        <Search
          aria-hidden
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        />
        <input
          aria-label={t("searchHeadingsLabel")}
          className="libera-panel-field libera-panel-field--search w-full"
          placeholder={t("searchHeadings")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              setQuery("");
            } else if (event.key === "Enter" && filteredHeadings[0]) {
              event.preventDefault();
              void navigateToHeading(filteredHeadings[0].heading);
            }
          }}
        />
        {query ? (
          <button
            aria-label={t("clearHeadingSearch")}
            className="absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            type="button"
            onClick={() => setQuery("")}
            onMouseDown={(event) => event.preventDefault()}
          >
            <X aria-hidden className="h-4 w-4" />
          </button>
        ) : null}
      </div>
      <label className="mb-3 flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
        <span>{t("expandTo")}</span>
        <span className="relative">
          <select
            aria-label={t("expansionLevel")}
            className="libera-panel-field libera-panel-field--compact pl-3 pr-8"
            value={expansionLevel}
            onChange={(event) => {
              onExpansionLevelChange(Number(event.target.value));
              setExpandedHeadings({});
            }}
          >
            {[1, 2, 3, 4, 5, 6].map((level) => (
              <option key={level} value={level}>{t("level", { level })}</option>
            ))}
          </select>
        </span>
      </label>
      <div className="mb-2 flex items-center gap-2 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        <ListTree aria-hidden className="h-3.5 w-3.5" />
        <span className="min-w-0 flex-1 truncate">{t("headings")}</span>
      </div>
      {!activeTab ? (
        <p className="rounded-lg border border-dashed border-input px-3 py-4 text-sm text-muted-foreground">
          {t("openMarkdownForHeadings")}
        </p>
      ) : filteredHeadings.length ? (
        <div className="space-y-0.5" role="tree" aria-label={t("headingsOf", { name: activeTab.file.name })}>
          {filteredHeadings.map(({ heading, hasChildren, expanded }) => {
            const activeDropPlacement =
              dropTarget?.headingId === heading.id ? dropTarget.placement : null;
            const isDragging = draggingHeadingId === heading.id;
            const isActive = activeHeadingId === heading.id;

            return (
              <div
                key={heading.id}
                role="treeitem"
                aria-level={heading.level}
                aria-selected={isActive}
                aria-expanded={hasChildren ? expanded : undefined}
                className="flex items-start gap-0.5"
                style={{ paddingLeft: normalizedQuery ? 0 : `${(heading.level - 1) * 12}px` }}
              >
                {hasChildren ? (
                  <button
                    aria-label={expanded ? t("collapseHeading", { heading: heading.text }) : t("expandHeading", { heading: heading.text })}
                    aria-expanded={expanded}
                    className="libera-sidebar-icon-button mt-1 inline-flex h-6 w-5 shrink-0 items-center justify-center rounded"
                    type="button"
                    onClick={() => setExpandedHeadings((current) => ({
                      ...current,
                      [heading.id]: !expanded,
                    }))}
                  >
                    {expanded ? <ChevronDown aria-hidden className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden className="h-3.5 w-3.5" />}
                  </button>
                ) : <span aria-hidden className="w-5 shrink-0" />}
                <SidebarNameTooltipButton
                  className={`relative flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-muted ${
                    outlineIsCurrent ? "cursor-grab active:cursor-grabbing" : ""
                  } ${
                    isDragging ? "opacity-45" : ""
                  }`}
                  style={{
                    ...(isActive
                      ? {
                          backgroundColor:
                            "color-mix(in srgb, var(--accent) 12%, transparent)",
                          borderColor:
                            "color-mix(in srgb, var(--accent) 46%, transparent)",
                        }
                      : undefined),
                  }}
                  aria-current={isActive ? "location" : undefined}
                  fullName={heading.text}
                  type="button"
                  draggable={outlineIsCurrent}
                  onClick={() => void navigateToHeading(heading)}
                  onDragEnd={handleHeadingDragEnd}
                  onDragLeave={(event) => handleHeadingDragLeave(event, heading)}
                  onDragOver={(event) => handleHeadingDragOver(event, heading)}
                  onDragStart={(event) => handleHeadingDragStart(event, heading)}
                  onDrop={(event) => handleHeadingDrop(event, heading)}
                  onContextMenu={(event) => openHeadingContextMenu(event, heading)}
                >
                  {activeDropPlacement === "before" ? (
                    <span className="pointer-events-none absolute left-2 right-2 top-0 h-0.5 rounded-full bg-accent" />
                  ) : null}
                  {activeDropPlacement === "after" ? (
                    <span className="pointer-events-none absolute bottom-0 left-2 right-2 h-0.5 rounded-full bg-accent" />
                  ) : null}
                  <span className={`min-w-0 flex-1 whitespace-normal [overflow-wrap:anywhere] ${heading.level === 1 ? "font-medium" : ""}`}>{heading.text}</span>
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                    {t("lineLabel", { line: heading.line })}
                  </span>
                </SidebarNameTooltipButton>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="rounded-lg border border-dashed border-input px-3 py-4 text-sm text-muted-foreground">
          {headings.length ? t("noMatchingHeadings") : t("noHeadings")}
        </p>
      )}
      {contextMenu ? createPortal(
        <div
          className="fixed z-[100] w-48 rounded-lg border border-border bg-card p-1 shadow-lg"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            className="flex w-full items-center gap-2 rounded px-2.5 py-2 text-left text-sm font-medium text-destructive hover:bg-destructive-muted"
            type="button"
            role="menuitem"
            onClick={() => deleteHeadingSection(contextMenu.headingId)}
          >
            <Trash2 aria-hidden className="h-4 w-4" />
            {t("deleteSection")}
          </button>
        </div>,
        document.body,
      ) : null}
    </section>
  );
}
