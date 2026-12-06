import { stat } from "node:fs/promises";
import { isHtmlEmbedSource } from "@/lib/html-embeds";
import { markdownImageSources } from "@/lib/markdown-image-sources";
import { isMarkdownSlidesPath, parseMarkdownSlides } from "@/lib/markdown-slides";
import { parseSlideChartSpec, slideChartBlocks } from "@/lib/slide-charts";
import { getFileType } from "@/lib/storage/file-types";
import { htmlEmbedPageDiskPath } from "@/lib/storage/html-embeds";
import { readCurrentText, resolve, type ToolContext } from "../tools";

// What the slide-deck and visualization-interactivity-in-markdown skills
// share: the reference for the two drawing blocks (```chart, ```mermaid) and
// for embedded HTML pages (lib/html-embeds.ts), and the finish pass that
// parses the Markdown files the agent changed and sends back what is wrong
// with them. Both skills keep their checked versions in one place, so a file
// is reported once even when both skills are loaded.

/** The reference for charts, Mermaid diagrams and embedded HTML pages, in notes and slides alike. */
export const LIVE_BLOCKS_GUIDE = `
## Which one to use

Two fenced code blocks draw something instead of showing code, in notes and in slide decks, and a note can embed a whole HTML page that runs:

- A block tagged \`chart\`: a chart from a few lines of settings. Use it for numbers: comparisons, trends, shares, distributions.
- A block tagged \`mermaid\`: a diagram from Mermaid text. Use it for processes, structures, sequences, timelines and schedules.
- An embedded HTML page: a complete page in its own file, embedded like an image. Use it for what the other two cannot do (something the reader interacts with, such as a slider, a calculator or a simulation, or a custom visual), and whenever the user asks for HTML.

When the user only asks to show something, prefer the simplest form that works: a chart rather than an HTML page, and a Markdown table when the exact numbers matter more than their shape. When the user asks for HTML, a web page, a widget, an app, a game, a dashboard or anything the reader clicks, drags or types into, write an embedded page and do not swap it for a chart.

The embedded page is the only way HTML runs in a note. A fenced \`html\` block is shown as code, and an \`.html\` file saved elsewhere in the notebook is not embedded as a page. So "make an HTML file" means a page in an \`@html\` folder, embedded in a note: in the open note, or in a new note if the open note is not the right place (see "Interactive HTML pages").

They render in the note's preview and the Visual editor (a block under its code), in slides, the presentation and PDF exports. Notes use the app's light or dark theme; slides use the deck's \`$theme\`. They do not render in this chat or in search results: to show the user a chart, diagram or page, put it in a file.

## Charts

\`\`\`\`markdown
\`\`\`chart
type: bar
title: Revenue by quarter ($k)
labels: [Q1, Q2, Q3, Q4]
series:
  2025: [12, 19, 8, 15]
  2026: [14, 22, 11, 18]
\`\`\`
\`\`\`\`

- YAML or JSON. \`type\`: bar (default), line, area, pie, doughnut, scatter, bubble, radar, polarArea.
- Data: \`labels\` plus \`series\` (a name for each list of values, or one plain list), or \`data\`: CSV text (\`data: |\` with the rows indented below) or the path of a \`.csv\`/\`.tsv\` file next to the note or deck (\`data: sales.csv\`; the path cannot leave the notebook). In CSV the first column labels the points and each other column is a series; empty or non-numeric cells are gaps. For scatter, the first column is x.
- Options: \`title\`, \`x\`/\`y\` (axis titles), \`stacked\`, \`horizontal\`, \`smooth\`, \`legend\` (top, bottom, left, right, none), \`height\` (pixels, 300 by default), \`min\`/\`max\`, \`beginAtZero\` (false lets the axis start elsewhere), \`colors\` (CSS colors; quote hex values, as in ["#0d9488"], because YAML reads # as a comment). \`options\` is merged into Chart.js's options and \`datasets\` replaces \`series\` with Chart.js datasets, for anything the shorthand does not cover.
- Colors come from the theme and a colorblind-safe palette. Do not set colors unless the user asks.
- Charts get hover tooltips, a legend when there are two or more series, and a data table for screen readers.
- Use the user's real data: read the file it is in. For a large CSV, point \`data\` at the file instead of copying it. Never make up numbers; if you must sketch a shape without data, say so in the chart's title.

## Mermaid diagrams

\`\`\`\`markdown
\`\`\`mermaid
flowchart LR
  idea[Idea] --> draft[Draft]
  draft --> review{Review}
  review -->|Changes| draft
  review -->|Approved| publish[Publish]
\`\`\`
\`\`\`\`

- The first line names the diagram: \`flowchart LR\` or \`flowchart TD\`, \`sequenceDiagram\`, \`classDiagram\`, \`stateDiagram-v2\`, \`erDiagram\`, \`gantt\`, \`pie\`, \`mindmap\`, \`timeline\`, \`journey\`, \`gitGraph\`, \`quadrantChart\`, \`xychart-beta\`, \`block-beta\`.
- Keep a diagram to what one picture can say, about 4–12 nodes; split a bigger one. A diagram is as wide as Mermaid draws it and shrinks to fit a narrower page or column.
- Node ids are plain words without spaces; the text goes in brackets: \`a[Label]\`, \`b(Rounded)\`, \`c{Decision}\`, \`d((Circle))\`, \`e[(Database)]\`. Quote labels with punctuation: \`a["Step 1: plan (draft)"]\`. Edge labels: \`a -->|yes| b\`. Do not use \`end\` as a node id.
- Mermaid runs in strict mode: HTML in labels and \`click\` lines are dropped. Colors and fonts come from the theme; do not add \`%%{init}%%\`, \`classDef\` or \`style\` lines unless the user asks.
- \`accTitle: …\` and \`accDescr: …\` lines give the diagram a title and description for screen readers.
- A syntax error shows Mermaid's message in place of the diagram. You cannot see it, so write syntax you are sure of.

## Interactive HTML pages ("applets")

The page lives in its own file, in a folder whose name ends with \`@html\` inside the note's assets folder, and the note embeds it on a line of its own like an image:

1. The note's assets folder is \`_assets/\` followed by the note's folders and its file name without \`.md\`, each with every run of characters other than letters, digits, \`.\`, \`_\` and \`-\` turned into one \`-\`, and any \`-\` at either end removed. For the note \`Course/Physics/Waves and optics.md\` (notebook \`Course\`) it is \`_assets/Physics/Waves-and-optics\`. Only the final \`.md\` is removed, so for the deck \`Talk.slides.md\` it is \`_assets/Talk.slides\`.
2. Embed it first, where it belongs in the note, on a line of its own, with the page's title as the alt text and the path from \`_assets\` (without the notebook name): \`![Two-slit interference](_assets/Physics/Waves-and-optics/interference@html/interference.html)\`. Pick a short name for the folder (letters, digits, \`-\`), followed by \`@html\`; use a new folder for each page. Edit the note before writing the page: under "modify open files" you may only write into an \`@html\` folder that the open note's text already embeds.
3. Then write the page with Write: \`Course/_assets/Physics/Waves-and-optics/interference@html/interference.html\` (the notebook name, then the same path). Until the page exists the note shows a missing-page message; the finish check below lists an embed whose page is not there.

\`\`\`\`html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Compound growth</title>
<style>
  :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
  body { margin: 0; padding: 12px; }
  .chart { height: 280px; }
</style>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
</head>
<body>
<label>Rate: <input id="rate" type="range" min="1" max="10" value="5"> <output id="shown">5</output>%</label>
<div class="chart"><canvas id="growth"></canvas></div>
<script>
  const input = document.getElementById("rate");
  const chart = new Chart(document.getElementById("growth"), {
    type: "line",
    data: { labels: [0, 1, 2, 3, 4, 5], datasets: [{ label: "Balance", data: [] }] },
    options: { maintainAspectRatio: false, animation: false },
  });
  const draw = () => {
    const rate = Number(input.value) / 100;
    document.getElementById("shown").textContent = input.value;
    chart.data.datasets[0].data = chart.data.labels.map((year) => 100 * (1 + rate) ** year);
    chart.update();
  };
  input.addEventListener("input", draw);
  draw();
</script>
</body>
</html>
\`\`\`\`

- Write a complete page: doctype, \`<head>\` with \`<meta charset="utf-8">\` and a \`<title>\`, and \`<body>\`. Scripts, styles and data can be inline, or more files in the same \`@html\` folder loaded by relative path (\`<script src="app.js">\`, \`fetch("data.json")\`, ES modules).
- The page runs in a sandboxed frame with its own origin: it can read the files of its own \`@html\` folder and nothing else of Libera's: not the user's other files, cookies or the note around it. Put the data it needs in the page or in its folder.
- In the user's own notebooks it may load libraries, styles, fonts and data over https (a library from cdn.jsdelivr.net, with an exact version). Embedded pages cannot be added to shared notebooks yet: there, use a chart or diagram, or describe the page.
- The frame grows to the page's height, up to 12000 pixels. Let the content set the height: do not use \`height: 100vh\` or other full-window layouts (a page sized to the frame is held at 480 pixels), and put a chart canvas in a container with a fixed height.
- The page follows the reader's light or dark theme through \`prefers-color-scheme\`: set \`color-scheme: light dark\` and choose colors that work in both, or set its own background.
- \`alert()\`, \`confirm()\` and \`prompt()\` do nothing in the frame, and the page cannot navigate the note around it: show messages and inputs in the page itself, and give links to outside sites \`target="_blank"\`.
- Script errors, failed loads and unhandled rejections show under the page. You cannot see them, so write only code you are sure of.
- PDF exports print the page once it has loaded, so do not hide what the reader needs behind an interaction. If the page draws later (after a \`fetch\`, a timer or an async library), make the export wait: \`const release = window.libera?.hold?.();\` before that work and \`release?.()\` once the page has drawn. Each page gets 6 seconds in all.
- To change an embedded page, Read and Edit its file; the embed line in the note stays the same. A note's \`.md\` text shows only the embed line, so Read the page itself before changing it.
`;

