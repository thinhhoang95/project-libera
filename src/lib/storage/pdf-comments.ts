import { randomUUID } from "node:crypto";
import { MAX_PDF_COMMENT_CHARS, MAX_PDF_COMMENT_MESSAGES, normalizePdfCommentAnchor } from "@/lib/pdf-comments";
import { StorageError } from "@/lib/storage/errors";
import { readPdfCommentThreads, updatePdfCommentThreads } from "@/lib/storage/annotations";
import { changeLivePdfComments, listLivePdfComments, livePdfFor } from "@/lib/collab/host-client";
import type { ResolvedPdf } from "@/lib/collab/local-api";
import type { PdfCommentMessage, PdfCommentThread, PdfCommentsPayload } from "@/lib/types";

// Review comments on PDFs. Threads are kept in the PDF's annotation sidecar
// (`.libera/annotations/pdf/by-path/<path>.json`, key `comments`), so renames,
// moves, copies, archiving and deletion of the PDF or its folders carry them
// exactly as they carry its highlights. Each operation changes one thread
// under the sidecar's lock, so the viewer saving markup and the agent
// replying never overwrite each other. A live PDF's comments are collaboration
// server threads instead; livePdfFor says which, and failing to find out never
// falls back to the sidecar in a notebook that has live PDFs on.

export async function readPdfComments(relativePath: string): Promise<PdfCommentsPayload> {
  const live = await livePdfFor(relativePath);
  return live ? { path: relativePath, threads: await listLivePdfComments(live.docId), ...livePayload(live) } : readPdfCommentThreads(relativePath);
}

function livePayload(live: ResolvedPdf) {
  return { readOnly: live.readOnly, live: { projectId: live.projectId, accountId: live.accountId, role: live.role } };
}

export type PdfCommentAction =
  | { action: "comment"; anchor: unknown; text: unknown; mentions?: unknown }
  | { action: "reply"; threadId: unknown; text: unknown; mentions?: unknown }
  | { action: "edit"; threadId: unknown; messageId: unknown; text: unknown; mentions?: unknown }
  | { action: "resolve"; threadId: unknown; resolved: unknown }
  | { action: "delete"; threadId: unknown }
  | { action: "delete-message"; threadId: unknown; messageId: unknown };

function commentText(value: unknown) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new StorageError("Enter a comment.");
  if (text.length > MAX_PDF_COMMENT_CHARS) throw new StorageError(`Comments are limited to ${MAX_PDF_COMMENT_CHARS.toLocaleString("en")} characters.`);
  return text;
}

function findThread(threads: PdfCommentThread[], threadId: unknown) {
  const thread = typeof threadId === "string" ? threads.find((candidate) => candidate.id === threadId) : undefined;
  if (!thread) throw new StorageError("Comment thread was not found.", 404);
  return thread;
}

/** A reply the sidecar could not read back whole is refused up front. */
function assertRoomForReply(thread: PdfCommentThread) {
  if (thread.messages.length >= MAX_PDF_COMMENT_MESSAGES) throw new StorageError("This thread has too many replies. Start a new comment instead.", 413);
}

function touched(thread: PdfCommentThread, now: string, patch: Partial<PdfCommentThread>): PdfCommentThread {
  return { ...thread, ...patch, updatedAt: now };
}

/** Members to notify. Only a live PDF has members; the server checks who they are. */
function mentionIds(value: unknown): { mentions?: string[] } {
  const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").slice(0, 50) : [];
  return ids.length ? { mentions: ids } : {};
}

/** The same checks as the sidecar path, before a change goes to the host. */
function liveChange(input: PdfCommentAction) {
  switch (input.action) {
    case "comment": {
      const anchor = normalizePdfCommentAnchor(input.anchor);
      if (!anchor) throw new StorageError("Select text on a page to comment on.");
      return { action: input.action, anchor, text: commentText(input.text), ...mentionIds(input.mentions) };
    }
    case "reply":
      return { action: input.action, threadId: input.threadId, text: commentText(input.text), ...mentionIds(input.mentions) };
    case "edit":
      return { action: input.action, threadId: input.threadId, messageId: input.messageId, text: commentText(input.text), ...mentionIds(input.mentions) };
    case "resolve":
      return { action: input.action, threadId: input.threadId, resolved: input.resolved === true };
    case "delete":
      return { action: input.action, threadId: input.threadId };
    case "delete-message":
      return { action: input.action, threadId: input.threadId, messageId: input.messageId };
    default:
      throw new StorageError("Unknown comment action.");
  }
}

