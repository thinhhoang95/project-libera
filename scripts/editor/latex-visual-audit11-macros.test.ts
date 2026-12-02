import "./setup.cjs";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import katex from "katex";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { collectMacroSources } from "../../src/components/libera/latex/latex-dependencies";
import { latexLanguageSupport } from "../../src/lib/latex/codemirror/latex-language";
import { latexVisualMode, latexVisualState } from "../../src/lib/latex/codemirror/visual";
import { forKatex, KATEX_MACROS } from "../../src/lib/latex/codemirror/visual/math-render";
import { setMacroSources, setNumbering, visualDefinitions } from "../../src/lib/latex/codemirror/visual/model";
import { buildPendingEffect, CHUNK, structuralField } from "../../src/lib/latex/codemirror/visual/structural";
import { refreshVisualWidgets } from "../../src/lib/latex/codemirror/visual/widgets";
import { collectLatexDefinitions } from "../../src/lib/latex/macros/definitions";
import { expandLatexMacros } from "../../src/lib/latex/macros/expand";
import { computeLatexNumbering } from "../../src/lib/latex/macros/numbering";

/* Audit round 11, macro definitions and expansion: a `\def` whose parameter text runs past a comment, `\romannumeral` and
 * `\uppercase`, math alphabets and symbol fonts, sectioning macros, macros that are an `\input`. */

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const key of ["window", "Window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "DocumentFragment", "HTMLTableCellElement", "DOMParser"] as const) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
for (const key of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const) Object.defineProperty(globalThis, key, { value: (dom.window[key] as (...args: never[]) => unknown).bind(dom.window), configurable: true });
after(() => dom.window.close());

async function projectSources(files: Record<string, string>, file: string, root = file) {
  const known = new Set(Object.keys(files).map((name) => `nb/${name}`));
  const readText = async (path: string) => files[path.replace(/^nb\//, "")] ?? "";
  const doc = files[file];
  const begin = doc.search(/\\begin\{document\}/);
  const ownPreamble = doc.slice(0, Math.max(begin, 0));
  const { sources } = await collectMacroSources({ filePath: `nb/${file}`, rootPath: `nb/${root}`, ownPreamble, ownBody: doc.slice(ownPreamble.length), known, readText, version: () => "1" });
  return { sources, doc, bodyStart: begin };
}

async function projectDefinitions(files: Record<string, string>, file: string) {
  const { sources, doc, bodyStart } = await projectSources(files, file);
  return collectLatexDefinitions(sources, { text: doc, bodyStart });
}

async function mountProject(files: Record<string, string>, file: string) {
  const { sources, doc } = await projectSources(files, file);
  const base = EditorState.create({ doc, extensions: [latexLanguageSupport(file, "tree")] });
  ensureSyntaxTree(base, doc.length, 5000);
  let state = EditorState.create({ doc, selection: { anchor: 0 }, extensions: [latexLanguageSupport(file, "tree"), latexVisualState(), latexVisualMode({ documentPath: `nb/${file}` })] });
  state = state.update({ effects: setMacroSources.of(sources) }).state;
  for (let guard = 0; state.field(structuralField).pending.length && guard < 200; guard++) {
    const next = state.field(structuralField).pending[0];
    state = state.update({ effects: buildPendingEffect.of({ from: next.from, to: Math.min(next.to, next.from + CHUNK) }) }).state;
  }
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ state, parent });
  const numbering = computeLatexNumbering(syntaxTree(view.state), (from, to) => view.state.doc.sliceString(from, to), visualDefinitions(view.state));
  view.dispatch({ effects: setNumbering.of(numbering) });
  refreshVisualWidgets(view);
  return { view, done: () => { view.destroy(); parent.remove(); for (const editor of document.querySelectorAll(".cm-vis-math-editor")) editor.remove(); } };
}

const mousedown = (node: Element, altKey = false) => node.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, altKey }));

const renders = (latex: string) => {
  try { katex.renderToString(forKatex(latex), { throwOnError: true, strict: "ignore", macros: { ...KATEX_MACROS } }); return true; } catch { return false; }
};

const mountText = async (doc: string, extra: Record<string, string> = {}) => mountProject({ "main.tex": doc, ...extra }, "main.tex");

/** Whether a click on `node` put the caret inside [from, to] or revealed that range as source. */
async function clickShowsSource(view: EditorView, node: Element, from: number, to: number) {
  mousedown(node);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const head = view.state.selection.main.head;
  const revealed = [...view.state.field(structuralField).revealed.values()].some((range) => range.from <= from && range.to >= to);
  // A formula opens its editor (MathLive) on a click, which holds its source.
  return (head >= from && head <= to) || revealed || document.querySelector(".cm-vis-math-editor") !== null;
}

test("a \\def whose parameter text goes on after a comment does not blank the document: \\centerarc (math.CT 2611.16900)", async () => {
  const doc = String.raw`\documentclass{article}
\usepackage{tikz}
\def\centerarc[#1](#2)(#3:#4:#5);%
{
	\draw[#1]([shift=(#3:#5)]#2) arc (#3:#4:#5);
}
\begin{document}
\section{Intro}
Some \emph{text} with $\alpha+\beta$ and a formula
\begin{equation}
\frac{1}{2}\sum_{i=1}^r \chi_i
\end{equation}
\end{document}
`;
  const { view, done } = await mountText(doc);
  try {
    const text = view.contentDOM.textContent ?? "";
    assert.ok(!text.includes("\\emph") && !text.includes("\\section") && !text.includes("\\begin{equation}"), text);
    assert.ok(view.contentDOM.querySelectorAll(".cm-vis-math .katex").length >= 2, view.contentDOM.innerHTML.slice(0, 600));
  } finally { done(); }
});

