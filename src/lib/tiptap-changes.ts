import { Extension } from "@tiptap/core";
import { DOMSerializer, Fragment, Mark, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { closeHistory } from "@tiptap/pm/history";
import katex from "katex";
import { markdownAssetSource } from "./tiptap-markdown";

/** "agent": the AI agent's changes to a file under manual review (src/components/libera/use-tiptap-agent-review.ts). */
export type ChangeSource = "rewrite" | "write" | "format" | "image" | "review" | "agent";
export type ChangeDecision = "accept" | "reject";
type Range = { from: number; to: number };
/** One aligned difference between two node lists. Block hunks cover whole
 * sibling nodes; inline hunks cover part of a paired textblock's content. */
export type ChangeHunk = { a: Range; b: Range; aContent: Fragment; bContent: Fragment; block: boolean };
/** A proposed change shown inline, Cursor style.
 * - "applied": the proposal is already in the document; `other` holds the
 *   original, restored on reject (AI Rewrite / Format).
 * - "preview": the original stays in the document; `other` holds the proposal
 *   for display only, and its owner applies it on accept (Agentic Review).
 * An applied change on a channel belongs to that channel's owner, which draws
 * and decides it like a preview: the Visual editor of a shared note while
 * suggesting, whose document reads as if the suggestions were accepted. */
export type TrackedChange = {
  id: string; group: string; source: ChangeSource; label?: string;
  mode: "applied" | "preview"; block: boolean;
  from: number; to: number; other: Fragment;
  showActions: boolean;
  /** Who proposed the change (shared documents); rendered as a coloured label. */
  author?: ChangeAuthor;
  /** When the change was proposed, in milliseconds since the epoch. */
  createdAt?: number;
  /**
   * The preview owner, when several show previews at once (agentic review
   * uses the default channel, shared-document suggestions their own), so one
   * owner's update never clears the other's previews.
   */
  channel?: string;
  /** False when the viewer may not decide it (a commenter looking at suggestions): label only, no buttons. */
  decidable?: boolean;
  /** The viewer may change it: clicking the proposed text edits it in place, through the channel's `edit`. */
  editable?: boolean;
  /** What the proposed text came from (ids of collaborative suggestions), several when their passages share a block. */
  sources?: readonly string[];
  /** Where the text of each drawn node (or of the inline passage) comes from; null where that is not known. */
  pieces?: readonly (ChangePiece | null)[];
};
/**
 * The Markdown behind one drawn proposal, in order: text a source proposes,
 * at `start` in its replacement, or text of the document itself, at `start`
 * in its Markdown, that is drawn with it.
 */
export type ChangePiece = readonly { source: string | null; start: number; text: string }[];
/** `kind: "ai"` marks AI acting for `name` ("AI · on behalf of name"). */
export type ChangeAuthor = { name: string; color?: string; kind?: "user" | "ai" };
export type ChangeDecider = (groups: string[], decision: ChangeDecision) => void;
/** Opens the proposed text of a preview for editing; `widget` is the drawn proposal that was clicked. */
export type ChangeEditor = (sources: readonly string[], widget: HTMLElement, event: MouseEvent, piece: () => ChangePiece | null) => void;
export type TiptapChangesState = {
  changes: TrackedChange[]; decide?: ChangeDecider; deciders?: Readonly<Record<string, ChangeDecider>>; decorations: DecorationSet;
  editors?: Readonly<Record<string, ChangeEditor>>;
};
export type TiptapChangesMeta =
  | { type: "track"; source: ChangeSource }
  | { type: "resolve"; ids: string[] }
  /** Replace the applied changes of `source` with the difference from `before` to the document. */
  | { type: "retrack"; source: ChangeSource; before: ProseMirrorNode }
  | { type: "preview"; changes: TrackedChange[]; decide?: ChangeDecider; channel?: string; edit?: ChangeEditor };

export const tiptapChangesKey = new PluginKey<TiptapChangesState>("liberaChanges");
/** Preview channel of overlay suggestions on shared documents. */
export const SUGGESTIONS_CHANNEL = "collab-suggestions";

// Containers whose children can be diffed (and rendered) individually. Tables
// and other structured nodes are compared as a whole.
const RECURSIVE_NODES = new Set(["bulletList", "orderedList", "listItem", "taskList", "taskItem", "blockquote"]);
// Below this share of unchanged text, a paragraph reads better as replaced.
const MIN_INLINE_SIMILARITY = 0.3;
const MAX_LCS_CELLS = 4_000_000;

function childNodes(node: ProseMirrorNode | Fragment, from = 0, to?: number) {
  const nodes: ProseMirrorNode[] = [];
  const fragment = node instanceof Fragment ? node : node.content;
  for (let index = from; index < (to ?? fragment.childCount); index++) nodes.push(fragment.child(index));
  return nodes;
}
const sizeOf = (nodes: readonly ProseMirrorNode[]) => nodes.reduce((size, node) => size + node.nodeSize, 0);

/** Index pairs of a longest common subsequence, or null when too large. */
function commonPairs<T>(a: readonly T[], b: readonly T[], equal: (x: T, y: T) => boolean): [number, number][] | null {
  let start = 0;
  while (start < a.length && start < b.length && equal(a[start], b[start])) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && equal(a[endA - 1], b[endB - 1])) { endA--; endB--; }
  const n = endA - start, m = endB - start, width = m + 1;
  if (n * m > MAX_LCS_CELLS) return null;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = equal(a[start + i], b[start + j]) ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (equal(a[start + i], b[start + j])) pairs.push([start + i++, start + j++]);
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
    else j++;
  }
  for (let k = 0; k < a.length - endA; k++) pairs.push([endA + k, endB + k]);
  return pairs;
}

