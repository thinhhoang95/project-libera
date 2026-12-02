import "./setup.cjs";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { latexLanguageSupport } from "../../src/lib/latex/codemirror/latex-language";
import { latexVisualMode, latexVisualState } from "../../src/lib/latex/codemirror/visual";
import { setMacroSources, setNumbering, visualDefinitions, type MacroSource } from "../../src/lib/latex/codemirror/visual/model";
import { buildPendingEffect, CHUNK, structuralField } from "../../src/lib/latex/codemirror/visual/structural";
import { refreshVisualWidgets } from "../../src/lib/latex/codemirror/visual/widgets";
import { gnuplotBlocks } from "../../src/lib/latex/codemirror/visual/gnuplot";
import { isInLatexComment } from "../../src/lib/latex/macros/definitions";
import { computeLatexNumbering } from "../../src/lib/latex/macros/numbering";

/* Audit round 11, floats, tables, figures and generated picture files (arXiv 2611.*). Every widget these draw shows its source when clicked. */

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const key of ["window", "Window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "DocumentFragment", "HTMLTableCellElement", "DOMParser"] as const) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
for (const key of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const) Object.defineProperty(globalThis, key, { value: (dom.window[key] as (...args: never[]) => unknown).bind(dom.window), configurable: true });
after(() => dom.window.close());

function visualState(doc: string, anchor: number, sources: MacroSource[]) {
  let state = EditorState.create({ doc, selection: { anchor }, extensions: [latexLanguageSupport("main.tex", "tree"), latexVisualState(), latexVisualMode({ documentPath: "nb/main.tex" })] });
  ensureSyntaxTree(state, doc.length, 5000);
  // The finished tree is only in the parse context until a transaction goes through: `syntaxTree(state)` (what numbering and the builds read) is the
  // short one the first 20 ms of parsing made, on a busy machine. Run an empty one so the state carries the whole tree.
  state = state.update({}).state;
  if (sources.length) state = state.update({ effects: setMacroSources.of(sources) }).state;
  for (let guard = 0; state.field(structuralField).pending.length && guard < 200; guard++) {
    const next = state.field(structuralField).pending[0];
    state = state.update({ effects: buildPendingEffect.of({ from: next.from, to: Math.min(next.to, next.from + CHUNK) }) }).state;
  }
  return state;
}

/** A mounted Visual mode for `doc`, numbered as the app numbers it, the caret at `anchor` (the start by default). */
function mount(doc: string, anchor = 0, sources: MacroSource[] = []) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ state: visualState(doc, anchor, sources), parent });
  assert.equal(syntaxTree(view.state).length, doc.length, "the view starts from the whole parse tree");
  const numbering = computeLatexNumbering(syntaxTree(view.state), (from, to) => view.state.doc.sliceString(from, to), visualDefinitions(view.state));
  view.dispatch({ effects: setNumbering.of(numbering) });
  refreshVisualWidgets(view);
  return { view, numbering, done: () => { view.destroy(); parent.remove(); } };
}

const text = (view: EditorView) => view.contentDOM.textContent ?? "";
const click = (node: Element) => node.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));

/** The commands of the document that nothing drawn covers: what the view still shows as source (the audit's "left"). */
function left(view: EditorView) {
  const doc = view.state.doc.toString();
  const shown = view.state.field(structuralField).shown;
  const covered = (pos: number) => {
    let inside = false;
    shown.between(pos, pos + 1, (from, to, decoration) => { if (decoration.point && from <= pos && to > pos) { inside = true; return false; } });
    return inside;
  };
  const found: string[] = [];
  for (const match of doc.matchAll(/\\(?:begin\s*\{([^}]*)\}|([a-zA-Z@]+))/g)) {
    const pos = match.index!;
    if ((pos > 0 && doc[pos - 1] === "\\") || isInLatexComment(doc, pos) || covered(pos)) continue;
    found.push(match[1] !== undefined ? `begin{${match[1]}}` : match[2]);
  }
  return found;
}

const inDoc = (source: string, preamble = "") => `\\documentclass{article}\n${preamble}\\begin{document}\n${source}\n\\end{document}\n`;
const lines = (view: EditorView) => [...view.contentDOM.querySelectorAll(".cm-line")].map((line) => (line.textContent ?? "").replace(/[​⁣]/g, "").replace(/\s+/g, " ").trim()).filter((line) => line && !/^(?:\\?documentclass|\\?begin\s*document|\\?end\s*document|\\end\{document\})/.test(line));
/** A mounted document body: its drawn lines and the commands still shown as source (the caret is at the start). */
function body(source: string, preamble = "") {
  const { view, done } = mount(inDoc(source, preamble));
  return { view, lines: lines(view), left: left(view).filter((name) => name !== "end"), done };
}

