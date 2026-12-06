"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslations } from "next-intl";
import { captureCanvasViewState } from "./canvas-view-state";
import { apiRequest, encodeFilePath } from "./api-client";
import type { OpenTab } from "./types";
import { refreshGallery } from "./gallery-store";
import { getSharedDocRegistry } from "@/lib/collab/client/registry";
import { isGalleryTab, restoreGalleryTab } from "./gallery-tabs";
import { createPageTab, isPageKind, isPageTab } from "./page-tabs";
import type { LiberaFileNode, LiberaFilePayload, LiberaTree, LiberaTreeNode } from "@/lib/types";
import {
  applyWorkspaceView, createWorkspaceView, captureWorkspaceSession, emptyWorkspaceLibrary, emptyWorkspaceSession,
  filterWorkspaceTree, parseWorkspaceLibrary, remapWorkspacePaths, saveWorkspaceSession, trackWorkspaceFileChange,
  createWorkspaceStructureTokenizer, workspaceFileChangeAffectsLibrary,
  type SavedWorkspace, type WorkspaceLibrary, type WorkspaceSession, type WorkspaceFileChange, type WorkspaceView,
} from "@/lib/workspaces";

import { readSidebarSortToken } from "./sidebar-sort-preference";
import { readNotebookFileSort, readNotebookFileView } from "./notebook-home-preferences";
import { registerStateFlusher, stateRequestKeepalive } from "./deferred-save";

/** Tab and layout changes reach the synced workspace file at most this often; closing saves sooner. */
const STRUCTURE_SAVE_DELAY_MS = 60_000;
const WORKSPACE_TOKEN_PREFIX = '{"version":1,"updatedAt":0,';

function serializeWorkspaceLibrary(next: WorkspaceLibrary) {
  const token = JSON.stringify({
    version: next.version,
    updatedAt: 0,
    activeWorkspaceId: next.activeWorkspaceId,
    workspaces: next.workspaces,
    librarySession: next.librarySession,
  });
  const body = next.updatedAt === 0
    ? token
    : token.startsWith(WORKSPACE_TOKEN_PREFIX)
      ? `{"version":1,"updatedAt":${next.updatedAt},${token.slice(WORKSPACE_TOKEN_PREFIX.length)}`
      : JSON.stringify(next);
  return { body, token };
}

type Options = {
  authenticated: boolean;
  tree: LiberaTree;
  refreshTree: () => Promise<LiberaTree>;
  session: WorkspaceSession;
  readDraft: (tab: OpenTab) => string;
  /** Known shared documents: restored without disk content (the host owns their disk copy; the live text replaces it). */
  isSharedPath?: (path: string) => boolean;
  applySession: (session: WorkspaceSession) => void;
  onError: (message: string) => void;
};

