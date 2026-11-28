import "./setup.cjs";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { Editor } from "@tiptap/core";
import { createMarkdownExtensions } from "../../src/lib/tiptap-markdown";
import { createMathExtensions } from "../../src/lib/tiptap-math";
import { documentTables } from "../../src/lib/tiptap-table-widths";
import { macroBlockTableColors, tableCellColors } from "../../src/lib/tiptap-table-colors";
import { formatTableColors, parseTableColors, readMacroBlockTableColors, readTableColors, writeMacroBlockTableColors } from "../../src/lib/table-colors";
import { findMacroBlocks, parseMacroDefinitions } from "../../src/lib/markdown-macros";
import { replaceTiptapRangeWithMarkdown } from "../../src/lib/tiptap-editor-actions";
import { prepareMarkdownPreview } from "../../src/lib/markdown-preview";
import { MarkdownRenderer } from "../../src/components/markdown-renderer";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "DOMParser", "MutationObserver", "getComputedStyle"] as const) Object.defineProperty(globalThis, key, { value: key === "getComputedStyle" ? dom.window.getComputedStyle.bind(dom.window) : dom.window[key], configurable: true });
after(() => dom.window.close());

const TABLE = "| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |";
const OTHER = "| x | y |\n| --- | --- |\n| 7 | 8 |";
const RED = "#ef4444", BLUE = "#3b82f6";
const block = (...lines: string[]) => `\`\`\`libera-macro\n${lines.join("\n")}\n\`\`\``;

function mount(content: string, resizableTables = true) {
  return new Editor({ extensions: [...createMarkdownExtensions("Notes/a.md", { resizableTables }), ...createMathExtensions()], content, contentType: "markdown" });
}

const colorsOf = (editor: Editor) => documentTables(editor.state.doc).map(({ node }) => tableCellColors(node));

/** The position of a cell (row, cell index in the row) of a table. */
function cellPos(editor: Editor, tableIndex: number, row: number, cell: number) {
  const { node, pos } = documentTables(editor.state.doc)[tableIndex];
  let at = pos + 1;
  for (let index = 0; index < row; index++) at += node.child(index).nodeSize;
  at += 1;
  for (let index = 0; index < cell; index++) at += node.child(row).child(index).nodeSize;
  return at;
}

/** Color cells as the right-click menu does: a cell selection from `anchor` to `head` (or the one cell). */
function color(editor: Editor, tableIndex: number, anchor: [number, number], head: [number, number] | null, value: string | null) {
  const anchorCell = cellPos(editor, tableIndex, ...anchor);
  const chain = editor.chain();
  (head ? chain.setCellSelection({ anchorCell, headCell: cellPos(editor, tableIndex, ...head) }) : chain.setTextSelection(anchorCell + 2)).setTableCellColor(value).run();
}

function canonical(body: string) {
  const editor = mount(body, false);
  try { return editor.getMarkdown().trim(); } finally { editor.destroy(); }
}

function split(markdown: string): [string | null, string] {
  const first = findMacroBlocks(markdown)[0];
  if (!first) return [null, markdown.trim()];
  return [markdown.slice(first.contentStart, first.contentEnd).replace(/\n$/, ""), (markdown.slice(0, first.start) + markdown.slice(first.end)).trim()];
}

