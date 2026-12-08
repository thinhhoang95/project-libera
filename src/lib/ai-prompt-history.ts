/* The prompts typed into the editors' AI prompt fields (Write with AI, AI
 * Rewrite), oldest first, recalled with the arrow keys. One list shared by
 * every editor; the most recent 100 are kept. */

export const AI_PROMPT_HISTORY_LIMIT = 100;
/** A prompt longer than this is not kept (a pasted document is not a prompt to recall). */
export const AI_PROMPT_MAX_LENGTH = 4000;

function keepable(prompt: unknown): prompt is string {
  return typeof prompt === "string" && !!prompt.trim() && prompt.length <= AI_PROMPT_MAX_LENGTH;
}

/** A stored list, cleaned: strings only, no repeats (the later copy wins), the last 100. */
export function normalizeAiPromptHistory(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (let index = value.length - 1; index >= 0 && kept.length < AI_PROMPT_HISTORY_LIMIT; index--) {
    const prompt = value[index];
    if (!keepable(prompt)) continue;
    const key = prompt.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(prompt);
  }
  return kept.reverse();
}

/** The history with `prompt` as its most recent entry (an earlier copy moves up). */
export function rememberAiPrompt(history: readonly string[], prompt: string): string[] {
  if (!keepable(prompt)) return [...history];
  const key = prompt.trim();
  return normalizeAiPromptHistory([...history.filter((entry) => entry.trim() !== key), prompt]);
}
