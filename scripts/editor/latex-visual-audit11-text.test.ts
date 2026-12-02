import "./setup.cjs";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { history } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { setMacroSources, setNumbering, visualDefinitions, type MacroSource } from "../../src/lib/latex/codemirror/visual/model";
import { refreshVisualWidgets } from "../../src/lib/latex/codemirror/visual/widgets";
import { latexLanguageSupport } from "../../src/lib/latex/codemirror/latex-language";
import { latexVisualMode, latexVisualState } from "../../src/lib/latex/codemirror/visual";
import { buildPendingEffect, CHUNK, structuralField } from "../../src/lib/latex/codemirror/visual/structural";
import { isInLatexComment } from "../../src/lib/latex/macros/definitions";
import { latexProjectField } from "../../src/lib/latex/codemirror/editing";
import { readCompiledBibliography } from "../../src/lib/latex/project";
import { computeLatexNumbering } from "../../src/lib/latex/macros/numbering";

/* Text commands, lists, front matter and bibliographies, audit round 11 (the arXiv id is at each test). */

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const key of ["window", "Window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "DocumentFragment", "HTMLTableCellElement", "DOMParser"] as const) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
for (const key of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const) Object.defineProperty(globalThis, key, { value: (dom.window[key] as (...args: never[]) => unknown).bind(dom.window), configurable: true });
after(() => dom.window.close());

/** The Visual mode's state for `doc`, with every pending piece built. */
function visualState(doc: string, extra: Extension[] = [], sources: MacroSource[] = []) {
  const base = EditorState.create({ doc, extensions: [latexLanguageSupport("main.tex", "tree")] });
  ensureSyntaxTree(base, doc.length, 5000);
  let state = EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [history(), latexLanguageSupport("main.tex", "tree"), latexVisualState(), latexVisualMode({ documentPath: "nb/main.tex" }), ...extra] });
  if (sources.length) state = state.update({ effects: setMacroSources.of(sources) }).state;
  for (let guard = 0; state.field(structuralField).pending.length && guard < 200; guard++) {
    const next = state.field(structuralField).pending[0];
    state = state.update({ effects: buildPendingEffect.of({ from: next.from, to: Math.min(next.to, next.from + CHUNK) }) }).state;
  }
  return state;
}

function mount(doc: string, extra: Extension[] = [], sources: MacroSource[] = []) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ state: visualState(doc, extra, sources), parent });
  const numbering = computeLatexNumbering(syntaxTree(view.state), (from, to) => view.state.doc.sliceString(from, to), visualDefinitions(view.state));
  view.dispatch({ effects: setNumbering.of(numbering) });
  refreshVisualWidgets(view);
  return view;
}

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

const click = (node: Element, init: Record<string, unknown> = {}) => node.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init }));
const text = (view: EditorView) => view.contentDOM.textContent ?? "";
const shows = (view: EditorView, needle: string) => text(view).includes(needle);
/** The drawn widgets of the document: the outermost non-editable elements. */
const widgets = (view: EditorView) => [...view.contentDOM.querySelectorAll<HTMLElement>("*")].filter((node) => {
  if (node.contentEditable !== "false") return false;
  for (let up = node.parentElement; up && up !== view.contentDOM; up = up.parentElement) if (up.contentEditable === "false") return false;
  return true;
});
/** The text of a widget, a no-break space (`~`) as a space. */
const plain = (node: Element) => (node.textContent ?? "").replace(/ /g, " ");
const widgetWith = (view: EditorView, needle: string) => widgets(view).find((node) => plain(node).includes(needle));

const altClick = (node: Element) => node.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, altKey: true }));

const APP_PH = String.raw`\documentclass[letterpaper,10pt]{classes/LTJournalArticle}
\def\doctitle{Infrared-absorption magnetometry in a diamond nanocavity}
\def\authorOne{Nicholas J. Sorensen}
\def\authorTwo{Chris Coutts}
\def\addressOne{
    Institute for Quantum Science, University of Calgary, Canada
    }
\begin{document}
\title{\doctitle}

\author{\normalsize
\authorOne,\textsuperscript{1,*}
\authorTwo,\textsuperscript{1}}
\date{\small\textit{\textsuperscript{1}\addressOne  \\
\textsuperscript{*}contact}}

\twocolumn[
\maketitle
\begin{abstract}
    Text of the abstract.
\end{abstract}
]

\section{Introduction}
Body.
\end{document}
`;