type Token = { key: string; size: number };
function inlineTokens(fragment: Fragment) {
  const tokens: Token[] = [];
  fragment.forEach((node) => {
    const marks = node.marks.map((mark) => mark.type.name + JSON.stringify(mark.attrs)).join("|");
    if (node.isText) {
      for (const chunk of node.text!.match(/\s+|[\p{L}\p{M}\p{N}_]+|[^\s\p{L}\p{M}\p{N}_]/gu) ?? []) tokens.push({ key: `${marks}\u0000${chunk}`, size: chunk.length });
    } else tokens.push({ key: `${marks}\u0001${node.type.name}${JSON.stringify(node.attrs)}`, size: node.nodeSize });
  });
  return tokens;
}

type Run = { equal: boolean; aFrom: number; aTo: number; bFrom: number; bTo: number };
// Semantic cleanup (after diff-match-patch): fold an unchanged run into its
// neighbours when it is no longer than the edits on both sides, so a rewrite
// shows as readable phrases rather than alternating single words.
function mergeShortEqualities(runs: Run[]) {
  const span = (run: Run) => Math.max(run.aTo - run.aFrom, run.bTo - run.bFrom);
  for (let index = 1; index + 1 < runs.length;) {
    const previous = runs[index - 1], run = runs[index], next = runs[index + 1];
    if (run.equal && !previous.equal && !next.equal && run.aTo - run.aFrom <= span(previous) && run.aTo - run.aFrom <= span(next)) {
      runs.splice(index - 1, 3, { equal: false, aFrom: previous.aFrom, aTo: next.aTo, bFrom: previous.bFrom, bTo: next.bTo });
      index = Math.max(1, index - 2);
    } else index++;
  }
}

function diffInline(a: Fragment, aStart: number, b: Fragment, bStart: number): ChangeHunk[] | null {
  const aTokens = inlineTokens(a), bTokens = inlineTokens(b);
  const pairs = commonPairs(aTokens.map((token) => token.key), bTokens.map((token) => token.key), (x, y) => x === y);
  if (!pairs) return null;
  const offsets = (tokens: Token[]) => tokens.reduce((list, token) => { list.push(list.at(-1)! + token.size); return list; }, [0]);
  const aOffsets = offsets(aTokens), bOffsets = offsets(bTokens);
  const runs: Run[] = [];
  const push = (run: Run) => {
    const last = runs.at(-1);
    if (last?.equal === run.equal) { last.aTo = run.aTo; last.bTo = run.bTo; } else runs.push(run);
  };
  let i = 0, j = 0;
  for (const [pi, pj] of [...pairs, [aTokens.length, bTokens.length]]) {
    if (pi > i || pj > j) push({ equal: false, aFrom: aOffsets[i], aTo: aOffsets[pi], bFrom: bOffsets[j], bTo: bOffsets[pj] });
    if (pi < aTokens.length) push({ equal: true, aFrom: aOffsets[pi], aTo: aOffsets[pi + 1], bFrom: bOffsets[pj], bTo: bOffsets[pj + 1] });
    i = pi + 1; j = pj + 1;
  }
  mergeShortEqualities(runs);
  const unchanged = runs.reduce((total, run) => run.equal ? total + run.aTo - run.aFrom : total, 0);
  if (unchanged < MIN_INLINE_SIMILARITY * Math.max(a.size, b.size)) return null;
  return runs.filter((run) => !run.equal).map((run) => ({
    a: { from: aStart + run.aFrom, to: aStart + run.aTo }, b: { from: bStart + run.bFrom, to: bStart + run.bTo },
    aContent: a.cut(run.aFrom, run.aTo), bContent: b.cut(run.bFrom, run.bTo), block: false,
  }));
}