/** The drawn float's widget: a click selects its whole source and Alt-click shows it, as for every float. */
function sourceOnClick(view: EditorView, selector: string, begin: string, end: string) {
  const source = view.state.doc.toString();
  const from = source.indexOf(begin);
  const to = source.indexOf(end) + end.length;
  const widget = view.contentDOM.querySelector(selector);
  assert.ok(widget, view.contentDOM.innerHTML);
  click(widget);
  assert.deepEqual([view.state.selection.main.from, view.state.selection.main.to], [from, to]);
  widget.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, altKey: true }));
  assert.match(text(view), new RegExp(begin.replace(/[\\{}*[\]]/g, "\\$&")));
}

test("a deluxetable with `\\tabcolsep=3pt`, `\\startlongtable` and one `\\colhead` per line is drawn, the assignment and the long-table switch drawing nothing (astro-ph.CO 2611.40383)", () => {
  const source = String.raw`\startlongtable
\begin{deluxetable*}{llrr}
\tabletypesize{\scriptsize}
\tablewidth{0pt}
\tabcolsep=3pt
\tablecaption{Summary of LGA Measurements \label{prob_summary}}
\tablehead{
\colhead{Configuration} &
\colhead{Simulation} &
\colhead{Sample} &
\colhead{Valid} \\
\colhead{} &
\colhead{} &
\colhead{Size} &
\colhead{Sample}
}
\startdata
$1\mathrm{mid}$ & Uchuu & $39682 \pm 266$ & $30726 \pm 214$ \\
$1\mathrm{mid}$ & Uchuu & $39682 \pm 266$ & $30726 \pm 214$ \\
\enddata
\tablecomments{Eight realizations.}
\end{deluxetable*}`;
  const doc = body(source, "\\usepackage{aastex701}\n");
  assert.deepEqual(doc.left, []);
  const shown = doc.view.contentDOM.querySelector(".cm-vis-figure")?.textContent ?? "";
  assert.match(shown, /Table 1: Summary of LGA Measurements/);
  assert.match(shown, /Configuration/);
  assert.match(shown, /Eight realizations/);
  assert.doesNotMatch(shown, /tabcolsep|colhead|tablehead/);
  sourceOnClick(doc.view, ".cm-vis-figure", "\\begin{deluxetable*}", "\\end{deluxetable*}");
  doc.done();
});

test("a splitdeluxetable* with its `B` column marker, `\\rotate` and `\\movetabledown=1 in` is drawn as one wide table (astro-ph.HE 2611.40357)", () => {
  const source = String.raw`\movetabledown=1 in
\begin{splitdeluxetable*}{lcBlc}
\rotate
\tabletypesize{\footnotesize}
\setlength{\tabcolsep}{3pt}
\tablecaption{Twelve source excerpt. \label{tab:excerpt}}
\tablehead{
\colhead{Name} & \colhead{Energy} & \colhead{Name} & \colhead{$\theta$} \\
\colhead{} & \colhead{Bands} & \colhead{} & \multicolumn{1}{c}{(arcmin)}
}
\startdata
CXO~J173836$-$281344 & soft+broad & CXO~J173836.6$-$281344.1 & 2.65 \\
CXO~J174024$-$285652 & broad & CXO~J174024.0$-$285652.0 & 5.33 \\
\enddata
\end{splitdeluxetable*}

See Table~\ref{tab:excerpt}.`;
  const doc = body(source, "\\usepackage{aastex701}\n");
  assert.deepEqual(doc.left, []);
  const table = doc.view.contentDOM.querySelector(".cm-vis-figure");
  assert.ok(table, doc.view.contentDOM.innerHTML);
  const shown = table.textContent ?? "";
  assert.match(shown, /Table 1: Twelve source excerpt/);
  assert.match(shown, /CXO.J174024/);
  assert.doesNotMatch(shown, /movetabledown|splitdeluxetable|\bB\b/);
  // Its caption number is the reference's.
  assert.match(text(doc.view), /See Table\s*1/);
  sourceOnClick(doc.view, ".cm-vis-figure", "\\begin{splitdeluxetable*}", "\\end{splitdeluxetable*}");
  doc.done();
});

