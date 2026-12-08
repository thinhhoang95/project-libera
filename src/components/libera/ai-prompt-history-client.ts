"use client";

import { rememberAiPrompt } from "@/lib/ai-prompt-history";
import { apiRequest } from "./api-client";

/* The AI prompt history for this window: read once when a prompt field first
 * shows, kept up to date by this window's own prompts, and replaced by the
 * server's list after each save (which includes other windows' prompts). */

let history: string[] = [];
let state: "idle" | "loading" | "loaded" = "idle";
// Saved here while the first read was on its way; applied over what it returns.
let early: string[] = [];

export function loadAiPromptHistory() {
  if (state !== "idle") return;
  state = "loading";
  apiRequest<{ prompts?: string[] }>("/api/preferences/ai-prompt-history")
    .then((payload) => {
      history = early.reduce(rememberAiPrompt, Array.isArray(payload.prompts) ? payload.prompts : []);
      state = "loaded";
    })
    .catch(() => { state = "idle"; })
    .finally(() => { early = []; });
}

/** Oldest first. */
export function aiPromptHistory(): readonly string[] {
  return history;
}

export function saveAiPrompt(prompt: string) {
  if (!prompt.trim()) return;
  history = rememberAiPrompt(history, prompt);
  if (state === "loading") early.push(prompt);
  void apiRequest<{ prompts?: string[] }>("/api/preferences/ai-prompt-history", { method: "POST", body: JSON.stringify({ prompt }) })
    .then((payload) => { if (Array.isArray(payload.prompts)) history = payload.prompts; })
    .catch(() => { /* Kept for this window only. */ });
}