// physics.app-ph 2611.33481: `\title{\doctitle}` with the user's `\def` text macros, before a `\twocolumn[\maketitle …]`.
test("2611.33481: a title block written with \\def text macros, before \\twocolumn[\\maketitle], is drawn; Alt-click shows the source", () => {
  const view = mount(APP_PH);
  assert.deepEqual(left(view), []);
  const block = view.contentDOM.querySelector<HTMLElement>(".cm-vis-title-block");
  assert.ok(block, "the title block");
  assert.ok(plain(block!).includes("Infrared-absorption magnetometry") && plain(block!).includes("Nicholas J. Sorensen") && plain(block!).includes("University of Calgary"), plain(block!));
  assert.ok(!block!.textContent!.includes("\\"), block!.textContent!);
  altClick(block!);
  assert.ok(shows(view, "\\title{") && shows(view, "\\author{"), "Alt-click shows the source");
  view.destroy();
});

/** Puts the caret on the first line holding `needle`, as a click or the arrow keys would. */
function caretAt(view: EditorView, needle: string) {
  const at = view.state.doc.toString().indexOf(needle);
  assert.ok(at >= 0, needle);
  view.dispatch({ selection: { anchor: at + needle.length } });
}

const ENUM_BOLD = String.raw`\documentclass{article}
\usepackage{enumerate}
\begin{document}
\begin{enumerate}[\bfseries i.]
\item First.
\item Second.
\item Third.
\end{enumerate}
\end{document}
`;

// math-ph 2611.41734: `[\bfseries i.]` showed "\bfseriies i.", "\bfseriiies i.": the letters of the control word were taken as counters.
test("2611.41734: enumerate's [\\bfseries i.] numbers the items i., ii., iii. in bold; a click shows the item", () => {
  const view = mount(ENUM_BOLD);
  assert.deepEqual(left(view), []);
  assert.ok(!/bfserie|\\bfseries/.test(text(view)), text(view));
  for (const label of ["i.", "ii.", "iii."]) assert.ok(widgets(view).some((node) => plain(node).trim() === label), label);
  const marker = widgets(view).find((node) => plain(node).trim() === "ii.")!;
  assert.ok(marker.querySelector("strong, b, .cm-vis-b") || /bold|700/.test(marker.innerHTML), marker.innerHTML);
  click(marker);
  assert.ok(shows(view, "\\item Second.") || shows(view, "\\item"), "a click shows the item's source");
  view.destroy();
});

const JHEP_EMAILS = String.raw`\documentclass[12pt,a4paper]{article}
\usepackage{jheppub}
\begin{document}
\title{Higher Genera Relations}
\author{Emir Kaya, Eray Konya}
\affiliation{Department of Physics, Istanbul, Turkey}
\emailAdd{emir.kaya2@std.bogazici.edu.tr,eray.konya@std.bogazici.edu.tr}
\emailAdd{can.kozcaz@bogazici.edu.tr}
\abstract{We study perturbative relations.}
\maketitle
\section{Introduction}
Text.
\end{document}
`;

// math-ph 2611.41734: JHEP's `\emailAdd{…}` stayed source beside the `\affiliation` and `\abstract` that were drawn.
test("2611.41734: JHEP's \\emailAdd lines are part of the title block; Alt-click shows them", () => {
  const view = mount(JHEP_EMAILS);
  assert.deepEqual(left(view), []);
  const block = view.contentDOM.querySelector<HTMLElement>(".cm-vis-title-block");
  assert.ok(block && plain(block).includes("Higher Genera Relations"), "the title block");
  altClick(block!);
  assert.ok(shows(view, "\\emailAdd{emir.kaya2"), "Alt-click shows the emails' source");
  view.destroy();
});

const FONT_SIZE = String.raw`\documentclass{article}
\usepackage{amsmath}
\begin{document}
We expand as follows
\begingroup\makeatletter\def\f@size{10}\check@mathfonts
\begin{align*}
B_1 &= \frac{1}{g} a
\end{align*}
\endgroup
Then we continue.
\end{document}
`;

// math-ph 2611.41734: `\begingroup\makeatletter\def\f@size{10}\check@mathfonts` before a formula only sets the font size.
test("2611.41734: \\def\\f@size and \\check@mathfonts fold with their line; the caret shows them", () => {
  const view = mount(FONT_SIZE);
  assert.deepEqual(left(view), []);
  assert.ok(!shows(view, "check@mathfonts"), text(view));
  caretAt(view, "\\check@mathfonts");
  assert.ok(shows(view, "\\check@mathfonts"), "the caret on its line shows the source");
  view.destroy();
});

