import { notifySearchChanges } from "@/lib/storage/search-updates";
import { assertNotSharedItem, isSharedNotebookPath } from "@/lib/collab/shared-notebook";
import { assertSharedPlacedPathFree, awaitSharedDoc, canSuggestShared, createSharedFile, deleteSharedFileIfUntouched, readSharedText, requireSharedDoc, sharedPathState, sharedProjectFor, sharedRequestRefused, SharedWriteError, suggestSharedText, withdrawSharedRun } from "@/lib/collab/shared-writes";
import { canWriteSubdoc } from "@/lib/collab/protocol/roles";
import { SyncLimits } from "@/lib/collab/protocol/version";
import { StorageError } from "@/lib/storage/errors";
import { randomUUID } from "node:crypto";
import { docKindForPath } from "@/lib/collab/protocol/schema";
import type { ResolvedDoc } from "@/lib/collab/local-api";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ARCHIVE_DIR, MAX_TEXT_FILE_BYTES } from "@/lib/storage/constants";
import { getFileType } from "@/lib/storage/file-types";
import { pathExists } from "@/lib/storage/fs-utils";
import { filePathFromParts, splitFilePath } from "@/lib/storage/paths";
import { legacyPythonSidecarPath, pythonSidecarPath } from "@/lib/python/sidecar";
import { htmlEmbedBundleFolder, isHtmlEmbedSource } from "@/lib/html-embeds";
import { markdownImageSourceOccurrences, markdownImageSources } from "@/lib/markdown-image-sources";
import { diffTexts } from "@/lib/text-hunks";
import { PythonRunError } from "@/lib/python/execute";
import { DEFAULT_TRANSFORM_TIMEOUT_MS, MAX_TRANSFORM_TIMEOUT_MS, runPythonTransform, type PythonTransformResult } from "@/lib/python/transform";
import { embeddedPagePath } from "@/lib/storage/html-embeds";
import { readFreshPdfTextCache, readPdfTextCache } from "@/lib/storage/pdf-text-cache";
import { readTranscript } from "@/lib/storage/transcripts";
import { formatClock, speakerName, transcriptLine } from "@/lib/transcription/format";
import { isTextFileType, type PdfTextPage } from "@/lib/types";
import { approximateMatch } from "./approximate-match";
import { globToRegExp } from "./glob";
import { resolveLibraryPath, statLibraryPath, suggestSimilarPath, walkLibraryFiles, type LibraryEntry, type ResolvedPath } from "./library";
import { hashContent, type RunSnapshots } from "./snapshots";
import { withReviewWrite } from "./review-store";
import type { AgentEvent, AgentPermission, AgentTask, AgentTaskStatus } from "./types";
import { englishAgentT, type AgentT } from "./translate";
import type { ModelProfile, ToolSchema } from "./model";
import type { TokenUsage } from "@/lib/chat-token-usage";
import { webSearchTool, WEB_SEARCH_TOOL } from "./web-search";
import { referencesTool } from "./references-tool";
import { readCommentsTool } from "./read-comments";
import type { GalleryRunState } from "./generate-image";

export type FileState = { hash: string; partial: boolean };

/**
 * Input tokens shared by a run and every child run it starts. Each model turn
 * (and each web search) adds to `inputTokens`; nothing new starts once it
 * passes `maxInputTokens`.
 */
export type RunBudget = { maxInputTokens: number; inputTokens: number };

/** How the run calls its model, so tools can start child runs and side requests with the same settings. */
export type AgentRunConfig = {
  model: string;
  profile: ModelProfile;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  promptCaching?: boolean;
};

export type ToolContext = {
  permission: AgentPermission;
  /** Skills the agent may load with the Skill tool; see skills/index.ts. */
  skills: AgentSkill[];
  /** Names of the skills loaded in this run; their tools are offered from the next reply on. */
  loadedSkills: Set<string>;
  /** Per-run working state of loaded skills, by skill name. */
  skillState: Map<string, unknown>;
  /** The notebook the user is working in: Glob and Grep search it by default, and "notebook" permission may write in it. */
  notebook: string | null;
  notebooks: string[];
  /** Library paths of text files open in editor tabs. */
  openFiles: Set<string>;
  /** Unsaved editor drafts by library path. Dropped once the agent writes the file. */
  drafts: Map<string, string>;
  fileState: Map<string, FileState>;
  /** Edits whose old_string was not found, kept so ApplyEdit can put them on the closest passage. Created on first use. */
  pendingEdits?: PendingEdits;
  tasks: AgentTask[];
  snapshots: RunSnapshots;
  changed: Map<string, { created: boolean }>;
  maxResultChars: number;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  /** The model running this agent, recorded in the provenance of edits to shared files. */
  model?: string;
  /**
   * Shared documents resolved in this run, by library path. Only a memory of which document a path was bound to:
   * every use asks the host again (sharedDocFor), because a move can put another file at the path.
   */
  sharedDocs?: Map<string, ResolvedDoc>;
  /** The notebooks that were shared when the run started. A notebook whose state differs now is refused for writes. */
  sharedNotebooksAtStart?: ReadonlySet<string>;
  /** The user turned on "Allow web search": WebSearch is offered. */
  allowWebSearch?: boolean;
  /** The user turned on "Manual review": every file the run changes keeps a baseline for review (review-store.ts). */
  manualReview?: boolean;
  /** Set while the user has the photo gallery open: the run works with photos, and GenerateImage is offered. */
  gallery?: GalleryRunState;
  /** The run's model settings, for child runs and web searches. */
  runConfig?: AgentRunConfig;
  /** Shared by the run and its child runs. */
  budget?: RunBudget;
  /** Tokens this run used, its own turns included; runAgent sets it, tools add theirs with recordUsage. */
  usage?: TokenUsage;
  /** Set by a tool whose call ends the run (a child's submit tool); the loop stops after the current calls. */
  finishRequested?: boolean;
  /**
   * Translates what the user reads: activity lines, result lines, limit notices. Never use it for text the model
   * reads (a tool's `text`, errors, instructions). Absent in tests and scripts: use `agentT(context)`.
   */
  t?: AgentT;
};

/** The context's translator, English when the run has none. */
export function agentT(context: Pick<ToolContext, "t">): AgentT {
  return context.t ?? englishAgentT;
}

export function addUsage(total: TokenUsage, usage: TokenUsage) {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  if (usage.cachedTokens !== undefined) total.cachedTokens = (total.cachedTokens ?? 0) + usage.cachedTokens;
}

export function budgetExhausted(context: Pick<ToolContext, "budget">) {
  return !!context.budget && context.budget.inputTokens >= context.budget.maxInputTokens;
}

/**
 * Usage of a request a tool made (a web search, a child run): it counts
 * toward the run's total and budget, and the panel's token count.
 */
export function recordUsage(context: ToolContext, usage: TokenUsage) {
  if (context.usage) addUsage(context.usage, usage);
  if (context.budget) context.budget.inputTokens += usage.inputTokens;
  context.emit({ type: "usage", usage });
}

export type ToolResult = {
  text: string;
  isError: boolean;
  /** One line for the activity list. */
  result: string;
  detail?: string;
};

/** A failed Edit kept for ApplyEdit: new_string, and the passage it would replace in the file as it was. */
export type PendingEdit = { path: string; hash: string; start: number; end: number; removed: string; newString: string };
export type PendingEdits = { next: number; edits: Map<string, PendingEdit> };

