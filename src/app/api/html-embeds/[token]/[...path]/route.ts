import { Readable } from "node:stream";
import { NextRequest, NextResponse } from "next/server";
import { htmlEmbedContentSecurityPolicy, htmlEmbedContentType, injectHtmlEmbedBootstrap, isHtmlFileName, parseByteRange } from "@/lib/html-embeds";
import { openHtmlEmbedFile } from "@/lib/storage/html-embeds";

export const runtime = "nodejs";

type HtmlEmbedFileContext = {
  params: Promise<{ token: string; path: string[] }>;
};

/** The origin the frame asked from, as its page's CSP names it (Electron's 127.0.0.1 port, or the dev server's host). */
function requestOrigin(request: NextRequest) {
  const host = request.headers.get("host");
  return host ? `${request.nextUrl.protocol}//${host}` : request.nextUrl.origin;
}

/**
 * A file of an embedded page's bundle, for its sandboxed frame. The signed
 * token in the address stands in for the session cookie, which the frame's
 * opaque origin cannot send; it names the one folder (or file) the frame may
 * read, and whether the page gets the network. Pages get a script that reports
 * their height to the note, and every response stays sandboxed, even when
 * opened on its own. Files are streamed from the verified handle; a `Range`
 * request (audio and video seeking) gets 206 or 416.
 */
export async function GET(request: NextRequest, context: HtmlEmbedFileContext) {
  // Next has already percent-decoded these params, once; decoding again would
  // turn a file called `chart%20v2.html` into `chart v2.html` and make
  // `100%.html` unreadable.
  const { token, path: segments } = await context.params;

  let file;
  try {
    file = await openHtmlEmbedFile(token, segments);
  } catch {
    file = null;
  }
  if (!file) return new NextResponse("Not found.", { status: 404, headers: { "Access-Control-Allow-Origin": "*" } });

  const base = `${requestOrigin(request)}/api/html-embeds/${token}/`;
  const headers: Record<string, string> = {
    // Scripts loaded as modules, and fetch(), are CORS requests from the frame's opaque origin.
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    "Content-Security-Policy": htmlEmbedContentSecurityPolicy({ allowNetwork: file.network, base }),
    "Content-Type": htmlEmbedContentType(file.name),
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };

  try {
    if (isHtmlFileName(file.name)) {
      // A page is changed (the bootstrap goes in), so it is read whole.
      const html = injectHtmlEmbedBootstrap((await file.handle.readFile()).toString("utf8"));
      return new NextResponse(html, { headers });
    }

    headers["Accept-Ranges"] = "bytes";
    const range = parseByteRange(request.headers.get("range"), file.size);
    if (range === "unsatisfiable") {
      return new NextResponse(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${file.size}` } });
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : file.size - 1;
    if (file.size === 0) return new NextResponse(new Uint8Array(0), { headers: { ...headers, "Content-Length": "0" } });
    headers["Content-Length"] = String(end - start + 1);
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${file.size}`;
    // The stream closes the handle when it ends, fails or is cancelled.
    const stream = Readable.toWeb(file.handle.createReadStream({ start, end, autoClose: true })) as ReadableStream<Uint8Array>;
    file = null;
    return new NextResponse(stream,{ status: range ? 206 : 200, headers });
  } catch {
    return new NextResponse("Not found.", { status: 404, headers: { "Access-Control-Allow-Origin": "*" } });
  } finally {
    if (file) await file.handle.close().catch(() => undefined);
  }
}