test("\\romannumeral and \\uppercase of a known number are expanded: \\RN{1} (math.QA 2611.34787)", async () => {
  const files = { "main.tex": String.raw`\documentclass{article}
\newcommand{\RN}[1]{\uppercase\expandafter{\romannumeral #1\relax}}
\begin{document}
type~\RN{2} and $\mathrm{\RN{4}}$
\end{document}` };
  const defs = await projectDefinitions(files, "main.tex");
  const text = expandLatexMacros(String.raw`type~\RN{2}.2 \RN{14}`, defs, { mode: "text" });
  assert.deepEqual([text.ok, text.text], [true, "type~II.2 XIV"]);
  const math = expandLatexMacros(String.raw`\mathrm{\RN{4}}`, defs, { mode: "math" });
  assert.deepEqual([math.ok, math.text], [true, String.raw`\mathrm{IV}`]);
  // An argument that is no number stays source rather than drawing debris.
  assert.equal(expandLatexMacros(String.raw`\RN{\foo}`, defs, { mode: "text" }).ok, false);
  const { view, done } = await mountProject(files, "main.tex");
  try {
    const content = view.contentDOM.textContent ?? "";
    assert.ok(!content.includes("\\uppercase") && !content.includes("\\romannumeral"), content);
    assert.ok(content.includes("II"), content);
  } finally { done(); }
});

test("a command defined with \\@startsection is a heading of that level, numbered, and a click shows its source (math.MG 2611.36482)", async () => {
  const doc = String.raw`\documentclass{amsart}
\makeatletter
\newcommand{\applicationsubsection}{\@startsection{subsection}{2}{\z@}%
  {.5\linespacing\@plus.7\linespacing}{.35\linespacing}{\normalfont\bfseries}}
\makeatother
\begin{document}
\section{Applications}
\applicationsubsection{Uniqueness for chord measures}

Some text.

\subsection{Plain}
\applicationsubsection{A Urysohn inequality}

More text.
\end{document}
`;
  const { view, done } = await mountText(doc);
  try {
    const text = view.contentDOM.textContent ?? "";
    assert.ok(!text.includes("\\applicationsubsection"), text);
    const numbers = [...view.contentDOM.querySelectorAll(".cm-vis-heading-number")].map((node) => node.textContent?.trim());
    assert.deepEqual(numbers, ["1", "1.1", "1.2", "1.3"]);
    assert.equal(view.contentDOM.querySelectorAll(".cm-vis-h2").length >= 3, true);
    const from = doc.indexOf("\\applicationsubsection{Uniq");
    const widget = [...view.contentDOM.querySelectorAll(".cm-vis-heading-number")][1];
    assert.ok(await clickShowsSource(view, widget, from, from + 10));
  } finally { done(); }
});

test("a macro whose body is an \\input is drawn as the include chip, numbered in place, and a click shows the use (physics.bio-ph 2611.26182)", async () => {
  const files = {
    "main.tex": String.raw`\documentclass{article}
\newcommand{\TabDecisions}{\input{tables/table2_decisions}}
\begin{document}
\section{Results}
Text before.

\TabDecisions

Text after.
\end{document}
`,
    "tables/table2_decisions.tex": String.raw`\begin{table}\caption{Decisions}\begin{tabular}{c}a\end{tabular}\end{table}`,
  };
  const { view, done } = await mountProject(files, "main.tex");
  try {
    assert.ok(!(view.contentDOM.textContent ?? "").includes("\\TabDecisions"));
    const chip = view.contentDOM.querySelector(".cm-vis-include")!;
    assert.ok(chip, view.contentDOM.innerHTML.slice(0, 500));
    assert.ok(chip.textContent?.includes("tables/table2_decisions"));
    const from = files["main.tex"].indexOf("\\TabDecisions\n");
    assert.ok(await clickShowsSource(view, chip, from, from + 12));
  } finally { done(); }
});

const ELT_PREAMBLE = String.raw`\documentclass{article}
\DeclareMathAlphabet{\mathelt}{OT1}{cmss}{m}{sl}
\DeclareSymbolFont{eltgreek}{OML}{cmssm}{m}{it}
\DeclareMathSymbol{\eltsigma}{\mathord}{eltgreek}{"1B}
\newcommand{\eltfont}[1]{{\let\sigma\eltsigma\mathelt{#1}}}
\newcommand{\elt}[1]{\eltfont{#1}}
\newcommand{\gel}{\elt{g}}
\newcommand{\grp}[1]{\mathsf{#1}}
\begin{document}
$\elt{\sigma_{v}}(0)$ and $\gel\in\grp{G}$
\end{document}`;

test("a \\let inside a group in a macro body and a symbol of an unknown font expand: \\elt and \\gel (physics.atom-ph 2611.23406)", async () => {
  const defs = await projectDefinitions({ "main.tex": ELT_PREAMBLE }, "main.tex");
  for (const use of [String.raw`\elt{\sigma_{v}}(0)`, String.raw`\gel\in\grp{G}`, String.raw`\elt{g}`]) {
    const result = expandLatexMacros(use, defs, { mode: "math" });
    assert.ok(result.ok, `${use}: ${result.text}`);
    assert.ok(renders(result.text), `${use} -> ${result.text}`);
  }
});
