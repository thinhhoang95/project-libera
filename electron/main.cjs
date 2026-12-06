const { embedFrameNavigationAllowed, embedPopupAction } = require("./html-embed-policy.cjs");
const { normalizeMathMarkers,DEFAULT_INLINE_MATH_MARKERS, DEFAULT_BLOCK_MATH_MARKERS } = require("./math-markers.cjs");
const { normalizeMarkdownHeadingColor, normalizeMarkdownHeadingPalette, normalizeMarkdownBoldLeadIns } = require("./markdown-accents.cjs");
const { BUILT_IN_EDITOR_THEMES, normalizeEditorThemes, resolveEditorThemes, createEditorThemesFile, parseEditorThemesFile } = require("./editor-themes.cjs");
const { BUILT_IN_ILLUSTRATION_SETS, normalizeNotebookIllustrations, resolveNotebookIllustrations } = require("./notebook-illustrations.cjs");
const { illustrationExists, illustrationFilePath, saveNotebookIllustrations } = require("./notebook-illustration-store.cjs");
const {
  app,
  BrowserWindow,
  WebContentsView,
  Menu,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  session,
  shell,
} = require("electron");
const { createHash, randomBytes, scryptSync, timingSafeEqual } = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { normalizeAiPreferences, aiPreferencesEnvironment, aiPreferencesNeedingRestart } = require("./ai-preferences.cjs");
const { listLocalLlmModels, testLocalLlm } = require("./local-llms.cjs");
const { normalizeQuickPrompts, validateQuickPrompts } = require("./quick-prompts.cjs");
const { normalizeLatexSnippets } = require("./latex-snippets.cjs");
const { publishPowerState } = require("./power-state.cjs");
const { INDEX_FILE_NAME, MODEL_FOLDERS, defaultModelsDirectory, defaultSearchIndexFile, normalizeSearchPreferences } = require("./search-preferences.cjs");
const { normalizeTranscriptionPreferences } = require("./transcription-preferences.cjs");
const { inspectKokoroFolder, normalizeTtsPreferences } = require("./tts-preferences.cjs");
const { inspectDetectionFolder, normalizeDetectionPreferences } = require("./detection-preferences.cjs");
const {
  createPreferencesBackup,
  encryptPreferencesBackup,
  isEncryptedPreferencesBackup,
  readPreferencesBackup,
} = require("./preferences-io.cjs");
const { attachUserFontProtocol, createUserFonts, registerUserFontScheme } = require("./user-fonts.cjs");
const { createUpdaterService } = require("./updater.cjs");
const { createPreferencesOverlay } = require("./preferences-overlay.cjs");
const { OPENROUTER_SPEECH_MODELS_URL, OPENROUTER_TRANSCRIPTION_MODELS_URL, createOpenRouterModelCatalog } = require("./openrouter-models.cjs");
const { clearLoginCookie } = require("./login-cookies.cjs");
const {
  writeWorkspaceRecovery,
  writeWorkspaceRecoveryAsync,
  flushWorkspaceRecovery,
  localWorkspaceRecoveryRoot,
} = require("./workspace-recovery.cjs");
const { requestStateFlush } = require("./state-flush.cjs");
const {
  contextStateRoot,
  findLinkedFolder,
  readDirectoryModeState,
} = require("./directory-mode.cjs");
const { maintainWindowsBackdrop } = require("./windows-backdrop.cjs");
const {
  waitForServer,
  stopProcessTree,
  resolveNextServerLaunch,
  sendServerEnvUpdate,
  writeSafeStreamLine,
  createServerOutputCollector,
} = require("./server-lifecycle.cjs");
const { createCollabHost } = require("./collab-host.cjs");
const i18n = require("./i18n.cjs");

/** A string for the main process in the interface language: messages/*.json, namespace electron.main. */
function tm(key, values) {
  return i18n.t(`electron.main.${key}`, values);
}

/** The Local LLMs test and model-list messages (electron/local-llms.cjs) in the interface language. */
function localLlmMessage(key, values) {
  return i18n.t(`electron.localLlms.${key}`, values);
}
const {
  DEFAULT_PROFILE_ID,
  MAX_PROFILES,
  addProfile,
  assertOutsideUserData,
  chooseNextProfile,
  createProfileQueue,
  effectiveIndexFile,
  findStorageConflict,
  isProfileConfigComplete,
  moveProfileAside,
  profileConfigPath,
  profileRoot,
  profileSessionPartition,
  readProfiles,
  recordSignIn,
  removeProfile,
  renameProfile,
  resolveStartupProfile,
  validateNewProfile,
  verifyProfileSession,
  writeProfiles,
} = require("./profiles.cjs");

const CONFIG_FILE_NAME = "libera-electron-config.json";
const MARKDOWN_EXPORT_READY_TIMEOUT_MS = 15_000;
const APP_DISPLAY_NAME = "Libera Editor";
/** The app's name before it became Libera Editor, which named its data folder. */
const LEGACY_USER_DATA_FOLDER = "Libera for Vy Tran";
const ADMIN_USER = "admin";
const MARKDOWN_ASSETS_DIR = "_assets";
const THEME_PREFERENCES = new Set(["light", "dark", "system"]);
// Interface languages; keep in step with LOCALES in src/lib/i18n/locales.ts. "en-XA" is the development pseudo-locale.
const INTERFACE_LOCALES = new Set(["en", "fr", "vi", "zh"]);
const NATIVE_MENU_ITEM_TYPES = new Set(["normal", "checkbox", "radio"]);
const MAX_NATIVE_MENU_ITEMS = 64;
const MAX_NATIVE_MENU_ID_LENGTH = 128;
const MAX_NATIVE_MENU_LABEL_LENGTH = 128;
const DEFAULT_OPENROUTER_MODEL = "openai/gpt-6-luna";
const DEFAULT_MARKDOWN_EDITOR_FONT_FAMILY = "system-monospace";
const DEFAULT_WYSIWYG_EDITOR_FONT_FAMILY = "system-sans";
const DEFAULT_RENDERED_MARKDOWN_FONT_FAMILY = "system-sans";
const MAX_MARKDOWN_EDITOR_FONT_FAMILY_LENGTH = 256;
const DEFAULT_MARKDOWN_BASE_FONT_SIZE = 16;
const DEFAULT_MARKDOWN_BASE_LINE_HEIGHT = 1.75;
const MAX_MARKDOWN_BASE_FONT_SIZE = 32;
const MAX_MARKDOWN_BASE_LINE_HEIGHT = 2.4;
const MIN_MARKDOWN_BASE_FONT_SIZE = 10;
const MIN_MARKDOWN_BASE_LINE_HEIGHT = 1.1;

function applyApplicationIdentity() {
  app.setName(APP_DISPLAY_NAME);
  process.title = APP_DISPLAY_NAME;
  app.setAboutPanelOptions({ applicationName: APP_DISPLAY_NAME });
}

applyApplicationIdentity();

// Electron names the data folder after the app. An install from before the
// rename keeps its folder, which holds its config, password and users.
const legacyUserData = path.join(app.getPath("appData"), LEGACY_USER_DATA_FOLDER);
if (fs.existsSync(legacyUserData)) app.setPath("userData", legacyUserData);

let activeSetupPromise = null;
let activeSetupWindow = null;
let openRouterModelCatalog = null;
let openRouterTranscriptionModelCatalog = null;
let openRouterSpeechModelCatalog = null;
let nextProcess = null;
let disposePowerState = null;
let mainWindow = null;
let nextServerUrl = "";
let isQuitting = false;
let rendererStateReady = false;
const statefulContents = new Set();
const childWindows = new Set();
// Pop-outs that show part of their opener's page (the detached AI panel): an
// about:blank window the opener renders into, so its menus come over the
// opener's IPC. Maps each to the window that opened it.
const DETACHED_PANEL_FRAME_NAMES = new Set(["libera-chat-window"]);
const detachedPanelWindows = new Map();
let startupInProgress = true;
let quitRequested = false;
let shutdownPromise = null;
let shutdownComplete = false;
const queueProfileMutation = createProfileQueue();
let profileSignedIn = false;
let profileAuthVersion = 0;
let runningSessionSecret = "";
let pendingProfileSwitch = null;
const updaterService = createUpdaterService({
  getMainWindow: () => mainWindow,
  onBeforeInstall: prepareToQuit,
});
// The instance lock also protects profiles when collaboration is off.
const collabHost = createCollabHost({
  getMainWindow: () => mainWindow,
  getUserData: () => getProfileUserData(),
  isTrustedFrame: (frame) => Boolean(nextServerUrl) && isSameOrigin(frame.url, nextServerUrl) &&
    BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.webContents.session === getProfileSession() && window.webContents.mainFrame === frame.top),
  onUpdateRequired: () => void updaterService.check(),
  onHostUrlChanged: (url) => { sendServerEnvUpdate(nextProcess, "LIBERA_COLLAB_HOST_URL", url); },
});
const hasInstanceLock = collabHost.claimSingleInstance();
if (!hasInstanceLock) app.quit();

function getAppRoot() {
  return app.getAppPath();
}

let runningProfileId = null;
let startupProfileError = null;

function readProfileConfig(id) {
  try {
    const config = JSON.parse(fs.readFileSync(profileConfigPath(app.getPath("userData"), id, CONFIG_FILE_NAME), "utf8"));
    return config && typeof config === "object" && !Array.isArray(config) ? config : {};
  } catch {
    return {};
  }
}

function readProfileState() {
  return readProfiles(app.getPath("userData"), normalizeYourName(readProfileConfig(DEFAULT_PROFILE_ID).yourName), CONFIG_FILE_NAME);
}

/** The profile this run of the app serves. It is fixed at startup: switching users restarts the app. */
function getRunningProfileId() {
  if (runningProfileId) return runningProfileId;
  const original = readProfileState();
  const startup = resolveStartupProfile(original, (id) => isProfileConfigComplete(readProfileConfig(id)));
  runningProfileId = startup.profileId;
  startupProfileError = startup.failedProfile;
  if (startup.changed) {
    void queueProfileMutation(() => {
      const state = readProfileState();
      if (state.nextProfileId === original.nextProfileId && state.lastSignedInProfileId === original.lastSignedInProfileId) {
        writeProfiles(app.getPath("userData"), { ...state, nextProfileId: null, lastSignedInProfileId: startup.state.lastSignedInProfileId });
      }
    }).catch((error) => { console.error(`Could not save the user choice: ${error.message}`); });
  }
  return runningProfileId;
}

// Windows per-user fonts that Chromium's font list misses (electron/user-fonts.cjs).
const userFonts = createUserFonts();
if (process.platform === "win32") registerUserFontScheme(protocol);

function getProfileSession() {
  const partition = profileSessionPartition(getRunningProfileId());
  const profileSession = partition ? session.fromPartition(partition) : session.defaultSession;
  if (process.platform === "win32") attachUserFontProtocol(profileSession, userFonts);
  return profileSession;
}

/** Plays the role of userData for the running profile (collaboration, workspace recovery). */
function getProfileUserData() {
  return profileRoot(app.getPath("userData"), getRunningProfileId());
}

function getConfigPath() {
  return profileConfigPath(app.getPath("userData"), getRunningProfileId(), CONFIG_FILE_NAME);
}

function listProfiles({ withDataDirs = false } = {}) {
  const state = readProfileState();
  return {
    activeProfileId: getRunningProfileId(),
    maxProfiles: MAX_PROFILES,
    profiles: state.profiles.map(({ id, name }) => {
      if (!withDataDirs) return { id, name };
      const { dataDir } = readProfileConfig(id);
      return { id, name, dataDir: typeof dataDir === "string" ? dataDir : "" };
    }),
  };
}

async function hasProfileSession() {
  if (!mainWindow || mainWindow.isDestroyed() || !nextServerUrl) return false;
  const cookies = await getProfileSession().cookies.get({ url: nextServerUrl, name: "libera_session" });
  return cookies.some((cookie) => verifyProfileSession(cookie.value, runningSessionSecret));
}

async function canManageProfiles() {
  return profileSignedIn && await hasProfileSession() && profileSignedIn;
}

async function assertProfileSignedIn() {
  if (!await canManageProfiles()) throw new Error(tm("signInFirstToManageUsers"));
}

function assertProfilePassword(id, password) {
  if (id === getRunningProfileId()) return;
  if (typeof password !== "string" || !verifyPasswordHash(password, readProfileConfig(id).passwordHash)) {
    throw new Error(tm("enterUserMasterPassword"));
  }
}

/** Only an accepted window close commits the choice and schedules a restart. */
async function switchToProfile(id) {
  const state = readProfileState();
  if (!state.profiles.some((profile) => profile.id === id)) throw new Error(tm("userDoesNotExist"));
  if (id === getRunningProfileId() || pendingProfileSwitch || !mainWindow || mainWindow.isDestroyed()) return { switched: false };
  let finish;
  const closed = new Promise((resolve) => { finish = resolve; });
  pendingProfileSwitch = closed;
  const window = mainWindow;
  const contents = window.webContents;
  const accepted = () => finish(true);
  const cancelled = () => finish(false);
  window.once("closed", accepted);
  window.once("profile-close-failed", cancelled);
  contents.once("will-prevent-unload", cancelled);
  try {
    window.close();
    if (!await closed) return { switched: false };
    await queueProfileMutation(() => {
      writeProfiles(app.getPath("userData"), chooseNextProfile(readProfileState(), id));
      isQuitting = true;
      app.relaunch();
    });
    return { switched: true };
  } finally {
    window.removeListener("closed", accepted);
    window.removeListener("profile-close-failed", cancelled);
    contents.removeListener("will-prevent-unload", cancelled);
    pendingProfileSwitch = null;
    if (!mainWindow) app.quit();
  }
}

/** A new user starts with default preferences, their own folder and password. */
async function createProfile(input) {
  return queueProfileMutation(async () => {
    await assertProfileSignedIn();
    const userData = app.getPath("userData");
    const state = readProfileState();
    const { profile } = addProfile(state, input?.name);
    const dataDir = typeof input?.dataDir === "string" ? input.dataDir.trim() : "";
    const password = typeof input?.password === "string" ? input.password : "";
    const openaiApiKey = typeof input?.openaiApiKey === "string" ? input.openaiApiKey.trim() : "";

    if (!dataDir || !path.isAbsolute(dataDir)) throw new Error(tm("chooseUserMasterDirectory"));
    assertProfileStorageAvailable({ dataDir }, profile.id);
    if (password.length < 8) throw new Error(tm("passwordMinLength"));
    if (password !== input?.passwordConfirmation) throw new Error(tm("passwordConfirmMismatch"));
    // Leaving the key empty shares the running user's key with the new user.
    const apiKey = openaiApiKey || readConfig().openaiApiKey;
    if (!apiKey) throw new Error(tm("userApiKeyRequired"));

    const configPath = profileConfigPath(userData, profile.id, CONFIG_FILE_NAME);
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(path.dirname(configPath), { recursive: true });
    const config = {
      themePreference: "system",
      yourName: normalizeYourName(profile.name),
      dataDir,
      openaiApiKey: apiKey,
      passwordHash: createPasswordHash(password),
      sessionSecret: createSessionSecret(),
    };
    await assertProfileSignedIn();
    assertProfileStorageAvailable(config, profile.id);
    await fsp.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await assertProfileSignedIn();
    const current = readProfileState();
    validateNewProfile(current, profile.name);
    assertProfileStorageAvailable(config, profile.id);
    writeProfiles(userData, { ...current, profiles: [...current.profiles, profile] });
    return listProfiles({ withDataDirs: true });
  });
}

