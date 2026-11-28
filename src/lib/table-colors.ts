import type { JSONContent } from "@tiptap/core";
import type { Root, RootContent } from "mdast";
import type { Plugin } from "unified";
import { findMacroBlocks } from "./markdown-macros";
import { writeMacroBlockMagicLine } from "./table-widths";

// Table cell background colors, kept in the document's macro block
// (docs/features/markdown-macros.md) as a magic comment beside the column
// widths (table-widths.ts):
//
//   ```libera-macro
//   % !table-widths = [[120, 240]]
//   % !table-colors = [[["#3b82f6", "#3b82f6"], [null, "#f59e0b"]], [], [[null, null, "#ef4444"]]]
//   ```
//
// One entry per table in document order (pipe tables and the HTML tables
// written for merged cells alike), one list per row, one color per cell of
// the row as it is written (a merged cell counts once); null leaves a cell
// uncolored. Trailing uncolored cells, rows and tables are left out. Colors
// are `#hex`; the editor and the preview lay them over the theme as a tint
// (tableCellBackground), so text stays readable in light and dark themes.
// Markdown tables have no attributes, so the colors live beside them: the
// Visual editor writes this line as cells are colored (tiptap-table-colors.ts)
// and reads it back when the document is parsed; the preview colors each
// table's cells (remarkTableColors). The first macro block with the line
// holds it.

/** A cell's color, or null for an uncolored cell. */
export type TableCellColor = string | null;
/** Per table, per row, per cell. */
export type TableColors = TableCellColor[][][];

/** The magic comment, with its value in group 1. */
const COLORS_LINE = /^[ \t]*%[ \t]*!table-colors\b[ \t]*[=:]?[ \t]*(.*)$/m;
/** Cheap test for a document that may hold the line. */
const COLORS_MARK = "!table-colors";

/** A cell color as stored: lowercase `#hex` (3, 4, 6 or 8 digits), else null. */
export function tableCellColor(value: unknown): TableCellColor {
  if (typeof value !== "string") return null;
  const color = value.trim().toLowerCase();
  return /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.test(color) ? color : null;
}

/** How much of the color the cell shows over the page: a tint, readable in both themes. */
const TINT_PERCENT = 30;

/** The CSS background a colored cell gets, in the editor and the preview alike. */
export const tableCellBackground = (color: string) => `color-mix(in srgb, ${color} ${TINT_PERCENT}%, transparent)`;

function trimTrailing<T>(items: T[], empty: (item: T) => boolean) {
  while (items.length && empty(items.at(-1)!)) items.pop();
  return items;
}

/** One table's rows of colors, with trailing uncolored cells and rows dropped. */
export function normalizeTableRows(rows: ReadonlyArray<unknown>): TableCellColor[][] {
  return trimTrailing(rows.map((row) => trimTrailing(Array.isArray(row) ? row.map(tableCellColor) : [], (color) => color === null)), (row) => !row.length);
}

/** Colors with trailing uncolored cells, rows and tables dropped; [] when nothing is set. */
export function normalizeTableColors(colors: ReadonlyArray<unknown>): TableColors {
  return trimTrailing(colors.map((table) => Array.isArray(table) ? normalizeTableRows(table) : []), (table) => !table.length);
}

/** Parse a `table-colors` value; [] when it is missing or unreadable. */
export function parseTableColors(value: string | null | undefined): TableColors {
  const text = value?.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? normalizeTableColors(parsed) : [];
  } catch {
    return [];
  }
}

/** The value as written: `[[["#3b82f6", null]], [], [[null, "#ef4444"]]]`. */
export function formatTableColors(colors: TableColors) {
  const cell = (color: TableCellColor) => color === null ? "null" : JSON.stringify(color);
  return `[${colors.map((table) => `[${table.map((row) => `[${row.map(cell).join(", ")}]`).join(", ")}]`).join(", ")}]`;
}

export const sameTableColors = (a: TableColors, b: TableColors) => formatTableColors(a) === formatTableColors(b);

/** The line a macro block holds the colors in. */
export const tableColorsLine = (colors: TableColors) => `% !table-colors = ${formatTableColors(normalizeTableColors(colors))}`;