test("table colors are read from the first macro block that has the line", () => {
  const markdown = `${block("\\R = $x$")}\n\n${block(`% !table-colors = [[[null, "${RED}"]], [], [["#ABC"]]]`, "% !table-widths = [[100]]")}\n\n${block(`% !table-colors = [[["${BLUE}"]]]`)}`;
  assert.deepEqual(readTableColors(markdown), [[[null, RED]], [], [["#abc"]]]);
  assert.deepEqual(readTableColors(`% !table-colors = [[["${RED}"]]]`), []);
  assert.deepEqual(readMacroBlockTableColors(`%!table-colors: [[["${RED}"]]]`), [[[RED]]]);
  assert.equal(readMacroBlockTableColors("% !table-widths = [[1]]"), null);
  // Trailing uncolored cells, rows and tables go; anything but #hex is uncolored.
  assert.deepEqual(parseTableColors(`[[["red", "${RED}", null, null], [], [null]], [[]], []]`), [[[null, RED]]]);
  assert.deepEqual(parseTableColors("nope"), []);
  assert.equal(formatTableColors([[[null, RED]], [], [[BLUE]]]), `[[[null, "${RED}"]], [], [["${BLUE}"]]]`);
  // A comment to the macro parser.
  const definitions = parseMacroDefinitions(`\\R = $x$\n% !table-colors = [[["${RED}"]]]\n`);
  assert.equal(definitions.macros.size, 1);
  assert.deepEqual(definitions.errors, []);
});

test("writing the colors line changes only that line, beside the widths line", () => {
  assert.equal(writeMacroBlockTableColors("% !table-widths = [[100]]\n", [[[RED]]]), `% !table-widths = [[100]]\n% !table-colors = [[["${RED}"]]]\n`);
  assert.equal(writeMacroBlockTableColors(`% !table-colors = [[["${RED}"]]]\n\\R = $x$`, [[[null, BLUE]]]), `% !table-colors = [[[null, "${BLUE}"]]]\n\\R = $x$`);
  assert.equal(writeMacroBlockTableColors(`\\R = $x$\n% !table-colors = [[["${RED}"]]]`, []), "\\R = $x$");
});