function blockHunk(a: readonly ProseMirrorNode[], aPos: number, b: readonly ProseMirrorNode[], bPos: number): ChangeHunk {
  return {
    a: { from: aPos, to: aPos + sizeOf(a) }, b: { from: bPos, to: bPos + sizeOf(b) },
    aContent: Fragment.fromArray([...a]), bContent: Fragment.fromArray([...b]), block: true,
  };
}

function refinePair(a: ProseMirrorNode, aPos: number, b: ProseMirrorNode, bPos: number): ChangeHunk[] | null {
  if (a.type !== b.type || !Mark.sameSet(a.marks, b.marks) || JSON.stringify(a.attrs) !== JSON.stringify(b.attrs)) return null;
  if (a.isTextblock) return diffInline(a.content, aPos + 1, b.content, bPos + 1);
  if (RECURSIVE_NODES.has(a.type.name)) return diffNodes(childNodes(a), aPos + 1, childNodes(b), bPos + 1);
  return null;
}

// Pair compatible nodes from both ends of an unmatched run; whatever remains
// in the middle is one block replacement, accepted or rejected as a unit.
function diffRun(a: ProseMirrorNode[], aPos: number, b: ProseMirrorNode[], bPos: number, out: ChangeHunk[]) {
  const head: ChangeHunk[] = [], tail: ChangeHunk[] = [];
  let low = 0;
  while (low < a.length && low < b.length) {
    const refined = refinePair(a[low], aPos, b[low], bPos);
    if (!refined) break;
    head.push(...refined);
    aPos += a[low].nodeSize; bPos += b[low].nodeSize; low++;
  }
  let aEnd = a.length, bEnd = b.length;
  let aEndPos = aPos + sizeOf(a.slice(low)), bEndPos = bPos + sizeOf(b.slice(low));
  while (aEnd > low && bEnd > low) {
    const aNode = a[aEnd - 1], bNode = b[bEnd - 1];
    const refined = refinePair(aNode, aEndPos - aNode.nodeSize, bNode, bEndPos - bNode.nodeSize);
    if (!refined) break;
    tail.unshift(...refined);
    aEnd--; bEnd--; aEndPos -= aNode.nodeSize; bEndPos -= bNode.nodeSize;
  }
  out.push(...head);
  if (aEnd > low || bEnd > low) out.push(blockHunk(a.slice(low, aEnd), aPos, b.slice(low, bEnd), bPos));
  out.push(...tail);
}

/** Diff two sibling node lists starting at the given document positions. */
export function diffNodes(a: readonly ProseMirrorNode[], aStart: number, b: readonly ProseMirrorNode[], bStart: number): ChangeHunk[] {
  const pairs = commonPairs(a, b, (x, y) => x.eq(y)) ?? [];
  const hunks: ChangeHunk[] = [];
  let i = 0, j = 0, aPos = aStart, bPos = bStart;
  for (const [pi, pj] of [...pairs, [a.length, b.length] as [number, number]]) {
    const aGap = a.slice(i, pi), bGap = b.slice(j, pj);
    if (aGap.length || bGap.length) diffRun(aGap, aPos, bGap, bPos, hunks);
    aPos += sizeOf(aGap) + (pi < a.length ? a[pi].nodeSize : 0);
    bPos += sizeOf(bGap) + (pj < b.length ? b[pj].nodeSize : 0);
    i = pi + 1; j = pj + 1;
  }
  return hunks;
}