async function removeProfileWithConfirmation(parentWindow, id, password) {
  const state = readProfileState();
  const profile = state.profiles.find((item) => item.id === id);
  removeProfile(state, id, getRunningProfileId());
  assertProfilePassword(id, password);
  const dataDir = readProfileConfig(id).dataDir;
  const confirmation = await showMessageBox(parentWindow, {
    type: "warning",
    buttons: [tm("removeUserButton"), tm("cancelButton")],
    cancelId: 1,
    defaultId: 1,
    noLink: true,
    title: tm("removeUserTitle"),
    message: tm("removeUserMessage", { name: profile.name, appName: APP_DISPLAY_NAME }),
    detail: tm("removeUserDetail", {
      hasDataDir: typeof dataDir === "string" && dataDir ? "yes" : "no",
      dataDir: typeof dataDir === "string" ? dataDir : "",
      appName: APP_DISPLAY_NAME,
    }),
  });
  if (confirmation.response !== 0) return { canceled: true };
  return queueProfileMutation(async () => {
    await assertProfileSignedIn();
    assertProfilePassword(id, password);
    const nextState = removeProfile(readProfileState(), id, getRunningProfileId());
    writeProfiles(app.getPath("userData"), nextState);
    try {
      moveProfileAside(app.getPath("userData"), id);
    } catch (error) {
      console.error(`Could not move the removed user's settings aside: ${error.message}`);
    }
    return { canceled: false, ...listProfiles({ withDataDirs: true }) };
  });
}

/** Each person's library must be a folder of its own, apart from every other user's. */
function assertProfileStorageAvailable(config, profileId = getRunningProfileId()) {
  const userData = app.getPath("userData");
  assertOutsideUserData(config.dataDir, userData);
  const state = readProfileState();
  const entries = state.profiles.map((profile) => {
    const other = readProfileConfig(profile.id);
    return { ...profile, dataDir: other.dataDir, indexFile: effectiveIndexFile(other, profileConfigPath(userData, profile.id, CONFIG_FILE_NAME)) };
  });
  const candidate = { dataDir: config.dataDir, indexFile: effectiveIndexFile(config, profileConfigPath(userData, profileId, CONFIG_FILE_NAME)) };
  const conflict = findStorageConflict(entries, profileId, candidate);
  if (conflict) {
    throw new Error(tm("masterDirectoryOverlap", { name: conflict.name }));
  }
}

function assertSafePathSegment(segment, label) {
  const trimmed = typeof segment === "string" ? segment.trim() : "";

  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`${label} is invalid.`);
  }

  return trimmed;
}

function assertSafeUserPathSegment(segment, label) {
  const trimmed = assertSafePathSegment(segment, label);

  if (
    trimmed.startsWith(".") ||
    trimmed === "__MACOSX" ||
    trimmed === MARKDOWN_ASSETS_DIR
  ) {
    throw new Error(`${label} is invalid.`);
  }

  return trimmed;
}

function splitNotebookItemPath(relativePath) {
  const normalizedPath = typeof relativePath === "string" ? relativePath.trim() : "";

  if (
    !normalizedPath ||
    normalizedPath.includes("\\") ||
    normalizedPath.includes("\0") ||
    path.isAbsolute(normalizedPath)
  ) {
    throw new Error("Item path is invalid.");
  }

  const [notebook, ...pathParts] = normalizedPath.split("/").filter(Boolean);

  if (!notebook || !pathParts.length) {
    throw new Error("Item path must include a notebook and item.");
  }

  return {
    notebook: assertSafePathSegment(notebook, "Notebook name"),
    pathParts: pathParts.map((part) => assertSafeUserPathSegment(part, "Path segment")),
  };
}

function assertPathInside(parentPath, targetPath) {
  const relativePath = path.relative(parentPath, targetPath);

  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    throw new Error("Target path is outside the Libera data directory.");
  }
}

function getIconPath() {
  return path.join(getAppRoot(), "assets", "libera-icon.png");
}

