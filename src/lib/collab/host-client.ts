// Server-side client for the collab host's control API (local-api.ts).
//
// Used by the /api/collab proxy route and by other Next code (the agent, AI
// routes) that needs shared documents. The host's URL and per-launch token
// come from LIBERA_COLLAB_HOST_URL / LIBERA_COLLAB_HOST_TOKEN, which Electron
// sets only when collaboration is enabled. They are read on every call
// because the in-process production server sees main's process.env, which
// main updates if a restarted host had to move to another port.
//
// Never import this from client components: the token must stay on the
// server.

import type { Command, CreateMessageRequest, ThreadMessage } from "./protocol/api";
import type { AlbumOriginalResponse, InviteRequest, LocalAlbum, ShareAlbumRequest, ShareAlbumResult, UpdateAlbumRequest, LocalProject, AnchoredThreadsResponse, EnqueueCommandResponse, ApplyEditsRequest, ApplyEditsResponse, CreateSuggestionsRequest, CreateSuggestionsResponse, CreateThreadAtRangeRequest, CreateThreadAtRangeResponse, DocText, FileOpRequest, HostStatus, ResolvedDoc, ResolvedPdf, WithdrawSuggestionsRequest, WithdrawSuggestionsResponse } from "./local-api";
import { ControlRoutes } from "./local-api";
import { isSharedNotebookPath, notebookHasLivePdfs } from "./shared-notebook";
import type { PdfCommentThread } from "@/lib/types";

export interface HostClientConfig {
  url: string;
  token: string;
}

export class CollabHostError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CollabHostError";
  }
}

/** The host's address, or null when collaboration is disabled for this launch. */
export function collabHostConfig(env: NodeJS.ProcessEnv = process.env): HostClientConfig | null {
  const url = env.LIBERA_COLLAB_HOST_URL?.trim();
  const token = env.LIBERA_COLLAB_HOST_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

export function isCollabEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return collabHostConfig(env) !== null;
}

function requireConfig(config?: HostClientConfig | null): HostClientConfig {
  const resolved = config ?? collabHostConfig();
  if (!resolved) throw new CollabHostError(503, "collab-disabled", "Collaboration is not enabled in this Libera.");
  return resolved;
}

export interface HostFetchOptions {
  method?: string;
  /** Raw JSON text, passed through unchanged (the proxy route). */
  bodyText?: string;
  body?: unknown;
  config?: HostClientConfig | null;
  signal?: AbortSignal;
  /**
   * Gives up after this long (the request and its body). Absent means no deadline,
   * which streaming callers (the proxy route's event streams) need. A mutation that
   * times out may still have been applied: the error says so.
   */
  timeoutMs?: number;
}

/** How long a control call may take before the caller gives up on it. */
export const HOST_CALL_TIMEOUT_MS = 60_000;
/** Calls that legitimately take long: uploads of large files, which the host verifies and sends to the server. */
export const HOST_UPLOAD_TIMEOUT_MS = 10 * 60_000;

function timeoutError(method: string | undefined): CollabHostError {
  const mutation = method !== undefined && method !== "GET";
  return new CollabHostError(
    504,
    "collab-timeout",
    mutation
      ? "The collaboration service did not answer in time. The change may or may not have been applied; check before trying again."
      : "The collaboration service did not answer in time.",
  );
}

/**
 * Sends one request to the control API. Rejects with CollabHostError 503
 * `collab-unavailable` when the host cannot be reached (it restarts with
 * backoff after a crash); otherwise resolves with the host's Response.
 */
export async function fetchCollabHost(pathAndQuery: string, options: HostFetchOptions = {}): Promise<Response> {
  const config = requireConfig(options.config);
  const headers: Record<string, string> = { authorization: `Bearer ${config.token}`, accept: "application/json" };
  let body: string | undefined;
  if (options.bodyText !== undefined && options.bodyText !== "") body = options.bodyText;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined) headers["content-type"] = "application/json";
  const method = options.method ?? (body === undefined ? "GET" : "POST");
  const signal =
    options.timeoutMs === undefined
      ? options.signal
      : options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
        : AbortSignal.timeout(options.timeoutMs);
  try {
    return await fetch(`${config.url}${pathAndQuery}`, {
      method,
      headers,
      body,
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if ((error as { name?: string })?.name === "TimeoutError") throw timeoutError(method);
    if ((error as { name?: string })?.name === "AbortError") throw error;
    throw new CollabHostError(503, "collab-unavailable", "The collaboration service is not running. It restarts automatically; try again shortly.");
  }
}

/**
 * Hands the master password to the host after a successful local login, for
 * automatic collaboration sign-in through the synced data folder. Never
 * throws and never delays the login: collaboration may be off or restarting.
 */
export function unlockCollabHost(password: string): void {
  if (!collabHostConfig()) return;
  void fetchCollabHost(ControlRoutes.unlock, { method: "POST", body: { password } })
    .then((response) => response.body?.cancel())
    .catch(() => undefined);
}

/**
 * Unlocks the shared sign-in and waits until the host has read the file, so
 * the sign-in form can offer "Continue as ..." straight away.
 */
export async function unlockCollabHostAndWait(password: string): Promise<void> {
  const response = await fetchCollabHost(ControlRoutes.unlock, { method: "POST", body: { password, wait: true } });
  await response.body?.cancel();
  if (!response.ok) throw new CollabHostError(response.status, "collab-error", "The collaboration service could not read the shared sign-in.");
}

async function hostJson<T>(pathAndQuery: string, options: HostFetchOptions = {}): Promise<T> {
  const bounded = { ...options, timeoutMs: options.timeoutMs ?? HOST_CALL_TIMEOUT_MS };
  const response = await fetchCollabHost(pathAndQuery, bounded);
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if ((error as { name?: string })?.name === "TimeoutError") throw timeoutError(options.method);
    throw error;
  }
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CollabHostError(502, "invalid-response", "The collaboration service returned invalid JSON.");
    }
  }
  if (!response.ok) {
    const error = (parsed as { error?: { code?: string; message?: string } } | undefined)?.error;
    throw new CollabHostError(response.status, error?.code ?? "collab-error", error?.message ?? `HTTP ${response.status}`);
  }
  return parsed as T;
}

