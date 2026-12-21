"use client";

import { useTranslations } from "next-intl";
import { onPathsMoved } from "@/components/libera/path-follow";
import { useRegisterGalleryTranslator } from "@/components/libera/gallery-i18n";
import { MarkdownReviewProvider } from "@/components/libera/markdown-review-context";
import { ReviewPaletteCommands, ReviewPopover } from "@/components/libera/markdown-review-ui";
import { DefinitionsPaletteCommands } from "@/components/libera/definitions-panel";
import { PdfOutlinePaletteCommands } from "@/components/libera/pdf-outline-panel";
import { showOutlineView } from "@/components/libera/outline-view";
import { MarkdownDisplayPreferencesProvider } from "@/components/libera/markdown-display-preferences";
import { useMarkdownAccents } from "@/components/libera/use-markdown-accents";
import { EditorThemesContext, NO_EDITOR_THEMES, useEditorThemes } from "@/components/libera/use-editor-themes";
import { NotebookIllustrationsContext, useNotebookIllustrations } from "@/components/libera/use-notebook-illustrations";
import { DEFAULT_NOTEBOOK_ILLUSTRATIONS, type NotebookIllustrationLibrary } from "../../electron/notebook-illustrations.cjs";
import type { ResolvedEditorThemes } from "../../electron/editor-themes.cjs";
import { QuickPromptsContext } from "@/components/libera/quick-prompt-input";
import type { MarkdownDisplayPreferences } from "@/lib/markdown-display-preferences";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookMarked, BookOpen, ChartColumnStacked, Columns2, FilePlus2, FileSearch, FolderInput, Images, Layers3, ListTree, LogOut, MessageSquare, MessageSquareText, PanelLeft, Rows2, Save, ScanSearch, Settings, X } from "lucide-react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import {
  chatWidthFromPointer as chatWidthAt,
  clampSidebarWidth,
  COLLAPSED_SIDEBAR_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  sidebarWidthFromPointer as sidebarWidthAt,
  type LayoutBox,
} from "@/components/libera/panel-resize";
import { apiRequest } from "@/components/libera/api-client";
import { createDeferredSave, registerStateFlusher } from "@/components/libera/deferred-save";
import { DocumentChatPanel, type AgentWorkspaceBridge, type ChatViewedPhoto } from "@/components/libera/document-chat-panel";
import { useDetachedWindow } from "@/components/libera/detached-window";
import { ImageGalleryView } from "@/components/libera/image-gallery-view";
import { requestSharedAlbum } from "@/components/libera/gallery-store";
import { SearchView } from "@/components/libera/global-search/search-view";
import { galleryPhotoFromSearch, searchRevealViewState } from "@/components/libera/global-search/reveal";
import type { SearchEntry } from "@/components/libera/global-search/search-results";
import { startBackgroundIndexing } from "@/components/libera/global-search/search-store";
import { LeftPanel, type LeftPanelReferences, type LeftPanelTab } from "@/components/libera/left-panel";
import { useReferencesPanelRequests } from "@/components/libera/references/references-panel";
import { useOpenReferenceDrafts } from "@/components/libera/references/use-reference-citations";
import { PdfQuoteCiteHost } from "@/components/libera/references/pdf-quote-cite";
import { useReferencePaletteCommands } from "@/components/libera/references/reference-palette-commands";
import { closedReferencesMenuItems } from "@/components/libera/references/references-panel";
import { useAppMenuItems, useAppMenuReferences } from "@/components/libera/app-menu";
import { ReferenceMoveNotice } from "@/components/libera/references/reference-move-notice";
import { REFERENCES_REVEAL_EVENT, type ReferencesRevealDetail } from "@/lib/references/types";
import { CollabProvider } from "@/components/libera/collab/collab-provider";
import { LoginScreen } from "@/components/libera/login-screen";
import { NoteDialog } from "@/components/libera/note-dialog";
import { NotebookDialog } from "@/components/libera/notebook-dialog";
import { NotebookMigrationDialog } from "@/components/libera/notebook-migration-dialog";
import { WorkspaceViewContext } from "@/components/libera/workspace-view-context";
import { NotebookGroupDialog } from "@/components/libera/notebook-group-dialog";
import { SaveDraftDialog } from "@/components/libera/save-draft-dialog";
import { SaveImageToNewAlbumDialog } from "@/components/libera/save-image-to-new-album-dialog";
import { SaveImageToNotebookDialog } from "@/components/libera/save-image-to-notebook-dialog";
import { useAiActivity } from "@/lib/ai-activity";
import { TabStrip } from "@/components/libera/tab-strip";
import type { LatexTabViewState, MarkdownEditorMode, OpenTab } from "@/components/libera/types";
import { draftRevision, useChromeTabs, type ChromeTab } from "@/components/libera/tab-chrome";
import { useStableHandlers } from "@/components/libera/use-stable-handlers";
import type { GalleryTabPlacement } from "@/components/libera/gallery-tabs";
import { galleryRawUrl, type GalleryPhoto } from "@/lib/image-generation";
import { useLiberaWorkspace } from "@/components/libera/use-libera-workspace";
import { WorkspaceConfirmDialog } from "@/components/libera/workspace-confirm-dialog";
import { FileTagsDialog } from "@/components/libera/file-tags-dialog";
import { LocalModelDialog } from "@/components/libera/local-models/local-model-dialog";
import { SnipReadingCard } from "@/components/libera/document-ocr/snip-reading-card";
import { WorkspaceInputDialog } from "@/components/libera/workspace-input-dialog";
import { WorkspacePanel } from "@/components/libera/workspace-panel";
import { CanvasSplitView } from "@/components/libera/canvas-split-view";
import { visibleCanvasTabIds as visibleCanvasTabIdsOf, type CanvasPaneNode } from "@/lib/canvas-layout";
import type { MarkdownPreferences } from "@/lib/markdown-preferences";
import type { QuickPrompt } from "@/lib/quick-prompts";
import { type LiberaFileNode, type LiberaFilePayload, type LiberaTreeNode } from "@/lib/types";
import { getSharedDocRegistry } from "@/lib/collab/client/registry";
import { dirtyDocumentCount } from "@/lib/collab/client/workspace";
import { ReadAloudBar } from "@/components/libera/read-aloud";
import { AiActivityCard } from "@/components/libera/ai-activity-ui";
import { MeetingRecorderProvider } from "@/components/libera/recording/meeting-recorder";
import { CommandPalette } from "@/components/libera/command-palette/command-palette";
import { openCommandPalette, usePaletteCommands } from "@/components/libera/command-palette/commands";
import { contextualPanelTabs, isContextualPanelTab, isPageKind, OPEN_PAGE_EVENT, OPEN_RAIL_TAB_EVENT, type ContextualPanelTab, type PageKind } from "@/components/libera/page-tabs";
import { isLatexCitingPath } from "@/lib/references/latex-cite-syntax";

type LiberaAppProps = {
  yourName?: string;
  initialAuthenticated: boolean;
  markdownPreferences: MarkdownPreferences;
  markdownDisplayPreferences?: Partial<MarkdownDisplayPreferences>;
  quickPrompts?: QuickPrompt[];
  editorThemes?: ResolvedEditorThemes;
  notebookIllustrations?: NotebookIllustrationLibrary;
};

const SIDEBAR_WIDTH_STORAGE_KEY = "libera.sidebarWidth";

/**
 * The sections of the desktop Preferences window, as palette commands. The title is the `liberaApp.preferences.<key>`
 * message; the keywords are matched against what is typed and stay English.
 */
const PREFERENCES_SECTIONS: Array<{ section?: string; key: string; keywords?: string }> = [
  { key: "open" },
  { section: "general", key: "general", keywords: "theme dark mode data directory api key password" },
  { section: "markdown", key: "markdown", keywords: "editor heading numbering source accent" },
  { section: "ai", key: "ai", keywords: "openrouter model quick prompts chat" },
  { section: "search", key: "search", keywords: "index embedding images" },
  { section: "speech", key: "speech", keywords: "transcription dictation voice" },
  { section: "read-aloud", key: "readAloud", keywords: "tts text to speech voice" },
  { section: "detection", key: "detection", keywords: "objects photos models" },
  { section: "users", key: "users", keywords: "profiles accounts" },
  { section: "io", key: "io", keywords: "import export backup" },
];
const NO_QUICK_PROMPTS: QuickPrompt[] = [];