test("a deluxetable with a command it does not read stays source", () => {
  const source = String.raw`\begin{deluxetable}{ll}
\tablecaption{Odd.}
\unknownsetting{x}
\startdata
a & b \\
\enddata
\end{deluxetable}`;
  const doc = body(source, "\\usepackage{aastex701}\n");
  assert.equal(doc.view.contentDOM.querySelector(".cm-vis-figure"), null);
  assert.match(text(doc.view), /\\unknownsetting/);
  doc.done();
});

const GNUPLOT = String.raw`% GNUPLOT: LaTeX picture with Postscript
\begingroup
  \makeatletter
  \providecommand\color[2][]{%
    \GenericError{(gnuplot) \space\space\space\@spaces}{%
      Package color not loaded in conjunction with
    }{See the gnuplot documentation for explanation.%
    }{Either use 'blacktext' in gnuplot or load the package
      color.sty in LaTeX.}%
    \renewcommand\color[2][]{}%
  }%
  \let\gplgaddtomacro\g@addto@macro
  \gdef\gplbacktext{}%
  \gdef\gplfronttext{}%
  \makeatother
  \ifGPblacktext
    \def\colorrgb#1{}%
  \else
    \expandafter\def\csname LT0\endcsname{\color[rgb]{1,0,0}}%
  \fi
    \setlength{\unitlength}{0.0500bp}%
\begin{picture}(7200.00,5040.00)%
    \gplgaddtomacro\gplbacktext{%
      \csname LTb\endcsname%%
      \put(682,961){\makebox(0,0)[r]{\strut{}$-2$}}%
      \put(682,1476){\makebox(0,0)[r]{\strut{}$0$}}%
    }%
    \gplgaddtomacro\gplfronttext{%
      \put(209,2761){\rotatebox{-270.00}{\makebox(0,0){\strut{}\Huge{$\Re(\lambda_j)$}}}}%
    }%
    \gplbacktext
    \put(0,0){\includegraphics[width={360.00bp},height={252.00bp}]{Figs/Fig1.eps}}%
    \gplfronttext
  \end{picture}%
\endgroup`;

test("a gnuplot epslatex picture file is one unit of source: no command or tick-label formula in it is drawn on its own, and it stays editable (cond-mat.supr-con 2611.31531)", () => {
  const { view, done } = mount(GNUPLOT + "\n");
  const blocks = gnuplotBlocks(view.state.doc);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].from, 0, "the comment line gnuplot writes first is part of it");
  assert.equal(blocks[0].to, GNUPLOT.length);
  // Nothing is drawn over it: no formula widget, no folded line.
  assert.equal(view.contentDOM.querySelectorAll(".katex, .cm-vis-figure").length, 0);
  assert.match(text(view), /\\put\(682,961\)/);
  assert.match(text(view), /\\expandafter\\def\\csname LT0/);
  // It is source, so a caret in it and typing work.
  const at = GNUPLOT.indexOf("$-2$") + 1;
  view.dispatch({ selection: { anchor: at } });
  view.dispatch({ changes: { from: at, insert: "1" } });
  assert.match(view.state.doc.toString(), /\$1-2\$/);
  done();
});

test("a `\\begingroup â€¦ \\endgroup` that is not gnuplot's picture is not taken for one, and the gnuplot block ends at its own `\\endgroup` (cond-mat.supr-con 2611.31531)", () => {
  const doc = EditorState.create({ doc: `\\begingroup\n\\small\n\\endgroup\n\n${GNUPLOT}\n\nAfter $x$.\n` }).doc;
  const blocks = gnuplotBlocks(doc);
  assert.equal(blocks.length, 1);
  assert.equal(doc.sliceString(blocks[0].from, blocks[0].from + 9), "% GNUPLOT");
  assert.ok(doc.sliceString(blocks[0].to).startsWith("\n\nAfter"));
  assert.equal(gnuplotBlocks(EditorState.create({ doc: "\\begingroup\n\\small\n\\endgroup\n" }).doc).length, 0);
});

