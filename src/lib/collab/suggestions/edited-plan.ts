// How an edit of the edited file (every open suggestion accepted) becomes
// edits of what it is made of: the shared text and the suggestions on it.
//
// The edited file is a list of nodes in reading order: runs of the shared
// text, and pieces, one per suggestion shown, each standing for the text it
// replaces (`quote`, empty for an insertion). Planning changes the list so
// that it reads as the user left it; edited-text.ts then writes the
// difference. Nothing here touches Yjs.
//
// While suggesting, the shared text never changes: what is typed or deleted
// in it joins the user's own suggestion beside it, or makes a new one. An
// edit within suggested text changes that suggestion, or, where the user may
// not change it, makes a suggestion of their own for the whole of it.
// Suggestions of others lying whole inside a passage the user replaces are
// left as they are: the user's suggestion starts first, so it is the one the
// edited file shows.
//
// With Suggesting off, an editor's typing goes to the shared text itself,
// and only edits within suggested text change a suggestion.

import { findClusterBreak } from "@codemirror/state";

export interface EditedOp {
  from: number;
  to: number;
  insert: string;
}

export interface BaseRun {
  kind: "base";
  text: string;
  /** Where it is in the shared text; missing for text the plan adds. */
  at?: number;
}

export interface EditedPiece {
  kind: "piece";
  /** The suggestion, or null for one this plan makes. */
  id: string | null;
  /** The shared text it replaces. */
  quote: string;
  /** Where that is in the shared text. */
  at?: number;
  text: string;
  /** The local account's: its own, or what AI proposed for it. */
  mine: boolean;
  /** Typed by the local user, so further typing beside it may join it. */
  own: boolean;
  /** Whether the local account may change its text. */
  editable: boolean;
  changed?: boolean;
  /** Made by the edit being planned. */
  fresh?: boolean;
  /** Lies over suggestions of others, which it hides. */
  covers?: boolean;
}

export type EditedNode = BaseRun | EditedPiece;

export interface EditedPlan {
  nodes: EditedNode[];
  /** What changes in the shared text itself, in its offsets, in order (only with Suggesting off). */
  content: EditedOp[];
  /** The account's own suggestions with nothing left to propose, or joined into another. */
  discarded: Set<string>;
  /** Someone else's insertions the user emptied. */
  emptied: Set<string>;
  /** Text typed where it could not be recorded. */
  refused: string;
}

export interface EditedPlanContext {
  /** Text outside suggestions is edited itself instead of suggested. */
  direct: boolean;
  /** The edit is an AI result: a suggestion of its own, never part of what the user typed. */
  ai: boolean;
}

export const editedText = (nodes: readonly EditedNode[]) => nodes.map((node) => node.text).join("");
export const baseText = (nodes: readonly EditedNode[]) => nodes.map((node) => (node.kind === "base" ? node.text : node.quote)).join("");

const quoteOf = (node: EditedNode) => (node.kind === "base" ? node.text : node.quote);
const isInsertion = (node: EditedNode | undefined) => node?.kind === "piece" && !node.quote;

/** Applies `ops` (offsets of the text before all of them, in order) to `nodes`. */
export function planEditedOps(nodes: readonly EditedNode[], ops: readonly EditedOp[], context: EditedPlanContext): EditedPlan {
  const plan: EditedPlan = { nodes: nodes.map((node) => ({ ...node })), content: [], discarded: new Set(), emptied: new Set(), refused: "" };
  // Last to first, so earlier offsets stay valid.
  for (const op of [...ops].reverse()) {
    applyOp(plan, op, context);
    for (const node of plan.nodes) if (node.kind === "piece") delete node.fresh;
  }
  if (context.direct) plan.content = contentOps(plan.nodes, baseText(nodes).length);
  settle(plan);
  if (context.direct) separateInsertions(plan);
  return plan;
}

/** What turns the shared text into the one `nodes` stand on. */
function contentOps(nodes: readonly EditedNode[], length: number): EditedOp[] {
  const ops: EditedOp[] = [];
  let position = 0, insert = "";
  const reach = (at: number) => {
    if (at > position || insert) ops.push({ from: position, to: at, insert });
    insert = "";
  };
  for (const node of nodes) {
    if (node.at === undefined) { insert += quoteOf(node); continue; }
    reach(node.at);
    position = node.at + quoteOf(node).length;
  }
  reach(length);
  return ops;
}