test("coloring a selection of cells, or one cell, writes the line in the same undo step", () => {
  const body = canonical(`# Notes\n\n${TABLE}`);
  const editor = mount(`# Notes\n\n${TABLE}`);
  try {
    // The whole header row, then one body cell.
    color(editor, 0, [0, 0], [0, 2], BLUE);
    assert.deepEqual(colorsOf(editor), [[[BLUE, BLUE, BLUE], [null, null, null]]]);
    assert.match(editor.getMarkdown(), /^```libera-macro\n% !table-colors = /);
    color(editor, 0, [1, 1], null, RED);
    assert.deepEqual(split(editor.getMarkdown()), [`% !table-colors = [[["${BLUE}", "${BLUE}", "${BLUE}"], [null, "${RED}"]]]`, body]);
    assert.equal(editor.view.dom.querySelectorAll("[data-background-color]").length, 4);
    editor.commands.undo();
    assert.deepEqual(colorsOf(editor), [[[BLUE, BLUE, BLUE], [null, null, null]]]);
    // Clearing every color removes the line and the block written for it.
    color(editor, 0, [0, 0], [0, 2], null);
    assert.deepEqual(split(editor.getMarkdown()), [null, body]);
    editor.commands.undo();
    assert.deepEqual(colorsOf(editor), [[[BLUE, BLUE, BLUE], [null, null, null]]]);
  } finally { editor.destroy(); }
});

test("a document's cells take their colors from the macro block and save unchanged", () => {
  const macros = block("% !table-widths = [[120]]", `% !table-colors = [[], [[null, "${RED}"], ["${BLUE}"]]]`);
  const editor = mount(`${macros}\n\n${TABLE}\n\n${OTHER}`);
  try {
    assert.deepEqual(colorsOf(editor), [[[null, null, null], [null, null, null]], [[null, RED], [BLUE, null]]]);
    assert.deepEqual(split(editor.getMarkdown()), [macros.split("\n").slice(1, -1).join("\n"), canonical(`${TABLE}\n\n${OTHER}`)]);
    assert.deepEqual(macroBlockTableColors(editor.state.doc), [[], [[null, RED], [BLUE]]]);
  } finally { editor.destroy(); }
});

test("colors stay with their cells when rows are added and tables move", () => {
  const editor = mount(`Intro\n\n${OTHER}`);
  try {
    color(editor, 0, [1, 1], null, RED);
    editor.chain().setTextSelection(cellPos(editor, 0, 0, 0) + 2).addRowAfter().run();
    assert.deepEqual(colorsOf(editor), [[[null, null], [null, null], [null, RED]]]);
    assert.equal(split(editor.getMarkdown())[0], `% !table-colors = [[[], [], [null, "${RED}"]]]`);
    // Deleting the only colored row leaves the table uncolored (the entry does not come back).
    editor.chain().setTextSelection(cellPos(editor, 0, 2, 0) + 2).deleteRow().run();
    assert.deepEqual(colorsOf(editor), [[[null, null], [null, null]]]);
    assert.equal(split(editor.getMarkdown())[0], null);
  } finally { editor.destroy(); }
});

test("a table rewritten from Markdown keeps its colors while the tables stay the same", () => {
  const editor = mount(`${block(`% !table-colors = [[[null, "${RED}"]]]`)}\n\n${OTHER}`);
  try {
    const { node, pos } = documentTables(editor.state.doc)[0];
    replaceTiptapRangeWithMarkdown(editor, { from: pos, to: pos + node.nodeSize }, "| x | y |\n| --- | --- |\n| 70 | 80 |");
    assert.deepEqual(colorsOf(editor), [[[null, RED], [null, null]]]);
  } finally { editor.destroy(); }
});

test("merged-cell tables keep their colors in the macro block only", () => {
  const editor = mount(TABLE);
  try {
    color(editor, 0, [0, 0], [0, 1], RED);
    editor.chain().setCellSelection({ anchorCell: cellPos(editor, 0, 0, 0), headCell: cellPos(editor, 0, 0, 1) }).mergeCells().run();
    const markdown = editor.getMarkdown();
    assert.equal(split(markdown)[0], `% !table-colors = [[["${RED}"]]]`);
    assert.match(split(markdown)[1], /^<table/);
    assert.equal(/background/.test(split(markdown)[1]), false);
    const reopened = mount(markdown);
    try { assert.deepEqual(colorsOf(reopened), [[[RED, null], [null, null, null]]]); } finally { reopened.destroy(); }
  } finally { editor.destroy(); }
});

test("without resizable tables (slide decks) cells cannot be colored and the line is left alone", () => {
  const editor = mount(`${block(`% !table-colors = [[["${RED}"]]]`)}\n\n${OTHER}`, false);
  try {
    assert.equal(editor.can().setTableCellColor?.(BLUE) ?? false, false);
    assert.equal(split(editor.getMarkdown())[0], `% !table-colors = [[["${RED}"]]]`);
  } finally { editor.destroy(); }
});

test("the preview colors each cell of its entry, counting HTML tables, and hides the line", () => {
  const content = `${block(`% !table-colors = [[["${BLUE}"]], [["${RED}"]], [[null, "${RED}"], [null, "#ABC"]]]`)}\n\n${TABLE}\n\n<table><tr><td>m</td></tr></table>\n\n${OTHER}`;
  const html = renderToStaticMarkup(createElement(MarkdownRenderer, { content, documentPath: "Notes/a.md" }));
  assert.match(html, new RegExp(`<th[^>]*data-cell-color="${BLUE}"[^>]*style="background-color:color-mix\\(in srgb, ${BLUE} 30%, transparent\\)"[^>]*>a`));
  assert.match(html, new RegExp(`<th[^>]*data-cell-color="${RED}"[^>]*>y<`));
  assert.match(html, /<th(?![^>]*data-cell-color)[^>]*>x</);
  assert.match(html, /data-cell-color="#abc"[^>]*>8</);
  assert.equal((html.match(/data-cell-color/g) ?? []).length, 3);
  assert.equal(html.includes("table-colors"), false, "the macro block stays hidden");
  const tree = structuredClone(prepareMarkdownPreview(content));
  assert.equal(renderToStaticMarkup(createElement(MarkdownRenderer, { content, documentPath: "Notes/a.md", preparedTree: tree })), html);
});
