import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { OpenTab } from "../../src/components/libera/types";
import type { ChromeTab } from "../../src/components/libera/tab-chrome";

type MenuInput = Parameters<NonNullable<Window["liberaMenu"]>["popup"]>[0];
type MenuItem = MenuInput["items"][number];

test("file actions use one native menu between comments and the AI panel", async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
    pretendToBeVisual: true,
    url: "http://localhost",
  });

  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node"] as const) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    });
  }

  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  });

  const tab = {
    id: "draft-1",
    file: {
      kind: "file",
      name: "Draft.md",
      path: "Notes/Draft.md",
      notebook: "Notes",
      fileType: "markdown",
      createdAt: "2026-09-15T00:00:00.000Z",
      updatedAt: "2026-09-15T00:00:00.000Z",
      size: 7,
    },
    draft: "# Draft",
    saved: "",
    status: "dirty",
  } satisfies OpenTab;
  let menuAction: string | null = "editor-source";
  let capturedMenu: MenuInput | null = null;
  let editorMode = "";
  let latexMode = "";
  let saved = 0;
  let addedToChat: ChromeTab | null = null;
  const pdfDownloads: string[] = [];

  window.liberaPlatform = { glass: false, isElectron: true, platform: "darwin" };
  window.liberaMenu = {
    popup: async (menu) => {
      capturedMenu = menu;
      return menuAction;
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({
      schemaVersion: 1,
      id: "review-1",
      key: tab.file.path,
      revision: 0,
      snapshot: tab.draft,
      enabled: false,
      threads: [],
      undo: [],
    });

  const { createRoot } = await import("react-dom/client");
  const { MarkdownReviewProvider } = await import(
    "../../src/components/libera/markdown-review-context"
  );
  const { TabStrip } = await import("../../src/components/libera/tab-strip");
  const root = createRoot(document.getElementById("root")!);
  const tabStripProps: Parameters<typeof TabStrip>[0] = {
    activeTab: tab,
    activeTabId: tab.id,
    chatOpen: false,
    markdownEditorMode: "visual",
    notebookColors: {},
    tabs: [tab],
    onActivateTab: () => undefined,
    onAddToAiChat: (selectedTab) => { addedToChat = selectedTab; },
    onCloseOtherTabs: () => undefined,
    onCloseTab: () => undefined,
    onCreateUntitled: () => undefined,
    onCreateUntitledText: () => undefined,
    onDeleteFile: async () => undefined,
    onDownloadAnnotatedPdf: async (selectedTab) => { pdfDownloads.push(`annotated:${selectedTab.file.name}`); },
    onDownloadFile: (file) => { pdfDownloads.push(`original:${file.name}`); },
    readTabDraft: (tabId) => tabId === tab.id ? tab.draft : undefined,
    onDownloadMarkdownPdf: async () => undefined,
    onDuplicateMarkdown: () => undefined,
    onMarkdownEditorModeChange: (mode) => {
      editorMode = mode;
    },
    latexEditorMode: "source",
    onLatexEditorModeChange: (mode) => {
      latexMode = mode;
    },
    onMoveFile: async () => undefined,
    onRenameFile: async () => undefined,
    onSave: async () => {
      saved += 1;
    },
    onSwapTabs: () => undefined,
    onToggleChat: () => undefined,
  };
  const tabStrip = createElement(TabStrip, tabStripProps);

  try {
    await act(async () => {
      root.render(
        createElement(
          MarkdownReviewProvider,
          ({
            activeTab: tab,
            applyDraft: () => true,
            getDraft: () => tab.draft,
            openChat: () => undefined,
            openComments: () => undefined,
            recoverDraft: () => undefined,
          } as unknown as Parameters<typeof MarkdownReviewProvider>[0]),
          tabStrip,
        ),
      );
    });

    const commentButton = document.querySelector<HTMLButtonElement>('[aria-label="Review mode"]');
    const menuButton = document.querySelector<HTMLButtonElement>('[aria-label="File actions"]');
    const aiButton = document.querySelector<HTMLButtonElement>('[aria-label="Toggle document chat"]');
    assert.ok(commentButton);
    assert.ok(menuButton);
    assert.ok(aiButton);
    assert.ok(commentButton.compareDocumentPosition(menuButton) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(menuButton.compareDocumentPosition(aiButton) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.equal(document.querySelector('[aria-label="Save"]'), null);
    assert.equal(document.querySelector('[aria-label="Download"]'), null);
    assert.equal(document.querySelector('[aria-label="Rename"]'), null);
    assert.equal(document.querySelector('[aria-label="Move"]'), null);
    assert.equal(document.querySelector('[aria-label="Delete"]'), null);

    await act(async () => menuButton.click());
    assert.equal(editorMode, "source");
    assert.ok(capturedMenu);
    const items = (capturedMenu as MenuInput | null)!.items;
    const editorItem = items.find(
      (item): item is Exclude<MenuItem, { type: "separator" }> =>
        item.type !== "separator" && item.id === "editor-mode",
    );
    const downloadItem = items.find(
      (item): item is Exclude<MenuItem, { type: "separator" }> =>
        item.type !== "separator" && item.id === "download",
    );
    assert.deepEqual(
      editorItem?.submenu?.map((item) => (item.type === "separator" ? "separator" : [item.id, item.checked])),
      [
        ["editor-visual", true],
        ["editor-source", false],
      ],
    );
    assert.deepEqual(
      downloadItem?.submenu?.map((item) => (item.type === "separator" ? "separator" : item.id)),
      ["download-markdown", "download-pdf"],
    );

    menuAction = "add-to-ai-chat";
    await act(async () => {
      document.querySelector('[aria-label="Open Draft.md"]')?.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, button: 2 }));
    });
    assert.ok((capturedMenu as MenuInput | null)?.items.some((item) => item.type !== "separator" && item.id === "add-to-ai-chat"));
    assert.equal(addedToChat, tab);

    const copiedPaths: string[] = [];
    window.liberaClipboard = {
      copyItemPath: async (path: string, mode: string) => { copiedPaths.push(`${mode}:${path}`); },
    } as unknown as Window["liberaClipboard"];
    for (const action of ["copy-relative-path", "copy-absolute-path"]) {
      menuAction = action;
      await act(async () => {
        document.querySelector('[aria-label="Open Draft.md"]')?.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, button: 2 }));
      });
    }
    assert.deepEqual(copiedPaths, ["relative:Notes/Draft.md", "absolute:Notes/Draft.md"]);

    // The ⋯ menu, which the macOS File menu lists too, has the same two items.
    copiedPaths.length = 0;
    for (const action of ["copy-relative-path", "copy-absolute-path"]) {
      menuAction = action;
      await act(async () => menuButton.click());
    }
    assert.deepEqual(copiedPaths, ["relative:Notes/Draft.md", "absolute:Notes/Draft.md"]);

    menuAction = "save";
    await act(async () => menuButton.click());
    assert.equal(saved, 1);

    const pdfTab = {
      ...tab,
      id: "paper",
      file: { ...tab.file, name: "Paper.pdf", path: "Notes/Paper.pdf", fileType: "pdf" as const },
      status: "clean" as const,
    } satisfies OpenTab;
    await act(async () => root.render(createElement(TabStrip, { ...tabStripProps, activeTab: pdfTab, activeTabId: pdfTab.id, tabs: [pdfTab] })));
    const pdfMenuButton = document.querySelector<HTMLButtonElement>('[aria-label="File actions"]')!;
    for (const action of ["download-pdf-annotated", "download-original"]) {
      menuAction = action;
      await act(async () => pdfMenuButton.click());
    }
    const pdfDownload = (capturedMenu as MenuInput | null)!.items.find(
      (item): item is Exclude<MenuItem, { type: "separator" }> => item.type !== "separator" && item.id === "download",
    );
    assert.deepEqual(
      pdfDownload?.submenu?.map((item) => (item.type === "separator" ? "separator" : [item.id, item.label])),
      [["download-pdf-annotated", "PDF with Annotations"], ["download-original", "Original PDF"]],
    );
    assert.deepEqual(pdfDownloads, ["annotated:Paper.pdf", "original:Paper.pdf"]);

    // A .tex file chooses Visual or Source from the same menu (the toolbar has no switch).
    const texTab = {
      ...tab,
      id: "paper-tex",
      file: { ...tab.file, name: "paper.tex", path: "Notes/paper.tex", fileType: "latex" as const },
    } satisfies OpenTab;
    await act(async () => root.render(createElement(TabStrip, { ...tabStripProps, activeTab: texTab, activeTabId: texTab.id, tabs: [texTab] })));
    menuAction = "latex-editor-visual";
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="File actions"]')!.click());
    assert.equal(latexMode, "visual");
    assert.equal(editorMode, "source", "the Markdown mode is not touched");
    const latexEditorItem = (capturedMenu as MenuInput | null)!.items.find(
      (item): item is Exclude<MenuItem, { type: "separator" }> => item.type !== "separator" && item.id === "latex-editor-mode",
    );
    assert.deepEqual(
      latexEditorItem?.submenu?.map((item) => (item.type === "separator" ? "separator" : [item.id, item.checked])),
      [["latex-editor-visual", false], ["latex-editor-source", true]],
    );

    // A .bib file has no Visual mode.
    const bibTab = { ...texTab, id: "refs", file: { ...texTab.file, name: "refs.bib", path: "Notes/refs.bib" } } satisfies OpenTab;
    await act(async () => root.render(createElement(TabStrip, { ...tabStripProps, activeTab: bibTab, activeTabId: bibTab.id, tabs: [bibTab] })));
    menuAction = null;
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="File actions"]')!.click());
    assert.ok(!(capturedMenu as MenuInput | null)!.items.some((item) => item.type !== "separator" && item.id === "latex-editor-mode"));
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
  }
});