export type AgentTool = {
  name: string;
  /** "write" changes files; "comment" changes only Libera's review comments. Both run one at a time. */
  kind: "read" | "write" | "comment";
  description: string;
  parameters: Record<string, unknown>;
  /** Plain-language activity line for the UI, in the interface language (`t` translates `agentServer` messages). */
  describe(args: Record<string, unknown>, t: AgentT): string;
  /** The text a call removes and adds, shown in the activity line before it runs. */
  previewDiff?(args: Record<string, unknown>, context: ToolContext): { removed: string; added: string } | undefined;
  run(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
};

/**
 * Instructions, and optionally tools, for one kind of job. Only the name and
 * description are in the system prompt; the rest loads when the model asks.
 */
export type AgentSkill = {
  /** Kebab-case name the model passes to the Skill tool. */
  name: string;
  /** When to use the skill, listed in the system prompt. */
  description: string;
  /** Markdown returned by the Skill tool. */
  instructions: string;
  /**
   * Why the skill cannot be used in this run, or null. An unavailable skill
   * is not loaded, so its tools are never offered; the Skill tool returns the
   * reason for the model to pass on.
   */
  unavailable?: (context: ToolContext) => string | null;
  /** Tools offered once the skill is loaded. */
  tools?: AgentTool[];
  /**
   * Runs when the model ends a reply without tool calls, and once more when the
   * run ends. Returns feedback to send back to the model, or null when there is
   * nothing to fix. With `final`, there is no further turn: settle and return null.
   */
  finishPass?: (context: ToolContext, options: { final: boolean }) => Promise<string | null>;
};

export class ToolError extends Error {}

const READ_LINE_LIMIT = 2_000;
const LONG_LINE_LIMIT = 2_000;
const GLOB_LIMIT = 200;
const GREP_DEFAULT_HEAD_LIMIT = 250;
const GREP_TIME_BUDGET_MS = 25_000;
const PDF_EXTRACTION_BUDGET_MS = 12_000;
const PDF_PAGES_PER_READ = 20;

export const ok = (text: string, result: string, detail?: string): ToolResult => ({ text, isError: false, result, ...(detail ? { detail } : {}) });

export function quoted(value: unknown) {
  const text = String(value ?? "").replace(/\s+/g, " ");
  return `“${text.length > 60 ? `${text.slice(0, 57)}…` : text}”`;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`) {
  return `${count.toLocaleString("en")} ${count === 1 ? singular : pluralForm}`;
}

function capText(text: string, limit: number, advice: string) {
  if (text.length <= limit) return text;
  const cut = text.lastIndexOf("\n", limit);
  return `${text.slice(0, cut > limit / 2 ? cut : limit)}\n\n[Output truncated at ${limit.toLocaleString("en")} characters. ${advice}]`;
}

export function preview(text: string, limit = 1_500) {
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
}

export function requireString(args: Record<string, unknown>, name: string, { allowEmpty = false } = {}) {
  const value = args[name];
  if (typeof value !== "string") throw new ToolError(`${name} is required and must be a string.`);
  if (!allowEmpty && !value.trim()) throw new ToolError(`${name} must not be empty.`);
  return value;
}

export function optionalString(args: Record<string, unknown>, name: string) {
  const value = args[name];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ToolError(`${name} must be a string.`);
  return value;
}

/** Accepts numbers and numeric strings ("10"), a common slip in weaker models. */
export function optionalInteger(args: Record<string, unknown>, name: string, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = args[name];
  if (value === undefined || value === null || value === "") return undefined;
  const number = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number)) throw new ToolError(`${name} must be a whole number.`);
  if (number < min || number > max) throw new ToolError(`${name} must be between ${min} and ${max}.`);
  return number;
}

function optionalBoolean(args: Record<string, unknown>, name: string) {
  const value = args[name];
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  if (typeof value !== "boolean") throw new ToolError(`${name} must be true or false.`);
  return value;
}

export async function resolve(context: ToolContext, input: string) {
  try {
    return await resolveLibraryPath(input, { defaultNotebook: context.notebook ?? undefined, notebooks: context.notebooks });
  } catch (error) {
    throw new ToolError(error instanceof Error ? error.message : "Path is invalid.");
  }
}

/** A search root: the current notebook by default, or every notebook for "/". */
async function resolveSearchRoot(context: ToolContext, input: string | undefined): Promise<ResolvedPath | null> {
  const trimmed = input?.trim();
  if (trimmed === "/" || trimmed === "." || trimmed === "*") return null;
  if (!trimmed) return context.notebook ? resolve(context, context.notebook) : null;
  return resolve(context, trimmed);
}

export async function missingFileError(context: ToolContext, resolved: ResolvedPath): Promise<never> {
  const suggestion = await suggestSimilarPath(resolved, context.signal).catch(() => null);
  throw new ToolError(`No file at ${resolved.path}.${suggestion ? ` Did you mean ${suggestion}?` : ""} Use Glob to list files.`);
}

function hasNul(text: string) {
  return text.includes("\u0000");
}

/**
 * What a change to a shared file is (plan M3.4): a suggestion collaborators
 * see at once, attributed to "AI on behalf of" the user, that changes the
 * text only once someone who may decide accepts it.
 */
export const SHARED_SUGGEST_NOTE = "This file is in a shared notebook, so the change is a suggestion, pending review: collaborators see it at once as “AI on behalf of you”, and the file's text stays as it was until someone who can decide accepts it. Keep working from the current text; do not repeat the change.";

/**
 * A new file in a shared notebook (Write of a new path): the host adds it empty and the content is a suggestion.
 * The host only proves that this computer accepted the change: collaborators get it once it has synced.
 */
export const SHARED_CREATE_NOTE = "The new file and its content were submitted from this computer: the file appears for collaborators once it has synced, with the content as a suggestion from “AI on behalf of you”. Keep working from the file as it is (empty until someone accepts the suggestion); to change the content, Read the file and Write it again, which replaces your pending suggestion. Do not create the file again.";

function sharedToolError(error: unknown): never {
  if (error instanceof SharedWriteError) throw new ToolError(error.message);
  throw error;
}

/** Like sharedToolError, and also for the storage guards a create runs (leftover records of an earlier file). */
function createToolError(error: unknown): never {
  if (error instanceof StorageError) throw new ToolError(error.message);
  throw error;
}

/**
 * The shared document behind a library path, or null when the path is not in
 * a shared notebook. Throws a ToolError when it is shared but the host cannot
 * resolve it (collaboration off, host down, file not a shared document).
 *
 * The host answers every time: a collaborator's move or a new file at the
 * path can change which document it is. When it is not the document this run
 * bound to the path before, what the run read there no longer counts (the
 * stored read hash is dropped, so the next change needs a fresh Read).
 */
export async function sharedDocFor(context: ToolContext, resolved: ResolvedPath): Promise<ResolvedDoc | null> {
  if (!isSharedNotebookPath(resolved.path)) return null;
  const doc = await requireSharedDoc(resolved.path).catch(sharedToolError);
  const bound = context.sharedDocs?.get(resolved.path);
  if (bound && bound.docId !== doc.docId) context.fileState.delete(resolved.path);
  context.sharedDocs ??= new Map();
  context.sharedDocs.set(resolved.path, doc);
  return doc;
}

/** The current text of a shared document from the host; null when the host cannot serve it, so the caller reads the working copy. */
async function readSharedCurrent(context: ToolContext, resolved: ResolvedPath): Promise<{ content: string; fromDraft: false; shared: ResolvedDoc } | null> {
  let doc: ResolvedDoc | null;
  try { doc = await sharedDocFor(context, resolved); }
  catch { return null; }
  if (!doc) return null;
  try { return { content: (await readSharedText(resolved.path, { doc })).text, fromDraft: false, shared: doc }; }
  catch { return null; }
}

/**
 * The text the agent should see: an open editor's unsaved draft, else the file on disk.
 * Shared files come from the collab host: the document is newer than its
 * working copy, and editor drafts of shared tabs are only a mirror of it.
 * When the host cannot serve the document, reading falls back to the working
 * copy (a read is harmless); writing then fails with the host's error.
 */
export async function readCurrentText(context: ToolContext, resolved: ResolvedPath): Promise<{ content: string; fromDraft: boolean; shared?: ResolvedDoc } | null> {
  const inShared = isSharedNotebookPath(resolved.path);
  if (inShared && isTextFileType(getFileType(resolved.path) ?? undefined)) {
    const shared = await readSharedCurrent(context, resolved);
    if (shared) {
      if (hasNul(shared.content)) throw new ToolError(`${resolved.path} is a binary file and cannot be read as text.`);
      return shared;
    }
  }
  const draft = inShared ? undefined : context.drafts.get(resolved.path);
  if (draft !== undefined) return { content: draft, fromDraft: true };
  const stats = await statLibraryPath(resolved);
  if (!stats) return null;
  if (stats.isDirectory()) throw new ToolError(`${resolved.path} is a folder. Use Glob with path "${resolved.path}" to list its files.`);
  const fileType = getFileType(resolved.path);
  if (!isTextFileType(fileType ?? undefined)) throw new ToolError(`${resolved.path} is not a text file.`);
  if (stats.size > MAX_TEXT_FILE_BYTES) throw new ToolError(`${resolved.path} is too large to read (${(stats.size / 1024 / 1024).toFixed(1)} MB). Use Grep to search it instead.`);
  const content = await readFile(resolved.absolutePath, "utf8");
  if (hasNul(content)) throw new ToolError(`${resolved.path} is a binary file and cannot be read as text.`);
  return { content, fromDraft: false };
}

export function splitLines(content: string) {
  const lines = content.split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function numberLine(number: number, line: string) {
  const text = line.length > LONG_LINE_LIMIT ? `${line.slice(0, LONG_LINE_LIMIT)}… [line truncated]` : line;
  return `${String(number).padStart(6, " ")}\t${text}`;
}

function parsePages(value: string, pageCount: number) {
  const pages = new Set<number>();
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) throw new ToolError(`pages must look like "3", "1-5" or "1,3,5-7"; got "${value}".`);
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    if (start < 1 || end < start) throw new ToolError(`Page range "${trimmed}" is invalid.`);
    if (start > pageCount) throw new ToolError(`The PDF has ${plural(pageCount, "page")}; page ${start} does not exist.`);
    for (let page = start; page <= Math.min(end, pageCount); page++) pages.add(page);
  }
  if (!pages.size) throw new ToolError("pages is empty.");
  if (pages.size > PDF_PAGES_PER_READ) throw new ToolError(`Read at most ${PDF_PAGES_PER_READ} PDF pages per call; you asked for ${pages.size}. Split the range.`);
  return [...pages].sort((left, right) => left - right);
}

function describePageRanges(pages: number[]) {
  const ranges: string[] = [];
  for (let index = 0; index < pages.length; index++) {
    const start = pages[index];
    while (pages[index + 1] === pages[index] + 1) index++;
    ranges.push(start === pages[index] ? `${start}` : `${start}-${pages[index]}`);
  }
  return ranges.join(", ");
}

/** A recording reads as its transcript: one line per segment, with its time and speaker. */
async function readAudioTranscript(context: ToolContext, resolved: ResolvedPath) {
  const stats = await statLibraryPath(resolved);
  if (!stats) return missingFileError(context, resolved);
  const { transcript, stale } = await readTranscript(resolved.path);
  if (!transcript) throw new ToolError(`${resolved.path} is a recording without a transcript. Ask the user to transcribe it in the voice memo viewer.`);
  const lines = transcript.segments.map((segment) => {
    const name = speakerName(transcript, segment.speaker);
    return `[${formatClock(segment.start)}]${name ? ` ${name}:` : ""} ${segment.text}`;
  });
  let body = lines.join("\n");
  if (body.length > context.maxResultChars) body = `${body.slice(0, body.lastIndexOf("\n", context.maxResultChars))}\n\n(Transcript cut short.)`;
  const speakers = transcript.speakers.map((speaker) => speaker.name).join(", ");
  const header = `Transcript of ${resolved.path} (${formatClock(transcript.audio.duration)}${speakers ? `; ${speakers}` : ""})${stale ? ". The recording changed after it was transcribed." : ""}. Link to a moment as [3:05](${resolved.path.split("/").map(encodeURIComponent).join("/")}#t=185), the time in seconds.`;
  return ok(`${header}\n\n${body}`, agentT(context)("tools.read.segments", { count: lines.length }));
}

async function readPdf(context: ToolContext, resolved: ResolvedPath, pagesArgument: string | undefined) {
  const t = agentT(context);
  let pages: PdfTextPage[];
  try { pages = (await readPdfTextCache(resolved.path)).pages; }
  catch (error) { throw new ToolError(`Could not extract text from ${resolved.path}: ${error instanceof Error ? error.message : "unknown error"}.`); }
  if (!pages.length) return ok(`${resolved.path} has no pages.`, t("tools.read.emptyPdf"));
  if (!pages.some((page) => page.text.trim())) {
    return ok(`${resolved.path} has ${plural(pages.length, "page")} but no extractable text. It is probably scanned images; its content cannot be read as text.`, t("tools.read.noTextLayer"));
  }
  let selected: number[];
  if (pagesArgument) selected = parsePages(pagesArgument, pages.length);
  else {
    // Without pages, show the opening pages that fit, and say how to get the rest.
    selected = [];
    let size = 0;
    const budget = Math.min(context.maxResultChars, 40_000) - 2_000;
    for (const page of pages) {
      if (selected.length >= PDF_PAGES_PER_READ || (selected.length && size + page.text.length > budget)) break;
      selected.push(page.pageNumber);
      size += page.text.length;
    }
  }
  const byNumber = new Map(pages.map((page) => [page.pageNumber, page.text]));
  const body = selected.map((number) => {
    const text = byNumber.get(number)?.trim();
    return `--- Page ${number} ---\n${text || "(No extractable text on this page; it may be an image.)"}`;
  }).join("\n\n");
  const next = selected.at(-1)! + 1;
  const footer = !pagesArgument && next <= pages.length
    ? `\n\n(Showing page${selected.length === 1 ? "" : "s"} ${describePageRanges(selected)} of ${pages.length}. Read other pages with pages, e.g. "${next}-${Math.min(pages.length, next + PDF_PAGES_PER_READ - 1)}", or Grep the PDF for a passage.)`
    : "";
  // Cap the pages, never the note on how to read the rest.
  const text = `${capText(`PDF ${resolved.path}: ${plural(pages.length, "page")}, text extracted from the PDF.\n\n${body}`, context.maxResultChars - footer.length, "Read fewer pages at a time.")}${footer}`;
  return ok(text, t("tools.read.pdfPages", { ranges: describePageRanges(selected), total: pages.length }), preview(body));
}

/** Points from a note to its Python sidecar, which sits in the note's assets folder, out of sight. */
async function pythonSidecarNote(resolved: ResolvedPath) {
  if (getFileType(resolved.path) !== "markdown" || isSharedNotebookPath(resolved.path)) return "";
  for (const sidecar of [pythonSidecarPath(resolved.path), legacyPythonSidecarPath(resolved.path)]) {
    if (await pathExists(filePathFromParts(resolved.notebook, splitFilePath(sidecar).pathParts))) return `(This note's Python figures are made by the code in its sidecar, ${sidecar}; the python-results skill runs it.)`;
  }
  return "";
}

const readTool: AgentTool = {
  name: "Read",
  kind: "read",
  description: `Reads a file from the user's library and returns its contents.

Usage:
- file_path is a library path such as "Research/notes/plan.md" (the first segment is the notebook or linked folder). A path without a notebook, such as "notes/plan.md", is read from the current notebook.
- Text files (Markdown, LaTeX, plain text, code) come back in cat -n format: line number, a tab, then the line. Line numbers are for reference only; they are not part of the file. Never include them in Edit's old_string.
- By default up to ${READ_LINE_LIMIT} lines are returned from the start of the file. For long files, use offset (1-based line number to start from) and limit (number of lines) to read a window. Lines longer than ${LONG_LINE_LIMIT} characters are truncated.
- If a file is open in the user's editor with unsaved changes, you see the unsaved version, which is what the user sees.
- PDFs: you get the PDF's extracted text, page by page; the PDF file itself is never loaded. Use pages to choose pages, e.g. "1-5" or "3,7", at most ${PDF_PAGES_PER_READ} pages per call. Without pages you get the opening pages that fit and a note on how many pages exist. To find where something is in a long PDF, Grep it first, then Read the matching pages.
- Images cannot be read.
- You must Read a text file before you Edit or overwrite it.
- To find files, use Glob or Grep instead of guessing paths. Read several files at once by making several Read calls in one reply.`,
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Library path of the file, e.g. \"Research/notes/plan.md\"." },
      offset: { type: "integer", description: "1-based line number to start reading from. Only for long text files." },
      limit: { type: "integer", description: `Number of lines to read (default ${READ_LINE_LIMIT}).` },
      pages: { type: "string", description: `PDF only: pages to read, e.g. "1-5" or "2,4". At most ${PDF_PAGES_PER_READ} pages.` },
    },
    required: ["file_path"],
    additionalProperties: false,
  },
  describe: (args, t) => args.file_path === undefined || args.file_path === null ? t("tools.read.describeUnknown")
    : args.pages ? t("tools.read.describePages", { path: String(args.file_path), pages: String(args.pages) })
    : t("tools.read.describe", { path: String(args.file_path) }),
  async run(args, context) {
    const t = agentT(context);
    const resolved = await resolve(context, requireString(args, "file_path"));
    const fileType = getFileType(resolved.path);
    if (fileType === "pdf") {
      const stats = await statLibraryPath(resolved);
      if (!stats) return missingFileError(context, resolved);
      return readPdf(context, resolved, optionalString(args, "pages"));
    }
    if (fileType === "image") throw new ToolError(`${resolved.path} is an image; Read cannot show images.`);
    if (fileType === "audio") return readAudioTranscript(context, resolved);
    const current = await readCurrentText(context, resolved);
    if (!current) return missingFileError(context, resolved);
    const lines = splitLines(current.content);
    if (!current.content.length) {
      context.fileState.set(resolved.path, { hash: hashContent(current.content), partial: false });
      return ok(`${resolved.path} exists but is empty.`, t("tools.read.emptyFile"));
    }
    const offset = optionalInteger(args, "offset", { min: 1 }) ?? 1;
    const limit = optionalInteger(args, "limit", { min: 1 }) ?? READ_LINE_LIMIT;
    if (offset > lines.length) throw new ToolError(`${resolved.path} has ${plural(lines.length, "line")}; offset ${offset} is past the end.`);
    const end = Math.min(lines.length, offset - 1 + limit);
    let body = lines.slice(offset - 1, end).map((line, index) => numberLine(offset + index, line)).join("\n");
    let shownEnd = end;
    if (body.length > context.maxResultChars) {
      // Cut on a line boundary and report the last full line shown.
      body = body.slice(0, body.lastIndexOf("\n", context.maxResultChars));
      shownEnd = offset - 1 + body.split("\n").length;
    }
    const partial = offset > 1 || shownEnd < lines.length;
    context.fileState.set(resolved.path, { hash: hashContent(current.content), partial });
    const notes = [
      partial ? `(Showing lines ${offset}-${shownEnd} of ${lines.length}. Use offset and limit to read more.)` : "",
      current.fromDraft ? "(This file is open in the editor with unsaved changes; you are reading the unsaved version.)" : "",
      await pythonSidecarNote(resolved),
      current.shared ? `(This file is in a shared notebook; you are reading the live shared document. Collaborators may change it while you work.${canSuggestShared(current.shared) ? " Your Edit and Write become suggestions, attributed to “AI on behalf of” the user, that others accept or reject; the text changes only when one is accepted." : ` The user's role (${current.shared.role}) cannot change or suggest changes to it.`})` : "",
    ].filter(Boolean).join("\n");
    return ok(notes ? `${body}\n\n${notes}` : body, partial ? t("tools.read.linesPartial", { start: offset, end: shownEnd, total: lines.length }) : t("tools.read.lines", { count: lines.length }));
  },
};

