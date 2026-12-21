"use client";

import { useWorkspaceView } from "./workspace-view-context";
import { useLocale, useTranslations } from "next-intl";
import { createContext, memo, useContext, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, DragEvent, MouseEvent, RefObject } from "react";
import {
  ArrowDownUp,
  ArrowUpRight,
  BookPlus,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  MoreHorizontal,
  Pencil,
  Star,
  Trash2,
} from "lucide-react";
import { useCollabShell } from "@/components/libera/collab/collab-provider";
import { useCollabNotebookMenuLabels } from "@/components/libera/collab/collab-shell";
import {
  CollabJoinButton,
  SharedNotebookBadge,
  collabNotebookMenuItems,
  runCollabNotebookMenuItem,
} from "@/components/libera/collab/collab-shell";
import { DeepSearchDialog } from "@/components/libera/deep-search-dialog";
import { importReferenceFile, isReferenceImportPath, referenceImportSummary } from "@/lib/references/import";
import { requestReferenceForFile } from "@/components/libera/references/add-reference-box";
import { FileTypeIcon, fileTypeLabel } from "@/components/libera/file-type";
import { TagChip } from "@/components/libera/file-tags";
import { fullDateLabel, relativeTimeLabel, relativeTimeShort } from "@/lib/relative-time";
import { SUPPORTED_UPLOAD_EXTENSIONS } from "@/lib/storage/constants";
import { ModalDialog } from "@/components/libera/modal-dialog";
import { SidebarNameTooltipButton } from "@/components/libera/sidebar-name-tooltip";
import { SidebarSearch } from "@/components/libera/sidebar-search";
import type { SidebarSearchStore } from "@/components/libera/sidebar-search-store";
import { ARCHIVE_DIR } from "@/lib/storage/constants";
import type { OpenTabViewState, SearchResult } from "@/components/libera/types";
import type {
  LiberaFileNode,
  LiberaFolderNode,
  LiberaNotebookGroup,
  LiberaNotebookNode,
  LiberaNotebookViewOptions,
  LiberaTree,
  LiberaTreeNode,
} from "@/lib/types";
import {
  DEFAULT_SIDEBAR_SORT_TOKEN,
  parseSidebarSortToken,
  readSidebarSortToken,
  saveSidebarSortPreference,
  subscribeSidebarSortPreference,
  type SidebarSortDirection,
  type SidebarSortKey,
  type SidebarSortPreference,
} from "./sidebar-sort-preference";
import { useRecorderLauncher } from "@/components/libera/recording/meeting-recorder";
import { NotebookIntegrityDialog } from "@/components/libera/notebook-integrity-dialog";
import { beginDrag, consumeDrag } from "@/components/libera/drop-target";
import {
  NO_SELECTION,
  draggedFiles,
  isSelected,
  pruneSelection,
  selectRange,
  selectedFiles,
  toggleFile,
  usesBatchMenu,
  visibleFiles,
  type FileSelection,
} from "@/components/libera/file-selection";

const UPLOAD_ACCEPT = [...SUPPORTED_UPLOAD_EXTENSIONS].join(",");

type SidebarMenuTarget =
  | { kind: "file"; file: LiberaFileNode }
  | { kind: "folder"; folder: LiberaFolderNode };

type NativeMenuItem =
  | {
      checked?: boolean;
      enabled?: boolean;
      id: string;
      label: string;
      type?: "normal" | "checkbox" | "radio";
    }
  | {
      type: "separator";
    };

type NativeMenuPoint = {
  x: number;
  y: number;
};

export type NotebookPanelProps = {
  workspaceActive?: boolean;
  /** Desktop builds can link folders from disk next to the notebooks. */
  canOpenDirectories?: boolean;
  onOpenDirectory?: () => void;
  /** Removes a linked folder from the library; its files stay on disk. */
  onCloseDirectory?: (name: string) => void;
  onManageWorkspace?: () => void;
  /** Opens the migration dialog (move files to another notebook) on the selected notebook. */
  onOpenMigration?: () => void;
  activeTabId: string;
  expanded: Set<string>;
  fileInteractions: Record<string, string>;
  searchStore: SidebarSearchStore;
  selectedNotebookName: string;
  tree: LiberaTree;
  uploadInputRef: RefObject<HTMLInputElement | null>;
  onDuplicateMarkdown: (file: LiberaFileNode) => void;
  onCopyFile: (file: LiberaFileNode) => Promise<void>;
  onArchiveFile: (file: LiberaFileNode) => Promise<void>;
  onArchiveFolder: (folder: LiberaFolderNode) => Promise<void>;
  onCreateFolder: (parentPath: string) => Promise<void>;
  onCreateMarkdown: (notebook: string, parentPath?: string) => Promise<void>;
  onCreateSlides: (notebook: string) => Promise<void>;
  onCreateLatex?: (notebook: string, parentPath?: string) => Promise<void>;
  /** Any plain-text or code file (.txt, .py, .json…), opened in the code editor. */
  onCreateTextFile?: (notebook: string, parentPath?: string) => Promise<void>;
  onCreateNotebook: () => void;
  onCreateNotebookGroup: () => void;
  onDeleteNotebook: (notebook: string) => Promise<void>;
  onDeleteNotebookGroup: (group: LiberaNotebookGroup) => Promise<void>;
  onDeleteFile: (file: LiberaFileNode) => Promise<void>;
  onDeleteFolder: (folder: LiberaFolderNode) => Promise<void>;
  onDownloadFile: (file: LiberaFileNode) => void;
  /** A note with the images, embedded pages and chart data it shows, as a zip. */
  onDownloadMarkdownWithImages?: (file: LiberaFileNode) => Promise<void>;
  onDownloadNotebook: (notebook: string) => void;
  onEditNotebook: (notebook: LiberaNotebookNode) => void;
  onEditNotebookGroup: (group: LiberaNotebookGroup) => void;
  onMoveFile: (file: LiberaFileNode, destinationPath: string) => Promise<void>;
  /** The selected files of one notebook, dropped on a folder: moved there, or sent to the migration dialog for another notebook. */
  onMoveFiles?: (files: LiberaFileNode[], destinationPath: string) => Promise<void>;
  /** "Move N files…": asks for the destination. Without it the batch menu has no Move. */
  onMoveFilesPrompt?: (files: LiberaFileNode[]) => Promise<void>;
  /** "Delete N files…": asks for confirmation. Without it the batch menu has no Delete. */
  onDeleteFiles?: (files: LiberaFileNode[]) => Promise<void>;
  onOpenFile: (file: LiberaFileNode, options?: { viewState?: OpenTabViewState }) => Promise<void>;
  onRenameFolder: (folder: LiberaFolderNode) => Promise<void>;
  onRenameFile: (file: LiberaFileNode) => Promise<void>;
  onSelectNotebook: (notebook: string) => void;
  onSelectSearchResult: (result: SearchResult) => void;
  onStartUpload: (notebook: string) => void;
  onToggleFileStar: (file: LiberaFileNode, starred: boolean) => Promise<void>;
  onEditFileTags: (file: LiberaFileNode) => void;
  onToggleNotebook: (notebook: string) => void;
  onUploadChange: () => Promise<void>;
  onUploadFiles: (
    notebook: string,
    files: File[],
    destinationPath?: string,
  ) => Promise<void>;
  onUpdateNotebookViewOptions: (
    viewOptions: LiberaNotebookViewOptions,
  ) => Promise<void>;
  /** Check Notebook → Try to fix moved records: the tree (stars, tags) is read again. */
  onNotebookRepaired?: (notebook: string) => Promise<unknown> | void;
};

const SIDEBAR_PAGE_SIZE = 20;
const STARRED_FILES_PAGINATION_KEY = "__starred-files__";

const SORT_OPTIONS: Array<{
  direction: SidebarSortDirection;
  key: SidebarSortKey;
  /** The `notebookPanel` message that names the option. */
  label: string;
}> = [
  { key: "name", direction: "asc", label: "sortNameAsc" },
  { key: "name", direction: "desc", label: "sortNameDesc" },
  { key: "createdAt", direction: "desc", label: "sortCreatedNewest" },
  { key: "createdAt", direction: "asc", label: "sortCreatedOldest" },
  { key: "updatedAt", direction: "desc", label: "sortModifiedNewest" },
  { key: "updatedAt", direction: "asc", label: "sortModifiedOldest" },
  { key: "interactedAt", direction: "desc", label: "sortInteractedNewest" },
  { key: "interactedAt", direction: "asc", label: "sortInteractedOldest" },
];

function hasExternalFiles(dataTransfer: DataTransfer) {
  return Array.from(dataTransfer.types).includes("Files");
}

/** Leaving for a child of the same element is not leaving: only clear the highlight when the pointer is really out. */
export function dragLeftElement(event: { currentTarget: { contains(node: Node | null): boolean }; relatedTarget: unknown }) {
  return !event.currentTarget.contains(event.relatedTarget as Node | null);
}

function handleFileDragOverDirectory(
  event: DragEvent<HTMLElement>,
  draggingFile: LiberaFileNode | null,
  destinationPath: string,
  onSetDragOverPath: (path: string) => void,
) {
  if (!draggingFile) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = "move";
  onSetDragOverPath(destinationPath);
}

function handleFileDropOnDirectory(
  event: DragEvent<HTMLElement>,
  draggingFile: LiberaFileNode | null,
  destinationPath: string,
  onDropFile: (destinationPath: string) => Promise<void>,
) {
  if (!draggingFile) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  void onDropFile(destinationPath);
}