/** Diff two documents, limited to the top-level blocks that differ. */
export function diffDocuments(before: ProseMirrorNode, after: ProseMirrorNode): ChangeHunk[] {
  const start = before.content.findDiffStart(after.content);
  if (start === null) return [];
  let { a: endA, b: endB } = before.content.findDiffEnd(after.content)!;
  const overlap = start - Math.min(endA, endB);
  if (overlap > 0) { endA += overlap; endB += overlap; }
  // Index of the child containing (or starting at) pos, and that child's offset.
  const locate = (fragment: Fragment, pos: number) => {
    let index = 0, offset = 0;
    while (index < fragment.childCount && offset + fragment.child(index).nodeSize <= pos) offset += fragment.child(index++).nodeSize;
    return { index, offset };
  };
  const { index: first, offset } = locate(before.content, start);
  const childEnd = (fragment: Fragment, pos: number) => {
    const found = locate(fragment, Math.min(pos, fragment.size));
    return Math.max(first, found.offset === pos ? found.index : found.index + 1);
  };
  const lastA = childEnd(before.content, endA), lastB = childEnd(after.content, endB);
  return diffNodes(childNodes(before, first, lastA), offset, childNodes(after, first, lastB), offset);
}

let nextChangeId = 0;
function trackChanges(before: ProseMirrorNode, after: ProseMirrorNode, source: ChangeSource): TrackedChange[] {
  return diffDocuments(before, after).map((hunk) => {
    const id = `${source}-${++nextChangeId}`;
    return { id, group: id, source, mode: "applied", block: hunk.block, from: hunk.b.from, to: hunk.b.to, other: hunk.aContent, showActions: true };
  });
}

/** Drawn and decided by whoever set it, not settled in the document. */
const isOwned = (change: TrackedChange) => change.mode === "preview" || change.channel !== undefined;

/** An owned change in the document, with what is typed in it or at its end, until its owner draws it again. */
function growChange(change: TrackedChange, tr: Transaction): TrackedChange | null {
  const from = tr.mapping.map(change.from, change.from === change.to ? -1 : 1);
  const to = Math.max(from, tr.mapping.map(change.to, 1));
  // A block change covers whole nodes: an edit that joined them with their neighbours leaves it no place.
  if (change.block && (tr.doc.resolve(from).parent.inlineContent || tr.doc.resolve(to).parent.inlineContent)) return null;
  return { ...change, from, to };
}

// Keep changes anchored through unrelated edits. Editing inside a change (or
// replacing the document) settles it: the user has taken ownership of the text.
// One that its owner keeps in the document grows with the typing instead.
//
// A change the edit did not move stays the same object, and one that moved
// remembers the change it came from: the decorations built for it are reused,
// shifted, instead of being rebuilt (see `changeDecorations`).
const movedFrom = new WeakMap<TrackedChange, TrackedChange>();
function mapChanges(changes: TrackedChange[], tr: Transaction) {
  if (!changes.length) return changes;
  let unchanged = true;
  const mapped = changes.flatMap((change) => {
    let { from, to } = change;
    if (change.mode === "applied" && isOwned(change)) {
      const grown = growChange(change, tr);
      if (grown && grown.from === from && grown.to === to) return [change];
      unchanged = false;
      if (grown && grown.to - grown.from === to - from) movedFrom.set(grown, movedFrom.get(change) ?? change);
      return grown ? [grown] : [];
    }
    for (const map of tr.mapping.maps) {
      let touched = false;
      map.forEach((start, end) => { if (from === to ? start < from && end > from : start < to && end > from) touched = true; });
      if (touched) { unchanged = false; return []; }
      const empty = from === to;
      from = map.map(from, 1);
      to = empty ? from : Math.max(from, map.map(to, -1));
    }
    if (from === change.from && to === change.to) return [change];
    unchanged = false;
    const moved = { ...change, from, to };
    movedFrom.set(moved, movedFrom.get(change) ?? change);
    return [moved];
  });
  return unchanged ? changes : mapped;
}

/** Decision units: applied hunks individually, previews per suggestion. */
export function tiptapChangeUnits(changes: readonly TrackedChange[]) {
  const units = new Map<string, { group: string; ids: string[]; from: number; source: ChangeSource; label?: string; author?: ChangeAuthor; channel?: string; decidable: boolean }>();
  for (const change of changes) {
    const key = change.channel ? `${change.channel} ${change.group}` : change.group;
    const unit = units.get(key);
    if (unit) { unit.ids.push(change.id); unit.from = Math.min(unit.from, change.from); }
    else units.set(key, { group: change.group, ids: [change.id], from: change.from, source: change.source, label: change.label, ...(change.author ? { author: change.author } : {}), ...(change.channel ? { channel: change.channel } : {}), decidable: change.decidable !== false });
  }
  return [...units.values()].sort((a, b) => a.from - b.from);
}