const globTool: AgentTool = {
  name: "Glob",
  kind: "read",
  description: `Finds files by name pattern. Returns library paths, most recently modified first.

Usage:
- Patterns: "**/*.md" (all Markdown files), "projects/**/meeting-*.md", "*.{tex,bib}", "**/*budget*". A pattern without "/" matches file names in any folder, so "*.pdf" finds every PDF.
- path is the folder to search: a notebook name ("Research"), a folder ("Research/projects"), or "/" for every notebook in the library. Without path, the current notebook is searched.
- Hidden folders and the _archive folder are skipped unless path points inside them. Of a notebook's _assets folder (images of notes), only notes' Python sidecars (.py) and the files of embedded HTML pages (folders ending in @html) are listed.
- At most ${GLOB_LIMIT} paths are returned; narrow the pattern or path when there are more.
- Use Glob to discover what exists before reading. To search file contents, use Grep.`,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern, e.g. \"**/*.md\"." },
      path: { type: "string", description: "Folder to search: a notebook, a folder in it, or \"/\" for the whole library. Defaults to the current notebook." },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  describe: (args, t) => args.path ? t("tools.glob.describeIn", { pattern: quoted(args.pattern), path: String(args.path) }) : t("tools.glob.describe", { pattern: quoted(args.pattern) }),
  async run(args, context) {
    const t = agentT(context);
    let pattern = requireString(args, "pattern").trim();
    const root = await resolveSearchRoot(context, optionalString(args, "path"));
    if (root) {
      const stats = await statLibraryPath(root);
      if (!stats) return missingFileError(context, root);
      if (!stats.isDirectory()) throw new ToolError(`${root.path} is a file, not a folder. Use Read to read it.`);
      // Models often repeat the notebook in the pattern; match it relative to the root.
      if (pattern.toLowerCase().startsWith(`${root.path.toLowerCase()}/`)) pattern = pattern.slice(root.path.length + 1);
    }
    let matcher: RegExp;
    try { matcher = globToRegExp(pattern); }
    catch { throw new ToolError(`"${pattern}" is not a valid glob pattern.`); }
    const matches: LibraryEntry[] = [];
    for await (const entry of walkLibraryFiles(root, context.signal)) {
      const relative = root ? entry.path.slice(root.path.length + 1) : entry.path;
      if (matcher.test(relative)) matches.push(entry);
    }
    const where = root ? root.path : "the library";
    if (!matches.length) return ok(`No files matched "${pattern}" in ${where}.`, t("tools.glob.noMatches"));
    matches.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const shown = matches.slice(0, GLOB_LIMIT).map((entry) => entry.path);
    const footer = matches.length > GLOB_LIMIT ? `\n\n(Showing ${GLOB_LIMIT} of ${matches.length.toLocaleString("en")} matches; narrow the pattern or path.)` : "";
    return ok(`${shown.join("\n")}${footer}`, t("tools.glob.files", { count: matches.length }), preview(shown.join("\n")));
  },
};

type GrepOptions = {
  regex: RegExp;
  multiline: boolean;
  mode: "content" | "files_with_matches" | "count";
  lineNumbers: boolean;
  before: number;
  after: number;
};

type GrepHit = { path: string; mtimeMs: number; count: number; lines: string[] };

function clipLine(line: string, regex: RegExp) {
  if (line.length <= 500) return line;
  regex.lastIndex = 0;
  const match = regex.exec(line);
  const start = Math.max(0, (match?.index ?? 0) - 200);
  return `${start ? "…" : ""}${line.slice(start, start + 500)}…`;
}

/** Lines of one text (a file, or one PDF page) that match, with context. `label` prefixes each line. */
function grepText(text: string, label: string, options: GrepOptions): { count: number; lines: string[] } {
  const lines = text.split(/\r?\n/);
  const matched = new Set<number>();
  let count = 0;
  if (options.multiline) {
    const offsets = [0];
    for (let index = 0; index < text.length; index++) if (text[index] === "\n") offsets.push(index + 1);
    const lineAt = (offset: number) => {
      let low = 0;
      let high = offsets.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (offsets[middle] <= offset) low = middle; else high = middle - 1;
      }
      return low;
    };
    const regex = new RegExp(options.regex.source, `${options.regex.flags.replace("g", "")}g`);
    for (let match = regex.exec(text); match; match = regex.exec(text)) {
      count++;
      const first = lineAt(match.index);
      const last = lineAt(match.index + Math.max(0, match[0].length - 1));
      for (let line = first; line <= last; line++) matched.add(line);
      if (!match[0].length) regex.lastIndex++;
      if (count > 10_000) break;
    }
  } else {
    lines.forEach((line, index) => {
      options.regex.lastIndex = 0;
      if (options.regex.test(line)) { matched.add(index); count++; }
    });
  }
  if (!count || options.mode !== "content") return { count, lines: [] };
  const shown = new Set<number>();
  for (const index of matched) {
    for (let line = Math.max(0, index - options.before); line <= Math.min(lines.length - 1, index + options.after); line++) shown.add(line);
  }
  const output: string[] = [];
  let previous = -2;
  for (const index of [...shown].sort((left, right) => left - right)) {
    if (previous >= 0 && index !== previous + 1 && (options.before || options.after)) output.push("--");
    const separator = matched.has(index) ? ":" : "-";
    output.push(`${label}${options.lineNumbers ? `${separator}${index + 1}` : ""}${separator}${clipLine(lines[index], options.regex)}`);
    previous = index;
  }
  return { count, lines: output };
}

const grepTool: AgentTool = {
  name: "Grep",
  kind: "read",
  description: `Searches file contents with a regular expression, across Markdown, LaTeX, plain-text files, the extracted text of PDFs, and the transcripts of voice memos (recordings).

Usage:
- pattern is a JavaScript regular expression, e.g. "budget", "Q[34] (report|review)", "\\\\[\\\\[Project Atlas". Escape regex characters to match them literally. Set -i for case-insensitive search.
- path is a folder or a single file: a notebook name, a folder, a file, or "/" for every notebook in the library. Without path, the current notebook is searched.
- glob filters files by name, e.g. "*.md" or "**/meetings/*.md".
- output_mode:
  - "files_with_matches" (default): paths of files that match, most recently modified first.
  - "content": the matching lines as "path:line number:text" (PDF lines as "path:page N:text"; transcript lines as "path:[m:ss] Speaker: text"). Add context lines with -A (after), -B (before) or -C (both). -n (line numbers) is on by default.
  - "count": the number of matches per file.
- head_limit caps the output entries (default ${GREP_DEFAULT_HEAD_LIMIT}); use offset to page through more.
- multiline: true lets patterns span lines ("." also matches newlines).
- PDFs are searched through their extracted text. PDFs whose text has never been extracted are extracted on the fly within a time budget; any left out are reported.
- Recordings (.m4a, .mp3, .wav, …) are searched through their transcripts, one line per passage with its time and speaker, so a pattern like "Vy:.*budget" finds what Vy said about the budget. Recordings without a transcript are skipped.
- Prefer Grep over reading many files to find where something is mentioned. For a PDF hit, Read the PDF with pages set to that page; for a recording, Read it for the whole transcript.`,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to search for." },
      path: { type: "string", description: "File or folder to search, or \"/\" for the whole library. Defaults to the current notebook." },
      glob: { type: "string", description: "Only search files whose path matches this glob, e.g. \"*.md\"." },
      output_mode: { type: "string", enum: ["content", "files_with_matches", "count"], description: "Default \"files_with_matches\"." },
      "-i": { type: "boolean", description: "Case-insensitive search." },
      "-n": { type: "boolean", description: "Show line numbers in content mode (default true)." },
      "-A": { type: "integer", description: "Lines of context after each match (content mode)." },
      "-B": { type: "integer", description: "Lines of context before each match (content mode)." },
      "-C": { type: "integer", description: "Lines of context before and after each match (content mode)." },
      head_limit: { type: "integer", description: `Maximum entries to return (default ${GREP_DEFAULT_HEAD_LIMIT}).` },
      offset: { type: "integer", description: "Skip this many entries first, to page through results." },
      multiline: { type: "boolean", description: "Allow matches across lines." },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  describe: (args, t) => args.path ? t("tools.grep.describeIn", { pattern: quoted(args.pattern), path: String(args.path) }) : t("tools.grep.describe", { pattern: quoted(args.pattern) }),
  async run(args, context) {
    const t = agentT(context);
    let pattern = requireString(args, "pattern");
    let caseInsensitive = optionalBoolean(args, "-i") ?? false;
    // ripgrep-style inline flag.
    if (pattern.startsWith("(?i)")) { pattern = pattern.slice(4); caseInsensitive = true; }
    const multiline = optionalBoolean(args, "multiline") ?? false;
    let regex: RegExp;
    try { regex = new RegExp(pattern, `${caseInsensitive ? "i" : ""}${multiline ? "ms" : ""}u`); }
    catch {
      try { regex = new RegExp(pattern, `${caseInsensitive ? "i" : ""}${multiline ? "ms" : ""}`); }
      catch (error) { throw new ToolError(`Invalid regular expression: ${error instanceof Error ? error.message : pattern}. Escape characters such as ( [ { . * + ? with a backslash to match them literally.`); }
    }
    const modeValue = optionalString(args, "output_mode") ?? "files_with_matches";
    if (modeValue !== "content" && modeValue !== "files_with_matches" && modeValue !== "count") throw new ToolError("output_mode must be \"content\", \"files_with_matches\" or \"count\".");
    const contextLines = optionalInteger(args, "-C", { max: 20 }) ?? 0;
    const options: GrepOptions = {
      regex, multiline, mode: modeValue,
      lineNumbers: optionalBoolean(args, "-n") ?? true,
      before: optionalInteger(args, "-B", { max: 20 }) ?? contextLines,
      after: optionalInteger(args, "-A", { max: 20 }) ?? contextLines,
    };
    const headLimit = optionalInteger(args, "head_limit", { min: 1, max: 5_000 }) ?? GREP_DEFAULT_HEAD_LIMIT;
    const offset = optionalInteger(args, "offset") ?? 0;
    const globPattern = optionalString(args, "glob");
    let globMatcher: RegExp | undefined;
    try { globMatcher = globPattern ? globToRegExp(globPattern) : undefined; }
    catch { throw new ToolError(`"${globPattern}" is not a valid glob.`); }

    const root = await resolveSearchRoot(context, optionalString(args, "path"));
    const stats = root ? await statLibraryPath(root) : null;
    if (root && !stats) return missingFileError(context, root);
    const files: LibraryEntry[] = [];
    if (root && stats?.isFile()) {
      const fileType = getFileType(root.path);
      if (!fileType) throw new ToolError(`${root.path} is not a supported file type.`);
      files.push({ path: root.path, absolutePath: root.absolutePath, fileType, size: stats.size, mtimeMs: stats.mtimeMs });
    } else {
      for await (const entry of walkLibraryFiles(root, context.signal)) {
        const relative = root ? entry.path.slice(root.path.length + 1) : entry.path;
        if (globMatcher && !globMatcher.test(relative)) continue;
        if (entry.fileType === "image") continue;
        files.push(entry);
      }
    }

    const started = Date.now();
    let extractionTime = 0;
    let unsearchedPdfs = 0;
    let unreadable = 0;
    let untranscribed = 0;
    let timedOut = false;
    const hits: GrepHit[] = [];
    const uncachedPdfs: LibraryEntry[] = [];
    const searchPdf = (entry: LibraryEntry, pages: PdfTextPage[]) => {
      const hit: GrepHit = { path: entry.path, mtimeMs: entry.mtimeMs, count: 0, lines: [] };
      for (const page of pages) {
        const result = grepText(page.text, `${entry.path}:page ${page.pageNumber}`, { ...options, lineNumbers: false });
        hit.count += result.count;
        hit.lines.push(...result.lines);
      }
      if (hit.count) hits.push(hit);
    };
    for (const entry of files) {
      context.signal.throwIfAborted();
      if (Date.now() - started > GREP_TIME_BUDGET_MS) { timedOut = true; break; }
      if (entry.fileType === "pdf") {
        const cached = await readFreshPdfTextCache(entry.path).catch(() => null);
        if (cached) searchPdf(entry, cached.pages); else uncachedPdfs.push(entry);
        continue;
      }
      // A recording is searched through its transcript, never its audio.
      if (entry.fileType === "audio") {
        const { transcript, stale } = await readTranscript(entry.path).catch(() => ({ transcript: null, stale: false }));
        if (!transcript || stale) { untranscribed++; continue; }
        const text = transcript.segments.map((segment) => transcriptLine(transcript, segment)).join("\n");
        const result = grepText(text, entry.path, { ...options, lineNumbers: false });
        if (result.count) hits.push({ path: entry.path, mtimeMs: entry.mtimeMs, count: result.count, lines: result.lines });
        continue;
      }
      let content = context.drafts.get(entry.path);
      if (content === undefined) {
        if (entry.size > MAX_TEXT_FILE_BYTES) { unreadable++; continue; }
        try { content = await readFile(entry.absolutePath, "utf8"); }
        catch { unreadable++; continue; }
        if (hasNul(content)) continue;
      }
      const result = grepText(content, entry.path, options);
      if (result.count) hits.push({ path: entry.path, mtimeMs: entry.mtimeMs, count: result.count, lines: result.lines });
    }
    for (const entry of uncachedPdfs) {
      if (timedOut || extractionTime > PDF_EXTRACTION_BUDGET_MS) { unsearchedPdfs++; continue; }
      context.signal.throwIfAborted();
      const extractionStarted = Date.now();
      try { searchPdf(entry, (await readPdfTextCache(entry.path)).pages); }
      catch { unreadable++; }
      extractionTime += Date.now() - extractionStarted;
    }

    hits.sort((left, right) => right.mtimeMs - left.mtimeMs);
    const totalMatches = hits.reduce((sum, hit) => sum + hit.count, 0);
    const entries = options.mode === "files_with_matches" ? hits.map((hit) => hit.path)
      : options.mode === "count" ? hits.map((hit) => `${hit.path}:${hit.count}`)
      : hits.flatMap((hit) => hit.lines);
    const notes: string[] = [];
    if (unsearchedPdfs) notes.push(`${plural(unsearchedPdfs, "PDF")} were not searched because their text has not been extracted yet. Read one (or Grep it by path) to extract it.`);
    if (timedOut) notes.push("The search stopped early because it took too long; narrow the path or glob.");
    if (unreadable) notes.push(`${plural(unreadable, "file")} could not be read.`);
    if (untranscribed) notes.push(`${plural(untranscribed, "recording")} had no transcript to search.`);
    const where = root ? root.path : "the library";
    if (!entries.length) {
      return ok([`No matches for ${JSON.stringify(pattern)} in ${where}.`, ...notes].join("\n"), t("tools.grep.noMatches"));
    }
    const page = entries.slice(offset, offset + headLimit);
    if (offset && !page.length) throw new ToolError(`offset ${offset} is past the end; there are ${entries.length} entries.`);
    if (offset + page.length < entries.length) notes.unshift(`(Showing entries ${offset + 1}-${offset + page.length} of ${entries.length.toLocaleString("en")}. Use offset to see more, or narrow the pattern, path or glob.)`);
    const text = capText([page.join("\n"), ...notes].join("\n\n"), context.maxResultChars, "Narrow the pattern, path or glob, or lower head_limit.");
    const result = options.mode === "files_with_matches" ? t("tools.grep.files", { count: hits.length }) : t("tools.grep.matchesInFiles", { matches: totalMatches, files: hits.length });
    return ok(text, result, preview(page.join("\n")));
  },
};

