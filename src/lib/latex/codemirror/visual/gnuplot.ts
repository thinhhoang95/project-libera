import type { Text } from "@codemirror/state";

/** A generated gnuplot picture: where it starts and ends in the document. */
export type GnuplotBlock = { from: number; to: number };

const blocksByDoc = new WeakMap<Text, GnuplotBlock[]>();

/**
 * The pictures gnuplot's `epslatex` terminal writes (`set terminal epslatex`, cond-mat.supr-con 2611.31531's
 * `Figs/Fig1.tex`): `% GNUPLOT: LaTeX picture with Postscript`, `\begingroup`, a prelude of `\providecommand`, `\expandafter\def\csname LT0\endcsname`
 * and `\gplgaddtomacro`, the `picture` with a `\put(682,961){\makebox(0,0)[r]{\strut{}$-2$}}` for every tick label, and `\endgroup`.
 * Machine-written, like a TikZ picture: one unit of source, none of its commands or formulas drawn on their own.
 * The block runs from the `\begingroup` before the `\let\gplgaddtomacro` (and the comment line above it) to the `\endgroup`
 * after the picture; one that is not complete (no `\begingroup`, no `\end{picture}`, no `\endgroup`) is not one.
 * Found once per version of the document.
 */
export function gnuplotBlocks(doc: Text): GnuplotBlock[] {
  const known = blocksByDoc.get(doc);
  if (known) return known;
  const blocks: GnuplotBlock[] = [];
  const text = doc.toString();
  if (text.includes("gplgaddtomacro")) {
    let at = 0;
    for (;;) {
      const marker = text.indexOf("\\let\\gplgaddtomacro", at);
      if (marker < 0) break;
      const open = text.lastIndexOf("\\begingroup", marker);
      const picture = text.indexOf("\\end{picture}", marker);
      const close = picture < 0 ? -1 : text.indexOf("\\endgroup", picture);
      at = marker + 1;
      // The prelude holds nothing but this block's own lines: no other `\endgroup` between the `\begingroup` and the marker.
      if (open < 0 || close < 0 || text.slice(open, marker).includes("\\endgroup") || (blocks.length && open < blocks[blocks.length - 1].to)) continue;
      let from = open;
      // The comment line gnuplot writes first.
      const base = Math.max(0, open - 300);
      const comment = /(?:^|\n)([ \t]*%[^\n]*GNUPLOT[^\n]*)\r?\n[ \t]*$/.exec(text.slice(base, open));
      if (comment) from = base + comment.index + (comment[0].startsWith("\n") ? 1 : 0);
      const to = close + "\\endgroup".length;
      blocks.push({ from, to });
      at = to;
    }
  }
  blocksByDoc.set(doc, blocks);
  return blocks;
}
