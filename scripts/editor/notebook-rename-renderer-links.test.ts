import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { LiberaFileNode, LiberaLinkRewrites, LiberaMoveStep, LiberaNotebookNode, LiberaTree } from "../../src/lib/types";
import type { WorkspaceLibrary } from "../../src/lib/workspaces";

// The workspace side of a notebook rename (renameNotebook returns the tree and, when notes elsewhere wrote the
// old address, `links` and `unfinished`): the notes open in other notebooks (saved text and unsaved drafts) and
// the saved workspaces get the same rewrite the server wrote, and the notice says what did not finish. Fetch is mocked.

const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", { url: "http://localhost", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "CustomEvent", "Node", "Element"] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "BroadcastChannel", { value: undefined, configurable: true });
after(() => dom.window.close());

let m: {
  useLiberaWorkspace: typeof import("../../src/components/libera/use-libera-workspace").useLiberaWorkspace;
  createRoot: typeof import("react-dom/client").createRoot;
  emptyTree: typeof import("../../src/components/libera/api-client").emptyTree;
  emptyWorkspaceLibrary: typeof import("../../src/lib/workspaces").emptyWorkspaceLibrary;
  emptyWorkspaceSession: typeof import("../../src/lib/workspaces").emptyWorkspaceSession;
};
before(async () => {
  const [workspace, client, api, workspaces] = await Promise.all([
    import("../../src/components/libera/use-libera-workspace"),
    import("react-dom/client"),
    import("../../src/components/libera/api-client"),
    import("../../src/lib/workspaces"),
  ]);
  m = { useLiberaWorkspace: workspace.useLiberaWorkspace, createRoot: client.createRoot, emptyTree: api.emptyTree, emptyWorkspaceLibrary: workspaces.emptyWorkspaceLibrary, emptyWorkspaceSession: workspaces.emptyWorkspaceSession };
});

const NOW = "2026-10-18T00:00:00.000Z";
const OLD_TEXT = "See [paper](../Old/paper.md).\n";
const NEW_TEXT = "See [paper](../New/paper.md).\n";

function fileNode(path: string): LiberaFileNode {
  return { kind: "file", fileType: "markdown", path, notebook: path.split("/")[0], name: path.split("/").at(-1)!, createdAt: NOW, updatedAt: NOW, size: 10 };
}

const notebookNode = (name: string): LiberaNotebookNode => ({ kind: "notebook", name, path: name, createdAt: NOW, updatedAt: NOW, color: "#336699", emoji: "N", groupId: null, children: [] });

const links: LiberaLinkRewrites = { rewritten: [{ path: "Other/note.md", rewrite: { link: { "../Old/paper.md": "../New/paper.md" } } }], skipped: [], unchecked: [] };

type Workspace = ReturnType<typeof m.useLiberaWorkspace>["workspace"];

async function mountWorkspace(library: WorkspaceLibrary, renamed: Partial<LiberaTree> & { links?: LiberaLinkRewrites; unfinished?: LiberaMoveStep[] }) {
  // The workspace recovery journal of an earlier test must not be restored into this one.
  window.localStorage.clear();
  const originalFetch = globalThis.fetch;
  const puts: WorkspaceLibrary[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/files?path=")) {
      const path = new URL(url, "http://localhost").searchParams.get("path")!;
      return Response.json({ file: fileNode(path), content: OLD_TEXT });
    }
    if (url === "/api/notebooks" && method === "PATCH") return Response.json({ ...m.emptyTree(), root: "/test/rename", ...renamed });
    if (url.startsWith("/api/workspaces")) {
      if (method === "PUT") { puts.push(JSON.parse(String(init?.body)) as WorkspaceLibrary); return Response.json({ saved: true }); }
      return Response.json(library);
    }
    return Response.json({ ...m.emptyTree(), root: "/test/rename" });
  }) as typeof fetch;
  let workspace!: Workspace;
  function Harness() { workspace = m.useLiberaWorkspace(true).workspace; return null; }
  const root = m.createRoot(document.getElementById("root")!);
  await act(async () => { root.render(createElement(Harness)); });
  return {
    get workspace() { return workspace; },
    puts,
    async cleanup() {
      await act(async () => { root.unmount(); });
      globalThis.fetch = originalFetch;
    },
  };
}

async function rename(harness: Awaited<ReturnType<typeof mountWorkspace>>, from: string, to: string) {
  await act(async () => { harness.workspace.openEditNotebookDialog(notebookNode(from)); });
  await act(async () => { await harness.workspace.submitNotebookDialog({ name: to, color: "#336699", emoji: "N", groupId: "" }); });
}

const savedWorkspaceLibrary = (): WorkspaceLibrary => ({
  ...m.emptyWorkspaceLibrary(),
  workspaces: [{
    id: "w1", name: "Reading", color: "#336699", scope: { mode: "all", paths: [] },
    session: { ...m.emptyWorkspaceSession(), tabs: [{ id: "Other/note.md", file: fileNode("Other/note.md"), draft: `${OLD_TEXT}Typed.\n`, saved: OLD_TEXT, status: "dirty" }], activeTabId: "Other/note.md" },
  }],
});

test("a notebook rename's link rewrite reaches a dirty note of another notebook and the saved workspaces, and unfinished steps are reported", async () => {
  const harness = await mountWorkspace(savedWorkspaceLibrary(), { links, unfinished: [{ step: "links", status: "failed", message: "Image addresses did not follow: Third/x.md: busy" }] });
  try {
    await act(async () => { await harness.workspace.openFile(fileNode("Other/note.md")); });
    await act(async () => { harness.workspace.setActiveDraft(`${OLD_TEXT}Typed meanwhile.\n`); });
    assert.equal(harness.workspace.tabs.find((tab) => tab.id === "Other/note.md")?.status, "dirty");

    await rename(harness, "Old", "New");

    const note = harness.workspace.tabs.find((tab) => tab.id === "Other/note.md");
    assert.equal(note?.saved, NEW_TEXT, "the save baseline is the text the server wrote");
    assert.equal(note?.draft, `${NEW_TEXT}Typed meanwhile.\n`, "the unsaved draft follows, and keeps its edit");
    assert.equal(harness.workspace.readOpenTabDraft("Other/note.md"), `${NEW_TEXT}Typed meanwhile.\n`);
    assert.equal(note?.status, "dirty");

    const written = harness.puts.at(-1)?.workspaces[0].session.tabs[0];
    assert.equal(written?.saved, NEW_TEXT, "a saved workspace's saved text follows");
    assert.equal(written?.draft, `${NEW_TEXT}Typed.\n`, "and its unsaved draft");

    assert.equal(harness.workspace.referenceMoveNotice?.tone, "warning");
    assert.match(harness.workspace.referenceMoveNotice?.text ?? "", /Updated links in 1 note/);
    assert.match(harness.workspace.referenceMoveNotice?.text ?? "", /did not follow: links/);
  } finally { await harness.cleanup(); }
});

test("a notebook rename without link changes shows no notice and leaves other notes alone", async () => {
  const harness = await mountWorkspace(m.emptyWorkspaceLibrary(), {});
  try {
    await act(async () => { await harness.workspace.openFile(fileNode("Other/note.md")); });
    await rename(harness, "Old", "New");
    assert.equal(harness.workspace.tabs.find((tab) => tab.id === "Other/note.md")?.saved, OLD_TEXT);
    assert.equal(harness.workspace.referenceMoveNotice, null);
  } finally { await harness.cleanup(); }
});