const CHECK_STATE = "markdown-live-blocks";

/** What a parse can tell is wrong with a Markdown file: broken chart settings, and a deck's invalid settings. (Missing embedded pages are checked on disk, by the finish pass.) */
export function markdownLiveBlockProblems(source: string, { deck = false } = {}) {
  const problems = deck ? parseMarkdownSlides(source).diagnostics.map((item) => (item.line ? `line ${item.line}: ${item.message}` : item.message)) : [];

  for (const block of slideChartBlocks(source)) {
    const parsed = parseSlideChartSpec(block.code);
    if ("error" in parsed) problems.push(`line ${block.line}, chart: ${parsed.error}`);
  }

  return problems;
}

/** Embedded HTML pages (lib/html-embeds.ts) a note shows whose file is not there: the path is the likeliest mistake. */
async function missingEmbeddedPages(documentPath: string, markdown: string) {
  const problems: string[] = [];
  for (const source of markdownImageSources(markdown)) {
    if (!isHtmlEmbedSource(source)) continue;
    let found = false;
    try {
      found = (await stat(htmlEmbedPageDiskPath(documentPath, source))).isFile();
    } catch {
      found = false;
    }
    if (!found) problems.push(`the embedded page ${source} is not there. Write the page at that path (after the notebook name), or correct the path.`);
  }
  return problems;
}

