// Shared by the agent route and the chat panel; keep free of Node imports.

import { isTokenUsage, type TokenUsage } from "@/lib/chat-token-usage";

export const AGENT_PERMISSIONS = ["read-only", "open-files", "notebook"] as const;
export type AgentPermission = typeof AGENT_PERMISSIONS[number];

export function isAgentPermission(value: unknown): value is AgentPermission {
  return AGENT_PERMISSIONS.some((permission) => permission === value);
}

/** Sent to the model in the system prompt (src/lib/agent/prompt.ts); the interface words these itself. */
export const AGENT_PERMISSION_LABELS: Record<AgentPermission, string> = {
  "read-only": "Read Only",
  "open-files": "Modify opened files only",
  notebook: "Modify all files in Notebook/Folder",
};

export type AgentTaskStatus = "pending" | "in_progress" | "completed";
export type AgentTask = { id: string; subject: string; status: AgentTaskStatus };

export type AgentOutcome = "completed" | "stopped" | "limit" | "stuck" | "error";
const AGENT_OUTCOMES: readonly AgentOutcome[] = ["completed", "stopped", "limit", "stuck", "error"];

/** How a child run ended; "budget" means it never started because the run's token budget was used up. */
export type SubagentOutcome = AgentOutcome | "budget";

/** One tool step of a child run, as the parent's activity shows it. */
export type AgentSubagentStep = { id: string; name: string; summary: string; status: "running" | "ok" | "error"; result?: string };

/** One visible step of a run, in the order it happened. */
export type AgentStep =
  | { kind: "text"; text: string }
  | {
      kind: "tool";
      id: string;
      name: string;
      /** Plain-language line, e.g. "Searching for “budget”". */
      summary: string;
      status: "running" | "ok" | "error";
      /** One-line outcome, e.g. "12 matches in 3 files". */
      result?: string;
      /** Short excerpt shown when the step is expanded. */
      detail?: string;
      /** Removed and added text for an edit, shown as a diff. */
      diff?: { removed: string; added: string };
    }
  | {
      /** A child run (subagent) the agent started, e.g. to check sources in parallel. */
      kind: "subagent";
      id: string;
      /** What the child works on, e.g. "Checking smith2020, lee2021". */
      label: string;
      status: "running" | "finished";
      outcome?: SubagentOutcome;
      /** The child's latest tool steps (at most MAX_SUBAGENT_STEPS); `stepCount` counts them all. */
      steps: AgentSubagentStep[];
      stepCount: number;
      usage?: TokenUsage;
    };

/** `suggested`: a file in a shared notebook, where the change is a pending suggestion (the text is unchanged). */
export type AgentFileChange = { path: string; created: boolean; reverted?: boolean; suggested?: boolean };

/** Review comments (or suggested edits) a run added to one file. */
export type AgentCommentsAdded = { path: string; count: number };

/** A photo a run generated and added to the gallery; `prompt` is clipped to 500 characters. */
export type AgentGeneratedPhoto = { id: string; name: string; prompt: string };

/** Persisted with an assistant message produced in Agent mode. */
export type AgentRunRecord = {
  runId: string;
  permission: AgentPermission;
  steps: AgentStep[];
  tasks: AgentTask[];
  changes: AgentFileChange[];
  comments?: AgentCommentsAdded[];
  /** Suggested edits a run added, by file; the user accepts or rejects them in the Comments panel. */
  suggestions?: AgentCommentsAdded[];
  /** Photos generated in the gallery (GenerateImage). */
  photos?: AgentGeneratedPhoto[];
  outcome?: AgentOutcome;
};

/**
 * Manual review: a file with agent changes the user has not reviewed yet.
 * `baseline` is its text without those changes, `current` its text on disk.
 */
export type AgentReviewFile = { path: string; baseline: string; current: string; created: boolean; revision: string };

/** Rejecting all of a file's pending changes; `content` is the restored text, for open tabs. */
export type AgentReviewRevertResult = { path: string; status: "restored" | "deleted" | "missing" | "conflict"; content?: string; message?: string };

