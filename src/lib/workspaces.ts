import { ARCHIVE_DIR } from "@/lib/storage/constants";
import { localFileIdentity } from "@/lib/storage/file-identity";
import type { OpenTab, OpenTabViewState } from "@/components/libera/types";
import { mapCanvasLayoutTabIds, type CanvasLayout } from "@/lib/canvas-layout";
import type { LiberaNotebookGroup, LiberaNotebookViewOptions, LiberaTree, LiberaTreeNode } from "@/lib/types";

export type WorkspaceScope = { mode: "all" | "include" | "exclude"; paths: string[]; includedPaths?: string[] };
/**
 * `moved` takes several moves at once (a notebook migration): applied as one
 * mapping, where a file's own move wins over its folder's. `rewrite` changes
 * the text of tabs, saved and unsaved, in every saved workspace, by the
 * file's path after the move: moved files (a migration's image paths and
 * citation keys) and files that stayed (links that followed the move).
 */
export type WorkspaceFileChange = {
  paths?: string[];
  /** `fileId`: the file known to have moved; a saved tab known to be another file at `from` stays where it is (judged per saved workspace). */
  moved?: { from: string; to: string; fileId?: string } | { from: string; to: string; fileId?: string }[];
  rewrite?: (path: string, text: string) => string;
  removed?: string[];
  notebookGroup?: { notebook: string; groupId: string | null };
};
export type WorkspaceView = {
  sidebarSort: string;
  fileSort: "updated" | "name";
  fileView: "list" | "grid";
  notebookGroups: LiberaNotebookGroup[];
  notebookGroupIds: Record<string, string | null>;
  notebookViewOptions: LiberaNotebookViewOptions;
  // Optional: older snapshots keep showing the library's stars until first changed.
  starredFilePaths?: string[];
};

export function toggleWorkspaceStar(view: WorkspaceView, fallback: string[], path: string, starred: boolean): WorkspaceView {
  const others = (view.starredFilePaths ?? fallback).filter((item) => item !== path);
  return { ...view, starredFilePaths: starred ? [path, ...others] : others };
}

export function createWorkspaceView(tree: LiberaTree): WorkspaceView {
  return {
    sidebarSort: "updatedAt:desc", fileSort: "updated", fileView: "list",
    notebookGroups: tree.notebookGroups.map((group) => ({ ...group })),
    notebookGroupIds: Object.fromEntries(tree.notebooks.map((notebook) => [notebook.name, notebook.groupId])),
    notebookViewOptions: { hiddenGroupIds: [], hiddenNotebookNames: [], showArchive: tree.notebookViewOptions.showArchive, showFileDetails: tree.notebookViewOptions.showFileDetails },
    starredFilePaths: [],
  };
}

export function applyWorkspaceView(tree: LiberaTree, view?: WorkspaceView): LiberaTree {
  // Views saved before showFileDetails existed keep the details line on.
  const notebookViewOptions = view ? { ...view.notebookViewOptions, showFileDetails: view.notebookViewOptions.showFileDetails !== false } : tree.notebookViewOptions;
  function visibleChildren(nodes: LiberaTreeNode[]): LiberaTreeNode[] {
    if (notebookViewOptions.showArchive) return nodes;
    return nodes.filter((node) => node.kind !== "folder" || node.name !== ARCHIVE_DIR)
      .map((node) => node.kind === "folder" ? { ...node, children: visibleChildren(node.children) } : node);
  }
  return { ...tree, notebookGroups: view?.notebookGroups ?? tree.notebookGroups, notebookViewOptions,
    starredFilePaths: view?.starredFilePaths ? view.starredFilePaths : tree.starredFilePaths,
    notebooks: tree.notebooks.map((notebook) => ({ ...notebook,
      children: visibleChildren(notebook.children),
      groupId: view ? Object.hasOwn(view.notebookGroupIds, notebook.name) ? view.notebookGroupIds[notebook.name] : null : notebook.groupId,
    })) };
}

