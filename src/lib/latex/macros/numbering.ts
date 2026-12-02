import type { SyntaxNode, Tree } from "@lezer/common";
import { latexParser as parser } from "../codemirror/latex-parser";
import { hashString, readGroup, readOptional, TEX_GROUPS } from "../../macros/core";
import { definitionExtentAt, equationAlias, includingMacro, isPartLabelMacro, macroAt, readLatexInputs, sectioningMacro, type LatexDefinitions, type LatexMacro } from "./definitions";
import { expandLatexMacros, expandLatexMacroUse, FOOTNOTE_SYMBOLS } from "./expand";
import { readCtable } from "../codemirror/visual/table-model";
import { algorithmLineLabels, readAlgorithm2eBody, readAlgorithmicBody, type AlgorithmSpec } from "../codemirror/visual/algorithm";
import { disabledRegions, discardingMacros, isPairMacro, MATH_ENVIRONMENT, macroEnvironmentRegionAt, macroEnvironmentRegions, regionContaining, structureMacroNames, usesStructureMacro } from "./structure";

/** Definitions whose body is not run where it is written: nothing in it is counted. */
const DEFINITION_START = /^\\(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|[gex]?def|(?:New|Renew|Provide|Declare)(?:Expandable)?DocumentCommand|newenvironment|renewenvironment|NewDocumentEnvironment|RenewDocumentEnvironment)(?![A-Za-z@])/;

/* Numbers as the PDF will show them (docs/latex-visual-editor-plan.md §7.7):
 * one pass over the headings, equations, figures, tables, theorems,
 * footnotes and counter commands of the tree, in document order, with each
 * \label bound to the last number stepped before it in its environment. */

/** "counter": a counter printed in the text (`\theex`, `\arabic{ex}`), its value there. */
export type NumberingKind = "section" | "equation" | "figure" | "table" | "algorithm" | "theorem" | "footnote" | "item" | "listing" | "counter";

export type NumberingEntry = {
  /** Start of the construct: the sectioning command, the environment, the footnote. */
  pos: number;
  kind: NumberingKind;
  number: string | null;
  /** Equation numbers per row of an `align`-like environment (null: not numbered). */
  rows?: Array<string | null>;
  /** Rows numbered by an explicit `\tag`, which KaTeX draws itself (it gets no number slot). */
  tagged?: boolean[];
  level?: number;
  /** Theorem environment name. */
  env?: string;
};

/**
 * `type`: what cleveref calls the label when it is not its kind ("chapter", "subsection", "appendix" after `\appendix`,
 * a `\crefalias`'s type); `anchor`: what hyperref's `\autoref` calls it when not its kind ("chapter", "subsection", and
 * "appendix" for an appendix's chapters, or sections in an article).
 */
export type LabelTarget = { number: string; kind: NumberingKind | "page"; pos: number; env?: string; title?: string; type?: string; anchor?: string };

export type LatexNumbering = {
  entries: NumberingEntry[];
  labels: Map<string, LabelTarget>;
  /** Counter values at the end, to continue in a file included after this one. */
  counters: Record<string, number>;
  appendix: boolean;
  /** False after book's `\frontmatter` or `\backmatter` (until `\mainmatter`): chapters there are not numbered. */
  mainmatter?: boolean;
  /** Equal for equal numbering, so number widgets can tell when to update. */
  fingerprint: string;
};

export const EMPTY_NUMBERING: LatexNumbering = { entries: [], labels: new Map(), counters: {}, appendix: false, fingerprint: "" };

const SECTION_LEVELS: Record<string, number> = { Book: -2, Part: -1, Chapter: 0, Section: 1, SubSection: 2, SubSubSection: 3, Paragraph: 4, SubParagraph: 5 };
const SECTION_COUNTERS = ["chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph"];
const CHAPTER_CLASSES = /^(?:book|report|memoir|scrbook|scrreprt|amsbook|thesis|ut-thesis|mitthesis)$/;
const NUMBERED_EQUATIONS = new Set(["equation", "multline", "dmath", "dseries"]);
const NUMBERED_ROWS = new Set(["align", "alignat", "flalign", "gather", "eqnarray", "IEEEeqnarray", "subeqnarray"]);
const MATH_CONTAINERS = new Set(["DollarMath", "BracketMath", "ParenMath", "EquationEnvironment", "EquationArrayEnvironment", "Math"]);

function roman(value: number) {
  const numerals: Array<[number, string]> = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
  let out = "";
  for (const [amount, numeral] of numerals) while (value >= amount) { out += numeral; value -= amount; }
  return out;
}

