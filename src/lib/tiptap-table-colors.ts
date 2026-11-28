import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { TIPTAP_BRIDGE_META } from "./collab/bindings/tiptap-ytext";
import { MACRO_BLOCK_LANGUAGE } from "./markdown-macros";
import { textChange } from "./references/document-style";
import { FRONT_MATTER_NODE_NAME } from "./tiptap-front-matter";
import {
  hasTableColorsLine, normalizeTableColors, normalizeTableRows, readMacroBlockTableColors, sameTableColors, tableCellBackground,
  tableCellColor, tableColorsLine, writeMacroBlockTableColors, type TableCellColor, type TableColors,
} from "./table-colors";
import { documentParts, transactionsMayAffectTableWidths } from "./tiptap-table-widths";

// Keeps the Visual editor's table cell colors and the document's
// `% !table-colors` line in its ```libera-macro block (table-colors.ts) in
// step, the way tiptap-table-widths.ts does for column widths.
//
// Coloring cells (the right-click menu's color grid, setTableCellColor) sets
// the cells' `backgroundColor`; this plugin then writes every table's colors
// to the macro block in the same undo step, so they reach the Markdown file.
// Inserting, deleting or moving a table, a row or a column rewrites the line
// the same way, so each color stays with its cell.
//
// The other way round, a change that brings a new line (an undo, the line
// edited in the macro block, a collaborator's edit, a reload from the Source
// editor) is applied to the cells, and is never answered by writing the line.

export const tiptapTableColorsKey = new PluginKey("liberaTableColors");

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    liberaTableColors: {
      /** Color the selected cells (every cell of a cell selection, else the cell holding the cursor); null clears them. */
      setTableCellColor: (color: string | null) => ReturnType;
    };
  }
}

type Positioned = { node: ProseMirrorNode; pos: number };

/** A table's cell colors, row by row, in the order the cells are written. */
export function tableCellColors(table: ProseMirrorNode): TableCellColor[][] {
  const rows: TableCellColor[][] = [];
  table.forEach((row) => {
    const cells: TableCellColor[] = [];
    row.forEach((cell) => { cells.push(tableCellColor(cell.attrs.backgroundColor)); });
    rows.push(cells);
  });
  return rows;
}

/** The colors the document's macro blocks name: the first block with the line ([] without one). */
function statedColors(macroBlocks: Positioned[]): TableColors {
  for (const { node } of macroBlocks) {
    const colors = readMacroBlockTableColors(node.textContent);
    if (colors) return colors;
  }
  return [];
}

export const macroBlockTableColors = (doc: ProseMirrorNode) => statedColors(documentParts(doc).macroBlocks);

/** Give one table's cells their colors (positions stay valid: only attributes change). */
function setTableColors(tr: Transaction, { node, pos }: Positioned, rows: TableCellColor[][]) {
  node.forEach((row, rowOffset, rowIndex) => {
    row.forEach((cell, cellOffset, cellIndex) => {
      const color = rows[rowIndex]?.[cellIndex] ?? null;
      if (tableCellColor(cell.attrs.backgroundColor) !== color) tr.setNodeAttribute(pos + 1 + rowOffset + 1 + cellOffset, "backgroundColor", color);
    });
  });
}

function applyColors(tr: Transaction, tables: Positioned[], colors: TableColors) {
  tables.forEach((table, index) => setTableColors(tr, table, colors[index] ?? []));
}

/**
 * Set the `% !table-colors` line: in the macro block that has it, else the
 * first macro block, else a new block at the top (after any front matter).
 * A block left empty by removing the line goes too.
 */
function writeColors(tr: Transaction, colors: TableColors) {
  const { doc } = tr;
  const { schema } = doc.type;
  const { macroBlocks } = documentParts(doc);
  const holder = macroBlocks.find(({ node }) => hasTableColorsLine(node.textContent)) ?? macroBlocks[0];
  if (holder) {
    const text = holder.node.textContent;
    // The line as the user wrote it stays while it says the same.
    if (sameTableColors(readMacroBlockTableColors(text) ?? [], colors)) return;
    const next = writeMacroBlockTableColors(text, colors);
    if (!next.trim()) { tr.delete(holder.pos, holder.pos + holder.node.nodeSize); return; }
    const change = textChange(text, next);
    const start = holder.pos + 1;
    if (change.insert) tr.insertText(change.insert, start + change.from, start + change.to);
    else tr.delete(start + change.from, start + change.to);
    return;
  }
  const codeBlock = schema.nodes.codeBlock;
  if (!colors.length || !codeBlock) return;
  const at = doc.firstChild?.type.name === FRONT_MATTER_NODE_NAME ? doc.firstChild.nodeSize : 0;
  tr.insert(at, codeBlock.create({ language: MACRO_BLOCK_LANGUAGE }, schema.text(tableColorsLine(colors))));
}