export function saveWorkspaceGroup(view: WorkspaceView, group: LiberaNotebookGroup, notebookNames: string[]): WorkspaceView {
  if (!group.title.trim()) throw new Error("Group title is required.");
  if (view.notebookGroups.some((item) => item.id !== group.id && item.title.toLowerCase() === group.title.trim().toLowerCase())) throw new Error("Group title already exists.");
  const selected = new Set(notebookNames);
  return { ...view,
    notebookGroups: view.notebookGroups.some((item) => item.id === group.id)
      ? view.notebookGroups.map((item) => item.id === group.id ? group : item) : [...view.notebookGroups, group],
    notebookGroupIds: Object.fromEntries([...new Set([...Object.keys(view.notebookGroupIds), ...notebookNames])].map((name) =>
      [name, selected.has(name) ? group.id : view.notebookGroupIds[name] === group.id ? null : view.notebookGroupIds[name]])),
  };
}

export function removeWorkspaceGroup(view: WorkspaceView, id: string): WorkspaceView {
  return { ...view, notebookGroups: view.notebookGroups.filter((group) => group.id !== id),
    notebookGroupIds: Object.fromEntries(Object.entries(view.notebookGroupIds).map(([name, groupId]) => [name, groupId === id ? null : groupId])),
    notebookViewOptions: { ...view.notebookViewOptions, hiddenGroupIds: view.notebookViewOptions.hiddenGroupIds.filter((groupId) => groupId !== id) },
  };
}
export type WorkspaceSession = {
  tabs: OpenTab[];
  activeTabId: string;
  selectedNotebookName: string;
  expandedPaths: string[];
  // Split panes of the document canvas. Optional: older snapshots open as a single pane.
  canvasLayout?: CanvasLayout;
  /** Where each recently closed file was left, by path, so reopening it returns there. Optional: older snapshots have none. */
  closedViewStates?: ClosedViewStates;
};
export type ClosedViewStates = Record<string, { viewState: OpenTabViewState; closedAt: number }>;
export type SavedWorkspace = {
  id: string;
  name: string;
  color: string;
  lastUsedAt?: number;
  scope: WorkspaceScope;
  view?: WorkspaceView;
  session: WorkspaceSession;
};
export type WorkspaceLibrary = {
  version: 1;
  updatedAt: number;
  activeWorkspaceId: string | null;
  workspaces: SavedWorkspace[];
  librarySession: WorkspaceSession | null;
};
export const emptyWorkspaceSession = (): WorkspaceSession => ({ tabs: [], activeTabId: "", selectedNotebookName: "", expandedPaths: [] });
export const emptyWorkspaceLibrary = (): WorkspaceLibrary => ({ version: 1, updatedAt: 0, activeWorkspaceId: null, workspaces: [], librarySession: null });

// Reading position, selection and unsaved typing are captured at close and in
// the local recovery journal. They must not trigger synced workspace writes.
//
// A tab's saved text can be megabytes, and the token is read on every render of
// the root. The tokenizer therefore stands in a revision number for each saved
// text, bumped only when the string differs from the one seen last (strings
// compare by reference first, so an unchanged tab costs nothing). Revisions
// come from one counter, so a tab that closes and reopens never repeats one.
export function createWorkspaceStructureTokenizer() {
  const seen = new Map<string, { saved: string; rev: number }>();
  let counter = 0;
  return function workspaceStructureToken(session: WorkspaceSession) {
    const ids = new Set<string>();
    const tabs = session.tabs.map((tab) => {
      ids.add(tab.id);
      let entry = seen.get(tab.id);
      if (!entry) { entry = { saved: tab.saved, rev: ++counter }; seen.set(tab.id, entry); }
      else if (entry.saved !== tab.saved) { entry.saved = tab.saved; entry.rev = ++counter; }
      return [tab.id, tab.file.path, entry.rev, tab.untitled, tab.standaloneSaveId];
    });
    if (seen.size > ids.size) for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
    return JSON.stringify({ tabs, canvas: session.canvasLayout?.root });
  };
}
/** How many closed files keep their place; the least recently closed are forgotten first. */
export const CLOSED_VIEW_STATE_LIMIT = 100;

/** A view state without its one-shot requests (reveal a line, follow a link), which must not replay on reopening. */
export function lastingViewState(viewState: OpenTabViewState): OpenTabViewState {
  const next: OpenTabViewState = {};
  if (viewState.audio) { next.audio = { ...viewState.audio }; delete next.audio.reveal; }
  if (viewState.image) { next.image = { ...viewState.image }; delete next.image.revealSelectedAnnotation; }
  if (viewState.latex) { next.latex = { ...viewState.latex }; delete next.latex.revealLine; delete next.latex.revealRange; }
  if (viewState.markdown) { next.markdown = { ...viewState.markdown }; delete next.markdown.reveal; }
  if (viewState.pdf) { next.pdf = { ...viewState.pdf }; delete next.pdf.reveal; delete next.pdf.revealSelectedAnnotation; }
  if (viewState.text) { next.text = { ...viewState.text }; delete next.text.reveal; }
  return next;
}

