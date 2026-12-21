import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { createMarkdownBundleZip } from "../../src/lib/storage/markdown-bundle";

// "Download Markdown with images": the note and what it shows (images, embedded
// pages with their bundle, chart data) in one zip, with sources that still read.

test("a note's images, embedded page bundle and chart data are packed, and its sources point into the zip", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "libera-markdown-bundle-"));
  const keys = ["LIBERA_DATA_DIR", "LIBERA_CONFIG_PATH"] as const;
  const saved = keys.map((key) => process.env[key]);
  process.env.LIBERA_DATA_DIR = path.join(root, "library");
  process.env.LIBERA_CONFIG_PATH = path.join(root, "user-data", "config.json");
  const notebook = path.join(root, "library", "users", "admin", "Lab");
  try {
    await mkdir(path.join(notebook, "posts"), { recursive: true });
    await mkdir(path.join(notebook, "figs"), { recursive: true });
    await mkdir(path.join(notebook, "_assets", "Report", "chart@html", "js"), { recursive: true });
    await writeFile(path.join(notebook, "_assets", "Report", "shot.png"), "shot");
    await writeFile(path.join(notebook, "figs", "b.png"), "b");
    await writeFile(path.join(notebook, "posts", "data.csv"), "x,y\n1,2\n");
    await writeFile(path.join(notebook, "_assets", "Report", "chart@html", "chart.html"), "<script src=js/app.js></script>");
    await writeFile(path.join(notebook, "_assets", "Report", "chart@html", "js", "app.js"), "app()");
    // Images that belong to another note of the notebook, and to notes of another notebook.
    await mkdir(path.join(notebook, "_assets", "Draft"), { recursive: true });
    await writeFile(path.join(notebook, "_assets", "Draft", "sibling.png"), "sibling");
    const other = path.join(root, "library", "users", "admin", "Other Lab");
    await mkdir(path.join(other, "_assets", "Notes"), { recursive: true });
    await mkdir(path.join(other, "pics"), { recursive: true });
    await writeFile(path.join(other, "_assets", "Notes", "far.png"), "far");
    await writeFile(path.join(other, "pics", "c.png"), "c");
    const markdown = [
      "# Report",
      "![shot](_assets/Report/shot.png)",
      "![b](../figs/b.png)",
      '<img src="../figs/b.png">',
      "![page](_assets/Report/chart@html/chart.html)",
      "![sibling](_assets/Draft/sibling.png)",
      "![far](/api/markdown-assets/raw?document=Other%20Lab%2FNotes.md&asset=_assets%2FNotes%2Ffar.png)",
      "![c](/api/files/raw/Other%20Lab/pics/c.png)",
      "![web](https://example.com/x.png)",
      "![gone](../figs/missing.png)",
      "```chart",
      "type: bar",
      "data: data.csv",
      "```",
      "",
    ].join("\n");
    await writeFile(path.join(notebook, "posts", "Report.md"), markdown);

    const download = await createMarkdownBundleZip("Lab/posts/Report.md");
    assert.equal(download.fileName, "Report.zip");
    assert.deepEqual(download.missing, ["figs/missing.png"]);
    const zip = await JSZip.loadAsync(download.body);
    const files = Object.keys(zip.files).filter((name) => !zip.files[name].dir).sort();
    assert.deepEqual(files, [
      "Report/Report.md",
      "Report/_assets/Draft/sibling.png",
      "Report/_assets/Report/chart@html/chart.html",
      "Report/_assets/Report/chart@html/js/app.js",
      "Report/_assets/Report/shot.png",
      "Report/_other-notebooks/Other Lab/_assets/Notes/far.png",
      "Report/_other-notebooks/Other Lab/pics/c.png",
      "Report/figs/b.png",
      "Report/posts/data.csv",
    ]);
    const packedNote = await zip.file("Report/Report.md")!.async("string");
    assert.match(packedNote, /!\[shot\]\(_assets\/Report\/shot\.png\)/);
    assert.match(packedNote, /!\[b\]\(figs\/b\.png\)/);
    assert.match(packedNote, /<img src="figs\/b\.png">/);
    assert.match(packedNote, /!\[sibling\]\(_assets\/Draft\/sibling\.png\)/);
    assert.match(packedNote, /!\[far\]\(_other-notebooks\/Other%20Lab\/_assets\/Notes\/far\.png\)/);
    assert.match(packedNote, /!\[c\]\(_other-notebooks\/Other%20Lab\/pics\/c\.png\)/);
    assert.match(packedNote, /!\[web\]\(https:\/\/example\.com\/x\.png\)/);
    assert.match(packedNote, /!\[gone\]\(\.\.\/figs\/missing\.png\)/, "a missing file's source is left as written");
    assert.match(packedNote, /data: posts\/data\.csv/);

    // The open tab's unsaved text is what is packed.
    const draft = await createMarkdownBundleZip("Lab/posts/Report.md", "only ![b](../figs/b.png)");
    const draftZip = await JSZip.loadAsync(draft.body);
    assert.equal(await draftZip.file("Report/Report.md")!.async("string"), "only ![b](figs/b.png)");
  } finally {
    keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
    await rm(root, { recursive: true, force: true });
  }
});