/** Whether one macro block's text holds the colors line. */
export const hasTableColorsLine = (text: string) => text.includes(COLORS_MARK) && COLORS_LINE.test(text);

/** Colors from one macro block's text; null when it has no `% !table-colors` line. */
export function readMacroBlockTableColors(text: string): TableColors | null {
  const match = text.includes(COLORS_MARK) ? COLORS_LINE.exec(text) : null;
  return match ? parseTableColors(match[1]) : null;
}

/** One macro block's text with its colors line set (replaced, added last, or removed when no cell is colored). */
export function writeMacroBlockTableColors(text: string, colors: TableColors): string {
  const normalized = normalizeTableColors(colors);
  return writeMacroBlockMagicLine(text, COLORS_LINE, COLORS_MARK, normalized.length ? tableColorsLine(normalized) : null);
}

/** The document's table colors, from the first macro block that has the line ([] without one). */
export function readTableColors(markdown: string | null | undefined): TableColors {
  if (!markdown?.includes(COLORS_MARK)) return [];
  for (const block of findMacroBlocks(markdown)) {
    const colors = readMacroBlockTableColors(markdown.slice(block.contentStart, block.contentEnd));
    if (colors) return colors;
  }
  return [];
}

const isCell = (node: JSONContent) => node.type === "tableCell" || node.type === "tableHeader";

function withTableColors(table: JSONContent, rows: TableCellColor[][]): JSONContent {
  return {
    ...table,
    content: table.content?.map((row, rowIndex) => {
      let cellIndex = 0;
      return { ...row, content: row.content?.map((cell) => isCell(cell) ? { ...cell, attrs: { ...cell.attrs, backgroundColor: rows[rowIndex]?.[cellIndex++] ?? null } } : cell) };
    }),
  };
}

/**
 * Give the tables of a parsed TipTap document (JSON) the cell colors its
 * macro block names. Tables are counted in document order, as the editor
 * counts them when it writes the line.
 */
export function applyTableColorsToJson(doc: JSONContent, colors: TableColors): JSONContent {
  if (!colors.length) return doc;
  let index = 0;
  const visit = (node: JSONContent): JSONContent => {
    if (node.type === "table") {
      const own = colors[index++];
      return own?.length ? withTableColors(node, own) : node;
    }
    return node.content ? { ...node, content: node.content.map(visit) } : node;
  };
  return visit(doc);
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/** The attribute a preview cell carries its color in. */
export const TABLE_CELL_COLOR_ATTRIBUTE = "data-cell-color";

type MdNode = Root | RootContent;

/** Whether an HTML block is a table, as the Visual editor writes a table with merged cells. */
const isHtmlTable = (node: MdNode) => node.type === "html" && /^\s*<table[\s>]/i.test(node.value);

function markCells(tree: Root, source: string | null) {
  const colors = readTableColors(source);
  if (!colors.length) return;
  let index = 0;
  const visit = (node: MdNode) => {
    // Counted, as the editor counts them; the preview shows such a table as written.
    if (isHtmlTable(node)) { index++; return; }
    if (node.type === "table") {
      const own = colors[index++];
      node.children.forEach((row, rowIndex) => row.children.forEach((cell, cellIndex) => {
        const color = own?.[rowIndex]?.[cellIndex];
        if (color) cell.data = { ...cell.data, hProperties: { ...cell.data?.hProperties, dataCellColor: color } };
      }));
      return;
    }
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(tree);
}

/**
 * Give each table cell of the preview the color the macro block names for
 * it, as a `data-cell-color` attribute the renderer turns into a background.
 * Use after remark-parse and remarkMarkdownMacros, so the source is at hand
 * as written (macro blocks included); otherwise it is read from the file.
 */
export const remarkTableColors: Plugin<[], Root> = function () {
  const parse = this.parser;
  if (parse) {
    this.parser = (document, file) => {
      const tree = parse(document, file) as Root;
      markCells(tree, String(document));
      return tree;
    };
    return;
  }
  return (tree, file) => markCells(tree, typeof file.value === "string" ? file.value : null);
};
