import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  htmlDocumentTitle,
  htmlEmbedAltText,
  htmlEmbedBundleFolder,
  htmlEmbedContentSecurityPolicy,
  htmlEmbedFolderName,
  htmlEmbedMarkdownPath,
  injectHtmlEmbedBootstrap,
  isHtmlEmbedSource,
} from "../../src/lib/html-embeds";
import { isAssetSidecarPath } from "../../src/lib/storage/asset-names";
import { copyFileToDirectory } from "../../src/lib/storage/files";
import { htmlEmbedFrameUrl, planHtmlEmbedBundle, readHtmlEmbedFile, writeMarkdownHtmlEmbed } from "../../src/lib/storage/html-embeds";
import { markdownImageSources, pruneUnusedMarkdownImageAssets, unreferencedMarkdownAssets } from "../../src/lib/storage/markdown-assets";
import { createNotebook } from "../../src/lib/storage/notebooks";
import { filePathFromParts, notebookPath } from "../../src/lib/storage/paths";

const DAY = 24 * 60 * 60 * 1000;
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Route graph &amp; steps</title><script src="app.js"></script></head>
<body><p>Hello</p></body></html>`;

async function withLibrary(run: () => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "libera-html-embeds-"));
  const previous = process.env.LIBERA_DATA_DIR;
  process.env.LIBERA_DATA_DIR = directory;
  try {
    await createNotebook("Notes");
    await run();
  } finally {
    if (previous === undefined) delete process.env.LIBERA_DATA_DIR;
    else process.env.LIBERA_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

async function note(relative: string, content = "# Note\n") {
  const [notebook, ...parts] = relative.split("/");
  const target = filePathFromParts(notebook, parts);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

function upload(name: string, body: string, filePath = name) {
  return { file: new File([body], name), path: filePath };
}

/** The token and the path segments of a frame address, as the file route gets them. */
function frameParts(url: string) {
  const [token, ...segments] = url.slice("/api/html-embeds/".length).split("/");
  return { token, segments: segments.map(decodeURIComponent) };
}

test("embed sources: local .html pages only, in every address form", () => {
  assert.ok(isHtmlEmbedSource("_assets/notes/chart@html/chart.html"));
  assert.ok(isHtmlEmbedSource("_assets/notes/page.HTM"));
  assert.ok(isHtmlEmbedSource("_assets/notes/my%20page@html/my%20page.html?x=1#top"));
  assert.ok(isHtmlEmbedSource("/api/files/raw/Notes/folder/page.html"));
  assert.ok(isHtmlEmbedSource(`/api/markdown-assets/raw?document=Notes%2Fa.md&asset=${encodeURIComponent("_assets/a/x@html/x.html")}`));
  for (const source of ["https://example.com/page.html", "//example.com/a.html", "data:text/html,<b>x</b>", "/other/page.html", "#page.html", "_assets/notes/photo.png", ""]) {
    assert.ok(!isHtmlEmbedSource(source), source);
  }
});

test("bundle folders: names no note's assets folder can have, found from any page inside", () => {
  assert.equal(htmlEmbedFolderName("Route graph (v2)"), "Route-graph-v2@html");
  assert.equal(htmlEmbedFolderName("chart", 3), "chart-3@html");
  assert.equal(htmlEmbedBundleFolder("_assets/notes/site@html/pages/index.html"), "_assets/notes/site@html");
  assert.equal(htmlEmbedBundleFolder("_assets/notes/page.html"), null);
  assert.equal(htmlEmbedBundleFolder("other/site@html/index.html"), null);
  assert.equal(htmlEmbedMarkdownPath("_assets/a b/x (1)@html/x.html"), "_assets/a%20b/x%20%281%29@html/x.html");
  assert.ok(isAssetSidecarPath(["_assets", "notes", "site@html", "app.js"]), "bundle files open like notebook files");
  assert.ok(!isAssetSidecarPath(["_assets", "notes", "photo.png"]));
  assert.ok(!isAssetSidecarPath(["_assets", "@html", "x.js"]), "a folder named only @html is no bundle");
});

test("the page keeps its doctype first, with the bootstrap at the top of its head; titles are read as text", () => {
  const injected = injectHtmlEmbedBootstrap(PAGE, "/*boot*/");
  assert.ok(injected.startsWith("<!doctype html>\n<html><head><script data-libera-embed>/*boot*/</script><meta charset"), injected.slice(0, 120));
  assert.ok(injectHtmlEmbedBootstrap("<p>bare</p>", "/*b*/").startsWith("<script data-libera-embed>/*b*/</script><p>"));
  assert.equal(htmlDocumentTitle(PAGE), "Route graph & steps");
  assert.equal(htmlDocumentTitle("<p>no title</p>"), "");
  assert.equal(htmlDocumentTitle('<html><head><style>p{}</style></head><body><svg><title>Toy airspace</title></svg></body></html>'), "", "an SVG's title is not the page's");
  assert.equal(htmlDocumentTitle("<p>x</p><svg role=img><title>Chart</title></svg>"), "");
  assert.equal(htmlEmbedAltText("", "route_graph_extraction-steps.html"), "route graph extraction steps");
  assert.equal(htmlEmbedAltText("Growth [model]", "x.html"), "Growth model");
  const shared = htmlEmbedContentSecurityPolicy({ allowNetwork: false, base: "http://127.0.0.1:1/api/html-embeds/t/" });
  assert.match(shared, /^sandbox allow-scripts/);
  assert.ok(!shared.includes("https:"), "a shared notebook's page gets no network");
  assert.match(htmlEmbedContentSecurityPolicy({ allowNetwork: true, base: "b" }), /script-src [^;]*https:/);
});

test("a drop's plan: a folder's own name names the bundle, index.html is the page, junk is left out", () => {
  const folder = planHtmlEmbedBundle([
    { path: "site/js/app.js", size: 10 },
    { path: "site/about.html", size: 10 },
    { path: "site/index.html", size: 10 },
    { path: "site/.DS_Store", size: 1 },
    { path: "site/__MACOSX/x", size: 1 },
  ]);
  assert.equal(folder.stem, "site");
  assert.deepEqual(folder.entry.parts, ["index.html"]);
  assert.deepEqual(folder.files.map((file) => file.parts.join("/")).sort(), ["about.html", "index.html", "js/app.js"]);

  const loose = planHtmlEmbedBundle([{ path: "app.js", size: 1 }, { path: "chart.html", size: 1 }]);
  assert.equal(loose.stem, "chart");
  assert.deepEqual(loose.entry.parts, ["chart.html"]);

  assert.throws(() => planHtmlEmbedBundle([{ path: "app.js", size: 1 }]), /HTML page/);
  assert.throws(() => planHtmlEmbedBundle([{ path: "../evil.html", size: 1 }]), /not supported/);
});

test("a dropped page and its script are written to their own bundle and served to its frame alone", () => withLibrary(async () => {
  await note("Notes/Lessons/Waves and optics.md");
  const payload = await writeMarkdownHtmlEmbed("Notes/Lessons/Waves and optics.md", [upload("route.html", PAGE), upload("app.js", "window.ready = true;")]);
  assert.equal(payload.assetPath, "_assets/Lessons/Waves-and-optics/route@html/route.html");
  assert.equal(payload.alt, "Route graph & steps");
  assert.equal(payload.markdown, "![Route graph & steps](_assets/Lessons/Waves-and-optics/route@html/route.html)");
  assert.deepEqual(markdownImageSources(payload.markdown), [payload.assetPath], "the embed is an image source, so the asset rules keep it");

  // A second drop of the same name gets a new folder.
  const again = await writeMarkdownHtmlEmbed("Notes/Lessons/Waves and optics.md", [upload("route.html", PAGE)]);
  assert.equal(again.assetPath, "_assets/Lessons/Waves-and-optics/route-2@html/route.html");

  const { url } = await htmlEmbedFrameUrl("Notes/Lessons/Waves and optics.md", payload.assetPath);
  const { token, segments } = frameParts(url);
  assert.deepEqual(segments, ["route.html"]);
  const page = await readHtmlEmbedFile(token, segments);
  assert.equal(page?.body.toString(), PAGE);
  assert.equal(page?.allowNetwork, true);
  assert.equal((await readHtmlEmbedFile(token, ["app.js"]))?.body.toString(), "window.ready = true;", "the page's own script loads");

  // Nothing outside the bundle, and no forged or altered token.
  assert.equal(await readHtmlEmbedFile(token, ["..", "route-2@html", "route.html"]), null);
  assert.equal(await readHtmlEmbedFile(token, [".hidden"]), null);
  await assert.rejects(readHtmlEmbedFile(token, ["missing.js"]), { code: "ENOENT" });
  const [payloadPart, signature] = token.split(".");
  const widened = Buffer.from(JSON.stringify({ folder: "Notes", expires: Date.now() + 1000 })).toString("base64url");
  assert.equal(await readHtmlEmbedFile(`${widened}.${signature}`, ["Lessons", "Waves and optics.md"]), null);
  assert.equal(await readHtmlEmbedFile(`${payloadPart}.${signature.slice(1)}x`, ["route.html"]), null);

  await assert.rejects(htmlEmbedFrameUrl("Notes/Lessons/Waves and optics.md", "_assets/Lessons/Waves-and-optics/none@html/none.html"), /missing/);
}));

test("a page outside a bundle loads alone", () => withLibrary(async () => {
  await note("Notes/page.html", PAGE);
  await note("Notes/secret.txt", "private");
  await note("Notes/a.md", "![Page](/api/files/raw/Notes/page.html)");
  const { url } = await htmlEmbedFrameUrl("Notes/a.md", "/api/files/raw/Notes/page.html");
  const { token, segments } = frameParts(url);
  assert.equal((await readHtmlEmbedFile(token, segments))?.body.toString(), PAGE);
  assert.equal(await readHtmlEmbedFile(token, ["secret.txt"]), null, "a library page cannot read its neighbours");
}));

test("removing the embed prunes its whole bundle on save; a shown bundle's files are not reported as unused", () => withLibrary(async () => {
  await note("Notes/a.md");
  // A dropped folder: its name names the bundle, its layout is kept.
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE, "chart/chart.html"), upload("app.js", "1", "chart/app.js"), upload("data.json", "{}", "chart/data/data.json")]);
  assert.equal(payload.assetPath, "_assets/a/chart@html/chart.html");
  const bundle = path.join(notebookPath("Notes"), "_assets", "a", "chart@html");
  assert.ok(existsSync(path.join(bundle, "data", "data.json")));

  const shown = `# A\n\n${payload.markdown}\n`;
  await note("Notes/a.md", shown);
  assert.deepEqual(await unreferencedMarkdownAssets("Notes"), [], "the script and data of a shown page are in use");
  await pruneUnusedMarkdownImageAssets("Notes/a.md", shown, shown);
  assert.ok(existsSync(path.join(bundle, "app.js")), "a shown bundle stays");

  await note("Notes/a.md", "# A\n");
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# A\n", shown, { now: Date.now() + 2 * DAY });
  assert.ok(!existsSync(bundle), "the bundle goes as a whole once no note shows it");
}));

