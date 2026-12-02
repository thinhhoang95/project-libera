import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import { POST } from "../../src/app/api/html-embeds/route";
import { GET } from "../../src/app/api/html-embeds/[token]/[...path]/route";
import { embedBundlePrefix, embedFrameNavigationAllowed, embedPopupAction } from "../../electron/html-embed-policy.cjs";
import { createSessionToken, SESSION_COOKIE_NAME, signPurposeValue } from "../../src/lib/auth";
import {
  HTML_EMBED_ORIGIN_MARKER,
  htmlEmbedContentSecurityPolicy,
  htmlEmbedFileName,
  htmlEmbedFrameAllow,
  htmlEmbedMarkdownPath,
  htmlEmbedSandbox,
  isHtmlEmbedSource,
  parseByteRange,
} from "../../src/lib/html-embeds";
import { HTML_EMBED_MAX_REQUEST_BYTES, htmlEmbedFrameUrl, readHtmlEmbedFile } from "../../src/lib/storage/html-embeds";
import { markdownAssetSourceTarget } from "../../src/lib/storage/markdown-assets";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { decodeMarkdownAssetSource, filePathFromParts, notebookPath } from "../../src/lib/storage/paths";

async function withLibrary(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-html-serving-"));
  const previous = process.env.LIBERA_DATA_DIR;
  process.env.LIBERA_DATA_DIR = directory;
  try {
    await createNotebook("Notes");
    await run(directory);
  } finally {
    if (previous === undefined) delete process.env.LIBERA_DATA_DIR;
    else process.env.LIBERA_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

async function write(target: string, content: string) {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

function bundleFolder() {
  return path.join(notebookPath("Notes"), "_assets", "a", "x@html");
}

async function note() {
  await write(filePathFromParts("Notes", ["a.md"]), "# A\n");
}

/** The token and the path segments of a frame address, as Next hands them to the file route (decoded once). */
function frameParts(url: string) {
  const [token, ...segments] = url.slice("/api/html-embeds/".length).split("/");
  return { token, segments: segments.map(decodeURIComponent) };
}

function fileRequest(token: string, segments: string[]) {
  const request = new NextRequest(`http://127.0.0.1:3999/api/html-embeds/${token}/${segments.map(encodeURIComponent).join("/")}`, { headers: { host: "127.0.0.1:3999" } });
  return GET(request, { params: Promise.resolve({ token, path: segments }) });
}

async function frameFor(name: string) {
  const source = htmlEmbedMarkdownPath(`_assets/a/x@html/${name}`);
  const { url } = await htmlEmbedFrameUrl("Notes/a.md", source);
  return frameParts(url);
}

test("a page named with a percent sign is served, and each encoded name stays its own file", () => withLibrary(async () => {
  await note();
  await write(path.join(bundleFolder(), "100%.html"), "<p>hundred</p>");
  await write(path.join(bundleFolder(), "chart%20v2.html"), "<p>literal</p>");
  await write(path.join(bundleFolder(), "chart v2.html"), "<p>spaced</p>");

  const percent = await frameFor("100%.html");
  assert.deepEqual(percent.segments, ["100%.html"]);
  const response = await fileRequest(percent.token, percent.segments);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /hundred/);

  const literal = await frameFor("chart%20v2.html");
  assert.deepEqual(literal.segments, ["chart%20v2.html"]);
  assert.match(await (await fileRequest(literal.token, literal.segments)).text(), /literal/);
  const spaced = await frameFor("chart v2.html");
  assert.match(await (await fileRequest(spaced.token, spaced.segments)).text(), /spaced/);
  // A sibling asked for by its own decoded name, not by decoding it again.
  assert.equal((await fileRequest(literal.token, ["chart v2.html"])).status, 200);
  assert.equal((await fileRequest(literal.token, ["nope%20v2.html"])).status, 404);
}));

test("a source decodes once: markdownAssetSourceTarget, the raw asset route's parameter, and the file name helpers", () => {
  assert.equal(markdownAssetSourceTarget("Notes/a.md", "_assets/a/chart%2520v2.html")?.assetPath, "_assets/a/chart%20v2.html");
  assert.equal(markdownAssetSourceTarget("Notes/a.md", "_assets/a/100%25.html")?.assetPath, "_assets/a/100%.html");
  assert.equal(markdownAssetSourceTarget("Notes/a.md", "_assets/a/100%.html")?.assetPath, "_assets/a/100%.html", "a lone % is a name");
  assert.equal(markdownAssetSourceTarget("Notes/a.md", "_assets/a/my%20photo.png?x=1#y")?.assetPath, "_assets/a/my photo.png");
  const raw = `/api/markdown-assets/raw?document=${encodeURIComponent("Notes/a.md")}&asset=${encodeURIComponent("_assets/a/100%25.png")}`;
  assert.equal(markdownAssetSourceTarget("Notes/a.md", raw)?.assetPath, "_assets/a/100%.png");
  assert.throws(() => markdownAssetSourceTarget("Notes/a.md", "_assets/a/..%2Fb.png"), /invalid/);
  assert.throws(() => decodeMarkdownAssetSource("_assets/a%5Cb"), /invalid/);
  assert.equal(htmlEmbedFileName("_assets/a/x@html/100%25.html"), "100%.html");
  assert.equal(htmlEmbedFileName("_assets/a/x@html/chart%2520v2.html"), "chart%20v2.html");
  assert.ok(isHtmlEmbedSource("_assets/a/x@html/100%25.html"));
  assert.ok(isHtmlEmbedSource("_assets/a/x@html/100%.html"));
});

test("symlinks and other non-regular files are not served, and nothing leaves the bundle", () => withLibrary(async (directory) => {
  await note();
  await write(path.join(bundleFolder(), "page.html"), "<p>page</p>");
  await write(path.join(bundleFolder(), "real.js"), "1");
  await write(path.join(directory, "outside", "secret.txt"), "secret");
  await write(path.join(notebookPath("Notes"), "other.txt"), "sibling");
  await symlink(path.join(directory, "outside", "secret.txt"), path.join(bundleFolder(), "leak.txt"));
  await symlink(path.join(bundleFolder(), "real.js"), path.join(bundleFolder(), "alias.js"));
  await symlink(path.join(directory, "outside"), path.join(bundleFolder(), "linked"));
  await symlink(path.join(notebookPath("Notes"), "other.txt"), path.join(bundleFolder(), "sibling.txt"));
  await mkdir(path.join(bundleFolder(), "dir"));

  const { token } = await frameFor("page.html");
  assert.equal((await fileRequest(token, ["page.html"])).status, 200);
  assert.equal((await fileRequest(token, ["real.js"])).status, 200);
  for (const segments of [["leak.txt"], ["alias.js"], ["linked", "secret.txt"], ["sibling.txt"], ["dir"]]) {
    const response = await fileRequest(token, segments);
    assert.equal(response.status, 404, segments.join("/"));
    assert.ok(!(await response.text()).includes("secret"));
  }
  assert.equal(await readHtmlEmbedFile(token, ["leak.txt"]), null);
  assert.equal(await readHtmlEmbedFile(token, ["linked", "secret.txt"]), null);
  assert.equal(await readHtmlEmbedFile(token, ["..", "x@html", "page.html"]), null);

  // A bundle folder that is itself a link out of the notebook serves nothing.
  await rm(path.join(notebookPath("Notes"), "_assets", "b"), { recursive: true, force: true });
  await mkdir(path.join(notebookPath("Notes"), "_assets"), { recursive: true });
  await write(path.join(directory, "elsewhere", "x@html", "page.html"), "<p>elsewhere</p>");
  await symlink(path.join(directory, "elsewhere"), path.join(notebookPath("Notes"), "_assets", "b"));
  const escaped = await htmlEmbedFrameUrl("Notes/a.md", "_assets/b/x@html/page.html").then(({ url }) => frameParts(url), () => null);
  if (escaped) assert.equal((await fileRequest(escaped.token, escaped.segments)).status, 404);
}));

test("a page may load only its own bundle: no origin-wide 'self', the bundle address as a prefix", () => withLibrary(async () => {
  await note();
  await write(path.join(bundleFolder(), "page.html"), "<html><head></head><p>page</p></html>");
  const { token } = await frameFor("page.html");
  const base = `http://127.0.0.1:3999/api/html-embeds/${token}/`;
  const response = await fileRequest(token, ["page.html"]);
  const policy = response.headers.get("content-security-policy") ?? "";
  assert.ok(!policy.includes("'self'"), policy);
  assert.equal(policy, htmlEmbedContentSecurityPolicy({ allowNetwork: true, base }));
  for (const directive of ["script-src", "style-src", "img-src", "font-src", "media-src", "connect-src", "worker-src", "frame-src", "form-action"]) {
    const sources = policy.split("; ").find((part) => part.startsWith(`${directive} `))?.split(" ").slice(1) ?? [];
    assert.ok(sources.includes(base), directive);
    assert.ok(!sources.some((source) => /^https?:\/\/[^/]*$/.test(source)), `${directive} names no whole origin`);
  }
  assert.match(policy, /^sandbox allow-scripts/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");

  const shared = htmlEmbedContentSecurityPolicy({ allowNetwork: false, base: "http://h/api/html-embeds/t" });
  assert.ok(!shared.includes("https:"));
  assert.ok(shared.includes("http://h/api/html-embeds/t/ "), "a base without the trailing slash is made a prefix");
}));

function postRequest(body: string, headers: Record<string, string> = {}) {
  return new NextRequest("http://127.0.0.1:3999/api/html-embeds", {
    method: "POST",
    headers: { cookie: `${SESSION_COOKIE_NAME}=${createSessionToken()}`, ...headers },
    body,
  });
}

test("an upload over the limit is refused by its declared length, and one within it still embeds", () => withLibrary(async () => {
  await note();
  const refused = await POST(postRequest("x", { "content-type": "multipart/form-data; boundary=b", "content-length": String(HTML_EMBED_MAX_REQUEST_BYTES + 1) }));
  assert.equal(refused.status, 413);
  assert.match(((await refused.json()) as { error: string }).error, /100 MB/);

  const form = new FormData();
  form.set("documentPath", "Notes/a.md");
  form.append("file", new File(["<title>T</title><p>hi</p>"], "page.html"));
  form.append("path", "page.html");
  const accepted = await POST(new NextRequest("http://127.0.0.1:3999/api/html-embeds", {
    method: "POST",
    headers: { cookie: `${SESSION_COOKIE_NAME}=${createSessionToken()}` },
    body: form,
  }));
  assert.equal(accepted.status, 200);
  assert.equal(((await accepted.json()) as { assetPath: string }).assetPath, "_assets/a/page@html/page.html");
}));

test("a token is bound to its bundle, short-lived, and refused when expired or made without an identity", () => withLibrary(async () => {
  await note();
  await write(path.join(bundleFolder(), "page.html"), "<p>one</p>");
  const before = Date.now();
  const { url, expiresAt, network } = await htmlEmbedFrameUrl("Notes/a.md", "_assets/a/x@html/page.html");
  assert.equal(network, true);
  assert.ok(expiresAt > before + 60 * 60 * 1000 && expiresAt <= Date.now() + 4 * 60 * 60 * 1000, "a few hours");
  const { token, segments } = frameParts(url);
  assert.equal((await fileRequest(token, segments)).status, 200);

  const payload = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8")) as Record<string, unknown>;
  const sign = (scope: Record<string, unknown>) => {
    const encoded = Buffer.from(JSON.stringify(scope)).toString("base64url");
    return `${encoded}.${signPurposeValue("html-embed", encoded)}`;
  };
  assert.equal((await fileRequest(sign(payload), segments)).status, 200, "the test signs as the server does");
  assert.equal((await fileRequest(sign({ ...payload, expires: Date.now() - 1 }), segments)).status, 404, "expired");
  const old = { ...payload };
  delete old.id;
  delete old.v;
  assert.equal((await fileRequest(sign(old), segments)).status, 404, "a token without an identity fails cleanly");
  assert.equal((await fileRequest(sign({ ...payload, id: "1-1" }), segments)).status, 404, "another identity");

  // The bundle replaced at the same path: the old token no longer opens it.
  await rm(bundleFolder(), { recursive: true });
  await write(path.join(bundleFolder(), "page.html"), "<p>two</p>");
  assert.equal((await fileRequest(token, segments)).status, 404);
  const fresh = frameParts((await htmlEmbedFrameUrl("Notes/a.md", "_assets/a/x@html/page.html")).url);
  assert.match(await (await fileRequest(fresh.token, fresh.segments)).text(), /two/);
}));

test("the token carries the network decision: shared notes, shared pages and copied-out marks get none", () => withLibrary(async () => {
  await note();
  await write(path.join(bundleFolder(), "page.html"), "<p>page</p>");
  const own = await htmlEmbedFrameUrl("Notes/a.md", "_assets/a/x@html/page.html");
  assert.equal(own.network, true);
  const ownFrame = frameParts(own.url);
  assert.match((await fileRequest(ownFrame.token, ownFrame.segments)).headers.get("content-security-policy") ?? "", /https:/);

  await write(path.join(bundleFolder(), HTML_EMBED_ORIGIN_MARKER), JSON.stringify({ shared: true }));
  const marked = await htmlEmbedFrameUrl("Notes/a.md", "_assets/a/x@html/page.html");
  assert.equal(marked.network, false);
  const frame = frameParts(marked.url);
  const response = await fileRequest(frame.token, frame.segments);
  const policy = response.headers.get("content-security-policy") ?? "";
  assert.ok(!policy.includes("https:"), policy);
  assert.match(policy, /^sandbox allow-scripts;/, "the strictest sandbox");
  assert.equal((await fileRequest(frame.token, [HTML_EMBED_ORIGIN_MARKER])).status, 404, "the mark itself is not served");

  await write(path.join(bundleFolder(), HTML_EMBED_ORIGIN_MARKER), "{ not json");
  assert.equal((await htmlEmbedFrameUrl("Notes/a.md", "_assets/a/x@html/page.html")).network, false, "an unreadable mark fails closed");
}));

test("sandbox and allow grants: no modals ever, popups, forms and clipboard only with the network", () => {
  assert.equal(htmlEmbedSandbox(true), "allow-scripts allow-forms allow-popups");
  assert.equal(htmlEmbedSandbox(false), "allow-scripts");
  assert.ok(!htmlEmbedSandbox(true).includes("allow-modals"));
  assert.ok(!/allow-same-origin|allow-top-navigation/.test(htmlEmbedSandbox(true)));
  assert.equal(htmlEmbedFrameAllow(true), "fullscreen; clipboard-write");
  assert.equal(htmlEmbedFrameAllow(false), "");
});

test("byte ranges parse as the HTTP rules say", () => {
  assert.deepEqual(parseByteRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=900-", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-5000", 1000), { start: 0, end: 999 });
  assert.deepEqual(parseByteRange("bytes=10-5000", 1000), { start: 10, end: 999 });
  assert.equal(parseByteRange("bytes=1000-", 1000), "unsatisfiable");
  assert.equal(parseByteRange("bytes=-0", 1000), "unsatisfiable");
  assert.equal(parseByteRange("bytes=0-0", 0), "unsatisfiable");
  for (const ignored of [null, "", "bytes=", "bytes=-", "items=0-1", "bytes=0-1,5-6", "bytes=9-3", "bytes=a-b"]) assert.equal(parseByteRange(ignored, 1000), null, String(ignored));
});

test("files are streamed, and Range gets 206 or 416", () => withLibrary(async () => {
  await note();
  await write(path.join(bundleFolder(), "page.html"), "<p>page</p>");
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));
  await write(path.join(bundleFolder(), "clip.mp4"), "");
  await writeFile(path.join(bundleFolder(), "clip.mp4"), bytes);
  const { token } = await frameFor("page.html");
  const get = (range?: string) => {
    const request = new NextRequest(`http://127.0.0.1:3999/api/html-embeds/${token}/clip.mp4`, { headers: { host: "127.0.0.1:3999", ...(range ? { range } : {}) } });
    return GET(request, { params: Promise.resolve({ token, path: ["clip.mp4"] }) });
  };
  const whole = await get();
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal(whole.headers.get("content-length"), "1000");
  assert.equal(whole.headers.get("content-type"), "video/mp4");
  assert.ok(Buffer.from(await whole.arrayBuffer()).equals(bytes));

  const part = await get("bytes=100-199");
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 100-199/1000");
  assert.equal(part.headers.get("content-length"), "100");
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(100, 200)));

  const tail = await get("bytes=-10");
  assert.equal(tail.status, 206);
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(bytes.subarray(990)));

  const over = await get("bytes=2000-");
  assert.equal(over.status, 416);
  assert.equal(over.headers.get("content-range"), "bytes */1000");
  assert.equal((await get("bytes=0-1,5-6")).status, 200, "several ranges are ignored");
  // A page still has the bootstrap injected.
  assert.match(await (await fileRequest(token, ["page.html"])).text(), /data-libera-embed/);
}));