function applyOp(plan: EditedPlan, { from, to, insert }: EditedOp, context: EditedPlanContext) {
  if (from < to) {
    let position = 0;
    for (const node of plan.nodes) {
      const end = position + node.text.length;
      if (node.kind === "piece" && position <= from && to <= end) {
        // Within one suggestion's text: that suggestion says something else now.
        within(plan, node, position, from, to, insert, context);
        return;
      }
      position = end;
    }
    if (context.direct) removeDirect(plan, from, to); else removeSuggesting(plan, from, to, context);
  }
  if (insert) insertAt(plan, from, insert, context);
}

/** Replaces `from`..`to` of the text of one suggestion, which starts at `position`. */
function within(plan: EditedPlan, node: EditedPiece, position: number, from: number, to: number, insert: string, context: EditedPlanContext) {
  const text = node.text.slice(0, from - position) + insert + node.text.slice(to - position);
  if (node.editable) { change(node, text); return; }
  // One the user may not change: theirs replaces the same passage, over it.
  const length = node.text.length;
  if (!context.direct) removeSuggesting(plan, position, position + length, context);
  if (context.direct || plan.nodes.includes(node)) plan.refused += insert;
  else if (text) insertAt(plan, position, text, context);
}

function change(piece: EditedPiece, text: string) {
  piece.text = text;
  piece.changed = true;
}

/** Index of the first node that starts at or after `at`, splitting a run of shared text there. */
function split(nodes: EditedNode[], at: number): number {
  let position = 0;
  for (let index = 0; index < nodes.length; index++) {
    if (position >= at) return index;
    const node = nodes[index];
    if (node.kind === "base" && at < position + node.text.length) {
      nodes.splice(index, 1, { ...node, text: node.text.slice(0, at - position) }, { ...node, text: node.text.slice(at - position), ...(node.at === undefined ? {} : { at: node.at + at - position }) });
      return index + 1;
    }
    position += node.text.length;
  }
  return nodes.length;
}

interface Covered {
  node: EditedNode;
  /** What stays of its text. */
  kept: string;
  /** None of its text is outside the range. */
  whole: boolean;
  /** Some of its text is in the range. */
  hit: boolean;
}

/** Splits the runs at both ends of the range and returns the nodes from the first to the last with text in it. */
function cover(nodes: EditedNode[], from: number, to: number): { first: number; covered: Covered[] } {
  split(nodes, from);
  split(nodes, to);
  let position = 0, first = -1, last = -1;
  const covered: Covered[] = [];
  nodes.forEach((node, index) => {
    const end = position + node.text.length;
    if (position < to && end > from) { if (first < 0) first = index; last = index; }
    const start = Math.max(from, position) - position, stop = Math.min(to, end) - position;
    const hit = stop > start;
    covered.push({ node, kept: hit ? node.text.slice(0, start) + node.text.slice(stop) : node.text, whole: !hit || (start === 0 && stop === node.text.length), hit });
    position = end;
  });
  return { first, covered: covered.slice(first, last + 1) };
}

function removeDirect(plan: EditedPlan, from: number, to: number) {
  const { nodes } = plan;
  const { first, covered } = cover(nodes, from, to);
  const goes = (item: Covered | undefined) => !!item && item.whole && quoteOf(item.node) !== "";
  /** Whether shared text next to an insertion goes, which leaves the insertion without its place. */
  const loosened = (index: number) => {
    for (const step of [-1, 1]) {
      let at = index + step;
      while (covered[at] && isInsertion(covered[at].node)) at += step;
      if (goes(covered[at])) return true;
    }
    return false;
  };
  const rest: EditedNode[] = [];
  covered.forEach((item, index) => {
    const { node } = item;
    if (node.kind === "base") return;
    if (!item.whole) {
      if (node.editable) change(node, item.kept);
      rest.push(node);
    } else if (node.quote || loosened(index)) {
      // Someone else's suggestion for text that is gone turns stale, as it does when the text is deleted beside it.
      if (node.mine && node.id) plan.discarded.add(node.id);
    } else {
      if (node.editable) change(node, "");
      rest.push(node);
    }
  });
  nodes.splice(first, covered.length, ...rest);
}