function dateValue(value: string | undefined) {
  if (!value) {
    return 0;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function latestNodeInteraction(
  node: LiberaTreeNode,
  fileInteractions: Record<string, string>,
): number {
  if (node.kind === "file") {
    return dateValue(fileInteractions[node.path]);
  }

  return Math.max(0, ...node.children.map((child) => latestNodeInteraction(child, fileInteractions)));
}

function latestNotebookInteraction(
  notebook: LiberaNotebookNode,
  fileInteractions: Record<string, string>,
) {
  return Math.max(
    0,
    ...notebook.children.map((child) => latestNodeInteraction(child, fileInteractions)),
  );
}

function nodeSortValue(
  node: LiberaTreeNode,
  sortPreference: SidebarSortPreference,
  fileInteractions: Record<string, string>,
) {
  if (sortPreference.key === "name") {
    return node.name;
  }

  if (sortPreference.key === "interactedAt") {
    return latestNodeInteraction(node, fileInteractions);
  }

  return dateValue(node[sortPreference.key]);
}

function notebookSortValue(
  notebook: LiberaNotebookNode,
  sortPreference: SidebarSortPreference,
  fileInteractions: Record<string, string>,
) {
  if (sortPreference.key === "name") {
    return notebook.name;
  }

  if (sortPreference.key === "interactedAt") {
    return latestNotebookInteraction(notebook, fileInteractions);
  }

  return dateValue(notebook[sortPreference.key]);
}

function compareSortValues(
  leftValue: number | string,
  rightValue: number | string,
  direction: SidebarSortDirection,
) {
  const difference =
    typeof leftValue === "string" && typeof rightValue === "string"
      ? leftValue.localeCompare(rightValue)
      : Number(leftValue) - Number(rightValue);

  return direction === "asc" ? difference : -difference;
}

function sortTreeNodesForSidebar(
  nodes: LiberaTreeNode[],
  sortPreference: SidebarSortPreference,
  fileInteractions: Record<string, string>,
): LiberaTreeNode[] {
  return nodes
    .map((node) =>
      node.kind === "folder"
        ? {
            ...node,
            children: sortTreeNodesForSidebar(
              node.children,
              sortPreference,
              fileInteractions,
            ),
          }
        : node,
    )
    .sort((left, right) => {
      if (left.kind !== right.kind) {
        return left.kind === "folder" ? -1 : 1;
      }

      const sortComparison = compareSortValues(
        nodeSortValue(left, sortPreference, fileInteractions),
        nodeSortValue(right, sortPreference, fileInteractions),
        sortPreference.direction,
      );

      return sortComparison || left.name.localeCompare(right.name);
    });
}

function sortTreeForSidebar(
  tree: LiberaTree,
  sortPreference: SidebarSortPreference,
  fileInteractions: Record<string, string>,
): LiberaTree {
  return {
    ...tree,
    notebooks: tree.notebooks
      .map((notebook) => ({
        ...notebook,
        children: sortTreeNodesForSidebar(
          notebook.children,
          sortPreference,
          fileInteractions,
        ),
      }))
      .sort((left, right) => {
        const sortComparison = compareSortValues(
          notebookSortValue(left, sortPreference, fileInteractions),
          notebookSortValue(right, sortPreference, fileInteractions),
          sortPreference.direction,
        );

        return sortComparison || left.name.localeCompare(right.name);
      }),
  };
}

function isNotebookVisibleInPanel(
  notebook: LiberaNotebookNode,
  viewOptions: LiberaNotebookViewOptions,
) {
  if (viewOptions.hiddenNotebookNames.includes(notebook.name)) {
    return false;
  }

  return !notebook.groupId || !viewOptions.hiddenGroupIds.includes(notebook.groupId);
}

function groupNotebookSections(
  tree: LiberaTree,
): {
  groupedSections: Array<{
    group: LiberaNotebookGroup;
    notebooks: LiberaNotebookNode[];
  }>;
  topLevelNotebooks: LiberaNotebookNode[];
} {
  const groupsById = new Map(tree.notebookGroups.map((group) => [group.id, group]));
  const topLevelNotebooks: LiberaNotebookNode[] = [];
  const notebooksByGroupId = new Map<string, LiberaNotebookNode[]>();

  for (const notebook of tree.notebooks) {
    if (!isNotebookVisibleInPanel(notebook, tree.notebookViewOptions)) {
      continue;
    }

    if (!notebook.groupId || !groupsById.has(notebook.groupId)) {
      topLevelNotebooks.push(notebook);
      continue;
    }

    const groupNotebooks = notebooksByGroupId.get(notebook.groupId) ?? [];
    groupNotebooks.push(notebook);
    notebooksByGroupId.set(notebook.groupId, groupNotebooks);
  }

  return {
    topLevelNotebooks,
    groupedSections: [...tree.notebookGroups]
      .filter((group) => !tree.notebookViewOptions.hiddenGroupIds.includes(group.id))
      .sort((left, right) => left.title.localeCompare(right.title))
      .map((group) => ({
        group,
        notebooks: notebooksByGroupId.get(group.id) ?? [],
      })),
  };
}

function collectFilesByPath(nodes: LiberaTreeNode[], filesByPath: Map<string, LiberaFileNode>) {
  for (const node of nodes) {
    if (node.kind === "file") {
      filesByPath.set(node.path, node);
      continue;
    }

    collectFilesByPath(node.children, filesByPath);
  }
}

function collectStarredFilesForPanel(tree: LiberaTree) {
  const filesByPath = new Map<string, LiberaFileNode>();

  for (const notebook of tree.notebooks) {
    if (!isNotebookVisibleInPanel(notebook, tree.notebookViewOptions)) {
      continue;
    }

    collectFilesByPath(notebook.children, filesByPath);
  }

  return tree.starredFilePaths
    .map((filePath) => filesByPath.get(filePath))
    .filter((file): file is LiberaFileNode => Boolean(file));
}

type NoteLinks = {
  /** Files whose saved Markdown links to the open file. */
  backlinks: Set<string>;
  /** Files the open file's saved Markdown links to. */
  forwardLinks: Set<string>;
  /** Backlink counts per notebook and folder path, shown while collapsed. */
  backlinkCounts: Map<string, number>;
  /** Forward-link counts per notebook and folder path, shown while collapsed. */
  forwardLinkCounts: Map<string, number>;
};

const NoteLinksContext = createContext<NoteLinks>({
  backlinks: new Set(),
  forwardLinks: new Set(),
  backlinkCounts: new Map(),
  forwardLinkCounts: new Map(),
});

/** Tags per file path, shown in the file-name tooltip. */
const FileTagsContext = createContext<Record<string, string[]>>({});
const ShowFileDetailsContext = createContext(true);

/**
 * The files picked in the rail and what a click on a file row does with them.
 * In a context so the row components need no extra props through every level.
 */
const FileSelectionContext = createContext<{
  selection: FileSelection;
  /** `range`: the files a Shift+Click picks among, when that is not the file's notebook tree (the Starred list). */
  onFileClick: (file: LiberaFileNode, event: MouseEvent, range?: LiberaFileNode[]) => void;
}>({ selection: NO_SELECTION, onFileClick: () => undefined });

function FileTooltipDetails({ file, tags }: { file: LiberaFileNode; tags: string[] }) {
  const t = useTranslations("notebookPanel");
  const locale = useLocale();
  const relative = relativeTimeLabel(file.updatedAt, undefined, locale);
  const edited = relative ? t("editedLabel", { time: relative }) : "";
  return (
    <>
      {tags.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {tags.map((tag) => <TagChip key={tag} tag={tag} />)}
        </div>
      ) : null}
      {edited ? (
        <div className="mt-1 font-normal text-muted-foreground" title={fullDateLabel(file.updatedAt, locale)}>
          {edited}
        </div>
      ) : null}
    </>
  );
}

function addContainerCounts(counts: Map<string, number>, filePath: string) {
  const parts = filePath.split("/");
  for (let index = 1; index < parts.length; index += 1) {
    const containerPath = parts.slice(0, index).join("/");
    counts.set(containerPath, (counts.get(containerPath) ?? 0) + 1);
  }
}

function collectNoteLinks(tree: LiberaTree, targetPath: string): NoteLinks {
  const links: NoteLinks = {
    backlinks: new Set(),
    forwardLinks: new Set(),
    backlinkCounts: new Map(),
    forwardLinkCounts: new Map(),
  };
  if (!targetPath) return links;
  const filesByPath = new Map<string, LiberaFileNode>();
  for (const notebook of tree.notebooks) collectFilesByPath(notebook.children, filesByPath);
  for (const file of filesByPath.values()) {
    if (file.path === targetPath || !file.linkedFilePaths?.includes(targetPath)) continue;
    links.backlinks.add(file.path);
    addContainerCounts(links.backlinkCounts, file.path);
  }
  for (const linkedPath of filesByPath.get(targetPath)?.linkedFilePaths ?? []) {
    if (linkedPath === targetPath || !filesByPath.has(linkedPath)) continue;
    links.forwardLinks.add(linkedPath);
    addContainerCounts(links.forwardLinkCounts, linkedPath);
  }
  return links;
}

function NoteLinkCounts({ path }: { path: string }) {
  const { backlinkCounts, forwardLinkCounts } = useContext(NoteLinksContext);
  const backCount = backlinkCounts.get(path);
  const forwardCount = forwardLinkCounts.get(path);
  const t = useTranslations("notebookPanel");
  const backLabel = t("backlinkCountLabel", { count: backCount ?? 0 });
  const forwardLabel = t("forwardLinkCountLabel", { count: forwardCount ?? 0 });
  return (
    <>
      {backCount ? (
        <span className="libera-backlink-count" title={backLabel} aria-label={backLabel}>
          <Link2 aria-hidden className="h-3 w-3" />
          {backCount}
        </span>
      ) : null}
      {forwardCount ? (
        <span className="libera-forwardlink-count" title={forwardLabel} aria-label={forwardLabel}>
          <ArrowUpRight aria-hidden className="h-3 w-3" />
          {forwardCount}
        </span>
      ) : null}
    </>
  );
}

function parentPathForSidebarFile(file: LiberaFileNode) {
  const parts = file.path.split("/");
  return parts.slice(0, -1).join("/") || file.notebook;
}

function isArchivedItemPath(node: LiberaFileNode | LiberaFolderNode) {
  const archivePath = `${node.notebook}/${ARCHIVE_DIR}`;

  return node.path === archivePath || node.path.startsWith(`${archivePath}/`);
}

async function showNativeMenu(items: NativeMenuItem[], point: NativeMenuPoint) {
  const menu = window.liberaMenu;

  if (!menu) {
    return null;
  }

  try {
    return await menu.popup({ items, ...point });
  } catch {
    return null;
  }
}

function nativeMenuPointFromButton(button: HTMLElement): NativeMenuPoint {
  const rect = button.getBoundingClientRect();

  return {
    x: Math.round(rect.left),
    y: Math.round(rect.bottom),
  };
}

function nativeMenuPointFromMouseEvent(event: MouseEvent): NativeMenuPoint {
  return {
    x: Math.round(event.clientX),
    y: Math.round(event.clientY),
  };
}

async function revealNotebookInFileExplorer(notebook: string) {
  const fileExplorer = window.liberaFileExplorer;

  if (!fileExplorer) {
    return;
  }

  await fileExplorer.revealNotebook(notebook);
}

async function revealItemInFileExplorer(relativePath: string) {
  const fileExplorer = window.liberaFileExplorer;

  if (!fileExplorer?.revealItem) {
    return;
  }

  await fileExplorer.revealItem(relativePath);
}

async function copyItemPath(
  relativePath: string,
  mode: "relative" | "absolute",
) {
  await window.liberaClipboard?.copyItemPath(relativePath, mode);
}

function NotebookPanelContent({
  workspaceActive,
  canOpenDirectories,
  onOpenDirectory,
  onCloseDirectory,
  onManageWorkspace,
  onOpenMigration,
  activeTabId,
  expanded,
  fileInteractions,
  searchStore,
  selectedNotebookName,
  tree,
  uploadInputRef,
  onDuplicateMarkdown,
  onCopyFile,
  onArchiveFile,
  onArchiveFolder,
  onCreateFolder,
  onCreateMarkdown,
  onCreateSlides,
  onCreateLatex,
  onCreateTextFile,
  onCreateNotebook,
  onCreateNotebookGroup,
  onDeleteFile,
  onDeleteFolder,
  onDeleteNotebook,
  onDeleteNotebookGroup,
  onDownloadFile,
  onDownloadMarkdownWithImages,
  onDownloadNotebook,
  onEditNotebook,
  onEditNotebookGroup,
  onMoveFile,
  onMoveFiles,
  onMoveFilesPrompt,
  onDeleteFiles,
  onOpenFile,
  onRenameFolder,
  onRenameFile,
  onSelectNotebook,
  onSelectSearchResult,
  onStartUpload,
  onToggleFileStar,
  onEditFileTags,
  onToggleNotebook,
  onUploadChange,
  onUploadFiles,
  onUpdateNotebookViewOptions,
  onNotebookRepaired,
}: NotebookPanelProps) {
  const t = useTranslations("notebookPanel");
  const tCommon = useTranslations("common");
  const tImport = useTranslations("lib.references.import");
  const [draggingFile, setDraggingFile] = useState<LiberaFileNode | null>(null);
  const dragSlot = useRef<LiberaFileNode[] | null>(null);
  const [pickedFiles, setSelection] = useState<FileSelection>(NO_SELECTION);
  // A refresh may have moved or removed picked files: what left the tree leaves the selection.
  const selection = useMemo(() => pruneSelection(pickedFiles, tree), [pickedFiles, tree]);
  const [dragOverPath, setDragOverPath] = useState("");
  const [deepSearchQuery, setDeepSearchQuery] = useState("");
  const [deepSearchOpen, setDeepSearchOpen] = useState(false);
  const [referenceImportNotice, setReferenceImportNotice] = useState<{ tone: "status" | "alert"; message: string; details: string[] } | null>(null);
  const workspaceView = useWorkspaceView();
  const recorder = useRecorderLauncher();
  const librarySortToken = useSyncExternalStore(
    subscribeSidebarSortPreference,
    readSidebarSortToken,
    () => DEFAULT_SIDEBAR_SORT_TOKEN,
  );
  const sortPreferenceToken = workspaceView?.view?.sidebarSort ?? librarySortToken;
  const sortPreference = useMemo(
    () => parseSidebarSortToken(sortPreferenceToken),
    [sortPreferenceToken],
  );
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  /** The notebook whose check (Check Notebook…) is shown. */
  const [checkingNotebook, setCheckingNotebook] = useState<string | null>(null);
  const [viewOptionsSubmitting, setViewOptionsSubmitting] = useState(false);
  const [viewOptionsError, setViewOptionsError] = useState("");
  const [visibleNodeLimits, setVisibleNodeLimits] = useState<Record<string, number>>({});
  const relatedNotebookNames = useMemo(
    () => new Set(tree.notebooks.find((notebook) => notebook.name === selectedNotebookName)?.relatedNotebookNames ?? []),
    [tree.notebooks, selectedNotebookName],
  );
  const noteLinks = useMemo(() => collectNoteLinks(tree, activeTabId), [tree, activeTabId]);
  const sortedTree = useMemo(
    () => sortTreeForSidebar(tree, sortPreference, fileInteractions),
    [fileInteractions, sortPreference, tree],
  );
  const { groupedSections, topLevelNotebooks } = useMemo(
    () => groupNotebookSections(sortedTree),
    [sortedTree],
  );
  const starredFiles = useMemo(
    () => collectStarredFilesForPanel(sortedTree),
    [sortedTree],
  );
  const starredFilePaths = useMemo(
    () => new Set(sortedTree.starredFilePaths),
    [sortedTree.starredFilePaths],
  );
  const hasPanelItems =
    Boolean(sortedTree.notebooks.length) || Boolean(sortedTree.notebookGroups.length);
  const hasVisiblePanelItems =
    Boolean(topLevelNotebooks.length) || Boolean(groupedSections.length);

  function openContextMenu(event: MouseEvent, target: SidebarMenuTarget) {
    event.preventDefault();
    event.stopPropagation();
    void openSidebarNativeMenu(target, nativeMenuPointFromMouseEvent(event));
  }

  /**
   * One place that sets the drag, so the ref a drop reads and the state the rows render agree.
   * A drag that starts on a selected file carries the whole selection.
   */
  function setDragging(file: LiberaFileNode | null) {
    if (file) beginDrag(dragSlot, draggedFiles(selection, file, tree));
    else dragSlot.current = null;
    setDraggingFile(file);
  }

  async function dropFileOnPath(destinationPath: string) {
    // Taken before the await: this drag is over, so a slow move cannot clear the next one.
    const dropped = consumeDrag(dragSlot);
    if (!dropped) {
      return;
    }

    setDraggingFile(null);
    setDragOverPath("");
    if (dropped.length === 1) {
      await onMoveFile(dropped[0], destinationPath);
      return;
    }
    // The selection stays until the files have left the tree: a cancelled, refused or failed move
    // keeps it, and pruneSelection drops what a successful move took away.
    await onMoveFiles?.(dropped, destinationPath);
  }

  /** Plain click opens the file and clears the selection; Ctrl/Cmd toggles it; Shift picks a range of the notebook's visible files. */
  function clickFile(file: LiberaFileNode, event: MouseEvent, range?: LiberaFileNode[]) {
    if (event.shiftKey) {
      const notebook = sortedTree.notebooks.find((item) => item.name === file.notebook);
      // A selection is one notebook's files, so the Starred range keeps to the clicked file's notebook.
      const visible = range?.filter((item) => item.notebook === file.notebook) ?? (notebook ? visibleFiles(notebook.children, (path) => expanded.has(path), visibleNodeLimitForPath, notebook.path) : []);
      setSelection(selectRange(selection, file, visible));
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      setSelection(toggleFile(selection, file));
      return;
    }
    if (selection.paths.length) setSelection(NO_SELECTION);
    void onOpenFile(file);
  }

  const fileSelectionContext = useMemo(
    () => ({ selection, onFileClick: clickFile }),
    // clickFile reads the expansion and limits of the render it was made in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selection, sortedTree, expanded, visibleNodeLimits, onOpenFile],
  );

  function openDeepSearch(searchQuery: string) {
    setDeepSearchQuery(searchQuery);
    setDeepSearchOpen(true);
  }

  function applySortPreference(nextSortPreference: SidebarSortPreference) {
    if (workspaceView?.view) {
      void workspaceView.updateView((view) => ({ ...view, sidebarSort: `${nextSortPreference.key}:${nextSortPreference.direction}` }));
    } else saveSidebarSortPreference(nextSortPreference);
  }

  function visibleNodeLimitForPath(path: string) {
    return visibleNodeLimits[path] ?? SIDEBAR_PAGE_SIZE;
  }

  function showMoreNodes(path: string) {
    setVisibleNodeLimits((current) => ({
      ...current,
      [path]: (current[path] ?? SIDEBAR_PAGE_SIZE) + SIDEBAR_PAGE_SIZE,
    }));
  }

  async function saveViewOptions(viewOptions: LiberaNotebookViewOptions) {
    setViewOptionsSubmitting(true);
    setViewOptionsError("");

    try {
      await onUpdateNotebookViewOptions(viewOptions);
      setViewOptionsOpen(false);
    } catch (error) {
      setViewOptionsError(
        error instanceof Error ? error.message : t("saveViewOptionsError"),
      );
    } finally {
      setViewOptionsSubmitting(false);
    }
  }

  async function toggleShowArchive() {
    await onUpdateNotebookViewOptions({
      ...tree.notebookViewOptions,
      showArchive: !tree.notebookViewOptions.showArchive,
    });
  }

  async function importIntoReferences(file: LiberaFileNode) {
    setReferenceImportNotice({ tone: "status", message: t("importingReference", { name: file.name }), details: [] });
    try {
      const result = await importReferenceFile(file.notebook, file.path);
      setReferenceImportNotice({
        tone: "status",
        message: referenceImportSummary(result, tImport),
        details: [
          ...result.renamedKeys.map(({ sourceKey, key }) => t("referenceKeyRenamed", { sourceKey, key })),
          ...result.errors.map(({ line, message }) => t("referenceImportLineError", { line, message })),
        ].slice(0, 8),
      });
    } catch (error) {
      setReferenceImportNotice({ tone: "alert", message: error instanceof Error ? error.message : t("referenceImportFailed"), details: [] });
    }
  }

  async function openSidebarNativeMenu(
    target: SidebarMenuTarget,
    point: NativeMenuPoint,
  ) {
    // Right-clicking one of two or more selected files acts on all of them.
    if (target.kind === "file" && usesBatchMenu(selection, target.file)) {
      const files = selectedFiles(selection, tree);
      const batchItemId = await showNativeMenu(
        [
          { id: "move-files", label: t("menuMoveFiles", { count: files.length }), enabled: Boolean(onMoveFilesPrompt) },
          { type: "separator" },
          { id: "delete-files", label: t("menuDeleteFiles", { count: files.length }), enabled: Boolean(onDeleteFiles) },
        ],
        point,
      );
      if (batchItemId === "move-files") await onMoveFilesPrompt?.(files);
      else if (batchItemId === "delete-files") await onDeleteFiles?.(files);
      return;
    }

    const fileIsStarred =
      target.kind === "file" ? starredFilePaths.has(target.file.path) : false;
    const isArchivedItem =
      target.kind === "file"
        ? isArchivedItemPath(target.file)
        : isArchivedItemPath(target.folder);
    const selectedItemId = await showNativeMenu(
      target.kind === "file"
        ? [
            {
              id: "toggle-star",
              label: fileIsStarred ? t("menuUnstar") : t("menuStar"),
              type: "checkbox",
              checked: fileIsStarred,
            },
            { id: "edit-tags", label: t("menuEditTags") },
            { type: "separator" },
            { id: "download", label: t("menuDownload") },
            ...(target.file.fileType === "markdown" && onDownloadMarkdownWithImages
              ? [{ id: "download-markdown-bundle", label: t("menuDownloadMarkdownWithImages") }]
              : []),
            { id: "copy", label: t("menuCopy") },
            { id: "duplicate-markdown", label: t("menuDuplicateTabInNewWindow") },
            ...(isReferenceImportPath(target.file.path) ? [{ id: "import-references", label: t("menuImportIntoReferences") }] : []),
            ...(/\.pdf$/i.test(target.file.path) ? [{ id: "create-reference", label: t("menuCreateReferenceEntry") }] : []),
            { type: "separator" },
            {
              id: "copy-relative-path",
              label: t("menuCopyRelativePath"),
              enabled: Boolean(window.liberaClipboard?.copyItemPath),
            },
            {
              id: "copy-absolute-path",
              label: t("menuCopyAbsolutePath"),
              enabled: Boolean(window.liberaClipboard?.copyItemPath),
            },
            { type: "separator" },
            { id: "rename", label: t("menuRename") },
            { id: "archive", label: t("menuArchive"), enabled: !isArchivedItem },
            {
              id: "reveal-in-file-explorer",
              label: t("menuRevealInFileExplorer"),
              enabled: Boolean(window.liberaFileExplorer?.revealItem),
            },
            { type: "separator" },
            { id: "delete", label: t("menuDelete") },
          ]
        : [
            { id: "add-note", label: t("menuAddNote") },
            { id: "add-latex", label: t("menuAddLatexDocument"), enabled: Boolean(onCreateLatex) },
            { id: "add-text-file", label: t("menuAddTextFile"), enabled: Boolean(onCreateTextFile) },
            { id: "add-recording", label: t("menuAddAudioRecording"), enabled: Boolean(recorder && !recorder.busy) },
            { id: "new-folder", label: t("menuNewFolder") },
            { type: "separator" },
            { id: "rename", label: t("menuRename") },
            { id: "archive", label: t("menuArchive"), enabled: !isArchivedItem },
            {
              id: "reveal-in-file-explorer",
              label: t("menuRevealInFileExplorer"),
              enabled: Boolean(window.liberaFileExplorer?.revealItem),
            },
            { type: "separator" },
            { id: "delete", label: t("menuDelete") },
          ],
      point,
    );

    if (!selectedItemId) {
      return;
    }

    if (target.kind === "file") {
      if (selectedItemId === "duplicate-markdown") {
        onDuplicateMarkdown(target.file);
      } else if (selectedItemId === "toggle-star") {
        await onToggleFileStar(target.file, !fileIsStarred);
      } else if (selectedItemId === "edit-tags") {
        onEditFileTags(target.file);
      } else if (selectedItemId === "download") {
        onDownloadFile(target.file);
      } else if (selectedItemId === "download-markdown-bundle") {
        await onDownloadMarkdownWithImages?.(target.file);
      } else if (selectedItemId === "copy") {
        await onCopyFile(target.file);
      } else if (selectedItemId === "import-references") {
        await importIntoReferences(target.file);
      } else if (selectedItemId === "create-reference") {
        requestReferenceForFile(target.file.notebook, target.file.path);
      } else if (selectedItemId === "copy-relative-path") {
        await copyItemPath(target.file.path, "relative");
      } else if (selectedItemId === "copy-absolute-path") {
        await copyItemPath(target.file.path, "absolute");
      } else if (selectedItemId === "rename") {
        await onRenameFile(target.file);
      } else if (selectedItemId === "archive") {
        await onArchiveFile(target.file);
      } else if (selectedItemId === "reveal-in-file-explorer") {
        await revealItemInFileExplorer(target.file.path);
      } else if (selectedItemId === "delete") {
        await onDeleteFile(target.file);
      }

      return;
    }

    if (selectedItemId === "add-note") {
      await onCreateMarkdown(target.folder.notebook, target.folder.path);
    } else if (selectedItemId === "add-latex") {
      await onCreateLatex?.(target.folder.notebook, target.folder.path);
    } else if (selectedItemId === "add-text-file") {
      await onCreateTextFile?.(target.folder.notebook, target.folder.path);
    } else if (selectedItemId === "add-recording") {
      recorder?.startRecording(target.folder.notebook, target.folder.path);
    } else if (selectedItemId === "new-folder") {
      await onCreateFolder(target.folder.path);
    } else if (selectedItemId === "rename") {
      await onRenameFolder(target.folder);
    } else if (selectedItemId === "archive") {
      await onArchiveFolder(target.folder);
    } else if (selectedItemId === "reveal-in-file-explorer") {
      await revealItemInFileExplorer(target.folder.path);
    } else if (selectedItemId === "delete") {
      await onDeleteFolder(target.folder);
    }
  }

  async function openSortMenu(event: MouseEvent<HTMLButtonElement>) {
    const selectedItemId = await showNativeMenu(
      [
        ...SORT_OPTIONS.map((option) => ({
          id: `sort:${option.key}:${option.direction}`,
          label: t(option.label),
          type: "radio" as const,
          checked:
            option.key === sortPreference.key &&
            option.direction === sortPreference.direction,
        })),
        { type: "separator" as const },
        { id: "view-options", label: workspaceActive ? t("menuWorkspaceVisibility") : t("viewOptions") },
        ...(onOpenMigration ? [{ id: "migration", label: t("menuMigration") }] : []),
      ],
      nativeMenuPointFromButton(event.currentTarget),
    );

    if (!selectedItemId) {
      return;
    }

    if (selectedItemId === "migration") {
      onOpenMigration?.();
      return;
    }

    if (selectedItemId === "view-options") {
      if (workspaceActive && onManageWorkspace) { onManageWorkspace(); return; }
      setViewOptionsError("");
      setViewOptionsOpen(true);
      return;
    }

    const [, key, direction] = selectedItemId.split(":");

    if (
      (key === "name" ||
        key === "createdAt" ||
        key === "updatedAt" ||
        key === "interactedAt") &&
      (direction === "asc" || direction === "desc")
    ) {
      applySortPreference({ key, direction });
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <SidebarSearch
        store={searchStore}
        tree={tree}
        placeholder={t("searchPlaceholder")}
        onDeepSearch={openDeepSearch}
        onSelectSearchResult={onSelectSearchResult}
      />

      <div className="libera-notebook-heading flex items-center justify-between px-3 pb-2 pt-4">
        <h2 className="min-w-0 truncate text-sm font-semibold">{t("libraryHeading")}</h2>
        <div className="flex items-center gap-2">
          <button
            aria-haspopup="menu"
            aria-label={t("sortNotebooksAndFiles")}
            className="libera-sidebar-icon-button inline-flex h-9 w-9 items-center justify-center rounded-lg"
            title={t("sortNotebooksAndFiles")}
            type="button"
            onClick={(event) => void openSortMenu(event)}
          >
            <ArrowDownUp aria-hidden className="h-4 w-4" />
          </button>
          {canOpenDirectories && onOpenDirectory ? (
            <button
              aria-label={t("openFolderLabel")}
              className="libera-sidebar-icon-button inline-flex h-9 w-9 items-center justify-center rounded-lg"
              title={t("openFolderTooltip")}
              type="button"
              onClick={onOpenDirectory}
            >
              <FolderOpen aria-hidden className="h-4 w-4" />
            </button>
          ) : null}
          <CollabJoinButton className="libera-sidebar-icon-button inline-flex h-9 w-9 items-center justify-center rounded-lg" />
          <button
            aria-label={t("newGroup")}
            className="libera-sidebar-icon-button inline-flex h-9 w-9 items-center justify-center rounded-lg"
            title={t("newGroup")}
            type="button"
            onClick={onCreateNotebookGroup}
          >
            <FolderPlus aria-hidden className="h-4 w-4" />
          </button>
          <button
            aria-label={t("newNotebook")}
            className="libera-sidebar-icon-button inline-flex h-9 w-9 items-center justify-center rounded-lg"
            title={t("newNotebook")}
            type="button"
            onClick={onCreateNotebook}
          >
            <BookPlus aria-hidden className="h-4 w-4" />
          </button>
        </div>
      </div>

      <input
        ref={uploadInputRef}
        className="hidden"
        type="file"
        multiple
        accept={UPLOAD_ACCEPT}
        onChange={onUploadChange}
      />

      <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
        {!hasPanelItems ? (
          <div className="rounded-lg border border-dashed border-input p-4 text-sm text-muted-foreground">
            {workspaceActive ? t("noWorkspaceFiles") : t("noItemsYet")}
          </div>
        ) : null}
        {hasPanelItems && !hasVisiblePanelItems ? (
          <div className="rounded-lg border border-dashed border-input p-4 text-sm text-muted-foreground">
            {t("noItemsVisible")}
          </div>
        ) : null}

        <NoteLinksContext.Provider value={noteLinks}>
        <FileTagsContext.Provider value={tree.fileTags}>
        <ShowFileDetailsContext.Provider value={tree.notebookViewOptions.showFileDetails}>
        <FileSelectionContext.Provider value={fileSelectionContext}>
        <div
          aria-label={t("libraryHeading")}
          aria-multiselectable="true"
          className="space-y-2"
          role="tree"
          onKeyDown={(event) => {
            if (event.key === "Escape" && selection.paths.length) setSelection(NO_SELECTION);
          }}
        >
          <StarredFilesSection
            activeTabId={activeTabId}
            dragOverPath={dragOverPath}
            draggingFile={draggingFile}
            expanded={expanded}
            files={starredFiles}
            starredFilePaths={starredFilePaths}
            onContextMenu={openContextMenu}
            onDropFile={dropFileOnPath}
            onOpenFile={onOpenFile}
            onShowMore={() => showMoreNodes(STARRED_FILES_PAGINATION_KEY)}
            onSetDragOverPath={setDragOverPath}
            onSetDraggingFile={setDragging}
            onUploadFiles={onUploadFiles}
            visibleLimit={visibleNodeLimitForPath(STARRED_FILES_PAGINATION_KEY)}
          />
          {topLevelNotebooks.map((notebook) => (
            <NotebookSection
              key={notebook.name}
              activeTabId={activeTabId}
              dragOverPath={dragOverPath}
              draggingFile={draggingFile}
              expanded={expanded}
              isExpanded={expanded.has(notebook.name)}
              isSelected={selectedNotebookName === notebook.name}
              isRelated={relatedNotebookNames.has(notebook.name)}
              notebook={notebook}
              showArchive={tree.notebookViewOptions.showArchive}
              starredFilePaths={starredFilePaths}
              onArchiveVisibilityToggle={toggleShowArchive}
              onCreateFolder={onCreateFolder}
              onCreateMarkdown={onCreateMarkdown}
              onCreateSlides={onCreateSlides}
              onCreateLatex={onCreateLatex}
              onCreateTextFile={onCreateTextFile}
              onContextMenu={openContextMenu}
              onDeleteNotebook={onDeleteNotebook}
              onDropFile={dropFileOnPath}
              onDownloadNotebook={onDownloadNotebook}
              onCheckNotebook={setCheckingNotebook}
              onEditNotebook={onEditNotebook}
              onRemoveFolder={onCloseDirectory}
              onOpenFile={onOpenFile}
              onSelectNotebook={onSelectNotebook}
              onShowMoreNodes={showMoreNodes}
              onSetDragOverPath={setDragOverPath}
              onSetDraggingFile={setDragging}
              onStartUpload={onStartUpload}
              onToggleNotebook={onToggleNotebook}
              onUploadFiles={onUploadFiles}
              visibleNodeLimitForPath={visibleNodeLimitForPath}
            />
          ))}
          {groupedSections.map(({ group, notebooks }) => (
            <NotebookGroupSection
              key={group.id}
              activeTabId={activeTabId}
              dragOverPath={dragOverPath}
              draggingFile={draggingFile}
              expanded={expanded}
              group={group}
              notebooks={notebooks}
              selectedNotebookName={selectedNotebookName}
              relatedNotebookNames={relatedNotebookNames}
              showArchive={tree.notebookViewOptions.showArchive}
              starredFilePaths={starredFilePaths}
              onArchiveVisibilityToggle={toggleShowArchive}
              onCreateFolder={onCreateFolder}
              onCreateMarkdown={onCreateMarkdown}
              onCreateSlides={onCreateSlides}
              onCreateLatex={onCreateLatex}
              onCreateTextFile={onCreateTextFile}
              onContextMenu={openContextMenu}
              onDeleteGroup={onDeleteNotebookGroup}
              onDeleteNotebook={onDeleteNotebook}
              onDownloadNotebook={onDownloadNotebook}
              onCheckNotebook={setCheckingNotebook}
              onDropFile={dropFileOnPath}
              onEditGroup={onEditNotebookGroup}
              onEditNotebook={onEditNotebook}
              onRemoveFolder={onCloseDirectory}
              onOpenFile={onOpenFile}
              onSelectNotebook={onSelectNotebook}
              onShowMoreNodes={showMoreNodes}
              onSetDragOverPath={setDragOverPath}
              onSetDraggingFile={setDragging}
              onStartUpload={onStartUpload}
              onToggleNotebook={onToggleNotebook}
              onUploadFiles={onUploadFiles}
              visibleNodeLimitForPath={visibleNodeLimitForPath}
            />
          ))}
        </div>
        </FileSelectionContext.Provider>
        </ShowFileDetailsContext.Provider>
        </FileTagsContext.Provider>
        </NoteLinksContext.Provider>
      </div>

      {deepSearchOpen ? (
        <DeepSearchDialog
          visibleTree={workspaceActive ? tree : undefined}
          initialQuery={deepSearchQuery}
          onClose={() => setDeepSearchOpen(false)}
          onOpenFile={onOpenFile}
        />
      ) : null}
      {referenceImportNotice ? (
        <div
          role={referenceImportNotice.tone}
          className={`fixed bottom-4 left-1/2 z-50 max-w-md -translate-x-1/2 rounded-2xl border bg-card px-5 py-2 text-sm shadow-lg ${referenceImportNotice.tone === "alert" ? "border-destructive/30 text-destructive" : "border-border"}`}
        >
          <div className="flex items-start gap-3">
            <span className="min-w-0 flex-1">{referenceImportNotice.message}</span>
            <button className="text-muted-foreground underline" type="button" onClick={() => setReferenceImportNotice(null)}>{tCommon("dismiss")}</button>
          </div>
          {referenceImportNotice.details.length ? (
            <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
              {referenceImportNotice.details.map((detail) => <li key={detail}>{detail}</li>)}
            </ul>
          ) : null}
        </div>
      ) : null}
      {viewOptionsOpen ? (
        <NotebookViewOptionsDialog
          error={viewOptionsError}
          submitting={viewOptionsSubmitting}
          tree={tree}
          onClose={() => setViewOptionsOpen(false)}
          onSubmit={(viewOptions) => void saveViewOptions(viewOptions)}
        />
      ) : null}
      <NotebookIntegrityDialog
        notebook={checkingNotebook}
        tree={tree}
        onOpenFile={(file) => { setCheckingNotebook(null); void onOpenFile(file); }}
        onClose={() => setCheckingNotebook(null)}
        onRepaired={onNotebookRepaired}
      />
    </div>
  );
}

// The shell re-renders for every draft publication; the tree only when its own
// props change (the shell keeps their identities across a draft-only change).
export const NotebookPanel = memo(NotebookPanelContent);

function StarredFilesSection({
  activeTabId,
  dragOverPath,
  draggingFile,
  expanded,
  files,
  starredFilePaths,
  onContextMenu,
  onDropFile,
  onOpenFile,
  onShowMore,
  onSetDragOverPath,
  onSetDraggingFile,
  onUploadFiles,
  visibleLimit,
}: {
  activeTabId: string;
  dragOverPath: string;
  draggingFile: LiberaFileNode | null;
  expanded: Set<string>;
  files: LiberaFileNode[];
  starredFilePaths: Set<string>;
  onContextMenu: (event: MouseEvent, target: SidebarMenuTarget) => void;
  onDropFile: (destinationPath: string) => Promise<void>;
  onOpenFile: (file: LiberaFileNode) => Promise<void>;
  onShowMore: () => void;
  onSetDragOverPath: (path: string) => void;
  onSetDraggingFile: (file: LiberaFileNode | null) => void;
  onUploadFiles: (
    notebook: string,
    files: File[],
    destinationPath?: string,
  ) => Promise<void>;
  visibleLimit: number;
}) {
  const t = useTranslations("notebookPanel");
  if (!files.length) {
    return null;
  }

  const visibleFiles = files.slice(0, visibleLimit);
  const remainingCount = files.length - visibleFiles.length;

  return (
    <section className="space-y-1 pb-2">
      <h3 className="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t("starredHeading")}
      </h3>
      <div className="space-y-1">
        {visibleFiles.map((file) => (
          <TreeNodeRow
            key={file.path}
            activeTabId={activeTabId}
            depth={0}
            dragOverPath={dragOverPath}
            draggingFile={draggingFile}
            expanded={expanded}
            node={file}
            parentPath={parentPathForSidebarFile(file)}
            showNotebookName
            dropDisabled
            rangeScope={visibleFiles}
            starredFilePaths={starredFilePaths}
            onContextMenu={onContextMenu}
            onDropFile={onDropFile}
            onOpenFile={onOpenFile}
            onShowMoreNodes={() => undefined}
            onSetDragOverPath={onSetDragOverPath}
            onSetDraggingFile={onSetDraggingFile}
            onTogglePath={() => undefined}
            onUploadFiles={onUploadFiles}
            visibleNodeLimitForPath={() => SIDEBAR_PAGE_SIZE}
          />
        ))}
        {remainingCount > 0 ? (
          <ShowMoreNodesButton
            depth={0}
            remainingCount={remainingCount}
            onClick={onShowMore}
          />
        ) : null}
      </div>
    </section>
  );
}

function ShowMoreNodesButton({
  depth,
  remainingCount,
  onClick,
}: {
  depth: number;
  remainingCount: number;
  onClick: () => void;
}) {
  const t = useTranslations("notebookPanel");
  return (
    <button
      className="flex w-full items-center rounded px-2 py-1.5 text-left text-xs font-medium text-accent hover:bg-muted"
      style={{ paddingLeft: `${8 + depth * 16}px` }}
      type="button"
      onClick={onClick}
    >
      {t("showMore", { count: Math.min(SIDEBAR_PAGE_SIZE, remainingCount) })}
    </button>
  );
}

function NotebookSection({
  activeTabId,
  dragOverPath,
  draggingFile,
  expanded,
  isExpanded,
  isSelected,
  isRelated,
  notebook,
  showArchive,
  starredFilePaths,
  onArchiveVisibilityToggle,
  onCreateFolder,
  onCreateMarkdown,
  onCreateSlides,
  onCreateLatex,
  onCreateTextFile,
  onContextMenu,
  onDeleteNotebook,
  onDropFile,
  onDownloadNotebook,
  onCheckNotebook,
  onEditNotebook,
  onRemoveFolder,
  onOpenFile,
  onSelectNotebook,
  onShowMoreNodes,
  onSetDragOverPath,
  onSetDraggingFile,
  onStartUpload,
  onToggleNotebook,
  onUploadFiles,
  visibleNodeLimitForPath,
}: {
  /** Removes a linked folder from the library. */
  onRemoveFolder?: (name: string) => void;
  activeTabId: string;
  dragOverPath: string;
  draggingFile: LiberaFileNode | null;
  expanded: Set<string>;
  isExpanded: boolean;
  isSelected: boolean;
  isRelated: boolean;
  notebook: LiberaTree["notebooks"][number];
  showArchive: boolean;
  starredFilePaths: Set<string>;
  onArchiveVisibilityToggle: () => Promise<void>;
  onCreateFolder: (parentPath: string) => Promise<void>;
  onCreateMarkdown: (notebook: string, parentPath?: string) => Promise<void>;
  onCreateSlides: (notebook: string) => Promise<void>;
  onCreateLatex?: (notebook: string, parentPath?: string) => Promise<void>;
  /** Any plain-text or code file (.txt, .py, .json…), opened in the code editor. */
  onCreateTextFile?: (notebook: string, parentPath?: string) => Promise<void>;
  onContextMenu: (event: MouseEvent, target: SidebarMenuTarget) => void;
  onDeleteNotebook: (notebook: string) => Promise<void>;
  onDropFile: (destinationPath: string) => Promise<void>;
  onDownloadNotebook: (notebook: string) => void;
  onCheckNotebook: (notebook: string) => void;
  onEditNotebook: (notebook: LiberaNotebookNode) => void;
  onOpenFile: (file: LiberaFileNode) => Promise<void>;
  onSelectNotebook: (notebook: string) => void;
  onShowMoreNodes: (path: string) => void;
  onSetDragOverPath: (path: string) => void;
  onSetDraggingFile: (file: LiberaFileNode | null) => void;
  onStartUpload: (notebook: string) => void;
  onToggleNotebook: (notebook: string) => void;
  onUploadFiles: (
    notebook: string,
    files: File[],
    destinationPath?: string,
  ) => Promise<void>;
  visibleNodeLimitForPath: (path: string) => number;
}) {
  const t = useTranslations("notebookPanel");
  const locale = useLocale();
  const linkedFolder = notebook.folder;
  const collabShell = useCollabShell();
  const collabMenuLabels = useCollabNotebookMenuLabels();
  const recorder = useRecorderLauncher();
  // A linked folder that is gone takes no drops: nothing can be written into it.
  const dropFile = linkedFolder?.missing ? null : draggingFile;
  const isDragTarget = draggingFile && dragOverPath === notebook.path;
  const isUploadTarget = !draggingFile && dragOverPath === notebook.path;
  const visibleChildren = notebook.children.slice(
    0,
    visibleNodeLimitForPath(notebook.path),
  );
  const remainingChildrenCount = notebook.children.length - visibleChildren.length;

  async function openNotebookActionsAtPoint(point: NativeMenuPoint) {
    const available = !linkedFolder?.missing;
    const selectedItemId = await showNativeMenu(
      [
        { id: "new-note", label: t("menuNewNote"), enabled: available },
        { id: "new-slides", label: t("menuNewSlides"), enabled: available },
        { id: "new-latex", label: t("menuNewLatexDocument"), enabled: available && Boolean(onCreateLatex) },
        { id: "new-text-file", label: t("menuNewTextFile"), enabled: available && Boolean(onCreateTextFile) },
        { id: "new-recording", label: t("menuNewAudioRecording"), enabled: available && Boolean(recorder && !recorder.busy) },
        { id: "new-folder", label: t("menuNewFolder"), enabled: available },
        { id: "upload", label: t("menuUpload"), enabled: available },
        ...collabNotebookMenuItems(collabShell, notebook, collabMenuLabels),
        { type: "separator" },
        {
          id: "show-archive",
          label: t("menuShowArchive"),
          type: "checkbox",
          checked: showArchive,
        },
        { type: "separator" },
        ...(linkedFolder
          ? [
              { id: "edit", label: t("menuEdit") },
              {
                id: "reveal-in-file-explorer",
                label: t("menuRevealInFileExplorer"),
                enabled: available && Boolean(window.liberaFileExplorer),
              },
              { id: "check-notebook", label: t("menuCheckNotebook"), enabled: available },
              { type: "separator" as const },
              { id: "remove-folder", label: t("menuRemoveFromLibera"), enabled: Boolean(onRemoveFolder) },
            ]
          : [
              { id: "edit", label: t("menuEdit") },
              { id: "download", label: t("menuDownload") },
              {
                id: "reveal-in-file-explorer",
                label: t("menuRevealInFileExplorer"),
                enabled: Boolean(window.liberaFileExplorer),
              },
              { id: "check-notebook", label: t("menuCheckNotebook") },
              { type: "separator" as const },
              { id: "delete", label: t("menuDelete") },
            ]),
      ],
      point,
    );

    if (!selectedItemId || runCollabNotebookMenuItem(collabShell, selectedItemId, notebook.name)) {
      return;
    }

    if (selectedItemId === "new-note") {
      await onCreateMarkdown(notebook.name);
    } else if (selectedItemId === "new-slides") {
      await onCreateSlides(notebook.name);
    } else if (selectedItemId === "new-latex") {
      await onCreateLatex?.(notebook.name);
    } else if (selectedItemId === "new-text-file") {
      await onCreateTextFile?.(notebook.name);
    } else if (selectedItemId === "new-recording") {
      recorder?.startRecording(notebook.name);
    } else if (selectedItemId === "new-folder") {
      await onCreateFolder(notebook.path);
    } else if (selectedItemId === "upload") {
      onStartUpload(notebook.name);
    } else if (selectedItemId === "show-archive") {
      await onArchiveVisibilityToggle();
    } else if (selectedItemId === "edit") {
      onEditNotebook(notebook);
    } else if (selectedItemId === "download") {
      onDownloadNotebook(notebook.name);
    } else if (selectedItemId === "reveal-in-file-explorer") {
      await revealNotebookInFileExplorer(notebook.name);
    } else if (selectedItemId === "check-notebook") {
      onCheckNotebook(notebook.name);
    } else if (selectedItemId === "delete") {
      await onDeleteNotebook(notebook.name);
    } else if (selectedItemId === "remove-folder") {
      onRemoveFolder?.(notebook.name);
    }
  }

  function openNotebookActionsMenu(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    void openNotebookActionsAtPoint(nativeMenuPointFromButton(event.currentTarget));
  }

  function openNotebookContextMenu(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    void openNotebookActionsAtPoint(nativeMenuPointFromMouseEvent(event));
  }

  return (
    <section
      className="libera-notebook-section"
      data-selected={isSelected || isUploadTarget}
      data-related={isRelated}
      style={{ "--notebook-color": notebook.color } as CSSProperties}
      onDragOver={(event) => {
        if (draggingFile || linkedFolder?.missing || !hasExternalFiles(event.dataTransfer)) {
          return;
        }

        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        onSetDragOverPath(notebook.path);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onSetDragOverPath("");
        }
      }}
      onDrop={(event) => {
        if (draggingFile || linkedFolder?.missing || !hasExternalFiles(event.dataTransfer)) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        onSetDragOverPath("");
        void onUploadFiles(notebook.name, Array.from(event.dataTransfer.files));
      }}
    >
      <div
        className={`libera-notebook-row flex items-center gap-2 px-1 py-2 ${
          isDragTarget || isUploadTarget || isSelected ? "bg-accent/8" : ""
        }`}
        onContextMenu={openNotebookContextMenu}
        onDragOver={(event) => {
          if (!dropFile) {
            return;
          }

          event.preventDefault();
          onSetDragOverPath(notebook.path);
        }}
        onDragLeave={(event) => { if (dragLeftElement(event)) onSetDragOverPath(""); }}
        onDrop={(event) => handleFileDropOnDirectory(event, dropFile, notebook.path, onDropFile)}
      >
        <button
          className="libera-sidebar-icon-button h-5 w-5 shrink-0 rounded text-sm"
          type="button"
          aria-label={isExpanded ? t("collapseNotebook", { name: notebook.name }) : t("expandNotebook", { name: notebook.name })}
          aria-expanded={isExpanded}
          onClick={() => onToggleNotebook(notebook.name)}
        >
          {isExpanded ? (
            <ChevronDown aria-hidden className="mx-auto h-4 w-4" />
          ) : (
            <ChevronRight aria-hidden className="mx-auto h-4 w-4" />
          )}
        </button>
        <button
          className="flex min-w-0 flex-1 items-center gap-2 truncate text-left text-sm font-medium"
          type="button"
          onClick={() => onSelectNotebook(notebook.name)}
        >
          <span
            className="libera-notebook-emoji flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sm"
            style={{ backgroundColor: notebook.color, color: "#ffffff" }}
          >
            {notebook.emoji}
          </span>
          {isRelated ? (
            <span className="shrink-0 text-accent" title={t("relatedNotebookTitle")} aria-label={t("relatedNotebookLabel")}>
              <Link2 aria-hidden className="h-3.5 w-3.5" />
            </span>
          ) : null}
          <span className="min-w-0" title={linkedFolder?.path}>
            <span className="flex min-w-0 items-center gap-1">
              <span className="truncate">{notebook.name}</span>
              {linkedFolder ? (
                <FolderOpen aria-label={t("linkedFolderLabel")} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ) : null}
              <SharedNotebookBadge notebook={notebook.name} />
              {isExpanded ? null : <NoteLinkCounts path={notebook.path} />}
            </span>
            <span className="block truncate text-xs font-normal text-muted-foreground" title={linkedFolder?.missing ? undefined : fullDateLabel(notebook.updatedAt, locale)}>
              {linkedFolder?.missing
                ? t("folderNotFound")
                : t("notebookUpdated", { time: relativeTimeLabel(notebook.updatedAt, undefined, locale) })}
            </span>
          </span>
        </button>
        <button
          aria-haspopup="menu"
          aria-label={linkedFolder ? t("folderActionsLabel", { name: notebook.name }) : t("notebookActionsLabel", { name: notebook.name })}
          className="libera-sidebar-icon-button inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
          title={linkedFolder ? t("folderActions") : t("notebookActions")}
          type="button"
          onClick={openNotebookActionsMenu}
        >
          <MoreHorizontal aria-hidden className="h-4 w-4" />
        </button>
      </div>
      {isExpanded ? (
        <div
          className={`libera-notebook-children px-1 py-2 ${isDragTarget ? "bg-accent/10/60" : ""}`}
          onDragOver={(event) =>
            handleFileDragOverDirectory(
              event,
              dropFile,
              notebook.path,
              onSetDragOverPath,
            )
          }
          onDragLeave={(event) => {
            if (dragLeftElement(event)) {
              onSetDragOverPath("");
            }
          }}
          onDrop={(event) =>
            handleFileDropOnDirectory(event, dropFile, notebook.path, onDropFile)
          }
        >
          <div className="space-y-1">
            {linkedFolder?.truncated ? (
              <p className="rounded-lg border border-dashed border-input px-3 py-2 text-xs text-muted-foreground">
                {t("folderTruncated")}
              </p>
            ) : null}
            {visibleChildren.map((node) => (
              <TreeNodeRow
                key={node.path}
                activeTabId={activeTabId}
                depth={0}
                dragOverPath={dragOverPath}
                draggingFile={draggingFile}
                expanded={expanded}
                node={node}
                starredFilePaths={starredFilePaths}
                onContextMenu={onContextMenu}
                onDropFile={onDropFile}
                onOpenFile={onOpenFile}
                onShowMoreNodes={onShowMoreNodes}
                onSetDragOverPath={onSetDragOverPath}
                onSetDraggingFile={onSetDraggingFile}
                onTogglePath={onToggleNotebook}
                onUploadFiles={onUploadFiles}
                parentPath={notebook.path}
                visibleNodeLimitForPath={visibleNodeLimitForPath}
              />
            ))}
            {remainingChildrenCount > 0 ? (
              <ShowMoreNodesButton
                depth={0}
                remainingCount={remainingChildrenCount}
                onClick={() => onShowMoreNodes(notebook.path)}
              />
            ) : null}
            {!notebook.children.length ? (
              <p className="px-2 py-2 text-sm text-muted-foreground">
                {linkedFolder?.missing
                  ? t("folderMissing")
                  : t("noFiles")}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function NotebookGroupSection({
  activeTabId,
  dragOverPath,
  draggingFile,
  expanded,
  group,
  notebooks,
  selectedNotebookName,
  relatedNotebookNames,
  showArchive,
  starredFilePaths,
  onArchiveVisibilityToggle,
  onCreateFolder,
  onCreateMarkdown,
  onCreateSlides,
  onCreateLatex,
  onCreateTextFile,
  onContextMenu,
  onDeleteGroup,
  onDeleteNotebook,
  onDownloadNotebook,
  onCheckNotebook,
  onDropFile,
  onEditGroup,
  onEditNotebook,
  onRemoveFolder,
  onOpenFile,
  onSelectNotebook,
  onShowMoreNodes,
  onSetDragOverPath,
  onSetDraggingFile,
  onStartUpload,
  onToggleNotebook,
  onUploadFiles,
  visibleNodeLimitForPath,
}: {
  activeTabId: string;
  dragOverPath: string;
  draggingFile: LiberaFileNode | null;
  expanded: Set<string>;
  group: LiberaNotebookGroup;
  notebooks: LiberaNotebookNode[];
  selectedNotebookName: string;
  relatedNotebookNames: Set<string>;
  showArchive: boolean;
  starredFilePaths: Set<string>;
  onArchiveVisibilityToggle: () => Promise<void>;
  onCreateFolder: (parentPath: string) => Promise<void>;
  onCreateMarkdown: (notebook: string, parentPath?: string) => Promise<void>;
  onCreateSlides: (notebook: string) => Promise<void>;
  onCreateLatex?: (notebook: string, parentPath?: string) => Promise<void>;
  /** Any plain-text or code file (.txt, .py, .json…), opened in the code editor. */
  onCreateTextFile?: (notebook: string, parentPath?: string) => Promise<void>;
  onContextMenu: (event: MouseEvent, target: SidebarMenuTarget) => void;
  onDeleteGroup: (group: LiberaNotebookGroup) => Promise<void>;
  onDeleteNotebook: (notebook: string) => Promise<void>;
  onDownloadNotebook: (notebook: string) => void;
  onCheckNotebook: (notebook: string) => void;
  onDropFile: (destinationPath: string) => Promise<void>;
  onEditGroup: (group: LiberaNotebookGroup) => void;
  onEditNotebook: (notebook: LiberaNotebookNode) => void;
  onRemoveFolder?: (name: string) => void;
  onOpenFile: (file: LiberaFileNode) => Promise<void>;
  onSelectNotebook: (notebook: string) => void;
  onShowMoreNodes: (path: string) => void;
  onSetDragOverPath: (path: string) => void;
  onSetDraggingFile: (file: LiberaFileNode | null) => void;
  onStartUpload: (notebook: string) => void;
  onToggleNotebook: (notebook: string) => void;
  onUploadFiles: (
    notebook: string,
    files: File[],
    destinationPath?: string,
  ) => Promise<void>;
  visibleNodeLimitForPath: (path: string) => number;
}) {
  const t = useTranslations("notebookPanel");
  return (
    <section className="space-y-2 pt-2">
      <div className="flex items-start justify-between gap-3 px-1">
        <div className="min-w-0">
          <h3 className="truncate text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {group.title}
          </h3>
          {group.description ? (
            <p className="mt-0.5 max-h-10 overflow-hidden text-xs leading-5 text-muted-foreground">
              {group.description}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            aria-label={t("editGroupLabel", { title: group.title })}
            className="libera-sidebar-icon-button inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground"
            title={t("editGroup")}
            type="button"
            onClick={() => onEditGroup(group)}
          >
            <Pencil aria-hidden className="h-3.5 w-3.5" />
          </button>
          <button
            aria-label={t("deleteGroupLabel", { title: group.title })}
            className="libera-sidebar-icon-button inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground"
            data-tone="destructive"
            title={t("deleteGroup")}
            type="button"
            onClick={() => void onDeleteGroup(group)}
          >
            <Trash2 aria-hidden className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      {notebooks.length ? (
        <div className="space-y-2">
          {notebooks.map((notebook) => (
            <NotebookSection
              key={notebook.name}
              activeTabId={activeTabId}
              dragOverPath={dragOverPath}
              draggingFile={draggingFile}
              expanded={expanded}
              isExpanded={expanded.has(notebook.name)}
              isSelected={selectedNotebookName === notebook.name}
              isRelated={relatedNotebookNames.has(notebook.name)}
              notebook={notebook}
              showArchive={showArchive}
              starredFilePaths={starredFilePaths}
              onArchiveVisibilityToggle={onArchiveVisibilityToggle}
              onCreateFolder={onCreateFolder}
              onCreateMarkdown={onCreateMarkdown}
              onCreateSlides={onCreateSlides}
              onCreateLatex={onCreateLatex}
              onCreateTextFile={onCreateTextFile}
              onContextMenu={onContextMenu}
              onDeleteNotebook={onDeleteNotebook}
              onDownloadNotebook={onDownloadNotebook}
              onCheckNotebook={onCheckNotebook}
              onDropFile={onDropFile}
              onEditNotebook={onEditNotebook}
              onRemoveFolder={onRemoveFolder}
              onOpenFile={onOpenFile}
              onSelectNotebook={onSelectNotebook}
              onShowMoreNodes={onShowMoreNodes}
              onSetDragOverPath={onSetDragOverPath}
              onSetDraggingFile={onSetDraggingFile}
              onStartUpload={onStartUpload}
              onToggleNotebook={onToggleNotebook}
              onUploadFiles={onUploadFiles}
              visibleNodeLimitForPath={visibleNodeLimitForPath}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-dashed border-input px-4 py-3 text-sm text-muted-foreground">
          {t("noNotebooksInGroup")}
        </div>
      )}
    </section>
  );
}

function TreeNodeRow({
  activeTabId,
  depth,
  dragOverPath,
  draggingFile,
  expanded,
  node,
  onContextMenu,
  onDropFile,
  onOpenFile,
  onShowMoreNodes,
  onSetDragOverPath,
  onSetDraggingFile,
  onTogglePath,
  onUploadFiles,
  parentPath,
  showNotebookName = false,
  dropDisabled = false,
  rangeScope,
  starredFilePaths,
  visibleNodeLimitForPath,
}: {
  /** A Starred row: the drop would land in that file's own folder, which the list does not show, so it takes none. */
  dropDisabled?: boolean;
  /** The files Shift+Click ranges over (the Starred list). */
  rangeScope?: LiberaFileNode[];
  activeTabId: string;
  depth: number;
  dragOverPath: string;
  draggingFile: LiberaFileNode | null;
  expanded: Set<string>;
  node: LiberaTreeNode;
  starredFilePaths: Set<string>;
  onContextMenu: (event: MouseEvent, target: SidebarMenuTarget) => void;
  onDropFile: (destinationPath: string) => Promise<void>;
  onOpenFile: (file: LiberaFileNode) => Promise<void>;
  onShowMoreNodes: (path: string) => void;
  onSetDragOverPath: (path: string) => void;
  onSetDraggingFile: (file: LiberaFileNode | null) => void;
  onTogglePath: (path: string) => void;
  onUploadFiles: (
    notebook: string,
    files: File[],
    destinationPath?: string,
  ) => Promise<void>;
  parentPath: string;
  showNotebookName?: boolean;
  visibleNodeLimitForPath: (path: string) => number;
}) {
  const t = useTranslations("notebookPanel");
  const locale = useLocale();
  const noteLinks = useContext(NoteLinksContext);
  const fileTags = useContext(FileTagsContext);
  const showFileDetails = useContext(ShowFileDetailsContext);
  const { selection, onFileClick } = useContext(FileSelectionContext);

  if (node.kind === "folder") {
    const isExpanded = expanded.has(node.path);
    const isDragTarget = draggingFile && dragOverPath === node.path;
    const isUploadTarget = !draggingFile && dragOverPath === node.path;
    const visibleChildren = node.children.slice(0, visibleNodeLimitForPath(node.path));
    const remainingChildrenCount = node.children.length - visibleChildren.length;

    return (
      <div>
        <SidebarNameTooltipButton
          className={`libera-tree-row flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-muted ${
            isDragTarget || isUploadTarget ? "bg-accent/10 ring-1 ring-accent" : ""
          }`}
          fullName={node.name}
          style={{ paddingLeft: `${8 + depth * 16}px` }}
          type="button"
          onClick={() => onTogglePath(node.path)}
          onContextMenu={(event) => onContextMenu(event, { kind: "folder", folder: node })}
          onDragOver={(event) => {
            if (!draggingFile && !hasExternalFiles(event.dataTransfer)) {
              return;
            }

            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = draggingFile ? "move" : "copy";
            onSetDragOverPath(node.path);
          }}
          onDragLeave={(event) => { if (dragLeftElement(event)) onSetDragOverPath(""); }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();

            if (!draggingFile && hasExternalFiles(event.dataTransfer)) {
              onSetDragOverPath("");
              void onUploadFiles(
                node.notebook,
                Array.from(event.dataTransfer.files),
                node.path,
              );
              return;
            }

            onDropFile(node.path);
          }}
        >
          {isExpanded ? (
            <ChevronDown aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <Folder aria-hidden className="libera-folder-icon h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {isExpanded ? null : <NoteLinkCounts path={node.path} />}
        </SidebarNameTooltipButton>

        {isExpanded ? (
          <div
            className={`relative mt-1 space-y-1 ${isDragTarget ? "bg-accent/10/50" : ""}`}
            onDragOver={(event) =>
              handleFileDragOverDirectory(
                event,
                draggingFile,
                node.path,
                onSetDragOverPath,
              )
            }
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                onSetDragOverPath("");
              }
            }}
            onDrop={(event) =>
              handleFileDropOnDirectory(event, draggingFile, node.path, onDropFile)
            }
          >
            <span
              aria-hidden
              className="libera-tree-guide"
              style={{ left: `${8 + depth * 16 + 7.5}px` }}
            />
            {visibleChildren.map((child) => (
              <TreeNodeRow
                key={child.path}
                activeTabId={activeTabId}
                depth={depth + 1}
                dragOverPath={dragOverPath}
                draggingFile={draggingFile}
                expanded={expanded}
                node={child}
                showNotebookName={showNotebookName}
                starredFilePaths={starredFilePaths}
                onContextMenu={onContextMenu}
                onDropFile={onDropFile}
                onOpenFile={onOpenFile}
                onShowMoreNodes={onShowMoreNodes}
                onSetDragOverPath={onSetDragOverPath}
                onSetDraggingFile={onSetDraggingFile}
                onTogglePath={onTogglePath}
                onUploadFiles={onUploadFiles}
                parentPath={node.path}
                visibleNodeLimitForPath={visibleNodeLimitForPath}
              />
            ))}
            {remainingChildrenCount > 0 ? (
              <ShowMoreNodesButton
                depth={depth + 1}
                remainingCount={remainingChildrenCount}
                onClick={() => onShowMoreNodes(node.path)}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const isStarred = starredFilePaths.has(node.path);
  const isBacklink = noteLinks.backlinks.has(node.path);
  const isForwardLink = noteLinks.forwardLinks.has(node.path);
  const tags = fileTags[node.path] ?? [];
  // The rail only has room for the bare age ("3h"), not "3 hours ago".
  const edited = relativeTimeShort(node.updatedAt, undefined, locale);

  // Untagged files have no second line: the age sits beside the name instead.
  const inlineEdited = showFileDetails && tags.length === 0 && Boolean(edited);

  return (
    <SidebarNameTooltipButton
      className={`libera-tree-row block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-muted ${
        activeTabId === node.path ? "bg-muted" : ""
      }`}
      data-backlink={isBacklink || undefined}
      data-forwardlink={isForwardLink || undefined}
      draggable
      fullName={node.name}
      renderDetails={() => <FileTooltipDetails file={node} tags={tags} />}
      role="treeitem"
      aria-selected={isSelected(selection, node.path)}
      style={{ paddingLeft: `${8 + depth * 16}px` }}
      type="button"
      onClick={(event) => onFileClick(node, event, rangeScope)}
      onContextMenu={(event) => onContextMenu(event, { kind: "file", file: node })}
      onDragOver={(event) =>
        handleFileDragOverDirectory(
          event,
          dropDisabled ? null : draggingFile,
          parentPath,
          onSetDragOverPath,
        )
      }
      onDragLeave={(event) => { if (dragLeftElement(event)) onSetDragOverPath(""); }}
      onDrop={(event) =>
        handleFileDropOnDirectory(event, dropDisabled ? null : draggingFile, parentPath, onDropFile)
      }
      onDragStart={(event) => {
        // Moved within the tree; copied as a reference when dropped on a note (an image is shown there).
        event.dataTransfer.effectAllowed = "copyMove";
        event.dataTransfer.setData("application/x-libera-file-path", node.path);
        onSetDraggingFile(node);
      }}
      onDragEnd={() => {
        onSetDraggingFile(null);
        onSetDragOverPath("");
      }}
    >
      <span className="flex items-center gap-2">
        <span className="libera-tree-file-icon" data-type={node.fileType} title={fileTypeLabel(node.fileType, node.name)}>
          <FileTypeIcon fileType={node.fileType} name={node.name} />
        </span>
        <span className={inlineEdited ? "min-w-0 truncate" : "min-w-0 flex-1 truncate"}>{node.name}</span>
        {inlineEdited ? (
          <>
            <span className="libera-tree-file-edited" title={t("editedOn", { date: fullDateLabel(node.updatedAt, locale) })}>
              {t("inlineEditedTime", { time: edited })}
            </span>
            <span className="flex-1" />
          </>
        ) : null}
        {showNotebookName ? (
          <span className="max-w-20 shrink-0 truncate text-[11px] text-muted-foreground">
            {node.notebook}
          </span>
        ) : null}
        {isBacklink ? (
          <span className="shrink-0 text-accent" title={t("linksToOpenFile")} aria-label={t("linksToOpenFile")}>
            <Link2 aria-hidden className="h-3.5 w-3.5" />
          </span>
        ) : null}
        {isForwardLink ? (
          <span className="libera-forwardlink-icon shrink-0" title={t("linkedFromOpenFile")} aria-label={t("linkedFromOpenFile")}>
            <ArrowUpRight aria-hidden className="h-3.5 w-3.5" />
          </span>
        ) : null}
        {isStarred ? (
          <Star
            aria-hidden
            className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500"
          />
        ) : null}
      </span>
      {showFileDetails && tags.length > 0 ? (
        <span className="libera-tree-file-tags">
          {edited ? (
            <span className="libera-tree-file-edited" title={t("editedOn", { date: fullDateLabel(node.updatedAt, locale) })}>
              {t("tagsEditedTime", { time: edited })}
            </span>
          ) : null}
          {tags.map((tag) => <TagChip key={tag} tag={tag} />)}
        </span>
      ) : null}
    </SidebarNameTooltipButton>
  );
}

function NotebookViewOptionsDialog({
  error,
  submitting,
  tree,
  onClose,
  onSubmit,
}: {
  error: string;
  submitting: boolean;
  tree: LiberaTree;
  onClose: () => void;
  onSubmit: (viewOptions: LiberaNotebookViewOptions) => void;
}) {
  const t = useTranslations("notebookPanel");
  const tCommon = useTranslations("common");
  const [hiddenGroupIds, setHiddenGroupIds] = useState(
    () => new Set(tree.notebookViewOptions.hiddenGroupIds),
  );
  const [hiddenNotebookNames, setHiddenNotebookNames] = useState(
    () => new Set(tree.notebookViewOptions.hiddenNotebookNames),
  );
  const [showFileDetails, setShowFileDetails] = useState(tree.notebookViewOptions.showFileDetails);
  const groupsById = new Map(tree.notebookGroups.map((group) => [group.id, group]));
  const topLevelNotebooks = tree.notebooks
    .filter((notebook) => !notebook.groupId || !groupsById.has(notebook.groupId))
    .sort((left, right) => left.name.localeCompare(right.name));
  const groupedSections = [...tree.notebookGroups]
    .sort((left, right) => left.title.localeCompare(right.title))
    .map((group) => ({
      group,
      notebooks: tree.notebooks
        .filter((notebook) => notebook.groupId === group.id)
        .sort((left, right) => left.name.localeCompare(right.name)),
    }));

  function groupNotebookNames(groupId: string) {
    return tree.notebooks
      .filter((notebook) => notebook.groupId === groupId)
      .map((notebook) => notebook.name);
  }

  function toggleGroup(groupId: string) {
    setHiddenGroupIds((current) => {
      const next = new Set(current);

      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }

      return next;
    });
    setHiddenNotebookNames((current) => {
      const next = new Set(current);

      for (const notebookName of groupNotebookNames(groupId)) {
        next.delete(notebookName);
      }

      return next;
    });
  }

  function toggleNotebook(notebookName: string) {
    setHiddenNotebookNames((current) => {
      const next = new Set(current);

      if (next.has(notebookName)) {
        next.delete(notebookName);
      } else {
        next.add(notebookName);
      }

      return next;
    });
  }

  function submitViewOptions() {
    onSubmit({
      hiddenGroupIds: [...hiddenGroupIds],
      hiddenNotebookNames: [...hiddenNotebookNames],
      showArchive: tree.notebookViewOptions.showArchive,
      showFileDetails,
    });
  }

  return (
    <ModalDialog
      open
      title={t("viewOptions")}
      description={t("viewOptionsDescription")}
      panelClassName="max-w-lg"
      onClose={onClose}
      footer={
        <>
          <button
            className="rounded-lg border border-input px-3 py-1.5 text-sm font-medium hover:bg-muted"
            type="button"
            onClick={onClose}
          >
            {tCommon("cancel")}
          </button>
          <button
            className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
            type="button"
            disabled={submitting}
            onClick={submitViewOptions}
          >
            {submitting ? t("saving") : t("saveOptions")}
          </button>
        </>
      }
    >
      <div className="max-h-[60vh] space-y-4 overflow-auto pr-1">
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("filesHeading")}
          </h3>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2 hover:bg-muted">
            <input
              className="mt-0.5 h-4 w-4 rounded border-input"
              type="checkbox"
              checked={showFileDetails}
              onChange={(event) => setShowFileDetails(event.target.checked)}
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t("showEditTimeAndTags")}</span>
              <span className="block text-xs text-muted-foreground">
                {t("editTimeAndTagsHint")}
              </span>
            </span>
          </label>
        </div>

        {topLevelNotebooks.length ? (
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t("notebooksHeading")}
            </h3>
            <div className="rounded-lg border border-border">
              {topLevelNotebooks.map((notebook) => (
                <NotebookViewOptionRow
                  key={notebook.name}
                  checked={!hiddenNotebookNames.has(notebook.name)}
                  label={notebook.name}
                  swatchColor={notebook.color}
                  swatchText={notebook.emoji}
                  onChange={() => toggleNotebook(notebook.name)}
                />
              ))}
            </div>
          </div>
        ) : null}

        {groupedSections.map(({ group, notebooks }) => {
          const groupChecked = !hiddenGroupIds.has(group.id);

          return (
            <div key={group.id}>
              <label className="mb-2 flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2 hover:bg-muted">
                <input
                  className="mt-0.5 h-4 w-4 rounded border-input"
                  type="checkbox"
                  checked={groupChecked}
                  onChange={() => toggleGroup(group.id)}
                />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{group.title}</span>
                  {group.description ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {group.description}
                    </span>
                  ) : null}
                </span>
              </label>
              {notebooks.length ? (
                <div className="ml-6 rounded-lg border border-border">
                  {notebooks.map((notebook) => (
                    <NotebookViewOptionRow
                      key={notebook.name}
                      checked={groupChecked && !hiddenNotebookNames.has(notebook.name)}
                      disabled={!groupChecked}
                      label={notebook.name}
                      swatchColor={notebook.color}
                      swatchText={notebook.emoji}
                      onChange={() => toggleNotebook(notebook.name)}
                    />
                  ))}
                </div>
              ) : (
                <div className="ml-6 rounded-lg border border-dashed border-input px-4 py-3 text-sm text-muted-foreground">
                  {t("noNotebooksInGroup")}
                </div>
              )}
            </div>
          );
        })}

        {!topLevelNotebooks.length && !groupedSections.length ? (
          <div className="rounded-lg border border-dashed border-input px-4 py-8 text-center text-sm text-muted-foreground">
            {t("noNotebooksOrGroups")}
          </div>
        ) : null}
      </div>
      {error ? <p className="mt-3 text-sm text-destructive">{error}</p> : null}
    </ModalDialog>
  );
}

function NotebookViewOptionRow({
  checked,
  disabled,
  label,
  swatchColor,
  swatchText,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  swatchColor: string;
  swatchText: string;
  onChange: () => void;
}) {
  return (
    <label
      className={`flex items-center gap-3 border-b border-border px-3 py-2 text-sm last:border-b-0 ${
        disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer hover:bg-muted"
      }`}
    >
      <input
        className="h-4 w-4 rounded border-input"
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
      <span
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-xs"
        style={{ backgroundColor: swatchColor, color: "#ffffff" }}
      >
        {swatchText}
      </span>
      <span className="min-w-0 truncate">{label}</span>
    </label>
  );
}