/** Applies one Comments-panel action to a PDF's threads and returns them all. */
export async function changePdfComments(relativePath: string, input: PdfCommentAction): Promise<PdfCommentsPayload> {
  const live = await livePdfFor(relativePath);
  if (live) return { path: relativePath, threads: await changeLivePdfComments(live.docId, liveChange(input)), ...livePayload(live) };
  const now = new Date().toISOString();
  const { payload } = await updatePdfCommentThreads(relativePath, (threads) => {
    switch (input.action) {
      case "comment": {
        const anchor = normalizePdfCommentAnchor(input.anchor);
        if (!anchor) throw new StorageError("Select text on a page to comment on.");
        const thread: PdfCommentThread = { id: randomUUID(), anchor, status: "open", messages: [{ id: randomUUID(), text: commentText(input.text), createdAt: now }], createdAt: now, updatedAt: now };
        return { threads: [...threads, thread], result: thread.id };
      }
      case "reply": {
        const thread = findThread(threads, input.threadId);
        assertRoomForReply(thread);
        const message: PdfCommentMessage = { id: randomUUID(), text: commentText(input.text), createdAt: now };
        return { threads: threads.map((t) => t === thread ? touched(t, now, { messages: [...t.messages, message] }) : t), result: thread.id };
      }
      case "edit": {
        const thread = findThread(threads, input.threadId);
        const target = thread.messages.find((message) => message.id === input.messageId);
        if (!target) throw new StorageError("Comment was not found.", 404);
        if (target.author === "agent") throw new StorageError("The agent's replies cannot be edited.");
        const text = commentText(input.text);
        return { threads: threads.map((t) => t === thread ? touched(t, now, { messages: t.messages.map((m) => m === target ? { ...m, text, editedAt: now } : m) }) : t), result: thread.id };
      }
      case "resolve": {
        const thread = findThread(threads, input.threadId);
        return { threads: threads.map((t) => t === thread ? touched(t, now, { status: input.resolved === true ? "resolved" : "open" }) : t), result: thread.id };
      }
      case "delete": {
        const thread = findThread(threads, input.threadId);
        return { threads: threads.filter((t) => t !== thread), result: thread.id };
      }
      case "delete-message": {
        const thread = findThread(threads, input.threadId);
        const index = thread.messages.findIndex((message) => message.id === input.messageId);
        if (index < 0) throw new StorageError("Comment was not found.", 404);
        // The opening comment carries the thread; deleting it deletes the thread.
        if (index === 0) return { threads: threads.filter((t) => t !== thread), result: thread.id };
        return { threads: threads.map((t) => t === thread ? touched(t, now, { messages: t.messages.filter((_, i) => i !== index) }) : t), result: thread.id };
      }
      default:
        throw new StorageError("Unknown comment action.");
    }
  });
  return payload;
}

/** The agent's reply in a thread (ReplyToComment). StorageError 404 when the thread is gone. */
export async function addPdfCommentReply(relativePath: string, threadId: string, text: string, author?: "agent") {
  const now = new Date().toISOString();
  const live = await livePdfFor(relativePath);
  if (live) {
    const change = { action: "reply", threadId, text: commentText(text), ...(author ? { ai: { feature: "agent" } } : {}) };
    const threads = await changeLivePdfComments(live.docId, change);
    const message = threads.find((thread) => thread.id === threadId)?.messages.at(-1);
    if (!message) throw new StorageError("Comment was not found.", 404);
    return message;
  }
  const { result } = await updatePdfCommentThreads(relativePath, (threads) => {
    const thread = findThread(threads, threadId);
    assertRoomForReply(thread);
    const message: PdfCommentMessage = { id: randomUUID(), text: commentText(text), createdAt: now, ...(author ? { author } : {}) };
    return { threads: threads.map((t) => t === thread ? touched(t, now, { messages: [...t.messages, message] }) : t), result: message };
  });
  return result;
}