function removeSuggesting(plan: EditedPlan, from: number, to: number, context: EditedPlanContext) {
  const { nodes } = plan;
  const joins = (node: EditedNode | undefined) => node?.kind === "piece" && node.own && !context.ai;
  const { first, covered } = cover(nodes, from, to);
  let start = first, stop = first + covered.length;
  // The user's own suggestions beside the range grow over it.
  while (joins(nodes[start - 1])) { start--; covered.unshift({ node: nodes[start], kept: nodes[start].text, whole: false, hit: false }); }
  while (joins(nodes[stop])) { covered.push({ node: nodes[stop], kept: nodes[stop].text, whole: false, hit: false }); stop++; }

  const before = nodes.slice(0, start), after = nodes.slice(stop);
  const out: EditedNode[] = [];
  let span: Covered[] = [];
  const flush = (next: EditedNode | undefined) => {
    const parts = span;
    span = [];
    out.push(...joinSpan(plan, parts, out.length ? out : before, next, joins));
  };
  covered.forEach((item) => {
    const { node } = item;
    if (node.kind === "base" || joins(node) || item.whole) { span.push(item); return; }
    // Part of someone else's text goes: their suggestion changes, and what lies on either side of it stays apart.
    flush(undefined);
    if (node.editable) change(node, item.kept);
    out.push(node);
  });
  flush(after[0]);
  plan.nodes = [...before, ...out, ...after].filter((node) => node.kind === "piece" || node.text);
}

/**
 * Makes one suggestion of `parts`. To be shown instead of the suggestions of
 * others in it, it has to start before the first and end after the last, so
 * where it would not it takes in a neighbouring character (of `previous` or
 * `next`, shared text). Without one, the others are emptied instead.
 */
function joinSpan(plan: EditedPlan, parts: Covered[], previous: EditedNode[], next: EditedNode | undefined, joins: (node: EditedNode | undefined) => boolean): EditedNode[] {
  if (!parts.some((part) => part.hit)) return parts.map((part) => part.node);
  const other = (part: Covered) => part.node.kind === "piece" && !joins(part.node);
  const quoted = (some: Covered[]) => some.some((part) => quoteOf(part.node) !== "");
  const around = (index: number): EditedNode[] => {
    const piece = parts[index].node as EditedPiece;
    if (piece.editable && parts[index].hit) change(piece, parts[index].kept);
    return [...joinSpan(plan, parts.slice(0, index), previous, undefined, joins), piece, ...joinSpan(plan, parts.slice(index + 1), [piece], next, joins)];
  };
  let left = "", right = "";
  const firstOther = parts.findIndex(other), lastInsertion = parts.findLastIndex((part) => other(part) && isInsertion(part.node));
  const before = previous.at(-1);
  const takesLeft = firstOther >= 0 && !quoted(parts.slice(0, firstOther)), takesRight = lastInsertion >= 0 && !quoted(parts.slice(lastInsertion + 1));
  if (takesLeft && !(before?.kind === "base" && before.text)) return around(firstOther);
  if (takesRight && !(next?.kind === "base" && next.text)) return around(lastInsertion);
  if (takesLeft && before) {
    left = before.text.slice(findClusterBreak(before.text, before.text.length, false));
    before.text = before.text.slice(0, -left.length);
  }
  if (takesRight && next) {
    right = next.text.slice(0, findClusterBreak(next.text, 0));
    next.text = next.text.slice(right.length);
  }
  const own = parts.flatMap((part) => (joins(part.node) ? [part.node as EditedPiece] : []));
  for (const piece of own.slice(1)) if (piece.id) plan.discarded.add(piece.id);
  return [{
    kind: "piece", id: own[0]?.id ?? null, mine: true, own: joinsNew(joins), editable: true, changed: true, fresh: true,
    covers: firstOther >= 0 || own.some((piece) => piece.covers),
    quote: left + parts.map((part) => quoteOf(part.node)).join("") + right,
    text: left + own.map((piece) => parts.find((part) => part.node === piece)!.kept).join("") + right,
  }];
}

/** Whether a new suggestion made now is one that later typing joins (the user's, not AI's). */
const joinsNew = (joins: (node: EditedNode | undefined) => boolean) => joins({ kind: "piece", id: null, quote: "", text: "", mine: true, own: true, editable: true });