export function lineOfOffset(content: string, offset: number) {
  let line = 1;
  for (let index = content.indexOf("\n"); index !== -1 && index < offset; index = content.indexOf("\n", index + 1)) line++;
  return line;
}

function snippetAround(content: string, start: number, end: number) {
  const lines = splitLines(content);
  const first = Math.max(1, lineOfOffset(content, start) - 3);
  const last = Math.min(lines.length, lineOfOffset(content, end) + 3, first + 40);
  return lines.slice(first - 1, last).map((line, index) => numberLine(first + index, line)).join("\n");
}

function countOccurrences(content: string, search: string) {
  const positions: number[] = [];
  for (let index = content.indexOf(search); index !== -1; index = content.indexOf(search, index + search.length)) {
    positions.push(index);
    if (positions.length > 1000) break;
  }
  return positions;
}

const LINE_NUMBER_PREFIX = /^\s*\d+\t/;

function stripLineNumbers(text: string) {
  const lines = text.split("\n");
  const numbered = lines.filter((line) => line.length);
  if (!numbered.length || !numbered.every((line) => LINE_NUMBER_PREFIX.test(line))) return null;
  return lines.map((line) => line.replace(LINE_NUMBER_PREFIX, "")).join("\n");
}

const SINGLE_QUOTES = /[‘’‚‛]/;
const DOUBLE_QUOTES = /[“”„‟]/;
const DASHES = /[-‐‑‒–—―−]/;
const SPACES = /[ \t   -   　]/;
const INVISIBLE = /[\r­​-‍⁠﻿]/;

/** Text in canonical form; for each character, the [start, end) range of the original it came from. */
export type CanonicalText = { text: string; starts: number[]; ends: number[] };

/**
 * The form old_string and the file are compared in when they do not match
 * exactly. Every rule is typographic and cannot change what the text says:
 * Unicode composition (NFC), curly versus straight quotes, dash variants and
 * runs ("—", "--" and "-" alike), "…" versus "...", non-breaking and other
 * special spaces, invisible characters (zero-width, soft hyphen, BOM, CR),
 * repeated spaces inside a line, and spaces at line ends. Indentation is kept.
 */
export function canonicalForMatch(input: string): CanonicalText {
  const out: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let lineStart = true;
  const push = (character: string, start: number, end: number) => { out.push(character); starts.push(start); ends.push(end); };
  const trimLineEnd = () => { while (out.at(-1) === " ") { out.pop(); starts.pop(); ends.pop(); } };
  for (const cluster of input.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const start = cluster.index;
    const end = start + cluster[0].length;
    for (const character of cluster[0].normalize("NFC")) {
      if (INVISIBLE.test(character)) continue;
      if (character === "\n") { trimLineEnd(); push("\n", start, end); lineStart = true; continue; }
      if (SPACES.test(character)) {
        // Indentation keeps its tabs and width; elsewhere a run of spaces is one space.
        if (lineStart) push(character === "\t" ? "\t" : " ", start, end);
        else if (out.at(-1) === " ") ends[ends.length - 1] = end;
        else push(" ", start, end);
        continue;
      }
      lineStart = false;
      if (DASHES.test(character)) {
        if (out.at(-1) === "-" && ends.at(-1) === start) ends[ends.length - 1] = end;
        else push("-", start, end);
      } else if (character === "…") {
        for (let dot = 0; dot < 3; dot++) push(".", start, end);
      } else {
        push(SINGLE_QUOTES.test(character) ? "'" : DOUBLE_QUOTES.test(character) ? "\"" : character, start, end);
      }
    }
  }
  trimLineEnd();
  return { text: out.join(""), starts, ends };
}

/** Where `needle` occurs in `haystack` (both canonical), as ranges of the original haystack text. */
function canonicalMatches(haystack: CanonicalText, needle: string): Match[] {
  const found: Match[] = [];
  if (!needle) return found;
  for (let index = haystack.text.indexOf(needle); index !== -1; index = haystack.text.indexOf(needle, index + 1)) {
    const last = index + needle.length - 1;
    // Skip matches that begin or end inside one original character's expansion (part of an "…").
    if (index > 0 && haystack.starts[index - 1] === haystack.starts[index]) continue;
    if (last + 1 < haystack.text.length && haystack.ends[last + 1] === haystack.ends[last]) continue;
    const start = haystack.starts[index];
    if (found.length && start < found.at(-1)!.index + found.at(-1)!.length) continue;
    found.push({ index: start, length: haystack.ends[last] - start });
    if (found.length > 1000) break;
  }
  return found;
}

type Match = { index: number; length: number };

/**
 * Find old_string in content, forgiving the usual model slips: pasted Read
 * line numbers, LF versus CRLF, and the typographic differences
 * canonicalForMatch ignores. Never fuzzy: a match differs from old_string
 * only in ways that cannot change the text's meaning. Returns the matches and
 * the strings to use.
 */
export function findEditTarget(content: string, oldString: string, newString: string): { matches: Match[]; oldString: string; newString: string; note?: string } {
  const exact = countOccurrences(content, oldString);
  if (exact.length) return { matches: exact.map((index) => ({ index, length: oldString.length })), oldString, newString };
  const crlf = content.includes("\r\n");
  const candidates: { old: string; next: string; note?: string }[] = [];
  const stripped = stripLineNumbers(oldString);
  if (stripped !== null) candidates.push({ old: stripped, next: stripLineNumbers(newString) ?? newString, note: "Removed Read line-number prefixes from old_string." });
  for (const candidate of [{ old: oldString, next: newString }, ...candidates]) {
    if (crlf && !candidate.old.includes("\r\n")) {
      candidates.push({ old: candidate.old.replace(/\n/g, "\r\n"), next: candidate.next.replace(/\r?\n/g, "\r\n"), note: candidate.note });
    }
  }
  for (const candidate of candidates) {
    const found = countOccurrences(content, candidate.old);
    if (found.length) return { matches: found.map((index) => ({ index, length: candidate.old.length })), oldString: candidate.old, newString: candidate.next, note: candidate.note };
  }
  const canonicalContent = canonicalForMatch(content);
  for (const candidate of [{ old: oldString, next: newString, note: undefined as string | undefined }, ...candidates.filter((item) => !item.old.includes("\r\n"))]) {
    const found = canonicalMatches(canonicalContent, canonicalForMatch(candidate.old).text);
    if (found.length) {
      const note = [candidate.note, "Matched after ignoring typographic differences (quotes, dashes, ellipses, special or repeated spaces, invisible characters, Unicode composition); new_string was written as given."].filter(Boolean).join(" ");
      return { matches: found, oldString: candidate.old, newString: crlf ? candidate.next.replace(/\r?\n/g, "\r\n") : candidate.next, note };
    }
  }
  return { matches: [], oldString, newString };
}

/** Old strings shorter than this get the line-based hint only. */
const MIN_PASSAGE_HINT_CHARS = 24;
/** At most this many canonical characters of old_string are compared for the hint. */
const PASSAGE_HINT_NEEDLE_CHARS = 600;
/** The hint's edit-distance search is skipped past this many cells (file × needle). */
const PASSAGE_HINT_BUDGET = 60_000_000;
const PASSAGE_HINT_RATIO = 0.75;

/** At most this many lines of the closest passage are shown. */
const PASSAGE_HINT_MAX_LINES = 40;

/**
 * Where old_string most nearly occurs: the [start, end) range of content with
 * the fewest differing characters. Long old_strings are located by their
 * first and last PASSAGE_HINT_NEEDLE_CHARS characters; `certain` is false when
 * the end could only be estimated from the length.
 */
export function closestRange(content: string, oldString: string): { start: number; end: number; ratio: number; certain: boolean } | null {
  const needle = canonicalForMatch(oldString).text;
  if (needle.length < MIN_PASSAGE_HINT_CHARS) return null;
  const head = needle.slice(0, PASSAGE_HINT_NEEDLE_CHARS);
  const haystack = canonicalForMatch(content);
  if (haystack.text.length * head.length > PASSAGE_HINT_BUDGET) return null;
  const match = approximateMatch(head, haystack.text);
  if (!match || match.ratio < PASSAGE_HINT_RATIO || match.end <= match.start) return null;
  let end = match.end;
  let ratio = match.ratio;
  let certain = true;
  if (needle.length > head.length) {
    // Where the tail lands, searched just past the head.
    const tail = needle.slice(-PASSAGE_HINT_NEEDLE_CHARS);
    const to = Math.min(haystack.text.length, match.start + Math.ceil(needle.length * 1.25) + 50);
    const tailMatch = approximateMatch(tail, haystack.text.slice(match.start, to));
    if (tailMatch && tailMatch.ratio >= PASSAGE_HINT_RATIO && match.start + tailMatch.end > match.end) {
      end = match.start + tailMatch.end;
      ratio = Math.min(ratio, tailMatch.ratio);
    } else {
      end = Math.min(haystack.text.length, match.end + needle.length - head.length);
      certain = false;
    }
  }
  return { start: haystack.starts[match.start], end: haystack.ends[Math.max(match.start, end - 1)], ratio, certain };
}

/** Widen [start, end) so it does not cut a word in half. */
function widenToWords(content: string, start: number, end: number) {
  const word = /[\p{L}\p{N}\p{M}_]/u;
  while (start > 0 && word.test(content[start - 1]) && word.test(content[start])) start--;
  while (end < content.length && end > 0 && word.test(content[end - 1]) && word.test(content[end])) end++;
  return { start, end };
}

/**
 * Where old_string most nearly occurs, for the not-found error: the passage
 * with the fewest differing characters, as numbered lines to copy from. Only
 * a hint; Edit never matches approximately. `range` is set when the whole
 * passage is shown and its ends are known, so ApplyEdit can replace it.
 */