const SUBITEMS = String.raw`\documentclass{article}
\begin{document}
\begin{itemize}
    \item \textbf{Software and computing}
        \subitem{+} Data availability at the multi-Petabyte scale was a bottleneck.

        \subitem{+} Maintaining diverse, scalable computing resources proved essential.
    \item \textbf{Management}
        \subitem{+} Software validation is crucial.
\end{itemize}
\end{document}
`;

// physics.ins-det 2611.28851: `\subitem{+} text` inside an itemize prints an indented line starting with "+".
test("2611.28851: \\subitem{+} in an itemize is an indented line that starts with +; the caret shows the command", () => {
  const view = mount(SUBITEMS);
  assert.deepEqual(left(view), []);
  assert.ok(!shows(view, "\\subitem") && shows(view, "Data availability") && shows(view, "+"), text(view));
  assert.ok(view.contentDOM.querySelectorAll(".cm-vis-list-subitem").length >= 3, "three indented lines");
  caretAt(view, "\\subitem");
  assert.ok(shows(view, "\\subitem"), "the caret on the line shows the source");
  view.destroy();
});

const AMSREFS = String.raw`\documentclass[a4paper,12pt]{amsart}
\usepackage[msc-links]{amsrefs}
\begin{document}
Adams \cite{MR1866670} and others \cite{MR5076866}.

\begin{bibdiv}
\begin{biblist}
\bib{MR1866670}{article}{
   author={Adams, David H.},
   title={On the continuum limit of fermionic topological charge in lattice
   gauge theory},
   journal={J. Math. Phys.},
   volume={42},
   date={2001},
   number={12},
   pages={5522--5533},
   issn={0022-2488},
   review={\MR{1866670}},
   doi={10.1063/1.1415087},
}

\bib{MR5076866}{article}{
   author={Aoki, Shoto},
   author={Fukaya, Hidenori},
   author={Onogi, Tetsuya},
   title={The index of lattice Dirac operators and $K$-theory},
   journal={Lett. Math. Phys.},
   volume={116},
   date={2026},
   number={3},
   pages={Paper No. 57, 59},
   review={\MR{5076866}},
}
\end{biblist}
\end{bibdiv}
\end{document}
`;

// math.KT 2611.08266: an amsrefs bibliography (`bibdiv`, `biblist`, `\bib{key}{article}{…}`, `\MR{n}`) stayed source: 19 entries.
test("2611.08266: amsrefs' bibdiv draws a References heading and numbered entries with title, journal, pages and MR; a click shows each entry", () => {
  const view = mount(AMSREFS);
  assert.deepEqual(left(view), []);
  assert.ok(widgetWith(view, "References"), "the References heading");
  const first = widgetWith(view, "On the continuum limit");
  assert.ok(first, "the first entry");
  const printed = plain(first!);
  assert.match(printed, /David H\. Adams/);
  assert.match(printed, /J\. Math\. Phys\. 42 \(2001\)/);
  assert.match(printed, /5522–5533/);
  assert.match(printed, /MR 1866670/);
  assert.ok(!/\\|\{|\}/.test(printed), printed);
  assert.ok(first!.querySelector("em, i, .cm-vis-em"), "the title is in italics");
  const second = widgetWith(view, "The index of lattice");
  assert.ok(second && /Aoki, Hidenori Fukaya|Shoto Aoki, Hidenori Fukaya, and Tetsuya Onogi/.test(plain(second!).replace(/\s+/g, " ")), plain(second ?? first!));
  assert.ok(widgets(view).some((node) => plain(node).trim() === "[1]") && widgets(view).some((node) => plain(node).trim() === "[2]"), "numbered markers");
  click(first!);
  assert.ok(shows(view, "author={Adams, David H.}"), "a click on the entry shows its source");
  view.destroy();
});

test("2611.08266: a click on an amsrefs entry's number shows the \\bib head; a citation of an entry is not missing and prints its number", () => {
  const view = mount(AMSREFS, [latexProjectField.init(() => ({ labels: [], bibEntries: readCompiledBibliography(AMSREFS), files: [] }))]);
  const marker = widgets(view).filter((node) => plain(node).trim() === "[1]").at(-1)!;
  const chip = widgets(view).find((node) => node.classList.contains("cm-vis-chip") && /\[1\]|Adams/.test(plain(node)));
  assert.ok(chip, "the citation chip names the first entry: " + widgets(view).map(plain).join("|"));
  assert.ok(!chip!.classList.contains("cm-vis-chip-missing"), "the key is found");
  click(marker);
  assert.ok(shows(view, "\\bib{MR1866670}{article}"), "a click shows the entry's head");
  view.destroy();
});