export function useSavedWorkspaces(options: Options) {
  const t = useTranslations("useSavedWorkspaces");
  // The messages are read from callbacks, effects and timers that outlive a render: always the latest translator.
  const tRef = useRef(t);
  useLayoutEffect(() => { tRef.current = t; });
  const [library, setLibrary] = useState(emptyWorkspaceLibrary);
  const [ready, setReady] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const current = useRef(options);
  const libraryRef = useRef(library);
  const locked = useRef(false);
  const readyRef = useRef(false);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const rememberTask = useRef<Promise<unknown>>(Promise.resolve());
  const rememberAttempt = useRef(0);
  const lastSaved = useRef("");
  const lastJournal = useRef("");
  const lastStructure = useRef<string | null>(null);
  // One tokenizer for the render-time token and the one taken in persist(), which are compared.
  const [structureToken] = useState(createWorkspaceStructureTokenizer);
  const structureSaveTimer = useRef<number | undefined>(undefined);
  const pendingSnapshot = useRef<WorkspaceLibrary | null>(null);
  const epoch = useRef(0);
  const fileChanges = useRef(new Set<Promise<unknown>>());
  useLayoutEffect(() => { current.current = options; });

  const journalKey = `libera:workspaces:v1:${options.tree.root}`;
  // Keyed by the library root, which notebooks and linked folders share.
  const workspacesUrl = `/api/workspaces?root=${encodeURIComponent(options.tree.root)}`;
  function publish(next: WorkspaceLibrary) {
    libraryRef.current = next;
    setLibrary(next);
  }
  function initialView() {
    return { ...createWorkspaceView(current.current.tree), sidebarSort: readSidebarSortToken(), fileSort: readNotebookFileSort(), fileView: readNotebookFileView() };
  }
  function snapshot() {
    // Read mounted viewers before taking the snapshot, including their pending
    // throttled scroll/selection updates and the editor's final keystroke.
    flushSync(captureCanvasViewState);
    return saveWorkspaceSession(libraryRef.current, captureWorkspaceSession(current.current.session, current.current.readDraft));
  }
  function journal(next: WorkspaceLibrary, closing = false, serialized = serializeWorkspaceLibrary(next)) {
    const { body, token } = serialized;
    if (closing && window.liberaWorkspaces) {
      const result = window.liberaWorkspaces.checkpoint(body, current.current.tree.root);
      if (!result.saved) throw new Error(result.error ?? tRef.current("saveBeforeClosingError"));
    }
    if (token === lastJournal.current) return;
    if (window.liberaWorkspaces?.remember) {
      const attemptId = ++rememberAttempt.current;
      const previousJournal = lastJournal.current;
      lastJournal.current = token;
      const handleResult = (result: { saved: boolean; error?: string }) => {
        if (!result.saved) {
          if (rememberAttempt.current === attemptId) lastJournal.current = previousJournal;
          current.current.onError(result.error ?? tRef.current("saveRecoveryError"));
        }
      };
      const write = window.liberaWorkspaces.remember(body, current.current.tree.root);
      if (write && typeof (write as Promise<unknown>).then === "function") {
        const pending = (write as Promise<{ saved: boolean; error?: string }>).then(handleResult, (error: unknown) => {
          if (rememberAttempt.current === attemptId) lastJournal.current = previousJournal;
          current.current.onError(error instanceof Error ? error.message : tRef.current("saveRecoveryError"));
        });
        rememberTask.current = pending;
        return;
      }
      handleResult(write as { saved: boolean; error?: string });
      return;
    }
    try { window.localStorage.setItem(journalKey, body); lastJournal.current = token; }
    catch { current.current.onError(tRef.current("recoveryStorageFullError")); }
  }
  function cancelStructureSave() {
    window.clearTimeout(structureSaveTimer.current);
    structureSaveTimer.current = undefined;
  }
  function persist(next: WorkspaceLibrary, serialized = serializeWorkspaceLibrary(next)) {
    // Every save carries the whole session, including any change still waiting.
    cancelStructureSave();
    const structure = structureToken(current.current.session);
    pendingSnapshot.current = next;
    journal(next, false, serialized);
    const { body } = serialized;
    const url = workspacesUrl;
    const token = `${url}:${serialized.token}`;
    const task = queue.current.catch(() => undefined).then(async () => {
      if (token !== lastSaved.current) {
        await apiRequest(url, { method: "PUT", body, keepalive: stateRequestKeepalive(body) });
        lastSaved.current = token;
      }
      lastStructure.current = structure;
    });
    queue.current = task;
    return task;
  }
  async function restore(session: WorkspaceSession, tree: LiberaTree) {
    const files = new Map<string, LiberaFileNode>();
    function collect(nodes: LiberaTreeNode[]) {
      for (const node of nodes) {
        if (node.kind === "folder") collect(node.children);
        else files.set(node.path, node);
      }
    }
    tree.notebooks.forEach((notebook) => collect(notebook.children));
    const gallery = session.tabs.some(isGalleryTab) ? await refreshGallery() : null;
    const restored = await Promise.all(session.tabs.map(async (tab): Promise<OpenTab | null> => {
      if (isGalleryTab(tab)) return restoreGalleryTab(tab, gallery);
      if (isPageTab(tab)) return isPageKind(tab.page.kind) ? { ...createPageTab(tab.page.kind), viewState: tab.viewState } : null;
      if (tab.untitled || tab.standaloneSaveId) return { ...tab, status: tab.draft === tab.saved ? "clean" : "dirty" };
      if (!files.has(tab.file.path)) {
        // Recover unsaved text even if its original file was removed outside Libera.
        return tab.draft !== tab.saved ? { ...tab, untitled: true, status: "dirty" } : null;
      }
      const payload = await apiRequest<LiberaFilePayload>(`/api/files?path=${encodeURIComponent(tab.file.path)}`);
      if (current.current.isSharedPath?.(tab.file.path)) {
        return { ...tab, file: payload.file, draft: "", saved: "", status: "clean", rawUrl: payload.rawUrl ?? `/api/files/raw/${encodeFilePath(tab.file.path)}` };
      }
      const draft = tab.draft === tab.saved ? payload.content ?? "" : tab.draft;
      const saved = payload.content ?? "";
      return { ...tab, file: payload.file, draft, saved, status: draft === saved ? "clean" : "dirty", rawUrl: payload.rawUrl ?? `/api/files/raw/${encodeFilePath(tab.file.path)}` };
    }));
    const tabs = restored.filter((tab): tab is OpenTab => tab !== null);
    return { ...session, tabs, activeTabId: session.activeTabId === "" ? "" : tabs.some((tab) => tab.id === session.activeTabId) ? session.activeTabId : tabs[0]?.id ?? "" };
  }

  useEffect(() => {
    if (!options.authenticated) {
      locked.current = false;
      readyRef.current = false;
      return;
    }
    if (!options.tree.root) return;
    let cancelled = false;
    readyRef.current = false;
    lastSaved.current = lastJournal.current = "";
    lastStructure.current = null;
    locked.current = true;
    async function load() {
      setReady(false);
      try {
        let next = parseWorkspaceLibrary(await apiRequest(workspacesUrl));
        const recoveries: string[] = [];
        try {
          const recovery = await window.liberaWorkspaces?.readRecovery?.(options.tree.root);
          if (recovery) recoveries.push(recovery);
        } catch { /* Keep the valid disk copy if local recovery is unavailable. */ }
        try { const recovery = window.localStorage.getItem(journalKey); if (recovery) recoveries.push(recovery); }
        catch { /* Disk persistence remains available. */ }
        for (const recovery of recoveries) {
          try {
            const local = parseWorkspaceLibrary(JSON.parse(recovery));
            if (local.updatedAt > next.updatedAt) next = local;
          } catch { /* Keep the valid disk copy when the recovery journal is malformed. */ }
        }
        next = { ...next, workspaces: next.workspaces.map((workspace) => workspace.view ? workspace : { ...workspace, view: initialView() }) };
        const session = next.workspaces.find((workspace) => workspace.id === next.activeWorkspaceId)?.session ?? next.librarySession;
        const restored = session ? await restore(session, current.current.tree) : null;
        if (cancelled) return;
        publish(next);
        if (restored) current.current.applySession(restored);
        readyRef.current = true;
        locked.current = false;
        setReady(true);
        setLoadError("");
      } catch (error) {
        if (cancelled) return;
        locked.current = false;
        setLoadError(error instanceof Error ? error.message : tRef.current("loadWorkspacesError"));
      }
    }
    void load();
    return () => { cancelled = true; readyRef.current = false; };
    // The tree may refresh while editing; restore only on login or data-root changes.
  }, [options.authenticated, options.tree.root, journalKey, workspacesUrl, attempt]);

  useEffect(() => {
    if (!ready || !options.authenticated) return;
    // Text last journaled per tab (draft, saved). Strings compare by reference first,
    // so checking an unchanged tab costs nothing: no flush, no stringify.
    let journaled = new Map<string, { draft: string; saved: string }>();
    // Whether the user pressed a key, clicked or scrolled since the last journal. Scroll
    // position and selection are not part of recoverableChanged(), so an idle visible
    // window has nothing new to capture and skips the snapshot.
    let input = false;
    const markInput = () => { input = true; };
    const inputEvents = ["keydown", "pointerdown", "wheel"] as const;
    for (const type of inputEvents) window.addEventListener(type, markInput, { capture: true, passive: true });
    function recoverLocally() {
      if (locked.current || !readyRef.current) return;
      input = false;
      const next = snapshot();
      libraryRef.current = next;
      journal(next);
      journaled = new Map(localTabs().map((tab) => [tab.id, { draft: current.current.readDraft(tab), saved: tab.saved }]));
    }
    // A shared tab's text is kept by the collaboration host at every edit: a collaborator
    // typing must not mean a full journal every tick in a hidden window.
    function localTabs() {
      const registry = getSharedDocRegistry();
      return current.current.session.tabs.filter((tab) => !registry.isSharedTab(tab.id));
    }
    function recoverableChanged() {
      const { readDraft } = current.current;
      const tabs = localTabs();
      if (tabs.length !== journaled.size) return true;
      return tabs.some((tab) => {
        const last = journaled.get(tab.id);
        return !last || last.saved !== tab.saved || last.draft !== readDraft(tab);
      });
    }
    // This journal lives in Electron's userData (Chromium storage on the web),
    // outside the synced notebook directory and stable across desktop ports.
    // Capture live editor readers too, at a bounded cadence instead of per scroll.
    // A hidden window has no typing, but a draft can still change (AI formatting
    // finishing, a collaborator's edit). Journal once as it is hidden, then on each
    // tick only when a tab's text or the set of tabs changed: the full snapshot
    // flushes every viewer and stringifies every tab's text.
    const interval = window.setInterval(() => {
      if (input || recoverableChanged()) recoverLocally();
    }, 30_000);
    function onVisibility() {
      if (document.visibilityState === "hidden") recoverLocally();
    }
    document.addEventListener("visibilitychange", onVisibility);
    function onLeave() {
      if (!readyRef.current) return;
      const next = locked.current ? pendingSnapshot.current : snapshot();
      if (!next) return;
      const serialized = serializeWorkspaceLibrary(next);
      try { journal(next, true, serialized); }
      catch (error) { current.current.onError(error instanceof Error ? error.message : tRef.current("saveWorkspaceError")); throw error; }
      if (!window.liberaWorkspaces) return persist(next, serialized);
      // Electron's recovery file is sufficient even after the server stops, so
      // a waiting save may fail here. Without one, leave the synced file alone.
      const pendingSync = structureSaveTimer.current !== undefined
        ? persist(next, serialized).catch(() => undefined)
        : queue.current.catch(() => undefined);
      return Promise.all([pendingSync, rememberTask.current.catch(() => undefined)]).then(() => undefined);
    }
    const unregister = registerStateFlusher(onLeave, true);
    return () => {
      window.clearInterval(interval);
      for (const type of inputEvents) window.removeEventListener(type, markInput, true);
      document.removeEventListener("visibilitychange", onVisibility);
      unregister();
      cancelStructureSave();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, options.authenticated, journalKey]);

  const structure = useMemo(() => structureToken(options.session), [structureToken, options.session]);
  useEffect(() => {
    if (!ready || !options.authenticated) return;
    if (lastStructure.current === null) { lastStructure.current = structure; return; }
    if (lastStructure.current === structure || structureSaveTimer.current !== undefined) return;
    structureSaveTimer.current = window.setTimeout(() => {
      structureSaveTimer.current = undefined;
      if (locked.current || !readyRef.current) return;
      const next = snapshot();
      libraryRef.current = next;
      void persist(next).catch((error: Error) => {
        current.current.onError(tRef.current("saveWorkspaceFailedError", { message: error.message }));
      });
    }, STRUCTURE_SAVE_DELAY_MS);
    // Later changes join this wait rather than restart it, so steady tab
    // switching cannot postpone the save; it captures the latest state when it fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, options.authenticated, structure, journalKey]);

  async function commit(change: (library: WorkspaceLibrary) => WorkspaceLibrary, switchTo?: string | null) {
    if (locked.current || !readyRef.current) throw new Error(tRef.current("workspaceLoadingError"));
    locked.current = true;
    setSwitching(true);
    epoch.current += 1;
    try {
      // Finish changes owned by the outgoing workspace before saving/switching it.
      await Promise.allSettled([...fileChanges.current]);
      const previous = snapshot();
      await persist(previous);
      let next = change(previous);
      let restored: WorkspaceSession | undefined;
      if (switchTo !== undefined && switchTo !== previous.activeWorkspaceId) {
        next = { ...next, activeWorkspaceId: switchTo, workspaces: next.workspaces.map((workspace) => workspace.id === switchTo ? { ...workspace, lastUsedAt: Date.now() } : workspace) };
        const session = next.workspaces.find((workspace) => workspace.id === switchTo)?.session ?? next.librarySession ?? emptyWorkspaceSession();
        restored = await restore(session, await current.current.refreshTree());
      }
      next = { ...next, updatedAt: Math.max(Date.now(), previous.updatedAt + 1) };
      await persist(next);
      publish(next);
      if (restored) current.current.applySession(restored);
    } catch (error) {
      current.current.onError(error instanceof Error ? error.message : tRef.current("updateWorkspaceError"));
      throw error;
    } finally {
      locked.current = false;
      setSwitching(false);
      applyRemoteChanges();
    }
  }

  useEffect(() => {
    function blockShortcuts(event: KeyboardEvent) {
      if (!locked.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    window.addEventListener("keydown", blockShortcuts, true);
    return () => window.removeEventListener("keydown", blockShortcuts, true);
  }, []);

  const remoteChanges = useRef<WorkspaceFileChange[]>([]);
  function applyRemoteChanges() {
    if (locked.current || !readyRef.current || !remoteChanges.current.length) return;
    const changes = remoteChanges.current;
    remoteChanges.current = [];
    let next = snapshot();
    for (const change of changes) next = trackWorkspaceFileChange(next, next.activeWorkspaceId, change);
    publish(next);
  }
  function followRemoteChange(change: WorkspaceFileChange) {
    remoteChanges.current.push(change);
    applyRemoteChanges();
  }
  const activeWorkspace = library.workspaces.find((workspace) => workspace.id === library.activeWorkspaceId);
  const organizedTree = useMemo(() => applyWorkspaceView(options.tree, activeWorkspace?.view), [options.tree, activeWorkspace?.view]);
  const visibleTree = useMemo(() => filterWorkspaceTree(options.tree, activeWorkspace?.scope, activeWorkspace?.view), [options.tree, activeWorkspace?.scope, activeWorkspace?.view]);
  function updateView(change: (view: WorkspaceView) => WorkspaceView) {
    if (locked.current || !readyRef.current) throw new Error(tRef.current("workspaceLoadingError"));
    const workspaceId = libraryRef.current.activeWorkspaceId;
    if (!workspaceId) throw new Error(tRef.current("noActiveWorkspaceError"));
    const previous = snapshot();
    const next = { ...previous, workspaces: previous.workspaces.map((workspace) => workspace.id === workspaceId ? { ...workspace, view: change(workspace.view ?? initialView()) } : workspace) };
    publish(next);
    // Keep failed writes in the recovery journal and let normal checkpoints retry.
    const task = persist(next).then(() => undefined).catch((error: Error) => {
      lastSaved.current = "";
      current.current.onError(tRef.current("saveSettingsError", { message: error.message }));
    });
    fileChanges.current.add(task);
    void task.finally(() => fileChanges.current.delete(task));
    return task;
  }
  // Views of the workspace take it as a context value; reading the latest
  // updateView through a ref keeps that value from changing on every render.
  const latestUpdateView = useRef(updateView);
  useLayoutEffect(() => { latestUpdateView.current = updateView; });
  const stableUpdateView = useCallback((change: (view: WorkspaceView) => WorkspaceView) => latestUpdateView.current(change), []);
  return {
    workspaces: library.workspaces, activeWorkspace, ready, switching, loadError, epoch,
    retry: () => setAttempt((value) => value + 1),
    visibleTree, organizedTree, updateView: stableUpdateView,
    organizeTree: (tree: LiberaTree) => applyWorkspaceView(tree, libraryRef.current.workspaces.find((workspace) => workspace.id === libraryRef.current.activeWorkspaceId)?.view),
    // `onPersistFailed`: for a caller that must not treat the change as durable (a migration acknowledging its journal) when the write failed.
    runFileChange: async <T,>(operation: () => Promise<T>, describe: (result: T) => WorkspaceFileChange, onPersistFailed?: (error: Error) => void): Promise<T> => {
      if (locked.current || !readyRef.current) throw new Error(tRef.current("workspaceLoadingError"));
      const workspaceId = libraryRef.current.activeWorkspaceId;
      const task = (async () => {
        const result = await operation();
        const change = describe(result);
        // Plain saves to a file already in the active workspace (or library mode)
        // alter no workspace scope or view; skip the synchronous viewer flush and
        // full workspace serialization on the save hot path.
        if (!workspaceFileChangeAffectsLibrary(libraryRef.current, workspaceId, change)) return result;
        const next = trackWorkspaceFileChange(snapshot(), workspaceId, change);
        publish(next);
        // A disk-write failure must not turn a successful file operation into a
        // retry that creates a duplicate. Keep the journal and retry checkpoints.
        await persist(next).catch((error: Error) => {
          lastSaved.current = "";
          current.current.onError(tRef.current("fileChangedNotSavedError", { message: error.message }));
          onPersistFailed?.(error);
        });
        return result;
      })();
      fileChanges.current.add(task);
      try { return await task; }
      finally { fileChanges.current.delete(task); }
    },
    /**
     * The moves saved workspaces follow. A saved tab known to be another file than the one that moved
     * stays where it is, judged in each saved workspace separately (remapWorkspacePathsMany reads `fileId`):
     * one workspace holding another file at `from` no longer drops the move for the others.
     */
    movesForSavedWorkspaces: <M extends { from: string; fileId?: string }>(moves: M[]): M[] => moves,
    /**
     * A file change another window already wrote to the saved workspaces: this window's copy follows in
     * memory only, so two windows never both PUT it (the originating window's write is the one). While a
     * workspace switch or load is running it waits and is applied when that ends.
     */
    followRemoteChange,
    switchWorkspace: (id: string | null) => commit((value) => value, id),
    saveWorkspace: (workspace: Omit<SavedWorkspace, "session">) => {
      const exists = libraryRef.current.workspaces.some((item) => item.id === workspace.id);
      return commit((value) => ({ ...value, workspaces: exists
        ? value.workspaces.map((item) => item.id === workspace.id ? { ...item, ...workspace } : item)
        : [...value.workspaces, { ...workspace, view: initialView(), session: emptyWorkspaceSession() }] }), exists ? undefined : workspace.id);
    },
    deleteWorkspace: (id: string) => commit((value) => ({ ...value, workspaces: value.workspaces.filter((item) => item.id !== id) }), libraryRef.current.activeWorkspaceId === id ? null : undefined),
    remapPaths: (from: string, to: string) => {
      if (!readyRef.current || from === to) return;
      const next = remapWorkspacePaths(snapshot(), from, to);
      publish(next);
      void persist(next).catch((error: Error) => current.current.onError(error.message));
    },
    // Expiry cannot use the authenticated API. Capture mounted editors before
    // the sign-in screen replaces them, using the existing recovery journal.
    checkpointLocally: () => {
      if (!readyRef.current) return;
      const next = locked.current ? pendingSnapshot.current : snapshot();
      if (next) { libraryRef.current = next; journal(next); }
    },
    checkpoint: async () => { if (readyRef.current) await persist(snapshot()); },
  };
}