/** Records where closing file tabs were left, keeping the most recent `CLOSED_VIEW_STATE_LIMIT`. */
export function rememberClosedViewStates(states: ClosedViewStates, tabs: OpenTab[], closedAt = Date.now()): ClosedViewStates {
  const remembered = tabs.filter((tab) => tab.viewState && !tab.untitled && !tab.standaloneSaveId && !tab.gallery && !tab.page);
  if (!remembered.length) return states;
  const next = { ...states };
  for (const tab of remembered) {
    const viewState = lastingViewState(tab.viewState!);
    if (Object.values(viewState).some(Boolean)) next[tab.file.path] = { viewState, closedAt };
  }
  const paths = Object.keys(next);
  if (paths.length <= CLOSED_VIEW_STATE_LIMIT) return next;
  const kept = paths.sort((a, b) => next[b].closedAt - next[a].closedAt).slice(0, CLOSED_VIEW_STATE_LIMIT);
  return Object.fromEntries(kept.map((path) => [path, next[path]]));
}

/** Saved data is read defensively: a malformed entry is dropped, never fatal to the workspace. */
export function readClosedViewStates(value: unknown): ClosedViewStates {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, entry]) => {
    const item = entry as { viewState?: unknown; closedAt?: unknown } | null;
    return !!item && typeof item === "object" && !!item.viewState && typeof item.viewState === "object" && Number.isFinite(item.closedAt);
  })) as ClosedViewStates;
}

/** Follows a moved file or folder (`from` → `to`). */
export function remapClosedViewStates(states: ClosedViewStates, remap: (path: string) => string): ClosedViewStates {
  let changed = false;
  const next: ClosedViewStates = {};
  for (const [path, entry] of Object.entries(states)) {
    const moved = remap(path);
    if (moved !== path) changed = true;
    next[moved] = entry;
  }
  return changed ? next : states;
}

export const withinPath = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);

export function workspaceIncludesPath(scope: WorkspaceScope, path: string) {
  if (scope.includedPaths?.some((parent) => withinPath(path, parent))) return true;
  const selected = scope.paths.some((parent) => withinPath(path, parent));
  return scope.mode === "all" || (scope.mode === "include" ? selected : !selected);
}

/**
 * Whether a file change alters any saved workspace's scope, view or paths.
 * Saving text to a file already inside the active workspace (or with no
 * workspace active) changes none of these, so it does not need to flush
 * mounted viewers, re-render the library or rewrite `.libera-workspaces.json`.
 */
export function workspaceFileChangeAffectsLibrary(
  library: WorkspaceLibrary,
  workspaceId: string | null,
  change: WorkspaceFileChange,
): boolean {
  const moves = change.moved ? (Array.isArray(change.moved) ? change.moved : [change.moved]) : [];
  if (moves.length || change.removed?.length) return true;
  if (!workspaceId) return false;
  const active = library.workspaces.find((workspace) => workspace.id === workspaceId);
  if (!active) return false;
  if (change.notebookGroup) return true;
  return (change.paths ?? []).some((path) => !workspaceIncludesPath(active.scope, path));
}