function closestPassage(content: string, oldString: string): { text: string; range: { start: number; end: number } | null } | null {
  const found = closestRange(content, oldString);
  if (!found) return null;
  const lines = splitLines(content);
  const first = lineOfOffset(content, found.start);
  const lastOfRange = lineOfOffset(content, found.end - 1);
  const last = Math.min(lines.length, lastOfRange, first + PASSAGE_HINT_MAX_LINES - 1);
  const percent = Math.round(found.ratio * 100);
  const text = `\nThe closest passage (about ${percent}% the same) is at ${first === last ? `line ${first}` : `lines ${first}-${last}`}. If it is the text you mean, copy old_string from it exactly:\n${lines.slice(first - 1, last).map((line, index) => numberLine(first + index, line)).join("\n")}`;
  return { text, range: found.certain && last === lastOfRange ? widenToWords(content, found.start, found.end) : null };
}

export function closestLines(content: string, oldString: string) {
  const passage = closestPassage(content, oldString);
  if (passage) return passage.text;
  const firstLine = oldString.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!firstLine) return "";
  const lines = splitLines(content);
  const needle = firstLine.toLowerCase();
  const scored = lines.map((line, index) => {
    const value = line.trim().toLowerCase();
    let prefix = 0;
    while (prefix < value.length && prefix < needle.length && value[prefix] === needle[prefix]) prefix++;
    const score = value.includes(needle) || (needle.includes(value) && value.length > 8) ? 1000 + value.length : prefix;
    return { index, score };
  }).filter((item) => item.score >= Math.min(12, needle.length)).sort((left, right) => right.score - left.score).slice(0, 3);
  if (!scored.length) return "";
  return `\nThe closest lines in the file are:\n${scored.map(({ index }) => numberLine(index + 1, lines[index])).join("\n")}`;
}

/** A notebook shared or unshared since the run started is not written to: its rules (suggestions, or direct writes) changed under the run. */
function assertSharingUnchanged(context: ToolContext, resolved: ResolvedPath) {
  if (!context.sharedNotebooksAtStart) return;
  if (isSharedNotebookPath(resolved.path) === context.sharedNotebooksAtStart.has(resolved.notebook)) return;
  throw new ToolError(`The sharing of the notebook "${resolved.notebook}" changed while this run was going, so the agent will not write to ${resolved.path}: the rules for changes there are different now. Nothing was written. Ask the user to start a new request.`);
}

export function assertWritable(context: ToolContext, resolved: ResolvedPath, { creating, embedBundles }: { creating: boolean; embedBundles?: Set<string> }) {
  if (context.permission === "read-only") throw new ToolError("You are in Read Only mode and cannot change files. Describe the change to the user instead.");
  assertSharingUnchanged(context, resolved);
  const fileType = getFileType(resolved.path);
  if (!isTextFileType(fileType ?? undefined)) {
    throw new ToolError(`${resolved.path} cannot be written: only Markdown (.md), LaTeX (.tex, .bib) and plain-text files can be edited.`);
  }
  if (resolved.pathParts[0] === ARCHIVE_DIR) throw new ToolError("Files in the _archive folder cannot be changed.");
  if (isSharedNotebookPath(resolved.path) && creating && !docKindForPath(resolved.path)) {
    // A new shared file is created empty and its content suggested, so it must be a type the host shares as a text document.
    throw new ToolError(`${resolved.path} cannot be created in a shared notebook: the agent can only add Markdown, LaTeX and plain-text files there. Give the content to the user in your reply instead.`);
  }
  // A note's Python sidecar belongs to the note: whoever may change the note may write it.
  // (Not for a new file in a shared notebook: that is a manifest change for everyone, which "Suggest in opened files" does not cover.)
  // So do the files of an HTML page bundle (a `…@html` folder, lib/html-embeds.ts) the open note embeds: `embedBundles`, from openNoteEmbedBundles.
  const sidecarOfOpenNote = !(creating && isSharedNotebookPath(resolved.path)) && ([...context.openFiles].some((open) => getFileType(open) === "markdown" && pythonSidecarPath(open) === resolved.path) || isInEmbedBundle(embedBundles, resolved.path));
  if (context.permission === "open-files" && !sidecarOfOpenNote) {
    if (creating) throw new ToolError("You can only modify files that are open in the editor, so you cannot create new files. Tell the user what file you would create, or ask them to switch the permission to \"Modify all files in Notebook/Folder\".");
    if (!context.openFiles.has(resolved.path)) {
      const open = [...context.openFiles];
      throw new ToolError(`You can only modify files that are open in the editor${open.length ? `: ${open.join(", ")}` : " (none are open)"}. ${resolved.path} is not open. Ask the user to open it, or describe the change instead.`);
    }
  }
  if (context.permission === "notebook" && resolved.notebook !== context.notebook) {
    throw new ToolError(`You can only modify files in the notebook "${context.notebook}". ${resolved.path} is outside it.`);
  }
}

function isInEmbedBundle(bundles: Set<string> | undefined, filePath: string) {
  if (!bundles) return false;
  for (const bundle of bundles) if (filePath.startsWith(`${bundle}/`)) return true;
  return false;
}

/**
 * The bundle folders (`Notebook/_assets/<note>/<name>@html`, library paths)
 * that the open notes embed, from each note's current text (the unsaved draft,
 * else the saved or shared text). Only these may be edited under "modify open
 * files": a folder's name says nothing about which note owns it once a note
 * is renamed, and notes whose names sanitize alike share an assets folder.
 */
export async function openNoteEmbedBundles(context: ToolContext) {
  const bundles = new Set<string>();
  for (const open of context.openFiles) {
    if (getFileType(open) !== "markdown") continue;
    let text: string | undefined;
    try {
      text = (await readCurrentText(context, await resolve(context, open)))?.content;
    } catch {
      continue;
    }
    if (!text) continue;
    for (const source of markdownImageSources(text)) {
      if (!isHtmlEmbedSource(source)) continue;
      try {
        const pagePath = embeddedPagePath(open, source);
        const [notebook, ...parts] = pagePath.split("/");
        const bundle = htmlEmbedBundleFolder(parts.join("/"));
        if (bundle) bundles.add(`${notebook}/${bundle}`);
      } catch {
        // An address that names no page grants nothing.
      }
    }
  }
  return bundles;
}

/** assertWritable with the embedded bundles of the open notes looked up when the path could be in one. */
async function assertWritableWithEmbeds(context: ToolContext, resolved: ResolvedPath, { creating }: { creating: boolean }) {
  const embedBundles = context.permission === "open-files" && resolved.path.includes("@html/") ? await openNoteEmbedBundles(context) : undefined;
  assertWritable(context, resolved, { creating, embedBundles });
}

/**
 * Refuses a change the user's role in a shared notebook does not allow;
 * returns the document. Changes there are suggestions, so commenters may
 * use the agent too; viewers and revoked notebooks may not.
 */
async function assertSharedWritable(context: ToolContext, resolved: ResolvedPath): Promise<ResolvedDoc | null> {
  const doc = await sharedDocFor(context, resolved);
  if (!doc) return null;
  if (!canSuggestShared(doc)) {
    throw new ToolError(doc.revoked || doc.role !== "viewer"
      ? `${resolved.path} is read-only: access to its shared notebook was revoked. Describe the change to the user instead.`
      : `Your role in this shared notebook (${doc.role}) cannot change or suggest changes to ${resolved.path}, so the agent cannot either. Describe the change to the user instead.`);
  }
  return doc;
}

/**
 * Where a Write to a text path of a shared notebook goes, decided by the host's manifest: the document there (an
 * existing file, which needs a Read first), or null when the path is vacant (a new file). Everything else is refused
 * in plain words: a file or folder that is not a shared text document, a document the host lists but has not indexed
 * yet, or a copy on this disk that the notebook does not hold (a create would collide with it, or bring back a file
 * that was removed).
 */
async function sharedWriteTarget(resolved: ResolvedPath, onDisk: boolean): Promise<ResolvedDoc | null> {
  const state = await sharedPathState(resolved.path).catch(sharedToolError);
  switch (state.kind) {
    case "doc": return state.doc;
    case "blob": throw new ToolError(`${resolved.path} is in the shared notebook as a file, not as a shared text document (it is too large or was added as a file), so the agent cannot change it.`);
    case "folder": throw new ToolError(`${resolved.path} is a folder in the shared notebook.`);
    case "syncing": throw new ToolError(`${resolved.path} is in the shared notebook, but this computer has not received it yet. Try again in a moment.`);
    case "vacant":
      if (onDisk) throw new ToolError(`${resolved.path} exists in this computer's copy of the shared notebook, but the notebook itself does not list it (it is a leftover or not shared yet), so the agent cannot write it. Choose another file name, or give the content to the user in your reply.`);
      return null;
  }
}

/**
 * What suggesting a change to a shared file produced, for the tool's result
 * text. `created`: the run added the file (empty) and this is its path, which
 * the host may have changed (another file took the name first) or a
 * collaborator may have moved. `offline`: this computer's notebook is
 * disconnected, so the change reaches collaborators only after it reconnects.
 */
export type SharedSuggestion = { suggestionIds: string[]; staleCount: number; repeatedCount?: number; withdrawnCount?: number; created?: string; offline?: boolean };

/** How the agent appears on its shared suggestions: "AI on behalf of" the user. */
function agentAiHint(context: ToolContext) {
  return { feature: "agent" as const, ...(context.model ? { model: context.model } : {}), runId: context.snapshots.runId, title: "AI Agent" };
}

/**
 * The content of a new shared file is one sync update; the server refuses
 * larger ones. Half the limit leaves room for how the text is encoded in it.
 */
const MAX_SHARED_CREATE_BYTES = Math.floor(SyncLimits.maxUpdateBytes / 2);

/** Idempotency keys of creates that did not finish, by run and path. */
const PENDING_CREATES = new WeakMap<RunSnapshots, Map<string, string>>();

/** Takes back a file this run just added, only while the host finds it untouched. False when it was kept or the outcome is unknown. */
async function removeUntouchedNewFile(context: ToolContext, doc: ResolvedDoc, fileId: string): Promise<boolean> {
  try {
    const result = await deleteSharedFileIfUntouched(doc.path, { expectedFileId: fileId, docId: doc.docId });
    if (result.unfinished.length) return false;
  } catch {
    // Refused (someone added to it meanwhile) or not answered: never delete on a guess.
    return false;
  }
  context.sharedDocs?.delete(doc.path);
  notifySearchChanges([doc.path]);
  return true;
}

/**
 * Adds the empty file, with an idempotency key so that an unanswered request
 * can be repeated without creating twice. A refusal is final; a timeout or a
 * dropped connection gets one repeat with the same key, and after that the
 * outcome is unknown (the file may exist).
 */
async function createEmptySharedFile(context: ToolContext, liberaPath: string, operationId: string) {
  try {
    return await createSharedFile(liberaPath, "", { operationId });
  } catch (error) {
    if (!(error instanceof SharedWriteError) || sharedRequestRefused(error)) createToolError(error);
  }
  context.signal.throwIfAborted();
  try {
    return await createSharedFile(liberaPath, "", { operationId });
  } catch (error) {
    if (error instanceof SharedWriteError && sharedRequestRefused(error)) createToolError(error);
    throw new ToolError(`The collaboration service did not confirm adding ${liberaPath}, so it may have been created. Do not create it again: Read ${liberaPath} to see whether it exists, and Write to it then.`);
  }
}

/**
 * A new file in a shared notebook: the host adds it empty through the
 * manifest, as the user's own "New file" would (so Finder, sync clients and
 * collaborators see one explicit create), and its content is one pending
 * suggestion, attributed to "AI on behalf of" the user. The text is there only
 * when someone accepts it; undo withdraws it and removes the file while it is
 * still empty. Only editors and owners may add files, as in the app, and only
 * a run that may create files ("notebook" permission) may.
 *
 * The undo record is made before the create request (with its idempotency
 * key), so a lost answer cannot leave an unrecorded file. Once the file
 * exists it is reported as a change of the run whatever happens next, and it
 * is removed again only when the suggestion surely was not made and the host
 * finds the file untouched; otherwise it is kept and the agent is told.
 */
