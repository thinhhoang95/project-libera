import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { LiberaFileNode } from "../../src/lib/types";

// A cross-notebook drop, and the Move menu's equivalent, hand the migration the identity of the files the screen
// showed (not just their paths), and Save all replaces the identity of the files it saved with the save's own
// result. Fetch is mocked.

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
  localFileIdentity: typeof import("../../src/lib/storage/file-identity").localFileIdentity;
  expectedFileIdsOf: typeof import("../../src/components/libera/notebook-migration-dialog").expectedFileIdsOf;
  adoptSavedFileIds: typeof import("../../src/components/libera/notebook-migration-dialog").adoptSavedFileIds;
};
before(async () => {
  const [workspace, client, api, workspaces, identity, dialog] = await Promise.all([
    import("../../src/components/libera/use-libera-workspace"),
    import("react-dom/client"),
    import("../../src/components/libera/api-client"),
    import("../../src/lib/workspaces"),
    import("../../src/lib/storage/file-identity"),
    import("../../src/components/libera/notebook-migration-dialog"),
  ]);
  m = {
    useLiberaWorkspace: workspace.useLiberaWorkspace, createRoot: client.createRoot, emptyTree: api.emptyTree, emptyWorkspaceLibrary: workspaces.emptyWorkspaceLibrary,
    localFileIdentity: identity.localFileIdentity, expectedFileIdsOf: dialog.expectedFileIdsOf, adoptSavedFileIds: dialog.adoptSavedFileIds,
  };
});

const NOW = "2026-10-18T00:00:00.000Z";

function fileNode(path: string, size = 10, withId = true): LiberaFileNode {
  const node: LiberaFileNode = { kind: "file", fileType: "markdown", path, notebook: path.split("/")[0], name: path.split("/").at(-1)!, createdAt: NOW, updatedAt: NOW, size };
  return withId ? { ...node, fileId: m.localFileIdentity({ createdAt: NOW, size }) } : node;
}

type Workspace = ReturnType<typeof m.useLiberaWorkspace>["workspace"];

async function mountWorkspace(savedSize: number) {
  window.localStorage.clear();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.startsWith("/api/files?path=")) return Response.json({ file: fileNode(new URL(url, "http://localhost").searchParams.get("path")!), content: "text\n" });
    // The save's result: the file as it is after the write, with its new size.
    if (url === "/api/files" && method === "PATCH") return Response.json({ file: fileNode((JSON.parse(String(init?.body)) as { path: string }).path, savedSize), content: "typed\n" });
    if (url.startsWith("/api/workspaces")) return Response.json(method === "PUT" ? { saved: true } : m.emptyWorkspaceLibrary());
    return Response.json({ ...m.emptyTree(), root: "/test/identity" });
  }) as typeof fetch;
  let workspace!: Workspace;
  function Harness() { workspace = m.useLiberaWorkspace(true).workspace; return null; }
  const root = m.createRoot(document.getElementById("root")!);
  await act(async () => { root.render(createElement(Harness)); });
  return {
    get workspace() { return workspace; },
    async cleanup() {
      await act(async () => { root.unmount(); });
      globalThis.fetch = originalFetch;
    },
  };
}

test("a drop or a Move to another notebook presets the identity of every selected file", async () => {
  const harness = await mountWorkspace(10);
  try {
    const a = fileNode("Alpha/a.md", 11);
    const b = fileNode("Alpha/b.md", 22);
    await act(async () => { await harness.workspace.moveFileToFolder(a, "Beta/in"); });
    assert.deepEqual(harness.workspace.migrationPreset, { paths: ["Alpha/a.md"], destination: "Beta", folder: "in", flat: true, fileIds: { "Alpha/a.md": a.fileId! } });
    await act(async () => { harness.workspace.closeMigrationDialog(); });
    await act(async () => { await harness.workspace.moveFilesToFolder([a, b], "Beta"); });
    assert.deepEqual(harness.workspace.migrationPreset?.fileIds, { "Alpha/a.md": a.fileId!, "Alpha/b.md": b.fileId! });
    assert.notEqual(a.fileId, b.fileId);
    await act(async () => { harness.workspace.closeMigrationDialog(); });
    // A file without a known identity is sent by path alone, as before.
    await act(async () => { await harness.workspace.moveFilesToFolder([a, fileNode("Alpha/c.md", 5, false)], "Beta"); });
    assert.deepEqual(harness.workspace.migrationPreset?.fileIds, { "Alpha/a.md": a.fileId! });
    await act(async () => { harness.workspace.closeMigrationDialog(); });
    await act(async () => { await harness.workspace.moveFileToFolder(fileNode("Alpha/d.md", 5, false), "Beta"); });
    assert.equal(harness.workspace.migrationPreset?.fileIds, undefined);
  } finally { await harness.cleanup(); }
});

test("Save all hands back the identity from the save's result, so a re-preview is told from path reuse", async () => {
  const harness = await mountWorkspace(77);
  try {
    await act(async () => { await harness.workspace.openFile(fileNode("Alpha/a.md")); });
    await act(async () => { harness.workspace.setActiveDraft("typed\n"); });
    let ids: Record<string, string> = {};
    await act(async () => { ids = await harness.workspace.saveTabsBeforeMigration(["Alpha/a.md"]); });
    assert.deepEqual(ids, { "Alpha/a.md": m.localFileIdentity({ createdAt: NOW, size: 77 }) });
    assert.notEqual(ids["Alpha/a.md"], fileNode("Alpha/a.md").fileId);
  } finally { await harness.cleanup(); }
});

test("the request carries the identities, and an adopted save replaces only the files it saved", () => {
  assert.deepEqual(m.expectedFileIdsOf({}), {});
  assert.deepEqual(m.expectedFileIdsOf({ "A/x.md": "local:1" }), { expectedFileIds: { "A/x.md": "local:1" } });
  const current = { "A/x.md": "local:old-x", "A/y.md": "local:old-y" };
  assert.deepEqual(m.adoptSavedFileIds(current, { "A/x.md": "local:saved-x" }), { "A/x.md": "local:saved-x", "A/y.md": "local:old-y" });
  assert.deepEqual(m.adoptSavedFileIds(current, undefined), current);
  assert.deepEqual(m.adoptSavedFileIds(current, { "A/x.md": 5 }), current);
  assert.deepEqual(current, { "A/x.md": "local:old-x", "A/y.md": "local:old-y" }, "the earlier map is not changed");
});