// Keep exceptions narrow: creating a file in an excluded folder must not reveal
// the folder's other contents or change how future files are filtered.
export function trackWorkspaceFileChange(library: WorkspaceLibrary, workspaceId: string | null, change: WorkspaceFileChange): WorkspaceLibrary {
  const moves = change.moved ? (Array.isArray(change.moved) ? change.moved : [change.moved]) : [];
  const next = moves.length ? remapWorkspacePathsMany(library, moves, change.rewrite) : library;
  const additions = change.paths ?? [];
  const keep = (path: string) => !change.removed?.some((parent) => withinPath(path, parent));
  return { ...next, updatedAt: Math.max(Date.now(), next.updatedAt + 1), workspaces: next.workspaces.map((workspace) => {
    let scope = { ...workspace.scope, paths: workspace.scope.paths.filter(keep),
      ...(workspace.scope.includedPaths ? { includedPaths: workspace.scope.includedPaths.filter(keep) } : {}) };
    if (workspace.id === workspaceId) {
      for (const path of additions) {
        if (workspaceIncludesPath(scope, path)) continue;
        if (scope.mode === "include") scope = { ...scope, paths: [...scope.paths.filter((item) => !withinPath(item, path)), path] };
        else scope = { ...scope, includedPaths: [...(scope.includedPaths ?? []).filter((item) => !withinPath(item, path)), path] };
      }
    }
    let view = workspace.view;
    if (view?.starredFilePaths && change.removed?.length) view = { ...view, starredFilePaths: view.starredFilePaths.filter(keep) };
    if (view && (change.removed?.length || (workspace.id === workspaceId && change.notebookGroup))) {
      view = { ...view, notebookGroupIds: Object.fromEntries(Object.entries(view.notebookGroupIds).filter(([name]) => keep(name))),
        notebookViewOptions: { ...view.notebookViewOptions, hiddenNotebookNames: view.notebookViewOptions.hiddenNotebookNames.filter(keep) } };
      if (workspace.id === workspaceId && change.notebookGroup) {
        view.notebookGroupIds[change.notebookGroup.notebook] = change.notebookGroup.groupId;
      }
    }
    return { ...workspace, scope, ...(view ? { view } : {}) };
  }) };
}

export function filterWorkspaceTree(tree: LiberaTree, scope?: WorkspaceScope, view?: WorkspaceView): LiberaTree {
  tree = applyWorkspaceView(tree, view);
  if (!scope) return tree;
  function filter(nodes: LiberaTreeNode[]): LiberaTreeNode[] {
    return nodes.flatMap((node): LiberaTreeNode[] => {
      if (node.kind === "file") return workspaceIncludesPath(scope!, node.path) ? [node] : [];
      const children = filter(node.children);
      return children.length || workspaceIncludesPath(scope!, node.path) ? [{ ...node, children }] : [];
    });
  }
  const notebooks = tree.notebooks.flatMap((notebook) => {
    const children = filter(notebook.children);
    return children.length || workspaceIncludesPath(scope, notebook.path) ? [{ ...notebook, children }] : [];
  });
  const groups = new Set(notebooks.map((notebook) => notebook.groupId));
  return {
    ...tree,
    notebookGroups: view ? tree.notebookGroups : tree.notebookGroups.filter((group) => groups.has(group.id)),
    // Workspace selection is authoritative, independent of library view preferences.
    notebookViewOptions: view ? tree.notebookViewOptions : { ...tree.notebookViewOptions, hiddenGroupIds: [], hiddenNotebookNames: [] },
    notebooks,
  };
}

export function captureWorkspaceSession(session: WorkspaceSession, readDraft: (tab: OpenTab) => string): WorkspaceSession {
  return { ...session, tabs: session.tabs.map((tab) => {
    const draft = readDraft(tab);
    return { ...tab, draft, status: draft === tab.saved ? "clean" : "dirty", error: undefined };
  }) };
}

export function saveWorkspaceSession(library: WorkspaceLibrary, session: WorkspaceSession): WorkspaceLibrary {
  return {
    ...library, updatedAt: Math.max(Date.now(), library.updatedAt + 1),
    librarySession: library.activeWorkspaceId ? library.librarySession : session,
    workspaces: library.workspaces.map((workspace) => workspace.id === library.activeWorkspaceId ? { ...workspace, session } : workspace),
  };
}