async function createSharedAgentFile(context: ToolContext, resolved: ResolvedPath, content: string): Promise<SharedSuggestion> {
  const requested = resolved.path;
  if (!docKindForPath(requested)) {
    throw new ToolError(`${requested} cannot be created in a shared notebook: the agent can only add Markdown, LaTeX and plain-text files there. Give the content to the user in your reply instead.`);
  }
  if (context.permission !== "notebook") {
    throw new ToolError("You can only modify files that are open in the editor, so you cannot create new files. Tell the user what file you would create, or ask them to switch the permission to \"Modify all files in Notebook/Folder\".");
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_SHARED_CREATE_BYTES) {
    throw new ToolError(`The content for ${requested} is ${(bytes / 1024 / 1024).toFixed(1)} MB, more than a shared notebook takes in one change (${(MAX_SHARED_CREATE_BYTES / 1024 / 1024).toFixed(0)} MB). Split it into several smaller files, or give it to the user in your reply. Nothing was created.`);
  }
  const project = await sharedProjectFor(requested).catch(sharedToolError);
  if (!project) throw new ToolError(`${requested} is in a shared notebook this computer's collaboration host does not list right now, so the agent cannot add files there. Give the content to the user in your reply instead.`);
  if (project.revoked) throw new ToolError(`${requested} is read-only: access to its shared notebook was revoked. Give the content to the user in your reply instead.`);
  if (!canWriteSubdoc(project.role, "manifest")) {
    throw new ToolError(`Your role in this shared notebook (${project.role}) cannot add files, so the agent cannot create ${requested}. Suggest the content in an existing file, or give it to the user in your reply.`);
  }
  context.signal.throwIfAborted();
  // A path whose earlier create was refused or unconfirmed keeps its key, so the record made then still stands for this attempt.
  const operations = PENDING_CREATES.get(context.snapshots) ?? new Map<string, string>();
  PENDING_CREATES.set(context.snapshots, operations);
  const operationId = operations.get(requested) ?? randomUUID();
  operations.set(requested, operationId);
  // Before the request: if its answer is lost, undo still knows what to look for.
  await context.snapshots.recordSharedCreation(requested, { projectId: project.projectId, operationId })
    .catch((error: unknown) => { throw new ToolError(error instanceof Error ? error.message : `${requested} cannot be created again in this run.`); });
  const created = await createEmptySharedFile(context, requested, operationId);
  operations.delete(requested);
  const placed = created.paths[0] ?? requested;
  notifySearchChanges([placed]);

  // From here the file exists: the run's changes list it whatever fails below, unless it is removed again.
  let live = true;
  let suggested = false;
  let at = placed;
  try {
    const fileId = created.fileId;
    if (!fileId) throw new ToolError(`${placed} was added to the shared notebook, but the collaboration service did not say which file it is, so the agent cannot safely add content to it. It is empty and was kept: Read ${placed} and Write to it, or leave it.`);
    const key = await context.snapshots.completeSharedCreation(requested, { fileId, ...(placed !== requested ? { placedPath: placed } : {}) });
    // By identity: whatever sits at the path now (a concurrent move or merge) is not necessarily the file just created.
    const doc = await awaitSharedDoc(placed, { expectedFileId: fileId, signal: context.signal }).catch(sharedToolError);
    at = doc.path;
    context.sharedDocs ??= new Map();
    context.sharedDocs.set(doc.path, doc);
    await context.snapshots.setSharedDoc(key, doc.docId);
    if (placed !== requested) {
      // The host chose another name: it must be free of an earlier file's records too, as the requested one was.
      try { await assertSharedPlacedPathFree(placed); }
      catch (error) {
        const removed = await removeUntouchedNewFile(context, doc, fileId);
        if (removed) live = false;
        const why = error instanceof Error ? error.message : `${placed} still has records of an earlier file.`;
        throw new ToolError(`${why} ${removed ? `The new empty file was removed again.` : `The new empty file ${placed} could not be removed safely and was kept.`}`);
      }
    }
    context.signal.throwIfAborted();
    let result: Awaited<ReturnType<typeof suggestSharedText>>;
    try {
      result = await suggestSharedText(doc.path, "", content, agentAiHint(context), { doc, tolerateReadFailure: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "the suggestion failed";
      if (!sharedRequestRefused(error)) {
        // A timeout or dropped connection: the suggestion may exist, so the file is not touched.
        throw new ToolError(`${doc.path} was added, but it is not certain that its content was submitted as a suggestion (${message}). The file was kept: Read ${doc.path}, and Write to it to submit the content again (that replaces any pending suggestion of yours).`);
      }
      const removed = await removeUntouchedNewFile(context, doc, fileId);
      if (removed) live = false;
      throw new ToolError(`${message} ${removed ? `The new empty file ${doc.path} was removed again.` : `The new empty file ${doc.path} could not be removed safely (it may have been changed meanwhile) and was kept: Read it and Write to it to try again.`}`);
    }
    suggested = result.suggestionIds.length > 0;
    await context.snapshots.recordSuggestions(key, result.suggestionIds);
    // Read-failure after a successful suggestion: nothing to retry, only the text is unknown.
    if (result.staleCount || result.textRead === false) context.fileState.delete(doc.path);
    else context.fileState.set(doc.path, { hash: hashContent(result.text), partial: false });
    return {
      suggestionIds: result.suggestionIds,
      staleCount: result.staleCount,
      created: doc.path,
      ...(result.status && !result.status.connected ? { offline: true } : {}),
    };
  } finally {
    if (live) {
      context.changed.set(at, { created: true });
      context.emit({ type: "file_changed", path: at, created: true, shared: true, ...(suggested ? { suggested: true } : {}) });
    }
  }
}

/**
 * A change to a shared document: overlay suggestions through the host,
 * acting for the user (plan M3.4). The edits are made on `previous`, the text
 * the agent read, so a collaborator's edit elsewhere only moves them, and a
 * passage changed meanwhile is suggested as stale (what the agent saw next
 * to what is there now). The document's text does not change.
 */
async function suggestSharedAgentFile(context: ToolContext, resolved: ResolvedPath, doc: ResolvedDoc, content: string, previous: { content: string | null }): Promise<SharedSuggestion> {
  const before = previous.content ?? "";
  context.signal.throwIfAborted();
  const result = await suggestSharedText(resolved.path, before, content, agentAiHint(context), { doc, replaceOwn: true }).catch(sharedToolError);
  // One document has one record in the run, even when it is reached by another path now (a collaborator moved it).
  const key = context.snapshots.keyForDoc(doc.docId) ?? resolved.path;
  // A file this run added stays "created" in the run's changes (undo removes it while it is empty).
  const created = context.changed.get(key)?.created === true || context.changed.get(resolved.path)?.created === true;
  // The suggestion is live: the chat shows it even if keeping the undo record fails below.
  context.changed.set(resolved.path, { created });
  context.emit({ type: "file_changed", path: resolved.path, created, shared: true, suggested: true });
  if (!context.snapshots.has(key)) await context.snapshots.recordOriginal(key, before, undefined, { docId: doc.docId, mode: "suggest" });
  await context.snapshots.recordSuggestions(key, result.suggestionIds);
  // The text is what it was: the next Edit works on it without a new Read,
  // unless a collaborator's edit made part of this one stale.
  if (result.staleCount) context.fileState.delete(resolved.path);
  else context.fileState.set(resolved.path, { hash: hashContent(result.text), partial: false });
  return {
    suggestionIds: result.suggestionIds,
    staleCount: result.staleCount,
    ...(result.repeatedCount ? { repeatedCount: result.repeatedCount } : {}),
    ...(result.withdrawnCount ? { withdrawnCount: result.withdrawnCount } : {}),
  };
}

/** The tool result's lines about a new file in a shared notebook, whose content is a suggestion. */
function creationNote(resolved: ResolvedPath, suggestion: SharedSuggestion): string {
  const placed = suggestion.created ?? resolved.path;
  const moved = placed !== resolved.path ? ` (it is at ${placed}, not ${resolved.path}: the host chose another name, or a collaborator moved it; use that path from now on)` : "";
  const ids = suggestion.suggestionIds;
  const body = ids.length
    ? `Its content is submitted as a suggestion, pending review (${plural(ids.length, "suggestion")}: ${ids.join(", ")}): the file stays empty until someone accepts it.`
    : "It is empty.";
  const offline = suggestion.offline ? " This notebook is offline on this computer: the file and its suggestion are saved here and reach collaborators when it reconnects." : "";
  return `Added ${placed} to the shared notebook${moved}. ${body}${offline}\n${SHARED_CREATE_NOTE}`;
}

/** The tool result's lines about a suggestion on a shared file. */
function suggestionNote(resolved: ResolvedPath, suggestion: SharedSuggestion): string {
  const ids = suggestion.suggestionIds;
  const stale = suggestion.staleCount ? ` ${plural(suggestion.staleCount, "part")} of it ${suggestion.staleCount === 1 ? "is" : "are"} stale because a collaborator changed that text since you read it; Read the file again before suggesting more there.` : "";
  const repeated = suggestion.repeatedCount ? ` ${plural(suggestion.repeatedCount, "part")} of it ${suggestion.repeatedCount === 1 ? "was" : "were"} already pending from your earlier suggestion and ${suggestion.repeatedCount === 1 ? "was" : "were"} not suggested again.` : "";
  const replaced = suggestion.withdrawnCount ? ` It replaces ${plural(suggestion.withdrawnCount, "earlier suggestion")} of yours on the same passage.` : "";
  return `Suggested a change to ${resolved.path}: suggested, pending review (${plural(ids.length, "suggestion")}${ids.length ? `: ${ids.join(", ")}` : ""}).${repeated}${replaced}${stale}\n${SHARED_SUGGEST_NOTE}`;
}

export async function writeAgentFile(context: ToolContext, resolved: ResolvedPath, content: string, previous: { content: string | null; fromDraft: boolean; shared?: ResolvedDoc }, verifyUnchanged = false): Promise<SharedSuggestion | null> {
  // Nothing at this path yet: in a shared notebook the host adds the file.
  if (!previous.shared && previous.content === null && isSharedNotebookPath(resolved.path)) return createSharedAgentFile(context, resolved, content);
  const shared = previous.shared ?? await assertSharedWritable(context, resolved);
  if (shared) return suggestSharedAgentFile(context, resolved, shared, content, previous);
  // A notebook shared since the check: writing here would bypass the host
  // and lose attribution (SharedDocumentError, 409 shared-document).
  assertNotSharedItem(resolved.notebook, resolved.pathParts);
  assertSharingUnchanged(context, resolved);
  let disk = previous.content;
  if (previous.fromDraft) {
    try { disk = await readFile(resolved.absolutePath, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; else disk = null; }
  }
  if (!context.snapshots.has(resolved.path)) {
    // Keep what was on disk (and any unsaved draft the agent built on) for undo.
    await context.snapshots.recordOriginal(resolved.path, disk, previous.fromDraft ? previous.content ?? undefined : undefined);
  }
  await withReviewWrite(resolved.path, previous.content, context.manualReview ? context.snapshots.runId : null, async () => {
    // Re-resolve after waiting for review decisions, including moves and sharing.
    const target = await resolveLibraryPath(resolved.path);
    assertNotSharedItem(target.notebook, target.pathParts);
    await mkdir(path.dirname(target.absolutePath), { recursive: true });
    await writeFile(target.absolutePath, content, "utf8");
    notifySearchChanges([resolved.path]);
    await context.snapshots.recordWritten(resolved.path, content);
    context.drafts.delete(resolved.path);
    context.fileState.set(resolved.path, { hash: hashContent(content), partial: false });
    const created = context.changed.get(resolved.path)?.created ?? previous.content === null;
    context.changed.set(resolved.path, { created });
    context.emit({ type: "file_changed", path: resolved.path, created, ...(context.manualReview ? { review: true } : {}) });
  }, async () => {
    const latest = await readCurrentText(context, resolved);
    let latestDisk = latest?.content ?? null;
    if (previous.fromDraft) {
      try { latestDisk = await readFile(resolved.absolutePath, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; else latestDisk = null; }
    }
    if (latestDisk !== disk || (latest?.content ?? null) !== previous.content || (latest?.fromDraft ?? false) !== previous.fromDraft) {
      throw new ToolError(verifyUnchanged ? `${resolved.path} changed while Python was updating its figures. Run it again; your edits were kept.` : `${resolved.path} changed since you read it. Read it again before editing.`);
    }
  });
  return null;
}

const editTool: AgentTool = {
  name: "Edit",
  kind: "write",
  description: `Replaces exact text in a file. This is the way to change existing notes.

Usage:
- You must Read the file in this conversation before editing it. If the file changed since you read it, Read it again.
- old_string must match the file exactly, including whitespace and indentation, and must not include Read's line-number prefixes (the number and tab at the start of each line).
- old_string must occur exactly once in the file. If it occurs several times, add surrounding lines to make it unique, or set replace_all to true to change every occurrence (useful for renaming a term or tag throughout a file).
- new_string replaces it and must differ from old_string. To delete text, use an empty new_string.
- Make the smallest edit that does the job; keep the note's existing formatting and style. To insert text, include a nearby line in old_string and repeat it in new_string with the new text added.
- The result shows the edited region with line numbers, so you can check it without reading the file again.`,
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Library path of the file to edit." },
      old_string: { type: "string", description: "The exact text to replace." },
      new_string: { type: "string", description: "The replacement text." },
      replace_all: { type: "boolean", description: "Replace every occurrence of old_string (default false)." },
    },
    required: ["file_path", "old_string", "new_string"],
    additionalProperties: false,
  },
  describe: (args, t) => args.file_path === undefined || args.file_path === null ? t("tools.edit.describeUnknown") : t("tools.edit.describe", { path: String(args.file_path) }),
  async run(args, context) {
    const resolved = await resolve(context, requireString(args, "file_path"));
    const oldString = requireString(args, "old_string", { allowEmpty: true });
    const newString = requireString(args, "new_string", { allowEmpty: true });
    const replaceAll = optionalBoolean(args, "replace_all") ?? false;
    await assertWritableWithEmbeds(context, resolved, { creating: false });
    const sharedDoc = await assertSharedWritable(context, resolved);
    const current = await readCurrentText(context, resolved);
    if (!current) return missingFileError(context, resolved);
    // A shared file the host could not serve must not be edited from its working copy.
    if (sharedDoc && !current.shared) await readSharedText(resolved.path, { doc: sharedDoc }).catch(sharedToolError);
    const state = context.fileState.get(resolved.path);
    if (!state) throw new ToolError(`Read ${resolved.path} before editing it.`);
    if (hashContent(current.content) !== state.hash) throw new ToolError(`${resolved.path} changed since you read it. Read it again before editing.`);
    if (!oldString) throw new ToolError("old_string is empty. To add text, include a neighboring line in old_string and repeat it in new_string; to create a file, use Write.");
    if (oldString === newString) throw new ToolError("old_string and new_string are identical; there is nothing to change.");
    const target = findEditTarget(current.content, oldString, newString);
    if (!target.matches.length) {
      throw new ToolError(`old_string was not found in ${resolved.path}. Check whitespace and line breaks, and copy the text from your latest Read without line numbers.${notFoundHint(context, resolved.path, current.content, oldString, newString, replaceAll)}`);
    }
    if (target.matches.length > 1 && !replaceAll) {
      const lines = target.matches.slice(0, 10).map((match) => lineOfOffset(current.content, match.index));
      throw new ToolError(`old_string matches ${target.matches.length} places in ${resolved.path} (lines ${lines.join(", ")}${target.matches.length > 10 ? ", …" : ""}). Add surrounding lines to make it unique, or set replace_all to true.`);
    }
    return replaceMatches(context, resolved, current, replaceAll ? target.matches : target.matches.slice(0, 1), target.newString, target.note);
  },
  previewDiff: (args) => typeof args.old_string === "string" && typeof args.new_string === "string"
    ? { removed: args.old_string, added: args.new_string }
    : undefined,
};

/** Replace each match with newString (in the file's line endings) and write the file. */
async function replaceMatches(context: ToolContext, resolved: ResolvedPath, current: { content: string; fromDraft: boolean; shared?: ResolvedDoc }, matches: Match[], newString: string, note?: string): Promise<ToolResult> {
  const t = agentT(context);
  const replacement = current.content.includes("\r\n") ? newString.replace(/\r?\n/g, "\r\n") : newString;
  let next = "";
  let cursor = 0;
  for (const match of matches) {
    next += current.content.slice(cursor, match.index) + replacement;
    cursor = match.index + match.length;
  }
  next += current.content.slice(cursor);
  const suggested = await writeAgentFile(context, resolved, next, current);
  const firstStart = matches[0].index;
  const count = matches.length;
  const snippet = snippetAround(next, firstStart, firstStart + replacement.length);
  if (suggested) {
    const text = [suggestionNote(resolved, suggested), note, `Proposed region (the file still reads as before):\n${snippet}`].filter(Boolean).join("\n");
    return ok(text, t("tools.edit.suggested"), snippet);
  }
  const text = [`Edited ${resolved.path}${count > 1 ? ` (${count} replacements)` : ""}.`, note, `Edited region:\n${snippet}`].filter(Boolean).join("\n");
  return ok(text, count > 1 ? t("tools.edit.replacements", { count }) : t("tools.edit.edited"), snippet);
}

/** Pending edits kept per run; older ones are dropped past this. */
const MAX_PENDING_EDITS = 5;

function quoteEnd(text: string, fromStart: boolean) {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= 40) return `“${flat}”`;
  return fromStart ? `“${flat.slice(0, 30)}…”` : `“…${flat.slice(-30)}”`;
}

/**
 * The not-found hint for Edit. When the closest passage is shown whole, the
 * edit is kept under an id: if that passage is what the model meant,
 * ApplyEdit puts new_string there without the model sending it again.
 */
function notFoundHint(context: ToolContext, filePath: string, content: string, oldString: string, newString: string, replaceAll: boolean) {
  const passage = closestPassage(content, oldString);
  if (!passage) return closestLines(content, oldString);
  if (!passage.range || replaceAll) return passage.text;
  const { start, end } = passage.range;
  const store = context.pendingEdits ??= { next: 1, edits: new Map() };
  const id = `edit-${store.next++}`;
  store.edits.set(id, { path: filePath, hash: hashContent(content), start, end, removed: content.slice(start, end), newString });
  while (store.edits.size > MAX_PENDING_EDITS) store.edits.delete(store.edits.keys().next().value!);
  const removed = content.slice(start, end);
  const firstLine = lineOfOffset(content, start);
  const lastLine = lineOfOffset(content, end - 1);
  const span = firstLine === lastLine
    ? `${quoteEnd(removed, true)} on line ${firstLine}${removed.replace(/\s+/g, " ").trim().length > 40 ? ` through ${quoteEnd(removed, false)}` : ""}`
    : `${quoteEnd(removed, true)} on line ${firstLine} through ${quoteEnd(removed, false)} on line ${lastLine}`;
  return `${passage.text}\nIf that passage is what you meant to replace, call ApplyEdit with edit_id "${id}" instead: it replaces the passage from ${span} with your new_string, so you do not send it again. Check the passage first; if it is not the text you meant, retry Edit instead.`;
}

const applyEditTool: AgentTool = {
  name: "ApplyEdit",
  kind: "write",
  description: `Applies an Edit whose old_string was not found to the closest passage that Edit's error showed, using the new_string you already sent.

Usage:
- Use only an edit_id from an Edit error in this conversation, and only when the passage that error showed is the text you meant to replace. It replaces exactly that passage, which differs from your old_string; new_string is used as you sent it.
- If the passage is not what you meant, do not use the id: retry Edit with old_string copied from the file.
- An edit_id works once, and only while the file is unchanged since the error.`,
  parameters: {
    type: "object",
    properties: {
      edit_id: { type: "string", description: "The edit_id from the Edit error, e.g. \"edit-1\"." },
    },
    required: ["edit_id"],
    additionalProperties: false,
  },
  describe: (_args, t) => t("tools.applyEdit.describe"),
  previewDiff: (args, context) => {
    const pending = typeof args.edit_id === "string" ? context.pendingEdits?.edits.get(args.edit_id) : undefined;
    return pending ? { removed: pending.removed, added: pending.newString } : undefined;
  },
  async run(args, context) {
    const id = requireString(args, "edit_id");
    const pending = context.pendingEdits?.edits.get(id);
    if (!pending) throw new ToolError(`There is no pending edit "${id}". An edit_id comes from an Edit error in this conversation and works once; make the change with Edit.`);
    context.pendingEdits!.edits.delete(id);
    const resolved = await resolve(context, pending.path);
    await assertWritableWithEmbeds(context, resolved, { creating: false });
    const sharedDoc = await assertSharedWritable(context, resolved);
    const current = await readCurrentText(context, resolved);
    if (!current) return missingFileError(context, resolved);
    if (sharedDoc && !current.shared) await readSharedText(resolved.path, { doc: sharedDoc }).catch(sharedToolError);
    const state = context.fileState.get(resolved.path);
    if (hashContent(current.content) !== pending.hash || state?.hash !== pending.hash) {
      throw new ToolError(`${resolved.path} changed since ${id} was offered, so it was not applied. Read the file again and make the change with Edit.`);
    }
    return replaceMatches(context, resolved, current, [{ index: pending.start, length: pending.end - pending.start }], pending.newString,
      `Replaced the closest passage to your old_string (${id}).`);
  },
};

const writeTool: AgentTool = {
  name: "Write",
  kind: "write",
  description: `Creates a file, or replaces a file's entire content.

Usage:
- Prefer Edit for changes to existing notes: it is safer and shows exactly what changed. Use Write to create a new note, or when rewriting nearly all of a file.
- Overwriting an existing file requires that you Read the whole file first in this conversation.
- file_path is a library path; missing folders are created. New notes should be Markdown (.md) unless the user asks otherwise; .tex, .bib and plain-text extensions also work.
- Write the complete content. Never leave placeholders such as "rest of the note unchanged".`,
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Library path of the file to create or overwrite." },
      content: { type: "string", description: "The complete file content." },
    },
    required: ["file_path", "content"],
    additionalProperties: false,
  },
  describe: (args, t) => args.file_path === undefined || args.file_path === null ? t("tools.write.describeUnknown") : t("tools.write.describe", { path: String(args.file_path) }),
  async run(args, context) {
    const t = agentT(context);
    const resolved = await resolve(context, requireString(args, "file_path"));
    const content = requireString(args, "content", { allowEmpty: true });
    const stats = await statLibraryPath(resolved);
    if (stats?.isDirectory()) throw new ToolError(`${resolved.path} is a folder.`);
    // In a shared notebook the host's manifest says whether the file exists, not this computer's disk: a follower's
    // copy can lag behind a new document, or still hold one that was removed.
    let sharedDoc: ResolvedDoc | null = null;
    let exists = !!stats || context.drafts.has(resolved.path);
    if (isSharedNotebookPath(resolved.path) && isTextFileType(getFileType(resolved.path) ?? undefined)) {
      sharedDoc = await sharedWriteTarget(resolved, !!stats);
      exists = !!sharedDoc;
    }
    await assertWritableWithEmbeds(context, resolved, { creating: !exists });
    if (!exists && !path.extname(resolved.path)) throw new ToolError(`Add a file extension to ${resolved.path}, e.g. "${resolved.path}.md".`);
    // A new shared file has no document yet: writeAgentFile checks the role and has the host add it.
    if (exists) sharedDoc = await assertSharedWritable(context, resolved);
    let previous: { content: string | null; fromDraft: boolean; shared?: ResolvedDoc } = { content: null, fromDraft: false };
    if (exists) {
      const current = await readCurrentText(context, resolved);
      if (!current) return missingFileError(context, resolved);
      if (sharedDoc && !current.shared) await readSharedText(resolved.path, { doc: sharedDoc }).catch(sharedToolError);
      const state = context.fileState.get(resolved.path);
      if (!state || state.partial) throw new ToolError(`${resolved.path} already exists. Read the whole file before overwriting it, or use Edit to change part of it.`);
      if (hashContent(current.content) !== state.hash) throw new ToolError(`${resolved.path} changed since you read it. Read it again before overwriting it.`);
      if (current.content === content) {
        // The text already is what the agent wants, but its own pending proposals on the file would still change it:
        // writing the current text withdraws them (an empty file the run made is the usual case).
        if (sharedDoc && context.changed.has(resolved.path)) {
          const withdrawn = await withdrawSharedRun(resolved.path, sharedDoc.docId, context.snapshots.runId).catch(sharedToolError);
          if (withdrawn.withdrawn.length) {
            return ok(`Withdrew your ${plural(withdrawn.withdrawn.length, "pending suggestion")} on ${resolved.path}. The file is unchanged${content === "" ? " and stays empty" : ""}; nothing is pending from you there now.`, t("tools.write.unchanged"));
          }
        }
        return ok(`${resolved.path} already has this content; nothing changed.`, t("tools.write.unchanged"));
      }
      previous = current;
    }
    const suggested = await writeAgentFile(context, resolved, content, previous);
    const lineCount = splitLines(content).length;
    if (suggested?.created) return ok(creationNote(resolved, suggested), t("tools.write.suggested"), preview(content));
    if (suggested) return ok(suggestionNote(resolved, suggested), t("tools.write.suggested"), preview(content));
    return ok(`${exists ? "Overwrote" : "Created"} ${resolved.path} (${plural(lineCount, "line")}).`, t(exists ? "tools.write.overwrote" : "tools.write.created", { count: lineCount }), preview(content));
  },
};