test("a nomenclature box draws its heading and entries as two columns under the group titles the document's `\\nomgroup` gives, and shows its source when clicked (physics.flu-dyn 2611.38470)", () => {
  const pre = String.raw`\usepackage{nomencl}
\makenomenclature
\renewcommand{\nomgroup}[1]{%
  \vspace{1em}%
  \ifstrequal{#1}{A}{\item[\textbf{Latin letters}]}{%
    \ifstrequal{#1}{B}{\item[\textbf{Greek letters}]}{}%
  }%
}
`;
  const source = String.raw`\begin{nomenclbox*}[!t]
\begin{adjustbox}{max totalheight=0.85\textheight, max width=\textwidth}
\fbox{\begin{minipage}{0.97\textwidth}
\vspace{4pt}

\nomenclature[A]{$A$}{Area (\si{\meter\squared})}
\nomenclature[B]{$\lambda$}{Oxygen limiter factor ($-$)}
\nomenclature[A]{$\dot{D}_{\mathrm{O_2}}$}{Oxygen demand rate (kg$\cdot$m$^{-3}\cdot$s$^{-1}$)}
\nomenclature[A]{$F$}{View factor ($-$)}

{\footnotesize
\setlength{\parskip}{0pt}
\printnomenclature

}

\vspace{4pt}
\end{minipage}}
\end{adjustbox}
\end{nomenclbox*}`;
  const doc = body(source, pre);
  const box = doc.view.contentDOM.querySelector(".cm-vis-figure");
  assert.ok(box, doc.view.contentDOM.innerHTML);
  const shown = box.textContent ?? "";
  assert.match(shown, /Nomenclature/);
  assert.match(shown, /Latin letters/);
  assert.match(shown, /Greek letters/);
  assert.match(shown, /Area/);
  assert.ok(shown.indexOf("Latin letters") < shown.indexOf("Greek letters"));
  // Entries sort as makeindex sorts them: `\dot{D}â€¦` (a mark first) before `A`, before `F`.
  assert.ok(shown.indexOf("Oxygen demand rate") < shown.indexOf("Area") && shown.indexOf("Area") < shown.indexOf("View factor"), shown);
  assert.ok(box.querySelectorAll(".katex").length >= 4);
  assert.doesNotMatch(shown, /\\[a-zA-Z]{2,}|nomenclature/);
  assert.deepEqual(doc.left, []);
  sourceOnClick(doc.view, ".cm-vis-figure", "\\begin{nomenclbox*}", "\\end{nomenclbox*}");
  doc.done();
});

test("a nomenclature box with anything else in it stays source; `\\printcredits` with no `\\credit` in the document prints nothing, with one stays source (physics.flu-dyn 2611.38470)", () => {
  const odd = body(String.raw`\begin{nomenclbox*}
\includegraphics{x}
\nomenclature{$A$}{Area}
\printnomenclature
\end{nomenclbox*}`);
  assert.equal(odd.view.contentDOM.querySelector(".cm-vis-figure"), null);
  assert.match(text(odd.view), /\\nomenclature/);
  odd.done();
  const none = body("Text.\n\n\\printcredits\n\nMore.");
  assert.doesNotMatch(text(none.view), /printcredits/);
  none.done();
  const some = body("\\credit{Conceptualization}\n\n\\printcredits\n");
  assert.match(text(some.view), /printcredits/);
  some.done();
});

test("`\\suppressfloats[t]` after a starred heading on the same line draws nothing, and the figure after the `\\theHâ€¦` renewals is numbered S1 (physics.bio-ph 2611.26182)", () => {
  const source = String.raw`\setcounter{figure}{0}
\renewcommand{\thefigure}{S\arabic{figure}}
\section*{Supplementary material}\suppressfloats[t]\renewcommand{\theHfigure}{S\arabic{figure}}\renewcommand{\theHtable}{S\arabic{table}}
\label{sec:supplement}

Figure~\ref{fig:s} shows it.

\begin{figure}[p]
\includegraphics[width=\linewidth]{s.png}
\caption{Supplementary.}\label{fig:s}
\end{figure}`;
  const doc = body(source);
  assert.deepEqual(doc.left, []);
  assert.doesNotMatch(text(doc.view), /suppressfloats|theHfigure/);
  assert.match(doc.view.contentDOM.querySelector(".cm-vis-caption-label")?.textContent ?? "", /Figure S1/);
  // The line reads again at the caret.
  const at = doc.view.state.doc.toString().indexOf("\\suppressfloats");
  doc.view.dispatch({ selection: { anchor: at + 2 } });
  assert.match(text(doc.view), /\\suppressfloats\[t\]/);
  doc.done();
});
