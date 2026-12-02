import "./setup.cjs";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import katex from "katex";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { latexLanguageSupport } from "../../src/lib/latex/codemirror/latex-language";
import { latexVisualMode, latexVisualState } from "../../src/lib/latex/codemirror/visual";
import { forKatex, KATEX_MACROS } from "../../src/lib/latex/codemirror/visual/math-render";
import { setNumbering, visualDefinitions } from "../../src/lib/latex/codemirror/visual/model";
import { buildPendingEffect, CHUNK, structuralField } from "../../src/lib/latex/codemirror/visual/structural";
import { refreshVisualWidgets } from "../../src/lib/latex/codemirror/visual/widgets";
import { computeLatexNumbering } from "../../src/lib/latex/macros/numbering";

/* Audit round 11, math: small capitals in a text box (physics.atom-ph 2611.23406), the Yoneda よ, `\raisebox` with heights and tikz-cd pullbacks (math.LO 2611.31809),
 * mathabx's `\obot` (math.QA 2611.34787), the sum-integral (hep-ph 2611.41886), a tikzpicture in an align (math.RT 2611.39512), a `\parbox` in a formula (astro-ph.HE 2611.40357),
 * xymatrix (math.GR 2611.36541) and adjustbox (q-bio.PE 2611.12989). Every new rendering is checked for click-to-source. */

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
for (const key of ["window", "Window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "DocumentFragment", "HTMLTableCellElement", "DOMParser"] as const) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
for (const key of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const) Object.defineProperty(globalThis, key, { value: (dom.window[key] as (...args: never[]) => unknown).bind(dom.window), configurable: true });
after(() => dom.window.close());

function visualState(text: string) {
  let state = EditorState.create({ doc: text, selection: { anchor: text.length }, extensions: [latexLanguageSupport("main.tex", "tree"), latexVisualState(), latexVisualMode({ documentPath: "nb/main.tex" })] });
  ensureSyntaxTree(state, text.length, 5000);
  for (let guard = 0; state.field(structuralField).pending.length && guard < 500; guard++) {
    const next = state.field(structuralField).pending[0];
    state = state.update({ effects: buildPendingEffect.of({ from: next.from, to: Math.min(next.to, next.from + CHUNK) }) }).state;
  }
  return state;
}

function mount(text: string) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ state: visualState(text), parent });
  const numbering = computeLatexNumbering(syntaxTree(view.state), (from, to) => view.state.doc.sliceString(from, to), visualDefinitions(view.state));
  view.dispatch({ effects: setNumbering.of(numbering) });
  refreshVisualWidgets(view);
  return { view, done: () => { view.destroy(); parent.remove(); } };
}

const doc = (body: string, preamble = "") => `\\documentclass{article}\n${preamble}\n\\begin{document}\n${body}\n\\end{document}\n`;
const renders = (latex: string) => {
  try { katex.renderToString(forKatex(latex), { throwOnError: true, strict: "ignore", macros: { ...KATEX_MACROS } }); return true; } catch { return false; }
};
const widgetsOf = (view: EditorView) => [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-vis-math")];
const click = (el: HTMLElement, alt = true) => el.dispatchEvent(new dom.window.MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true, altKey: alt }));

/** An Alt-click on the formula widget at `index` (a plain click opens the formula editor) opens its source, the caret inside `[from, to]`. */
function opensToSource(view: EditorView, index: number, from: number, to: number) {
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  refreshVisualWidgets(view);
  const widget = widgetsOf(view)[index];
  assert.ok(widget, `no widget ${index}`);
  click(widget, true);
  const head = view.state.selection.main.head;
  assert.ok(head >= from && head <= to, `caret ${head} not in ${from}-${to}`);
}