const RESTATABLE = String.raw`\documentclass{amsart}
\usepackage{thmtools,thm-restate}
\newtheorem{thm}{Theorem}
\begin{document}
For the standard sphere, they announced an exotic diffeomorphism.

\begin{restatable}{thm}{MainSphereTheorem}\label{thm: main}
Let $X$ be a smooth $\mathbb F_2$-homology $4$-sphere. Then the following hold:
\begin{itemize}
\item $X$ admits an exotic diffeomorphism.
\item The space of metrics is either empty or disconnected.
\end{itemize}
\end{restatable}

Since an exotic diffeomorphism can be isotoped, we continue.
\end{document}
`;

// math.GT 2611.37808: `\end{restatable}` stayed source after a restatable theorem that holds an itemize.
test("2611.37808: a restatable theorem with an itemize in it is drawn whole, its \\end line folded", () => {
  const view = mount(RESTATABLE);
  assert.deepEqual(left(view), []);
  assert.ok(shows(view, "Theorem") && shows(view, "exotic diffeomorphism"), text(view));
  view.destroy();
});

const PLOS = String.raw`\documentclass[10pt,letterpaper]{article}
\begin{document}
\vspace*{0.2in}

\begin{flushleft}
{\Large
\textbf\newline{Iridium: A Modern Graphical User Interface for Simulating SBML Models}
}
\newline
\\
Herbert M. Sauro\textsuperscript{1,3},
Dan Nguyen\textsuperscript{5}
\\
\bigskip
\bf{1} Department of Bioengineering, University of Washington, Seattle
\\
\end{flushleft}

\section*{Abstract}
Text.
\end{document}
`;

// q-bio.MN 2609.34186: PLOS's title line `\textbf\newline{Title}`: \textbf takes the \newline, the title is the group after it.
test("2609.34186: PLOS's \\textbf\\newline{Title} shows the title; the caret shows the command", () => {
  const view = mount(PLOS);
  assert.deepEqual(left(view), []);
  assert.ok(shows(view, "Iridium: A Modern Graphical User Interface"), text(view));
  assert.ok(!shows(view, "\\textbf"), "the command is hidden");
  caretAt(view, "\\textbf");
  assert.ok(shows(view, "\\textbf"), "the caret on the command shows it");
  view.destroy();
});

const UPPERCASE_AUTHORS = String.raw`\documentclass[11pt,a4paper]{article}
\begin{document}
\begin{center}
{\LARGE Fuglede's conjecture holds on $\mathbb{Z}_{p^a q^b}$\par}
\bigskip
{\footnotesize\MakeUppercase{Zi-Jian Song and Wei-Jie Wang}\par}
\end{center}
\vspace{0.5em}

Text of the paper.
\end{document}
`;

// math.CA 2611.38476: `\MakeUppercase{Zi-Jian Song and Wei-Jie Wang}` in a `{\footnotesize … \par}` author line stayed source.
test("2611.38476: \\MakeUppercase{…} draws its text in capitals; a click shows the command", () => {
  const view = mount(UPPERCASE_AUTHORS);
  assert.deepEqual(left(view), []);
  assert.ok(shows(view, "ZI-JIAN SONG AND WEI-JIE WANG"), text(view));
  const upper = widgetWith(view, "ZI-JIAN") ?? [...view.contentDOM.querySelectorAll<HTMLElement>("*")].find((node) => (node.textContent ?? "") === "ZI-JIAN SONG AND WEI-JIE WANG");
  assert.ok(upper, "the capitals");
  click(upper!);
  assert.ok(shows(view, "\\MakeUppercase{Zi-Jian Song and Wei-Jie Wang}"), "a click shows the command");
  view.destroy();
});

const OPTICA_BACKMATTER = String.raw`\documentclass[9pt,twocolumn,twoside]{opticajnl}
\begin{document}
\section{Introduction}
Some text.

\begin{backmatter}
\bmsection{Supplemental document}
See Supplement~1 for supporting content.
\end{backmatter}

\bibliography{references}
\end{document}
`;