// Validate persisted data at both boundaries. Invalid data must never silently replace a library.
export function parseWorkspaceLibrary(value: unknown): WorkspaceLibrary {
  const library = value as WorkspaceLibrary;
  const strings = (values: unknown): values is string[] => Array.isArray(values) && values.every((v) => typeof v === "string");
  function validView(view: WorkspaceView | undefined) {
    if (view === undefined) return true; // Older snapshots inherit library settings once on load.
    return view && /^(name|createdAt|updatedAt|interactedAt):(asc|desc)$/.test(view.sidebarSort) &&
      ["updated", "name"].includes(view.fileSort) && ["list", "grid"].includes(view.fileView) &&
      Array.isArray(view.notebookGroups) && view.notebookGroups.every((group) => group && typeof group.id === "string" && group.id.length > 0 && typeof group.title === "string" && group.title.trim().length > 0 && typeof group.description === "string" && typeof group.createdAt === "string" && typeof group.updatedAt === "string") &&
      new Set(view.notebookGroups.map((group) => group.id)).size === view.notebookGroups.length &&
      view.notebookGroupIds && typeof view.notebookGroupIds === "object" && !Array.isArray(view.notebookGroupIds) && Object.values(view.notebookGroupIds).every((id) => id === null || view.notebookGroups.some((group) => group.id === id)) &&
      view.notebookViewOptions && strings(view.notebookViewOptions.hiddenGroupIds) && strings(view.notebookViewOptions.hiddenNotebookNames) && typeof view.notebookViewOptions.showArchive === "boolean" && (view.notebookViewOptions.showFileDetails === undefined || typeof view.notebookViewOptions.showFileDetails === "boolean") &&
      (view.starredFilePaths === undefined || strings(view.starredFilePaths));
  }
  function validSession(session: WorkspaceSession) {
    return session && typeof session.activeTabId === "string" && typeof session.selectedNotebookName === "string" && strings(session.expandedPaths) && Array.isArray(session.tabs) && session.tabs.every((tab) =>
      tab && typeof tab.id === "string" && typeof tab.draft === "string" && typeof tab.saved === "string" && tab.file && typeof tab.file.path === "string" && typeof tab.file.name === "string" && typeof tab.file.notebook === "string" && ["markdown", "latex", "text", "pdf", "image", "audio", "page"].includes(tab.file.fileType) &&
      (tab.gallery === undefined || (Boolean(tab.gallery) && typeof tab.gallery.photoId === "string")));
  }
  if (!library || library.version !== 1 || !Number.isFinite(library.updatedAt) || !Array.isArray(library.workspaces) ||
    !(library.activeWorkspaceId === null || typeof library.activeWorkspaceId === "string") ||
    !(library.librarySession === null || validSession(library.librarySession)) ||
    !library.workspaces.every((workspace) => workspace && typeof workspace.id === "string" && workspace.id.length > 0 && typeof workspace.name === "string" && workspace.name.trim().length > 0 && workspace.name.length <= 100 && /^#[0-9a-f]{6}$/i.test(workspace.color) && (workspace.lastUsedAt === undefined || Number.isFinite(workspace.lastUsedAt)) && workspace.scope && ["all", "include", "exclude"].includes(workspace.scope.mode) && strings(workspace.scope.paths) && (workspace.scope.includedPaths === undefined || strings(workspace.scope.includedPaths)) && validSession(workspace.session) && validView(workspace.view)) ||
    new Set(library.workspaces.map((workspace) => workspace.id)).size !== library.workspaces.length ||
    (library.activeWorkspaceId !== null && !library.workspaces.some((workspace) => workspace.id === library.activeWorkspaceId))) {
    throw new Error("Workspace data is invalid. Your saved workspaces have not been replaced.");
  }
  return library;
}

export function remapWorkspacePaths(library: WorkspaceLibrary, from: string, to: string): WorkspaceLibrary {
  return remapWorkspacePathsMany(library, [{ from, to }]);
}

/**
 * The file record after its text was rewritten: the byte size of the text, and a
 * local file identity (created + size) that follows the size. Shared ids keep theirs.
 */
function afterTextRewrite(tab: OpenTab, saved: string): OpenTab["file"] {
  if (!["markdown", "latex", "text"].includes(tab.file.fileType)) return tab.file;
  const size = new TextEncoder().encode(saved).length;
  return { ...tab.file, size, ...(tab.file.fileId?.startsWith("local:") ? { fileId: localFileIdentity({ createdAt: tab.file.createdAt, size }) } : {}) };
}

/** A tab's rewritten text and the record that goes with it; a conflict that now equals the baseline is gone. */
function rewriteTab(tab: OpenTab, path: string, rewrite: (path: string, text: string) => string): OpenTab {
  const saved = rewrite(path, tab.saved);
  const draft = rewrite(path, tab.draft);
  const conflictText = tab.diskConflict?.text;
  const conflict = typeof conflictText === "string" ? rewrite(path, conflictText) : conflictText;
  if (saved === tab.saved && draft === tab.draft && conflict === conflictText) return tab;
  const { diskConflict: previous, ...rest } = tab;
  return { ...rest, saved, draft, file: saved === tab.saved ? tab.file : afterTextRewrite(tab, saved),
    ...(previous && conflict !== saved ? { diskConflict: { text: conflict ?? null } } : {}) };
}

/** One tab per id: of tabs landing on one path, a tab with unsaved work wins, then the first. */
function dedupeTabs(tabs: OpenTab[]): OpenTab[] {
  const chosen = new Map<string, OpenTab>();
  for (const tab of tabs) {
    const other = chosen.get(tab.id);
    if (!other || (other.draft === other.saved && tab.draft !== tab.saved)) chosen.set(tab.id, tab);
  }
  return tabs.filter((tab) => chosen.get(tab.id) === tab);
}

/**
 * Many moves in one pass over the library: an exact path's move wins, else the longest moved folder holding it.
 * A move that names a `fileId` leaves a saved tab alone when that tab is known to be another file at `from`,
 * judged for each saved workspace's own tabs (the other workspaces still follow the move).
 */
export function remapWorkspacePathsMany(library: WorkspaceLibrary, moves: { from: string; to: string; fileId?: string }[], rewrite?: (path: string, text: string) => string): WorkspaceLibrary {
  const exact = new Map(moves.map((move) => [move.from, move.to]));
  const identities = new Map(moves.flatMap((move) => move.fileId ? [[move.from, move.fileId] as const] : []));
  const otherFile = (tab: OpenTab) => {
    const id = identities.get(tab.file.path);
    return id !== undefined && tab.file.fileId !== undefined && tab.file.fileId !== id;
  };
  const folders = [...moves].sort((a, b) => b.from.length - a.from.length);
  const remap = (value: string) => {
    const direct = exact.get(value);
    if (direct !== undefined) return direct;
    const folder = folders.find((move) => withinPath(value, move.from));
    return folder ? `${folder.to}${value.slice(folder.from.length)}` : value;
  };
  const session = (value: WorkspaceSession): WorkspaceSession => {
    const stays = new Set(value.tabs.filter((tab) => !tab.gallery && !tab.page && otherFile(tab)).map((tab) => tab.id));
    const remapTabId = (id: string) => stays.has(id) ? id : remap(id);
    return {
      ...value, activeTabId: remapTabId(value.activeTabId), selectedNotebookName: remap(value.selectedNotebookName),
      expandedPaths: value.expandedPaths.map(remap),
      ...(value.canvasLayout ? { canvasLayout: mapCanvasLayoutTabIds(value.canvasLayout, remapTabId) } : {}),
      ...(value.closedViewStates ? { closedViewStates: remapClosedViewStates(readClosedViewStates(value.closedViewStates), remap) } : {}),
      tabs: dedupeTabs(value.tabs.map((tab) => {
        if (tab.gallery || tab.page) return tab; // Gallery photos and app pages live outside notebooks.
        const path = otherFile(tab) ? tab.file.path : remap(tab.file.path);
        // A file that stayed may have had its text rewritten too (links that followed a move).
        if (path === tab.file.path) return rewrite ? rewriteTab(tab, path, rewrite) : tab;
        const text = rewrite ? rewriteTab(tab, path, rewrite) : tab;
        return { ...text, id: remap(tab.id), file: { ...text.file, path, name: path.split("/").at(-1)!, notebook: path.split("/")[0] }, rawUrl: `/api/files/raw/${path.split("/").map(encodeURIComponent).join("/")}` };
      })),
    };
  };
  return { ...library, updatedAt: Math.max(Date.now(), library.updatedAt + 1), librarySession: library.librarySession ? session(library.librarySession) : null,
    workspaces: library.workspaces.map((workspace) => ({ ...workspace,
      ...(workspace.view ? { view: { ...workspace.view,
        notebookGroupIds: Object.fromEntries(Object.entries(workspace.view.notebookGroupIds).map(([name, id]) => [remap(name), id])),
        notebookViewOptions: { ...workspace.view.notebookViewOptions, hiddenNotebookNames: workspace.view.notebookViewOptions.hiddenNotebookNames.map(remap) },
        ...(workspace.view.starredFilePaths ? { starredFilePaths: workspace.view.starredFilePaths.map(remap) } : {}),
      } } : {}), scope: { ...workspace.scope, paths: workspace.scope.paths.map(remap), ...(workspace.scope.includedPaths ? { includedPaths: workspace.scope.includedPaths.map(remap) } : {}) }, session: session(workspace.session) })) };
}