/** One formula widget over `body`'s only formula: no source part, no LaTeX left in what it shows, and a click opens its source. */
function drawnAndEditable(body: string, preamble: string, open: string, close: string) {
  const { view, done } = mount(doc(body, preamble));
  assert.equal(widgetsOf(view).length, 1, view.contentDOM.innerHTML.slice(0, 600));
  assert.equal(view.contentDOM.querySelectorAll(".cm-vis-math-source").length, 0);
  const text = widgetsOf(view)[0].cloneNode(true) as HTMLElement;
  text.querySelectorAll(".katex-mathml").forEach((node) => node.remove());
  assert.ok(!/\\[A-Za-z]{2,}/.test(text.textContent ?? ""), text.textContent ?? "");
  const source = view.state.doc.toString();
  opensToSource(view, 0, source.indexOf(open), source.indexOf(close, source.indexOf(open) + 1) + close.length);
  done();
  return text.textContent ?? "";
}

test("`\\text{\\normalfont\\scshape e}` is small capitals (physics.atom-ph 2611.23406)", () => {
  assert.ok(renders(String.raw`\text{\normalfont\scshape e}_{1}+\text{\itshape x}+\text{\mdseries y}`));
  const shownText = drawnAndEditable(String.raw`Then
\begin{align}
v_8=1:&\quad |\irr{e}_{1}\rangle=2\nonumber\\
v_8=2:&\quad |\irr{a}_{1}\rangle=3
\end{align}
done.`, String.raw`\newcommand{\irr}[1]{\text{\normalfont\scshape #1}}`, "\\begin{align}", "\\end{align}");
  assert.ok(shownText.includes("E") && shownText.includes("A"), shownText);
});

test("the Yoneda embedding's `\\usefont{U}{min}{m}{n}\\symbol{'210}` is よ; another slot stays source (math.LO 2611.31809)", () => {
  const yon = String.raw`\newcommand\yon{\!\text{\usefont{U}{min}{m}{n}\symbol{'210}}\!}`;
  assert.ok(renders(String.raw`\!\text{\usefont{U}{min}{m}{n}\symbol{'210}}\!(X)`));
  assert.ok(!renders(String.raw`\text{\usefont{U}{min}{m}{n}\symbol{'117}}`));
  const shownText = drawnAndEditable(String.raw`We write $\yon \colon \cC \to \wh{\cC}$ for the Yoneda embedding.`, `${yon}\\newcommand\\cC{\\mathcal{C}}\\newcommand\\wh{\\widehat}`, "$\\yon", "$ for");
  assert.ok(shownText.includes("よ"), shownText);
});

test("`\\raisebox{3.5pt}[0pt][0pt]{\\ensuremath{\\scriptstyle{\\sim}}}` under an arrow (math.LO 2611.31809's `\\toix`)", () => {
  assert.ok(renders(String.raw`A \xrightarrow[{\raisebox{3.5pt}[0pt][0pt]{\ensuremath{\scriptstyle{\sim}}}}]{f} B`));
});

test("tikz-cd squares with quoted labels, swapped labels and a phantom `\\lrcorner` are drawn (math.LO 2611.31809)", () => {
  const square = String.raw`\begin{tikzcd}
    f^*U_a \ar[r, "\pi_f"] \ar[d, "f^*a"'] \pb & U_a \ar[d, "a"] \\
    Y \ar[r, "f"] & X
  \end{tikzcd}`;
  const pb = String.raw`\newcommand\pb[1][rd]{\ar[#1, phantom, "\lrcorner", pos=0]}`;
  assert.ok(renders(String.raw`\begin{tikzcd}A \ar[r, "g"] \ar[d, "h"'] \ar[rd, phantom, "\lrcorner", pos=0] & B \ar[d]\\ C \ar[r, ->>] & D \end{tikzcd}`));
  drawnAndEditable(String.raw`The square
\[ ${square} \]
is a pullback.`, pb, "\\[", "\\]");
});