// physics.plasm-ph 2611.30084: Optica's `backmatter` environment and `\bmsection{…}` run-in heading stayed source.
test("2611.30084: Optica's backmatter is transparent and \\bmsection{X} is a bold paragraph heading; a click shows the command", () => {
  const view = mount(OPTICA_BACKMATTER);
  assert.deepEqual(left(view), []);
  assert.ok(!shows(view, "\\begin{backmatter}"), text(view));
  const heading = widgetWith(view, "Supplemental document") ?? [...view.contentDOM.querySelectorAll<HTMLElement>("*")].find((node) => (node.textContent ?? "").trim() === "Supplemental document");
  assert.ok(heading, "the heading");
  assert.ok(heading!.querySelector("strong, b, .cm-vis-b") || heading!.closest("strong, b, .cm-vis-b") || /bold|700/.test(heading!.outerHTML), heading!.outerHTML);
  click(heading!);
  assert.ok(shows(view, "\\bmsection{Supplemental document}"), "a click shows the command");
  view.destroy();
});

const SVJOUR_THANKS = String.raw`\documentclass[twocolumn]{svjour3}
\begin{document}
\title{Revisiting the holographic thermodynamics}
\author{Limin Zeng\thanksref{e1,addr1}}
\thankstext{e1}{e-mail: zenglimin25@mails.ucas.ac.cn}
\institute{School of Physics, Hangzhou \label{addr1}}
\date{}
\maketitle

\begin{abstract}
We revisit the thermodynamics.
\end{abstract}

\section{Introduction}
Text.
\end{document}
`;

// gr-qc 2611.41655: EPJC's (svjour3) `\thankstext{e1}{e-mail: …}` stayed source.
test("2611.41655: svjour3's \\thankstext is a note of the title block; Alt-click shows it", () => {
  const view = mount(SVJOUR_THANKS);
  assert.deepEqual(left(view), []);
  const block = view.contentDOM.querySelector<HTMLElement>(".cm-vis-title-block");
  assert.ok(block && plain(block).includes("e-mail: zenglimin25@mails.ucas.ac.cn"), block ? plain(block) : "no block");
  altClick(block!);
  assert.ok(shows(view, "\\thankstext{e1}"), "Alt-click shows the source");
  view.destroy();
});

const SMALL_LEFTOVERS = String.raw`\documentclass{article}
\usepackage{etoolbox}
\begin{document}
\begin{figure}
\centering
\caption{A figure.}
\end{figure}
\unskip

A paragraph after.

\begingroup
\makeatletter
\patchcmd{\l@section}{\addvspace{1.0em \@plus\p@}}{\addvspace{.65em \@plus\p@}}{}{}
\makeatother
\tableofcontents
\endgroup
\markboth{Supplementary Material}{Khalilian \MakeLowercase{\textit{et al.}}: Polarization}
\pdfbookmark[0]{Supplementary Material}{supplementary}
Text.
\end{document}
`;

// stat.AP 2611.34786 (`\unskip`), math.DS 2611.40886 (`\patchcmd`), physics.optics 2611.40216 (`\markboth`, `\pdfbookmark`): lines that print nothing.
test("2611.34786: \\unskip, etoolbox's \\patchcmd, \\markboth and \\pdfbookmark lines fold; the caret shows them", () => {
  const view = mount(SMALL_LEFTOVERS);
  assert.deepEqual(left(view).filter((name) => name !== "tableofcontents"), []);
  for (const needle of ["\\unskip", "\\patchcmd", "\\markboth", "\\pdfbookmark"]) {
    assert.ok(!shows(view, needle), `${needle} is folded`);
    caretAt(view, needle);
    assert.ok(shows(view, needle), `the caret on ${needle} shows it`);
  }
  view.destroy();
});

// math.GT 2611.37808: a restatable theorem whose \begin and \end fall in different build pieces left its `\end{restatable}` as source.
test("2611.37808: a long restatable theorem split across build pieces folds its \\end line", () => {
  const filler = "Let $G$ be a group and let $X$ be a set on which it acts. ".repeat(300);
  const doc = String.raw`\documentclass{amsart}
\usepackage{thm-restate}
\newtheorem{thm}{Theorem}
\begin{document}
Intro text.

\begin{restatable}{thm}{Main}\label{thm: main}
` + filler + String.raw`
\end{restatable}

After the theorem.
\end{document}
`;
  const view = mount(doc);
  assert.deepEqual(left(view), []);
  assert.ok(shows(view, "Theorem") && shows(view, "After the theorem."), text(view).slice(0, 200));
  view.destroy();
});
