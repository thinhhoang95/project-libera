"use strict";

// What an embedded HTML page's frame may navigate to or open (docs/features/
// charts-and-live-html.md). A frame shows `/api/html-embeds/<token>/<file>`
// of the app's own server; its page may follow links within that bundle
// (`/api/html-embeds/<token>/`) and nowhere else, and may open an https
// address only in the system browser. These are pure functions of URLs; the
// handlers in main.cjs apply them in every window that can render embeds.

const EMBED_PATH = /^\/api\/html-embeds\/([^/]+)\//;

function parse(value) {
  try {
    return new URL(String(value ?? ""));
  } catch {
    return null;
  }
}

/**
 * The bundle prefix (`/api/html-embeds/<token>/`) of an embed frame's address
 * on the app's origin, or null when the address is not an embed's.
 */
function embedBundlePrefix(url, appUrl) {
  const address = parse(url);
  const app = parse(appUrl);
  if (!address || !app || address.origin !== app.origin) return null;
  const match = EMBED_PATH.exec(address.pathname);
  return match ? `/api/html-embeds/${match[1]}/` : null;
}

/**
 * Whether a frame navigation may go ahead. A frame showing an embed (or
 * started by one) may only go to an address under its own bundle prefix;
 * any other frame is not this policy's business.
 */
function embedFrameNavigationAllowed({ frameUrl, initiatorUrl, targetUrl }, appUrl) {
  const target = parse(targetUrl);
  const app = parse(appUrl);
  for (const source of [frameUrl, initiatorUrl]) {
    const prefix = embedBundlePrefix(source, appUrl);
    if (!prefix) continue;
    if (!target || !app || target.origin !== app.origin || !target.pathname.startsWith(prefix)) return false;
  }
  return true;
}

/**
 * What to do with a popup an embed frame opens: "external" (open the https
 * address in the system browser) or "deny". Null when the opener is not an
 * embed frame, so the window's own rules decide. Only an opener whose
 * address Chromium reports can be told (a sandboxed frame's popups are
 * often reported with no referrer), so the frame's sandbox is the main
 * limit: a page with no network is not granted popups at all.
 */
function embedPopupAction({ url, referrerUrl }, appUrl) {
  if (!embedBundlePrefix(referrerUrl, appUrl)) return null;
  const target = parse(url);
  return target && target.protocol === "https:" ? "external" : "deny";
}

module.exports = { embedBundlePrefix, embedFrameNavigationAllowed, embedPopupAction };