function alph(value: number) {
  let out = "";
  for (let n = value; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(97 + ((n - 1) % 26)) + out;
  return out;
}

export function formatCounterValue(value: number, style: "arabic" | "roman" | "Roman" | "alph" | "Alph" | "fnsymbol") {
  // Out of range for letters and numerals (TeX would stop with an error): shown as a number, without the work.
  if (style === "arabic" || !Number.isSafeInteger(value) || value < 1 || ((style === "roman" || style === "Roman") && value > 4999) || (style === "fnsymbol" && value > 9)) return String(value);
  if (style === "fnsymbol") return FOOTNOTE_SYMBOLS[value - 1];
  if (style === "roman") return roman(value);
  if (style === "Roman") return roman(value).toUpperCase();
  if (style === "alph") return alph(value);
  return alph(value).toUpperCase();
}

type Read = (from: number, to: number) => string;

/** The name in `\begin{name}` of an environment node. */
export function environmentName(node: SyntaxNode, read: Read) {
  const begin = node.getChild("BeginEnv");
  const group = begin?.getChild("EnvNameGroup");
  if (!group) return null;
  return read(group.from + 1, group.to - 1).trim();
}

/** Floats a `\caption` numbers, by environment name: starred, wrapped and sideways forms and `algorithm` included. */
export const FLOAT_KINDS: Record<string, "figure" | "table" | "algorithm"> = {
  figure: "figure", "figure*": "figure", wrapfigure: "figure", sidewaysfigure: "figure", "sidewaysfigure*": "figure", SCfigure: "figure", teaserfigure: "figure",
  table: "table", "table*": "table", wraptable: "table", sidewaystable: "table", "sidewaystable*": "table", SCtable: "table",
  // AASTeX's tables, captioned by `\tablecaption` (numbered at the environment).
  deluxetable: "table", "deluxetable*": "table", splitdeluxetable: "table", "splitdeluxetable*": "table",
  algorithm: "algorithm", "algorithm*": "algorithm", algorithm2e: "algorithm",
};

/** KOMA-Script's `\captionabove` and `\captionbelow`: a float's `\caption`. */
export const KOMA_CAPTION = /^\\caption(?:above|below)$/;
/** caption's `\captionof{table}{…}` and KOMA-Script's `\captionaboveof` and `\captionbelowof`. */
export const CAPTION_OF = /^\\caption(?:above|below)?of$/;

/** Set-up a user float environment's opening may hold after the float's `\begin`: layout and size switches, `\setkeys`, `\setlength`. */
const FLOAT_ALIAS_SETUP = /(?:\\(?:centering|raggedright|raggedleft|tiny|scriptsize|footnotesize|small|normalsize|large)(?![A-Za-z@])|\\setkeys\{[^{}]*\}\{[^{}]*\}|\\setlength\\?[A-Za-z@]*(?:\{\\[A-Za-z@]+\})?\{[^{}]*\})*/;

/**
 * The float a user environment is another name for (2611.19192's `\newenvironment{widefigure}{\begin{figure*}[!tp]\setkeys{Gin}{…}}{\end{figure*}}`):
 * its begin code opens a figure or table (with a placement and set-up that draws nothing) and its end code closes it. Null for any other environment.
 */
export function floatAlias(defs: LatexDefinitions, name: string): "figure" | "table" | null {
  const own = defs.environments.get(name);
  if (!own || own.arity || own.spec || own.optional !== undefined || name in FLOAT_KINDS || defs.theorems.has(name)) return null;
  const plain = (code: string) => stripTexComments(code).replace(/\s+/g, "");
  const opening = new RegExp(`^\\\\begin\\{(figure|table)\\*?\\}(?:\\[[^\\]{}]*\\])?${FLOAT_ALIAS_SETUP.source}$`).exec(plain(own.begin));
  if (!opening) return null;
  return new RegExp(`^\\\\end\\{${opening[1]}\\*?\\}$`).test(plain(own.end)) ? (opening[1] as "figure" | "table") : null;
}

/** The kind of float an environment node is (its `\caption` numbers a figure, table or algorithm), or null. `defs` lets a user environment that wraps a float be one. */
export function floatKind(node: SyntaxNode, read: Read, defs?: LatexDefinitions): "figure" | "table" | "algorithm" | null {
  if (node.name !== "FigureEnvironment" && node.name !== "TableEnvironment" && node.name !== "Environment") return null;
  const env = environmentName(node, read) ?? "";
  return FLOAT_KINDS[env] ?? (node.name === "Environment" && defs ? floatAlias(defs, env) : null) ?? (node.name === "FigureEnvironment" && !/^sub/.test(env) ? "figure" : node.name === "TableEnvironment" && !/^sub/.test(env) ? "table" : null);
}

/**
 * thmtools' `\begin{restatable}[note]{theorem}{name}`: the theorem environment it typesets, its note and where its
 * opening ends (relative to the environment's start); null for any other environment.
 */
export function restatableTheorem(node: SyntaxNode, read: Read) {
  const head = /^\\begin\s*\{restatable\*?\}\s*(?:\[((?:[^\][{}]|\{[^{}]*\})*)\])?\s*\{([^{}]+)\}\s*\{([^{}]+)\}/.exec(read(node.from, Math.min(node.to, node.from + 600)));
  return head ? { env: head[2].trim(), note: head[1]?.trim() || null, name: head[3].trim(), length: head[0].length } : null;
}

/** Environments around a theorem's text that only frame it (mdframed's box, framed's rule): dropped when it is drawn. */
const THEOREM_FRAMES = /^(?:mdframed|framed|oframed|shaded\*?|snugshade\*?|leftbar|tcolorbox)$/;

/**
 * A user environment whose code is a theorem, perhaps in frames (the book 2403.14606's 212 `boxdef`s:
 * `\newenvironment{boxdef}[1]{\begin{definition}[#1]\begin{mdframed}[style=defsty]}{\end{mdframed}\end{definition}}`):
 * the theorem's environment and its note as the begin code (arguments substituted) gives it. Null for any other code.
 */
export function wrappedTheorem(begin: string, end: string, defs: LatexDefinitions): { env: string; note: string | null } | null {
  const plain = (code: string) => stripTexComments(code).replace(/\s+/g, "");
  const opening = /^\\begin\{([^{}]+)\}(?:\[((?:[^\][{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\])?((?:\\begin\{[^{}]+\}(?:\[[^\]]*\])?)*)$/.exec(plain(begin));
  if (!opening || !defs.theorems.has(opening[1])) return null;
  const frames = [...opening[3].matchAll(/\\begin\{([^{}]+)\}/g)].map((match) => match[1]);
  if (frames.some((frame) => !THEOREM_FRAMES.test(frame))) return null;
  // The end code closes the frames and then the theorem.
  if (plain(end) !== [...frames].reverse().concat(opening[1]).map((name) => `\\end{${name}}`).join("")) return null;
  // The note as written (spaces kept): read again from the code.
  const note = opening[2] === undefined ? null : /\\begin\s*\{[^{}]+\}\s*\[((?:[^\][{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\]/.exec(stripTexComments(begin))?.[1].trim() || null;
  return { env: opening[1], note };
}

/** `longtable` and `xltabular`: tables that are their own float, with a caption and head and foot rows. */
export function isLongTable(node: SyntaxNode, read: Read) {
  return /^(?:longtable|xltabular)\*?$/.test(environmentName(node, read) ?? "");
}

/** Splits an align-like body into rows at `\\` outside braces and nested environments. */
export function splitMathRows(body: string) {
  const rows: string[] = [];
  let depth = 0;
  let environments = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char === "%") { const end = body.indexOf("\n", i); i = end < 0 ? body.length : end; continue; }
    if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === "\\") {
      if (body.startsWith("\\begin", i)) environments++;
      else if (body.startsWith("\\end", i)) environments--;
      else if (body[i + 1] === "\\" && depth === 0 && environments === 0) {
        rows.push(body.slice(start, i));
        i++;
        // `\\[2pt]` and `\\*` belong to the break.
        if (body[i + 1] === "*") i++;
        const spacing = /^\s*\[[^\]]*\]/.exec(body.slice(i + 1));
        if (spacing) i += spacing[0].length;
        start = i + 1;
        continue;
      }
      i++;
    }
  }
  rows.push(body.slice(start));
  return rows;
}

/** TeX source without its `%` comments (an escaped `\%` stays). */
export function stripTexComments(text: string) {
  return text.includes("%") ? text.replace(/(^|[^\\])((?:\\\\)*)%[^\n]*/g, "$1$2") : text;
}

/** amsmath ignores a `\\` right before `\end{align}`; eqnarray makes it an empty, numbered row. */
function dropTrailingBreak(env: string, rows: string[]) {
  if (env !== "eqnarray" && rows.length > 1 && !rows[rows.length - 1].trim()) rows.pop();
  return rows;
}

const ENUM_COUNTERS = ["enumi", "enumii", "enumiii", "enumiv"];
/** LaTeX's own counters a document may print (`\thesection`, `\arabic{figure}`). */
export const PRINTABLE_COUNTERS = new Set([...SECTION_COUNTERS, "part", "equation", "figure", "table", "footnote", "algorithm", "lstlisting", ...ENUM_COUNTERS]);

/** enumitem's counter placeholders in a label (`\arabic*`, `\alph*`, `\Roman*`, and the list level's own `\arabic{enumii}`) as the item's value. */
function fillEnumitemCounter(label: string, count: number, depth: number) {
  const value = (style: string) => formatCounterValue(count, style as "arabic" | "alph" | "Alph" | "roman" | "Roman");
  return label.replace(/\\(arabic|alph|Alph|roman|Roman)\*/g, (_, style: string) => value(style))
    .replace(/\\(arabic|alph|Alph|roman|Roman)\s*\{\s*(enum(?:i|ii|iii|iv))\s*\}/g, (whole, style: string, counter: string) => (counter === ENUM_COUNTERS[depth - 1] ? value(style) : whole));
}

const LABEL_FONT_SWITCHES = /\\(?:normalfont|upshape|itshape|slshape|scshape|bfseries|mdseries|rmfamily|sffamily|ttfamily|normalsize|bf|it|rm|sf|tt|sl|sc|em)(?![A-Za-z@])\s*/g;
const LABEL_FONT_WRAPPERS = /\\(?:textup|textnormal|textrm|textmd|textit|textbf|textsl|textsc|textsf|texttt|emph)\s*\{([^{}]*)\}/g;
/** The switches that restore the default upright text a marker has anyway: dropping them changes nothing drawn. */
const NEUTRAL_FONT_SWITCHES = /\\(?:normalfont|upshape|rmfamily|mdseries|normalsize)(?![A-Za-z@])\s*/g;
const NEUTRAL_FONT_WRAPPERS = /\\(?:textup|textnormal|textrm|textmd)\s*\{([^{}]*)\}/g;

/**
 * A list label's font switches outside formulas: dropped. `all` (a `\ref` chip, which is plain text): every switch and
 * wrapper. Otherwise (an item's marker, which the walk draws as LaTeX): only the neutral ones (`\normalfont(\roman*)`,
 * `\textup{(\alph*)}`, math.GR 2611.14085), so `\textbf{\alph*)}` stays bold.
 */
export function dropLabelFonts(label: string, all = true) {
  if (!label.includes("\\")) return label;
  const switches = all ? LABEL_FONT_SWITCHES : NEUTRAL_FONT_SWITCHES;
  const wrappers = all ? LABEL_FONT_WRAPPERS : NEUTRAL_FONT_WRAPPERS;
  return label.split(/(\$[^$]*\$)/).map((part, index) => {
    if (index % 2) return part;
    let text = part.replace(switches, "");
    for (let guard = 0; guard < 4; guard++) {
      const next = text.replace(wrappers, "$1");
      if (next === text) break;
      text = next;
    }
    return text;
  }).join("");
}

/** Whether a label has a command outside formulas: a marker or `\ref` chip cannot show it. */
function hasRawCommand(label: string) {
  return label.split(/(\$[^$]*\$)/).some((part, index) => !(index % 2) && /\\[A-Za-z]/.test(part));
}

/** A label's grouping braces (`{(\roman*)}`) only group: gone, unless it has commands or math, which need them (`$L_{10}$`). */
function withoutLabelBraces(label: string) {
  return /[\\$]/.test(label) ? label : label.replace(/[{}]/g, "");
}

/**
 * An equation's `\tag{\textbf{i}}` as the text a reference prints (math.AP 2611.12463): styles outside a formula give their
 * text (a chip is plain text), so `\ref` never shows a raw command; a formula (`$\mathcal{I}$`) stays.
 */
export function plainTagText(tag: string) {
  return tag.split(/(\$[^$]*\$)/).map((part, index) => {
    if (index % 2) return part;
    let text = part;
    for (let guard = 0; guard < 6; guard++) {
      const next = text
        .replace(/\\(?:textbf|textit|textrm|textup|textsl|textsf|texttt|textsc|textmd|textnormal|emph|text|mbox)\s*\{([^{}]*)\}/g, "$1")
        .replace(/\{\s*\\(?:bf|it|rm|sf|tt|sl|em|sc)\s+([^{}]*)\}/g, "$1");
      if (next === text) break;
      text = next;
    }
    return text;
  }).join("");
}

/** The label an `enumerate` item shows: `1.`, `(a)`, or a custom `[(i)]` / `label=(\alph*)` template. */
export function enumerateItemLabel(count: number, depth: number, template: string | null) {
  if (template && template.includes("\\")) {
    // Neutral font switches change nothing drawn: dropped. The walk draws the rest as LaTeX or leaves it as written.
    const keyed = /(?:^|,)\s*label\s*=/.test(template);
    const cleaned = keyed ? template.replace(/((?:^|,)\s*label\s*=\s*)(\{(?:[^{}]|\{[^{}]*\})*\}|[^,]*)/, (_, key: string, value: string) => key + dropLabelFonts(value, false)) : dropLabelFonts(template, false);
    return enumerateItemLabelFor(count, depth, cleaned);
  }
  return enumerateItemLabelFor(count, depth, template);
}

/** The enumerate package's counter in a label: the first of `1 a A i I` outside braces and not inside a control word (`\bfseries i.`: the `i` after it). */
function enumerateCounterToken(label: string): { 0: string; index: number } | null {
  let depth = 0;
  for (let i = 0; i < label.length; i++) {
    const char = label[i];
    if (char === "\\") {
      const word = /^[A-Za-z@]+/.exec(label.slice(i + 1));
      i += word ? word[0].length : 1;
    } else if (char === "{") depth++;
    else if (char === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && "1aAiI".includes(char)) return { 0: char, index: i };
  }
  return null;
}

function enumerateItemLabelFor(count: number, depth: number, template: string | null) {
  if (template) {
    // enumerate's `[(i)]` and enumitem's `label=(\alph*)`.
    const keyed = /(?:^|,)\s*label\s*=/.test(template);
    const label = keyed ? listOptionMap(template).get("label")?.trim() ?? null : /=/.test(template) ? null : template;
    if (label !== null && label !== undefined) {
      const starred = fillEnumitemCounter(label, count, depth);
      if (starred !== label) return withoutLabelBraces(starred);
      // enumitem's `label=` is literal without a `\arabic*` (`label=$(\star)$`, `label=--`): its letters are not counters.
      if (keyed) return withoutLabelBraces(label);
      const token = enumerateCounterToken(label);
      if (token) {
        const style = token[0] === "1" ? "arabic" : token[0] === "a" ? "alph" : token[0] === "A" ? "Alph" : token[0] === "i" ? "roman" : "Roman";
        return label.slice(0, token.index) + formatCounterValue(count, style) + label.slice(token.index + 1);
      }
    }
  }
  const style = (["arabic", "alph", "roman", "Alph"] as const)[Math.min(3, depth - 1)];
  const value = formatCounterValue(count, style);
  return depth === 2 ? `(${value})` : `${value}.`;
}

/**
 * What `\ref` shows for an item: LaTeX's `\p@enumii\theenumii` and so on
 * (`1a`, `1(a)i`) by default; with a custom label, enumitem's `ref=` or the
 * label itself. `counts` are the item numbers of the enclosing enumerate
 * levels, outermost first, ending with this item's.
 */
export function enumerateItemReference(counts: number[], templates: Array<string | null>) {
  const depth = counts.length;
  const template = templates[depth - 1];
  if (template) {
    const ref = /(?:^|,)\s*ref\s*=\s*([^,]+)/.exec(template)?.[1]?.trim();
    const shown = ref ? withoutLabelBraces(fillEnumitemCounter(dropLabelFonts(ref), counts[depth - 1], depth)) : dropLabelFonts(enumerateItemLabel(counts[depth - 1], depth, template)).replace(/\.$/, "");
    // A `\ref` chip is plain text: a command it cannot show (outside a formula) falls back to LaTeX's own item reference.
    if (!hasRawCommand(shown)) return shown;
  }
  const [first, second, third, fourth] = counts;
  if (depth === 1) return formatCounterValue(first, "arabic");
  if (depth === 2) return `${first}${formatCounterValue(second, "alph")}`;
  if (depth === 3) return `${first}(${formatCounterValue(second, "alph")})${formatCounterValue(third, "roman")}`;
  return `${first}(${formatCounterValue(second, "alph")})${formatCounterValue(third, "roman")}${formatCounterValue(fourth, "Alph")}`;
}

/** A list's `[key=value, flag]` options, split at top-level commas: each key with its value (braces removed), or null for a flag. */
export function listOptionMap(text: string) {
  const options = new Map<string, string | null>();
  let depth = 0;
  let start = 0;
  const add = (part: string) => {
    const equals = part.indexOf("=");
    const key = (equals < 0 ? part : part.slice(0, equals)).trim();
    if (key) options.set(key, equals < 0 ? null : part.slice(equals + 1).trim().replace(/^\{([\s\S]*)\}$/, "$1").trim());
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") i++;
    else if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === "," && depth === 0) { add(text.slice(start, i)); start = i + 1; }
  }
  add(text.slice(start));
  return options;
}

/** Whether a list's options continue or start its numbering elsewhere than 1 (enumitem's `resume`, `series`, `start`). */
export const LIST_CONTINUES = /(?:^|,)\s*(?:resume\*?|series|start)\s*(?:[=,]|$)/;

/**
 * Where an enumerate list starts counting, by enumitem's options: `start=5` (its first item is 5), `resume` (after the
 * last list of its name), `resume=s` and `resume*=s` (after the series `s` a list named with `series=s`), and `resume*`,
 * which takes that list's options too. `saved`: what each list name (`env:enumerate`) and series (`series:s`) ended at.
 */
export function enumitemListStart(options: string | null, env: string, saved: ReadonlyMap<string, { count: number; template: string | null }>) {
  if (!options || !LIST_CONTINUES.test(options)) return { count: 0, template: options, series: null as string | null, adjusted: false };
  const map = listOptionMap(options);
  let count = 0;
  let template: string | null = options;
  const resumeKey = map.has("resume*") ? "resume*" : map.has("resume") ? "resume" : null;
  if (resumeKey) {
    const series = map.get(resumeKey);
    const previous = saved.get(series ? `series:${series}` : `env:${env}`);
    if (previous) {
      count = previous.count;
      // `resume*` repeats the previous list's options (its label), unless this one gives its own.
      if (resumeKey === "resume*" && previous.template && !/(?:^|,)\s*label\s*=/.test(options)) template = `${previous.template},${options}`;
    }
  }
  const start = Number(map.get("start"));
  if (map.get("start") && Number.isInteger(start)) count = start - 1;
  return { count, template, series: map.get("series") || null, adjusted: true };
}

function stripTitle(text: string) {
  return text.replace(/\\(?:textbf|textit|emph|texttt|textsc|mathrm|mbox|textrm|textsf)\s*/g, "").replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
}

/** A `key=value` list (`caption={A, B},label=lst:x`): the values without their outer braces, by key. */
function keyValues(text: string) {
  const values = new Map<string, string>();
  const add = (part: string) => {
    const equals = part.indexOf("=");
    if (equals > 0) values.set(part.slice(0, equals).trim(), part.slice(equals + 1).trim().replace(/^\{([\s\S]*)\}$/, "$1").trim());
  };
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") i++;
    else if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === "," && depth === 0) { add(text.slice(start, i)); start = i + 1; }
  }
  add(text.slice(start));
  return values;
}

/** What a label after `\refstepcounter{counter}` refers to: `\refstepcounter{table}` makes a table label. */
function counterKind(counter: string): NumberingKind {
  if (SECTION_COUNTERS.includes(counter) || counter === "part") return "section";
  if (counter === "equation" || counter === "figure" || counter === "table" || counter === "algorithm" || counter === "footnote") return counter;
  if (/^enum(?:i|ii|iii|iv)$/.test(counter)) return "item";
  return "theorem";
}

export type NumberingStart = {
  /** Counter values where the file is included (a chapter of a main file). */
  counters: Record<string, number>;
  appendix: boolean;
  mainmatter?: boolean;
  /** The numbers of the labels in the whole document (other chapters' too), without positions: references to them resolve. */
  labels?: Array<[string, LabelTarget]>;
  /** Top counters (`chapter`, `section`) whose `\the…` the main file made after its `\appendix`: it applies, not the letters. */
  appendixFormats?: string[];
};

/** A file the document `\input`s or `\include`s, parsed: its counters advance the document's. */
export type IncludedFile = { tree: Tree; read: Read };

/**
 * What numbering an included file did, by the state it was included in: the same file from the same counters, formats
 * and label target does the same again, so a main file's numbering after a pause in typing does not walk all its
 * chapters again (the thesis 1709.01953's 15, 17–80 ms each time). `nested`: the files it included in turn.
 */
type IncludedResult = {
  key: string; nested: Array<[string, IncludedFile | null]>; counters: Array<[string, number]>; within: Array<[string, string]>; prefix: Array<[string, string]>;
  appendix: boolean; appendixMoved: boolean; labels: Array<[string, LabelTarget]>; target: LabelTarget | null;
  /** `\mainmatter`/`\backmatter`, `\appendix` for cleveref and `\crefalias` in the file (or files it includes). */
  mainmatter: boolean; cleverefAppendix: boolean; crefAliases: Array<[string, string]>;
};
const includedResults = new WeakMap<IncludedFile, IncludedResult[]>();

export type NumberingOptions = {
  start?: NumberingStart | null;
  /** The files `\input{name}` and `\include{name}` read, by name as written (see definitions.ts `loadKey`); null when unknown. */
  includes?: ((name: string) => IncludedFile | null) | null;
};

/** Whether a text has a `\chapter` outside comments: only classes with chapters define it. */
function usesChapters(text: string) {
  return text.includes("\\chapter") && /\\chapter\*?\s*[[{]/.test(stripTexComments(text));
}

/**
 * Whether the document is numbered by chapters: a known class, or one that defines `\chapter` (a custom class
 * built on amsbook or book), which the document shows by using it, here or in a file it includes.
 */
function chapterNumbered(tree: Tree, read: Read, text: () => string, defs: LatexDefinitions, options: NumberingOptions) {
  if (CHAPTER_CLASSES.test(defs.documentClass ?? "")) return true;
  // A file of a book whose main file has numbered chapters before it (the book 2403.14606's nowfnt class).
  if (options.start?.counters.chapter) return true;
  if (usesChapters(text())) return true;
  if (!options.includes) return false;
  let found = false;
  let looked = 0;
  tree.iterate({
    enter(ref) {
      if (found || looked >= 40) return false;
      if (ref.name !== "Input" && ref.name !== "Include" && ref.name !== "Subfile") return undefined;
      const argument = ref.node.getChild("InputArgument") ?? ref.node.getChild("IncludeArgument") ?? ref.node.getChild("SubfileArgument");
      const file = argument ? options.includes?.(read(argument.from + 1, argument.to - 1).trim()) : null;
      looked++;
      if (file && usesChapters(file.read(0, file.tree.length))) found = true;
      return false;
    },
  });
  return found;
}

/**
 * The value of a `\setcounter` amount: a number, or `\value{c}` (with sums: `\value{figtemp}+1`), as SIAM's insets save
 * and restore the figure counter; NaN for anything else.
 */
function counterExpression(text: string, value: (name: string) => number) {
  const replaced = text.replace(/\\value\s*\{\s*([A-Za-z@*]+)\s*\}|\\c@([A-Za-z@]+)/g, (_, name?: string, internal?: string) => String(value((name ?? internal)!))).replace(/\s+/g, "");
  if (!/^[-+]?\d+(?:[-+]\d+)*$/.test(replaced)) return Number.NaN;
  return replaced.match(/[-+]?\d+/g)!.reduce((sum, term) => sum + Number(term), 0);
}

/** A counter format's text as typeset: primes written in math (`1$^\prime$`, BJS's assumptions) are ′. */
function plainFormatText(text: string) {
  return text.replace(/\$\s*(?:\^\s*(?:\\prime|\{\s*\\prime\s*\})|')\s*\$/g, "′").replace(/\\ensuremath\s*\{\s*\^\s*\\prime\s*\}/g, "′");
}

/** A heading wrapped in a colour (math-ph 2611.15304's `\textcolor{blue!55!black}{\section{Introduction}}`): the grammar reads the
 * heading in the argument as an error, so it is read here from the text. The parts are absolute positions; null when the argument is not just a heading. */
export function coloredHeading(node: SyntaxNode, read: Read) {
  if (node.name !== "TextColorCommand") return null;
  const argument = node.getChild("TextArgument");
  if (!argument || argument.to !== node.to) return null;
  const text = read(argument.from, argument.to);
  const head = /^\{\s*\\(chapter|section|subsection|subsubsection|paragraph|subparagraph|part)(\*?)\s*(?:\[[^\]]*\]\s*)?\{/.exec(text);
  if (!head) return null;
  const open = head[0].length - 1;
  const title = readGroup(text, open, TEX_GROUPS);
  if (!title || !/^\s*\}$/.test(text.slice(title.end))) return null;
  const names = ["part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph"];
  const index = names.indexOf(head[1]);
  return {
    command: head[1], name: ["Part", "Chapter", "Section", "SubSection", "SubSubSection", "Paragraph", "SubParagraph"][index], starred: head[2] === "*", level: index - 1,
    ctrlFrom: argument.from + 1 + (/^\{\s*/.exec(text)![0].length - 1), titleFrom: argument.from + open + 1, titleTo: argument.from + title.end - 1,
  };
}

/**
 * The `\textcolor{c}{` before a heading the grammar read whole (after a blank line it is a real heading, the colour's braces around it
 * stray): where the wrapper starts and ends, and its colour. Null when the heading is not alone in a colour's braces.
 */
export function colorWrapper(read: Read, from: number, titleEnd: number) {
  const base = Math.max(0, from - 120);
  const before = /\\textcolor\s*\{([^{}]*)\}\s*\{\s*$/.exec(read(base, from));
  const close = before ? /^\s*\}/.exec(read(titleEnd, titleEnd + 40)) : null;
  return before && close ? { start: base + before.index, color: before[1], end: titleEnd + close[0].length } : null;
}

/** The node types the numbering visitor acts on (besides the sectioning ones, `SECTION_LEVELS`). */
const NUMBERED_NODES = new Set([
  "TextColorCommand", "FigureEnvironment", "TableEnvironment", "Environment", "VerbatimEnvironment", "Comment", "TikzPictureEnvironment", "Let", "UnknownCommand", "Input", "Include",
  "Subfile", "Maketitle", "FootnoteCommand", "EndnoteCommand", "EquationEnvironment", "EquationArrayEnvironment", "DollarMath", "BracketMath", "ParenMath",
  "TabularEnvironment", "Caption", "ListEnvironment", "Item", "Label",
]);

/** Numbers the document. `read` gives the text of a range of the document `tree` belongs to. */
export function computeLatexNumbering(tree: Tree, read: Read, defs: LatexDefinitions, options: NumberingOptions = {}): LatexNumbering {
  // The whole document as one string, made once and only when something needs it (a long document is not copied three times).
  const mainRead = read;
  let wholeText: string | null = null;
  const mainText = () => wholeText ??= mainRead(0, tree.length);
  const chapters = chapterNumbered(tree, read, mainText, defs, options);
  const counters = new Map<string, number>(Object.entries(options.start?.counters ?? {}));
  // `\setcounter{secnumdepth}{n}` in the body is a counter; in the preamble, a definition.
  const secnumdepth = () => (counters.has("secnumdepth") ? counters.get("secnumdepth")! : defs.secnumdepth ?? (chapters ? 2 : 3));
  const within = new Map<string, string>([...defs.counterWithin]);
  // The counters printed with their parent's number first (`\thefigure` is `\thechapter.\arabic{figure}` in a book);
  // resetting is separate: a book's footnotes restart each chapter but print alone.
  const prefix = new Map<string, string>([...defs.counterPrefix]);
  if (chapters) for (const name of ["equation", "figure", "table", "footnote", "lstlisting"]) if (!within.has(name)) { within.set(name, "chapter"); if (name !== "footnote") prefix.set(name, "chapter"); }
  for (const theorem of defs.theorems.values()) if (theorem.within && theorem.counter === theorem.name) { within.set(theorem.name, theorem.within); prefix.set(theorem.name, theorem.within); }
  // tcolorbox's `auto counter` boxes (`\newtcolorbox[auto counter,number within=section]{Name}`): a counter each, printed with its parent's number first.
  for (const [name, box] of defs.boxes ?? []) if (box.counter && box.within) { within.set(`tcb@${name}`, box.within); prefix.set(`tcb@${name}`, box.within); }
  for (let i = 1; i < SECTION_COUNTERS.length; i++) { within.set(SECTION_COUNTERS[i], SECTION_COUNTERS[i - 1]); prefix.set(SECTION_COUNTERS[i], SECTION_COUNTERS[i - 1]); }
  if (!chapters) { within.delete("section"); prefix.delete("section"); }
  // A counter numbered within itself, directly or through others (`\numberwithin{equation}{equation}`), is
  // an error in TeX: drop the edge that closes the cycle so stepping and formatting stay finite.
  for (const map of [within, prefix]) {
    for (const counter of [...map.keys()]) {
      const seen = new Set<string>([counter]);
      for (let parent = map.get(counter); parent !== undefined; parent = map.get(parent)) {
        if (seen.has(parent)) { map.delete(counter); break; }
        seen.add(parent);
      }
    }
  }
  let appendix = options.start?.appendix ?? false;
  /**
   * book's `\frontmatter` and `\backmatter` number no chapter (a thesis's Preface, a book's Index) and `\mainmatter`
   * numbers them again, from 1 (the front matter's stepped nothing); memoir's number no heading at all (secnumdepth -10).
   */
  let mainmatter = options.start?.mainmatter ?? true;
  const memoir = defs.documentClass === "memoir";
  /** cleveref's `\crefalias{section}{appsec}`: a counter's labels are referred to as that type from here on (Econometrica's appendices). */
  const crefAliases = new Map<string, string>();
  /** Whether `\appendix` ran (not the appendix package's `appendices`, which leaves cleveref's types alone). */
  let cleverefAppendix = !!options.start?.appendix;
  /**
   * What `\cref` and `\autoref` call a heading's label: its counter, or the type a `\crefalias` gives it; after
   * `\appendix`, cleveref's "appendix" ("subappendix" a level down) and hyperref's "appendix" at the top level.
   */
  const headingNames = (counter: string): { type?: string; anchor?: string } => {
    const levels = chapters ? ["chapter", "section", "subsection", "subsubsection"] : ["section", "subsection", "subsubsection"];
    const depth = appendix ? levels.indexOf(counter) : -1;
    const plain = cleverefAppendix && depth >= 0 ? `${"sub".repeat(depth)}appendix` : counter;
    const type = crefAliases.get(plain) ?? plain;
    const anchor = depth === 0 ? "appendix" : counter;
    // A section's are its kind's: left out.
    return { ...(type !== "section" ? { type } : {}), ...(anchor !== "section" ? { anchor } : {}) };
  };
  /** Open `subequations` environments: their equations are numbered 3a, 3b. */
  const subequations: Array<{ node: number; parent: string; saved: number }> = [];
  /** Open `subappendices` environments (the appendix package, in a chapter): their sections are 1.A, 1.B, the chapter's appendices. */
  const subappendices: Array<{ node: number; saved: [number, number] }> = [];

  /**
   * Counters made to count as another by `\let\c@lemmaL\c@theorem` (the register of one set to the other's): they share
   * its count, so a lemma and a theorem are numbered in one sequence. Read from the preamble's and from the body's `\let`.
   */
  const aliases = new Map<string, string>();
  const canonical = (name: string) => {
    for (let guard = 0; guard < 8 && aliases.has(name); guard++) name = aliases.get(name)!;
    return name;
  };
  const aliasCounter = (alias: string, target: string) => {
    const base = canonical(target);
    if (base !== alias) aliases.set(alias, base);
  };
  for (const [name, list] of defs.macros) {
    const alias = /^c@(.+)$/.exec(name);
    let macro: LatexMacro | undefined;
    for (const item of list) if (item.pos < 0 && item.end === undefined) macro = item;
    const target = macro && macro.alias ? /^\\c@([A-Za-z@]+)$/.exec(macro.body.trim()) : null;
    if (alias && target) aliasCounter(alias[1], target[1]);
  }
  const value = (name: string) => counters.get(canonical(name)) ?? 0;
  const reset = (name: string) => {
    for (const [counter, parent] of within) if (parent === name) { counters.set(counter, 0); reset(counter); }
  };
  const step = (name: string) => { name = canonical(name); counters.set(name, value(name) + 1); reset(name); };
  const formatting = new Set<string>();
  /** Counters AASTeX's `\restartappendixnumbering` numbers after the appendix's letter. */
  const appendixNumbered = new Set<string>();
  /**
   * Where in the open file numbering has got to: a counter is printed with the `\the…` definition in force
   * there, as TeX does (an appendix's `\renewcommand{\thesection}{B}` does not reach back to the introduction).
   * In an included file or a macro's expansion, the position of the `\input` or the macro use.
   */
  let here = 0;
  /** Where `\appendix` was: a `\thesection` made before it (a class's `\def\thesection{\arabic{section}}`) gives way to letters. */
  let appendixAt = options.start?.appendix ? 0 : Number.POSITIVE_INFINITY;
  /** A document's own `\renewcommand{\theequation}{…}`: its counter commands evaluated, "?" when it uses anything else. */
  const customFormat = (name: string): string | undefined => {
    const macro = macroAt(defs, `the${name}`, here);
    if (!macro) return undefined;
    if (appendix && name === (chapters ? "chapter" : "section") && macro.pos < appendixAt && !(macro.pos < 0 && options.start?.appendixFormats?.includes(name))) return undefined;
    if (macro.arity || macro.unsupported || formatting.has(name)) return "?";
    formatting.add(name);
    try {
      // `\fnsymbol{footnote}` and LaTeX's internal `\@fnsymbol\c@footnote` too.
      const text = plainFormatText(macro.body).replace(/\\@?(arabic|roman|Roman|alph|Alph|fnsymbol)\s*(?:\{\s*([A-Za-z@]+)\s*\}|\\c@([A-Za-z@]+))|\\the([A-Za-z@]+)|\\relax|[{}]/g, (_whole, style?: "arabic" | "roman" | "Roman" | "alph" | "Alph" | "fnsymbol", counter?: string, internal?: string, other?: string) => {
        if (style && (counter ?? internal)) return formatCounterValue(value((counter ?? internal)!), style);
        if (other) return format(other);
        return "";
      });
      return /\\|\?/.test(text) ? "?" : text.trim();
    } finally {
      formatting.delete(name);
    }
  };
  const format = (name: string, depth = 0): string => {
    // subequations redefines \theequation as \theparentequation\alph{equation}.
    const top = subequations[subequations.length - 1];
    if (name === "equation" && top) return `${top.parent}${formatCounterValue(value(name), "alph")}`;
    const custom = customFormat(name);
    if (custom !== undefined) return custom;
    if (name === "section" && subappendices.length && depth < 8) return `${format("chapter", depth + 1)}.${formatCounterValue(value(name), "Alph")}`;
    // After AASTeX's `\restartappendixnumbering`: the appendix's letter, then the number (A1).
    if (appendixNumbered.has(name) && depth < 8) return `${format(chapters ? "chapter" : "section", depth + 1)}${value(name)}`;
    const own = name === "part" ? formatCounterValue(value(name), "Roman")
      : appendix && ((chapters && name === "chapter") || (!chapters && name === "section")) ? formatCounterValue(value(name), "Alph")
        : String(value(name));
    const parent = prefix.get(name);
    // \thesubsection is \thesection.\arabic{subsection}, and so on; a section in a chapter class starts with the chapter.
    if (!parent || (parent === "chapter" && !chapters) || depth > 8) return own;
    return `${format(parent, depth + 1)}.${own}`;
  };

  const entries: NumberingEntry[] = [];
  // Labels of the other files of the document (a chapter's references to another), overridden by this file's own.
  const labels = new Map<string, LabelTarget>((options.start?.labels ?? []).map(([key, target]) => [key, { ...target, pos: -1 }]));
  /**
   * What an include or a macro expansion wrote to `labels`: each key it touched with the value it had before (undefined: it
   * was not there), innermost last. Visiting these keys replaces comparing a copy of the whole map with the map itself.
   */
  const labelJournals: Array<Map<string, LabelTarget | undefined>> = [];
  const setLabel = (key: string, target: LabelTarget) => {
    for (const journal of labelJournals) if (!journal.has(key)) journal.set(key, labels.get(key));
    labels.set(key, target);
  };
  // The label target: sections set it globally; environments push a scope.
  let globalTarget: LabelTarget | null = null;
  const scopes: Array<{ node: number; target: LabelTarget | null }> = [];
  const currentTarget = () => scopes.length ? scopes[scopes.length - 1].target : globalTarget;
  const setTarget = (target: LabelTarget) => { if (scopes.length) scopes[scopes.length - 1].target = target; else globalTarget = target; };
  const lists: Array<{ enumerate: boolean; count: number; depth: number; template: string | null; name?: string; series?: string | null; adjusted?: boolean }> = [];
  /** What each enumerate list name and enumitem series ended at, for a later list's `resume`. */
  const savedLists = new Map<string, { count: number; template: string | null }>();
  /** A list, started by its options (`resume`, `start=`), as the innermost one. */
  const pushList = (enumerate: boolean, depth: number, name: string, options: string | null) => {
    const start = enumerate ? enumitemListStart(options, name, savedLists) : { count: 0, template: options, series: null, adjusted: false };
    lists.push({ enumerate, count: start.count, depth, template: start.template, name, series: start.series, adjusted: start.adjusted });
  };
  const popList = () => {
    const list = lists.pop();
    if (!list?.enumerate || !list.name) return;
    savedLists.set(`env:${list.name}`, { count: list.count, template: list.template });
    if (list.series) savedLists.set(`series:${list.series}`, { count: list.count, template: list.template });
  };
  /** The parts of the current linguex example so far (`\a.`, `\b.`). */
  let exampleParts = 0;
  /** The enumerate list a counter `enumi`…`enumiv` belongs to, innermost first. */
  const enumerateList = (counter: string) => {
    const depth = ENUM_COUNTERS.indexOf(counter) + 1;
    if (!depth) return null;
    for (let i = lists.length - 1; i >= 0; i--) if (lists[i].enumerate && lists[i].depth === depth) return lists[i];
    return null;
  };
  const itemTarget = (list: (typeof lists)[number], pos: number): LabelTarget => {
    const enclosing = lists.filter((item) => item.enumerate && lists.indexOf(item) <= lists.indexOf(list));
    return { number: enumerateItemReference(enclosing.map((item) => item.count), enclosing.map((item) => item.template)), kind: "item", pos };
  };

  const argumentText = (node: SyntaxNode, index = 0) => {
    let seen = 0;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "TextArgument" || child.name === "ShortTextArgument") {
        if (seen++ === index) return read(child.from + 1, child.to - 1);
      }
    }
    return null;
  };

  /** Whether a name is a counter of the document: LaTeX's, a theorem's, or one it made (`\newcounter`) or set. */
  const knownCounter = (name: string) => counters.has(name) || within.has(name) || PRINTABLE_COUNTERS.has(name) || [...defs.theorems.values()].some((theorem) => theorem.counter === name);
  /** What `\theex`, `\arabic{ex}` (`\alph`, `\Roman`, `\fnsymbol`…) or `\value{ex}` print here; null for other commands and unknown counters. */
  const printedCounter = (command: string, node: SyntaxNode): string | null => {
    const style = /^\\(arabic|alph|Alph|roman|Roman|fnsymbol|value)$/.exec(command)?.[1];
    if (style) {
      const counter = argumentText(node, 0)?.trim();
      if (!counter || !knownCounter(counter)) return null;
      return style === "value" ? String(value(counter)) : formatCounterValue(value(counter), style as "arabic");
    }
    const counter = /^\\the([A-Za-z]+)$/.exec(command)?.[1];
    return counter && knownCounter(counter) ? format(counter) : null;
  };

  let includeDepth = 0;
  const included = new Set<string>();
  /** The files the included file being remembered includes in turn, as `options.includes` gave them. */
  let nestedFiles: Array<[string, IncludedFile | null]> | null = null;
  /** What a remembered result depends on besides the file: the state numbering is in where it is included. */
  const includeKey = (name: string) => {
    const formats: string[] = [];
    for (const macro of defs.macros.keys()) {
      if (!macro.startsWith("the")) continue;
      const format = macroAt(defs, macro, here);
      formats.push(format ? `${macro}:${format.fingerprint}:${format.pos < appendixAt ? 1 : 0}:${format.pos < 0 ? 1 : 0}` : macro);
    }
    // A formula's row macros expand with the definitions at positions (structure.ts): those of the open file's body count.
    const positions: string[] = [];
    if (structureNames.size) for (const [macro, list] of defs.macros) for (const item of list) if (item.pos >= 0 || item.end !== undefined) positions.push(`${macro}@${item.pos}-${item.end ?? ""}`);
    const target = currentTarget();
    return JSON.stringify([
      name, [...counters], [...within], [...prefix], appendix, chapters, defs.fingerprint, defs.packages.join(","), options.start?.appendixFormats ?? null, formats, positions,
      scopes.length > 0, target ? { ...target, pos: null } : null, mainmatter, cleverefAppendix, [...crefAliases],
    ]);
  };
  /**
   * Numbers an `\input`/`\include`d file in place: its counters count, its entries and labels (positions in another file) do not.
   * `written`: the name the import package's `\import{dir/}{file}` reads, `dir/file` (definitions.ts `readLatexInputs`).
   */
  const numberIncluded = (node: SyntaxNode, written?: string) => {
    const argument = node.getChild("InputArgument") ?? node.getChild("IncludeArgument") ?? node.getChild("SubfileArgument");
    const name = written ?? (argument ? read(argument.from + 1, argument.to - 1).trim() : "");
    const file = name && includeDepth < 4 && !included.has(name) ? options.includes?.(name) : null;
    if (nestedFiles && name && includeDepth < 4 && !included.has(name)) nestedFiles.push([name, file ?? null]);
    if (!file) return;
    // An include at the top of the body (not in a list, float or formula group): numbered once for each state it starts from.
    const remember = !includeDepth && !macroHost && !lists.length && !floats.length && !subequations.length && !subappendices.length;
    const key = remember ? includeKey(name) : "";
    const known = remember ? includedResults.get(file)?.find((result) => result.key === key && result.nested.every(([inner, innerFile]) => (options.includes?.(inner) ?? null) === innerFile)) : undefined;
    if (known) {
      counters.clear();
      for (const [counter, count] of known.counters) counters.set(counter, count);
      for (const [map, pairs] of [[within, known.within], [prefix, known.prefix]] as const) { map.clear(); for (const [counter, parent] of pairs) map.set(counter, parent); }
      appendix = known.appendix;
      mainmatter = known.mainmatter;
      cleverefAppendix = known.cleverefAppendix;
      crefAliases.clear();
      for (const [counter, type] of known.crefAliases) crefAliases.set(counter, type);
      if (known.appendixMoved) appendixAt = Math.min(appendixAt, here);
      for (const [label, target] of known.labels) setLabel(label, { ...target });
      if (known.target) setTarget({ ...known.target });
      if (globalTarget) globalTarget = { ...globalTarget, pos: -1 };
      return;
    }
    const entryCount = entries.length;
    const journal = new Map<string, LabelTarget | undefined>();
    labelJournals.push(journal);
    const savedRead = read;
    const targetBefore = currentTarget();
    const appendixBefore = appendixAt;
    const savedNested = nestedFiles;
    if (remember) nestedFiles = [];
    // Positions in the included file start again at 0: what the open file skips (a definition's body) is not there.
    const savedSkip = skipUntil;
    skipUntil = -1;
    included.add(name);
    includeDepth++;
    read = file.read;
    let complete = false;
    try {
      file.tree.iterate(visitor);
      complete = true;
    } finally {
      read = savedRead;
      skipUntil = savedSkip;
      includeDepth--;
      included.delete(name);
      entries.length = entryCount;
      // Its labels keep their numbers (a reference to an included chapter's section resolves), without a position here.
      labelJournals.pop();
      // In the map's order: the keys it already had, then the new ones (in the order they were first written).
      const touched: string[] = [];
      const fresh: string[] = [];
      for (const [label, before] of journal) if (labels.get(label) !== before) (before === undefined ? fresh : touched).push(label);
      if (touched.length > 1) {
        const rank = new Map<string, number>();
        for (const label of labels.keys()) if (journal.has(label)) rank.set(label, rank.size);
        touched.sort((a, b) => rank.get(a)! - rank.get(b)!);
      }
      const added: Array<[string, LabelTarget]> = [];
      for (const label of [...touched, ...fresh]) { const moved = { ...labels.get(label)!, pos: -1 }; setLabel(label, moved); added.push([label, moved]); }
      const changed = currentTarget() !== targetBefore;
      // A label right after the include refers to the last number in it, which is not in this file.
      if (globalTarget) globalTarget = { ...globalTarget, pos: -1 };
      if (remember && complete) {
        const results = includedResults.get(file) ?? [];
        const target = currentTarget();
        results.unshift({
          key, nested: nestedFiles ?? [], counters: [...counters], within: [...within], prefix: [...prefix], appendix, appendixMoved: appendixAt !== appendixBefore,
          labels: added.map(([label, target]) => [label, { ...target }]), target: changed && target ? { ...target } : null,
          mainmatter, cleverefAppendix, crefAliases: [...crefAliases],
        });
        includedResults.set(file, results.slice(0, 4));
      }
      nestedFiles = savedNested;
    }
  };

  // Macros that write structure (`\mysec{…}` for `\section{…}`, `\beq … \eeq`): their expansion is
  // parsed and numbered where the macro is used. Nothing here runs for a document without them.
  const structureNames = structureMacroNames(defs);
  const regions = structureNames.size ? macroEnvironmentRegions(mainText, defs) : [];
  /** The macro use whose expansion is being numbered: its expansion's constructs sit inside the use's ancestors. */
  let macroHost: SyntaxNode | null = null;
  /** Nodes starting before this are already numbered (a macro's arguments, a macro environment, a definition). */
  let skipUntil = -1;
  /** A node's ancestors, continuing past an expansion's root into the macro use's. */
  function* ancestors(node: SyntaxNode): Generator<[SyntaxNode, boolean]> {
    for (let parent = node.parent; parent; parent = parent.parent) yield [parent, false];
    if (macroHost) for (let parent = macroHost.parent; parent; parent = parent.parent) yield [parent, true];
  }
  /** Entries and targets an expansion numbers at a construct of the document (its figure): not moved to the macro use. */
  const fixed = new WeakSet<object>();
  /** The floats being read, innermost last: their number once captioned, and sub-figure labels waiting for it. */
  const floats: Array<{ from: number; kind: "figure" | "table" | "algorithm"; number: string | null; count: number; waiting: Array<{ target: LabelTarget; letter: string }> }> = [];
  /** Steps a float's counter for its caption, numbering the float (or its panel) at `at`. */
  const numberCaption = (kind: "figure" | "table" | "algorithm", at: SyntaxNode, outer: boolean) => {
    const keep = <T extends object>(value: T) => { if (outer) fixed.add(value); return value; };
    step(kind);
    const number = format(kind);
    entries.push(keep({ pos: at.from, kind, number }));
    setTarget(keep({ number, kind, pos: at.from }));
    // Sub-figures captioned before the float's own caption get its number now: 5a, 5b.
    const float = floats[floats.length - 1];
    if (float && float.number === null) {
      float.number = number;
      for (const { target, letter } of float.waiting) target.number = `${number}${letter}`;
      float.waiting = [];
    }
  };
  /** subcaption's `subfigure` caption: a letter in its float, after the float's number ("3a"), which may come later. */
  const numberSubCaption = (kind: "figure" | "table", at: SyntaxNode, refLetter: (letter: string) => string = (letter) => letter) => {
    const float = floats[floats.length - 1];
    if (!float) return;
    float.count++;
    const letter = alph(float.count);
    const target: LabelTarget = { number: float.number === null ? "?" : `${float.number}${refLetter(letter)}`, kind, pos: at.from };
    if (float.number === null) float.waiting.push({ target, letter: refLetter(letter) });
    setTarget(target);
    // The panel shows its letter: "(a)".
    entries.push({ pos: at.from, kind, number: letter });
  };
  /** listings' `[caption={…},label=lst:x]`: a caption numbers the listing ("Listing 1", 1.1 in a book), `title=` does not. */
  const numberListing = (node: SyntaxNode, optionText: string) => {
    const options = keyValues(optionText.replace(/^\s*\[|\]\s*$/g, ""));
    if (!options.get("caption")) return;
    step("lstlisting");
    const number = format("lstlisting");
    entries.push({ pos: node.from, kind: "listing", number });
    const label = options.get("label");
    if (label) setLabel(label, { number, kind: "listing", pos: node.from, type: crefAliases.get("lstlisting") ?? "listing", anchor: "lstlisting" });
  };
  /** `\footnote[5]`'s number: 5 as `\thefootnote` prints it (a symbol under `\fnsymbol`), the counter left as it is. */
  const footnoteNumber = (text: string) => {
    const given = text.trim();
    if (!/^\d+$/.test(given)) return given;
    const saved = value("footnote");
    counters.set("footnote", Number(given));
    try { return format("footnote"); } finally { counters.set("footnote", saved); }
  };
  /** What `\iffalse … \fi` and macros that discard their arguments (`\cut{…}`) leave out of the document: not numbered. */
  const disabled = includeDepth ? [] : disabledRegions(mainText(), discardingMacros(defs), defs);
  /** Nodes entered (for what follows the `\fi` inside them) but not counted themselves: by name and start. */
  const passive = new Set<string>();
  /** Where the `\label`s set to an algorithm's line are: their own `\label` node does not set them again. */
  const lineLabelAt = new Set<number>();
  const algorithmLabels = (node: SyntaxNode, env: string) => {
    const content = node.getChild("Content");
    if (!content) return;
    const body = read(content.from, content.to);
    if (!/\\(?:label|nllabel|lnl)\s*\{/.test(body)) return;
    let spec: AlgorithmSpec | null;
    if (env === "algorithmic") {
      const optional = node.getChild("BeginEnv")?.getChild("OptionalArgument");
      spec = readAlgorithmicBody(body, optional ? read(optional.from + 1, optional.to - 1) : null, defs, node.from);
    } else spec = readAlgorithm2eBody(body, defs, node.from)?.algorithm ?? null;
    for (const label of spec ? algorithmLineLabels(spec) : []) {
      setLabel(label.key, { number: label.number, kind: "item", type: "line", anchor: "line", pos: content.from + label.at });
      lineLabelAt.add(content.from + label.at);
    }
  };
  const numberExpansion =(host: SyntaxNode, text: string) => {
    const entryCount = entries.length;
    const journal = new Map<string, LabelTarget | undefined>();
    labelJournals.push(journal);
    const targetBefore = globalTarget;
    const scopeTargets = scopes.map((scope) => scope.target);
    const savedRead = read;
    read = (from, to) => text.slice(from, to);
    macroHost = host;
    skipUntil = -1;
    try {
      parser.parse(text).iterate(visitor);
    } finally {
      read = savedRead;
      macroHost = null;
      // What the expansion numbered is at the macro use.
      const moved = <T extends { pos: number }>(value: T) => (fixed.has(value) ? value : { ...value, pos: host.from });
      for (let i = entryCount; i < entries.length; i++) entries[i] = moved(entries[i]);
      labelJournals.pop();
      for (const [key, before] of journal) { const target = labels.get(key)!; if (before !== target) setLabel(key, moved(target)); }
      if (globalTarget && globalTarget !== targetBefore) globalTarget = moved(globalTarget);
      scopes.forEach((scope, index) => { if (scope.target && scope.target !== scopeTargets[index]) scope.target = moved(scope.target); });
    }
  };
  /** Numbers a use of a macro that writes structure; false when `node` is not one. */
  const numberMacroUse = (node: SyntaxNode, command: string) => {
    if (macroHost || includeDepth || !structureNames.has(command.slice(1)) || !macroAt(defs, command.slice(1), node.from)) return false;
    const region = macroEnvironmentRegionAt(regions, node.from);
    if (region) {
      // An `align` opened by `\bea` is a formula: math-only macros (`\DeclareMathOperator`) expand in it.
      const expanded = expandLatexMacros(read(region.from, region.to), defs, { mode: MATH_ENVIRONMENT.test(region.env) ? "math" : "text", pos: region.from });
      if (expanded.ok) numberExpansion(node, expanded.text);
      skipUntil = region.to;
      return true;
    }
    // Half of a pair without the other half: an environment that is never closed is not numbered.
    if (isPairMacro(defs, command.slice(1))) return true;
    const use = expandLatexMacroUse(read(node.from, node.from + 4000), defs, { mode: "text", pos: node.from });
    if (!use) return false;
    numberExpansion(node, use.text);
    skipUntil = node.from + use.length;
    return true;
  };

  const visitor: Parameters<Tree["iterate"]>[0] = {
    enter(ref) {
      // What a macro region or a definition covers is numbered already (or not at all); a node running past its end
      // (the parser resyncing after a stray `\end{equation}` written by `\eequation`) is entered for what follows.
      if (ref.from < skipUntil && ref.to <= skipUntil) return false;
      if (ref.from < skipUntil) { passive.add(`${ref.name}@${ref.from}`); return undefined; }
      if (!macroHost && !includeDepth) here = ref.from;
      const name = ref.name;
      // `\iffalse … \fi`: what starts inside is not counted; a node running past the `\fi` is entered for what follows it.
      if (disabled.length && !macroHost && !includeDepth) {
        const region = regionContaining(disabled, ref.from);
        if (region) {
          if (ref.to <= region.to) return false;
          passive.add(`${name}@${ref.from}`);
          return undefined;
        }
      }
      // A definition's body is not run where it is written: `\newcommand{\fn}[1]{\footnote{#1}}` is no footnote.
      if (!macroHost && !includeDepth && ref.from >= 0) {
        const extent = definitionExtentAt(defs, ref.from);
        if (extent && ref.to <= extent.to && DEFINITION_START.test(read(ref.from, ref.from + 40))) { skipUntil = extent.to; return false; }
      }
      // Most nodes (text, groups, arguments) are none of what follows: no node object made for them.
      if (!NUMBERED_NODES.has(name) && !(name in SECTION_LEVELS)) return undefined;
      const node = ref.node;
      const kindOfFloat = name === "FigureEnvironment" || name === "TableEnvironment" || name === "Environment" ? floatKind(node, read, defs) : null;
      if (kindOfFloat) floats.push({ from: ref.from, kind: kindOfFloat, number: null, count: 0, waiting: [] });
      if (name === "VerbatimEnvironment" && environmentName(node, read) === "lstlisting") {
        // `\begin{lstlisting}[caption={…},label=lst:x]`: the options start its (verbatim) content.
        const content = node.getChild("Content");
        const head = content ? read(content.from, Math.min(content.to, content.from + 2000)) : "";
        const open = /^[ \t]*\[/.exec(head);
        const options = open ? readOptional(head, open[0].length - 1) : null;
        if (options) numberListing(node, options.content);
        return false;
      }
      if (name === "Comment" || name === "VerbatimEnvironment" || name === "TikzPictureEnvironment") return false;
      // `\let\c@lemmaL\c@theorem` in the body: from here on the two counters are one.
      if (name === "Let" || name === "UnknownCommand") {
        const alias = /^\\let\s*\\c@([A-Za-z@]+)\s*=?\s*\\c@([A-Za-z@]+)(?![A-Za-z@])/.exec(read(ref.from, ref.from + 80));
        if (alias) aliasCounter(alias[1], alias[2]);
      }
      if (name === "Input" || name === "Include" || name === "Subfile") { numberIncluded(node); return false; }
      // A heading wrapped in `\textcolor` is numbered as the heading it is, at the wrapper's start.
      const wrapped = name === "TextColorCommand" ? coloredHeading(node, read) : null;
      if (name === "TextColorCommand" && !wrapped) return undefined;
      if (name in SECTION_LEVELS || wrapped) {
        const command = wrapped ? node : node.getChild("SectioningCommand");
        if (!command) return;
        const level = wrapped ? wrapped.level : SECTION_LEVELS[name];
        const ctrl = command.firstChild;
        const starred = wrapped ? wrapped.starred : !!ctrl && (read(ctrl.from, ctrl.to).endsWith("*") || read(ctrl.to, ctrl.to + 1) === "*");
        const counter = level === -1 ? "part" : level === -2 ? null : SECTION_COUNTERS[level];
        const titleNode = wrapped ? null : command.getChild("SectioningArgument");
        const title = wrapped ? stripTitle(read(wrapped.titleFrom, wrapped.titleTo)) : titleNode ? stripTitle(read(titleNode.from + 1, titleNode.to - 1)) : "";
        let number: string | null = null;
        if (counter && !starred && level <= secnumdepth() && (mainmatter || (level !== 0 && !memoir))) {
          step(counter);
          number = format(counter);
        }
        const at = wrapped ? command.from : titleNode ? colorWrapper(read, command.from, titleNode.to)?.start ?? command.from : command.from;
        entries.push({ pos: at, kind: "section", number, level });
        if (number) setTarget({ number, kind: "section", pos: at, title, ...headingNames(counter!) });
        return wrapped ? false : undefined;
      }
      // KOMA-Script's `\captionabove{…}` and `\captionbelow{…}` are a float's `\caption`, only set differently (the
      // KOMA minimum-wage paper's figures and tables).
      const komaCaption = name === "UnknownCommand" && node.firstChild?.name === "CtrlSeq" && KOMA_CAPTION.test(read(node.firstChild.from, node.firstChild.to));
      if (name === "UnknownCommand" && !komaCaption) {
        const ctrl = node.firstChild;
        if (!ctrl || ctrl.name !== "CtrlSeq") return;
        const command = read(ctrl.from, ctrl.to);
        // `\partlabel{key}` (math.ST 2611.11874): a `\label` for the item it is in.
        if (isPartLabelMacro(macroAt(defs, command.slice(1), node.from))) {
          const key = (argumentText(node) ?? "").trim();
          const target = currentTarget();
          if (key && target) setLabel(key, target);
          return false;
        }
        // A command the document made a heading with (`\newcommand{\applicationsubsection}{\@startsection{subsection}{2}…}`): numbered as that level is.
        const sectioning = sectioningMacro(macroAt(defs, command.slice(1), node.from));
        const heading = sectioning ? argumentText(node) : null;
        if (sectioning && heading !== null) {
          const title = heading;
          const starred = read(ctrl.to, ctrl.to + 1) === "*";
          let number: string | null = null;
          if (!starred && sectioning.level <= secnumdepth()) { step(sectioning.counter); number = format(sectioning.counter); }
          entries.push({ pos: node.from, kind: "section", number, level: sectioning.level });
          if (number) setTarget({ number, kind: "section", pos: node.from, title: stripTitle(title), ...headingNames(sectioning.counter) });
          return undefined;
        }
        // `\newcommand{\TabDecisions}{\input{tables/table2_decisions}}`: the macro is that `\input`, numbered in place.
        const including = includingMacro(macroAt(defs, command.slice(1), node.from));
        if (including) { numberIncluded(node, including.file); return false; }
        if (structureNames.size && numberMacroUse(node, command)) return false;
        // linguex's examples: `\ex.` steps ExNo ("1"), its parts `\a.` and `\b.` are lettered ("1a"); a label refers to them.
        if (/^\\(?:ex|exg|exi|a|b)$/.test(command) && read(ctrl.to, ctrl.to + 1) === "." && defs.packages.includes("linguex") && !macroAt(defs, command.slice(1), node.from)) {
          const part = command === "\\a" || command === "\\b";
          if (!part) { counters.set("ExNo", (counters.get("ExNo") ?? 0) + 1); exampleParts = 0; }
          exampleParts = command === "\\a" ? 1 : command === "\\b" ? exampleParts + 1 : exampleParts;
          const number = `${counters.get("ExNo") ?? 0}${part ? String.fromCharCode(96 + Math.min(26, exampleParts)) : ""}`;
          entries.push({ pos: node.from, kind: "item", number });
          setTarget({ number, kind: "item", pos: node.from, type: "example" });
          return false;
        }
        // The import package's `\subimport{chapters/}{intro}`: an include, numbered as `\input{chapters/intro}` is.
        if (/^\\(?:sub)?(?:import|inputfrom|includefrom)$/.test(command)) {
          const input = readLatexInputs(read(node.from, node.from + 400))[0];
          if (input?.pos === 0 && input.dir !== undefined) numberIncluded(node, input.path);
          return false;
        }
        if (CAPTION_OF.test(command) && read(ctrl.to, ctrl.to + 1) !== "*") {
          // caption's `\captionof{table}{…}` (KOMA's `\captionaboveof`): a caption outside a float, numbered where it is (or at its minipage).
          const kind = FLOAT_KINDS[argumentText(node, 0)?.trim() ?? ""];
          if (kind) {
            let at: [SyntaxNode, boolean] = [node, false];
            for (const [parent, outer] of ancestors(node)) if (parent.name === "Environment" && environmentName(parent, outer ? mainRead : read) === "minipage") { at = [parent, outer]; break; }
            numberCaption(kind, ...at);
          }
          return false;
        }
        // The subfigure and subfig packages' `\subfigure[caption]{…}` and `\subfloat[caption]{…}`: a captioned one is
        // lettered in its float ("1a"; the subfigure package refers to it as "1(a)"), and a \label in it is its.
        if ((command === "\\subfigure" || command === "\\subfloat") && floats.length) {
          scopes.push({ node: node.from, target: null });
          if (node.getChild("OptionalArgument")) {
            const kind = floats[floats.length - 1].kind === "table" ? "table" : "figure";
            numberSubCaption(kind, node, defs.packages.includes("subfigure") ? (letter) => `(${letter})` : undefined);
          }
          return;
        }
        // subcaption's `\subcaptionbox{caption}[width]{content}`: a lettered panel, as a `subfigure`'s caption ("1a"); a
        // \label in its caption is its. The starred one has no letter.
        if (command === "\\subcaptionbox" && floats.length) {
          scopes.push({ node: node.from, target: null });
          if (read(ctrl.to, ctrl.to + 1) !== "*") numberSubCaption(floats[floats.length - 1].kind === "table" ? "table" : "figure", node);
          return;
        }
        // The ctable package's `\ctable[caption={…},label=…]{…}{…}{…}`: a captioned table, numbered where it is.
        if (command === "\\ctable" && !includeDepth && !macroHost) {
          const table = readCtable(read(node.from, Math.min(tree.length, node.from + 40000)));
          if (table && table.caption !== null) {
            step("table");
            const number = format("table");
            entries.push({ pos: node.from, kind: "table", number });
            if (table.label) setLabel(table.label.trim(), { number, kind: "table", pos: node.from });
          }
          if (table) skipUntil = node.from + table.length;
          return false;
        }
        // A counter printed in the text (`\theex`, `\arabic{ex}`): its value here, which the Visual mode's counter shows.
        const printed = !macroHost && !includeDepth ? printedCounter(command, node) : null;
        if (printed !== null) {
          entries.push({ pos: node.from, kind: "counter", number: printed });
          return false;
        }
        if (command === "\\newcounter") {
          const counter = argumentText(node, 0)?.trim();
          if (counter && !counters.has(counter)) counters.set(counter, 0);
        }
        // IEEEtran's `\appendices` letters the sections after it, as `\appendix` does.
        if (command === "\\appendix" || (command === "\\appendices" && !macroAt(defs, "appendices", node.from))) {
          appendix = true;
          cleverefAppendix = true;
          appendixAt = Math.min(appendixAt, here);
          const top = chapters ? "chapter" : "section";
          counters.set(top, 0);
          reset(top);
        } else if (command === "\\restartappendixnumbering" && !macroAt(defs, "restartappendixnumbering", here)) {
          // AASTeX's: tables, figures and equations start again, numbered after their appendix's letter (Table A1).
          for (const counter of ["table", "figure", "equation"]) { counters.set(counter, 0); reset(counter); appendixNumbered.add(counter); }
        } else if (command === "\\frontmatter" || command === "\\mainmatter" || command === "\\backmatter") {
          if (chapters) mainmatter = command === "\\mainmatter";
        } else if (command === "\\crefalias") {
          const counter = argumentText(node, 0)?.trim();
          const type = argumentText(node, 1)?.trim();
          if (counter && type) crefAliases.set(counter, type);
        } else if (command === "\\lstinputlisting") {
          // listings' `\lstinputlisting[caption={…},label=lst:x]{file}`: a numbered listing when it has a caption.
          const optional = node.getChild("OptionalArgument");
          if (optional) numberListing(node, read(optional.from, optional.to));
        } else if (command === "\\footnotetext") {
          // The text of the last `\footnotemark`'s note, with its number (or `[n]`'s): nothing is stepped.
          const optional = read(ctrl.to, ctrl.to + 1) === "[" ? node.getChild("OptionalArgument") : null;
          entries.push({ pos: node.from, kind: "footnote", number: optional ? footnoteNumber(read(optional.from + 1, optional.to - 1)) : format("footnote") });
        } else if (command === "\\numberwithin" || command === "\\counterwithin" || command === "\\counterwithout") {
          // In the body, from here on (SimCLR's `\counterwithin{figure}{section}` after `\appendix`); the preamble's are read with the definitions.
          const counter = argumentText(node, 0)?.trim();
          const parent = argumentText(node, 1)?.trim();
          // A counter within itself, directly or through others, is an error in TeX: not applied (stepping must stay finite).
          let cycle = counter === parent;
          for (let up = parent ? within.get(parent) : undefined, guard = 0; up !== undefined && !cycle && guard < 32; up = within.get(up), guard++) cycle = up === counter;
          if (counter && parent && !cycle) {
            if (command === "\\counterwithout") { within.delete(counter); prefix.delete(counter); }
            else {
              within.set(counter, parent);
              if (!(command === "\\counterwithin" && read(ctrl.to, ctrl.to + 1) === "*")) prefix.set(counter, parent);
            }
          }
        } else if (command === "\\setcounter" || command === "\\addtocounter") {
          const counter = argumentText(node, 0)?.trim();
          const amount = counterExpression(argumentText(node, 1) ?? "", value);
          if (counter && Number.isFinite(amount)) {
            counters.set(canonical(counter), command === "\\setcounter" ? amount : value(counter) + amount);
            // An enumerate counter: the list's next item continues from it.
            const list = enumerateList(counter);
            if (list) list.count = command === "\\setcounter" ? amount : list.count + amount;
          }
        } else if (command === "\\stepcounter" || command === "\\refstepcounter") {
          const counter = argumentText(node, 0)?.trim();
          const list = counter ? enumerateList(counter) : null;
          if (list) {
            list.count++;
            if (command === "\\refstepcounter") setTarget(itemTarget(list, node.from));
          } else if (counter) {
            step(counter);
            if (command === "\\refstepcounter") setTarget({ number: format(counter), kind: counterKind(counter), pos: node.from, env: counter, ...(counterKind(counter) === "section" ? headingNames(counter) : crefAliases.has(counter) ? { type: crefAliases.get(counter) } : {}) });
          }
        } else if (command === "\\footnotemark") {
          // A bare \footnotemark steps the counter; one with [n] does not. Its mark shows the number, as `\footnote`'s does.
          const optional = read(ctrl.to, ctrl.to + 1) === "[" ? node.getChild("OptionalArgument") : null;
          if (!optional) step("footnote");
          entries.push({ pos: node.from, kind: "footnote", number: optional ? footnoteNumber(read(optional.from + 1, optional.to - 1)) : format("footnote") });
        }
        return;
      }
      // `\maketitle` starts the footnotes again: the title's notes are marked with symbols (Monotone Additive Statistics).
      if (name === "Maketitle") { counters.set("footnote", 0); return false; }
      if (name === "FootnoteCommand" || name === "EndnoteCommand") {
        // `\footnote[5]{…}` prints 5 and steps nothing; endnotes have their own counter.
        const optional = node.getChild("OptionalArgument");
        const counter = name === "FootnoteCommand" ? "footnote" : "endnote";
        let number: string;
        if (optional) number = counter === "footnote" ? footnoteNumber(read(optional.from + 1, optional.to - 1)) : read(optional.from + 1, optional.to - 1).trim();
        else { step(counter); number = format(counter); }
        entries.push({ pos: node.from, kind: "footnote", number });
        // A label in the note's text refers to the note (LaTeX sets \@currentlabel there), until the note ends.
        scopes.push({ node: node.from, target: { number, kind: "footnote", pos: node.from } });
        return;
      }
      if (name === "EquationEnvironment" || name === "EquationArrayEnvironment") {
        // Inner environments (aligned, cases, matrices) are part of an outer formula.
        for (let parent = node.parent; parent; parent = parent.parent) if (MATH_CONTAINERS.has(parent.name)) return false;
        let env = environmentName(node, read) ?? "";
        // An alias of `equation` (mhequ's or the document's `equ`) numbers as one.
        if (equationAlias(defs, env)) env = "equation";
        // empheq numbers as the environment it names (`\begin{empheq}[left=…]{align}`).
        if (env === "empheq") {
          const begin = node.getChild("BeginEnv");
          const group = begin?.getChild("EnvNameGroup");
          env = (begin && group && /\{\s*([A-Za-z]+\*?)\s*(?:=\s*\d+\s*)?\}\s*$/.exec(read(group.to, begin.to))?.[1]) || env;
        }
        const base = env.replace(/\*$/, "");
        // breqn's `dgroup*` leaves its `dmath`s unnumbered.
        let inStarredGroup = false;
        for (let parent = node.parent; parent && (base === "dmath" || base === "dseries"); parent = parent.parent) if (parent.name === "Environment" && environmentName(parent, read) === "dgroup*") { inStarredGroup = true; break; }
        const starred = env.endsWith("*") || inStarredGroup;
        const content = node.getChild("Content");
        // Commented-out \tag, \label and \nonumber do nothing.
        let body = stripTexComments(content ? read(content.from, content.to) : "");
        // Row breaks, labels and tags written through macros (`\newcommand{\nl}{\\}`) count as written.
        if (structureNames.size && usesStructureMacro(body, defs)) {
          const expanded = expandLatexMacros(body, defs, { mode: "math", pos: node.from });
          if (expanded.ok) body = stripTexComments(expanded.text);
        }
        // A `\footnotemark` in a formula's text (Econometrica's displays, their `\footnotetext` after it) is a footnote.
        for (let marks = body.match(/\\footnotemark(?![A-Za-z@])(?!\s*\[)/g)?.length ?? 0; marks > 0; marks--) step("footnote");
        /**
         * Counter commands in a formula row step the counter (`\addtocounter{equation}{1}`), and a `\tag{\theequation}`
         * after them is the counter's number: a row numbered by hand (VAE's `\eqnr` in `align*`), drawn with a number slot.
         */
        const rowTag = (row: string) => {
          for (const match of row.matchAll(/\\(addtocounter|setcounter|stepcounter|refstepcounter)\s*\{\s*([A-Za-z@]+)\s*\}(?:\s*\{\s*(-?\d+)\s*\})?/g)) {
            const [, command, counter, amount] = match;
            if (command === "stepcounter" || command === "refstepcounter") step(counter);
            else if (amount !== undefined) counters.set(canonical(counter), command === "setcounter" ? Number(amount) : value(counter) + Number(amount));
          }
          // Read with its braces: `\tag{$\mathcal{I}$}` (Econometrica's) is "$\mathcal{I}$", which a reference draws.
          const open = /\\tag\*?\s*\{/.exec(row);
          const tag = open ? readGroup(row, open.index + open[0].length - 1, TEX_GROUPS)?.content.trim() : undefined;
          if (tag === undefined) return null;
          const counted = /^\s*\\theequation\s*$/.test(tag);
          // The document's macros in a formula of the tag are expanded (`\tag{$\measConst$}`, 2611.11553): a reference draws it with KaTeX, which has no macros.
          const shown = counted ? "" : plainTagText(tag).split(/(\$[^$]*\$)/).map((part, index) => {
            if (!(index % 2) || !part.includes("\\")) return part;
            const expanded = expandLatexMacros(part.slice(1, -1), defs, { mode: "math", pos: node.from });
            return expanded.ok ? `$${expanded.text}$` : part;
          }).join("");
          return { number: counted ? format("equation") : shown, tagged: !counted };
        };
        if (name === "EquationEnvironment") {
          let number: string | null = null;
          const tag = rowTag(body);
          if (tag) number = tag.number;
          else if (NUMBERED_EQUATIONS.has(base) && !starred && !/\\(?:nonumber|notag|IEEEnonumber)\b/.test(body)) { step("equation"); number = format("equation"); }
          entries.push({ pos: node.from, kind: "equation", number, rows: [number], tagged: [!!tag?.tagged] });
          for (const match of body.matchAll(/\\label\s*\{([^}]*)\}/g)) if (number) setLabel(match[1].trim(), { number, kind: "equation", pos: node.from });
        } else {
          const numbered = NUMBERED_ROWS.has(base) && !starred;
          const tagged: boolean[] = [];
          // amsmath keeps a \label in a \nonumber row for the next numbered row.
          let waiting: string[] = [];
          const rows = dropTrailingBreak(base, splitMathRows(body)).map((row) => {
            const tag = rowTag(row);
            let number: string | null = null;
            if (tag) number = tag.number;
            else if (numbered && !/\\(?:nonumber|notag|IEEEnonumber)\b/.test(row)) { step("equation"); number = format("equation"); }
            tagged.push(!!tag?.tagged);
            waiting.push(...[...row.matchAll(/\\label\s*\{([^}]*)\}/g)].map((match) => match[1].trim()));
            if (number) {
              for (const key of waiting) setLabel(key, { number, kind: "equation", pos: node.from });
              waiting = [];
            }
            return number;
          });
          entries.push({ pos: node.from, kind: "equation", number: rows.find((row) => row !== null) ?? null, rows, tagged });
        }
        return false;
      }
      if (name === "DollarMath" || name === "BracketMath" || name === "ParenMath") return false;
      if (name === "FigureEnvironment" || name === "TableEnvironment") {
        // The number is stepped by \caption (below), so a \label before it refers to the section. In a
        // sub-figure it refers to nothing until its caption (the caption package's "??").
        scopes.push({ node: node.from, target: /^sub/.test(environmentName(node, read) ?? "") ? null : currentTarget() });
        return;
      }
      if (name === "TabularEnvironment" && isLongTable(node, read)) {
        // A longtable's \caption numbers it as a table; its \label refers to it.
        scopes.push({ node: node.from, target: currentTarget() });
        return;
      }
      if (name === "Caption" || komaCaption) {
        // `\caption*{…}` numbers nothing.
        const ctrl = node.firstChild;
        if (ctrl && read(ctrl.to, ctrl.to + 1) === "*") return false;
        // Through `ancestors`, a caption a macro writes belongs to the figure the macro is used in.
        // In a minipage of a float (side-by-side panels), the number is the panel's: recorded at the minipage.
        let panel: [SyntaxNode, boolean] | null = null;
        for (const [parent, outer] of ancestors(node)) {
          // A figure around the macro use is in the document: read there, and its number stays at it.
          const readParent = outer ? mainRead : read;
          if (parent.name === "TabularEnvironment" && isLongTable(parent, readParent)) {
            numberCaption("table", parent, outer);
            return;
          }
          if (parent.name !== "FigureEnvironment" && parent.name !== "TableEnvironment" && parent.name !== "Environment") continue;
          const env = environmentName(parent, readParent) ?? "";
          // Inside, a `\label` refers to the panel (Normalizing Flows' `\caption{Forward\label{fwd}}`): the caption is entered.
          if (env === "subfigure" || env === "subtable") { numberSubCaption(env === "subtable" ? "table" : "figure", parent); return undefined; }
          if (env === "minipage") { panel ??= [parent, outer]; continue; }
          const kind = floatKind(parent, readParent, defs);
          if (!kind) continue;
          // A \label inside the caption refers to the figure too. A float's second caption (two tables in
          // one float, without minipages) numbers another table: recorded at that caption.
          const float = floats[floats.length - 1];
          const again = !panel && !outer && float?.from === parent.from && float.number !== null;
          numberCaption(kind, ...(panel ?? (again ? [node, false] as [SyntaxNode, boolean] : [parent, outer])));
          return;
        }
        return false;
      }
      if (name === "Environment") {
        const env = environmentName(node, read) ?? "";
        scopes.push({ node: node.from, target: env === "subtable" ? null : currentTarget() });
        // A `\label` on an algorithm's line (`\State … \label{l:x}`, algorithm2e's `\nllabel{l:x}`) is that line's number.
        if (env === "algorithmic" || env === "algorithm" || env === "algorithm2e" || env === "algorithm*") algorithmLabels(node, env);
        // enumitem's lists of the document's own (`\newlist{exercises}{enumerate}{6}`): numbered as their kind.
        const custom = defs.lists?.get(env);
        if (custom) {
          const optional = node.getChild("BeginEnv")?.getChild("OptionalArgument");
          const enumerate = custom === "enumerate";
          const depth = lists.filter((list) => list.enumerate).length + (enumerate ? 1 : 0);
          const options = defs.listOptions?.get(`${env}:${depth}`);
          pushList(enumerate, depth, env, optional ? read(optional.from + 1, optional.to - 1) : options ? options.replace(/\\the([A-Za-z]+)/g, (_, counter: string) => format(counter)) : null);
          return;
        }
        // The appendix package's `appendices` environment letters its sections, as `\appendix` does; so does
        // `\begin{appendix}`, which runs `\appendix` (the KOMA minimum-wage paper's sections 7–18 are A–L).
        if (env === "appendices" || env === "APPENDICES" || env === "appendix") {
          appendix = true;
          if (env === "appendix") cleverefAppendix = true;
          appendixAt = Math.min(appendixAt, here);
          const top = chapters ? "chapter" : "section";
          counters.set(top, 0);
          reset(top);
        }
        // The appendix package's `subappendices` (the end of a book's chapter): sections start again as 1.A, 1.B, until it ends.
        if (env === "subappendices" && chapters) {
          subappendices.push({ node: node.from, saved: [value("section"), value("subsection")] });
          counters.set("section", 0);
          reset("section");
        }
        // AASTeX's `deluxetable`: its `\tablecaption` numbers it, and every `\label` in it refers to it (2611.08676 writes
        // one right after `\begin`); `\tablenum{A1}` gives its number instead.
        if (/^(?:split)?deluxetable\*?$/.test(env) && !defs.environments.has(env)) {
          const text = stripTexComments(read(node.from, node.to));
          const given = /\\tablenum\s*\{([^{}]*)\}/.exec(text)?.[1].trim();
          if (given) {
            entries.push({ pos: node.from, kind: "table", number: given });
            setTarget({ number: given, kind: "table", pos: node.from });
          } else if (/\\tablecaption\s*\{/.test(text)) numberCaption("table", node, false);
        }
        if (env === "subequations") {
          // One equation number for the group, and 3a, 3b for the equations in it; a label right after the \begin is the group's.
          step("equation");
          const parent = format("equation");
          subequations.push({ node: node.from, parent, saved: value("equation") });
          counters.set("equation", 0);
          setTarget({ number: parent, kind: "equation", pos: node.from });
          return;
        }
        // A tcolorbox of the document with `auto counter`: its own count (`\thetcbcounter` in its title), and its `label=` key names it.
        const box = defs.boxes?.get(env);
        if (box && !defs.environments.has(env) && !defs.theorems.has(env)) {
          let number: string | null = null;
          if (box.counter) {
            step(`tcb@${env}`);
            number = format(`tcb@${env}`);
            entries.push({ pos: node.from, kind: "counter", number });
          }
          const opening = /^\\begin\s*\{[^{}]+\}\s*(\[)?/.exec(read(node.from, Math.min(node.to, node.from + 4000)));
          const options = opening?.[1] ? readOptional(read(node.from, Math.min(node.to, node.from + 4000)), opening[0].length - 1, TEX_GROUPS)?.content : null;
          const key = options ? /(?:^|,)\s*label\s*=\s*(?:\{([^{}]*)\}|([^,\]]*))/.exec(stripTexComments(options)) : null;
          const label = key ? (key[1] ?? key[2]).trim() : "";
          if (number && label) setLabel(label, { number, kind: "counter", pos: node.from, type: env });
          if (number) setTarget({ number, kind: "counter", pos: node.from, type: env });
          return;
        }
        // thmtools' restatable typesets the theorem it names.
        const restated = env === "restatable" || env === "restatable*" ? restatableTheorem(node, read) : null;
        // A user environment that is a theorem in a frame (`boxdef`) numbers that theorem.
        const user = restated || defs.theorems.has(env) ? undefined : defs.environments.get(env);
        const wrapped = user ? wrappedTheorem(user.begin, user.end, defs) : null;
        const theorem = defs.theorems.get(restated?.env ?? wrapped?.env ?? env);
        if (theorem) {
          let number: string | null = null;
          if (theorem.numbered) {
            const counter = theorem.counter;
            step(counter);
            number = format(counter);
          }
          const theoremEnv = restated?.env ?? wrapped?.env ?? env;
          entries.push({ pos: node.from, kind: "theorem", number, env: theoremEnv });
          if (number) setTarget({ number, kind: "theorem", pos: node.from, env: theoremEnv });
        }
        return;
      }
      if (name === "ListEnvironment") {
        const env = environmentName(node, read) ?? "";
        const optional = node.getChild("BeginEnv")?.getChild("OptionalArgument");
        pushList(env === "enumerate", lists.filter((list) => list.enumerate).length + (env === "enumerate" ? 1 : 0), env, optional ? read(optional.from + 1, optional.to - 1) : null);
        scopes.push({ node: node.from, target: currentTarget() });
        return;
      }
      if (name === "Item") {
        const list = lists[lists.length - 1];
        if (list?.enumerate && !node.getChild("OptionalArgument")) {
          list.count++;
          setTarget(itemTarget(list, node.from));
          // A list continued from another (`resume`) or started elsewhere (`start=5`): its items show the number from here.
          if (list.adjusted && !macroHost && !includeDepth) entries.push({ pos: node.from, kind: "item", number: enumerateItemLabel(list.count, list.depth, list.template) });
        }
        return;
      }
      if (name === "Label") {
        const argument = node.getChild("LabelArgument");
        if (!argument) {
          // cleveref's `\label[Property]{key}` (cs.CC 2611.07413, cs.GT 2611.05777): the grammar stops at the `[`; the label is the group
          // after it, and the optional text is its cleveref type.
          const typed = /^\[([^\]\[{}]*)\]\s*\{([^{}]*)\}/.exec(read(node.to, Math.min(tree.length, node.to + 300)));
          const typedTarget = currentTarget();
          if (typed && typed[2].trim() && typedTarget && !lineLabelAt.has(node.from)) setLabel(typed[2].trim(), typed[1].trim() ? { ...typedTarget, type: typed[1].trim() } : typedTarget);
          return false;
        }
        if (lineLabelAt.has(node.from)) return false;
        const key = read(argument.from, argument.to).replace(/^\{|\}$/g, "").trim();
        const target = currentTarget();
        if (key && target) setLabel(key, target);
        return false;
      }
      return;
    },
    leave(ref) {
      const name = ref.name;
      if (passive.size && passive.delete(`${name}@${ref.from}`)) return;
      if (floats.length && floats[floats.length - 1].from === ref.from && (name === "FigureEnvironment" || name === "TableEnvironment" || name === "Environment")) floats.pop();
      if (name === "FigureEnvironment" || name === "TableEnvironment" || name === "Environment" || name === "ListEnvironment" || name === "FootnoteCommand" || name === "EndnoteCommand" || name === "TabularEnvironment" || name === "UnknownCommand") {
        if (scopes.length && scopes[scopes.length - 1].node === ref.from) scopes.pop();
        if (name === "ListEnvironment" || (name === "Environment" && defs.lists?.has(environmentName(ref.node, read) ?? ""))) popList();
        const group = subequations[subequations.length - 1];
        if (name === "Environment" && group?.node === ref.from) { subequations.pop(); counters.set("equation", group.saved); }
        const appendices = subappendices[subappendices.length - 1];
        if (name === "Environment" && appendices?.node === ref.from) { subappendices.pop(); counters.set("section", appendices.saved[0]); counters.set("subsection", appendices.saved[1]); }
      }
    },
  };
  tree.iterate(visitor);

  // An entry is recorded where its construct starts, which can be before entries already recorded
  // (a figure's number comes from its caption): lookups search by position.
  entries.sort((a, b) => a.pos - b.pos);
  // Everything a widget can show: numbers, titles, kinds, positions.
  const fingerprint = hashString(JSON.stringify([
    entries.map((entry) => [entry.pos, entry.kind, entry.number, entry.rows ?? null, entry.tagged ?? null, entry.level ?? null, entry.env ?? null]),
    [...labels].map(([key, target]) => [key, target.number, target.kind, target.pos, target.env ?? null, target.title ?? null, target.type ?? null, target.anchor ?? null]),
  ]));
  return { entries, labels, counters: Object.fromEntries(counters), appendix, mainmatter, fingerprint };
}

/** The entry of a construct starting at `pos`, by binary search. */
export function numberingEntryAt(numbering: LatexNumbering, pos: number, kind?: NumberingKind) {
  const { entries } = numbering;
  let low = 0;
  let high = entries.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const entry = entries[middle];
    if (entry.pos === pos) {
      // Several kinds can start at one position (a footnote in a heading is not one); look around for the kind.
      if (!kind || entry.kind === kind) return entry;
      for (let i = middle - 1; i >= 0 && entries[i].pos === pos; i--) if (entries[i].kind === kind) return entries[i];
      for (let i = middle + 1; i < entries.length && entries[i].pos === pos; i++) if (entries[i].kind === kind) return entries[i];
      return null;
    }
    if (entry.pos < pos) low = middle + 1; else high = middle - 1;
  }
  return null;
}

/** cleveref's English names by type (singular, plural); `\cref` abbreviates equations and figures unless `noabbrev`. */
const CREF_NAMES: Record<string, [string, string]> = {
  section: ["section", "sections"], chapter: ["chapter", "chapters"], part: ["part", "parts"], appendix: ["appendix", "appendices"],
  equation: ["equation", "equations"], figure: ["figure", "figures"], table: ["table", "tables"], algorithm: ["algorithm", "algorithms"],
  listing: ["listing", "listings"], footnote: ["footnote", "footnotes"], item: ["item", "items"], theorem: ["theorem", "theorems"],
  line: ["line", "lines"], page: ["page", "pages"],
};
const CREF_ABBREVIATIONS: Record<string, [string, string]> = { equation: ["eq.", "eqs."], figure: ["fig.", "figs."] };
/** hyperref's `\autoref` names by counter (`\sectionautorefname` is "section"); `\algorithmname` and listings' for theirs. */
const AUTOREF_NAMES: Record<string, string> = {
  equation: "Equation", footnote: "footnote", item: "item", figure: "Figure", table: "Table", part: "Part", appendix: "Appendix",
  chapter: "chapter", section: "section", subsection: "subsection", subsubsection: "subsubsection", paragraph: "paragraph",
  subparagraph: "subparagraph", theorem: "Theorem", page: "page", algorithm: "Algorithm", lstlisting: "Listing", listing: "Listing",
  line: "line",
};

const upperFirst = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);
const lowerFirst = (text: string) => (text ? text[0].toLowerCase() + text.slice(1) : text);

/** cleveref's type of a label: its `type`, a theorem's environment, else its kind (an item is `enumi`'s "item"). */
function crefType(target: LabelTarget | null) {
  if (!target) return "section";
  return target.type ?? (target.kind === "theorem" && target.env ? target.env : target.kind);
}

/** The built-in names a type falls back to: a subsection's are a section's, a sub-appendix's an appendix's. */
function crefFamily(type: string) {
  if (/^(?:sub)*section$|^(?:sub)?paragraph$/.test(type)) return "section";
  if (/^(?:sub)+appendix$/.test(type)) return "appendix";
  if (/^enum(?:i|ii|iii|iv)$/.test(type)) return "item";
  if (type === "lstlisting") return "listing";
  return type;
}

/** A label's number in a cleveref list: an equation's in parentheses. */
function crefNumber(target: LabelTarget | null, number: string) {
  return crefFamily(crefType(target)) === "equation" ? `(${number})` : number;
}

/** "2.3" as [2, 3] and "A.1" as [1, 1], to sort and find ranges; null for anything else ("3a", "II", "1′"). */
function numberParts(number: string) {
  const parts = number.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : /^[A-Z]$/.test(part) ? part.charCodeAt(0) - 64 : Number.NaN));
  return parts.some(Number.isNaN) ? null : parts;
}

/**
 * cleveref's list of one type's numbers: sorted, three or more consecutive ones as a range ("(1) to (3)"), joined with
 * "," and "and"; `plural` when it names more than one.
 */
function crefRuns(items: Array<{ target: LabelTarget | null; number: string }>) {
  const parsed = items.map((item) => ({ ...item, parts: numberParts(item.number) }));
  const sortable = parsed.every((item) => item.parts);
  if (sortable) parsed.sort((a, b) => {
    for (let i = 0; i < Math.max(a.parts!.length, b.parts!.length); i++) if ((a.parts![i] ?? -1) !== (b.parts![i] ?? -1)) return (a.parts![i] ?? -1) - (b.parts![i] ?? -1);
    return 0;
  });
  const next = (a: number[], b: number[]) => a.length === b.length && a.every((value, i) => (i < a.length - 1 ? value === b[i] : value + 1 === b[i]));
  const runs: string[] = [];
  for (let i = 0; i < parsed.length;) {
    let end = i;
    while (sortable && end + 1 < parsed.length && next(parsed[end].parts!, parsed[end + 1].parts!)) end++;
    if (end - i >= 2) { runs.push(`${crefNumber(parsed[i].target, parsed[i].number)} to ${crefNumber(parsed[end].target, parsed[end].number)}`); i = end + 1; }
    else { runs.push(crefNumber(parsed[i].target, parsed[i].number)); i++; }
  }
  const text = runs.length > 2 ? `${runs.slice(0, -1).join(", ")} and ${runs.at(-1)}` : runs.join(" and ");
  return { text, plural: items.length > 1 };
}

/** fancyref's label prefixes and the words its `\fref` prints. */
const FANCYREF_NAMES: Record<string, string> = {
  sec: "section", chap: "chapter", fig: "figure", tab: "table", eq: "equation", enum: "item", fn: "footnote", part: "part",
};

/** The words of jmlr's `\<name>ref` commands (`\tablerefname`, `\tablesrefname`). */
export const JMLR_REF_WORDS: Record<string, [string, string]> = {
  section: ["Section", "Sections"], equation: ["Equation", "Equations"], table: ["Table", "Tables"], figure: ["Figure", "Figures"],
  algorithm: ["Algorithm", "Algorithms"], theorem: ["Theorem", "Theorems"], lemma: ["Lemma", "Lemmas"], remark: ["Remark", "Remarks"],
  corollary: ["Corollary", "Corollaries"], definition: ["Definition", "Definitions"], conjecture: ["Conjecture", "Conjectures"],
  axiom: ["Axiom", "Axioms"], example: ["Example", "Examples"], appendix: ["Appendix", "Appendices"], part: ["Part", "Parts"],
};

/** What a reference command shows for a label: `\ref` "2.1", `\eqref` "(3)", `\cref` "fig. 1", `\Cref` "Figure 1", `\autoref` "section 2". */
export function referenceText(command: string, targets: Array<LabelTarget | null>, defs: LatexDefinitions, keys: string[]) {
  const name = command.replace(/^\\/, "").replace(/\*$/, "");
  const numbers = targets.map((target, index) => target?.number ?? `??${keys[index] ? "" : ""}`);
  const first = targets[0];
  if (name === "eqref") return numbers.map((number) => `(${number})`).join(", ");
  if (name === "pageref" || name === "vpageref") return targets.map((target) => (target?.kind === "page" ? target.number : "?")).join(", ");
  // (A heading written with `\boldmath`: the font switches print nothing, math.OA 2611.08668.)
  if (name === "nameref") return first?.title?.replace(/\\(?:boldmath|unboldmath|normalfont|protect)(?![A-Za-z@])\s*/g, "") ?? numbers[0];
  // jmlr's `\tableref{a,b}`, `\sectionref{x}`, `\appendixref{y}` (jmlrutils.sty's `\objectref`): "Tables 1 and 2", "Appendix A".
  const word = /ref$/.test(name) && Object.hasOwn(JMLR_REF_WORDS, name.replace(/ref$/, "")) ? JMLR_REF_WORDS[name.replace(/ref$/, "")] : null;
  if (word) {
    const list = numbers.map((number) => (name === "equationref" ? `(${number})` : number));
    const joined = list.length > 2 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : list.join(" and ");
    return `${word[list.length > 1 ? 1 : 0]} ${joined}`;
  }
  // fancyref's `\fref{sec:intro}` and `\Fref{fig:a}`: the word comes from the label's prefix.
  if (name === "fref" || name === "Fref") {
    const word = FANCYREF_NAMES[keys[0]?.split(":")[0] ?? ""];
    if (!word) return numbers.join(", ");
    const number = word === "equation" ? `(${numbers[0]})` : numbers[0];
    return `${name === "Fref" ? word[0].toUpperCase() + word.slice(1) : word} ${number}`;
  }
  // hyperref's `\autoref`: the counter's name ("section 2", "Figure 1", "Appendix A"), or the document's `\sectionautorefname`.
  if (name === "autoref" || name === "Autoref") {
    return targets.map((target, index) => {
      const theorem = target?.kind === "theorem" && target.env ? defs.theorems.get(target.env) : null;
      const anchor = target?.anchor ?? (theorem ? theorem.name : target?.kind ?? "section");
      const own = macroAt(defs, `${anchor}autorefname`, Number.MAX_SAFE_INTEGER);
      const word = (own && !own.arity && !/\\/.test(own.body) ? own.body.replace(/[{}]/g, "").trim() : null) ?? theorem?.title ?? AUTOREF_NAMES[anchor] ?? "";
      const text = word ? `${word} ${numbers[index]}` : numbers[index];
      return name === "Autoref" ? upperFirst(text) : text;
    }).join(", ");
  }
  // cleveref: `\cref{fig:a,tab:b}` is "fig. 1 and table 2", `\Cref` capitalises the first name, `\crefrange{a}{b}` is
  // "eqs. (1) to (3)"; its `capitalise` and `noabbrev` options and `\crefname{type}{…}{…}` change the names.
  if (/^(?:cref|Cref|crefrange|Crefrange|cpageref|Cpageref|labelcref|namecref|nameCref|lcnamecref)$/.test(name)) {
    const options = defs.packageOptions.get("cleveref") ?? [];
    const capitalise = options.includes("capitalise") || options.includes("capitalize");
    const abbreviate = !options.includes("noabbrev");
    const word = (target: LabelTarget | null, plural: boolean, upper: boolean) => {
      const type = crefType(target);
      const pick = (names: { singular: string; plural: string }) => (plural ? names.plural : names.singular);
      const own = defs.crefNames.get(upper ? `${type}:capital` : type);
      if (own) return upper ? upperFirst(pick(own)) : pick(own);
      // Only `\Crefname` given: `\cref` lowercases its first letter; only `\crefname`: `\Cref` capitalises it.
      const other = defs.crefNames.get(upper ? type : `${type}:capital`);
      if (other) return upper ? upperFirst(pick(other)) : capitalise ? pick(other) : lowerFirst(pick(other));
      const theorem = target?.kind === "theorem" && target.env ? defs.theorems.get(target.env) : null;
      if (theorem) return (upper ? upperFirst : (text: string) => text)(theorem.title + (plural ? "s" : ""));
      const family = crefFamily(type);
      const names = CREF_NAMES[family] ?? CREF_NAMES[target?.kind ?? "section"] ?? CREF_NAMES.section;
      if (upper) return upperFirst(names[plural ? 1 : 0]);
      const short = abbreviate ? CREF_ABBREVIATIONS[family] ?? names : names;
      return capitalise ? upperFirst(short[plural ? 1 : 0]) : short[plural ? 1 : 0];
    };
    const upper = name[0] === "C" || name === "nameCref";
    if (name === "namecref" || name === "nameCref") return word(first, false, upper);
    if (name === "lcnamecref") return lowerFirst(word(first, false, true));
    const items = targets.map((target, index) => ({ target, number: numbers[index] }));
    if (name === "labelcref") return crefRuns(items).text;
    if ((name === "crefrange" || name === "Crefrange") && items.length === 2) {
      return `${word(first, true, upper)} ${crefNumber(first, numbers[0])} to ${crefNumber(targets[1], numbers[1])}`;
    }
    // Grouped by name, in the order each first appears ("fig. 1, eqs. (1) and (2), and table 1").
    const groups = new Map<string, typeof items>();
    for (const item of items) {
      const key = word(item.target, false, false);
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    const parts = [...groups.values()].map((group, index) => {
      const runs = crefRuns(group);
      return `${word(group[0].target, runs.plural, upper && index === 0)} ${runs.text}`;
    });
    return parts.length > 2 ? `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}` : parts.join(" and ");
  }
  return numbers.join(", ");
}
