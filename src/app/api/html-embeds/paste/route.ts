import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/api";
import { toStorageError } from "@/lib/storage";
import { copyHtmlEmbedsForPaste, htmlEmbedErrorBody } from "@/lib/storage/html-embeds";

export const runtime = "nodejs";

/**
 * Brings the pages a pasted Markdown selection embeds along: `{ from, to, sources }`
 * copies the bundles the note `from` holds into the note `to`'s assets and answers
 * `{ sources }`, the address each source has there (storage/html-embeds.ts).
 */
export async function POST(request: NextRequest) {
  const authError = requireAuth(request);
  if (authError) return authError;

  try {
    const body = (await request.json()) as { from?: unknown; to?: unknown; sources?: unknown };
    const sources = Array.isArray(body.sources) ? body.sources.filter((source): source is string => typeof source === "string") : [];
    return NextResponse.json(await copyHtmlEmbedsForPaste(String(body.from ?? ""), String(body.to ?? ""), sources));
  } catch (error) {
    const storageError = toStorageError(error);
    return NextResponse.json(htmlEmbedErrorBody(storageError), { status: storageError.status });
  }
}
