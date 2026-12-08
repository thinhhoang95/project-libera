import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/api";
import { contentDisposition } from "@/lib/content-disposition";
import { getMarkdownImageAsset, getNotebookImageFile, toStorageError } from "@/lib/storage";
import { noteRelativeImagePath } from "@/lib/markdown-image-sources";
import { decodeMarkdownAssetSource } from "@/lib/storage/paths";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const authError = requireAuth(request);

  if (authError) {
    return authError;
  }

  try {
    const documentPath = request.nextUrl.searchParams.get("document") ?? "";
    // The parameter carries a Markdown source (searchParams removed the query's encoding); its own encoding is decoded here, once.
    const source = request.nextUrl.searchParams.get("asset") ?? "";
    // An image file of the notebook, named from the note's folder (`figures/a.png`), is shown as it is;
    // any other path is one of the notebook's own images, in its `_assets`.
    const file = noteRelativeImagePath(documentPath, source);
    const asset = file ? await getNotebookImageFile(file) : await getMarkdownImageAsset(documentPath, decodeMarkdownAssetSource(source));

    return new NextResponse(asset.body, {
      headers: {
        "Cache-Control": "private, max-age=60",
        "Content-Disposition": contentDisposition("inline", asset.fileName),
        "Content-Type": asset.contentType,
        "X-Content-Type-Options": "nosniff",
        // Ink renderings are SVG: never run anything in one opened directly.
        ...(asset.contentType === "image/svg+xml" ? { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
      },
    });
  } catch (error) {
    const storageError = toStorageError(error);
    return NextResponse.json({ error: storageError.message }, { status: storageError.status });
  }
}