/** Whether an entry's rows fit a table (no more rows, no more cells in a row). */
const entryFits = (entry: TableCellColor[][], table: ProseMirrorNode) =>
  entry.length <= table.childCount && entry.every((row, index) => row.length <= table.child(index).childCount);

/** The ranges the transactions inserted, in the final document's positions. */
function insertedRanges(transactions: readonly Transaction[]) {
  const ranges: Array<[number, number]> = [];
  transactions.forEach((transaction, index) => {
    transaction.steps.forEach((step, stepIndex) => {
      const rest = transaction.mapping.slice(stepIndex + 1);
      step.getMap().forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        if (newEnd <= newStart) return;
        let from = rest.map(newStart, 1), to = rest.map(newEnd, -1);
        for (const later of transactions.slice(index + 1)) { from = later.mapping.map(from, 1); to = later.mapping.map(to, -1); }
        if (to > from) ranges.push([from, to]);
      });
    });
  });
  return ranges;
}

const isExternal = (tr: Transaction) => !!tr.getMeta(TIPTAP_BRIDGE_META) || !!tr.getMeta("history$")
  || tr.getMeta("preventUpdate") === true || !!tr.getMeta(tiptapTableColorsKey);

/** The transaction that brings the cells and the colors line back in step, or null when they are. */
export function syncTableColors(transactions: readonly Transaction[], oldState: EditorState, newState: EditorState): Transaction | null {
  const { tables, macroBlocks } = documentParts(newState.doc);
  const stated = statedColors(macroBlocks);
  const tr = newState.tr.setMeta(tiptapTableColorsKey, true);
  const old = documentParts(oldState.doc);
  if (transactions.some(isExternal) || !sameTableColors(statedColors(old.macroBlocks), stated)) {
    // A new line: it decides.
    applyColors(tr, tables, stated);
    return tr.docChanged ? tr.setMeta("addToHistory", false) : null;
  }
  // The user's edit: the cells decide. A table parsed afresh (an AI rewrite,
  // a pasted replacement: inserted whole) has no colors; while the number of
  // tables holds, it keeps those of its entry. A table edited in place
  // (cells cleared, its only colored row deleted) is always the cells' say.
  const sameCount = old.tables.length === tables.length;
  const inserted = sameCount ? insertedRanges(transactions) : [];
  const colors = normalizeTableColors(tables.map((table, index) => {
    const own = normalizeTableRows(tableCellColors(table.node));
    const entry = stated[index];
    const fresh = inserted.some(([from, to]) => from <= table.pos && table.pos + table.node.nodeSize <= to);
    return fresh && entry?.length && !own.length && entryFits(entry, table.node) ? entry : own;
  }));
  applyColors(tr, tables, colors);
  writeColors(tr, colors);
  return tr.docChanged ? tr : null;
}

/** Whether the editor can color table cells (the extension is loaded). */
export const canColorTableCells = (editor: { extensionManager: { extensions: ReadonlyArray<{ name: string }> } }) =>
  editor.extensionManager.extensions.some((extension) => extension.name === "liberaTableColors");

/**
 * The Visual editor's table cell colors: the cells' `backgroundColor`
 * attribute, the setTableCellColor command and the link to the macro block
 * (see the header). Not for slide decks, whose slides each count their
 * tables from the first.
 */
export const TiptapTableColors = Extension.create({
  name: "liberaTableColors",
  addGlobalAttributes() {
    return [{
      types: ["tableCell", "tableHeader"],
      attributes: {
        backgroundColor: {
          default: null,
          // Only Libera's own attribute: a page pasted from elsewhere brings no colors.
          parseHTML: (element: HTMLElement) => tableCellColor(element.getAttribute("data-background-color")),
          renderHTML: (attrs: Record<string, unknown>) => {
            const color = tableCellColor(attrs.backgroundColor);
            return color ? { "data-background-color": color, style: `background-color: ${tableCellBackground(color)}` } : {};
          },
        },
      },
    }];
  },
  addCommands() {
    return {
      setTableCellColor: (color) => ({ state, tr, dispatch }) => {
        const value = tableCellColor(color);
        const cells: number[] = [];
        if (state.selection instanceof CellSelection) state.selection.forEachCell((_cell, pos) => { cells.push(pos); });
        else {
          const { $from } = state.selection;
          for (let depth = $from.depth; depth > 0; depth--) {
            const role = $from.node(depth).type.spec.tableRole;
            if (role === "cell" || role === "header_cell") { cells.push($from.before(depth)); break; }
          }
        }
        if (!cells.length) return false;
        if (dispatch) {
          for (const pos of cells) if (tableCellColor(tr.doc.nodeAt(pos)?.attrs.backgroundColor) !== value) tr.setNodeAttribute(pos, "backgroundColor", value);
        }
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    return [new Plugin({
      key: tiptapTableColorsKey,
      appendTransaction(transactions, oldState, newState) {
        if (!transactions.some((tr) => tr.docChanged) || !transactionsMayAffectTableWidths(transactions)) return null;
        return syncTableColors(transactions, oldState, newState);
      },
    })];
  },
});