/**
 * The finish pass both skills use: each Markdown file changed in the run is
 * checked once per version, so feedback the model cannot act on does not repeat.
 */
export async function finishLiveBlocks(context: ToolContext, { final }: { final: boolean }) {
  if (final) return null;
  let checked = context.skillState.get(CHECK_STATE) as Map<string, string> | undefined;
  if (!checked) {
    checked = new Map();
    context.skillState.set(CHECK_STATE, checked);
  }

  const reports: string[] = [];
  for (const path of context.changed.keys()) {
    if (getFileType(path) !== "markdown") continue;
    let current: { content: string } | null = null;
    try { current = await readCurrentText(context, await resolve(context, path)); } catch { current = null; }
    if (!current || checked.get(path) === current.content) continue;
    checked.set(path, current.content);
    const problems = markdownLiveBlockProblems(current.content, { deck: isMarkdownSlidesPath(path) });
    problems.push(...await missingEmbeddedPages(path, current.content));
    if (problems.length) reports.push(`${path}:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
  }

  return reports.length ? `The check of your charts, embedded pages and slide settings found problems. Fix them with Edit, then finish again.\n\n${reports.join("\n\n")}` : null;
}

/** How the finish check works, for the end of both skills' instructions. */
export const LIVE_BLOCKS_CHECK = `
## The check when you finish

When you finish a reply, Libera parses every Markdown file you changed. Chart blocks whose settings do not parse, invalid slide-deck settings and embedded HTML pages whose file is missing come back to you: fix them and finish again. The check cannot see the page, so it does not catch Mermaid syntax errors, script errors in an HTML page or overfull slides; the user sees those in the preview.
`;