/** Accept or reject changes by id. Applied changes are settled here; those
 * with an owner are forwarded to it as whole groups. */
export function decideTiptapChanges(view: EditorView, ids: readonly string[] | "all", decision: ChangeDecision) {
  const state = tiptapChangesKey.getState(view.state);
  const chosen = state?.changes.filter((change) => change.decidable !== false && (ids === "all" || ids.includes(change.id))) ?? [];
  if (!chosen.length) return false;
  const applied = chosen.filter((change) => !isOwned(change));
  if (applied.length) {
    const tr = view.state.tr.setMeta(tiptapChangesKey, { type: "resolve", ids: applied.map((change) => change.id) } satisfies TiptapChangesMeta);
    if (decision === "reject") {
      closeHistory(tr);
      // Restore from the end so earlier positions stay valid.
      for (const change of [...applied].sort((a, b) => b.from - a.from)) tr.replace(change.from, change.to, new Slice(change.other, 0, 0));
    } else tr.setMeta("addToHistory", false);
    view.dispatch(tr);
  }
  const previews = chosen.filter(isOwned);
  for (const channel of new Set(previews.map((change) => change.channel))) {
    const groups = [...new Set(previews.filter((change) => change.channel === channel).map((change) => change.group))];
    const decide = channel === undefined ? state!.decide : state!.deciders?.[channel];
    if (groups.length) decide?.(groups, decision);
  }
  return true;
}

const ICONS = { accept: ["M20 6 9 17l-5-5"], reject: ["M18 6 6 18", "m6 6 12 12"] };
function icon(paths: string[]) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", width: "13", height: "13", fill: "none", stroke: "currentColor", "stroke-width": "2.5", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(name, value);
  for (const d of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

// Serialized nodes lack their node views: render math and resolve image assets.
function enhance(root: HTMLElement, documentPath: string) {
  const within = (selector: string) => [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll<HTMLElement>(selector)];
  for (const element of within("[data-latex]")) {
    try { katex.render(element.dataset.latex ?? "", element, { displayMode: element.dataset.type === "block-math", throwOnError: false }); }
    catch { element.textContent = element.dataset.latex ?? ""; }
  }
  for (const image of within("img") as HTMLImageElement[]) image.src = markdownAssetSource(documentPath, image.getAttribute("src") ?? "");
  return root;
}

type WidgetParts = { toDOM: (view: EditorView) => Node; spec: { side: number; key: string; marks: never[]; ignoreSelection: boolean; stopEvent: () => boolean } };
const widgetAt = (pos: number, parts: WidgetParts) => Decoration.widget(pos, parts.toDOM, parts.spec);

function contentWidgetParts(side: number, key: string, className: string, build: (serializer: DOMSerializer) => Node, documentPath: string, change?: TrackedChange, index = 0): WidgetParts {
  return { toDOM: (view) => {
    const serializer = DOMSerializer.fromSchema(view.state.schema);
    let root = build(serializer);
    if (!(root instanceof HTMLElement)) {
      const wrapper = document.createElement("span");
      wrapper.append(root);
      root = wrapper;
    }
    const element = root as HTMLElement;
    element.classList.add("libera-change", "libera-change-widget", ...className.split(" "));
    element.contentEditable = "false";
    element.setAttribute("aria-label", className.includes("deleted") ? "Original text" : "Proposed text");
    if (change?.channel && change.editable && change.sources) {
      const { channel, sources } = change;
      element.dataset.changeSources = sources.join(" ");
      element.classList.add("libera-change-editable");
      element.addEventListener("click", (event) => {
        const state = tiptapChangesKey.getState(view.state);
        if (element.dataset.editing || event.button !== 0) return;
        event.preventDefault();
        // Read when asked for: this widget outlives changes elsewhere in its suggestion, which move its place there.
        const piece = () => tiptapChangesKey.getState(view.state)?.changes.find((item) => item.id === change.id && item.channel === channel)?.pieces?.[index] ?? null;
        state?.editors?.[channel]?.(sources, element, event, piece);
      });
    }
    return enhance(element, documentPath);
  }, spec: { side, key: change?.editable ? `${key}:edit:${change.sources?.join(" ")}` : key, marks: [], ignoreSelection: true, stopEvent: () => true } };
}
function contentWidget(pos: number, side: number, key: string, className: string, build: (serializer: DOMSerializer) => Node, documentPath: string, change?: TrackedChange, index = 0) {
  return widgetAt(pos, contentWidgetParts(side, key, className, build, documentPath, change, index));
}

// Author colours come from collaborators, so only plain colour values reach a style attribute.
const SAFE_COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%]+\)|[a-z]{3,20})$/i;
const authorColor = (author?: ChangeAuthor) => (author?.color && SAFE_COLOR.test(author.color) ? author.color : undefined);
export function changeAuthorLabel(author: ChangeAuthor) {
  return author.kind === "ai" ? `AI · on behalf of ${author.name}` : author.name;
}

