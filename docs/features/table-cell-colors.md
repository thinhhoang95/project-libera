# Table cell colors

In the Visual (TipTap) editor, right-click a table cell, or a selection of
cells, and pick a swatch under **Cell Color** to color their background
(**No Color** clears it). Markdown tables have no attributes, so the colors
are kept in the note's [macro block](markdown-macros.md) beside the
[column widths](table-column-widths.md), as a magic comment:

````markdown
```libera-macro
% !table-widths = [[120, 240]]
% !table-colors = [[["#3b82f6", "#3b82f6"], [null, "#f59e0b"]], [], [[null, null, "#ef4444"]]]
```
````

- One entry per table, in document order (pipe tables and the HTML tables
  written for merged cells both count); one list per row, header row first;
  one color per cell as the row is written (a merged cell counts once).
- `null` is an uncolored cell. Trailing uncolored cells, rows and tables are
  left out, and the line is removed when nothing is colored.
- Colors are `#hex` (3, 4, 6 or 8 digits). They are drawn as a tint over the
  page (`color-mix(… 30%, transparent)`), so text stays readable in the light
  and dark themes.
- The line is a comment to the macro parser and is hidden wherever macro
  blocks are. Which block holds it, and when a block is added or removed,
  works as for `% !table-widths`.

## Where it is read and written

| Place | Code | Behavior |
| --- | --- | --- |
| Visual editor, loading | `tiptap-markdown.ts` (`LiberaMarkdown`) | Parsed tables get each cell's `backgroundColor` from the entry. |
| Visual editor, editing | `tiptap-table-colors.ts` | Coloring cells, or adding, deleting or moving a table, row or column, rewrites the line in the same undo step. A table replaced whole from Markdown (an AI edit, a paste) keeps its entry while the number of tables stays the same. |
| Visual editor, outside changes | `tiptap-table-colors.ts` | Undo/redo, editing the line, a reload and a collaborator's edit apply the line to the cells without writing it. |
| Right-click menu | `tiptap-editor-actions.tsx` | The swatch grid; the swatch every target cell shares is marked. |
| Preview, PDF export | `table-colors.ts` (`remarkTableColors`), `markdown-renderer.tsx` | Each cell of a pipe table gets a `data-cell-color` and its background. |

Slide decks (`*.slides.md`) count tables per slide, so their cells cannot be colored.

## Limits

- Entries follow position, as for widths: rows or tables added in the
  Source editor shift them until the Visual editor rewrites the line.
- The preview shows merged-cell (HTML) tables as written, so their colors
  appear only in the Visual editor. The LaTeX export does not read colors.
