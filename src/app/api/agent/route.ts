import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { NextRequest } from "next/server";
import { jsonError, requireAuth } from "@/lib/api";
import { getAiChatModels, getAiCustomInstruction, getAiFunctionOptions, getDefinitionsOptions, isPromptCachingEnabled } from "@/lib/ai-preferences";
import { galleryPhotoIdFromSource, isChatReasoningEffort, validateChatMessages, type ChatMessage } from "@/lib/document-chat";
import { getConfiguredMarkdownPreferences } from "@/lib/markdown-preferences-config";
import { isCollabEnabled, listProjects } from "@/lib/collab/host-client";
import { isSharedNotebookPath } from "@/lib/collab/shared-notebook";
import { readSharedText } from "@/lib/collab/shared-writes";
import { mathMarkerSystemInstruction } from "@/lib/math-markers";
import { agentConversation } from "@/lib/agent/conversation";
import { galleryImageModel, galleryReference, generateImageTool, type GalleryReference, type GalleryRunState } from "@/lib/agent/generate-image";
import { listNotebookNames, resolveLibraryPath, statLibraryPath } from "@/lib/agent/library";
import { getModelProfile } from "@/lib/agent/model";
import { buildAgentEnvironment, buildAgentSystemPrompt } from "@/lib/agent/prompt";
import { DEFAULT_RUN_LIMITS, runAgent } from "@/lib/agent/runner";
import { RunSnapshots } from "@/lib/agent/snapshots";
import { AGENT_SKILLS } from "@/lib/agent/skills";
import { DEFINITIONS_SKILL } from "@/lib/agent/skills/extract-definitions";
import { toolsForPermission, type ToolContext } from "@/lib/agent/tools";
import { createAgentT } from "@/lib/agent/translate";
import { fitAgentEvent, isAgentPermission, type AgentEvent } from "@/lib/agent/types";
import { resolveLocale } from "@/lib/i18n/server-locale";

export const runtime = "nodejs";

const MAX_BODY_CHARS = 64_000_000;
const MAX_DRAFTS_CHARS = 30_000_000;
const CONVENTIONS_FILE = "AGENT_NOTES.md";
const MAX_CONVENTIONS_CHARS = 16_000;

type AgentRequestBody = {
  messages?: unknown;
  model?: unknown;
  sessionId?: unknown;
  reasoningEffort?: unknown;
  permission?: unknown;
  activeFile?: unknown;
  openFiles?: unknown;
  drafts?: unknown;
  notebook?: unknown;
  webSearch?: unknown;
  /** Manual review: the run's changes wait for the user's review (src/lib/agent/review-store.ts). */
  review?: unknown;
  /** A skill to load before the run starts, e.g. "fact-check-citations" from a Fact-check button. */
  skill?: unknown;
  /** Set while the photo gallery is on screen: `album` is the album in view, if any. */
  gallery?: unknown;
};

/** The run's reference photo, as the panel chose it: a photo of the conversation (`photoId`) or a gallery photo. */
type GalleryReferenceRequest = { photoId: string } | { galleryId: string };

function parseGallery(value: unknown): { album: { id: string; name: string } | null; reference?: GalleryReferenceRequest } | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const { album, reference } = value as { album?: unknown; reference?: unknown };
  let extra: { reference?: GalleryReferenceRequest } = {};
  if (reference !== undefined && reference !== null) {
    const { photoId, galleryId } = reference as { photoId?: unknown; galleryId?: unknown };
    const valid = (entry: unknown): entry is string => typeof entry === "string" && /^[\w-]{1,128}$/.test(entry);
    if (valid(photoId) && galleryId === undefined) extra = { reference: { photoId } };
    else if (valid(galleryId) && photoId === undefined) extra = { reference: { galleryId } };
    else return undefined;
  }
  if (album === undefined || album === null) return { album: null, ...extra };
  const { id, name } = album as { id?: unknown; name?: unknown };
  if (typeof id !== "string" || !id || id.length > 255 || typeof name !== "string" || name.length > 255) return undefined;
  return { album: { id, name }, ...extra };
}

/**
 * The reference photo's image. A photo of the conversation counts as attached
 * when the newest message carries it; one from the gallery is read from disk.
 */