function actionsWidgetParts(change: TrackedChange, ids: string[]): WidgetParts {
  return { toDOM: (view) => {
    const root = document.createElement(change.block ? "div" : "span");
    root.className = `libera-change-actions${change.block ? " libera-change-actions-block" : ""}`;
    root.contentEditable = "false";
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", change.label ? `${change.label} actions` : "Proposed change actions");
    if (change.author) {
      const author = document.createElement("span");
      author.className = "libera-change-author";
      const color = authorColor(change.author);
      if (color) author.style.setProperty("--libera-change-author", color);
      const dot = document.createElement("span");
      dot.className = "libera-change-author-dot";
      dot.setAttribute("aria-hidden", "true");
      // Inline styles: the shared stylesheet has no rules for author labels yet.
      Object.assign(dot.style, { display: "inline-block", width: "0.55em", height: "0.55em", borderRadius: "50%", marginInlineEnd: "4px", backgroundColor: color ?? "currentColor" });
      author.style.paddingInline = "6px 2px";
      author.append(dot, changeAuthorLabel(change.author));
      root.append(author);
    }
    if (change.label) {
      const label = document.createElement("span");
      label.className = "libera-change-actions-label";
      label.textContent = change.label;
      root.append(label);
    }
    for (const decision of change.decidable === false ? [] : (["reject", "accept"] as const)) {
      const button = document.createElement("button");
      const title = decision === "accept" ? "Accept change" : "Reject change";
      button.type = "button";
      button.title = title;
      button.dataset.decision = decision;
      button.setAttribute("aria-label", title);
      button.append(icon(ICONS[decision]));
      if (change.block) button.append(decision === "accept" ? "Accept" : "Reject");
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", (event) => { event.preventDefault(); decideTiptapChanges(view, ids, decision); });
      root.append(button);
    }
    return root;
  }, spec: { side: 1000, key: `${change.id}:actions:${change.label ?? ""}:${ids.length}:${change.decidable === false ? "view" : "decide"}:${change.author ? `${change.author.kind ?? ""}:${change.author.name}:${change.author.color ?? ""}` : ""}`, marks: [], ignoreSelection: true, stopEvent: () => true } };
}
const actionsWidget = (change: TrackedChange, ids: string[]) => widgetAt(change.to, actionsWidgetParts(change, ids));

/** The full rebuild of every decoration; `changeDecorations` must always agree with it. */
export function changeDecorationsFull(doc: ProseMirrorNode, changes: TrackedChange[], documentPath: string) {
  const groups = new Map(tiptapChangeUnits(changes).map((unit) => [unit.channel ? `${unit.channel} ${unit.group}` : unit.group, unit.ids]));
  const decorations: Decoration[] = [];
  for (const change of changes) {
    const inDocument = change.mode === "applied" ? "inserted" : "deleted";
    const shown = change.mode === "applied" ? "deleted" : "inserted";
    const color = authorColor(change.author);
    // Authored changes expose their author's colour to CSS as --libera-change-author.
    const authored = color ? { style: `--libera-change-author: ${color}` } : {};
    if (change.from < change.to) {
      if (change.block) {
        for (let pos = change.from; pos < change.to;) {
          const node = doc.nodeAt(pos);
          if (!node) break;
          decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: `libera-change libera-change-${inDocument}-block`, ...authored }));
          pos += node.nodeSize;
        }
      } else decorations.push(Decoration.inline(change.from, change.to, { class: `libera-change libera-change-${inDocument}`, ...authored }));
    }
    if (change.other.size) {
      // Originals precede the proposal they were replaced by; previewed
      // proposals follow the original passage they would replace.
      const pos = change.mode === "applied" ? change.from : change.to;
      const side = (index: number) => change.mode === "applied" ? -1000 + index : 1 + index;
      if (change.block) {
        childNodes(change.other).forEach((node, index) => decorations.push(contentWidget(pos, side(index), `${change.id}:${shown}:${index}`, `libera-change-${shown}-block`, (serializer) => serializer.serializeNode(node), documentPath, change, index)));
      } else decorations.push(contentWidget(pos, side(0), `${change.id}:${shown}`, `libera-change-${shown}`, (serializer) => serializer.serializeFragment(change.other), documentPath, change));
    }
    if (change.showActions) decorations.push(actionsWidget(change, groups.get(change.channel ? `${change.channel} ${change.group}` : change.group) ?? [change.id]));
  }
  return DecorationSet.create(doc, decorations);
}