export function LiberaApp({
  yourName = "",
  initialAuthenticated,
  markdownPreferences,
  markdownDisplayPreferences,
  quickPrompts = NO_QUICK_PROMPTS,
  editorThemes = NO_EDITOR_THEMES,
  notebookIllustrations = DEFAULT_NOTEBOOK_ILLUSTRATIONS,
}: LiberaAppProps) {
  const t = useTranslations("liberaApp");
  const tReferencesPanel = useTranslations("references.referencesPanel");
  const tBibliographyActions = useTranslations("references.bibliographyActions");
  const tAddReferenceBox = useTranslations("references.addReferenceBox");
  // Gallery helpers outside React (save menus, canvas export used by the PDF viewer) word their errors through this.
  useRegisterGalleryTranslator();
  const aiActive = useAiActivity();
  useMarkdownAccents(markdownPreferences);
  const resolvedEditorThemes = useEditorThemes(editorThemes);
  const illustrationLibrary = useNotebookIllustrations(notebookIllustrations);
  const { authenticated, workspace } = useLiberaWorkspace(initialAuthenticated);
  const [notebooksCollapsed, setNotebooksCollapsed] = useState(false);
  const [activeLeftPanel, setActiveLeftPanel] = useState<LeftPanelTab>("notebook");
  // Opening a gallery photo or a search result in the canvas returns to the
  // panel used before the gallery or the Search page covered it.
  // Contextual panels come and go with their page, so they are never returned to.
  const lastCanvasPanelRef = useRef<Exclude<LeftPanelTab, "gallery" | "search" | ContextualPanelTab>>("notebook");
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const changeLeftPanel = useCallback((panel: LeftPanelTab) => {
    if (panel === "search") setSearchFocusRequest((request) => request + 1);
    else if (panel !== "gallery" && !isContextualPanelTab(panel)) lastCanvasPanelRef.current = panel;
    setActiveLeftPanel(panel);
  }, []);
  // A page's contextual rail tab opens with the page, as Word shows Table Design
  // for a new table; a PDF's Annotations tab only appears. Either goes when
  // another tab takes over, returning the panel to the one in use before.
  const contextualRailTabs = contextualPanelTabs(workspace.activeTab);
  const contextualPanelKey = contextualRailTabs.map((tab) => tab.id).join(" ");
  const autoOpenPanel = contextualRailTabs.find((tab) => tab.autoOpen)?.id ?? null;
  useEffect(() => {
    const available = contextualPanelKey ? contextualPanelKey.split(" ") : [];
    setActiveLeftPanel((current) => autoOpenPanel
      ?? (isContextualPanelTab(current) && !available.includes(current) ? lastCanvasPanelRef.current : current));
  }, [contextualPanelKey, autoOpenPanel]);
  // A tab's view asks for its rail tab, for example the voice memo for its transcription controls.
  useEffect(() => {
    const onOpenRailTab = (event: Event) => {
      const panel = (event as CustomEvent<unknown>).detail;
      if (typeof panel !== "string" || !isContextualPanelTab(panel)) return;
      changeLeftPanel(panel);
      setNotebooksCollapsed(false);
    };
    window.addEventListener(OPEN_RAIL_TAB_EVENT, onOpenRailTab);
    return () => window.removeEventListener(OPEN_RAIL_TAB_EVENT, onOpenRailTab);
  }, [changeLeftPanel]);
  const openComments = useCallback(() => {
    changeLeftPanel("comments");
    setNotebooksCollapsed(false);
  }, [changeLeftPanel]);
  const markdownEditorMode = workspace.activeTab?.viewState?.markdown?.editorMode ?? "visual";
  const latexEditorMode = workspace.activeTab?.viewState?.latex?.editorMode ?? "source";
  const [activePreviewTabId, setActivePreviewTabId] = useState<string | null>(null);
  // Preview mode stays with the file when it moves (its tab id is its path).
  useEffect(() => onPathsMoved((remap) => setActivePreviewTabId((current) => current === null ? current : remap(current))), []);
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [chatWidth, setChatWidth] = useState(360);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [chatAttachmentRequest, setChatAttachmentRequest] = useState<{ id: string; tab: ChromeTab } | null>(null);
  const [chatResizing, setChatResizing] = useState(false);
  const mainLayoutRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const platformInfo = window.liberaPlatform;

    if (!platformInfo?.isElectron) {
      return;
    }

    const root = document.documentElement;
    const platformClass = `libera-platform-${platformInfo.platform}`;

    root.classList.add(platformClass);

    if (platformInfo.glass) {
      root.classList.add("libera-glass");
    }

    return () => {
      root.classList.remove(platformClass, "libera-glass");
    };
  }, []);

  // Kept across effect restarts, so a tab change that leaves the count alone sends nothing.
  const publishedDirtyCount = useRef(-1);
  useEffect(() => {
    // Shared tabs count as 0: their edits are already in the host's SQLite,
    // unless the host was lost or has not confirmed them yet.
    const sharedTabIds = workspace.sharedTabIds;
    const registry = getSharedDocRegistry();
    const publish = () => {
      const unsavedDocumentCount = dirtyDocumentCount(workspace.tabs, (tabId) => sharedTabIds.has(tabId)) + registry.unconfirmedDocumentCount();
      if (unsavedDocumentCount === publishedDirtyCount.current) return;
      publishedDirtyCount.current = unsavedDocumentCount;
      void window.liberaUpdater?.setDirtyDocumentCount(unsavedDocumentCount).catch(() => undefined);
    };
    publish();
    const stopVersion = registry.subscribe(publish);
    const stopDurability = registry.subscribeDurability(publish);
    return () => {
      stopVersion();
      stopDurability();
    };
  }, [workspace.tabs, workspace.sharedTabIds]);

  useEffect(() => {
    const animationFrame = window.requestAnimationFrame(() => {
      const storedWidth = Number.parseFloat(
        window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY) ?? "",
      );

      if (Number.isFinite(storedWidth)) {
        setSidebarWidth(clampSidebarWidth(storedWidth));
      }
    });

    return () => window.cancelAnimationFrame(animationFrame);
  }, []);

  useEffect(() => {
    if (!sidebarResizing && !chatResizing) {
      return;
    }

    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [sidebarResizing, chatResizing]);

  useEffect(() => {
    if (!authenticated) return;
    let disposed = false;
    void apiRequest<{ panel: { width: number; collapsed: boolean } | null }>("/api/document-chat/state").then(({ panel }) => {
      if (disposed || !panel) return;
      if (Number.isFinite(panel.width)) setChatWidth(Math.max(280, Math.min(560, panel.width)));
      setChatCollapsed(panel.collapsed === true);
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, [authenticated]);

  const panelWriter = useMemo(() => createDeferredSave((body) => apiRequest("/api/document-chat/state", {
    method: "PUT", body, keepalive: !window.liberaPersistence,
  })), []);
  useEffect(() => {
    const unregister = registerStateFlusher(panelWriter.flush);
    return () => { unregister(); void panelWriter.flush().catch(() => undefined); };
  }, [panelWriter]);
  const saveChatPanel = useCallback((width: number, collapsed: boolean) => {
    panelWriter.schedule({ kind: "panel", value: { width, collapsed } });
  }, [panelWriter]);

  // The AI panel can move to its own window; it stays mounted here and renders there.
  // Closing that window closes the panel, like its close button; it opens docked next time.
  const detachedChat = useDetachedWindow({
    name: "libera-chat-window", title: "Libera AI", width: 480, height: 820, // title is the product name
    onClosed: () => { setChatCollapsed(true); saveChatPanel(chatWidth, true); },
  });
  const chatDetached = !!detachedChat.container;
  const { close: closeDetachedChat, focus: focusDetachedChat, open: openDetachedChat } = detachedChat;
  const changeChatCollapsed = useCallback((collapsed: boolean) => {
    if (chatDetached) {
      // Hiding the detached panel closes its window; showing it brings the window forward.
      if (!collapsed) { focusDetachedChat(); return; }
      closeDetachedChat();
    } else if (collapsed === chatCollapsed) return;
    setChatCollapsed(collapsed);
    saveChatPanel(chatWidth, collapsed);
  }, [chatWidth, chatCollapsed, chatDetached, closeDetachedChat, focusDetachedChat, saveChatPanel]);
  const changeChatDetached = useCallback((detached: boolean) => {
    if (detached) openDetachedChat();
    else closeDetachedChat();
  }, [closeDetachedChat, openDetachedChat]);
  const chatDocked = !chatCollapsed && !chatDetached;

  // The photo open in the gallery viewer is the AI chat's context while it is on screen.
  const [galleryViewingPhoto, setGalleryViewingPhoto] = useState<GalleryPhoto | null>(null);
  const viewedPhotoSource = galleryViewingPhoto && activeLeftPanel === "gallery" ? `gallery:${galleryViewingPhoto.id}:${galleryViewingPhoto.updatedAt}-${galleryViewingPhoto.size}` : null;
  const viewedPhotoName = galleryViewingPhoto?.name;
  const viewedPhotoUrl = galleryViewingPhoto ? galleryRawUrl(galleryViewingPhoto) : null;
  const chatViewedPhoto = useMemo<ChatViewedPhoto | null>(() => viewedPhotoSource && viewedPhotoName && viewedPhotoUrl ? { source: viewedPhotoSource, name: viewedPhotoName, url: viewedPhotoUrl } : null, [viewedPhotoSource, viewedPhotoName, viewedPhotoUrl]);
  // While the gallery is on screen the AI agent works with photos, generating into the album in view.
  const [galleryAlbum, setGalleryAlbum] = useState<{ id: string; name: string } | null>(null);
  const galleryAlbumId = galleryAlbum?.id;
  const galleryAlbumName = galleryAlbum?.name;
  const chatGallery = useMemo(() => activeLeftPanel === "gallery" ? { album: galleryAlbumId && galleryAlbumName !== undefined ? { id: galleryAlbumId, name: galleryAlbumName } : null } : null, [activeLeftPanel, galleryAlbumId, galleryAlbumName]);
  const galleryChat = useMemo(() => ({ open: !chatCollapsed, onToggle: () => changeChatCollapsed(!chatCollapsed) }), [chatCollapsed, changeChatCollapsed]);
  // The workspace functions below keep their identity across renders, so what
  // is built from them changes only with the data it reads.
  const { openFile, files: workspaceFiles } = workspace;
  const openFileByPath = useCallback((path: string) => {
    const file = workspaceFiles.find((item) => item.path === path);
    if (file) { void openFile(file); return; }
    // A file outside the active workspace's view is still opened by path.
    void apiRequest<LiberaFilePayload>(`/api/files?path=${encodeURIComponent(path)}`)
      .then((payload) => openFile(payload.file)).catch(() => undefined);
  }, [workspaceFiles, openFile]);
  // The tab strip and the chat panel take the tabs without their text, so typing,
  // caret reports and stored scroll positions do not render them.
  const chromeTabs = useChromeTabs(workspace.tabs);
  const activeChromeTab = useMemo(() => chromeTabs.find((tab) => tab.id === workspace.activeTabId), [chromeTabs, workspace.activeTabId]);
  // What they show that is computed from a draft re-checks after each publication (tab-chrome.ts).
  // Only the tabs whose text (or page count) changed move their revisions; a caret report moves none.
  const publishedTabs = useRef<typeof workspace.tabs | null>(null);
  useEffect(() => {
    draftRevision.publish(publishedTabs.current, workspace.tabs);
    publishedTabs.current = workspace.tabs;
  }, [workspace.tabs]);
  // Read when the user acts, from the tabs of the latest commit. Never call these while rendering.
  const tabReaders = useStableHandlers({
    readOpenTabs: () => workspace.tabs,
    readTabDraft: (tabId: string) => workspace.tabs.find((tab) => tab.id === tabId)?.draft,
  });
  // The agent bridge: all of it is called from events, effects and async runs, except
  // readTabDraft, which the review strip also calls while rendering; it renders again after
  // every draft publication (draftRevision), when this reads the committed tabs.
  const agentBridge = useStableHandlers({
    readTabDraft: workspace.readOpenTabDraft,
    syncTabFromDisk: workspace.syncTabFromDisk,
    restoreTabAfterUndo: workspace.restoreTabAfterUndo,
    closeTabAfterSharedDelete: workspace.closeTabAfterSharedDelete,
    replaceTabFromDisk: workspace.replaceTabFromDisk,
    refreshAfterChanges: workspace.refreshAfterAgentChanges,
  });
  // Agent mode reads open drafts and puts its file changes back into the editor.
  const agentWorkspace = useMemo<AgentWorkspaceBridge>(() => ({
    notebook: workspace.selectedNotebookName || undefined,
    ...agentBridge,
    openFile: openFileByPath,
  }), [workspace.selectedNotebookName, agentBridge, openFileByPath]);

  // The References panel: reveal/add requests from anywhere switch the rail
  // to it and select their notebook; it cites into the active Markdown editor.
  const referenceRequests = useReferencesPanelRequests((notebook) => {
    changeLeftPanel("references");
    setNotebooksCollapsed(false);
    if (workspace.selectedNotebookName !== notebook) workspace.selectNotebook(notebook);
  });
  // The References rail is the only reader of the drafts, so nothing is collected while it is closed.
  const referencesOpen = activeLeftPanel === "references";
  const openReferenceDrafts = useOpenReferenceDrafts(workspace.tabs, referencesOpen);
  const activeLatexSource = workspace.activeTab?.file.fileType === "latex" && isLatexCitingPath(workspace.activeTab.file.name) && !workspace.activeTab.page ? workspace.activeTab : null;
  const activeTabFile = workspace.activeTab && !workspace.activeTab.untitled ? workspace.activeTab.file : null;
  const activePdfPath = activeTabFile?.fileType === "pdf" ? activeTabFile.path : null;
  const activePdfNotebook = activeTabFile?.notebook ?? "";
  const activeReferencePdf = useMemo(
    () => activePdfPath ? { notebook: activePdfNotebook, path: activePdfPath } : null,
    [activePdfNotebook, activePdfPath],
  );
  const activeMarkdownDraft = referencesOpen ? workspace.activeMarkdownDraft : null;
  const activeDocumentPath = workspace.activeTab?.file.fileType === "markdown" && !workspace.activeTab.untitled ? workspace.activeTab.file.path : null;
  const activeLatexDraft = referencesOpen && activeLatexSource ? activeLatexSource.draft : null;
  const activeLatexPath = activeLatexSource && !activeLatexSource.untitled ? activeLatexSource.file.path : null;
  const canCite = workspace.activeTab?.file.fileType === "markdown" || Boolean(activeLatexSource);
  const citeSyntax = activeLatexSource ? "latex" : "markdown";
  const { insertCitation, insertBibliographyMarker, uploadFiles, applyCitationRewriteToTab, revertCitationRewriteInTab } = workspace;
  const { request: referencesRequest, handled: referencesRequestHandled } = referenceRequests;
  const references = useMemo<LeftPanelReferences>(() => ({
    activeMarkdownDraft,
    activePdf: activeReferencePdf,
    activeDocumentPath,
    openDrafts: openReferenceDrafts,
    activeLatexDraft,
    activeLatexPath,
    canCite,
    citeSyntax,
    onCite: (key, command) => { insertCitation(key, command); },
    onCiteMany: (keys, command) => { insertCitation(keys, command); },
    onInsertBibliography: () => { insertBibliographyMarker(); },
    onOpenPath: openFileByPath,
    // The citation is selected and revealed, as a Global Search hit is.
    onOpenCitation: (path, { start, end, line, snippet }) => {
      const open = (file: LiberaFileNode) => void openFile(file, {
        viewState: isLatexCitingPath(file.path)
          ? { latex: { line, revealRange: { start, end, snippet, nonce: Date.now() } } }
          : { markdown: { line, selectionStart: start, selectionEnd: start, reveal: { start, end, nonce: Date.now() } } },
      });
      const file = workspaceFiles.find((item) => item.path === path);
      if (file) { open(file); return; }
      void apiRequest<LiberaFilePayload>(`/api/files?path=${encodeURIComponent(path)}`)
        .then((payload) => open(payload.file)).catch(() => undefined);
    },
    onUploadFiles: uploadFiles,
    request: referencesRequest,
    onRequestHandled: referencesRequestHandled,
    onApplyCitationRewrite: applyCitationRewriteToTab,
    onRevertCitationRewrite: revertCitationRewriteInTab,
  }), [
    activeMarkdownDraft, activeReferencePdf, activeDocumentPath, openReferenceDrafts, activeLatexDraft, activeLatexPath, canCite, citeSyntax,
    insertCitation, insertBibliographyMarker, openFileByPath, openFile, workspaceFiles, uploadFiles, referencesRequest, referencesRequestHandled,
    applyCitationRewriteToTab, revertCitationRewriteInTab,
  ]);
  const referenceNotebook = (workspace.activeTab && !workspace.activeTab.untitled ? workspace.activeTab.file.notebook : "") || workspace.selectedNotebookName;
  useReferencePaletteCommands({
    notebook: referenceNotebook,
    canCite: references.canCite,
    activePdf: activeReferencePdf,
    onInsertBibliography: () => { workspace.insertBibliographyMarker(); },
  });
  // macOS References menu while the panel is closed; the open panel offers its own.
  useAppMenuReferences("fallback", () => closedReferencesMenuItems(referenceNotebook, () => {
    changeLeftPanel("references");
    setNotebooksCollapsed(false);
  }, activeReferencePdf, { t: tReferencesPanel, tFormats: tBibliographyActions, tAddBox: tAddReferenceBox }));

  const canvas = workspace.canvas;
  // Leaving the gallery uncovers the canvas, so the photo opens where it can be seen.
  function openGalleryPhoto(photo: GalleryPhoto, placement: GalleryTabPlacement) {
    setActiveLeftPanel(lastCanvasPanelRef.current);
    workspace.openGalleryPhoto(photo, placement);
  }

  // Global Search opens a hit at its passage: the page, section or lines.
  function openSearchResult({ result, hit, terms }: SearchEntry, placement: "tab" | "right") {
    setActiveLeftPanel(lastCanvasPanelRef.current);
    if (result.source === "gallery") {
      if (result.photo) workspace.openGalleryPhoto(galleryPhotoFromSearch(result.photo), placement);
      return;
    }
    if (result.source === "references") {
      // A References entry opens in the References panel.
      if (result.reference) {
        window.dispatchEvent(new CustomEvent<ReferencesRevealDetail>(REFERENCES_REVEAL_EVENT, {
          detail: { notebook: result.reference.notebook, entryId: result.reference.entryId },
        }));
      }
      return;
    }
    const file = workspace.files.find((candidate) => candidate.path === result.path) ?? result.file;
    if (!file) return;
    const target = result.hits[hit] ?? result.hits[0];
    void workspace.openFile(file, { viewState: searchRevealViewState(result.kind, target, terms), placement });
  }

  // Search only what the active workspace shows. Without a workspace or hidden
  // notebooks everything is visible, and nothing needs to be sent.
  const searchScope = useMemo(() => {
    const collect = (nodes: LiberaTreeNode[], into: LiberaFileNode[]) => {
      for (const node of nodes) {
        if (node.kind === "file") into.push(node);
        else collect(node.children, into);
      }
      return into;
    };
    const everything = workspace.fullTree.notebooks.reduce((count, notebook) => count + collect(notebook.children, []).length, 0);
    return workspace.files.length < everything ? workspace.files.map((file) => file.path) : undefined;
  }, [workspace.files, workspace.fullTree]);
  const searchIncludesArchive = Boolean(workspace.fullTree.archiveIncluded);

  // Keep the search index current in the background; the server skips this
  // when background indexing is off and limits how often it scans.
  useEffect(() => {
    if (!authenticated) return;
    return startBackgroundIndexing();
  }, [authenticated]);

  // Python in notes is part of the app: on a new computer its runtime is set
  // up in the background soon after opening (nothing happens once it is ready).
  useEffect(() => {
    if (!authenticated) return;
    const timer = window.setTimeout(() => {
      void apiRequest("/api/python?ensure=1").catch(() => undefined);
    }, 5_000);
    return () => window.clearTimeout(timer);
  }, [authenticated]);

  // App pages (Spending) open from the palette, menus and Preferences → AI.
  const openPageRef = useRef<(kind: PageKind) => void>(() => undefined);
  useEffect(() => {
    openPageRef.current = (kind: PageKind) => {
      workspace.openPageTab(kind);
      setNotebooksCollapsed(false);
    };
  });
  useEffect(() => {
    if (!authenticated) return;
    const open = (kind: unknown) => { if (isPageKind(kind)) openPageRef.current(kind); };
    const onEvent = (event: Event) => open((event as CustomEvent<unknown>).detail);
    window.addEventListener(OPEN_PAGE_EVENT, onEvent);
    const stopListening = window.liberaPreferences?.onOpenPage?.(open);
    return () => {
      window.removeEventListener(OPEN_PAGE_EVENT, onEvent);
      stopListening?.();
    };
  }, [authenticated]);

  // Only the desktop app has a Preferences window. The Search page renders on the client only.
  const openSearchPreferences = typeof window !== "undefined" && window.liberaPreferences
    ? () => void window.liberaPreferences?.open("search")
    : undefined;

  // ⌘/Ctrl+\ splits the focused panel to the right, adding Shift splits it down.
  // The gallery and the Search page cover the canvas, so splitting waits until they close.
  const galleryOpen = activeLeftPanel === "gallery" || activeLeftPanel === "search";
  useEffect(() => {
    if (!authenticated || galleryOpen) return;
    function splitCanvas(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.code !== "Backslash" || event.repeat || event.isComposing) return;
      event.preventDefault();
      canvas.splitPane(canvas.layout.focusedPaneId, event.shiftKey ? "bottom" : "right");
    }
    window.addEventListener("keydown", splitCanvas);
    return () => window.removeEventListener("keydown", splitCanvas);
  }, [authenticated, canvas, galleryOpen]);

  useEffect(() => {
    if (!authenticated) return;
    function toggleChat(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.code !== "KeyB" || event.repeat || event.isComposing) return;
      event.preventDefault();
      changeChatCollapsed(!chatCollapsed);
      if (!chatCollapsed) document.querySelector<HTMLButtonElement>("[data-libera-chat-toggle]")?.focus();
    }
    window.addEventListener("keydown", toggleChat, true);
    return () => window.removeEventListener("keydown", toggleChat, true);
  }, [authenticated, chatCollapsed, changeChatCollapsed]);

  // A drag measures the layout once, then writes the width straight to the CSS
  // variables and the handle (at most once per frame); React hears about the
  // width when the drag ends. Its rendered style keeps the old value until
  // then, so an unrelated render in between leaves the dragged width alone.
  const resizeDrag = useRef<{
    kind: "sidebar" | "chat";
    handle: HTMLElement;
    layout: LayoutBox | null;
    /** The other panel's width, and the chat's own width for a layout that could not be measured. */
    otherWidth: number;
    fallbackWidth: number;
    width: number;
    clientX: number | null;
    frame: number;
  } | null>(null);

  function resizeWidthAt(drag: NonNullable<typeof resizeDrag.current>, clientX: number) {
    return drag.kind === "sidebar"
      ? sidebarWidthAt(clientX, drag.layout, drag.otherWidth)
      : chatWidthAt(clientX, drag.layout, drag.otherWidth, drag.fallbackWidth);
  }

  function paintResize(drag: NonNullable<typeof resizeDrag.current>) {
    drag.frame = 0;
    if (drag.clientX === null) return;
    drag.width = resizeWidthAt(drag, drag.clientX);
    drag.clientX = null;
    mainLayoutRef.current?.style.setProperty(drag.kind === "sidebar" ? "--libera-sidebar-width" : "--libera-chat-width", `${drag.width}px`);
    if (drag.kind === "sidebar") drag.handle.style.left = `${drag.width}px`;
    else drag.handle.style.right = `${drag.width}px`;
  }

  function beginResize(kind: "sidebar" | "chat", handle: HTMLElement) {
    const bounds = mainLayoutRef.current?.getBoundingClientRect();
    resizeDrag.current = {
      kind,
      handle,
      layout: bounds ? { left: bounds.left, right: bounds.right, width: bounds.width } : null,
      otherWidth: kind === "sidebar" ? (chatDocked ? chatWidth : 0) : (notebooksCollapsed ? COLLAPSED_SIDEBAR_WIDTH : sidebarWidth),
      fallbackWidth: chatWidth,
      width: kind === "sidebar" ? sidebarWidth : chatWidth,
      clientX: null,
      frame: 0,
    };
    if (kind === "sidebar") setSidebarResizing(true);
    else setChatResizing(true);
  }

  function moveResize(clientX: number) {
    const drag = resizeDrag.current;
    if (!drag) return;
    drag.clientX = clientX;
    if (!drag.frame) drag.frame = window.requestAnimationFrame(() => paintResize(drag));
  }

  /** Ends the drag at `clientX` (or where it last was) and returns the width, so the state matches the screen; null when no drag was going. */
  function endResize(clientX?: number) {
    const drag = resizeDrag.current;
    if (!drag) return null;
    resizeDrag.current = null;
    window.cancelAnimationFrame(drag.frame);
    if (clientX !== undefined) drag.clientX = clientX;
    paintResize(drag);
    if (drag.kind === "sidebar") {
      setSidebarWidth(drag.width);
      setSidebarResizing(false);
    } else {
      setChatWidth(drag.width);
      setChatResizing(false);
    }
    return drag.width;
  }

  useEffect(() => () => {
    if (resizeDrag.current) window.cancelAnimationFrame(resizeDrag.current.frame);
  }, []);

  function finishSidebarResize(event: ReactPointerEvent<HTMLDivElement>) {
    const nextWidth = endResize(event.clientX);
    if (nextWidth !== null) window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(nextWidth));

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }
  const notebookColors = useMemo(
    () =>
      Object.fromEntries(
        workspace.tree.notebooks.map((notebook) => [notebook.name, notebook.color]),
      ),
    [workspace.tree.notebooks],
  );

  const visibleCanvasTabIds = useMemo(() => visibleCanvasTabIdsOf(canvas.layout), [canvas.layout]);
  // The tab strip's callbacks, with an identity that never changes so a draft does not wake it.
  // The workspace functions below read a tab's file and flags, and for the PDF export its text,
  // so they get the live tab of the strip's tab.
  const tabStripActions = useStableHandlers({
    onToggleChat: () => changeChatCollapsed(!chatCollapsed),
    onCreateUntitled: () => workspace.createUntitledFile(),
    onCreateUntitledText: () => workspace.createUntitledTextFile(),
    onMarkdownEditorModeChange: (mode: MarkdownEditorMode) => {
      workspace.setActiveTabViewState({ markdown: { editorMode: mode } });
      setActivePreviewTabId(null);
    },
    onLatexEditorModeChange: (mode: NonNullable<LatexTabViewState["editorMode"]>) => workspace.setActiveTabViewState({ latex: { editorMode: mode } }),
    onAddToAiChat: (tab: ChromeTab) => {
      setChatAttachmentRequest({ id: crypto.randomUUID(), tab });
      changeChatCollapsed(false);
    },
    onDeleteFile: (tab: ChromeTab) => withLiveTab(tab, workspace.deleteFileFromPrompt),
    onDownloadAnnotatedPdf: (tab: ChromeTab) => withLiveTab(tab, (live) => workspace.downloadAnnotatedPdf(live, markdownPreferences)),
    onDownloadMarkdownPdf: (tab: ChromeTab) => withLiveTab(tab, workspace.downloadMarkdownPdf),
    onMoveFile: (tab: ChromeTab) => withLiveTab(tab, workspace.moveFileFromPrompt),
    onRenameFile: (tab: ChromeTab) => withLiveTab(tab, workspace.renameFileFromPrompt),
    onSplitCanvas: (zone: Parameters<typeof canvas.splitPane>[1]) => canvas.splitPane(canvas.layout.focusedPaneId, zone),
    onOpenTabInSplit: (tabId: string, zone: Parameters<typeof canvas.splitPane>[1]) => canvas.splitPane(canvas.layout.focusedPaneId, zone, tabId),
    onCloseCanvasPanel: () => canvas.closePane(canvas.layout.focusedPaneId),
    onCloseOtherCanvasPanels: () => canvas.closeOtherPanes(canvas.layout.focusedPaneId),
  });
  const handleAttachment = useCallback((id: string) => setChatAttachmentRequest((current) => current?.id === id ? null : current), []);
  const { createUntitledFile } = workspace;
  const createChatDraft = useCallback((snapshot: Parameters<typeof createUntitledFile>[2]) => createUntitledFile("", undefined, snapshot), [createUntitledFile]);
  function withLiveTab(tab: ChromeTab, run: (live: OpenTab) => Promise<void>) {
    const live = workspace.tabs.find((item) => item.id === tab.id);
    return live ? run(live) : Promise.resolve();
  }

  // App-wide commands in the command palette (⌘/Ctrl+Shift+P), beside the focused editor's tools.
  usePaletteCommands(null, () => {
    const general = t("generalGroup");
    const showPanel = (panel: LeftPanelTab) => () => {
      changeLeftPanel(panel);
      setNotebooksCollapsed(false);
    };
    return [
      { id: "app:go-to-file", title: t("goToFile"), group: general, icon: FileSearch, shortcut: "Ctrl/⌘+P", run: () => openCommandPalette("files") },
      { id: "app:search", title: t("searchEverything"), group: general, icon: ScanSearch, shortcut: "Ctrl/⌘+Shift+F", keywords: "find content global", run: showPanel("search") },
      { id: "app:new-note", title: t("newUntitledNote"), group: general, icon: FilePlus2, keywords: "create markdown draft", run: () => workspace.createUntitledFile() },
      { id: "app:migration", title: t("migration"), group: general, icon: FolderInput, detail: t("migrationDetail"), keywords: "migrate move transfer files folders notebook", run: () => workspace.openMigrationDialog() },
      { id: "app:save", title: t("save"), group: general, icon: Save, shortcut: "Ctrl/⌘+S", disabled: !workspace.activeTab, run: () => void workspace.saveActiveTab() },
      { id: "app:close-tab", title: t("closeTab"), group: general, icon: X, shortcut: "Ctrl/⌘+W", disabled: !workspace.activeTabId, run: () => workspace.closeTab(workspace.activeTabId) },
      { id: "app:toggle-chat", title: chatCollapsed ? t("showAiChat") : t("hideAiChat"), group: general, icon: MessageSquareText, shortcut: "Ctrl/⌘+Shift+B", run: () => changeChatCollapsed(!chatCollapsed) },
      { id: "app:toggle-sidebar", title: notebooksCollapsed ? t("showSidebar") : t("hideSidebar"), group: general, icon: PanelLeft, run: () => setNotebooksCollapsed((current) => !current) },
      { id: "app:split-right", title: t("splitPanelRight"), group: general, icon: Columns2, shortcut: "Ctrl/⌘+\\", disabled: galleryOpen, run: () => canvas.splitPane(canvas.layout.focusedPaneId, "right") },
      { id: "app:split-down", title: t("splitPanelDown"), group: general, icon: Rows2, shortcut: "Ctrl/⌘+Shift+\\", disabled: galleryOpen, run: () => canvas.splitPane(canvas.layout.focusedPaneId, "bottom") },
      { id: "app:panel-notebook", title: t("showNotebooks"), group: general, icon: BookOpen, shortcut: "Ctrl/⌘+1", run: showPanel("notebook") },
      { id: "app:panel-outlines", title: t("showOutlines"), group: general, icon: ListTree, shortcut: "Ctrl/⌘+2", run: showPanel("outlines") },
      { id: "app:panel-comments", title: t("showComments"), group: general, icon: MessageSquare, shortcut: "Ctrl/⌘+3", run: showPanel("comments") },
      { id: "app:panel-workspaces", title: t("showWorkspaces"), group: general, icon: Layers3, shortcut: "Ctrl/⌘+4", run: showPanel("workspaces") },
      { id: "app:panel-gallery", title: t("showImageGallery"), group: general, icon: Images, shortcut: "Ctrl/⌘+5", keywords: "photos", run: showPanel("gallery") },
      { id: "app:panel-references", title: t("showReferences"), group: general, icon: BookMarked, shortcut: "Ctrl/⌘+7", keywords: "citations bibliography", run: showPanel("references") },
      { id: "app:page-spending", title: t("showOpenRouterSpending"), group: general, icon: ChartColumnStacked, detail: t("openRouterSpendingDetail"), keywords: "usage cost tokens billing credits statistics money price", run: () => openPageRef.current("spending") },
      { id: "app:logout", title: t("logOut"), group: general, icon: LogOut, keywords: "logout sign out switch user lock", run: () => void workspace.handleLogout() },
      ...(window.liberaPreferences
        ? PREFERENCES_SECTIONS.map(({ section, key, keywords }) => ({
            id: `app:preferences-${section ?? "open"}`,
            title: t(`preferences.${key}`),
            group: t("preferencesGroup"),
            icon: Settings,
            keywords: `settings preferences ${keywords ?? ""}`,
            run: () => void window.liberaPreferences?.open(section),
          }))
        : []),
    ];
  });

  // macOS File menu: app commands after the active tab's file actions.
  useAppMenuItems("file", 0, () => [
    { id: "migration", label: t("migration"), onSelect: () => workspace.openMigrationDialog() },
  ]);

  // What the left panel receives must not change identity when only a draft or
  // a tab's view state changed, or the notebook tree behind it renders again.
  const toggleNotebooksCollapsed = useCallback(() => setNotebooksCollapsed((current) => !current), []);
  const { openMigrationDialog, refreshTree, openDirectory } = workspace;
  const openMigration = useCallback(() => openMigrationDialog(), [openMigrationDialog]);
  const saveGeneratedFiles = useCallback((files: LiberaFileNode[]) => {
    void refreshTree(files[0]?.notebook).catch(() => undefined);
  }, [refreshTree]);
  const repairNotebook = useCallback((notebook: string) => refreshTree(notebook).catch(() => undefined), [refreshTree]);
  const openLibraryDirectory = useCallback(() => void openDirectory(), [openDirectory]);
  const { activeWorkspace, updateView } = workspace.workspaceManager;
  const activeWorkspaceView = activeWorkspace?.view;
  const workspaceView = useMemo(() => ({ view: activeWorkspaceView, updateView }), [activeWorkspaceView, updateView]);

  function renderCanvasPane(pane: CanvasPaneNode, focused: boolean) {
    const tab = workspace.tabs.find((currentTab) => currentTab.id === pane.tabId);

    return (
      <WorkspacePanel
        focused={focused}
        yourName={yourName}
        markdownEditorMode={tab?.viewState?.markdown?.editorMode ?? "visual"}
        activePreviewTabId={activePreviewTabId}
        onActivePreviewTabIdChange={setActivePreviewTabId}
        activeTab={tab}
        aiFormatting={workspace.aiFormatting}
        canStartScreenshotSnip={workspace.canStartScreenshotSnip}
        files={workspace.files}
        firstNotebook={workspace.firstNotebook}
        imageMarkdownConverting={workspace.imageMarkdownConverting}
        markdownPreferences={markdownPreferences}
        recentFiles={workspace.recentFiles}
        screenshotSnipSession={workspace.screenshotSnipSession}
        selectedNotebook={workspace.selectedNotebook}
        isFolder={Boolean(workspace.selectedNotebook?.folder)}
        fileTags={workspace.tree.fileTags}
        onEditFileTags={workspace.openFileTagsDialog}
        tabs={workspace.tabs}
        textareaRef={workspace.textareaRef}
        onAiFormatSelection={workspace.formatSelectionWithAi}
        onAiImageToMarkdown={workspace.convertImageToMarkdownWithAi}
        onAiRewriteSelection={workspace.rewriteSelectionWithAi}
        onAiWriteAt={workspace.writeWithAiAt}
        onCreateMarkdown={workspace.createMarkdownFromPrompt}
        onCreateSlides={workspace.createMarkdownSlidesFromPrompt}
        onChangeNotebookIllustration={workspace.changeNotebookIllustration}
        onCreateLatex={workspace.createLatexFromPrompt}
        onCreateNotebook={workspace.openCreateNotebookDialog}
        onCancelScreenshotSnip={workspace.cancelScreenshotSnip}
        onCompleteScreenshotSnip={workspace.completeScreenshotSnip}
        pendingVisualInsertion={tab ? workspace.pendingVisualInsertions[tab.id] : undefined}
        onFinishVisualInsertion={workspace.finishVisualInsertion}
        onCreateMarkdownBesidePdf={workspace.createMarkdownBesidePdf}
        onWriteConvertedMarkdown={workspace.writeConvertedMarkdown}
        onCreateUntitledMarkdown={(fileName, content, directory) => workspace.createUntitledFile(directory.split("/")[0], directory, { fileName, content })}
        onInsertExistingImage={workspace.insertExistingMarkdownImage}
        onInsertFileLink={workspace.insertMarkdownFileLink}
        onInsertFileLinkPlaceholder={workspace.insertMarkdownFileLinkPlaceholder}
        onInsertImage={workspace.insertMarkdownImage}
        onInsertMarkdown={workspace.insertMarkdown}
        onInsertMarkdownTable={workspace.insertMarkdownTable}
        onShiftMarkdownList={workspace.shiftMarkdownList}
        onOpenFile={workspace.openFile}
        onUploadFiles={workspace.uploadFiles}
        onShowImage={(file) => {
          if (tab) workspace.showImageInTab(tab.id, file);
        }}
        onSaveEditedImageCopy={workspace.saveEditedImageCopy}
        onOpenMarkdownFileLink={workspace.openMarkdownFileLink}
        onReadMarkdownSelectionLinks={workspace.listMarkdownSelectionLinks}
        onSave={workspace.saveActiveTab}
        onSetDraft={(value, options) => {
          if (tab) workspace.setTabDraft(tab.id, value, options);
        }}
        onRegisterEditorDraft={workspace.registerEditorDraft}
        onSetViewState={workspace.setActiveTabViewState}
        onStartScreenshotSnip={workspace.startScreenshotSnip}
      />
    );
  }

  if (!authenticated) {
    return (
      <LoginScreen
        yourName={yourName}
        authError={workspace.authError}
        busy={workspace.busy}
        password={workspace.password}
        onLogin={workspace.handleLogin}
        onPasswordChange={workspace.setPassword}
      />
    );
  }

  return (
    <MarkdownDisplayPreferencesProvider initialPreferences={markdownDisplayPreferences}>
    <QuickPromptsContext.Provider value={quickPrompts}>
    <EditorThemesContext.Provider value={resolvedEditorThemes}>
    <NotebookIllustrationsContext.Provider value={illustrationLibrary}>
    <WorkspaceViewContext.Provider value={workspaceView}>
    <MarkdownReviewProvider activeTab={workspace.activeTab} getDraft={workspace.getReviewDraft} applyDraft={workspace.applyReviewDraft} recoverDraft={workspace.recoverReviewDraft} openChat={() => changeChatCollapsed(false)} openComments={openComments}>
    <ReviewPaletteCommands />
    <DefinitionsPaletteCommands activeTab={workspace.activeTab} onShow={() => { changeLeftPanel("outlines"); setNotebooksCollapsed(false); }} />
    <PdfOutlinePaletteCommands
      activeTab={workspace.activeTab}
      onShowOutlines={() => { changeLeftPanel("outlines"); setNotebooksCollapsed(false); showOutlineView("outline"); }}
      onShowAnnotations={() => { changeLeftPanel("pdf-annotations"); setNotebooksCollapsed(false); }}
    />
    <CollabProvider
      onNotebookJoined={async (notebook) => {
        await workspace.refreshTree(notebook).catch(() => undefined);
        workspace.selectNotebook(notebook);
        changeLeftPanel("notebook");
      }}
      onOpenPath={agentWorkspace.openFile}
      onOpenAlbum={(target) => {
        requestSharedAlbum(target);
        changeLeftPanel("gallery");
      }}
    >
    <MeetingRecorderProvider
      visibleTabIds={visibleCanvasTabIds}
      tabs={{
        open: workspace.openRecordingTab,
        rename: workspace.renameRecordingTab,
        close: workspace.closeRecordingTab,
        // The recording's tab becomes the saved voice memo; the recap note opens beside it.
        saved: (recordingId, { path, recapPath }, notebook) => {
          void (async () => {
            await workspace.refreshTree(notebook).catch(() => undefined);
            await workspace.replaceRecordingTab(recordingId, path).catch(() => agentWorkspace.openFile(path));
            if (recapPath) agentWorkspace.openFile(recapPath);
          })();
        },
      }}
    >
    <main className="libera-app-shell flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground">
      <div
        inert={workspace.workspaceManager.switching || (Boolean(workspace.fullTree.root) && !workspace.workspaceManager.ready)}
        ref={mainLayoutRef}
        className="relative grid min-h-0 flex-1 overflow-hidden libera-main-layout lg:grid-cols-[var(--libera-sidebar-width)_minmax(0,1fr)_var(--libera-chat-width)]"
        style={
          {
            "--libera-sidebar-width": `${notebooksCollapsed ? 48 : sidebarWidth}px`,
            "--libera-chat-width": `${chatDocked ? chatWidth : 0}px`,
          } as CSSProperties
        }
      >
        <LeftPanel
          workspaceManager={workspace.workspaceManager}
          fullTree={workspace.fullTree}
          activePanel={activeLeftPanel}
          onPanelChange={changeLeftPanel}
          activeTab={workspace.activeTab}
          activeTabId={workspace.activeTabId}
          collapsed={notebooksCollapsed}
          expanded={workspace.expanded}
          fileInteractions={workspace.fileInteractions}
          searchStore={workspace.sidebarSearch}
          selectedNotebookName={workspace.selectedNotebook?.name ?? ""}
          tree={workspace.tree}
          textareaRef={workspace.textareaRef}
          mathMarkers={markdownPreferences}
          uploadInputRef={workspace.uploadInputRef}
          onArchiveFile={workspace.archiveFileNode}
          onArchiveFolder={workspace.archiveFolderNode}
          onDuplicateMarkdown={workspace.duplicateMarkdown}
          onCopyFile={workspace.copyFileFromPrompt}
          onCreateFolder={workspace.createFolderFromPrompt}
          onCreateMarkdown={workspace.createMarkdownFromPrompt}
          onCreateSlides={workspace.createMarkdownSlidesFromPrompt}
          onCreateLatex={workspace.createLatexFromPrompt}
          onCreateTextFile={workspace.createTextFileFromPrompt}
          onCreateNotebook={workspace.openCreateNotebookDialog}
          onOpenMigration={openMigration}
          onCreateNotebookGroup={workspace.openCreateNotebookGroupDialog}
          onDeleteFile={workspace.deleteFileNodeFromPrompt}
          onDeleteFolder={workspace.deleteFolderFromPrompt}
          onDeleteNotebookGroup={workspace.deleteNotebookGroup}
          onDownloadFile={workspace.downloadFile}
          onDownloadMarkdownWithImages={workspace.downloadMarkdownWithImages}
          onDeleteNotebook={workspace.deleteNotebookFromPrompt}
          onDownloadNotebook={workspace.downloadNotebook}
          onEditNotebook={workspace.openEditNotebookDialog}
          onEditNotebookGroup={workspace.openEditNotebookGroupDialog}
          onMoveFile={workspace.moveFileToFolder}
          onMoveFiles={workspace.moveFilesToFolder}
          onMoveFilesPrompt={workspace.moveFilesFromPrompt}
          onDeleteFiles={workspace.deleteFileNodesFromPrompt}
          onOpenFile={workspace.openFile}
          onLogout={workspace.handleLogout}
          onRenameFolder={workspace.renameFolderFromPrompt}
          onRenameFile={workspace.renameFileNodeFromPrompt}
          onSelectNotebook={workspace.selectNotebook}
          onSelectSearchResult={workspace.selectSearchResult}
          onSetDraft={workspace.setActiveDraft}
          onStartUpload={workspace.startUpload}
          onToggleFileStar={workspace.toggleFileStar}
          onEditFileTags={workspace.openFileTagsDialog}
          onToggleCollapsed={toggleNotebooksCollapsed}
          onGeneratedFilesSaved={saveGeneratedFiles}
          onToggleNotebook={workspace.toggleNotebook}
          onOpenSearchPreferences={openSearchPreferences}
          references={references}
          onUploadChange={workspace.handleUploadChange}
          onUploadFiles={workspace.uploadFilesToNotebook}
          onUpdateNotebookViewOptions={workspace.updateNotebookViewOptions}
          onNotebookRepaired={repairNotebook}
          canOpenDirectories={workspace.canOpenDirectories}
          onOpenDirectory={openLibraryDirectory}
          onCloseDirectory={workspace.closeDirectory}
        />

        <section className="libera-workspace-region relative flex min-h-0 min-w-0 flex-col overflow-hidden" data-ai-active={aiActive}>
          <div aria-hidden className="libera-ai-glow" />
          {/* The gallery and the Search page cover the canvas instead of
              replacing it, so open editors keep their state. They sit above
              the editors' sticky toolbars (up to z-40) and below menus (z-50). */}
          {activeLeftPanel === "gallery" ? (
            <div className="absolute inset-0 z-[45] flex min-h-0 flex-col" data-command-scope="2">
              <ImageGalleryView onOpenInCanvas={openGalleryPhoto} chat={galleryChat} onViewingPhotoChange={setGalleryViewingPhoto} onAlbumChange={setGalleryAlbum} />
            </div>
          ) : activeLeftPanel === "search" ? (
            <div className="absolute inset-0 z-[45] flex min-h-0 flex-col" data-command-scope="2">
              <SearchView
                files={workspace.files}
                scope={searchScope}
                includeArchive={searchIncludesArchive}
                mathMarkers={markdownPreferences}
                focusRequest={searchFocusRequest}
                onOpenResult={openSearchResult}
                onClose={() => setActiveLeftPanel(lastCanvasPanelRef.current)}
                onOpenPreferences={openSearchPreferences}
              />
            </div>
          ) : null}
          <div className="contents" inert={galleryOpen}>
          <TabStrip
            chatOpen={!chatCollapsed}
            onToggleChat={tabStripActions.onToggleChat}
            onCreateUntitled={tabStripActions.onCreateUntitled}
            onCreateUntitledText={tabStripActions.onCreateUntitledText}
            markdownEditorMode={markdownEditorMode}
            onMarkdownEditorModeChange={tabStripActions.onMarkdownEditorModeChange}
            latexEditorMode={latexEditorMode}
            onLatexEditorModeChange={tabStripActions.onLatexEditorModeChange}
            activeTab={activeChromeTab}
            activeTabId={workspace.activeTabId}
            notebookColors={notebookColors}
            tabs={chromeTabs}
            onActivateTab={workspace.setActiveTabId}
            onAddToAiChat={tabStripActions.onAddToAiChat}
            onCloseOtherTabs={workspace.closeOtherTabs}
            onCloseTab={workspace.closeTab}
            onDeleteFile={tabStripActions.onDeleteFile}
            onDownloadAnnotatedPdf={tabStripActions.onDownloadAnnotatedPdf}
            onDownloadFile={workspace.downloadFile}
            readTabDraft={tabReaders.readTabDraft}
            onDuplicateMarkdown={workspace.duplicateMarkdown}
            onDownloadMarkdownPdf={tabStripActions.onDownloadMarkdownPdf}
            onDownloadMarkdownWithImages={workspace.downloadMarkdownWithImages}
            onMoveFile={tabStripActions.onMoveFile}
            onRenameFile={tabStripActions.onRenameFile}
            onSave={workspace.saveActiveTab}
            onSwapTabs={workspace.swapTabs}
            visibleTabIds={visibleCanvasTabIds}
            canvasPanelCount={canvas.paneCount}
            onSplitCanvas={tabStripActions.onSplitCanvas}
            onOpenTabInSplit={tabStripActions.onOpenTabInSplit}
            onCloseCanvasPanel={tabStripActions.onCloseCanvasPanel}
            onCloseOtherCanvasPanels={tabStripActions.onCloseOtherCanvasPanels}
          />

          {workspace.workspaceError ? (
            <div className="border-b border-destructive/40 bg-destructive-muted px-4 py-2 text-sm text-destructive">
              {workspace.workspaceError}
            </div>
          ) : null}

          <CanvasSplitView
            layout={canvas.layout}
            tabs={workspace.tabs}
            renderPane={renderCanvasPane}
            onFocusPane={canvas.focusPane}
            onSplitPane={canvas.splitPane}
            onClosePane={canvas.closePane}
            onPlaceTab={canvas.placeTab}
            onDropTab={canvas.dropTab}
            onResizeSplit={canvas.resizeSplit}
          />
          </div>
        </section>

        <DocumentChatPanel agentWorkspace={agentWorkspace} viewedPhoto={chatViewedPhoto} gallery={chatGallery} files={workspace.files} tabs={chromeTabs} readOpenTabs={tabReaders.readOpenTabs} attachmentRequest={chatAttachmentRequest} onAttachmentHandled={handleAttachment} quickPrompts={quickPrompts} onCreateDraft={createChatDraft} onSaveToNotebook={workspace.saveChatToNotebook} activeTab={activeChromeTab} collapsed={chatCollapsed} mathMarkers={markdownPreferences} onCollapsedChange={changeChatCollapsed} detachedContainer={detachedChat.container} onDetachedChange={changeChatDetached} />
        {chatDocked && <div
          role="separator" aria-label={t("resizeDocumentChat")} aria-orientation="vertical"
          aria-valuemin={280} aria-valuemax={560} aria-valuenow={chatWidth} tabIndex={0}
          className="absolute bottom-0 top-0 z-40 hidden w-1.5 translate-x-1/2 cursor-col-resize touch-none focus-visible:bg-accent lg:block"
          style={{ right: chatWidth }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const width = Math.max(280, Math.min(560, chatWidth + (event.key === "ArrowLeft" ? 16 : -16)));
            setChatWidth(width); saveChatPanel(width, chatCollapsed);
          }}
          onLostPointerCapture={() => { endResize(); }} onPointerCancel={() => { endResize(); }}
          onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); beginResize("chat", event.currentTarget); }}
          onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) moveResize(event.clientX); }}
          onPointerUp={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; const width = endResize(event.clientX); if (width !== null) saveChatPanel(width, chatCollapsed); event.currentTarget.releasePointerCapture(event.pointerId); }}
        />}

        {!notebooksCollapsed ? (
          <div
            aria-hidden
            className="absolute bottom-0 top-0 z-40 hidden w-1.5 -translate-x-1/2 cursor-col-resize touch-none lg:block"
            style={{ left: sidebarWidth }}
            onLostPointerCapture={() => { endResize(); }}
            onPointerCancel={() => { endResize(); }}
            onPointerDown={(event) => {
              if (event.button !== 0) {
                return;
              }

              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              beginResize("sidebar", event.currentTarget);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                moveResize(event.clientX);
              }
            }}
            onPointerUp={finishSidebarResize}
          />
        ) : null}
      </div>

      {workspace.workspaceManager.loadError && <div role="alert" className="border-t border-destructive/30 bg-card px-4 py-2 text-sm text-destructive">{workspace.workspaceManager.loadError} <button className="underline" onClick={workspace.workspaceManager.retry}>{t("retryLoadingWorkspaces")}</button></div>}
      <ReferenceMoveNotice key={workspace.referenceMoveNotice?.id} notice={workspace.referenceMoveNotice} onDismiss={workspace.dismissReferenceMoveNotice} />
      {(workspace.workspaceManager.switching || (Boolean(workspace.fullTree.root) && !workspace.workspaceManager.ready && !workspace.workspaceManager.loadError)) && <div role="status" className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full border border-border bg-card px-5 py-2 text-sm shadow-lg">{workspace.workspaceManager.switching ? t("savingYourPlace") : t("openingYourWorkspace")}</div>}
      <NotebookMigrationDialog
        open={workspace.migrationDialogSource !== null}
        initialSource={workspace.migrationDialogSource ?? ""}
        preset={workspace.migrationPreset}
        tree={workspace.fullTree}
        groups={workspace.tree.notebookGroups}
        unsavedTabsUnder={workspace.unsavedTabsUnder}
        onSaveTabs={workspace.saveTabsBeforeMigration}
        onRun={workspace.runNotebookMigration}
        onResume={workspace.resumeNotebookMigration}
        onApplyUnacknowledged={workspace.applyUnacknowledgedMigration}
        onClose={workspace.closeMigrationDialog}
      />
      <NotebookDialog
        dialog={workspace.notebookDialog}
        groups={workspace.tree.notebookGroups}
        submitting={workspace.notebookDialogSubmitting}
        onClose={workspace.closeNotebookDialog}
        onSubmit={workspace.submitNotebookDialog}
      />
      <NotebookGroupDialog
        dialog={workspace.notebookGroupDialog}
        submitting={workspace.notebookGroupDialogSubmitting}
        tree={workspace.workspaceManager.organizedTree}
        onClose={workspace.closeNotebookGroupDialog}
        onSubmit={workspace.submitNotebookGroupDialog}
      />
      <LocalModelDialog />
      <SnipReadingCard session={workspace.screenshotSnipSession} onCancel={workspace.cancelScreenshotSnip} />
      {workspace.saveDraftTab ? <SaveDraftDialog key={workspace.saveDraftTab.id} tab={workspace.saveDraftTab} tree={workspace.fullTree} error={workspace.saveDraftError} submitting={workspace.saveDraftSubmitting} onClose={workspace.closeSaveDraftDialog} onSubmit={workspace.submitSaveDraft} /> : null}
      <SaveImageToNotebookDialog tree={workspace.fullTree} onUpload={workspace.uploadFiles} />
      <SaveImageToNewAlbumDialog />
      <NoteDialog
        dialog={workspace.noteDialog}
        submitting={workspace.noteDialogSubmitting}
        onClose={workspace.closeNoteDialog}
        onSubmit={workspace.submitNoteDialog}
      />
      <FileTagsDialog
        dialog={workspace.fileTagsDialog}
        fileTags={workspace.tree.fileTags}
        onClose={workspace.closeFileTagsDialog}
        onSubmit={workspace.saveFileTags}
      />
      <WorkspaceInputDialog
        dialog={workspace.workspaceInputDialog}
        submitting={workspace.workspaceInputDialogSubmitting}
        onClose={workspace.closeWorkspaceInputDialog}
        onSubmit={workspace.submitWorkspaceInputDialog}
      />
      <WorkspaceConfirmDialog
        dialog={workspace.workspaceConfirmDialog}
        submitting={workspace.workspaceConfirmDialogSubmitting}
        onClose={workspace.closeWorkspaceConfirmDialog}
        onConfirm={workspace.submitWorkspaceConfirmDialog}
      />
      <CommandPalette
        tree={workspace.tree}
        recentFiles={workspace.recentFiles}
        selectedNotebookName={workspace.selectedNotebook?.name}
        onOpenFile={(file, placement) => {
          // The gallery and the Search page cover the canvas; uncover it so the file is seen.
          if (galleryOpen) setActiveLeftPanel(lastCanvasPanelRef.current);
          void workspace.openFile(file, { placement });
        }}
      />
      <ReviewPopover />
      <PdfQuoteCiteHost />
      <ReadAloudBar />
      <AiActivityCard />
    </main>
    </MeetingRecorderProvider>
    </CollabProvider>
    </MarkdownReviewProvider>
    </WorkspaceViewContext.Provider>
    </NotebookIllustrationsContext.Provider>
    </EditorThemesContext.Provider>
    </QuickPromptsContext.Provider>
    </MarkdownDisplayPreferencesProvider>
  );
}