async function resolveReference(request: GalleryReferenceRequest, messages: ChatMessage[]): Promise<GalleryReference | null> {
  if ("galleryId" in request) {
    const found = await galleryReference(request.galleryId);
    if (!found) return null;
    const attached = messages.at(-1)?.photos?.some((photo) => galleryPhotoIdFromSource(photo.source) === request.galleryId);
    return attached ? { ...found, origin: "attached" } : found;
  }
  for (const [index, message] of messages.entries()) {
    const photo = message.role === "user" ? message.photos?.find((entry) => entry.id === request.photoId) : undefined;
    if (photo) return { name: photo.name, dataUrl: photo.dataUrl, origin: index === messages.length - 1 ? "attached" : "earlier", ...(galleryPhotoIdFromSource(photo.source) ? { galleryId: galleryPhotoIdFromSource(photo.source) } : {}) };
  }
  return null;
}

function isPathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 500 && value.every((item) => typeof item === "string" && item.length > 0 && item.length <= 4_096);
}

function isDraftMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  let total = 0;
  for (const [key, draft] of Object.entries(value)) {
    if (key.length > 4_096 || typeof draft !== "string") return false;
    total += draft.length;
  }
  return total <= MAX_DRAFTS_CHARS;
}

/** Normalize client paths; drop anything that is not a file in the library. */
async function libraryFiles(paths: string[], notebooks: string[]) {
  const files: string[] = [];
  for (const candidate of paths) {
    try {
      const resolved = await resolveLibraryPath(candidate, { notebooks });
      if (resolved.pathParts.length && !files.includes(resolved.path)) files.push(resolved.path);
    } catch { /* Untitled drafts and gallery photos have no library path. */ }
  }
  return files;
}

async function readConventions(notebook: string | null, notebooks: string[]) {
  if (!notebook) return undefined;
  try {
    const resolved = await resolveLibraryPath(`${notebook}/${CONVENTIONS_FILE}`, { notebooks });
    // In a shared notebook the file is a shared document written by
    // collaborators: read its live text when the host can serve it.
    const shared = isSharedNotebookPath(resolved.path);
    const text = shared
      ? await readSharedText(resolved.path).then((result) => result.text, () => readFile(resolved.absolutePath, "utf8"))
      : await readFile(resolved.absolutePath, "utf8");
    if (!text.trim()) return undefined;
    return { path: resolved.path, text: text.slice(0, MAX_CONVENTIONS_CHARS), truncated: text.length > MAX_CONVENTIONS_CHARS, ...(shared ? { shared: true } : {}) };
  } catch { return undefined; }
}

/** The shared notebooks in the library, with the user's role when the collab host answers. */
async function sharedNotebooks(notebooks: string[]) {
  const shared = notebooks.filter((name) => isSharedNotebookPath(name));
  if (!shared.length) return [];
  const roles = new Map<string, string>();
  if (isCollabEnabled()) {
    try { for (const project of await listProjects()) roles.set(project.notebook, project.revoked ? "access revoked" : project.role); }
    catch { /* The host is down; the tools report it if the agent tries to write. */ }
  }
  return shared.map((name) => ({ notebook: name, ...(roles.has(name) ? { role: roles.get(name) } : {}) }));
}

