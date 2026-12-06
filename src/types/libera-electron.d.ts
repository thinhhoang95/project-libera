type LiberaMarkdownPdfExportInput = {
  content: string;
  documentPath: string;
  fileName: string;
  /** "slides" prints a Markdown Slides deck, one slide per page. */
  kind?: "document" | "slides";
  title?: string;
  /** Whether the note is in a shared notebook: the export window cannot tell, so embedded pages stay gated for "shared". */
  trust?: "local" | "shared";
};

type LiberaMarkdownPdfExportResult = {
  canceled: boolean;
  filePath?: string;
};

type LiberaMarkdownPdfRenderInput = {
  content: string;
  documentPath?: string;
  kind?: "document" | "slides";
  title?: string;
};

type LiberaNativeMenuItem =
  | {
      submenu?: LiberaNativeMenuItem[];
      checked?: boolean;
      enabled?: boolean;
      id: string;
      label: string;
      type?: "normal" | "checkbox" | "radio";
    }
  | {
      type: "separator";
    };

type LiberaNativeMenuInput = {
  items: LiberaNativeMenuItem[];
  x?: number;
  y?: number;
};

declare global {
  type LiberaDirectoryCommand =
    | { type: "open-directory"; path: string }
    | { type: "open-file"; path: string }
    | { type: "close-directory"; name: string }
    | { type: "clear-recent" };

  type LiberaUpdaterStatus =
    | "unsupported"
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "downloaded"
    | "up-to-date"
    | "error";

  type LiberaUpdaterState = {
    status: LiberaUpdaterStatus;
    currentVersion: string;
    availableVersion?: string;
    error?: string;
    hasUnsavedDocuments?: boolean;
    manual?: boolean;
    percent?: number;
  };

  interface Window {
    liberaPersistence?: { onFlush: (listener: () => Promise<void>) => () => void };
    liberaWorkspaces?: {
      checkpoint: (body: string, root: string) => { saved: boolean; error?: string };
      remember?: (body: string, root: string) => { saved: boolean; error?: string } | Promise<{ saved: boolean; error?: string }>;
      readRecovery?: (root: string) => Promise<string | null>;
    };
    liberaDirectory?: {
      chooseFolder: () => Promise<string | null>;
      chooseFile: () => Promise<string | null>;
      notifyChanged: () => Promise<void>;
      onCommand: (listener: (command: LiberaDirectoryCommand) => void) => () => void;
    };
    liberaReferences?: {
      /** An existing .bib file, or (mode "create") the path for a new one. Null when canceled. */
      chooseBibFile: (mode: "open" | "create") => Promise<string | null>;
      /** Show a tethered .bib file (absolute path) in Finder or Explorer. */
      revealBibFile: (filePath: string) => Promise<boolean>;
    };
    liberaPlatform?: {
      isElectron: boolean;
      platform: string;
      glass: boolean;
    };
    liberaExport?: {
      saveMarkdownFile: (input: { content: string; fileName: string; saveId?: string; textFile?: boolean }) => Promise<{ canceled: boolean; saveId?: string; fileName?: string }>;
      /** A Save dialog for any text export (transcripts as Markdown, text or subtitles). */
      saveTextFile?: (input: { content: string; fileName: string; filterName: string; extensions: string[] }) => Promise<{ canceled: boolean; fileName?: string }>;
      exportMarkdownPdf: (
        input: LiberaMarkdownPdfExportInput,
      ) => Promise<LiberaMarkdownPdfExportResult>;
    };
    liberaMenu?: {
      popup: (input: LiberaNativeMenuInput) => Promise<string | null>;
    };
    /** macOS only: the menu bar's document and app menus (app-menu.ts). */
    liberaAppMenu?: {
      update: (menus: Record<"file" | "format" | "insert" | "references" | "gallery" | "photo" | "view" | "tab" | "ai", LiberaNativeMenuItem[]>) => void;
      onSelect: (listener: (id: string) => void) => () => void;
    };
    liberaFileExplorer?: {
      revealNotebook: (notebook: string) => Promise<void>;
      revealItem: (relativePath: string) => Promise<void>;
    };
    liberaSearch?: {
      /** Show the search index file in Finder or Explorer; false when it does not exist. */
      revealIndex: (filePath: string) => Promise<boolean>;
      /** Choose an existing index file and save it in Preferences; "" when canceled. */
      useExistingIndex: () => Promise<string>;
    };
    /** The users who share this computer; each has their own preferences and library. */
    liberaProfiles?: {
      list: () => Promise<{ activeProfileId: string; profiles: Array<{ id: string; name: string }> }>;
      /** Restarts the app with the other user's settings; switched is false for the running user. */
      switchTo: (id: string) => Promise<{ switched: boolean }>;
      /** Remembers the running user as the one the next normal start opens. */
      signedIn: () => Promise<void>;
      signedOut: () => Promise<void>;
    };
    liberaPreferences?: {
      /** Open Preferences at a section, e.g. "search". */
      open: (section?: string) => Promise<void>;
      /** Preferences asked the workspace to open an app page, e.g. "spending" from Preferences → AI. */
      onOpenPage?: (listener: (page: string) => void) => () => void;
    };
    liberaClipboard?: {
      copyItemPath: (
        relativePath: string,
        mode: "relative" | "absolute",
      ) => Promise<void>;
    };
    liberaWindow?: {
      close: () => Promise<void>;
      minimize: () => Promise<void>;
      toggleMaximize: () => Promise<void>;
      setButtonsVisible: (visible: boolean) => Promise<void>;
      setTheme: (theme: "light" | "dark" | "system") => Promise<void>;
      listUserFonts?: () => Promise<string[]>;
      getUserFontFaces?: (families: string[]) => Promise<Array<{ family: string; weight: string; style: string; url: string; fullName: string }>>;
      onThemeChanged: (listener: (theme: "light" | "dark" | "system") => void) => () => void;
      onEditorThemesChanged?: (listener: (themes: import("../../electron/editor-themes.cjs").ResolvedEditorThemes) => void) => () => void;
      onNotebookIllustrationsChanged?: (listener: (library: import("../../electron/notebook-illustrations.cjs").NotebookIllustrationLibrary) => void) => () => void;
    };
    liberaUpdater?: {
      getState: () => Promise<LiberaUpdaterState>;
      check: () => Promise<LiberaUpdaterState>;
      restartAndInstall: () => Promise<void>;
      setDirtyDocumentCount: (count: number) => Promise<void>;
      onStateChanged: (listener: (state: LiberaUpdaterState) => void) => () => void;
    };
    liberaMarkdownPdfExport?: {
      render: (input: LiberaMarkdownPdfRenderInput) => Promise<void>;
    };
  }
}

export {};