test("mathabx's `\\obot` and `\\bigobot` declared with `\\DeclareMathSymbol` are drawn (math.QA 2611.34787)", () => {
  const preamble = String.raw`\DeclareSymbolFont{matha}{U}{matha}{m}{n}
\DeclareSymbolFont{mathx}{U}{mathx}{m}{n}
\DeclareMathSymbol{\obot}{2}{matha}{"6B}
\DeclareMathSymbol{\bigobot}{1}{mathx}{"CB}
\newcommand{\orthsum}{\obot}
\newcommand{\bigorthsum}{\bigobot}`;
  const shownText = drawnAndEditable(String.raw`Then
\[ \Gamma=\bigorthsum_{p\text{ prime}}\Gamma^{(p)}, \quad M = M_1 \orthsum M_2 \]
splits.`, preamble, "\\[", "\\]");
  assert.ok(shownText.includes("⦹"), shownText);
});

test("the sum-integral `\\operatorname*{\\mathchoice{\\ooalign{…}}…}` is a sum with an integral over it (hep-ph 2611.41886)", () => {
  const preamble = String.raw`\DeclareMathOperator*{\SumInt}{%
\mathchoice%
  {\ooalign{$\displaystyle\sum$\cr\hidewidth$\displaystyle\int$\hidewidth\cr}}
  {\ooalign{\raisebox{.14\height}{\scalebox{.7}{$\textstyle\sum$}}\cr\hidewidth$\textstyle\int$\hidewidth\cr}}
  {\ooalign{\raisebox{.2\height}{\scalebox{.6}{$\scriptstyle\sum$}}\cr$\scriptstyle\int$\cr}}
  {\ooalign{\raisebox{.2\height}{\scalebox{.6}{$\scriptstyle\sum$}}\cr$\scriptstyle\int$\cr}}
}`;
  drawnAndEditable(String.raw`Then
\begin{align}
\rho &\equiv \frac{1}{N_{c}} \operatorname{Tr} \SumInt_{X} |X\rangle
\end{align}
done.`, preamble, "\\begin{align}", "\\end{align}");
});

test("a tikzpicture inside an align never makes a half-drawn formula (math.RT 2611.39512)", () => {
  const { view, done } = mount(doc(String.raw`Relations:
\begin{align}
& \text{\emph{Addition}:}  &
\begin{tikzpicture}[baseline=-0.1cm,scale=.7]
\draw (0,0) -- (1,1);
\end{tikzpicture}
\end{align}
done.`));
  const text = widgetsOf(view).map((node) => node.textContent ?? "").join("");
  assert.ok(!text.includes("tikzpicture"), text);
  done();
});

test("`\\text{\\parbox{…}{a \\\\ b}}` is a stacked block (astro-ph.HE 2611.40357)", () => {
  const shownText = drawnAndEditable(String.raw`Then
\begin{equation}
S = \left(\text{\parbox{1.75cm}{\centering source \\ amplitude}} \times P\right)
\end{equation}
done.`, "", "\\begin{equation}", "\\end{equation}");
  assert.ok(shownText.includes("source") && shownText.includes("amplitude"), shownText);
});

test("a one-row xymatrix of plain arrows is drawn (math.GR 2611.36541)", () => {
  drawnAndEditable(String.raw`The sequence
\begin{equation}\label{eq top rel homology}
\xymatrix{  0 \ar[r]& H_{s}\big(X_{\infty}; R\big)\ar[r]&
 H_{s}\big(X ; R \big)\ar[r]&  H_{s}\big(X \text{ mod } Y ; R \big) \ar[r]& \cdots
}
\end{equation}
is exact.`, "", "\\begin{equation}", "\\end{equation}");
});

test("adjustbox around a `$\\displaystyle…$` in an equation is only scaling (q-bio.PE 2611.12989)", () => {
  drawnAndEditable(String.raw`Then
\begin{equation}
\begin{adjustbox}{max width=0.94\linewidth}
$\displaystyle {\widetilde{q}}_{i} = \begin{cases}
- {\widetilde{q}}_{i},   & i = 1, \\
\gamma_{i}(f),   & i = 2
\end{cases}$
\end{adjustbox}
\end{equation}
done.`, "", "\\begin{equation}", "\\end{equation}");
});