function createPasswordHash(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");

  return `scrypt:${salt}:${hash}`;
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function hashWithScrypt(password, salt) {
  return scryptSync(password, salt, 64).toString("hex");
}

function verifyPasswordHash(password, configuredHash) {
  if (!configuredHash) {
    return false;
  }

  if (configuredHash.startsWith("scrypt:")) {
    const [, salt, expectedHash] = configuredHash.split(":");

    return Boolean(
      salt &&
        expectedHash &&
        safeEqual(hashWithScrypt(password, salt), expectedHash),
    );
  }

  if (configuredHash.startsWith("sha256:")) {
    const expectedHash = configuredHash.slice("sha256:".length);
    const actualHash = createHash("sha256").update(password).digest("hex");

    return safeEqual(actualHash, expectedHash);
  }

  return false;
}

function createSessionSecret() {
  return randomBytes(32).toString("base64url");
}

function readConfig() {
  return readProfileConfig(getRunningProfileId());
}

function normalizeYourName(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeSmartPaste(value) {
  return value === true;
}

// The Markdown Source editor: the textarea ("classic", default) or CodeMirror (beta).
function normalizeSourceEditor(value) {
  return value === "codemirror" ? "codemirror" : "classic";
}

function normalizeThemePreference(themePreference) {
  return THEME_PREFERENCES.has(themePreference) ? themePreference : "system";
}

function normalizeLocalePreference(value) {
  return INTERFACE_LOCALES.has(value) || value === "en-XA" ? value : "system";
}

/** The interface language the server renders: the preference, or for "system" the closest match to the OS language. */
function resolveInterfaceLocale(config) {
  const preference = normalizeLocalePreference(config.localePreference);
  if (preference !== "system") return preference;
  const base = String(app.getLocale() || "en").toLowerCase().split("-")[0];
  return INTERFACE_LOCALES.has(base) ? base : "en";
}

function normalizeOpenRouterModel(model) {
  const trimmed = typeof model === "string" ? model.trim() : "";

  return trimmed || DEFAULT_OPENROUTER_MODEL;
}

function normalizeNumber(value, fallback) {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseFloat(value)
        : Number.NaN;

  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeMarkdownBaseFontSize(value) {
  return clamp(
    normalizeNumber(value, DEFAULT_MARKDOWN_BASE_FONT_SIZE),
    MIN_MARKDOWN_BASE_FONT_SIZE,
    MAX_MARKDOWN_BASE_FONT_SIZE,
  );
}

function normalizeMarkdownEditorFontFamily(value) {
  const fontFamily = typeof value === "string" ? value.trim() : "";

  if (
    !fontFamily ||
    fontFamily.length > MAX_MARKDOWN_EDITOR_FONT_FAMILY_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(fontFamily)
  ) {
    return DEFAULT_MARKDOWN_EDITOR_FONT_FAMILY;
  }

  return fontFamily;
}

function normalizeWysiwygEditorFontFamily(value) {
  const fontFamily = typeof value === "string" ? value.trim() : "";

  if (
    !fontFamily ||
    fontFamily.length > MAX_MARKDOWN_EDITOR_FONT_FAMILY_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(fontFamily)
  ) {
    return DEFAULT_WYSIWYG_EDITOR_FONT_FAMILY;
  }

  return fontFamily;
}

function normalizeRenderedMarkdownFontFamily(value) {
  const fontFamily = typeof value === "string" ? value.trim() : "";

  if (
    !fontFamily ||
    fontFamily.length > MAX_MARKDOWN_EDITOR_FONT_FAMILY_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(fontFamily)
  ) {
    return DEFAULT_RENDERED_MARKDOWN_FONT_FAMILY;
  }

  return fontFamily;
}

function normalizeMarkdownBaseLineHeight(value) {
  return clamp(
    normalizeNumber(value, DEFAULT_MARKDOWN_BASE_LINE_HEIGHT),
    MIN_MARKDOWN_BASE_LINE_HEIGHT,
    MAX_MARKDOWN_BASE_LINE_HEIGHT,
  );
}

async function writeConfig(config) {
  await fsp.mkdir(path.dirname(getConfigPath()), { recursive: true });
  await fsp.writeFile(getConfigPath(), `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function normalizedImportedPreferences(input) {
  const dataDir = typeof input.dataDir === "string" ? input.dataDir.trim() : "";
  const openaiApiKey =
    typeof input.openaiApiKey === "string" ? input.openaiApiKey.trim() : "";
  const passwordHash =
    typeof input.passwordHash === "string" ? input.passwordHash.trim() : "";

  if (!dataDir) throw new Error(tm("backupMissingDataDir"));
  if (!openaiApiKey) throw new Error(tm("backupMissingApiKey"));
  if (!/^(?:scrypt:[a-f\d]{32}:[a-f\d]{128}|sha256:[a-f\d]{64})$/i.test(passwordHash)) {
    throw new Error(tm("backupMissingVerifier"));
  }

  const markdownInlineMathMarkers = normalizeMathMarkers(
    input.markdownInlineMathMarkers,
    DEFAULT_INLINE_MATH_MARKERS,
  );
  const markdownBlockMathMarkers = normalizeMathMarkers(
    input.markdownBlockMathMarkers,
    DEFAULT_BLOCK_MATH_MARKERS,
  );
  const inlineOpeners = new Set(
    markdownInlineMathMarkers.split("\n").filter(Boolean).map((line) => line.split(" ")[0]),
  );

  if (
    markdownBlockMathMarkers
      .split("\n")
      .filter(Boolean)
      .some((line) => inlineOpeners.has(line.split(" ")[0]))
  ) {
    throw new Error(tm("backupSameMathMarker"));
  }

  const openRouterModel = normalizeOpenRouterModel(input.openRouterModel);

  return {
    themePreference: normalizeThemePreference(input.themePreference),
    localePreference: normalizeLocalePreference(input.localePreference),
    yourName: normalizeYourName(input.yourName),
    smartPaste: normalizeSmartPaste(input.smartPaste),
    sourceEditor: normalizeSourceEditor(input.sourceEditor),
    dataDir,
    markdownInlineMathMarkers,
    markdownBlockMathMarkers,
    markdownEditorFontFamily: normalizeMarkdownEditorFontFamily(
      input.markdownEditorFontFamily,
    ),
    wysiwygEditorFontFamily: normalizeWysiwygEditorFontFamily(
      input.wysiwygEditorFontFamily,
    ),
    renderedMarkdownFontFamily: normalizeRenderedMarkdownFontFamily(
      input.renderedMarkdownFontFamily,
    ),
    markdownBaseFontSize: normalizeMarkdownBaseFontSize(input.markdownBaseFontSize),
    markdownBaseLineHeight: normalizeMarkdownBaseLineHeight(input.markdownBaseLineHeight),
    markdownPdfBaseFontSize: normalizeMarkdownBaseFontSize(input.markdownPdfBaseFontSize),
    markdownPdfBaseLineHeight: normalizeMarkdownBaseLineHeight(
      input.markdownPdfBaseLineHeight,
    ),
    markdownHeadingColor: normalizeMarkdownHeadingColor(input.markdownHeadingColor),
    markdownHeadingPalette: normalizeMarkdownHeadingPalette(input.markdownHeadingPalette),
    markdownBoldLeadIns: normalizeMarkdownBoldLeadIns(input.markdownBoldLeadIns),
    markdownEditorThemes: normalizeEditorThemes(input.markdownEditorThemes, { headingColor: input.markdownHeadingColor, headingPalette: input.markdownHeadingPalette, textFont: input.wysiwygEditorFontFamily, codeFont: input.markdownEditorFontFamily }),
    openaiApiKey,
    openRouterModel,
    aiFunctions: normalizeAiPreferences(input.aiFunctions, openRouterModel),
    quickPrompts: validateQuickPrompts(input.quickPrompts ?? []),
    // Backups made before snippets existed leave the saved snippets alone.
    ...(Object.hasOwn(input, "latexSnippets") ? { latexSnippets: normalizeLatexSnippets(input.latexSnippets) } : {}),
    // The images stay in the library; a backup holds only the sets and the choice.
    ...(Object.hasOwn(input, "notebookIllustrations") ? { notebookIllustrations: normalizeNotebookIllustrations(input.notebookIllustrations) } : {}),
    ...(Object.hasOwn(input, "search") ? { search: normalizeSearchPreferences(input.search) } : {}),
    ...(Object.hasOwn(input, "transcription") ? { transcription: normalizeTranscriptionPreferences(input.transcription) } : {}),
    ...(Object.hasOwn(input, "tts") ? { tts: normalizeTtsPreferences(input.tts) } : {}),
    ...(Object.hasOwn(input, "detection") ? { detection: normalizeDetectionPreferences(input.detection) } : {}),
    passwordHash,
  };
}

// The backup is encrypted with the master password (preferences-io.cjs), which
// must match this profile's so the verifier inside opens with it after a load.
async function exportPreferences(parentWindow, password) {
  const config = readConfig();
  if (typeof password !== "string" || !password || !verifyPasswordHash(password, config.passwordHash)) {
    throw new Error(tm("masterPasswordIncorrect"));
  }

  const date = new Date().toISOString().slice(0, 10);
  const result = await dialog.showSaveDialog(parentWindow, {
    title: tm("exportPreferencesTitle"),
    defaultPath: path.join(app.getPath("documents"), `libera-preferences-${date}.json`),
    filters: [{ name: tm("jsonFilesFilter"), extensions: ["json"] }],
  });

  if (result.canceled || !result.filePath) return { canceled: true };

  const backup = await encryptPreferencesBackup(createPreferencesBackup(config), password);
  await fsp.writeFile(result.filePath, `${JSON.stringify(backup, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  return { canceled: false, fileName: path.basename(result.filePath) };
}

async function exportEditorThemes(parentWindow, themes) {
  const file = createEditorThemesFile(themes);
  if (!file.themes.length) throw new Error(tm("noThemesToExport"));
  const baseName = file.themes.length === 1
    ? file.themes[0].name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "theme"
    : "libera-editor-themes";
  const result = await dialog.showSaveDialog(parentWindow, {
    title: tm("exportEditorThemesTitle"),
    defaultPath: path.join(app.getPath("documents"), `${baseName}.json`),
    filters: [{ name: tm("jsonFilesFilter"), extensions: ["json"] }],
  });

  if (result.canceled || !result.filePath) return { canceled: true };

  await fsp.writeFile(result.filePath, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  return { canceled: false, fileName: path.basename(result.filePath), count: file.themes.length };
}

async function importEditorThemes(parentWindow) {
  const result = await dialog.showOpenDialog(parentWindow, {
    title: tm("importEditorThemesTitle"),
    properties: ["openFile"],
    filters: [{ name: tm("jsonFilesFilter"), extensions: ["json"] }],
  });

  if (result.canceled || !result.filePaths[0]) return { canceled: true };

  const filePath = result.filePaths[0];
  if ((await fsp.stat(filePath)).size > 1024 * 1024) {
    throw new Error(tm("themesFileTooLarge"));
  }

  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(tm("invalidJsonFile"));
    throw error;
  }

  return { canceled: false, fileName: path.basename(filePath), themes: parseEditorThemesFile(parsed) };
}

// An encrypted backup picked in Preferences, waiting for its master password.
// Kept in this process so a mistyped password does not mean picking the file again.
let pendingPreferencesImport = null;

// Called without a password to pick a file. An encrypted file answers
// { needsPassword: true }; the page then calls again with the password.
async function importPreferences(parentWindow, password) {
  let filePath;
  let parsed;

  if (typeof password === "string" && pendingPreferencesImport) {
    ({ filePath, parsed } = pendingPreferencesImport);
  } else {
    pendingPreferencesImport = null;
    const result = await dialog.showOpenDialog(parentWindow, {
      title: tm("loadPreferencesTitle"),
      properties: ["openFile"],
      filters: [{ name: tm("jsonFilesFilter"), extensions: ["json"] }],
    });

    if (result.canceled || !result.filePaths[0]) return { canceled: true };

    filePath = result.filePaths[0];
    const fileInfo = await fsp.stat(filePath);
    if (fileInfo.size > 5 * 1024 * 1024) {
      throw new Error(tm("preferencesBackupTooLarge"));
    }

    try {
      parsed = JSON.parse(await fsp.readFile(filePath, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(tm("invalidJsonFile"));
      throw error;
    }

    if (isEncryptedPreferencesBackup(parsed)) {
      pendingPreferencesImport = { filePath, parsed };
      return { canceled: false, needsPassword: true, fileName: path.basename(filePath) };
    }
  }

  const encrypted = isEncryptedPreferencesBackup(parsed);
  let importedPreferences;
  try {
    importedPreferences = normalizedImportedPreferences(await readPreferencesBackup(parsed, password));
  } catch (error) {
    // Keep the file for another try only when the password was the problem.
    if (error?.code !== "wrong-password") pendingPreferencesImport = null;
    throw error;
  }
  pendingPreferencesImport = null;

  // The backup's verifier becomes this profile's; it must accept the password that opened it.
  if (encrypted && !verifyPasswordHash(password, importedPreferences.passwordHash)) {
    throw new Error(tm("backupVerifierMismatch"));
  }
  const confirmation = await showMessageBox(parentWindow, {
    type: "warning",
    buttons: [tm("loadBackupButton"), tm("cancelButton")],
    cancelId: 1,
    defaultId: 1,
    noLink: true,
    title: tm("loadBackupTitle"),
    message: tm("loadBackupMessage"),
    detail: tm("loadBackupDetail"),
  });

  if (confirmation.response !== 0) return { canceled: true };
  return queueProfileMutation(async () => {
    const existingConfig = readConfig();
    const nextConfig = {
      ...existingConfig,
      ...importedPreferences,
      sessionSecret: existingConfig.sessionSecret || createSessionSecret(),
    };

    assertProfileStorageAvailable(nextConfig);
    await fsp.mkdir(nextConfig.dataDir, { recursive: true });
    assertProfileStorageAvailable(nextConfig);
    await writeConfig(nextConfig);
    nativeTheme.themeSource = nextConfig.themePreference;
    mainWindow?.webContents.send("theme:changed", nextConfig.themePreference);

    return { canceled: false, config: nextConfig, fileName: path.basename(filePath) };
  });
}

function libraryAdminRoot(dataDir) {
  return typeof dataDir === "string" && dataDir ? path.join(dataDir, "users", ADMIN_USER) : "";
}

// Small previews for Preferences, made once per file version.
const illustrationThumbnails = new Map();
function illustrationThumbnail(filePath) {
  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    return "";
  }
  const key = `${filePath}:${stats.mtimeMs}`;
  if (!illustrationThumbnails.has(key)) {
    const image = nativeImage.createFromPath(filePath);
    illustrationThumbnails.set(key, image.isEmpty()
      ? ""
      : `data:image/jpeg;base64,${image.resize({ width: 264, quality: "good" }).toJPEG(80).toString("base64")}`);
  }
  return illustrationThumbnails.get(key);
}

// public/ in a source checkout; the standalone server's copy in a build.
function builtInIllustrationPath(file) {
  const appRoot = getAppRoot();
  const parts = file.split("/");
  return [path.join(appRoot, "public", "images", ...parts), path.join(appRoot, ".next", "standalone", "public", "images", ...parts)]
    .find((candidate) => fs.existsSync(candidate)) ?? "";
}

/** The sets for Preferences, each image with a thumbnail. */
function notebookIllustrationsStatus(config) {
  const adminRoot = libraryAdminRoot(config.dataDir);
  const preferences = normalizeNotebookIllustrations(config.notebookIllustrations);
  return {
    selected: preferences.selected,
    sets: preferences.sets.map((set) => ({
      ...set,
      images: set.images.map((image) => ({
        ...image,
        thumbnail: adminRoot ? illustrationThumbnail(illustrationFilePath(adminRoot, set.id, image.id)) : "",
      })).filter((image) => image.thumbnail),
    })),
  };
}

function resolvedNotebookIllustrations(config) {
  const adminRoot = libraryAdminRoot(config.dataDir);
  return resolveNotebookIllustrations(config.notebookIllustrations, adminRoot ? { exists: illustrationExists(adminRoot) } : {});
}

function getConfigStatus(config = readConfig()) {
  return {
    themePreference: normalizeThemePreference(config.themePreference),
    localePreference: normalizeLocalePreference(config.localePreference),
    yourName: normalizeYourName(config.yourName),
    smartPaste: normalizeSmartPaste(config.smartPaste),
    sourceEditor: normalizeSourceEditor(config.sourceEditor),
    dataDir: typeof config.dataDir === "string" ? config.dataDir : "",
    hasApiKey: typeof config.openaiApiKey === "string" && config.openaiApiKey.trim().length > 0,
    hasPasswordHash:
      typeof config.passwordHash === "string" && config.passwordHash.trim().length > 0,
    markdownInlineMathMarkers: normalizeMathMarkers(config.markdownInlineMathMarkers, DEFAULT_INLINE_MATH_MARKERS),
    markdownBlockMathMarkers: normalizeMathMarkers(config.markdownBlockMathMarkers, DEFAULT_BLOCK_MATH_MARKERS),
    markdownEditorFontFamily: normalizeMarkdownEditorFontFamily(
      config.markdownEditorFontFamily,
    ),
    wysiwygEditorFontFamily: normalizeWysiwygEditorFontFamily(
      config.wysiwygEditorFontFamily,
    ),
    renderedMarkdownFontFamily: normalizeRenderedMarkdownFontFamily(
      config.renderedMarkdownFontFamily,
    ),
    markdownBaseFontSize: normalizeMarkdownBaseFontSize(config.markdownBaseFontSize),
    markdownBaseLineHeight: normalizeMarkdownBaseLineHeight(config.markdownBaseLineHeight),
    markdownPdfBaseFontSize: normalizeMarkdownBaseFontSize(config.markdownPdfBaseFontSize),
    markdownPdfBaseLineHeight: normalizeMarkdownBaseLineHeight(config.markdownPdfBaseLineHeight),
    markdownHeadingColor: normalizeMarkdownHeadingColor(config.markdownHeadingColor),
    markdownHeadingPalette: normalizeMarkdownHeadingPalette(config.markdownHeadingPalette),
    markdownBoldLeadIns: normalizeMarkdownBoldLeadIns(config.markdownBoldLeadIns),
    markdownEditorThemes: normalizeEditorThemes(config.markdownEditorThemes, { headingColor: config.markdownHeadingColor, headingPalette: config.markdownHeadingPalette, textFont: config.wysiwygEditorFontFamily, codeFont: config.markdownEditorFontFamily }),
    editorThemeBuiltIns: BUILT_IN_EDITOR_THEMES,
    notebookIllustrations: notebookIllustrationsStatus(config),
    notebookIllustrationBuiltIns: BUILT_IN_ILLUSTRATION_SETS.map((set) => ({
      id: set.id,
      name: set.name,
      builtIn: true,
      images: set.images.map((image) => ({ id: image.id, thumbnail: illustrationThumbnail(builtInIllustrationPath(image.file)) })),
    })),
    openRouterModel: normalizeOpenRouterModel(config.openRouterModel),
    aiFunctions: normalizeAiPreferences(config.aiFunctions, normalizeOpenRouterModel(config.openRouterModel)),
    quickPrompts: normalizeQuickPrompts(config.quickPrompts),
    search: normalizeSearchPreferences(config.search),
    transcription: normalizeTranscriptionPreferences(config.transcription),
    tts: normalizeTtsPreferences(config.tts),
    detection: normalizeDetectionPreferences(config.detection),
    searchDefaultIndexFile: typeof config.dataDir === "string" && config.dataDir
      ? defaultSearchIndexFile({ adminRoot: path.join(config.dataDir, "users", ADMIN_USER), configPath: getConfigPath() })
      : "",
    // Where Libera downloads each local model when no folder is chosen.
    modelFolders: Object.fromEntries(Object.entries(MODEL_FOLDERS).map(([key, folder]) => [
      key,
      path.join(defaultModelsDirectory({ adminRoot: path.join(config.dataDir || "", "users", ADMIN_USER), configPath: getConfigPath() }), folder),
    ])),
  };
}

function isConfigComplete(config) {
  return isProfileConfigComplete(config);
}

async function selectDataDir(parentWindow) {
  const result = await dialog.showOpenDialog(parentWindow, {
    title: tm("selectMasterDirectoryTitle", { appName: APP_DISPLAY_NAME }),
    properties: ["openDirectory", "createDirectory"],
  });

  return result.canceled ? "" : result.filePaths[0] ?? "";
}

async function loadAiSystemPromptFile(parentWindow) {
  const result = await dialog.showOpenDialog(parentWindow, {
    title: tm("loadSystemPromptTitle"),
    properties: ["openFile"],
    filters: [
      { name: tm("textFilesFilter"), extensions: ["txt", "md", "markdown"] },
      { name: tm("allFilesFilter"), extensions: ["*"] },
    ],
  });

  if (result.canceled || !result.filePaths[0]) {
    return { canceled: true };
  }

  return {
    canceled: false,
    content: await fsp.readFile(result.filePaths[0], "utf8"),
  };
}

async function selectSearchWeights(parentWindow, kind) {
  if (kind === "speech-models") {
    const result = await dialog.showOpenDialog(parentWindow, {
      title: tm("chooseSpeechModelsFolderTitle"),
      message: tm("chooseSpeechModelsFolderMessage"),
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? "" : result.filePaths[0] ?? "";
  }

  if (kind === "detection-model") {
    const result = await dialog.showOpenDialog(parentWindow, {
      title: tm("chooseDetectionFolderTitle"),
      message: tm("chooseDetectionFolderMessage"),
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? "" : result.filePaths[0] ?? "";
  }

  if (kind === "tts-model") {
    const result = await dialog.showOpenDialog(parentWindow, {
      title: tm("chooseKokoroFolderTitle"),
      message: tm("chooseKokoroFolderMessage"),
      properties: ["openDirectory"],
    });
    return result.canceled ? "" : result.filePaths[0] ?? "";
  }

  if (kind === "ffmpeg") {
    const result = await dialog.showOpenDialog(parentWindow, {
      title: tm("chooseFfmpegTitle"),
      message: tm("chooseFfmpegMessage"),
      properties: ["openFile"],
      ...(process.platform === "win32" ? { filters: [{ name: tm("programsFilter"), extensions: ["exe"] }] } : {}),
    });
    return result.canceled ? "" : result.filePaths[0] ?? "";
  }

  if (kind === "reading") {
    const result = await dialog.showOpenDialog(parentWindow, {
      title: tm("choosePdfReadingFolderTitle"),
      message: tm("choosePdfReadingFolderMessage"),
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? "" : result.filePaths[0] ?? "";
  }

  const isVision = kind === "vision";
  const result = await dialog.showOpenDialog(parentWindow, {
    title: tm(isVision ? "embeddingGemmaVisionTitle" : "embeddingGemmaTextTitle"),
    message: tm(isVision ? "embeddingGemmaVisionMessage" : "embeddingGemmaTextMessage"),
    properties: ["openFile"],
    filters: [{ name: tm("onnxModelsFilter"), extensions: ["onnx"] }],
  });

  return result.canceled ? "" : result.filePaths[0] ?? "";
}

/** Pick an existing index file, or where a new one should be created. */
async function selectSearchIndexFile(parentWindow, mode) {
  if (mode === "new") {
    const result = await dialog.showSaveDialog(parentWindow, {
      title: tm("createSearchIndexTitle"),
      defaultPath: path.join(app.getPath("documents"), INDEX_FILE_NAME),
      buttonLabel: tm("createHereButton"),
      filters: [{ name: tm("searchIndexFilter"), extensions: ["sqlite"] }],
    });
    return result.canceled ? "" : result.filePath ?? "";
  }

  const result = await dialog.showOpenDialog(parentWindow, {
    title: tm("useExistingSearchIndexTitle"),
    message: tm("useExistingSearchIndexMessage"),
    properties: ["openFile"],
    filters: [{ name: tm("searchIndexFilter"), extensions: ["sqlite"] }],
  });
  return result.canceled ? "" : result.filePaths[0] ?? "";
}

/** Show the index file in Finder or Explorer; only SQLite files that exist. */
function revealSearchIndex(filePath) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== ".sqlite") {
    return false;
  }
  if (!fs.existsSync(filePath)) return false;
  shell.showItemInFolder(filePath);
  return true;
}

/** Save the index file in Preferences → Search; the server picks it up on its next request. */
async function useSearchIndexFile(filePath) {
  return queueProfileMutation(async () => {
    const config = readConfig();
    const search = normalizeSearchPreferences({ ...normalizeSearchPreferences(config.search), indexFile: filePath });
    assertProfileStorageAvailable({ ...config, search });
    await writeConfig({ ...config, search });
    return search.indexFile;
  });
}

function showMessageBox(parentWindow, options) {
  if (parentWindow && !parentWindow.isDestroyed()) {
    return dialog.showMessageBox(parentWindow, options);
  }

  return dialog.showMessageBox(options);
}

function validateSetupInput(input, existingConfig) {
  const dataDir = typeof input?.dataDir === "string" ? input.dataDir.trim() : "";
  const openaiApiKey =
    typeof input?.openaiApiKey === "string" ? input.openaiApiKey.trim() : "";
  const currentPassword =
    typeof input?.currentPassword === "string" ? input.currentPassword : "";
  const password = typeof input?.password === "string" ? input.password : "";
  const passwordConfirmation =
    typeof input?.passwordConfirmation === "string" ? input.passwordConfirmation : "";
  const changingPassword = Boolean(input?.changePassword);
  const markdownEditorFontFamily = normalizeMarkdownEditorFontFamily(
    input?.markdownEditorFontFamily,
  );
  const wysiwygEditorFontFamily = normalizeWysiwygEditorFontFamily(
    input?.wysiwygEditorFontFamily,
  );
  const renderedMarkdownFontFamily = normalizeRenderedMarkdownFontFamily(
    input?.renderedMarkdownFontFamily,
  );
  const markdownInlineMathMarkers = normalizeMathMarkers(input?.markdownInlineMathMarkers ?? existingConfig.markdownInlineMathMarkers, DEFAULT_INLINE_MATH_MARKERS);
  const markdownBlockMathMarkers = normalizeMathMarkers(input?.markdownBlockMathMarkers ?? existingConfig.markdownBlockMathMarkers, DEFAULT_BLOCK_MATH_MARKERS);
  const inlineOpeners = new Set(markdownInlineMathMarkers.split("\n").filter(Boolean).map(line => line.split(" ")[0]));
  if (markdownBlockMathMarkers.split("\n").filter(Boolean).some(line => inlineOpeners.has(line.split(" ")[0]))) {
    throw new Error(tm("mathMarkersMustDiffer"));
  }
  const markdownBaseFontSize = normalizeMarkdownBaseFontSize(input?.markdownBaseFontSize);
  const markdownBaseLineHeight = normalizeMarkdownBaseLineHeight(input?.markdownBaseLineHeight);
  const markdownPdfBaseFontSize = normalizeMarkdownBaseFontSize(
    input?.markdownPdfBaseFontSize,
  );
  const markdownPdfBaseLineHeight = normalizeMarkdownBaseLineHeight(
    input?.markdownPdfBaseLineHeight,
  );
  const openRouterModel = normalizeOpenRouterModel(input?.openRouterModel);
  const quickPrompts = validateQuickPrompts(input?.quickPrompts ?? existingConfig.quickPrompts ?? []);

  if (!dataDir) {
    throw new Error(tm("chooseDataDirectoryFirst"));
  }

  if (!openaiApiKey && !existingConfig.openaiApiKey) {
    throw new Error(tm("enterApiKeyFirst"));
  }

  if (!existingConfig.passwordHash || changingPassword) {
    if (
      existingConfig.passwordHash &&
      !verifyPasswordHash(currentPassword, existingConfig.passwordHash)
    ) {
      throw new Error(tm("enterCurrentMasterPassword"));
    }

    if (!password) {
      throw new Error(
        existingConfig.passwordHash
          ? tm("enterNewMasterPassword")
          : tm("createMasterPasswordFirst"),
      );
    }

    if (password.length < 8) {
      throw new Error(tm("passwordMinLength"));
    }

    if (password !== passwordConfirmation) {
      throw new Error(tm("passwordConfirmMismatch"));
    }
  }

  return {
    themePreference: normalizeThemePreference(input?.themePreference),
    localePreference: normalizeLocalePreference(input?.localePreference),
    yourName: normalizeYourName(input?.yourName),
    smartPaste: normalizeSmartPaste(input?.smartPaste),
    sourceEditor: normalizeSourceEditor(input?.sourceEditor),
    dataDir,
    markdownInlineMathMarkers,
    markdownBlockMathMarkers,
    markdownEditorFontFamily,
    wysiwygEditorFontFamily,
    renderedMarkdownFontFamily,
    markdownBaseFontSize,
    markdownBaseLineHeight,
    markdownPdfBaseFontSize,
    markdownPdfBaseLineHeight,
    markdownBoldLeadIns: normalizeMarkdownBoldLeadIns(input?.markdownBoldLeadIns),
    markdownEditorThemes: normalizeEditorThemes(input?.markdownEditorThemes, { headingColor: existingConfig.markdownHeadingColor, headingPalette: existingConfig.markdownHeadingPalette, textFont: existingConfig.wysiwygEditorFontFamily, codeFont: existingConfig.markdownEditorFontFamily }),
    openaiApiKey,
    openRouterModel,
    aiFunctions: normalizeAiPreferences(input?.aiFunctions ?? existingConfig.aiFunctions, openRouterModel),
    quickPrompts,
    search: normalizeSearchPreferences(input?.search ?? existingConfig.search),
    transcription: normalizeTranscriptionPreferences(input?.transcription ?? existingConfig.transcription),
    tts: normalizeTtsPreferences(input?.tts ?? existingConfig.tts),
    detection: normalizeDetectionPreferences(input?.detection ?? existingConfig.detection),
    passwordHash:
      existingConfig.passwordHash && !changingPassword
        ? existingConfig.passwordHash
        : createPasswordHash(password),
  };
}

async function createSetupWindow({ mode = "setup", parentWindow = null, section = "" } = {}) {
  if (activeSetupWindow && !activeSetupWindow.isDestroyed()) {
    activeSetupWindow.focus();
    return activeSetupPromise;
  }

  activeSetupPromise = new Promise((resolve, reject) => {
    let savedConfig = null;
    const overlay = mode === "configuration" && parentWindow
      ? createPreferencesOverlay(parentWindow, {
          WebContentsView,
          preload: path.join(__dirname, "preload.cjs"),
          session: getProfileSession(),
        })
      : null;
    const setupWindow = overlay ? parentWindow : new BrowserWindow({
      width: 860,
      height: 700,
      icon: getIconPath(),
      modal: Boolean(parentWindow),
      parent: parentWindow ?? undefined,
      resizable: false,
      title:
        mode === "configuration"
          ? tm("preferencesWindowTitle", { appName: APP_DISPLAY_NAME })
          : tm("setupWindowTitle", { appName: APP_DISPLAY_NAME }),
      webPreferences: {
        session: getProfileSession(),
        contextIsolation: true,
        nodeIntegration: false,
        // Same preload as the main window; it only needs sandbox-safe APIs.
        sandbox: true,
        preload: path.join(__dirname, "preload.cjs"),
      },
    });

    const setupHost = overlay ?? setupWindow;
    activeSetupWindow = setupHost;
    if (!overlay) setupWindow.setMenuBarVisibility(false);

    ipcMain.handle("setup:close", (event) => {
      if (event.sender === setupHost.webContents) setupHost.close();
    });

    // A button in Preferences that opens an app page (Spending) in the
    // workspace: Preferences closes and the workspace opens the page's tab.
    ipcMain.handle("setup:open-page", (event, page) => {
      if (event.sender !== setupHost.webContents || typeof page !== "string" || !/^[a-z-]{1,40}$/.test(page)) return false;
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      setupHost.close();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      mainWindow.webContents.send("app:open-page", page);
      return true;
    });

    ipcMain.handle("setup:get-state", async () => ({ ...getConfigStatus(), canManageProfiles: await canManageProfiles() }));

    ipcMain.handle("setup:select-data-dir", () => selectDataDir(setupWindow));

    ipcMain.handle("setup:select-search-weights", (_event, kind) => selectSearchWeights(setupWindow, kind));

    ipcMain.handle("setup:check-tts-model", (_event, directory) => inspectKokoroFolder(directory));
    ipcMain.handle("setup:check-detection-model", (_event, directory) => inspectDetectionFolder(directory));

    ipcMain.handle("setup:select-search-index-file", (_event, mode) => selectSearchIndexFile(setupWindow, mode));

    ipcMain.handle("setup:reveal-search-index", (_event, filePath) => revealSearchIndex(filePath));

    ipcMain.handle("setup:export-preferences", (_event, password) => exportPreferences(setupWindow, password));

    ipcMain.handle("setup:export-editor-themes", (_event, themes) => exportEditorThemes(setupWindow, themes));

    ipcMain.handle("setup:import-editor-themes", () => importEditorThemes(setupWindow));

    // The picture an illustration was cropped from, to crop it again.
    ipcMain.handle("setup:read-notebook-illustration-source", async (event, setId, imageId) => {
      if (event.sender !== setupHost.webContents) return null;
      const adminRoot = libraryAdminRoot(readConfig().dataDir);
      if (!adminRoot) return null;
      for (const kind of ["source", "image"]) {
        try {
          const buffer = await fsp.readFile(illustrationFilePath(adminRoot, setId, imageId, kind));
          return { dataUrl: `data:image/jpeg;base64,${buffer.toString("base64")}`, cropped: kind === "image" };
        } catch {}
      }
      return null;
    });

    ipcMain.handle("setup:list-openrouter-models", async (_event, options) => {
      // Speech-to-text and text-to-speech models are listed apart from the chat models.
      const catalog = options?.kind === "speech"
        ? (openRouterSpeechModelCatalog ??= createOpenRouterModelCatalog({
          cacheDir: app.getPath("userData"),
          url: OPENROUTER_SPEECH_MODELS_URL,
          cacheFileName: "openrouter-speech-models-cache.json",
        }))
        : options?.kind === "transcription"
        ? (openRouterTranscriptionModelCatalog ??= createOpenRouterModelCatalog({
          cacheDir: app.getPath("userData"),
          url: OPENROUTER_TRANSCRIPTION_MODELS_URL,
          cacheFileName: "openrouter-transcription-models-cache.json",
        }))
        : (openRouterModelCatalog ??= createOpenRouterModelCatalog({ cacheDir: app.getPath("userData") }));
      try {
        return { ok: true, ...(await catalog.list({ refresh: options?.refresh === true })) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });

    ipcMain.handle("setup:import-preferences", async (_event, password) => {
      const result = await importPreferences(setupWindow, password);

      if (result.needsPassword) return { canceled: false, needsPassword: true, fileName: result.fileName };
      if (!result.canceled) savedConfig = result.config;

      return { canceled: result.canceled, fileName: result.fileName };
    });

    // Users: only Preferences (not first-run setup) manages them.
    const assertConfiguration = async (event) => {
      if (mode !== "configuration" || event.sender !== setupHost.webContents) throw new Error("Users can be managed only in Preferences.");
      await assertProfileSignedIn();
    };
    ipcMain.handle("setup:list-profiles", async (event) => {
      await assertConfiguration(event);
      return listProfiles({ withDataDirs: true });
    });
    ipcMain.handle("setup:add-profile", async (event, input) => {
      await assertConfiguration(event);
      return createProfile(input);
    });
    ipcMain.handle("setup:rename-profile", async (event, id, name, password) => {
      await assertConfiguration(event);
      return queueProfileMutation(async () => {
        await assertProfileSignedIn();
        assertProfilePassword(id, password);
        writeProfiles(app.getPath("userData"), renameProfile(readProfileState(), id, name));
        return listProfiles({ withDataDirs: true });
      });
    });
    ipcMain.handle("setup:remove-profile", async (event, id, password) => {
      await assertConfiguration(event);
      return removeProfileWithConfirmation(setupWindow, id, password);
    });
    ipcMain.handle("setup:switch-profile", async (event, id) => {
      await assertConfiguration(event);
      return switchToProfile(id);
    });

    ipcMain.handle("setup:load-ai-system-prompt-file", () => loadAiSystemPromptFile(setupWindow));
    // Here rather than in the page, which cross-origin rules keep from local servers.
    ipcMain.handle("setup:list-local-llm-models", (_event, endpoint) => listLocalLlmModels(endpoint, { translate: localLlmMessage }));
    ipcMain.handle("setup:test-local-llm", (_event, endpoint) => testLocalLlm(endpoint, { translate: localLlmMessage }));

    ipcMain.handle("setup:save", (_event, input) => queueProfileMutation(async () => {
      const existingConfig = readConfig();
      const validated = validateSetupInput(input, existingConfig);
      assertProfileStorageAvailable(validated);

      await fsp.mkdir(validated.dataDir, { recursive: true });

      // Illustrations live in the library, so they are written before the config names them.
      const notebookIllustrations = await saveNotebookIllustrations(input?.notebookIllustrations ?? existingConfig.notebookIllustrations, {
        adminRoot: libraryAdminRoot(validated.dataDir),
        previousAdminRoot: libraryAdminRoot(existingConfig.dataDir),
        checkImage: (buffer) => {
          if (nativeImage.createFromBuffer(buffer).isEmpty()) throw new Error(tm("illustrationCouldNotOpen"));
        },
      });

      const nextConfig = {
        ...existingConfig,
        themePreference: validated.themePreference,
        localePreference: validated.localePreference,
        yourName: validated.yourName,
        smartPaste: validated.smartPaste,
        sourceEditor: validated.sourceEditor,
        dataDir: validated.dataDir,
        markdownInlineMathMarkers: validated.markdownInlineMathMarkers,
        markdownBlockMathMarkers: validated.markdownBlockMathMarkers,
        markdownBaseFontSize: validated.markdownBaseFontSize,
        markdownBaseLineHeight: validated.markdownBaseLineHeight,
        markdownPdfBaseFontSize: validated.markdownPdfBaseFontSize,
        markdownPdfBaseLineHeight: validated.markdownPdfBaseLineHeight,
        markdownBoldLeadIns: validated.markdownBoldLeadIns,
        markdownEditorThemes: validated.markdownEditorThemes,
        notebookIllustrations,
        openaiApiKey: validated.openaiApiKey || existingConfig.openaiApiKey,
        openRouterModel: validated.openRouterModel,
        aiFunctions: validated.aiFunctions,
        quickPrompts: validated.quickPrompts,
        search: validated.search,
        transcription: validated.transcription,
        tts: validated.tts,
        detection: validated.detection,
        passwordHash: validated.passwordHash,
        sessionSecret: existingConfig.sessionSecret || createSessionSecret(),
      };

      assertProfileStorageAvailable(nextConfig);
      await writeConfig(nextConfig);
      // Re-encrypts the collaboration sign-in shared with the person's other computers.
      if (existingConfig.passwordHash && nextConfig.passwordHash !== existingConfig.passwordHash) {
        collabHost.masterPasswordChanged(input?.password, input?.currentPassword);
      }
      nativeTheme.themeSource = nextConfig.themePreference;
      mainWindow?.webContents.send("theme:changed", nextConfig.themePreference);
      // Editor themes apply at once; the server reads them from the config file.
      mainWindow?.webContents.send("editor-themes:changed", resolveEditorThemes(nextConfig.markdownEditorThemes));
      mainWindow?.webContents.send("notebook-illustrations:changed", resolvedNotebookIllustrations(nextConfig));
      savedConfig = nextConfig;
      setupHost.close();

      return { ok: true };
    }));

    setupHost.on("closed", () => {
      pendingPreferencesImport = null;
      ipcMain.removeHandler("setup:close");
      ipcMain.removeHandler("setup:open-page");
      ipcMain.removeHandler("setup:get-state");
      ipcMain.removeHandler("setup:select-data-dir");
      ipcMain.removeHandler("setup:select-search-weights");
      ipcMain.removeHandler("setup:select-search-index-file");
      ipcMain.removeHandler("setup:check-tts-model");
      ipcMain.removeHandler("setup:check-detection-model");
      ipcMain.removeHandler("setup:reveal-search-index");
      ipcMain.removeHandler("setup:export-preferences");
      ipcMain.removeHandler("setup:export-editor-themes");
      ipcMain.removeHandler("setup:import-editor-themes");
      ipcMain.removeHandler("setup:read-notebook-illustration-source");
      ipcMain.removeHandler("setup:list-openrouter-models");
      ipcMain.removeHandler("setup:import-preferences");
      ipcMain.removeHandler("setup:list-profiles");
      ipcMain.removeHandler("setup:add-profile");
      ipcMain.removeHandler("setup:rename-profile");
      ipcMain.removeHandler("setup:remove-profile");
      ipcMain.removeHandler("setup:switch-profile");
      ipcMain.removeHandler("setup:load-ai-system-prompt-file");
      ipcMain.removeHandler("setup:list-local-llm-models");
      ipcMain.removeHandler("setup:test-local-llm");
      ipcMain.removeHandler("setup:save");
      activeSetupPromise = null;
      activeSetupWindow = null;

      if (savedConfig) {
        resolve(savedConfig);
        return;
      }

      if (mode === "setup" && !isConfigComplete(readConfig())) {
        reject(new Error("Setup was canceled."));
        return;
      }

      resolve(null);
    });

    setupHost.webContents.loadFile(path.join(__dirname, "setup.html"), {
      query: { mode, presentation: overlay ? "overlay" : "window", section },
    }).catch((error) => {
      reject(error);
      setupHost.close();
    });
  });

  return activeSetupPromise;
}

function showAboutDialog() {
  const parentWindow = BrowserWindow.getFocusedWindow() ?? mainWindow;

  showMessageBox(parentWindow, {
    type: "info",
    buttons: [tm("okButton")],
    defaultId: 0,
    message: APP_DISPLAY_NAME,
    title: tm("aboutTitle", { appName: APP_DISPLAY_NAME }),
    detail: tm("aboutDetail", { version: app.getVersion() }),
  });
}

function sanitizePdfFileName(fileName) {
  const cleaned = (typeof fileName === "string" ? fileName : "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const fallback = "document.pdf";
  const safeFileName = cleaned || fallback;

  return /\.pdf$/i.test(safeFileName) ? safeFileName : `${safeFileName}.pdf`;
}

// Chromium fills the page numbers in at print time, so the translated text carries placeholders for the two spans.
function markdownPdfFooterTemplate() {
  const text = tm("markdownPdfFooter", { appName: APP_DISPLAY_NAME, pageNumber: "\uE000", totalPages: "\uE001" })
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace("\uE000", '<span class="pageNumber"></span>')
    .replace("\uE001", '<span class="totalPages"></span>');
  return `
  <div style="box-sizing: border-box; color: #71717a; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; font-size: 9px; padding: 0 18mm; text-align: center; width: 100%;">
    ${text}
  </div>
`;
}

function normalizeMarkdownPdfExportInput(input) {
  if (!input || typeof input !== "object") {
    throw new Error("PDF export input is invalid.");
  }

  return {
    content: typeof input.content === "string" ? input.content : "",
    documentPath: typeof input.documentPath === "string" ? input.documentPath : "",
    fileName: sanitizePdfFileName(input.fileName),
    kind: input.kind === "slides" ? "slides" : "document",
    title: typeof input.title === "string" ? input.title : "",
    trust: input.trust === "local" ? "local" : "shared",
  };
}

function getRendererOrigin(webContents) {
  if (nextServerUrl) {
    return nextServerUrl;
  }

  const currentUrl = webContents.getURL();

  if (!currentUrl) {
    throw new Error("Could not determine the app URL for PDF export.");
  }

  return new URL(currentUrl).origin;
}

async function waitForMarkdownPdfExportPage(webContents) {
  await webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timeoutMs = ${MARKDOWN_EXPORT_READY_TIMEOUT_MS};

      function check() {
        if (window.liberaMarkdownPdfExport && typeof window.liberaMarkdownPdfExport.render === "function") {
          resolve(true);
          return;
        }

        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error("Markdown PDF export page did not initialize."));
          return;
        }

        window.setTimeout(check, 50);
      }

      check();
    })
  `);
}

async function renderMarkdownPdfExportPage(webContents, payload) {
  await webContents.executeJavaScript(
    `window.liberaMarkdownPdfExport.render(${JSON.stringify(payload)})`,
  );
}

async function exportMarkdownPdf(event, input) {
  const payload = normalizeMarkdownPdfExportInput(input);
  const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
  const saveResult = await dialog.showSaveDialog(parentWindow, {
    defaultPath: path.join(app.getPath("documents"), payload.fileName),
    filters: [{ name: tm("pdfFilter"), extensions: ["pdf"] }],
    title: tm("exportMarkdownPdfTitle"),
  });

  if (saveResult.canceled || !saveResult.filePath) {
    return { canceled: true };
  }

  const outputPath = /\.pdf$/i.test(saveResult.filePath)
    ? saveResult.filePath
    : `${saveResult.filePath}.pdf`;
  const exportWindow = new BrowserWindow({
    backgroundColor: "#ffffff",
    height: 1280,
    parent: parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined,
    show: false,
    webPreferences: {
      session: getProfileSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    width: 960,
  });

  try {
    const exportUrl = new URL("/markdown-export", getRendererOrigin(event.sender));
    // The hidden window only prints: an embed in it may follow links within its bundle, and opens nothing.
    guardEmbedFrames(exportWindow.webContents, exportUrl.toString());
    exportWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    await exportWindow.loadURL(exportUrl.toString());
    await waitForMarkdownPdfExportPage(exportWindow.webContents);
    await renderMarkdownPdfExportPage(exportWindow.webContents, {
      content: payload.content,
      documentPath: payload.documentPath,
      kind: payload.kind,
      title: payload.title,
      trust: payload.trust,
    });

    // A deck's page size comes from its slides (@page in the export page);
    // slides carry their own numbers, so no footer.
    const pdf = await exportWindow.webContents.printToPDF(
      payload.kind === "slides"
        ? {
            displayHeaderFooter: false,
            margins: { bottom: 0, left: 0, right: 0, top: 0 },
            preferCSSPageSize: true,
            printBackground: true,
          }
        : {
            displayHeaderFooter: true,
            footerTemplate: markdownPdfFooterTemplate(),
            headerTemplate: "<span></span>",
            pageSize: "A4",
            preferCSSPageSize: true,
            printBackground: true,
          },
    );

    await fsp.writeFile(outputPath, pdf);

    return { canceled: false, filePath: outputPath };
  } finally {
    if (!exportWindow.isDestroyed()) {
      exportWindow.close();
    }
  }
}

function dispatchRendererKeydown(webContents, options) {
  if (!webContents || webContents.isDestroyed()) {
    return;
  }

  const script = `window.dispatchEvent(new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ctrlKey: ${options.ctrlKey ? "true" : "false"},
    key: ${JSON.stringify(options.key)},
    metaKey: ${options.metaKey ? "true" : "false"},
    shiftKey: ${options.shiftKey ? "true" : "false"}
  }))`;

  webContents.executeJavaScript(script).catch(() => null);
}

function dispatchRendererTabShortcut(webContents, shiftKey) {
  dispatchRendererKeydown(webContents, {
    ctrlKey: true,
    key: "Tab",
    metaKey: false,
    shiftKey,
  });
}

function dispatchRendererCloseTabShortcut(webContents) {
  const isMac = process.platform === "darwin";

  dispatchRendererKeydown(webContents, {
    ctrlKey: !isMac,
    key: "w",
    metaKey: isMac,
    shiftKey: false,
  });
}

function dispatchCloseTabToFocusedWindow() {
  if (activeSetupWindow && !activeSetupWindow.isDestroyed()) {
    activeSetupWindow.webContents.send("setup:request-close");
    return;
  }
  const focusedWindow = BrowserWindow.getFocusedWindow() ?? mainWindow;

  dispatchRendererCloseTabShortcut(focusedWindow?.webContents);
}

async function openConfigurationWindow(section = "") {
  try {
    const previousConfig = readConfig();
    const updatedConfig = await createSetupWindow({
      mode: "configuration",
      parentWindow: mainWindow,
      section: typeof section === "string" ? section : "",
    });

    if (!updatedConfig) {
      return;
    }

    // The server reads Search preferences while it runs; they need no restart.
    const requiresRestart = Object.keys(updatedConfig).some(
      (key) => key !== "themePreference" && key !== "search" && key !== "markdownEditorThemes" && (key === "aiFunctions"
        ? JSON.stringify(aiPreferencesNeedingRestart(updatedConfig.aiFunctions)) !== JSON.stringify(aiPreferencesNeedingRestart(normalizeAiPreferences(previousConfig.aiFunctions, normalizeOpenRouterModel(previousConfig.openRouterModel))))
        : key === "quickPrompts"
          ? JSON.stringify(updatedConfig.quickPrompts) !== JSON.stringify(normalizeQuickPrompts(previousConfig.quickPrompts))
        : key === "latexSnippets"
          ? JSON.stringify(updatedConfig.latexSnippets) !== JSON.stringify(previousConfig.latexSnippets)
        : key === "smartPaste"
          ? updatedConfig.smartPaste !== normalizeSmartPaste(previousConfig.smartPaste)
        : key === "sourceEditor"
          ? updatedConfig.sourceEditor !== normalizeSourceEditor(previousConfig.sourceEditor)
        : key === "markdownHeadingColor"
          ? updatedConfig.markdownHeadingColor !== normalizeMarkdownHeadingColor(previousConfig.markdownHeadingColor)
        : key === "markdownHeadingPalette"
          ? JSON.stringify(updatedConfig.markdownHeadingPalette) !== JSON.stringify(normalizeMarkdownHeadingPalette(previousConfig.markdownHeadingPalette))
        : key === "markdownBoldLeadIns"
          ? updatedConfig.markdownBoldLeadIns !== normalizeMarkdownBoldLeadIns(previousConfig.markdownBoldLeadIns)
        : updatedConfig[key] !== previousConfig[key]),
    );
    if (!requiresRestart) return;

    const result = await showMessageBox(mainWindow, {
      type: "info",
      buttons: [tm("restartNowButton"), tm("laterButton")],
      cancelId: 1,
      defaultId: 0,
      message: tm("restartMessage", { appName: APP_DISPLAY_NAME }),
      detail: tm("restartDetail"),
      title: tm("preferencesSavedTitle"),
    });

    if (result.response === 0) {
      isQuitting = true;
      app.relaunch();
      app.quit();
    }
  } catch (error) {
    if (error.message !== "Setup was canceled.") {
      dialog.showErrorBox(tm("unableToUpdatePreferences"), error.message);
    }
  }
}

function getAdminRootFromConfig() {
  const config = readConfig();
  const dataDir = typeof config.dataDir === "string" ? config.dataDir : "";

  if (!dataDir) {
    throw new Error("Libera data directory is not configured.");
  }

  return path.join(dataDir, "users", ADMIN_USER);
}

function readDirectoryModeStateFromConfig() {
  try {
    return readDirectoryModeState(getAdminRootFromConfig());
  } catch {
    return { version: 2, folders: [], recent: [] };
  }
}

function recentDirectoryLabel(directoryPath) {
  const home = app.getPath("home");
  const relativeToHome = path.relative(home, directoryPath);
  const shown = relativeToHome && !relativeToHome.startsWith("..") && !path.isAbsolute(relativeToHome)
    ? `~${path.sep}${relativeToHome}`
    : directoryPath;
  // Electron treats "&" as a mnemonic marker on Windows and Linux.
  return shown.replace(/&/g, "&&");
}

// The renderer asks the server to link or remove the folder and refreshes its
// library in place.
function sendDirectoryCommand(command) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  mainWindow.webContents.send("directory:command", command);
}

function showOpenDialogFor(parentWindow, options) {
  return parentWindow ? dialog.showOpenDialog(parentWindow, options) : dialog.showOpenDialog(options);
}

async function showDirectoryDialog(parentWindow) {
  const result = await showOpenDialogFor(parentWindow, {
    buttonLabel: tm("openButton"),
    properties: ["openDirectory", "createDirectory"],
    title: tm("openFolderTitle"),
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

async function showFileDialog(parentWindow) {
  const result = await showOpenDialogFor(parentWindow, {
    // The server decides which file types Libera can open.
    buttonLabel: tm("openButton"),
    properties: ["openFile"],
    title: tm("openFileTitle"),
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

async function chooseDirectoryAndOpen() {
  const directoryPath = await showDirectoryDialog(mainWindow);
  if (directoryPath) sendDirectoryCommand({ type: "open-directory", path: directoryPath });
}

async function chooseFileAndOpen() {
  const filePath = await showFileDialog(mainWindow);
  if (filePath) sendDirectoryCommand({ type: "open-file", path: filePath });
}

/** Map a notebook-relative item path to disk, following linked folders. */
function resolveContextItemPath(relativePath) {
  const { notebook, pathParts } = splitNotebookItemPath(relativePath);
  const adminRoot = getAdminRootFromConfig();
  const folder = findLinkedFolder(readDirectoryModeState(adminRoot), notebook);

  if (folder) {
    const targetPath = path.join(folder.path, ...pathParts);
    assertPathInside(folder.path, targetPath);
    return targetPath;
  }

  const targetPath = path.join(adminRoot, notebook, ...pathParts);
  assertPathInside(adminRoot, targetPath);
  return targetPath;
}

/** A .bib file to tether a notebook's References to: an existing one, or a new one (Save dialog). */
async function chooseBibFile(parentWindow, mode) {
  const filters = [{ name: tm("bibtexFilesFilter"), extensions: ["bib"] }];
  if (mode === "create") {
    const result = await (parentWindow ? dialog.showSaveDialog(parentWindow, {
      title: tm("newBibFileTitle"), buttonLabel: tm("createButton"), defaultPath: path.join(app.getPath("documents"), "references.bib"), filters,
    }) : dialog.showSaveDialog({ title: tm("newBibFileTitle"), buttonLabel: tm("createButton"), defaultPath: path.join(app.getPath("documents"), "references.bib"), filters }));
    if (result.canceled || !result.filePath) return null;
    return path.extname(result.filePath).toLowerCase() === ".bib" ? result.filePath : `${result.filePath}.bib`;
  }
  const result = await showOpenDialogFor(parentWindow, { title: tm("tetherTitle"), buttonLabel: tm("tetherButton"), properties: ["openFile"], filters });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

function installDirectoryModeHandlers() {
  const trustedReferencesSender = (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return window && !window.isDestroyed() && (window === mainWindow || childWindows.has(window)) &&
      event.sender.session === getProfileSession() && event.senderFrame === event.sender.mainFrame &&
      nextServerUrl && isSameOrigin(event.senderFrame.url, nextServerUrl);
  };
  ipcMain.handle("references:choose-bib", (event, mode) => {
    if (!trustedReferencesSender(event)) return null;
    return chooseBibFile(BrowserWindow.fromWebContents(event.sender), mode === "create" ? "create" : "open");
  });
  ipcMain.handle("references:reveal-bib", (event, filePath) => {
    if (!trustedReferencesSender(event) || typeof filePath !== "string" || filePath.includes("\0") || !path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== ".bib") return false;
    try { if (!fs.statSync(filePath).isFile()) return false; } catch { return false; }
    shell.showItemInFolder(filePath);
    return true;
  });
  ipcMain.handle("directory:choose-folder", (event) =>
    showDirectoryDialog(BrowserWindow.fromWebContents(event.sender) ?? mainWindow));
  ipcMain.handle("directory:choose-file", (event) =>
    showFileDialog(BrowserWindow.fromWebContents(event.sender) ?? mainWindow));
  ipcMain.handle("directory:changed", () => {
    const [latest] = readDirectoryModeStateFromConfig().recent;
    if (latest) app.addRecentDocument(latest);
    installApplicationMenu();
  });
}

function installApplicationMenu() {
  applyApplicationIdentity();

  const isMac = process.platform === "darwin";
  const rendererMenus = isMac ? buildRendererAppMenus() : { file: [], editor: [], view: [], app: [] };
  const configurationMenuItem = {
    accelerator: "CmdOrCtrl+,",
    click: () => void openConfigurationWindow(),
    label: tm("preferencesMenuItem"),
  };
  const closeTabMenuItem = {
    accelerator: "CmdOrCtrl+W",
    click: dispatchCloseTabToFocusedWindow,
    label: tm("closeTabMenuItem"),
  };
  const aboutMenuItem = {
    click: showAboutDialog,
    label: tm("aboutMenuItem", { appName: APP_DISPLAY_NAME }),
  };
  const directoryState = readDirectoryModeStateFromConfig();
  const openMenuItems = [
    {
      accelerator: "CmdOrCtrl+O",
      click: () => void chooseFileAndOpen(),
      label: tm("openFileMenuItem"),
    },
    {
      accelerator: "CmdOrCtrl+Shift+O",
      click: () => void chooseDirectoryAndOpen(),
      label: tm("openFolderMenuItem"),
    },
    {
      label: tm("openRecentMenuItem"),
      submenu: directoryState.recent.length
        ? [
            ...directoryState.recent.map((directoryPath) => ({
              click: () => sendDirectoryCommand({ type: "open-directory", path: directoryPath }),
              label: recentDirectoryLabel(directoryPath),
              toolTip: directoryPath,
            })),
            { type: "separator" },
            {
              click: () => sendDirectoryCommand({ type: "clear-recent" }),
              label: tm("clearRecentMenuItem"),
            },
          ]
        : [{ enabled: false, label: tm("noRecentFoldersMenuItem") }],
    },
    {
      label: tm("removeFolderMenuItem"),
      enabled: directoryState.folders.length > 0,
      submenu: directoryState.folders.length
        ? directoryState.folders.map((folder) => ({
            click: () => sendDirectoryCommand({ type: "close-directory", name: folder.name }),
            // Electron treats "&" as a mnemonic marker on Windows and Linux.
            label: folder.name.replace(/&/g, "&&"),
            toolTip: folder.path,
          }))
        : [{ enabled: false, label: tm("noLinkedFoldersMenuItem") }],
    },
    { type: "separator" },
  ];
  const checkForUpdatesMenuItem = {
    click: () => void updaterService.check(),
    enabled: app.isPackaged,
    label: tm("checkForUpdatesMenuItem"),
  };
  const template = [
    ...(isMac
      ? [
          {
            label: APP_DISPLAY_NAME,
            submenu: [
              aboutMenuItem,
              checkForUpdatesMenuItem,
              { type: "separator" },
              configurationMenuItem,
              { type: "separator" },
              { label: tm("servicesMenuItem"), role: "services" },
              { type: "separator" },
              { label: tm("hideAppMenuItem", { appName: APP_DISPLAY_NAME }), role: "hide" },
              { label: tm("hideOthersMenuItem"), role: "hideOthers" },
              { label: tm("showAllMenuItem"), role: "unhide" },
              { type: "separator" },
              { label: tm("quitAppMenuItem", { appName: APP_DISPLAY_NAME }), role: "quit" },
            ],
          },
        ]
      : []),
    {
      label: tm("fileMenu"),
      submenu: [
        ...openMenuItems,
        ...(isMac ? [] : [configurationMenuItem, { type: "separator" }]),
        ...(isMac ? rendererMenus.file : []),
        closeTabMenuItem,
        ...(isMac ? [] : [{ type: "separator" }, { label: tm("quitAppMenuItem", { appName: APP_DISPLAY_NAME }), role: "quit" }]),
      ],
    },
    {
      label: tm("editMenu"),
      submenu: [
        { label: tm("undoMenuItem"), role: "undo" },
        { label: tm("redoMenuItem"), role: "redo" },
        { type: "separator" },
        { label: tm("cutMenuItem"), role: "cut" },
        { label: tm("copyMenuItem"), role: "copy" },
        { label: tm("pasteMenuItem"), role: "paste" },
        { label: tm("pasteAndMatchStyleMenuItem"), role: "pasteAndMatchStyle" },
        { label: tm("deleteMenuItem"), role: "delete" },
        { type: "separator" },
        { label: tm("selectAllMenuItem"), role: "selectAll" },
      ],
    },
    ...(isMac ? rendererMenus.editor : []),
    {
      label: tm("viewMenu"),
      submenu: [
        ...(isMac ? rendererMenus.view : []),
        { label: tm("reloadMenuItem"), role: "reload" },
        { label: tm("forceReloadMenuItem"), role: "forceReload" },
        { type: "separator" },
        { label: tm("resetZoomMenuItem"), role: "resetZoom" },
        { label: tm("zoomInMenuItem"), role: "zoomIn" },
        { label: tm("zoomOutMenuItem"), role: "zoomOut" },
        { type: "separator" },
        { label: tm("toggleFullScreenMenuItem"), role: "togglefullscreen" },
      ],
    },
    ...(isMac ? rendererMenus.app : []),
    ...(isMac
      ? [
          {
            label: tm("windowMenu"),
            submenu: [{ label: tm("minimizeMenuItem"), role: "minimize" }, { label: tm("zoomWindowMenuItem"), role: "zoom" }],
          },
        ]
      : [
          {
            label: tm("helpMenu"),
            submenu: [checkForUpdatesMenuItem, { type: "separator" }, aboutMenuItem],
          },
        ]),
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function installExportHandlers() {
  const standaloneMarkdownFiles = new Map();
  ipcMain.handle("export:markdown-file", async (event, input) => {
    if (!input || typeof input.content !== "string" || typeof input.fileName !== "string") {
      throw new Error("Invalid Markdown file.");
    }
    const previous = standaloneMarkdownFiles.get(input.saveId);
    if (previous && previous.senderId === event.sender.id) {
      await fsp.writeFile(previous.filePath, input.content, "utf8");
      return { canceled: false, saveId: input.saveId, fileName: path.basename(previous.filePath) };
    }
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const result = await dialog.showSaveDialog(parentWindow, {
      defaultPath: path.join(app.getPath("documents"), path.basename(input.fileName)),
      filters: input.textFile ? [] : [{ name: tm("markdownFilter"), extensions: ["md", "markdown"] }],
      title: input.textFile ? tm("saveAsTitle") : tm("saveMarkdownFileTitle"),
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    await fsp.writeFile(result.filePath, input.content, "utf8");
    const saveId = randomBytes(24).toString("hex");
    standaloneMarkdownFiles.set(saveId, { filePath: result.filePath, senderId: event.sender.id });
    event.sender.once("destroyed", () => standaloneMarkdownFiles.delete(saveId));
    return { canceled: false, saveId, fileName: path.basename(result.filePath) };
  });
  ipcMain.handle("export:markdown-pdf", exportMarkdownPdf);
  ipcMain.handle("export:text-file", async (event, input) => {
    if (!input || typeof input.content !== "string" || typeof input.fileName !== "string" || input.content.length > 50 * 1024 * 1024) {
      throw new Error("Invalid text file.");
    }
    const extensions = Array.isArray(input.extensions)
      ? input.extensions.filter((extension) => typeof extension === "string" && /^[a-z0-9]{1,8}$/i.test(extension)).slice(0, 4)
      : [];
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const result = await dialog.showSaveDialog(parentWindow, {
      defaultPath: path.join(app.getPath("documents"), path.basename(input.fileName)),
      filters: extensions.length ? [{ name: typeof input.filterName === "string" ? input.filterName.slice(0, 60) : tm("textFilter"), extensions }] : [],
      title: tm("saveAsTitle"),
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    await fsp.writeFile(result.filePath, input.content, "utf8");
    return { canceled: false, fileName: path.basename(result.filePath) };
  });
}

function getWindowFromIpcEvent(event) {
  // Preferences is a view over the workspace window, not a window of its own.
  const window = BrowserWindow.fromWebContents(event.sender)
    ?? BrowserWindow.getAllWindows().find((candidate) => candidate.contentView.children.some((view) => view.webContents === event.sender));

  return window && !window.isDestroyed() ? window : null;
}

function normalizeNativeMenuString(value, maxLength) {
  if (typeof value !== "string") {
    return "";
  }

  const normalized = value.trim();

  return normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
}

function normalizeNativeMenuCoordinate(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }

  return Math.max(0, Math.round(value));
}

function buildNativeMenuTemplate(items, selectItem, depth = 0) {
  if (!Array.isArray(items) || depth > 3) {
    return [];
  }

  const template = [];

  for (const item of items.slice(0, MAX_NATIVE_MENU_ITEMS)) {
    if (!item || typeof item !== "object") {
      continue;
    }

    if (item.type === "separator") {
      if (template.length && template.at(-1).type !== "separator") {
        template.push({ type: "separator" });
      }

      continue;
    }

    const id = normalizeNativeMenuString(item.id, MAX_NATIVE_MENU_ID_LENGTH);
    const label = normalizeNativeMenuString(item.label, MAX_NATIVE_MENU_LABEL_LENGTH);

    if (!id || !label) {
      continue;
    }

    if (Array.isArray(item.submenu)) {
      const submenu = buildNativeMenuTemplate(item.submenu, selectItem, depth + 1);
      if (submenu.length) template.push({ id, label, enabled: item.enabled !== false, submenu });
      continue;
    }

    const type = NATIVE_MENU_ITEM_TYPES.has(item.type) ? item.type : "normal";
    const menuItem = {
      id,
      label,
      type,
      enabled: item.enabled !== false,
      click: () => selectItem(id),
    };

    if (type === "checkbox" || type === "radio") {
      menuItem.checked = Boolean(item.checked);
    }

    template.push(menuItem);
  }

  while (template.at(-1)?.type === "separator") {
    template.pop();
  }

  return template;
}

// macOS: the focused window's document menus, sent by its renderer
// (src/components/libera/app-menu.ts), keyed by webContents id.
const rendererAppMenus = new Map();
let rendererAppMenusInstalled = false;
let applicationMenuTimer = null;

function appMenuWebContents() {
  const window = BrowserWindow.getFocusedWindow() ?? mainWindow;

  return window && !window.isDestroyed() ? window.webContents : null;
}

function scheduleApplicationMenu() {
  if (applicationMenuTimer) return;
  applicationMenuTimer = setTimeout(() => {
    applicationMenuTimer = null;
    installApplicationMenu();
  }, 50);
}

/**
 * The focused window's menus: File actions, Format, Insert, References, Gallery
 * and Photo (after Edit), View items (above its standard ones), then Tab and AI.
 */
function buildRendererAppMenus() {
  const webContents = appMenuWebContents();
  const menus = webContents ? rendererAppMenus.get(webContents.id) : null;

  if (!menus) {
    return { file: [], editor: [], view: [], app: [] };
  }

  const select = (id) => {
    if (webContents.isDestroyed()) return;
    // IPC carries no user gesture, and full screen and file pickers need one.
    void webContents.executeJavaScript("0", true).catch(() => undefined).finally(() => {
      if (!webContents.isDestroyed()) webContents.send("app-menu:select", id);
    });
  };
  const topLevel = (entries) => entries
    .map(([label, items]) => ({ label, submenu: buildNativeMenuTemplate(items, select) }))
    .filter((menu) => menu.submenu.length);
  const withSeparator = (items) => items.length ? [...items, { type: "separator" }] : [];

  return {
    file: withSeparator(buildNativeMenuTemplate(menus.file, select)),
    editor: topLevel([[tm("formatMenu"), menus.format], [tm("insertMenu"), menus.insert], [tm("referencesMenu"), menus.references], [tm("galleryMenu"), menus.gallery], [tm("photoMenu"), menus.photo]]),
    view: withSeparator(buildNativeMenuTemplate(menus.view, select)),
    app: topLevel([[tm("tabMenu"), menus.tab], [tm("aiMenu"), menus.ai]]),
  };
}

function installRendererAppMenuHandlers() {
  if (process.platform !== "darwin" || rendererAppMenusInstalled) return;
  rendererAppMenusInstalled = true;

  ipcMain.on("app-menu:update", (event, input) => {
    const { sender } = event;
    const id = sender.id;

    if (!rendererAppMenus.has(id)) {
      sender.once("destroyed", () => {
        rendererAppMenus.delete(id);
        scheduleApplicationMenu();
      });
    }

    rendererAppMenus.set(id, {
      file: input?.file,
      format: input?.format,
      insert: input?.insert,
      references: input?.references,
      gallery: input?.gallery,
      photo: input?.photo,
      view: input?.view,
      tab: input?.tab,
      ai: input?.ai,
    });

    if (appMenuWebContents() === sender) scheduleApplicationMenu();
  });
  app.on("browser-window-focus", scheduleApplicationMenu);
}

function installNativeMenuHandlers() {
  ipcMain.handle("menu:popup", (event, input) => {
    let window = getWindowFromIpcEvent(event);

    if (!window) {
      return null;
    }

    // A menu opened from a detached panel arrives from its opener: show it in
    // the pop-out the user is working in. Its coordinates are that window's.
    let frame = event.senderFrame;
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && focused !== window && !focused.isDestroyed() && detachedPanelWindows.get(focused) === window) {
      window = focused;
      frame = null;
    }

    return new Promise((resolve) => {
      let selectedItemId = null;
      const template = buildNativeMenuTemplate(input?.items, (id) => {
        selectedItemId = id;
      });

      if (!template.length) {
        resolve(null);
        return;
      }

      const x = normalizeNativeMenuCoordinate(input?.x);
      const y = normalizeNativeMenuCoordinate(input?.y);
      const popupOptions = {
        window,
        callback: () => resolve(selectedItemId),
      };

      if (typeof x === "number" && typeof y === "number") {
        popupOptions.x = x;
        popupOptions.y = y;
      }

      if (frame) {
        popupOptions.frame = frame;
      }

      Menu.buildFromTemplate(template).popup(popupOptions);
    });
  });
}

function installFileExplorerHandlers() {
  ipcMain.handle("file-explorer:reveal-notebook", async (_event, notebook) => {
    const safeNotebook = assertSafePathSegment(notebook, "Notebook name");
    const adminRoot = getAdminRootFromConfig();
    const folder = findLinkedFolder(readDirectoryModeState(adminRoot), safeNotebook);
    const notebookDirectory = folder?.path ?? path.join(adminRoot, safeNotebook);
    if (!folder) assertPathInside(adminRoot, notebookDirectory);

    const stats = await fsp.stat(notebookDirectory);

    if (!stats.isDirectory()) {
      throw new Error(tm("notebookDirectoryNotFound"));
    }

    const errorMessage = await shell.openPath(notebookDirectory);

    if (errorMessage) {
      throw new Error(errorMessage);
    }
  });

  ipcMain.handle("file-explorer:reveal-item", async (_event, relativePath) => {
    const targetPath = resolveContextItemPath(relativePath);

    const stats = await fsp.stat(targetPath);

    if (!stats.isFile() && !stats.isDirectory()) {
      throw new Error(tm("itemNotFound"));
    }

    shell.showItemInFolder(targetPath);
  });

  ipcMain.handle("clipboard:copy-item-path", async (_event, relativePath, mode) => {
    if (mode !== "relative" && mode !== "absolute") {
      throw new Error("Copy path mode is invalid.");
    }

    const targetPath = resolveContextItemPath(relativePath);

    const stats = await fsp.stat(targetPath);

    if (!stats.isFile()) {
      throw new Error(tm("fileNotFound"));
    }

    await clipboard.writeText(mode === "absolute" ? targetPath : relativePath);
  });
}

function installWindowControlHandlers() {
  function checkpointRoot(event, contextRoot) {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame ||
        new URL(event.senderFrame.url).origin !== new URL(nextServerUrl).origin) {
      throw new Error("Workspace checkpoint sender is invalid.");
    }
    const stateRoot = contextStateRoot(getAdminRootFromConfig(), contextRoot);
    if (!stateRoot) throw new Error("This folder is no longer open in Libera.");
    return stateRoot;
  }
  ipcMain.on("state:ready", (event, ready) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed() || (window !== mainWindow && !childWindows.has(window)) || event.senderFrame !== event.sender.mainFrame) return;
    if (ready === true) statefulContents.add(event.sender); else statefulContents.delete(event.sender);
    if (window === mainWindow) rendererStateReady = ready === true;
  });
  ipcMain.on("workspaces:checkpoint", (event, body, contextRoot) => {
    try {
      // Notebooks and linked folders share the library session.
      writeWorkspaceRecovery(checkpointRoot(event, contextRoot), body);
      event.returnValue = { saved: true };
    } catch (error) {
      event.returnValue = { saved: false, error: error.message };
    }
  });
  ipcMain.handle("workspaces:remember", async (event, body, contextRoot) => {
    try {
      const stateRoot = checkpointRoot(event, contextRoot);
      const localRoot = localWorkspaceRecoveryRoot(getProfileUserData(), stateRoot);
      await writeWorkspaceRecoveryAsync(localRoot, body, stateRoot);
      return { saved: true };
    } catch (error) { return { saved: false, error: error.message }; }
  });
  ipcMain.handle("workspaces:read-recovery", async (event, contextRoot) => {
    const localRoot = localWorkspaceRecoveryRoot(getProfileUserData(), checkpointRoot(event, contextRoot));
    await flushWorkspaceRecovery(localRoot);
    try { return await fsp.readFile(path.join(localRoot, ".libera-workspaces-recovery.json"), "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  });
  ipcMain.handle("search:reveal-index", (_event, filePath) => revealSearchIndex(filePath));

  ipcMain.handle("search:use-existing-index", async (event) => {
    const parentWindow = BrowserWindow.fromWebContents(event.sender);
    if (parentWindow !== mainWindow) return "";
    const filePath = await selectSearchIndexFile(parentWindow, "existing");
    return filePath ? useSearchIndexFile(filePath) : "";
  });

  ipcMain.handle("preferences:open", (event, section) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) return;
    void openConfigurationWindow(section);
  });

  // The sign-in screen lists the users and switches between them.
  function assertProfilesSender(event) {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || !nextServerUrl ||
        !isSameOrigin(event.senderFrame?.url ?? "", nextServerUrl)) {
      throw new Error("This page cannot switch users.");
    }
  }
  ipcMain.handle("profiles:list", (event) => {
    assertProfilesSender(event);
    return listProfiles();
  });
  ipcMain.handle("profiles:switch", (event, id) => {
    assertProfilesSender(event);
    return switchToProfile(id);
  });
  // Normal starts open the last user who signed in.
  ipcMain.handle("profiles:signed-in", async (event) => {
    assertProfilesSender(event);
    const version = profileAuthVersion;
    if (!await hasProfileSession() || version !== profileAuthVersion) throw new Error(tm("signInFirstToManageUsers"));
    profileSignedIn = true;
    await queueProfileMutation(async () => {
      await assertProfileSignedIn();
      writeProfiles(app.getPath("userData"), recordSignIn(readProfileState(), getRunningProfileId()));
    });
  });
  ipcMain.handle("profiles:signed-out", async (event) => {
    assertProfilesSender(event);
    profileAuthVersion += 1;
    profileSignedIn = false;
    await clearLoginCookie(getProfileSession(), nextServerUrl);
  });

  // Windows only; elsewhere Chromium's own font list is complete, so these are empty.
  ipcMain.handle("window:list-user-fonts", () =>
    process.platform === "win32" ? userFonts.listFamilies().catch(() => []) : []);
  ipcMain.handle("window:get-user-font-faces", (_event, families) =>
    process.platform === "win32" && Array.isArray(families) ? userFonts.facesFor(families).catch(() => []) : []);

  ipcMain.handle("window:minimize", (event) => {
    getWindowFromIpcEvent(event)?.minimize();
  });

  ipcMain.handle("window:toggle-maximize", (event) => {
    const window = getWindowFromIpcEvent(event);

    if (!window) {
      return;
    }

    if (window.isMaximized()) {
      window.unmaximize();
      return;
    }

    window.maximize();
  });

  ipcMain.handle("window:close", (event) => {
    getWindowFromIpcEvent(event)?.close();
  });

  // The collapsed left panel leaves only the narrow icon rail, which has no
  // room for the traffic lights, so the renderer hides them while collapsed.
  ipcMain.handle("window:set-buttons-visible", (event, visible) => {
    const window = getWindowFromIpcEvent(event);

    if (process.platform !== "darwin" || !window) {
      return;
    }

    window.setWindowButtonVisibility(visible !== false);
  });

  // Drive the native appearance from the renderer's resolved theme. This makes
  // the macOS vibrancy material render dark in dark mode (and light in light
  // mode), so light text keeps contrast against the glass instead of sitting on
  // a washed-out light material.
  ipcMain.handle("window:set-theme", (_event, theme) => {
    nativeTheme.themeSource =
      theme === "dark" ? "dark" : theme === "light" ? "light" : "system";
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error(tm("unableToChooseLocalPort")));
        }
      });
    });
  });
}

function getNodeExecutable() {
  return process.env.npm_node_execpath || process.env.NODE || "node";
}

/**
 * Where Next.js child-process logs go. Packaged builds have no visible console,
 * so route output to electron-log's main.log (matching collab-host.cjs).
 */
function createServerLogger() {
  if (app.isPackaged) {
    try {
      const electronLog = require("electron-log/main");
      return {
        info: (text) => electronLog.info(text),
        warn: (text) => electronLog.warn(text),
        error: (text) => electronLog.error(text),
      };
    } catch {
      // Fall back to safe stdio writes if electron-log is unavailable.
    }
  }
  return {
    info: (text) => writeSafeStreamLine(process.stdout, text),
    warn: (text) => writeSafeStreamLine(process.stderr, text),
    error: (text) => writeSafeStreamLine(process.stderr, text),
  };
}

/**
 * An HTML embed's frame may navigate only within its bundle (electron/
 * html-embed-policy.cjs). Applied to every window that can render embeds.
 */
function guardEmbedFrames(contents, appUrl) {
  contents.on("will-frame-navigate", (event) => {
    const allowed = embedFrameNavigationAllowed(
      { frameUrl: event.frame?.url ?? "", initiatorUrl: event.initiator?.url ?? "", targetUrl: event.url },
      appUrl,
    );
    if (!allowed) event.preventDefault();
  });
}

function isExternalBrowserUrl(url) {
  try {
    const parsedUrl = new URL(url);

    return parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:";
  } catch {
    return false;
  }
}

/** A mailto: link (the About dialog's Feedback button), handed to the default mail app. */
function isMailtoUrl(url) {
  try {
    return new URL(url).protocol === "mailto:";
  } catch {
    return false;
  }
}

function isSameOrigin(url, appUrl) {
  try {
    return new URL(url).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
}

async function startNextServer(config) {
  const powerStateFile = path.join(app.getPath("temp"), `libera-power-${process.pid}-${randomBytes(8).toString("hex")}.json`);
  disposePowerState?.();
  disposePowerState = publishPowerState(powerMonitor, powerStateFile);
  const appRoot = getAppRoot();
  const mode = process.env.LIBERA_ELECTRON_NEXT_MODE === "dev" ? "dev" : "start";
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const standaloneServer = path.join(appRoot, ".next", "standalone", "server.js");
  const useStandalone = mode === "start" && fs.existsSync(standaloneServer);
  const nextBin = path.join(appRoot, "node_modules", "next", "dist", "bin", "next");
  const env = {
    ...process.env,
    HOSTNAME: "127.0.0.1",
    LIBERA_CONFIG_PATH: getConfigPath(),
    LIBERA_DATA_DIR: config.dataDir,
    LIBERA_ELECTRON: "1",
    LIBERA_POWER_STATE_PATH: powerStateFile,
    LIBERA_SEARCH_WORKER_PATH: path.join(__dirname, "search-worker.mjs"),
    LIBERA_DOCUMENT_OCR_WORKER_PATH: path.join(__dirname, "document-ocr-worker.mjs"),
    LIBERA_TRANSCRIPTION_WORKER_PATH: path.join(__dirname, "transcription-worker.mjs"),
    LIBERA_TTS_WORKER_PATH: path.join(__dirname, "tts-worker.mjs"),
    LIBERA_DETECTION_WORKER_PATH: path.join(__dirname, "detection-worker.py"),
    LIBERA_PYTHON_RUNNER_PATH: path.join(__dirname, "python-runner.py"),
    ...collabHost.environment(),
    LIBERA_YOUR_NAME: normalizeYourName(config.yourName),
    LIBERA_SMART_PASTE: normalizeSmartPaste(config.smartPaste) ? "1" : "0",
    LIBERA_SOURCE_EDITOR: normalizeSourceEditor(config.sourceEditor),
    LIBERA_MARKDOWN_HEADING_COLOR: normalizeMarkdownHeadingColor(config.markdownHeadingColor),
    LIBERA_MARKDOWN_HEADING_PALETTE: JSON.stringify(normalizeMarkdownHeadingPalette(config.markdownHeadingPalette)),
    LIBERA_MARKDOWN_BOLD_LEAD_INS: normalizeMarkdownBoldLeadIns(config.markdownBoldLeadIns) ? "1" : "0",
    LIBERA_MARKDOWN_INLINE_MATH_MARKERS: normalizeMathMarkers(config.markdownInlineMathMarkers, DEFAULT_INLINE_MATH_MARKERS),
    LIBERA_MARKDOWN_BLOCK_MATH_MARKERS: normalizeMathMarkers(config.markdownBlockMathMarkers, DEFAULT_BLOCK_MATH_MARKERS),
    LIBERA_MARKDOWN_EDITOR_FONT_FAMILY: normalizeMarkdownEditorFontFamily(
      config.markdownEditorFontFamily,
    ),
    LIBERA_WYSIWYG_EDITOR_FONT_FAMILY: normalizeWysiwygEditorFontFamily(
      config.wysiwygEditorFontFamily,
    ),
    LIBERA_RENDERED_MARKDOWN_FONT_FAMILY: normalizeRenderedMarkdownFontFamily(
      config.renderedMarkdownFontFamily,
    ),
    LIBERA_MARKDOWN_BASE_FONT_SIZE: String(
      normalizeMarkdownBaseFontSize(config.markdownBaseFontSize),
    ),
    LIBERA_MARKDOWN_BASE_LINE_HEIGHT: String(
      normalizeMarkdownBaseLineHeight(config.markdownBaseLineHeight),
    ),
    LIBERA_MARKDOWN_PDF_BASE_FONT_SIZE: String(
      normalizeMarkdownBaseFontSize(config.markdownPdfBaseFontSize),
    ),
    LIBERA_MARKDOWN_PDF_BASE_LINE_HEIGHT: String(
      normalizeMarkdownBaseLineHeight(config.markdownPdfBaseLineHeight),
    ),
    LIBERA_PASSWORD_HASH: config.passwordHash,
    LIBERA_OPENROUTER_MODEL: normalizeOpenRouterModel(config.openRouterModel),
    ...aiPreferencesEnvironment(config.aiFunctions, normalizeOpenRouterModel(config.openRouterModel)),
    LIBERA_SESSION_SECRET: config.sessionSecret,
    LIBERA_THEME: normalizeThemePreference(config.themePreference),
    LIBERA_LOCALE: resolveInterfaceLocale(config),
    NODE_ENV: mode === "dev" ? "development" : "production",
    OPENAI_API_KEY: config.openaiApiKey,
    PORT: String(port),
  };
  const launch = resolveNextServerLaunch({
    appRoot,
    mode,
    port,
    useStandalone,
    standaloneServer,
    runnerPath: path.join(__dirname, "standalone-server-runner.cjs"),
    nextBin,
    nodeExecutable: getNodeExecutable(),
    electronExecutable: process.execPath,
    env,
  });

  const serverLog = createServerLogger();
  const outputCollector = createServerOutputCollector({
    prefix: "[next]",
    writeStdout: (line) => serverLog.info(line),
    writeStderr: (line) => serverLog.error(line),
  });

  nextProcess = spawn(launch.command, launch.args, launch.options);

  nextProcess.stdout.on("data", (chunk) => {
    outputCollector.pushStdout(chunk);
  });

  nextProcess.stderr.on("data", (chunk) => {
    outputCollector.pushStderr(chunk);
  });

  const serverProcess = nextProcess;
  let serverReady = false;
  serverProcess.on("error", (error) => {
    serverLog.error(`[next] ${error.message}`);
  });
  serverProcess.on("exit", (code, signal) => {
    outputCollector.flush();
    if (nextProcess === serverProcess) {
      nextProcess = null;
    }
    if (serverReady && !isQuitting) {
      const exitReason = String(signal ?? code);
      const recentStderr = outputCollector.getRecentStderr();
      serverLog.error(
        `[next] Server exited unexpectedly (${exitReason}).${recentStderr ? `\n${recentStderr}` : ""}`,
      );
      const baseDetail = tm("serverStoppedDetail", { exitCode: exitReason });
      const detail = recentStderr ? `${baseDetail}\n\n${recentStderr}` : baseDetail;
      dialog.showErrorBox(
        tm("serverStoppedTitle", { appName: APP_DISPLAY_NAME }),
        detail,
      );
      void quitAfterServerCrash();
    }
  });

  // `next dev` compiles on the first request; a cold webpack build of "/" takes
  // over 2 minutes on a slow disk, so allow far longer than a production start.
  await waitForServer(url, {
    child: serverProcess,
    timeoutMs: mode === "dev" ? 600_000 : undefined,
    getRecentStderr: () => outputCollector.getRecentStderr(),
  });
  serverReady = true;

  const latestCollabUrl = collabHost.environment().LIBERA_COLLAB_HOST_URL;
  if (latestCollabUrl && latestCollabUrl !== env.LIBERA_COLLAB_HOST_URL) {
    sendServerEnvUpdate(serverProcess, "LIBERA_COLLAB_HOST_URL", latestCollabUrl);
  }

  return url;
}

// Describe the native "liquid glass" backdrop available on this platform.
// macOS uses NSVisualEffectView vibrancy; Windows 11 22H2+ uses the acrylic
// system backdrop. Everything else falls back to the opaque UI.
function getDesktopGlass() {
  if (process.platform === "darwin") {
    return { platform: "darwin", enabled: true };
  }

  if (process.platform === "win32") {
    const buildNumber = Number.parseInt(os.release().split(".")[2] ?? "", 10);
    return { platform: "win32", enabled: Number.isFinite(buildNumber) && buildNumber >= 22621 };
  }

  return { platform: process.platform, enabled: false };
}

async function createMainWindow(url) {
  // Require a fresh sign-in without erasing host-scoped appearance preferences.
  await clearLoginCookie(getProfileSession(), url);

  const glass = getDesktopGlass();
  const isMacGlass = glass.enabled && glass.platform === "darwin";
  const isWindowsGlass = glass.enabled && glass.platform === "win32";

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    icon: getIconPath(),
    minWidth: 960,
    minHeight: 640,
    // Native boolean options must be explicit: passing undefined can coerce to
    // false and disable resizing/zoom and native fullscreen on macOS.
    minimizable: true,
    movable: true,
    resizable: true,
    maximizable: true,
    fullscreenable: true,
    autoHideMenuBar: isWindowsGlass,
    title: APP_DISPLAY_NAME,
    show: !isWindowsGlass,
    accentColor: isWindowsGlass ? false : undefined,
    backgroundColor: glass.enabled ? "#00000000" : undefined,
    // On Windows, hidden titleBarStyle makes this internally frameless;
    // thickFrame retains the native resize border, shadow and animations.
    frame: true,
    thickFrame: true,
    // transparent:true forces thickFrame off in Electron. Use the acrylic
    // backdrop with transparent web content instead of a transparent HWND.
    transparent: false,
    // Preserve macOS traffic lights; Windows uses the app's existing controls.
    titleBarStyle: glass.enabled ? "hidden" : undefined,
    // Vertically centre the traffic lights in the 36px (.libera-titlebar) drag
    // strip: (36 - 12) / 2 = 12.
    trafficLightPosition: isMacGlass ? { x: 16, y: 12 } : undefined,
    vibrancy: isMacGlass ? "under-window" : undefined,
    // An unfocused window stops compositing the live blur behind it.
    visualEffectState: isMacGlass ? "followWindow" : undefined,
    backgroundMaterial: isWindowsGlass ? "acrylic" : undefined,
    webPreferences: {
      session: getProfileSession(),
      contextIsolation: true,
      nodeIntegration: false,
      // The renderer shows collaborators' content (security §7): keep it in
      // Chromium's sandbox. Electron 20+ sandboxes by default, but saying so
      // here stops a later preload change from silently turning it off. The
      // preload uses only sandbox-safe modules (electron's contextBridge,
      // ipcRenderer, webFrame) and process.argv/platform; workspace
      // checkpoints keep using ipcRenderer.sendSync, which works sandboxed.
      // scripts/collab/p4d-sandbox.test.ts loads it in a sandboxed window.
      sandbox: true,
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: [
        `--libera-platform=${glass.platform}`,
        `--libera-glass=${glass.enabled ? "1" : "0"}`,
      ],
    },
  });

  // Electron disables native visual pinch by default. Let Chromium magnify the
  // existing surface without PDF.js rendering or cancellable wheel listeners.
  const enableNativePinch = (contents) => {
    contents.on("did-finish-load", () => {
      void contents.setVisualZoomLevelLimits(1, 4).catch((error) => {
        console.error("Could not enable native pinch zoom", error);
      });
    });
  };
  enableNativePinch(mainWindow.webContents);

  mainWindow.setMenuBarVisibility(!isWindowsGlass);
  let closingAfterFlush = false;
  let closeFlush = null;
  mainWindow.on("close", (event) => {
    if (shutdownComplete || closingAfterFlush || (!rendererStateReady && !statefulContents.size)) return;
    event.preventDefault();
    if (closeFlush) return;
    const closingWindow = mainWindow;
    closeFlush = flushAppState().then(async () => {
      if (!await closeChildWindows()) { closingWindow.emit("profile-close-failed"); return; }
      if (closingWindow.isDestroyed()) return;
      closingAfterFlush = true;
      try {
        closingWindow.close();
      } finally {
        // beforeunload may cancel closing because an editor has unsaved text.
        closingAfterFlush = false;
      }
    }).catch((error) => {
      closingWindow.emit("profile-close-failed");
      if (!isQuitting) dialog.showErrorBox(tm("couldNotSaveSession"), error.message);
    }).finally(() => { closeFlush = null; });
  });
  const mainContents = mainWindow.webContents;
  mainContents.on("did-start-loading", () => { rendererStateReady = false; statefulContents.delete(mainContents); });
  mainWindow.on("closed", () => {
    // BrowserWindow.webContents throws after destruction, even with optional
    // chaining. Clear both references before quit re-enters the save path.
    rendererStateReady = false;
    statefulContents.delete(mainContents);
    mainWindow = null;
    if (quitRequested) app.quit();
  });
  if (isWindowsGlass) {
    maintainWindowsBackdrop(mainWindow, nativeTheme);
    mainWindow.once("ready-to-show", () => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.show();
      }
    });
  }

  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (
      input.type !== "keyDown" ||
      input.key !== "Tab" ||
      !input.control ||
      input.meta ||
      input.alt
    ) {
      return;
    }

    event.preventDefault();
    dispatchRendererTabShortcut(mainWindow.webContents, Boolean(input.shift));
  });
  // Same-origin pages the renderer may open as child windows: duplicated
  // Markdown previews, duplicated PDF/image tabs and popped-out LaTeX PDFs.
  const childWindowSizes = new Map([["/markdown-preview", [900, 800]], ["/file-window", [1000, 850]], ["/latex-pdf-window", [900, 1000]]]);
  const childWindowSize = (targetUrl) =>
    isSameOrigin(targetUrl, url) ? childWindowSizes.get(new URL(targetUrl).pathname) : undefined;
  guardEmbedFrames(mainWindow.webContents, url);
  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl, frameName, referrer }) => {
    // The detached AI panel: an empty window the page renders the panel into.
    if (DETACHED_PANEL_FRAME_NAMES.has(frameName) && (targetUrl === "about:blank" || targetUrl === "")) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 480,
          height: 820,
          minWidth: 320,
          minHeight: 400,
          title: APP_DISPLAY_NAME,
          icon: getIconPath(),
          frame: true,
          transparent: false,
          titleBarStyle: "default",
          autoHideMenuBar: true,
          backgroundColor: nativeTheme.shouldUseDarkColors ? "#1f1f1f" : "#ffffff",
          webPreferences: {
            session: getProfileSession(),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }
    // A popup of an embedded page: https goes to the system browser, nothing else opens.
    const embedPopup = embedPopupAction({ url: targetUrl, referrerUrl: referrer?.url }, url);
    if (embedPopup) {
      if (embedPopup === "external") void shell.openExternal(targetUrl);
      return { action: "deny" };
    }
    const size = childWindowSize(targetUrl);
    if (size) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: size[0],
          height: size[1],
          minWidth: 360,
          minHeight: 300,
          frame: true,
          transparent: false,
          titleBarStyle: "default",
          autoHideMenuBar: true,
          webPreferences: {
            session: getProfileSession(),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            // Pop-outs need persistence even when collaboration is off.
            preload: path.join(__dirname, "preload.cjs"),
          },
        },
      };
    }
    if (isExternalBrowserUrl(targetUrl)) {
      void shell.openExternal(targetUrl);
    }

    return { action: "deny" };
  });
  mainWindow.webContents.on("did-create-window", (child, { frameName }) => {
    trackChildWindow(child);
    if (DETACHED_PANEL_FRAME_NAMES.has(frameName)) {
      const opener = mainWindow;
      detachedPanelWindows.set(child, opener);
      child.on("closed", () => detachedPanelWindows.delete(child));
    }
    enableNativePinch(child.webContents);
    child.setMenuBarVisibility(false);
    guardEmbedFrames(child.webContents, url);
    child.webContents.setWindowOpenHandler(({ url: targetUrl, referrer }) => {
      const embedPopup = embedPopupAction({ url: targetUrl, referrerUrl: referrer?.url }, url);
      if (embedPopup) {
        if (embedPopup === "external") void shell.openExternal(targetUrl);
        return { action: "deny" };
      }
      if (isExternalBrowserUrl(targetUrl) && !isSameOrigin(targetUrl, url)) {
        void shell.openExternal(targetUrl);
      }
      return { action: "deny" };
    });
    child.webContents.on("will-navigate", (event, targetUrl) => {
      if (childWindowSize(targetUrl)) return;
      event.preventDefault();
      if (isExternalBrowserUrl(targetUrl) && !isSameOrigin(targetUrl, url)) {
        void shell.openExternal(targetUrl);
      }
    });
  });
  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (isSameOrigin(targetUrl, url)) {
      return;
    }

    event.preventDefault();

    if (isExternalBrowserUrl(targetUrl) || isMailtoUrl(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
  });
  mainWindow.loadURL(url);
}

async function validateStartupStorage(config) {
  try {
    assertProfileStorageAvailable(config);
    return config;
  } catch (error) {
    const result = await showMessageBox(null, {
      type: "error", title: tm("userFoldersOverlapTitle"), message: tm("userFoldersOverlapMessage"),
      detail: error.message, buttons: [tm("openPreferencesButton"), tm("quitButton")], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (result.response !== 0) throw new Error("Setup was canceled.");
    const repaired = await createSetupWindow({ mode: "configuration", section: "general" });
    if (!repaired) throw new Error("Setup was canceled.");
    // One repair attempt, then stop. Never restart servers or reopen a dialog
    // repeatedly if external changes keep the configuration invalid.
    assertProfileStorageAvailable(repaired);
    return repaired;
  }
}

// Preferences (setup.html) asks for its messages synchronously, before it renders. The language is fixed for the
// session: a change made in Preferences applies after the restart prompt, so menus and dialogs need no live rebuild.
function installI18nHandlers() {
  ipcMain.on("i18n:setup", (event) => {
    event.returnValue = i18n.setupPayload();
  });
}

async function bootstrap() {
  if (!hasInstanceLock) return;
  try {
    applyApplicationIdentity();
    installI18nHandlers();

    if (process.platform === "darwin") {
      app.dock.setIcon(getIconPath());
    }

    let config = readConfig();
    i18n.setLocale(resolveInterfaceLocale(config));
    if (startupProfileError) {
      dialog.showErrorBox(tm("couldNotOpenUserSettingsTitle"), tm("couldNotOpenUserSettingsDetail", { name: startupProfileError.name }));
    }

    if (!isConfigComplete(config)) {
      config = await createSetupWindow({ mode: "setup" });
    }
    config = await validateStartupStorage(config);
    // First-run setup may have chosen a language.
    i18n.setLocale(resolveInterfaceLocale(config));

    // Before Next, so the control API's URL and token are in Next's env.
    await collabHost.start(config).catch((error) => {
      console.error(`Collaboration is unavailable: ${error.message}`);
    });
    if (isQuitting) return;
    const url = await startNextServer(config);
    if (isQuitting) return;
    nextServerUrl = url;
    runningSessionSecret = config.sessionSecret;
    installExportHandlers();
    installNativeMenuHandlers();
    installRendererAppMenuHandlers();
    installFileExplorerHandlers();
    installDirectoryModeHandlers();
    installWindowControlHandlers();
    installApplicationMenu();
    await createMainWindow(url);
    startupInProgress = false;
    updaterService.initialize();
  } catch (error) {
    if (isQuitting) return;
    if (error.message !== "Setup was canceled.") {
      dialog.showErrorBox(tm("unableToStartTitle", { appName: APP_DISPLAY_NAME }), error.message);
    }

    app.quit();
  }
}

app.on("ready", bootstrap);

function prepareToQuit() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    await flushAppState();
    isQuitting = true;
    updaterService.dispose();
    disposePowerState?.();
    disposePowerState = null;
    // The host flushes its SQLite work and closes before Next goes away.
    await collabHost.stop().catch((error) => {
      console.error(`Could not stop the collaboration host: ${error.message}`);
    });
    await stopProcessTree(nextProcess).catch((error) => {
      console.error(`Could not stop the Next.js server: ${error.message}`);
    });
    nextProcess = null;
    shutdownComplete = true;
  })().catch((error) => {
    shutdownPromise = null;
    isQuitting = false;
    throw error;
  });
  return shutdownPromise;
}

/**
 * Tears down the app after the local Next.js server exits unexpectedly.
 * Runs a best-effort state flush (so local IPC recovery checkpoints can still
 * write even though HTTP flushes to the dead server will fail), stops sibling
 * services, and destroys open windows so a dead backend cannot trap closing.
 */
function quitAfterServerCrash() {
  if (shutdownComplete) {
    app.quit();
    return Promise.resolve();
  }
  const cleanup = (async () => {
    isQuitting = true;
    await flushAppState().catch(() => undefined);
    updaterService.dispose();
    disposePowerState?.();
    disposePowerState = null;
    await collabHost.stop().catch((error) => {
      console.error(`Could not stop the collaboration host: ${error.message}`);
    });
    await stopProcessTree(nextProcess).catch((error) => {
      console.error(`Could not stop the Next.js server: ${error.message}`);
    });
    nextProcess = null;
    shutdownComplete = true;
    for (const child of [...childWindows]) {
      if (!child.isDestroyed()) child.destroy?.();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy?.();
    }
    app.quit();
  })();
  shutdownPromise = cleanup;
  return cleanup;
}

async function flushAppState() {
  const contents = new Set(statefulContents);
  if (rendererStateReady && mainWindow && !mainWindow.isDestroyed()) contents.add(mainWindow.webContents);
  const results = await Promise.allSettled([...contents].map((item) => requestStateFlush(item, ipcMain)));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

function trackChildWindow(child) {
  childWindows.add(child);
  const contents = child.webContents;
  let closingAfterFlush = false;
  let closeFlush = null;
  contents.on("did-start-loading", () => statefulContents.delete(contents));
  child.on("closed", () => { childWindows.delete(child); statefulContents.delete(contents); });
  child.on("close", (event) => {
    if (shutdownComplete || closingAfterFlush || !statefulContents.has(contents)) return;
    event.preventDefault();
    if (closeFlush) return;
    closeFlush = requestStateFlush(contents, ipcMain).then(() => {
      if (child.isDestroyed()) return;
      closingAfterFlush = true;
      try { child.close(); } finally { closingAfterFlush = false; }
    }).catch((error) => {
      child.emit("profile-close-failed");
      dialog.showErrorBox(tm("couldNotSaveSession"), error.message);
    }).finally(() => { closeFlush = null; });
  });
}

async function closeChildWindows() {
  for (const child of childWindows) {
    if (child.isDestroyed()) continue;
    const accepted = await new Promise((resolve, reject) => {
      const contents = child.webContents;
      const cleanup = () => {
        child.removeListener("closed", closed);
        child.removeListener("profile-close-failed", cancelled);
        contents.removeListener("will-prevent-unload", cancelled);
      };
      const finish = (value) => { cleanup(); resolve(value); };
      const closed = () => finish(true);
      const cancelled = () => finish(false);
      child.once("closed", closed);
      child.once("profile-close-failed", cancelled);
      contents.once("will-prevent-unload", cancelled);
      try { child.close(); } catch (error) { cleanup(); reject(error); }
    });
    if (!accepted) return false;
  }
  return true;
}

app.on("before-quit", (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (pendingProfileSwitch) return;
  // Let beforeunload accept or cancel closing while the server still runs.
  // Once the main window closes, the next quit finishes server shutdown.
  if (mainWindow && !mainWindow.isDestroyed()) {
    quitRequested = true;
    mainWindow.close();
    return;
  }
  void prepareToQuit().then(() => app.quit()).catch((error) => {
    dialog.showErrorBox(tm("couldNotSaveSession"), error.message);
  });
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => app.quit());
}

app.on("window-all-closed", () => {
  if (!startupInProgress) app.quit();
});
