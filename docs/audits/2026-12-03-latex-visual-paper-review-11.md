# LaTeX Visual mode: review against 50 more papers (round 11)

Branch `fix/latex-visual-audit-11`, cut from `main` (68ac1174). 3 December 2026. Earlier rounds: `2026-11-10-…-review.md`
to `2026-11-19-…-review-10.md`. Recipe: `.claude/skills/latex-visual-audit/SKILL.md`.

## What was done

50 papers were asked for and 50 were audited, one per category. The categories lean to physics, math, astro, statistics
and q-bio, since earlier rounds were heavy on CS and econ: astro-ph.CO/EP/HE/SR/IM, gr-qc, hep-ex/lat/ph, nucl-th, math-ph,
cond-mat.mes-hall/mtrl-sci/soft/stat-mech/supr-con, nine physics categories (chem-ph, comp-ph, flu-dyn, optics, plasm-ph,
atom-ph, ins-det, app-ph, bio-ph), 16 math categories (CA, CT, CV, DS, FA, GR, GT, LO, MG, OA, QA, RT, SG, AT, KT, SP),
stat.AP/CO, q-bio.PE/MN/CB/TO, q-fin.RM, eess.SP/SY. The fetcher skips each category's 60 newest submissions, so in slow
categories the paper is older (q-bio.CB, q-bio.TO, q-bio.MN: June to September). arXiv's listing API answered; no category needed the fallback. The ids are in
`audited-papers.md`. 133 `.tex` files were opened headlessly as the editor opens them.

24 of the 50 papers had nothing left as source before any fix. Four Sonnet agents fixed one area each in separate
worktrees, all four at once:
- macro definitions, expansion and the parser's preamble patch;
- formulas (KaTeX), math fonts and symbols, diagrams in math;
- floats, tables and generated picture files;
- text commands, lists, class front matter and bibliographies.

Their branches were merged by hand on the round branch, without textual conflicts.

## Editing: every widget opens its source

- **No new widget class this round.** New drawings go through widgets that already reveal their source on a click:
  `HeadingNumberWidget` (headings made with `\@startsection`), `IncludeChipWidget` (a macro whose body is an `\input`),
  `FigureWidget` (the nomenclature box), `ItemMarkerWidget` and `TextDrawingWidget` (amsrefs entries, Optica's `\bmsection`,
  `\MakeUppercase`), `MathWidget` (formulas). Folded lines (`\markboth`, `\pdfbookmark`, `\patchcmd`, `\suppressfloats`,
  `\movetabledown`, font-size internals) show their source when the caret enters them.
- **Generated gnuplot pictures** are not drawn: the block stays plain, editable source, counted once like a TikZ picture.
- **Click tests.** Each new kind of drawing has a click-to-source test (plain click, Alt-click for formulas and boxes) or a
  caret-reveal test, in `latex-visual-audit11-*.test.ts`.
- **Junk removed.** All 20 junk widgets of the baseline are gone: 8 were formulas with `\scshape` (now drawn), 4 were
  tikzpictures inside an `align` (now source), 3 a sum-integral operator (now drawn), 4 enumerate labels, 1 `\RN`.
- **`noedit=` is 0** in all 133 files, before and after.

## Numbers (left / math / junk / noedit, summed per paper)