export type UndoResult = {
  /** The path the run recorded, as the run's changes list it. */
  path: string;
  /** Where the file is now, when it moved to another notebook after the run (notebook migration). */
  currentPath?: string;
  status: "restored" | "deleted" | "conflict" | "missing" | "already-reverted";
  /** The restored disk content, for open tabs. */
  content?: string;
  /** The unsaved draft to put back in an open tab. */
  draft?: string;
  message?: string;
  /**
   * The file is in a shared notebook and was restored through the collab
   * host; open tabs follow through their live replica, not from `content`.
   */
  shared?: boolean;
  /** Shared notebooks: how many of the run's pending suggestions were withdrawn. */
  withdrawn?: number;
  /**
   * Shared notebooks, a created file: the host deleted it but the collaboration
   * server has not confirmed yet, so it may come back. The run keeps its undo
   * entry; Undo again later re-checks.
   */
  unconfirmed?: boolean;
};

export type AgentEvent =
  | { type: "run_started"; runId: string; model: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_started"; id: string; name: string; summary: string; diff?: { removed: string; added: string } }
  | { type: "tool_finished"; id: string; status: "ok" | "error"; result: string; detail?: string }
  /**
   * `shared`: the file is in a shared notebook and the change went through the
   * collab host. Open tabs get it from their live replica, so the panel must
   * not reload them from disk (the working copy lags the document).
   * `suggested`: the change is a pending suggestion; the text is unchanged.
   * `review`: manual review is on, so the change waits for the user's review.
   */
  | { type: "file_changed"; path: string; created: boolean; shared?: boolean; suggested?: boolean; review?: boolean }
  /** GenerateImage added a photo to the gallery; `prompt` is clipped. */
  | { type: "photo_generated"; id: string; name: string; prompt: string }
  /** The run had no reference photo, so this generated photo became it (the panel shows it as a chip). */
  | { type: "gallery_reference"; id: string; name: string }
  | { type: "comments_added"; path: string; count: number }
  | { type: "suggestions_added"; path: string; count: number }
  /** Definitions and notation cards saved to a document's side-car; `count` is its total. */
  | { type: "definitions_saved"; path: string; count: number }
  /** A PDF's generated outline saved to its side-car; `count` is its entries. */
  | { type: "pdf_outline_saved"; path: string; count: number }
  /** Child runs: only their tool steps and usage reach the parent, never their text. */
  | { type: "subagent_started"; id: string; label: string }
  | { type: "subagent_step"; id: string; step: AgentSubagentStep }
  | { type: "subagent_finished"; id: string; label: string; outcome: SubagentOutcome; usage: TokenUsage }
  | { type: "tasks_updated"; tasks: AgentTask[] }
  | { type: "usage"; usage: { inputTokens: number; outputTokens: number; cachedTokens?: number } }
  | { type: "done"; outcome: AgentOutcome; message?: string }
  | { type: "error"; message: string };

const MAX_STORED_STEPS = 400;
export const MAX_SUBAGENT_STEPS = 60;

function isShortString(value: unknown, limit: number) {
  return typeof value === "string" && value.length <= limit;
}

function isStepStatus(value: unknown) {
  return value === "running" || value === "ok" || value === "error";
}

function isFileCounts(value: unknown) {
  return value === undefined || (Array.isArray(value) && value.length <= 500 && value.every((entry) => entry && isShortString(entry.path, 4_096) &&
    Number.isInteger(entry.count) && entry.count >= 0));
}

function isSubagentStep(step: AgentSubagentStep) {
  return !!step && isShortString(step.id, 256) && isShortString(step.name, 64) && isShortString(step.summary, 1_000) && isStepStatus(step.status) &&
    (step.result === undefined || isShortString(step.result, 2_000));
}

export function validateAgentRunRecord(value: unknown): value is AgentRunRecord {
  if (!value || typeof value !== "object") return false;
  const run = value as AgentRunRecord;
  return isShortString(run.runId, 128) && isAgentPermission(run.permission) &&
    (run.outcome === undefined || AGENT_OUTCOMES.includes(run.outcome)) &&
    Array.isArray(run.steps) && run.steps.length <= MAX_STORED_STEPS && run.steps.every((step) => step && (
      (step.kind === "text" && isShortString(step.text, 200_000)) ||
      (step.kind === "tool" && isShortString(step.id, 256) && isShortString(step.name, 64) && isShortString(step.summary, 1_000) &&
        isStepStatus(step.status) &&
        (step.result === undefined || isShortString(step.result, 2_000)) &&
        (step.detail === undefined || isShortString(step.detail, 20_000)) &&
        (step.diff === undefined || (isShortString(step.diff?.removed, 20_000) && isShortString(step.diff?.added, 20_000)))) ||
      (step.kind === "subagent" && isShortString(step.id, 256) && isShortString(step.label, 1_000) &&
        (step.status === "running" || step.status === "finished") &&
        (step.outcome === undefined || step.outcome === "budget" || AGENT_OUTCOMES.includes(step.outcome)) &&
        Array.isArray(step.steps) && step.steps.length <= MAX_SUBAGENT_STEPS && step.steps.every(isSubagentStep) &&
        Number.isInteger(step.stepCount) && step.stepCount >= 0 &&
        (step.usage === undefined || isTokenUsage(step.usage)))
    )) &&
    Array.isArray(run.tasks) && run.tasks.length <= 100 && run.tasks.every((task) => task && isShortString(task.id, 32) && isShortString(task.subject, 500) &&
      (task.status === "pending" || task.status === "in_progress" || task.status === "completed")) &&
    Array.isArray(run.changes) && run.changes.length <= 500 && run.changes.every((change) => change && isShortString(change.path, 4_096) &&
      typeof change.created === "boolean" && (change.reverted === undefined || typeof change.reverted === "boolean") &&
      (change.suggested === undefined || typeof change.suggested === "boolean")) &&
    isFileCounts(run.comments) && isFileCounts(run.suggestions) &&
    (run.photos === undefined || (Array.isArray(run.photos) && run.photos.length <= 200 && run.photos.every((photo) => photo &&
      isShortString(photo.id, 128) && isShortString(photo.name, 1_000) && isShortString(photo.prompt, 500))));
}

/** Keeps a stored run within the history limits, dropping the oldest tool steps first. */
export function compactAgentRunRecord(run: AgentRunRecord): AgentRunRecord {
  if (run.steps.length <= MAX_STORED_STEPS) return run;
  const overflow = run.steps.length - MAX_STORED_STEPS;
  let dropped = 0;
  const steps = run.steps.filter((step) => step.kind !== "tool" || dropped >= overflow || (dropped++, false));
  return { ...run, steps: steps.slice(-MAX_STORED_STEPS) };
}

/** Stored limits for the lines the user reads (see validateAgentRunRecord); a translation may run longer than English. */
const MAX_SUMMARY_CHARS = 1_000;
const MAX_RESULT_CHARS = 2_000;

function fit(text: string, limit: number) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** Keeps an event's activity line and result line within what history storage accepts. */
export function fitAgentEvent(event: AgentEvent): AgentEvent {
  switch (event.type) {
    case "tool_started": return event.summary.length > MAX_SUMMARY_CHARS ? { ...event, summary: fit(event.summary, MAX_SUMMARY_CHARS) } : event;
    case "tool_finished": return event.result !== undefined && event.result.length > MAX_RESULT_CHARS ? { ...event, result: fit(event.result, MAX_RESULT_CHARS) } : event;
    case "subagent_step": {
      const { summary, result } = event.step;
      if (summary.length <= MAX_SUMMARY_CHARS && (result === undefined || result.length <= MAX_RESULT_CHARS)) return event;
      return { ...event, step: { ...event.step, summary: fit(summary, MAX_SUMMARY_CHARS), ...(result === undefined ? {} : { result: fit(result, MAX_RESULT_CHARS) }) } };
    }
    default: return event;
  }
}