/** Changed lines between two texts, as -/+ hunks with the new text's line numbers, for PythonEdit's result. */
function describeTextChanges(before: string, after: string, { maxHunks = 6, maxLinesPerSide = 8 } = {}) {
  const hunks = diffTexts(before, after);
  const sideLines = (text: string) => text ? splitLines(text) : [];
  let added = 0;
  let removed = 0;
  const shown: string[] = [];
  for (const [index, hunk] of hunks.entries()) {
    const gone = sideLines(before.slice(hunk.fromA, hunk.toA));
    const come = sideLines(after.slice(hunk.fromB, hunk.toB));
    removed += gone.length;
    added += come.length;
    if (index >= maxHunks) continue;
    const side = (lines: string[], mark: string) => [
      ...lines.slice(0, maxLinesPerSide).map((line) => `${mark} ${line.length > 300 ? `${line.slice(0, 300)}…` : line}`),
      ...(lines.length > maxLinesPerSide ? [`${mark} … ${plural(lines.length - maxLinesPerSide, "more line")}`] : []),
    ];
    shown.push([`@@ line ${lineOfOffset(after, hunk.fromB)} @@`, ...side(gone, "-"), ...side(come, "+")].join("\n"));
  }
  if (hunks.length > maxHunks) shown.push(`… ${plural(hunks.length - maxHunks, "more changed passage")}`);
  return { hunks: hunks.length, added, removed, text: shown.join("\n") };
}

/** Image sources of a Markdown note, once per image, sorted: PythonEdit leaves them as they are. */
function imageSourceList(markdown: string) {
  return markdownImageSourceOccurrences(markdown).sort();
}

