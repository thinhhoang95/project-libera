import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/api";
import { contentDisposition } from "@/lib/content-disposition";
import { toStorageError } from "@/lib/storage";
import { createMarkdownBundleZip } from "@/lib/storage/markdown-bundle";

export const runtime = "nodejs";

/** A note with the images, embedded pages and chart data it shows, as one zip. `content` is the open tab's unsaved text, when there is one. */
export async function POST(request: NextRequest) {
  const authError = requireAuth(request);

  if (authError) {
    return authError;
  }

  try {
    const body = (await request.json().catch(() => ({}))) as { path?: unknown; content?: unknown };
    const documentPath = typeof body.path === "string" ? body.path : "";
    const download = await createMarkdownBundleZip(documentPath, typeof body.content === "string" ? body.content : undefined);

    return new NextResponse(new Blob([new Uint8Array(download.body)], { type: "application/zip" }), {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Disposition": contentDisposition("attachment", download.fileName),
        "Content-Type": "application/zip",
        "X-Libera-Bundle-Missing": String(download.missing.length),
      },
    });
  } catch (error) {
    const storageError = toStorageError(error);
    return NextResponse.json({ error: storageError.message }, { status: storageError.status });
  }
}
