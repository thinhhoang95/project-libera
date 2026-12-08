import { NextRequest, NextResponse } from "next/server";
import { jsonError, requireAuth } from "@/lib/api";
import { addAiPrompt, readAiPromptHistory } from "@/lib/storage/ai-prompt-history";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const authError = requireAuth(request);
  if (authError) return authError;
  try {
    return NextResponse.json({ prompts: await readAiPromptHistory() }, { headers: { "Cache-Control": "no-store" } });
  } catch { return jsonError("Could not load the AI prompt history.", 500); }
}

export async function POST(request: NextRequest) {
  const authError = requireAuth(request);
  if (authError) return authError;
  const body = await request.json().catch(() => null);
  if (typeof body?.prompt !== "string" || !body.prompt.trim()) return jsonError("Send the prompt as text.", 400);
  try {
    return NextResponse.json({ prompts: await addAiPrompt(body.prompt) });
  } catch { return jsonError("Could not save the AI prompt history.", 500); }
}