const pythonEditTool: AgentTool = {
  name: "PythonEdit",
  kind: "write",
  description: `Changes a text file by running Python code on its content: for mechanical, file-wide edits that would take many Edit calls, such as regex replacements, reformatting or re-indenting badly formatted text, normalizing whitespace, quotes, list markers or heading levels, renumbering, or rebuilding a table.

Usage:
- Read the file first in this conversation; the code works on the whole file, also on parts you did not read.
- code: Python run with the file's complete content in the variable \`text\` (a str with "\\n" line breaks; the file's own line endings are restored on save). Reassign \`text\` to the new content; whatever \`text\` holds at the end is saved. The standard library (re, textwrap, json, csv, unicodedata…) is available; print() output comes back to you.
- The code gets only the text: it cannot read or write files, has no network, and nothing it draws is kept. It does not make figures: plots and computed results for notes go through the python-results skill (RunPython).
- The change is saved like an Edit (undo, review and shared-notebook suggestions apply). Images in a Markdown note must stay exactly as they are: a run that would add, remove or change an image link is refused; change images with Edit.
- The result lists the changed lines; check them. If the code raises an error, nothing is saved and you get the traceback.
- For one or a few local changes, use Edit instead. Never use this to write content you compose yourself; use Edit or Write for that.`,
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Library path of the file to change." },
      code: { type: "string", description: "Python code that reads and reassigns the variable text." },
      timeout_seconds: { type: "integer", description: `Time limit (default ${DEFAULT_TRANSFORM_TIMEOUT_MS / 1000}, at most ${MAX_TRANSFORM_TIMEOUT_MS / 1000}).` },
    },
    required: ["file_path", "code"],
    additionalProperties: false,
  },
  describe: (args, t) => args.file_path === undefined || args.file_path === null ? t("tools.pythonEdit.describeUnknown") : t("tools.pythonEdit.describe", { path: String(args.file_path) }),
  async run(args, context) {
    const t = agentT(context);
    const resolved = await resolve(context, requireString(args, "file_path"));
    const code = requireString(args, "code");
    const timeout = optionalInteger(args, "timeout_seconds", { min: 1, max: MAX_TRANSFORM_TIMEOUT_MS / 1000 });
    await assertWritableWithEmbeds(context, resolved, { creating: false });
    const sharedDoc = await assertSharedWritable(context, resolved);
    const current = await readCurrentText(context, resolved);
    if (!current) return missingFileError(context, resolved);
    if (sharedDoc && !current.shared) await readSharedText(resolved.path, { doc: sharedDoc }).catch(sharedToolError);
    const state = context.fileState.get(resolved.path);
    if (!state) throw new ToolError(`Read ${resolved.path} before changing it.`);
    if (hashContent(current.content) !== state.hash) throw new ToolError(`${resolved.path} changed since you read it. Read it again before changing it.`);

    const crlf = current.content.includes("\r\n");
    const input = crlf ? current.content.replace(/\r\n/g, "\n") : current.content;
    let outcome: PythonTransformResult;
    try {
      outcome = await runPythonTransform({ text: input, code, timeoutMs: timeout ? timeout * 1000 : undefined, signal: context.signal });
    } catch (error) {
      if (error instanceof PythonRunError || (error instanceof Error && /Python is not set up/.test(error.message))) throw new ToolError(`${error.message} Nothing was written.`);
      throw error;
    }
    const printed = outcome.stdout.trim() ? `\n\nprint output:\n${capText(outcome.stdout.replace(/\s+$/, ""), 8_000, "Print less.")}` : "";
    if (!outcome.ok) {
      const failure = outcome.error.traceback.trim() || `${outcome.error.type}: ${outcome.error.message}`;
      return { text: `The code failed, so ${resolved.path} was not changed.\n${failure}${printed}`, isError: true, result: t("tools.pythonEdit.failed", { type: outcome.error.type }), detail: failure.slice(0, 1_500) };
    }
    const next = crlf ? outcome.text.replace(/\r?\n/g, "\r\n") : outcome.text;
    if (next === current.content) return ok(`The code left ${resolved.path} as it was; nothing changed.${printed}`, t("tools.pythonEdit.unchanged"));
    if (hasNul(next)) throw new ToolError(`The code put NUL characters into the text, so ${resolved.path} was not changed.`);
    if (Buffer.byteLength(next, "utf8") > MAX_TEXT_FILE_BYTES) throw new ToolError(`The new text is larger than ${MAX_TEXT_FILE_BYTES / 1024 / 1024} MB, so ${resolved.path} was not changed.`);
    if (getFileType(resolved.path) === "markdown") {
      const before = imageSourceList(current.content);
      const after = imageSourceList(next);
      if (before.join("\n") !== after.join("\n")) {
        const gone = before.filter((source) => !after.includes(source));
        const come = after.filter((source) => !before.includes(source));
        throw new ToolError(`The code would change the note's images (Python figures, embedded pages and pictures are linked by these paths), so ${resolved.path} was not changed.${gone.length ? ` Removed or changed: ${gone.slice(0, 5).join(", ")}.` : ""}${come.length ? ` New: ${come.slice(0, 5).join(", ")}.` : ""}${!gone.length && !come.length ? " The number of times an image appears changed." : ""} Leave image links untouched in the code (match around them), and make image changes with Edit.`);
      }
    }
    const changes = describeTextChanges(current.content, next);
    const suggested = await writeAgentFile(context, resolved, next, current);
    const summary = `${plural(changes.hunks, "changed passage")} (−${changes.removed} / +${changes.added} lines)`;
    if (suggested) return ok(`${suggestionNote(resolved, suggested)}\nProposed changes (the file still reads as before), ${summary}:\n${changes.text}${printed}`, t("tools.pythonEdit.suggested"), changes.text);
    return ok(`Changed ${resolved.path} with Python ${outcome.python}: ${summary}.\n${changes.text}${printed}`, t("tools.pythonEdit.changed", { count: changes.hunks }), changes.text);
  },
};

function formatTasks(tasks: AgentTask[]) {
  if (!tasks.length) return "The task list is empty.";
  return tasks.map((task) => `#${task.id} [${task.status}] ${task.subject}`).join("\n");
}

const taskCreateTool: AgentTool = {
  name: "TaskCreate",
  kind: "read",
  description: `Adds a task to your task list, which the user sees while you work.

Usage:
- For any job with three or more steps, create the tasks first, then work through them.
- Mark a task in_progress with TaskUpdate when you start it and completed as soon as it is done. Keep only one task in progress at a time.
- Do not use tasks for single, trivial steps.`,
  parameters: {
    type: "object",
    properties: {
      subject: { type: "string", description: "Short imperative title, e.g. \"Merge the two onboarding notes\"." },
      description: { type: "string", description: "Optional details." },
    },
    required: ["subject"],
    additionalProperties: false,
  },
  describe: (args, t) => t("tools.taskCreate.describe", { subject: quoted(args.subject) }),
  async run(args, context) {
    const subject = requireString(args, "subject").trim().slice(0, 300);
    if (context.tasks.length >= 50) throw new ToolError("The task list is full (50 tasks). Complete or delete tasks first.");
    const id = String(context.tasks.reduce((max, task) => Math.max(max, Number(task.id)), 0) + 1);
    context.tasks.push({ id, subject, status: "pending" });
    context.emit({ type: "tasks_updated", tasks: context.tasks.map((task) => ({ ...task })) });
    return ok(`Created task #${id}.\n\n${formatTasks(context.tasks)}`, agentT(context)("tools.taskCreate.result", { id }));
  },
};

/** Message values for a task line: a known status selects its translated word, any other is shown as given. */
function taskStatusValues(id: string, status: string) {
  const known = status === "pending" || status === "in_progress" || status === "completed" || status === "deleted";
  return { id, status: known ? status : "other", statusText: status.replace("_", " ") };
}

const taskUpdateTool: AgentTool = {
  name: "TaskUpdate",
  kind: "read",
  description: `Updates a task in your task list.

Usage:
- status: "in_progress" when you start a task, "completed" when it is done, "pending" to put it back, or "deleted" to remove a task that is no longer needed.
- subject optionally renames the task.`,
  parameters: {
    type: "object",
    properties: {
      taskId: { type: "string", description: "The task number, e.g. \"2\"." },
      status: { type: "string", enum: ["pending", "in_progress", "completed", "deleted"] },
      subject: { type: "string", description: "Optional new title." },
    },
    required: ["taskId"],
    additionalProperties: false,
  },
  describe: (args, t) => {
    const id = String(args.taskId ?? "?").replace(/^#/, "");
    return args.status ? t("tools.taskUpdate.describeStatus", taskStatusValues(id, String(args.status))) : t("tools.taskUpdate.describe", { id });
  },
  async run(args, context) {
    const raw = args.taskId;
    const taskId = String(typeof raw === "number" ? raw : requireString(args, "taskId")).replace(/^#/, "").trim();
    const index = context.tasks.findIndex((task) => task.id === taskId);
    if (index < 0) throw new ToolError(`There is no task #${taskId}.\n\n${formatTasks(context.tasks)}`);
    const status = optionalString(args, "status");
    const subject = optionalString(args, "subject");
    if (status === "deleted") context.tasks.splice(index, 1);
    else {
      if (status !== undefined && status !== "pending" && status !== "in_progress" && status !== "completed") throw new ToolError("status must be pending, in_progress, completed or deleted.");
      const task = context.tasks[index];
      if (status) task.status = status as AgentTaskStatus;
      if (subject?.trim()) task.subject = subject.trim().slice(0, 300);
    }
    context.emit({ type: "tasks_updated", tasks: context.tasks.map((task) => ({ ...task })) });
    return ok(formatTasks(context.tasks), status ? agentT(context)("tools.taskUpdate.statusResult", taskStatusValues(taskId, status)) : agentT(context)("tools.taskUpdate.updated", { id: taskId }));
  },
};

const skillTool: AgentTool = {
  name: "Skill",
  kind: "read",
  description: `Loads a skill: instructions, and sometimes extra tools, for a particular kind of job. The skills you can load are listed in the system prompt under "Skills".

Usage:
- Load a skill when the user's request is that skill's job, before you start the job. Do not load skills the request does not need.
- The skill's instructions come back as the result; follow them. Tools the skill provides are available from your next reply on.
- A loaded skill stays loaded for the rest of this turn; do not load it twice.`,
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "The skill's name, e.g. \"leave-review-comments\"." },
    },
    required: ["name"],
    additionalProperties: false,
  },
  describe: (args, t) => args.name === undefined || args.name === null ? t("tools.skill.describeUnknown") : t("tools.skill.describe", { name: String(args.name) }),
  async run(args, context) {
    const t = agentT(context);
    const name = requireString(args, "name").trim().replace(/^\//, "");
    const skill = context.skills.find((candidate) => candidate.name === name) ?? context.skills.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!skill) {
      throw new ToolError(context.skills.length ? `There is no skill named "${name}". Available skills: ${context.skills.map((candidate) => candidate.name).join(", ")}.` : "No skills are available.");
    }
    const unavailable = skill.unavailable?.(context);
    if (unavailable) return ok(unavailable, t("tools.skill.unavailable"));
    const tools = skill.tools?.map((tool) => tool.name) ?? [];
    if (context.loadedSkills.has(skill.name)) {
      return ok(`The ${skill.name} skill is already loaded; follow its instructions from earlier in this turn.${tools.length ? ` Its tools: ${tools.join(", ")}.` : ""}`, t("tools.skill.alreadyLoaded"));
    }
    context.loadedSkills.add(skill.name);
    const footer = tools.length ? `\n\n(Tools now available: ${tools.join(", ")}.)` : "";
    return ok(`<skill name="${skill.name}">\n${skill.instructions.trim()}\n</skill>${footer}`, t("tools.skill.loaded"), preview(skill.instructions));
  },
};

// References and ReadComments are read-only, so every permission gets them.
export const ALL_TOOLS: AgentTool[] = [globTool, grepTool, readTool, readCommentsTool, editTool, applyEditTool, writeTool, pythonEditTool, taskCreateTool, taskUpdateTool, skillTool, referencesTool];

export function toolsForPermission(permission: AgentPermission) {
  return ALL_TOOLS.filter((tool) => tool.kind === "read" || permission !== "read-only");
}

/**
 * The base tools plus the tools of every skill loaded so far in this run.
 * WebSearch is offered exactly when the user allowed web search.
 */
export function activeTools(tools: AgentTool[], context: ToolContext): AgentTool[] {
  const active = tools.filter((tool) => tool.name !== WEB_SEARCH_TOOL || context.allowWebSearch);
  if (context.allowWebSearch && !active.some((tool) => tool.name === WEB_SEARCH_TOOL)) active.push(webSearchTool);
  for (const skill of context.skills) {
    if (!context.loadedSkills.has(skill.name)) continue;
    for (const tool of skill.tools ?? []) {
      if (tool.name === WEB_SEARCH_TOOL && !context.allowWebSearch) continue;
      if (!active.some((candidate) => candidate.name === tool.name)) active.push(tool);
    }
  }
  return active;
}

export function toolSchemas(tools: AgentTool[]): ToolSchema[] {
  return tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
}

export function hasOpenTasks(context: ToolContext) {
  return context.tasks.some((task) => task.status !== "completed");
}