/** Work counter for tests: change entries built from scratch, and entries moved to new positions. */
export const changeDecorationWork = { built: 0, shifted: 0 };

// What one change contributes to the decoration set, at positions relative to
// the change, so the same entry serves wherever an edit elsewhere moves it.
type DecorationPart = { start: number; end: number; make: (from: number, to: number) => Decoration };
type ChangeEntry = {
  from: number; to: number; ids: string[];
  // Sizes of the nodes a block change decorates one by one (null: not a block change).
  nodeSizes: number[] | null;
  parts: DecorationPart[]; decorations: Decoration[];
};
export type ChangeEntries = WeakMap<TrackedChange, ChangeEntry>;

function buildEntry(doc: ProseMirrorNode, change: TrackedChange, ids: string[], documentPath: string): ChangeEntry {
  changeDecorationWork.built++;
  const inDocument = change.mode === "applied" ? "inserted" : "deleted";
  const shown = change.mode === "applied" ? "deleted" : "inserted";
  const color = authorColor(change.author);
  const authored = color ? { style: `--libera-change-author: ${color}` } : {};
  const parts: DecorationPart[] = [];
  const widget = (pos: number, widgetParts: WidgetParts) => parts.push({ start: pos - change.from, end: pos - change.from, make: (at) => widgetAt(at, widgetParts) });
  let nodeSizes: number[] | null = null;
  if (change.from < change.to) {
    if (change.block) {
      nodeSizes = [];
      const attrs = { class: `libera-change libera-change-${inDocument}-block`, ...authored };
      for (let pos = change.from; pos < change.to;) {
        const node = doc.nodeAt(pos);
        if (!node) break;
        nodeSizes.push(node.nodeSize);
        parts.push({ start: pos - change.from, end: pos + node.nodeSize - change.from, make: (from, to) => Decoration.node(from, to, attrs) });
        pos += node.nodeSize;
      }
    } else {
      const attrs = { class: `libera-change libera-change-${inDocument}`, ...authored };
      parts.push({ start: 0, end: change.to - change.from, make: (from, to) => Decoration.inline(from, to, attrs) });
    }
  }
  if (change.other.size) {
    const pos = change.mode === "applied" ? change.from : change.to;
    const side = (index: number) => change.mode === "applied" ? -1000 + index : 1 + index;
    if (change.block) {
      childNodes(change.other).forEach((node, index) => widget(pos, contentWidgetParts(side(index), `${change.id}:${shown}:${index}`, `libera-change-${shown}-block`, (serializer) => serializer.serializeNode(node), documentPath, change, index)));
    } else widget(pos, contentWidgetParts(side(0), `${change.id}:${shown}`, `libera-change-${shown}`, (serializer) => serializer.serializeFragment(change.other), documentPath, change));
  }
  if (change.showActions) widget(change.to, actionsWidgetParts(change, ids));
  return { from: change.from, to: change.to, ids, nodeSizes, parts, decorations: parts.map((part) => part.make(change.from + part.start, change.from + part.end)) };
}

// A block change decorates the nodes it covers; the entry still fits only if
// the document has nodes of the same sizes there.
function sameNodes(doc: ProseMirrorNode, change: TrackedChange, sizes: number[] | null) {
  if (!sizes) return true;
  let index = 0;
  for (let pos = change.from; pos < change.to;) {
    const node = doc.nodeAt(pos);
    if (!node) break;
    if (sizes[index++] !== node.nodeSize) return false;
    pos += node.nodeSize;
  }
  return index === sizes.length;
}