| Paper | Before | After |
|---|---|---|
| math.CT 2611.16900 | 6432 / 3106 / 0 / 0 | 533 / 0 / 0 / 0 (104 TikZ pictures and 6 tikz-cd diagrams with named/bent arrows, by design; numbered 4 → 184) |
| physics.atom-ph 2611.23406 | 2470 / 747 / 8 / 0 | 3 / 0 / 0 / 0 (three TikZ figure files, by design) |
| cond-mat.supr-con 2611.31531 | 1491 / 502 / 0 / 0 | 14 / 0 / 0 / 0 (14 gnuplot pictures, one unit each) |
| math.QA 2611.34787 | 595 / 317 / 1 / 0 | 71 / 251 / 0 / 0 (three `tabularx` tables in `align*`, see Open; the 251 are their cells' `$…$` miscounted as formulas) |
| math.LO 2611.31809 | 393 / 45 / 0 / 0 | 217 / 19 / 0 / 0 (8 tikz-cd diagrams, `\ku`, see Open) |
| astro-ph.HE 2611.40357 | 99 / 0 / 0 / 0 | 2 / 0 / 0 / 0 (`\kern`, `\dataset`) |
| physics.flu-dyn 2611.38470 | 87 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| math.RT 2611.39512 | 85 / 5 / 4 / 0 | 130 / 5 / 0 / 0 (4 junk formulas holding tikzpictures are source now, hence more left) |
| math.KT 2611.08266 | 40 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| astro-ph.CO 2611.40383 | 38 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| math.GR 2611.36541 | 35 / 0 / 0 / 0 | 35 / 0 / 0 / 0 (an xymatrix with a turning arrow, by design) |
| q-bio.PE 2611.12989 | 27 / 2 / 0 / 0 | 0 / 0 / 0 / 0 |
| physics.ins-det 2611.28851 | 17 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| math.AT 2611.31337 | 15 / 6 / 0 / 0 | 15 / 6 / 0 / 0 (8 TikZ pictures; `\morC{a,d}` called with one argument too few, `\linebreak` in math) |
| math-ph 2611.41734 | 8 / 0 / 4 / 0 | 0 / 0 / 0 / 0 |
| hep-ph 2611.41886 | 0 / 0 / 3 / 0 | 0 / 0 / 0 / 0 |
| physics.app-ph, physics.optics, physics.plasm-ph | 3 / 0 / 0 / 0 each | 0 / 0 / 0 / 0 |
| physics.bio-ph 2611.26182, math.MG 2611.36482 | 2 / 0 / 0 / 0 each | 0 / 0 / 0 / 0 |
| stat.AP, q-bio.MN, math.GT, math.DS, math.CA, gr-qc | 1 / 0 / 0 / 0 each | 0 / 0 / 0 / 0 |
| 24 papers | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| **Total** | **11851 / 4730 / 20 / 0** | **1020 / 281 / 0 / 0** |

Nearly all of the 1020 left are in formulas and figures holding TikZ, tikz-cd, xymatrix or gnuplot pictures, kept whole
by design (math.CT 533, math.LO 217, math.RT 130, math.GR 35, supr-con 14, math.AT 8), and math.QA's three tables (71).

**Build time.** The merged audit ran next to the Visual test suite, so its times are not comparable with the baseline.
Timed back to back from a `main` worktree and the round branch, two runs each with nothing else running, papers no fix
touched take the same time: stat.CO 26852 4.1 / 3.7 s on main, 4.0 / 4.1 s on the branch; nucl-th 36190 10.1 / 9.4 s and
9.6 / 9.4 s; hep-ph 41886 11.9 / 11.5 s and 10.9 / 11.3 s. math.CT and atom-ph build slower than on main (5.3 s against
1.7 s, 10.6 s against 6.4 s, under load) because main drew almost none of them.

## Issues by area

| Area | Issue (paper) | Result |
|---|---|---|
| Parser | `\def\centerarc[#1](#2)(#3:#4:#5);%` with `{` on the next line (math.CT 16900: 6432 commands, 3106 formulas, `$` pairs misread from the preamble on) | **fixed**: the round-10 `\def` parameter-text patch stopped at the `%`, so the grammar never saw the body's `{`. The scan now goes on past a comment and its line end |
| Macros | `\RN{1}` = `\uppercase\expandafter{\romannumeral #1\relax}` (math.QA 34787: 37 formulas, 1 junk) | **fixed** in formulas and text: `\romannumeral <number>` and `\uppercase`/`\lowercase` of plain letters are evaluated. **Partly**: 17 uses in `\item[Type \RN{1}]` labels stay source |
| Macros | `\DeclareSymbolFont{eltgreek}{OML}{cmssm}{m}{it}` + `\DeclareMathSymbol{\eltsigma}{\mathord}{eltgreek}{"1B}`, `\DeclareMathAlphabet{\mathelt}{OT1}{cmss}{m}{sl}` (atom-ph 23406: 216 formulas) | **fixed**: a symbol font in a standard encoding (OML, OT1, OMS, OMX) reads its slots as that encoding's standard font |
| Macros | `\newcommand{\applicationsubsection}{\@startsection{subsection}{2}…}` (math.MG 36482) | **fixed**: drawn and numbered as a subsection |
| Macros | `\newcommand{\TabDecisions}{\input{tables/…}}` (bio-ph 26182) | **fixed**: the `\input` chip, the file numbered in place |
| Math | `\text{\normalfont\scshape e}` (atom-ph 23406: 230 formulas, 8 junk) | **fixed**: small capitals as `\textsc` draws them (upper case, smaller); `\mdseries` dropped |
| Math | Yoneda よ: `\text{\usefont{U}{min}{m}{n}\symbol{'210}}` (math.LO 31809: 25 formulas) | **fixed** for that font and slot only. `\ku` (`'117`) is left: its glyph could not be established |
| Math | `\xrightarrow[{\raisebox{3.5pt}[0pt][0pt]{\ensuremath{…}}}]` (math.LO) | **fixed**: the box's optional height and depth are dropped |
| Diagrams | tikz-cd: `phantom` with `"\lrcorner", pos=0` (a pullback mark), `->>`, `>->`, `equals`, `shift left/right` (math.LO: 11 diagrams) | **partly**: 3 of 11 drawn; 8 use `from=…`, `crossing over`, `sloped`, a 2×1 corner, or a broken macro |
| Math | mathabx `\obot`, `\bigobot` declared with `\DeclareMathSymbol{…}{2}{matha}{"6B}` (math.QA: 23 formulas) | **fixed**: ⦹, and a large operator with limits. `\DeclareMathSymbol` takes numeric classes 0–7. KaTeX logs that it has no metrics for ⦹ (it still draws) |
| Math | `\DeclareMathOperator*{\SumInt}{\mathchoice{\ooalign{$\displaystyle\sum$\cr…\int…}}…}` (hep-ph 41886: 3 junk) | **fixed**: ∑ with ∫ over it, in all four styles, with limits; the smaller styles' size and raise tweaks are not reproduced |
| Math | tikzpicture in an `align` drawn half-way, raw TikZ in the formula (math.RT 39512: 4 junk) | **fixed**: such a formula stays source whole |
| Math | `\text{\parbox{1.75cm}{\centering source \\ amplitude}}` (astro-ph.HE 40357) | **fixed**: a centred one-column array |
| Math | `\begin{adjustbox}{max width=…} $\displaystyle …$ \end{adjustbox}` in an equation (q-bio.PE 12989) | **fixed**: the formula inside |
| Math | `tabularx` with `X` columns and `bmatrix` cells in an `align*` (math.QA: 3) | **left** |
| Diagrams | xymatrix with a turning arrow ``\ar`r[d]`[llll]…`` (math.GR 36541) | **left**, by design. The agent's test covers a one-row excerpt, which already drew |
| Figures | gnuplot `epslatex` files (supr-con 31531: 14 files, ~105 commands and 36 formulas each) | **fixed**: one unit of source per block, found once per document version |
| Tables | aastex701 `splitdeluxetable*` with a `B` column, `\movetabledown=1 in` (astro-ph.HE: 61 `\colhead`) | **fixed**: drawn as one wide deluxetable (`B` dropped), not as AASTeX's two stacked halves |
| Tables | `\tabcolsep=3pt` inside a `deluxetable*` after `\startlongtable` (astro-ph.CO 40383) | **fixed**: deluxetables take TeX length assignments and `\setlength` |
| Floats | cas `nomenclbox*` with 83 `\nomenclature[A]{$A$}{…}` and `\printnomenclature` (flu-dyn 38470) | **fixed**: a box headed "Nomenclature", two columns, group titles from the document's `\nomgroup`. `\printcredits` folds only when no `\credit` is given |
| Floats | `\suppressfloats[t]` (bio-ph 26182) | **fixed**: folded |
| Bibliography | amsrefs `bibdiv`/`biblist`/`\bib{key}{article}{…}`, `\MR{…}` (math.KT 08266: 19 entries) | **fixed**: "References" heading, `[n]` markers, entries as amsrefs prints them roughly; `\cite` resolves through `readCompiledBibliography` |
| Lists | enumerate package `[\bfseries i.]` gave labels like "\bfseriies i." (math-ph 41734: 4 junk) | **fixed**: the counter letter is the first outside braces and control words; `\bfseries` makes the label bold |
| Lists | `\subitem{+} …` in an `itemize` (ins-det 28851: 17) | **fixed**: an indented line |
| Front matter | `\title{\doctitle}` with `\def` text macros, before `\twocolumn[` (app-ph 33481); svjour3 `\thankstext` (gr-qc 41655; `\thanksref` also mapped); PLOS `\textbf\newline{Title}` (q-bio.MN 34186); jheppub `\emailAdd` (math-ph) | **fixed** |
| Text | `\MakeUppercase{…}` of plain text (math.CA 38476); Optica `backmatter` and `\bmsection` (plasm-ph 30084); `\markboth`, `\pdfbookmark` (optics 40216); `\unskip` (stat.AP); `\patchcmd` (math.DS); `\def\f@size{10}\check@mathfonts` (math-ph) | **fixed**. The period after `\bmsection{X}.` is a guess at Optica's run-in style |
| Text | `\end{restatable}` left when its `\begin` fell in an earlier build piece (math.GT 37808) | **fixed** in the walk's continuation branch. The test passes without the fix (the harness builds in one piece); the full paper's audit confirms it (1 → 0) |

## Fixed on the round branch

- **A misplaced doc comment.** The text agent put `changeCase` between `inlineCodeRange` and its doc comment in
  `text-commands.ts`; moved back.

## Tests

- **Added:** 37 tests in `latex-visual-audit11-{macros,math,floats,text}.test.ts` (5, 10, 8, 14).
- **Whole Visual set after the merges (797 tests):** 791 passed and 6 failed: `audit5-env` (tcolorbox numbering),
  `audit6-pandoc`, `audit8-bib` (REVTeX markers), `gaps-workflow` (spellcheck), `math-coverage` (click on a user-macro
  formula) and `perf` (an edit past a pending piece). All six files pass when run alone (15, 10, 15, 9, 17, 10 tests).
  They lost the asynchronous numbering race under the parallel run, as in rounds 8 to 10. Whether they fail on `main`
  under the same run was not checked.
- **Not rerun:** the whole set was run once, per the compute budget.
- **Not done:** the new tests were not run against the base commit to confirm they fail there (the text agent did so
  for the restatable test, which does not).
- **Static checks:** `tsc --noEmit` is clean; eslint on every changed `.ts`/`.tsx` file is clean.

## Not checked in the running app

No paper was opened in the app. The nomenclature box, the amsrefs entries, the small-capital irrep labels, the
sum-integral and the parbox array were checked only headlessly; layout problems (indents, overlaps, the size of ⦹ and
よ) would not show there.

## Open

- tikz-cd: arrows with `from=…`, `crossing over`, `sloped`, named arrows bent between other arrows (math.CT, math.LO),
  and corners spanning 2×1 cells. Styled or far diagonals and vertical hooks (round 10) are still open as well.
- `tabularx` (with `X` columns) and tables with matrix cells inside display math (math.QA).
- `\RN{1}` in an `\item[…]` label stays source (math.QA: 17).
- `\usefont{U}{min}…\symbol{'117}` (math.LO's `\ku`).
- `splitdeluxetable` is drawn as one wide table rather than as two halves one under the other.
- The audit counts the cells' `$…$` of a table that stays source in display math as misread formulas (math.QA's 251);
  the count says more than the paper shows.
- Carried over from round 10: `\footnote` with its argument on the next line; formulas between `\boldmath` and
  `\unboldmath`; labels written with a counter; siunitx's `\micro`; `\def\(` in the grammar; `subappendices` in article
  classes.
