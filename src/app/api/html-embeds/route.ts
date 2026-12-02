import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/api";
import { isSharedNotebookPath } from "@/lib/collab/shared-notebook";
import { toStorageError } from "@/lib/storage";
import { HTML_EMBED_MAX_REQUEST_BYTES, htmlEmbedError, htmlEmbedErrorBody, htmlEmbedFrameUrl, writeMarkdownHtmlEmbed, type HtmlEmbedUpload } from "@/lib/storage/html-embeds";

export const runtime = "nodejs";

function tooLarge() {
  return htmlEmbedError("An HTML embed can hold up to 100 MB.", 413, "htmlEmbedTooLarge", { mb: 100 });
}

/**
 * The form of the request, read only while it stays within the upload limit:
 * a declared Content-Length over it is refused before any byte is read, and a
 * body that turns out larger (no length, or a false one) stops being read at
 * the limit, instead of buffering the whole upload before the limits apply.
 */
async function readBoundedFormData(request: NextRequest) {
  const limit = HTML_EMBED_MAX_REQUEST_BYTES;
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();
  const contentType = request.headers.get("content-type") ?? "";
  if (!request.body) return await request.formData();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return await new Response(new Uint8Array(Buffer.concat(chunks)),{ headers: { "content-type": contentType } }).formData();
}

/**
 * Embeds a dropped HTML page in a note: `file` fields, each with a `path`
 * field (its path in a dropped folder, or its name), written to a new bundle
 * folder in the note's assets (storage/html-embeds.ts).
 */
export async function POST(request: NextRequest) {
  const authError = requireAuth(request);
  if (authError) return authError;

  try {
    const formData = await readBoundedFormData(request);
    const documentPath = String(formData.get("documentPath") ?? "");
    const files = formData.getAll("file");
    const paths = formData.getAll("path").map(String);
    const uploads: HtmlEmbedUpload[] = files.flatMap((file, index) => (file instanceof File ? [{ file, path: paths[index] || file.name }] : []));
    if (!uploads.length) throw htmlEmbedError("An HTML file is required.", 400, "htmlEmbedNoPage");
    return NextResponse.json(await writeMarkdownHtmlEmbed(documentPath, uploads));
  } catch (error) {
    const storageError = toStorageError(error);
    return NextResponse.json(htmlEmbedErrorBody(storageError), { status: storageError.status });
  }
}

/** The address a frame shows an embedded page at: `?document=<note>&source=<the embed's source>`. */
export async function GET(request: NextRequest) {
  const authError = requireAuth(request);
  if (authError) return authError;

  try {
    const documentPath = request.nextUrl.searchParams.get("document") ?? "";
    const source = request.nextUrl.searchParams.get("source") ?? "";
    const { url, pagePath, expiresAt, network } = await htmlEmbedFrameUrl(documentPath, source);
    // A collaborator's page, or a page in a note a collaborator wrote, runs only once the reader asked for it
    // (`consent=1`, after pressing Run for this source). The client's own check is the fast path; this is the
    // one that holds in a PDF export window or a plain browser, which cannot tell a notebook is shared.
    const shared = isSharedNotebookPath(documentPath) || isSharedNotebookPath(pagePath);
    if (shared && request.nextUrl.searchParams.get("consent") !== "1") {
      return NextResponse.json({ shared: true }, { headers: { "Cache-Control": "no-store" } });
    }
    // `expiresAt`: when the address stops working (look the page up again after it); `network`: whether the page may use it.
    return NextResponse.json({ url, expiresAt, network }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const storageError = toStorageError(error);
    return NextResponse.json(htmlEmbedErrorBody(storageError), { status: storageError.status });
  }
}