/**
 * The decoration set for `changes`, reusing what was built for a change that
 * only moved: its decorations are the same relative to the change, so they are
 * shifted instead of rebuilt. The set itself is created afresh from the same
 * ordered list `changeDecorationsFull` would produce, so both always agree.
 */
export function changeDecorations(doc: ProseMirrorNode, changes: TrackedChange[], documentPath: string, entries: ChangeEntries) {
  const groups = new Map(tiptapChangeUnits(changes).map((unit) => [unit.channel ? `${unit.channel} ${unit.group}` : unit.group, unit.ids]));
  const decorations: Decoration[] = [];
  for (const change of changes) {
    const ids = groups.get(change.channel ? `${change.channel} ${change.group}` : change.group) ?? [change.id];
    const root = movedFrom.get(change) ?? change;
    let entry = entries.get(root);
    const fits = entry && entry.to - entry.from === change.to - change.from && entry.ids.length === ids.length
      && entry.ids.every((id, index) => id === ids[index]) && sameNodes(doc, change, entry.nodeSizes);
    if (!entry || !fits) {
      entry = buildEntry(doc, change, ids, documentPath);
      entries.set(root, entry);
    } else if (entry.from !== change.from) {
      changeDecorationWork.shifted++;
      const base = change.from;
      entry.decorations = entry.parts.map((part) => part.make(base + part.start, base + part.end));
      entry.from = change.from;
      entry.to = change.to;
    }
    for (const decoration of entry.decorations) decorations.push(decoration);
  }
  return DecorationSet.create(doc, decorations);
}

export const TiptapChanges = Extension.create<{ documentPath: string }>({
  name: "liberaChanges",
  addOptions: () => ({ documentPath: "" }),
  addProseMirrorPlugins() {
    const { documentPath } = this.options;
    const entries: ChangeEntries = new WeakMap();
    return [new Plugin<TiptapChangesState>({
      key: tiptapChangesKey,
      state: {
        init: () => ({ changes: [], decorations: DecorationSet.empty }),
        apply(tr, value, oldState, newState) {
          const meta = tr.getMeta(tiptapChangesKey) as TiptapChangesMeta | undefined;
          let { changes, decide, deciders, editors } = value;
          if (tr.docChanged) changes = mapChanges(changes, tr);
          if (meta?.type === "track") changes = [...changes, ...trackChanges(oldState.doc, newState.doc, meta.source)];
          else if (meta?.type === "resolve") changes = changes.filter((change) => !meta.ids.includes(change.id));
          else if (meta?.type === "retrack") changes = [...changes.filter((change) => change.mode !== "applied" || change.source !== meta.source), ...trackChanges(meta.before, newState.doc, meta.source)];
          else if (meta?.type === "preview") {
            const size = newState.doc.content.size;
            const channel = meta.channel;
            const incoming = meta.changes.filter((change) => change.from >= 0 && change.from <= change.to && change.to <= size).map((change) => (channel ? { ...change, channel } : change));
            // An empty update onto a channel with no previews leaves the set of
            // changes as it is, so keep its identity (the bar compares by it).
            if (incoming.length || changes.some((change) => isOwned(change) && change.channel === channel))
              changes = [...changes.filter((change) => !isOwned(change) || change.channel !== channel), ...incoming];
            if (channel === undefined) decide = meta.decide;
            else {
              deciders = { ...deciders, [channel]: meta.decide ?? (() => {}) };
              if (meta.edit) editors = { ...editors, [channel]: meta.edit };
            }
          }
          // Unmoved changes may keep their array, but the set is built per document: its tree follows the node boundaries.
          if (changes === value.changes && decide === value.decide && deciders === value.deciders && editors === value.editors && !(tr.docChanged && changes.length)) return value;
          if (changes !== value.changes) changes = [...changes].sort((a, b) => a.from - b.from || a.to - b.to);
          return { changes, decide, ...(deciders ? { deciders } : {}), ...(editors ? { editors } : {}), decorations: changes.length ? changeDecorations(newState.doc, changes, documentPath, entries) : DecorationSet.empty };
        },
      },
      props: {
        decorations: (state) => tiptapChangesKey.getState(state)?.decorations,
        handleKeyDown(view, event) {
          if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey) return false;
          if (event.key === "Enter") return decideTiptapChanges(view, "all", "accept");
          if (event.key === "Backspace") return decideTiptapChanges(view, "all", "reject");
          return false;
        },
      },
    })];
  },
});