export function getHostStatus(config?: HostClientConfig | null): Promise<HostStatus> {
  return hostJson(ControlRoutes.status, { config });
}

/** The shared document for a Libera path ("Notebook/sub/file.md"), or null when the file is not shared. */
/** A live PDF's comments, in the shape the panel uses. */
export function livePdfSnapshot(docId: string, config?: HostClientConfig | null): Promise<import("./protocol/pdf").PdfImportRequest> {
  return hostJson(ControlRoutes.pdfSnapshot(docId), { config });
}

export function listLivePdfComments(docId: string, config?: HostClientConfig | null): Promise<PdfCommentThread[]> {
  return hostJson<PdfCommentThread[]>(ControlRoutes.pdfComments(docId), { config });
}

export function changeLivePdfComments(docId: string, change: unknown, config?: HostClientConfig | null): Promise<PdfCommentThread[]> {
  return hostJson<PdfCommentThread[]>(ControlRoutes.pdfComments(docId), { method: "POST", body: change, config });
}

/**
 * Whether a PDF is live, for code about to touch its sidecar. A notebook whose
 * marker says live PDFs are off needs no host to answer, so it keeps working
 * as it always has. With the marker on and no answer, nobody can say, so this
 * throws rather than let a write land in the wrong place.
 */
export async function livePdfFor(liberaPath: string): Promise<ResolvedPdf | null> {
  if (!isSharedNotebookPath(liberaPath)) return null;
  const marked = notebookHasLivePdfs(liberaPath);
  const config = collabHostConfig();
  if (!config) {
    if (marked) throw new CollabHostError(503, "collab-unavailable", "Live PDF status is unavailable.");
    return null;
  }
  try {
    return await resolveSharedPdf(liberaPath, config);
  } catch (error) {
    if (marked) throw error;
    return null;
  }
}

/** A PDF's live document; null when its notebook keeps marks in the sidecar. */
export async function resolveSharedPdf(liberaPath: string, config?: HostClientConfig | null): Promise<ResolvedPdf | null> {
  const query = new URLSearchParams({ path: liberaPath }).toString();
  return hostJson<ResolvedPdf | null>(`${ControlRoutes.pdfResolve}?${query}`, { config });
}

export async function resolveSharedPath(liberaPath: string, config?: HostClientConfig | null): Promise<ResolvedDoc | null> {
  if (!(config ?? collabHostConfig())) return null;
  const query = new URLSearchParams({ path: liberaPath });
  return hostJson<ResolvedDoc | null>(`${ControlRoutes.resolve}?${query}`, { config });
}

/** The shared file a docId belongs to (CollabHostError 404 when unknown). */
export function getSharedDoc(docId: string, config?: HostClientConfig | null): Promise<ResolvedDoc> {
  return hostJson(ControlRoutes.doc(docId), { config });
}

export function getDocText(docId: string, config?: HostClientConfig | null): Promise<DocText> {
  return hostJson(ControlRoutes.docText(docId), { config });
}

/** Applies edits atomically; `applied: false` with `conflictAt` when a `before` no longer matches. */
export function applyEdits(docId: string, request: ApplyEditsRequest, config?: HostClientConfig | null): Promise<ApplyEditsResponse> {
  return hostJson(ControlRoutes.docEdits(docId), { method: "POST", body: request, config });
}

export function createSuggestions(docId: string, request: CreateSuggestionsRequest, config?: HostClientConfig | null): Promise<CreateSuggestionsResponse> {
  return hostJson(ControlRoutes.docSuggestions(docId), { method: "POST", body: request, config });
}

/** A document's suggestions as the server mirrors them, decided history included. */
export function listDocSuggestions(docId: string, config?: HostClientConfig | null): Promise<import("./protocol/api").SuggestionInfo[]> {
  return hostJson(ControlRoutes.docSuggestions(docId), { config });
}

/** Withdraws the account's own pending suggestions (an agent run's, on undo). */
export function withdrawSuggestions(docId: string, request: WithdrawSuggestionsRequest, config?: HostClientConfig | null): Promise<WithdrawSuggestionsResponse> {
  return hostJson(ControlRoutes.docSuggestionsWithdraw(docId), { method: "POST", body: request, config });
}

