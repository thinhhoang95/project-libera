import { readFile } from "node:fs/promises";
import path from "node:path";
import { getAdminRoot } from "./paths";
import { normalizeAiPromptHistory, rememberAiPrompt } from "../ai-prompt-history";
import { writeJsonState } from "./json-state";

function historyPath() {
  return path.join(getAdminRoot(), ".libera", "ai-prompt-history.json");
}

async function readStored(): Promise<string[]> {
  try {
    const input = JSON.parse(await readFile(historyPath(), "utf8"));
    return normalizeAiPromptHistory(input?.prompts);
  } catch { return []; }
}

// Each addition reads the file again, so two windows adding prompts keep both.
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(run: () => Promise<T>) {
  const task = queue.catch(() => undefined).then(run);
  queue = task;
  return task;
}

export function readAiPromptHistory(): Promise<string[]> {
  return serialized(readStored);
}

export function addAiPrompt(prompt: string): Promise<string[]> {
  return serialized(async () => {
    const prompts = rememberAiPrompt(await readStored(), prompt);
    await writeJsonState(historyPath(), { prompts });
    return prompts;
  });
}