test("the Electron URL policy: frames stay in their bundle; popups from an embed go out only over https", () => {
  const app = "http://127.0.0.1:3000/";
  const frame = "http://127.0.0.1:3000/api/html-embeds/tok.sig/index.html";
  const nav = (targetUrl: string, frameUrl = frame, initiatorUrl = "") => embedFrameNavigationAllowed({ frameUrl, initiatorUrl, targetUrl }, app);
  assert.equal(embedBundlePrefix(frame, app), "/api/html-embeds/tok.sig/");
  assert.equal(embedBundlePrefix("http://127.0.0.1:3000/markdown-preview", app), null);
  assert.equal(embedBundlePrefix("http://evil.test:3000/api/html-embeds/tok.sig/x", app), null);
  assert.ok(nav("http://127.0.0.1:3000/api/html-embeds/tok.sig/other.html"));
  assert.ok(nav("http://127.0.0.1:3000/api/html-embeds/tok.sig/sub/a.html?x=1#y"));
  assert.ok(!nav("http://127.0.0.1:3000/api/html-embeds/other.sig/index.html"), "another token");
  assert.ok(!nav("http://127.0.0.1:3000/api/html-embeds/tok.sig/../other.sig/index.html"), "dot segments resolve before the check");
  assert.ok(!nav("http://127.0.0.1:3000/api/html-embeds/tok.sigx/index.html"), "a longer token is not the prefix");
  assert.ok(!nav("http://127.0.0.1:3000/api/files"), "the app's own API");
  assert.ok(!nav("https://example.com/"));
  assert.ok(!nav("data:text/html,<p>x</p>"));
  assert.ok(!nav("not a url"));
  // Not an embed frame: this policy does not decide.
  assert.ok(nav("https://example.com/", "http://127.0.0.1:3000/"));
  assert.ok(nav("http://127.0.0.1:3000/api/html-embeds/tok.sig/index.html", ""), "the first load of a new frame");
  // A navigation an embed starts is held to its bundle too.
  assert.ok(!nav("https://example.com/", "http://127.0.0.1:3000/", frame));

  assert.equal(embedPopupAction({ url: "https://example.com/a", referrerUrl: frame }, app), "external");
  assert.equal(embedPopupAction({ url: "http://example.com/a", referrerUrl: frame }, app), "deny");
  assert.equal(embedPopupAction({ url: "file:///etc/passwd", referrerUrl: frame }, app), "deny");
  assert.equal(embedPopupAction({ url: "http://127.0.0.1:3000/markdown-preview", referrerUrl: frame }, app), "deny");
  assert.equal(embedPopupAction({ url: "mailto:a@b.c", referrerUrl: frame }, app), "deny");
  assert.equal(embedPopupAction({ url: "https://example.com/", referrerUrl: "http://127.0.0.1:3000/" }, app), null);
  assert.equal(embedPopupAction({ url: "https://example.com/", referrerUrl: undefined }, app), null);
});