/** A comment thread on a range of text; the host writes its anchor (queued offline). */
export function createThreadAtRange(docId: string, request: CreateThreadAtRangeRequest, config?: HostClientConfig | null): Promise<CreateThreadAtRangeResponse> {
  return hostJson(ControlRoutes.threadsAtRange(docId), { method: "POST", body: request, config });
}

/** A document's comment threads, each with its anchor resolved against the live text. */
export function listAnchoredThreads(docId: string, config?: HostClientConfig | null): Promise<AnchoredThreadsResponse> {
  return hostJson(ControlRoutes.threadsAnchored(docId), { config });
}

/** A reply in a comment thread, sent to the server now (fails when it cannot be reached; see enqueueCommand). */
export function createThreadMessage(threadId: string, request: CreateMessageRequest, config?: HostClientConfig | null): Promise<ThreadMessage> {
  return hostJson(ControlRoutes.threadMessages(threadId), { method: "POST", body: request, config });
}

/** Queues a comment command for the host to send when the server can be reached (a replayed id is not queued twice). */
export function enqueueCommand(command: Command, config?: HostClientConfig | null): Promise<EnqueueCommandResponse> {
  return hostJson(ControlRoutes.commands, { method: "POST", body: command, config });
}

/** The projects joined on this machine, refreshed from the server when it can be reached. */
export function listProjects(config?: HostClientConfig | null): Promise<LocalProject[]> {
  return hostJson(ControlRoutes.projects, { config });
}

/** The authoritative blob at a visible project path, including follower writes. */
export function readProjectBlob(projectId: string, relative: string, config?: HostClientConfig | null): Promise<import("./local-api").FileBlobResponse> {
  return hostJson(`${ControlRoutes.fileBlob(projectId)}?path=${encodeURIComponent(relative)}`, { config });
}

/** A shared notebook's authoritative file list: the manifest at the layout's paths, not what the disk holds yet. */
export function listProjectEntries(projectId: string, config?: HostClientConfig | null): Promise<import("./local-api").FileListResponse> {
  return hostJson(ControlRoutes.fileEntries(projectId), { config });
}

/** The shared notebook's manifest moves and removals not yet acknowledged (the host's durable log), after `after`. */
export function readManifestTransitions(projectId: string, after = 0, limit = 500, config?: HostClientConfig | null): Promise<import("./local-api").TransitionsResponse> {
  return hostJson(`${ControlRoutes.transitions(projectId)}?after=${after}&limit=${limit}`, { config });
}

/** Tells the host which transitions Next has applied to its records, so it trims them. */
export function acknowledgeManifestTransitions(projectId: string, request: import("./local-api").AcknowledgeTransitionsRequest, config?: HostClientConfig | null): Promise<{ removed: number }> {
  return hostJson(ControlRoutes.transitionsAck(projectId), { method: "POST", body: request, config });
}

export function fileOp(projectId: string, request: FileOpRequest, config?: HostClientConfig | null): Promise<import("./local-api").FileOpResult> {
  const upload = "stagedFile" in request || "contentBase64" in request;
  return hostJson(ControlRoutes.files(projectId), { method: "POST", body: request, config, ...(upload ? { timeoutMs: HOST_UPLOAD_TIMEOUT_MS } : {}) });
}

/** What an earlier create-file with this operation id produced, or null when none finished. Never creates. */
export function lookupFileOperation(projectId: string, operationId: string, config?: HostClientConfig | null): Promise<import("./local-api").FileOpResult | null> {
  return hostJson(ControlRoutes.fileOperation(projectId, operationId), { config });
}

/** The shared albums on this device (empty when collaboration is off). */
export async function listSharedAlbums(config?: HostClientConfig | null): Promise<LocalAlbum[]> {
  if (!(config ?? collabHostConfig())) return [];
  return hostJson(ControlRoutes.albums, { config });
}

/** Shares a gallery folder as an album. */
export function shareAlbum(request: ShareAlbumRequest, config?: HostClientConfig | null): Promise<ShareAlbumResult> {
  return hostJson(ControlRoutes.albumShare, { method: "POST", body: request, config });
}

/** Captions, order, edits, cover, name and settings of a shared album. */
export function updateSharedAlbum(projectId: string, request: UpdateAlbumRequest, config?: HostClientConfig | null): Promise<LocalAlbum> {
  return hostJson(ControlRoutes.album(projectId), { method: "POST", body: request, config });
}

/** Writes an edited shared photo's original into the gallery's originals folder. */
export function fetchSharedOriginal(projectId: string, name: string, config?: HostClientConfig | null): Promise<AlbumOriginalResponse> {
  return hostJson(ControlRoutes.albumOriginal(projectId), { method: "POST", body: { name }, config });
}

/** Invites someone to a shared notebook or album. */
export function inviteToProject(projectId: string, request: InviteRequest, config?: HostClientConfig | null): Promise<unknown> {
  return hostJson(ControlRoutes.invitations(projectId), { method: "POST", body: request, config });
}