function insertAt(plan: EditedPlan, at: number, insert: string, context: EditedPlanContext) {
  const { nodes } = plan;
  let position = 0;
  for (const node of nodes) {
    const end = position + node.text.length;
    if (node.kind === "piece" && position < at && at < end) {
      within(plan, node, position, at, at, insert, context);
      return;
    }
    position = end;
  }
  const first = split(nodes, at);
  // Suggestions that only delete have no text: several nodes can be at the point.
  let last = first;
  while (nodes[last] && !nodes[last].text) last++;
  const left = nodes[first - 1], right = nodes[last], between = nodes.slice(first, last);
  const piece = (node: EditedNode | undefined, test: (piece: EditedPiece) => boolean | undefined): EditedPiece | null => (node?.kind === "piece" && node.editable && test(node) ? node : null);
  /** Adds to the suggestion beside the point that passes `test`: before the point, at it, then after it. */
  const extend = (test: (piece: EditedPiece) => boolean | undefined, sides: { left?: boolean; right?: boolean } = {}) => {
    const target: EditedPiece | null | undefined = (sides.left !== false && piece(left, test)) || between.map((node) => piece(node, test)).find(Boolean);
    if (target) { change(target, target.text + insert); return true; }
    const follower = sides.right !== false && piece(right, test);
    if (follower) change(follower, insert + follower.text);
    return !!follower;
  };
  const added = (quote: string, text: string): EditedPiece => ({ kind: "piece", id: null, quote, text, mine: true, own: !context.ai, editable: true, changed: true });

  if (extend((node) => node.fresh)) return;
  if (context.direct) {
    if (left?.kind === "piece" && extend((node) => node.mine, { right: false })) return;
    nodes.splice(first, 0, { kind: "base", text: insert });
    return;
  }
  if (!context.ai && extend((node) => node.own)) return;
  if (!context.ai && left?.kind === "piece" && piece(left, (node) => node.mine)) { change(left, left.text + insert); return; }
  // Two insertions at one point cannot both be accepted.
  for (let slot = first; slot <= last; slot++) {
    if (isInsertion(nodes[slot - 1]) || isInsertion(nodes[slot])) continue;
    nodes.splice(slot, 0, added("", insert));
    return;
  }
  if (extend((node) => node.mine)) return;
  // So beside someone else's, the new text replaces the neighbouring character with itself.
  if (right?.kind === "base" && right.text) {
    const character = right.text.slice(0, findClusterBreak(right.text, 0));
    right.text = right.text.slice(character.length);
    nodes.splice(last, 0, added(character, insert + character));
  } else if (left?.kind === "base" && left.text) {
    const character = left.text.slice(findClusterBreak(left.text, left.text.length, false));
    left.text = left.text.slice(0, -character.length);
    nodes.splice(first, 0, added(character, character + insert));
  } else extend(() => true);
}

/** Drops what proposes nothing any more, and joins neighbouring runs of shared text. */
function settle(plan: EditedPlan) {
  const nodes: EditedNode[] = [];
  const add = (node: EditedNode) => {
    const last = nodes.at(-1);
    if (node.kind === "base" && last?.kind === "base") last.text += node.text;
    else if (node.kind === "piece" || node.text) nodes.push(node);
  };
  for (const node of plan.nodes) {
    if (node.kind === "piece" && node.changed && node.text === node.quote && !node.covers) {
      if (node.mine) {
        if (node.id) plan.discarded.add(node.id);
        add({ kind: "base", text: node.quote });
        continue;
      }
      if (!node.quote && node.id) plan.emptied.add(node.id);
    }
    add(node);
  }
  plan.nodes = nodes;
}

/**
 * Deleting the text between two insertions leaves them at one point, where
 * only one of them could be accepted: they are joined, or the second is made
 * to replace the character after it with itself.
 */
function separateInsertions(plan: EditedPlan) {
  const { nodes } = plan;
  for (let index = 1; index < nodes.length; index++) {
    const first = nodes[index - 1], second = nodes[index];
    if (first.kind !== "piece" || second.kind !== "piece" || first.quote || second.quote) continue;
    const next = nodes[index + 1];
    if (!(first.mine && second.mine) && second.editable && next?.kind === "base") {
      const character = next.text.slice(0, findClusterBreak(next.text, 0));
      second.quote = character;
      change(second, second.text + character);
      next.text = next.text.slice(character.length);
      if (!next.text) nodes.splice(index + 1, 1);
    } else if (first.editable && second.editable) {
      change(first, first.text + second.text);
      change(second, "");
      if (second.id) (second.mine ? plan.discarded : plan.emptied).add(second.id);
      if (second.mine) nodes.splice(index--, 1);
    }
  }
}