export async function POST(request: NextRequest) {
  const authError = requireAuth(request);
  if (authError) return authError;
  // Notices the user reads are in the interface language; "Invalid …" refusals mean a bug in the client, not a user mistake.
  const t = await createAgentT(await resolveLocale());
  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS) return jsonError(t("route.requestTooLarge"), 413);
  let body: AgentRequestBody | null;
  try { body = JSON.parse(raw); } catch { return jsonError("Invalid agent request.", 400); }
  if (!body || !validateChatMessages(body.messages) || body.messages.at(-1)?.role !== "user") return jsonError("Invalid chat messages.", 400);
  if (body.sessionId !== undefined && (typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 256)) return jsonError("Invalid chat session.", 400);
  if (body.reasoningEffort !== undefined && !isChatReasoningEffort(body.reasoningEffort)) return jsonError("Invalid reasoning effort.", 400);
  if (!isAgentPermission(body.permission)) return jsonError("Invalid agent permission.", 400);
  if (body.activeFile !== undefined && body.activeFile !== null && typeof body.activeFile !== "string") return jsonError("Invalid active file.", 400);
  if (body.notebook !== undefined && body.notebook !== null && typeof body.notebook !== "string") return jsonError("Invalid notebook.", 400);
  if (!isPathList(body.openFiles ?? [])) return jsonError("Invalid open files.", 400);
  if (!isDraftMap(body.drafts ?? {})) return jsonError(t("route.draftsTooLarge"), 413);
  if (body.webSearch !== undefined && typeof body.webSearch !== "boolean") return jsonError("Invalid web search setting.", 400);
  const allowWebSearch = body.webSearch === true;
  if (body.review !== undefined && typeof body.review !== "boolean") return jsonError("Invalid review setting.", 400);
  // Shared notebooks need no review here: changes there are already suggestions.
  const manualReview = body.review === true && body.permission !== "read-only";
  if (body.skill !== undefined && (typeof body.skill !== "string" || !AGENT_SKILLS.some((skill) => skill.name === body.skill))) return jsonError("Invalid skill.", 400);
  const preloadedSkill = AGENT_SKILLS.find((skill) => skill.name === body.skill);
  const gallery = parseGallery(body.gallery);
  if (gallery === undefined) return jsonError("Invalid gallery.", 400);

  const options = getAiFunctionOptions("chat");
  // Preferences → AI → Generate Definitions, when set, wins over the AI panel's choice.
  const definitions = preloadedSkill?.name === DEFINITIONS_SKILL ? getDefinitionsOptions() : null;
  const model = definitions?.model || (body.model === undefined ? options.model : body.model);
  if (typeof model !== "string" || !getAiChatModels().includes(model)) return jsonError("Invalid chat model.", 400);
  const promptCaching = isPromptCachingEnabled(model);

  const permission = body.permission;
  const notebooks = await listNotebookNames();
  // The gallery covers the editors: the files open behind it are not the run's context.
  const openFiles = gallery ? [] : await libraryFiles((body.openFiles ?? []) as string[], notebooks);
  const [activeFile] = !gallery && body.activeFile ? await libraryFiles([body.activeFile as string], notebooks) : [];
  const requestedNotebook = typeof body.notebook === "string" && notebooks.includes(body.notebook) ? body.notebook : null;
  const notebook = activeFile ? activeFile.split("/")[0] : requestedNotebook;
  // In the gallery the agent works with photos, so it needs no notebook.
  if (permission === "notebook" && !notebook && !gallery) return jsonError(t("route.selectNotebook"), 400);
  // In a shared notebook "notebook" is "Suggest in notebook": every change
  // there is a suggestion others review (plan M3.4), so it needs no refusal.

  // Only drafts of files that are open and differ from disk matter. A shared
  // tab's text is a mirror of the shared document, which the agent reads
  // from the collab host instead.
  const drafts = new Map<string, string>();
  for (const [draftPath, draft] of Object.entries((body.drafts ?? {}) as Record<string, string>)) {
    const [resolved] = await libraryFiles([draftPath], notebooks);
    if (resolved && openFiles.includes(resolved) && !isSharedNotebookPath(resolved)) drafts.set(resolved, draft);
  }

  // Which notebooks are shared now: the run refuses writes to one whose sharing changes meanwhile (its rules differ).
  const sharedNotebooksAtStart = new Set(notebooks.filter((name) => isSharedNotebookPath(name)));

  const fileExists = new Map<string, boolean>();
  for (const message of body.messages) {
    for (const context of message.contexts ?? []) {
      if (context.kind !== "document" || fileExists.has(context.path)) continue;
      try {
        const resolved = await resolveLibraryPath(context.path, { notebooks });
        fileExists.set(context.path, !!(await statLibraryPath(resolved))?.isFile());
      } catch { fileExists.set(context.path, false); }
    }
  }

  const imageModel = gallery ? await galleryImageModel(request.signal) : null;
  const reference = gallery?.reference ? await resolveReference(gallery.reference, body.messages) : null;
  const environment = buildAgentEnvironment({
    date: new Date().toISOString().slice(0, 10),
    permission,
    notebook,
    notebooks,
    activeFile: activeFile ?? null,
    openFiles,
    unsavedFiles: new Set(drafts.keys()),
    conventions: await readConventions(notebook, notebooks),
    sharedNotebooks: await sharedNotebooks(notebooks),
    webSearch: allowWebSearch,
    manualReview,
    ...(gallery && imageModel ? { gallery: { album: gallery.album?.name ?? null, model: imageModel.name === imageModel.id ? imageModel.id : `${imageModel.name} (${imageModel.id})`, references: imageModel.references, reference: reference ? { name: reference.name, origin: reference.origin } : gallery.reference ? "missing" : null } } : {}),
  });
  const system = buildAgentSystemPrompt({
    permission,
    mathInstruction: mathMarkerSystemInstruction(getConfiguredMarkdownPreferences()),
    customInstruction: getAiCustomInstruction("chat"),
    skills: AGENT_SKILLS,
  });
  const loadedSkills = new Set<string>();
  let newest = environment;
  if (preloadedSkill) {
    // Preloaded as if the model had called Skill: its instructions go with
    // the request (the system prompt stays the same), its tools are offered.
    const unavailable = preloadedSkill.unavailable?.({ notebook } as ToolContext);
    if (unavailable) newest = `${environment}

<skill name="${preloadedSkill.name}" available="false">
${unavailable}
</skill>`;
    else {
      loadedSkills.add(preloadedSkill.name);
      const skillInstruction = definitions ? getAiCustomInstruction("definitions").trim() : "";
      newest = `${environment}

<skill name="${preloadedSkill.name}" loaded="true">
The user started this request from a button that loaded this skill. Follow it; its tools are available.

${preloadedSkill.instructions.trim()}${skillInstruction ? `

User-configured custom instructions for this skill:
${skillInstruction}` : ""}
</skill>`;
    }
  }
  const conversation = agentConversation(body.messages, newest, (filePath) => fileExists.get(filePath) === true);
  const reasoningEffort = definitions?.reasoningEffort || (body.reasoningEffort ?? options.reasoning.effort);
  const sessionId = body.sessionId as string | undefined;
  const runId = randomUUID();

  const cancellation = new AbortController();
  const signal = AbortSignal.any([request.signal, cancellation.signal]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: AgentEvent) => {
        if (!cancellation.signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(fitAgentEvent(event)) + "\n"));
      };
      try {
        const profile = await getModelProfile(model, signal);
        if (profile.known && !profile.supportsTools) {
          send({ type: "error", message: t("route.modelCannotCallTools", { model }) });
          return;
        }
        send({ type: "run_started", runId, model });
        // Image generation is offered only while the gallery is on screen.
        const tools = gallery ? [...toolsForPermission(permission), generateImageTool] : toolsForPermission(permission);
        const galleryState: GalleryRunState | undefined = gallery ? {
          album: gallery.album,
          reference,
          takesReferences: imageModel?.references ? imageModel.references.max > 0 : null,
        } : undefined;
        const context: ToolContext = {
          permission,
          skills: AGENT_SKILLS,
          loadedSkills,
          skillState: new Map(),
          notebook,
          notebooks,
          sharedNotebooksAtStart,
          openFiles: new Set(openFiles),
          drafts,
          fileState: new Map(),
          tasks: [],
          snapshots: new RunSnapshots(runId),
          changed: new Map(),
          // Leave room in the window: roughly a tenth of it per tool result.
          maxResultChars: Math.round(Math.min(100_000, Math.max(20_000, profile.contextLength * 0.4))),
          signal,
          emit: send,
          model,
          allowWebSearch,
          manualReview,
          ...(galleryState ? { gallery: galleryState } : {}),
          runConfig: { model, profile, reasoningEffort, promptCaching },
          // One budget for the run and every child run it starts.
          budget: { maxInputTokens: DEFAULT_RUN_LIMITS.maxInputTokens, inputTokens: 0 },
          t,
        };
        const result = await runAgent({
          model, profile, reasoningEffort, sessionId,
          promptCaching,
          system, messages: conversation, tools, context, emit: send, signal,
        });
        const notice = result.userMessage ?? result.message;
        send({ type: "done", outcome: result.outcome, ...(notice ? { message: notice } : {}) });
      } catch (error) {
        send({ type: "error", message: signal.aborted ? t("route.stopped") : error instanceof Error ? error.message : t("route.runFailed") });
      } finally {
        if (!cancellation.signal.aborted) controller.close();
        cancellation.abort();
      }
    },
    cancel() { cancellation.abort(); },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" } });
}