test("an embed dropped but never saved into its note is pruned with the note's other unused uploads", () => withLibrary(async () => {
  await note("Notes/a.md");
  await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE)]);
  await pruneUnusedMarkdownImageAssets("Notes/a.md", "# Note\n", "# Note\n", { now: Date.now() + 2 * DAY });
  assert.ok(!existsSync(path.join(notebookPath("Notes"), "_assets", "a", "chart@html")));
}));

test("copying a note to another notebook copies its pages' bundles", () => withLibrary(async () => {
  await createNotebook("Other");
  await note("Notes/a.md");
  const payload = await writeMarkdownHtmlEmbed("Notes/a.md", [upload("chart.html", PAGE), upload("app.js", "script")]);
  await note("Notes/a.md", `# A\n\n${payload.markdown}\n`);
  await copyFileToDirectory("Notes/a.md", "Other", "copy.md");
  const copied = await readFile(filePathFromParts("Other", ["copy.md"]), "utf8");
  const [source] = markdownImageSources(copied);
  assert.equal(source, "_assets/copy/chart@html/chart.html");
  const folder = path.join(notebookPath("Other"), "_assets", "copy", "chart@html");
  assert.equal(await readFile(path.join(folder, "app.js"), "utf8"), "script");
  assert.equal(await readFile(path.join(folder, "chart.html"), "utf8"), PAGE);
}));
