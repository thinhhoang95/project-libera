import { isAssetSidecarPath } from "@/lib/storage/asset-names";

// What Edit HTML sends to open an embedded page's file: its library path
// (`Notebook/_assets/note/chart@html/chart.html`). The file tree leaves
// `_assets` out, so the workspace opens such a path by asking the library for
// it. Free of Node imports: the workspace hook uses it.

/**
 * The library path a link names when it is a file of an embedded HTML page's
 * bundle (percent-encoded or not), else null.
 */
export function htmlEmbedBundleLibraryPath(href: string) {
  const parts = href.split(/[?#]/, 1)[0].split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  if (parts.length < 4 || parts.some((part) => !part || part === "." || part === "..")) return null;
  return isAssetSidecarPath(parts.slice(1)) ? parts.join("/") : null;
}
