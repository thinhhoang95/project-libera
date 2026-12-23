// Preview-mode rendering of overlay suggestions in CodeMirror (plan M3.1).
//
// The document is never changed: the text a suggestion would replace is
// struck through (red, as in latex/codemirror/review.ts) and tinted with the
// author's colour, the replacement is drawn as a green widget after it, and
// the last suggestion of each group carries a label and Accept / Reject /
// Reply buttons whose behaviour the app supplies. Pending text the local
// account may change is edited in place (inline-editor.ts).
//
// Cost on large documents: suggestions are resolved against Yjs only when the
// annotations map changes. Text edits map the cached ranges through the
// CodeMirror change set (with the same associativity as the stored relative
// positions) and recheck only the suggestions an edit touched; those are then
// re-resolved exactly through Yjs in a microtask, which catches undo
// restoring deleted text and deleted neighbours of insertion points.

import { type EditorState, Facet, StateEffect, StateField, type Extension, type Range, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from "@codemirror/view";
import type * as Y from "yjs";
import type { SuggestionRecord } from "../protocol/schema";
import { activeSuggestionField, changesActiveSuggestion, inlineEditorExtension, inlineSuggestionEditing, inlineTargets, renderSuggestionText, type InlineTarget, type SuggestionForm } from "./inline-editor";
import { groupKey, listSuggestions, memoizedText, resolveSuggestion, suggestionsMap, type ResolvedSuggestion, type StaleReason, type SuggestionsTarget } from "./model";

export interface SuggestionAuthor {
  name: string;
  color: string;
}

/** One suggestion as the editor shows it. */
export interface ViewSuggestion {
  id: string;
  groupId: string;
  record: SuggestionRecord;
  from: number;
  to: number;
  currentText: string;
  isStale: boolean;
  staleReason?: StaleReason;
  isInsertion: boolean;
}

/** What the action callbacks receive: a whole group, since groups are decided together. */
export interface SuggestionGroupRef {
  groupId: string;
  ids: string[];
  suggestions: ViewSuggestion[];
}

export interface SuggestionPreviewOptions {
  ytext: Y.Text;
  annotations: SuggestionsTarget;
  /** Display name and colour of a suggestion's account. For AI suggestions this is the user it acted for. */
  author: (record: SuggestionRecord) => SuggestionAuthor;
  /**
   * Whether to show Accept and Reject (editors and owners; never for viewers
   * or commenters). A function is read on every redraw, so a role change
   * shows after `refreshSuggestionPreview`.
   */
  canDecide?: boolean | (() => boolean);
  onAccept?: (group: SuggestionGroupRef) => void;
  onReject?: (group: SuggestionGroupRef) => void;
  onReply?: (group: SuggestionGroupRef) => void;
}

const previewConfig = Facet.define<SuggestionPreviewOptions, SuggestionPreviewOptions | null>({ combine: (values) => values[0] ?? null });

const setSuggestionItems = StateEffect.define<ViewSuggestion[]>();
const patchSuggestionItems = StateEffect.define<ViewSuggestion[]>();

type FieldValue = { items: ViewSuggestion[]; decorations: DecorationSet; touched: readonly string[] };

export function toViewSuggestion(resolved: ResolvedSuggestion): ViewSuggestion {
  return {
    id: resolved.record.id,
    groupId: groupKey(resolved.record),
    record: resolved.record,
    from: resolved.start,
    to: resolved.end,
    currentText: resolved.currentText,
    isStale: resolved.isStale,
    staleReason: resolved.staleReason,
    isInsertion: resolved.isInsertion,
  };
}

const sortItems = (items: ViewSuggestion[]) => items.sort((a, b) => a.from - b.from || a.to - b.to || a.record.createdAt - b.record.createdAt || a.id.localeCompare(b.id));

function resolveAll(config: SuggestionPreviewOptions, docLength: number): ViewSuggestion[] {
  const records = listSuggestions(config.annotations, { status: ["pending", "stale"] });
  // Ranges past the editor's end mean the editor has not caught up with Yjs
  // yet; they are re-resolved on the next refresh.
  const text = memoizedText(config.ytext);
  return sortItems(records.map((record) => toViewSuggestion(resolveSuggestion(config.ytext, record, text))).filter((item) => item.to <= docLength));
}

/** Map a cached suggestion through a change set the way its relative positions move. */
function mapItem(item: ViewSuggestion, tr: Transaction): { item: ViewSuggestion; touched: boolean } {
  const changes = tr.changes;
  const length = tr.startState.doc.length;
  const touched = (item.isInsertion
    ? changes.touchesRange(Math.max(0, item.from - 1), Math.min(length, item.to + 1))
    : changes.touchesRange(item.from, item.to)) !== false;
  const from = item.isInsertion ? changes.mapPos(item.from, -1) : changes.mapPos(item.from, 1);
  const to = Math.max(from, item.isInsertion ? changes.mapPos(item.to, 1) : changes.mapPos(item.to, -1));
  if (!touched) return from === item.from && to === item.to ? { item, touched } : { item: { ...item, from, to }, touched };
  const currentText = tr.newDoc.sliceString(from, to);
  let staleReason: StaleReason | undefined;
  if (item.record.status === "stale") staleReason = item.record.staleReason ?? "text-changed";
  else if (item.isInsertion) staleReason = currentText !== "" ? "text-changed" : item.staleReason;
  else if (to <= from) staleReason = "target-removed";
  else if (currentText !== item.record.baseQuote) staleReason = "text-changed";
  return { item: { ...item, from, to, currentText, isStale: staleReason !== undefined, staleReason }, touched };
}

const suggestionsField = StateField.define<FieldValue>({
  create(state) {
    const config = state.facet(previewConfig);
    const items = config ? resolveAll(config, state.doc.length) : [];
    return { items, decorations: buildDecorations(state, items), touched: [] };
  },
  update(value, tr) {
    let items = value.items;
    let touched: string[] = [];
    let replaced = false;
    if (tr.docChanged && items.length) {
      items = items.map((item) => {
        const mapped = mapItem(item, tr);
        if (mapped.touched) touched.push(item.id);
        return mapped.item;
      });
    }
    for (const effect of tr.effects) {
      if (effect.is(setSuggestionItems)) { items = sortItems([...effect.value]); touched = []; replaced = true; }
      if (effect.is(patchSuggestionItems)) {
        const patch = new Map(effect.value.map((item) => [item.id, item]));
        items = sortItems(items.map((item) => patch.get(item.id) ?? item));
        touched = touched.filter((id) => !patch.has(id));
        replaced = true;
      }
    }
    if (tr.effects.some((effect) => changesActiveSuggestion(effect))
      || tr.startState.facet(inlineSuggestionEditing) !== tr.state.facet(inlineSuggestionEditing)) replaced = true;
    if (!tr.docChanged && !replaced) return value.touched.length ? { ...value, touched: [] } : value;
    // Untouched suggestions only moved, exactly as their decorations map;
    // anything touched or replaced is redrawn.
    const decorations = replaced || touched.length ? buildDecorations(tr.state, items) : value.decorations.map(tr.changes);
    return { items, decorations, touched };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

/** Suggestions currently shown, in document order. */
export function previewSuggestions(state: EditorState): readonly ViewSuggestion[] {
  return state.field(suggestionsField, false)?.items ?? [];
}

/** Groups shown in the editor, in document order of their first suggestion. */
export function previewGroups(state: EditorState): SuggestionGroupRef[] {
  const groups = new Map<string, SuggestionGroupRef>();
  for (const item of previewSuggestions(state)) {
    const group = groups.get(item.groupId);
    if (group) { group.ids.push(item.id); group.suggestions.push(item); } else groups.set(item.groupId, { groupId: item.groupId, ids: [item.id], suggestions: [item] });
  }
  return [...groups.values()];
}

/* ---- Widgets --------------------------------------------------------------------- */

export function authorLabel(record: SuggestionRecord, author: SuggestionAuthor): string {
  return record.actor.kind === "ai" ? `AI · on behalf of ${author.name}` : author.name;
}

function staleTooltip(item: ViewSuggestion): string {
  const why = item.staleReason === "target-removed" ? "The text this suggestion was made for was deleted." : "The text changed after this suggestion was made.";
  return `${why}\nWas: ${JSON.stringify(item.record.baseQuote)}\nNow: ${JSON.stringify(item.currentText)}\nProposed: ${JSON.stringify(item.record.replacement)}`;
}

class ReplacementWidget extends WidgetType {
  // Not named `editable`: that CodeMirror flag would leave out the
  // `contenteditable=false` around the text, which is what makes the text
  // inside a field of its own (see inline-editor.ts).
  constructor(readonly id: string, readonly text: string, readonly form: SuggestionForm, readonly color: string, readonly stale: boolean, readonly title: string, readonly canEdit: boolean, readonly isInsertion: boolean) { super(); }
  eq(other: ReplacementWidget) {
    return other.id === this.id && other.text === this.text && other.form === this.form && other.color === this.color && other.stale === this.stale && other.title === this.title && other.canEdit === this.canEdit && other.isInsertion === this.isInsertion;
  }
  toDOM(view: EditorView) {
    const element = document.createElement(this.form === "inline" ? "span" : "div");
    element.dataset.suggestionId = this.id;
    element.dataset.form = this.form;
    this.render(element, view);
    return element;
  }
  updateDOM(element: HTMLElement, view: EditorView) {
    if (element.dataset.suggestionId !== this.id || element.dataset.form !== this.form) return false;
    this.render(element, view);
    return true;
  }
  private render(element: HTMLElement, view: EditorView) {
    element.className = `cm-collab-suggestion-inserted${this.form === "inline" ? "" : " cm-collab-suggestion-inserted-block"}${this.stale ? " cm-collab-suggestion-stale" : ""}${this.canEdit ? " cm-collab-suggestion-editable" : ""}`;
    element.style.setProperty("--collab-author", this.color);
    if (this.title) element.title = this.title; else element.removeAttribute("title");
    // Lines of its own end where the block ends: the final break is kept, not drawn.
    const tail = this.form !== "inline" && this.text.endsWith("\n") ? "\n" : "";
    renderSuggestionText(view, element, {
      id: this.id, form: this.form, tail, isInsertion: this.isInsertion, editable: this.canEdit,
      text: tail ? this.text.slice(0, -1) : this.text,
      label: `Suggested: ${this.text}`,
    });
  }
  ignoreEvent() { return true; }
}

class ActionsWidget extends WidgetType {
  constructor(readonly groupId: string, readonly label: string, readonly color: string, readonly count: number, readonly stale: boolean, readonly title: string, readonly canDecide: boolean) { super(); }
  eq(other: ActionsWidget) {
    return other.groupId === this.groupId && other.label === this.label && other.color === this.color && other.count === this.count && other.stale === this.stale && other.title === this.title && other.canDecide === this.canDecide;
  }
  toDOM(view: EditorView) {
    const root = document.createElement("span");
    root.className = `libera-change-actions cm-collab-suggestion-actions${this.stale ? " cm-collab-suggestion-stale" : ""}`;
    root.contentEditable = "false";
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", `Suggestion by ${this.label}`);
    root.style.setProperty("--collab-author", this.color);
    if (this.title) root.title = this.title;
    const label = document.createElement("span");
    label.className = "cm-collab-suggestion-label";
    label.textContent = `${this.stale ? "Stale · " : ""}${this.label}${this.count > 1 ? ` · ${this.count} changes` : ""}`;
    root.append(label);
    const config = view.state.facet(previewConfig);
    const button = (text: string, action: "accept" | "reject" | "reply", handler: ((group: SuggestionGroupRef) => void) | undefined) => {
      if (!handler) return;
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = text;
      element.className = `cm-collab-suggestion-${action}`;
      element.dataset.action = action;
      element.addEventListener("mousedown", (event) => event.preventDefault());
      element.addEventListener("click", (event) => {
        event.preventDefault();
        const group = previewGroups(view.state).find((candidate) => candidate.groupId === this.groupId);
        if (group) handler(group);
      });
      root.append(element);
    };
    if (this.canDecide) {
      button("Reject", "reject", config?.onReject);
      // A stale group cannot be accepted until it is refreshed.
      if (!this.stale) button("Accept", "accept", config?.onAccept);
    }
    button("Reply", "reply", config?.onReply);
    return root;
  }
  ignoreEvent() { return true; }
}

/** Whole lines read best as lines of their own; anything else stays in the line it changes. */
function naturalForm(state: EditorState, item: ViewSuggestion): SuggestionForm {
  const { doc } = state;
  const text = item.record.replacement;
  if (!text.includes("\n") || doc.lineAt(item.from).from !== item.from) return "inline";
  // Inserted lines push the line they are typed in front of down.
  if (item.to === item.from) return text.endsWith("\n") ? "above" : "inline";
  const last = doc.lineAt(item.to);
  return item.to === last.to || item.to === last.from ? "below" : "inline";
}

/** The pending suggestions that can be edited in place (through suggest mode), and how each is drawn. */
function editableTargets(state: EditorState): readonly InlineTarget[] {
  if (!state.facet(inlineSuggestionEditing)) return [];
  const active = state.field(activeSuggestionField, false);
  return previewSuggestions(state).flatMap((item) => (isEditable(state, item) && item.record.replacement
    ? [{ id: item.id, from: item.from, to: item.to, isInsertion: item.isInsertion, form: active?.id === item.id ? active.form : naturalForm(state, item) }]
    : []));
}

function isEditable(state: EditorState, item: ViewSuggestion): boolean {
  return !item.isStale && item.record.status === "pending" && !!state.facet(inlineSuggestionEditing)?.canEdit(item.record);
}

function buildDecorations(state: EditorState, items: readonly ViewSuggestion[]): DecorationSet {
  const config = state.facet(previewConfig);
  if (!config || !items.length) return Decoration.none;
  const active = state.field(activeSuggestionField, false);
  const canDecide = typeof config.canDecide === "function" ? config.canDecide() : !!config.canDecide;
  const doc = state.doc;
  const ranges: Range<Decoration>[] = [];
  const lastOfGroup = new Map<string, ViewSuggestion>();
  const counts = new Map<string, number>();
  const groupStale = new Map<string, boolean>();
  for (const item of items) {
    lastOfGroup.set(item.groupId, item);
    counts.set(item.groupId, (counts.get(item.groupId) ?? 0) + 1);
    groupStale.set(item.groupId, (groupStale.get(item.groupId) ?? false) || item.isStale);
  }
  for (const item of items) {
    if (item.to > doc.length) continue;
    const author = config.author(item.record);
    const title = item.isStale ? staleTooltip(item) : "";
    const style = `--collab-author: ${author.color}`;
    // Whole lines end at the start of the next one; what is drawn after them stays on theirs.
    const visibleEnd = item.to - 1 > item.from && item.currentText.endsWith("\n") ? item.to - 1 : item.to;
    if (item.to > item.from) {
      ranges.push(Decoration.mark({
        class: `cm-collab-suggestion-deleted${item.isStale ? " cm-collab-suggestion-stale" : ""}`,
        attributes: { style, "data-suggestion-id": item.id, ...(title ? { title } : {}) },
      }).range(item.from, visibleEnd));
    }
    if (item.record.replacement) {
      const form = active?.id === item.id ? active.form : naturalForm(state, item);
      const widget = new ReplacementWidget(item.id, item.record.replacement, form, author.color, item.isStale, title, isEditable(state, item), item.isInsertion);
      // Text in the line is drawn before the caret at its point, after what it
      // replaces: typing there in suggest mode visibly extends it.
      const line = doc.lineAt(item.to);
      if (form === "inline") ranges.push(Decoration.widget({ widget, side: -1 }).range(item.to));
      else if (form === "above") ranges.push(Decoration.widget({ widget, side: -1, block: true }).range(line.from));
      // A target that ends with its line break ends at the start of the next line.
      else ranges.push(Decoration.widget({ widget, side: 1, block: true }).range(line.from === item.to && item.to > item.from ? item.to - 1 : line.to));
    }
    if (lastOfGroup.get(item.groupId) === item) {
      const stale = groupStale.get(item.groupId) ?? false;
      const widget = new ActionsWidget(item.groupId, authorLabel(item.record, author), author.color, counts.get(item.groupId) ?? 1, stale, title, canDecide);
      ranges.push(Decoration.widget({ widget, side: 2 }).range(visibleEnd));
    }
  }
  return Decoration.set(ranges, true);
}

/* ---- Keeping in step with the annotations map --------------------------------------- */

const refresher = ViewPlugin.define((view) => {
  const config = view.state.facet(previewConfig);
  if (!config) return {};
  const map = suggestionsMap(config.annotations);
  let destroyed = false;
  let fullScheduled = false;
  const pending = new Set<string>();
  let patchScheduled = false;
  // Dispatching is deferred: the map can change while the view is updating
  // (suggest mode writes from an update listener).
  const refreshAll = () => {
    if (fullScheduled) return;
    fullScheduled = true;
    queueMicrotask(() => {
      fullScheduled = false;
      if (!destroyed) view.dispatch({ effects: setSuggestionItems.of(resolveAll(config, view.state.doc.length)) });
    });
  };
  const patch = () => {
    if (patchScheduled) return;
    patchScheduled = true;
    queueMicrotask(() => {
      patchScheduled = false;
      if (destroyed || !pending.size) return;
      const ids = [...pending];
      pending.clear();
      const text = memoizedText(config.ytext);
      const items = ids.flatMap((id) => {
        const record = map.get(id);
        return record && (record.status === "pending" || record.status === "stale") ? [toViewSuggestion(resolveSuggestion(config.ytext, record, text))] : [];
      }).filter((item) => item.to <= view.state.doc.length);
      if (items.length) view.dispatch({ effects: patchSuggestionItems.of(items) });
    });
  };
  const observer = () => refreshAll();
  map.observe(observer);
  return {
    update(update) {
      const touched = update.state.field(suggestionsField).touched;
      if (!touched.length) return;
      for (const id of touched) pending.add(id);
      patch();
    },
    destroy() {
      destroyed = true;
      map.unobserve(observer);
    },
  };
});

const theme = EditorView.baseTheme({
  ".cm-collab-suggestion-deleted": {
    textDecoration: "line-through",
    textDecorationColor: "color-mix(in srgb, var(--change-del, #d14343) 75%, transparent)",
    backgroundColor: "color-mix(in srgb, var(--change-del, #d14343) 14%, transparent)",
    boxShadow: "inset 0 -2px 0 var(--collab-author, transparent)",
    borderRadius: "2px",
  },
  ".cm-collab-suggestion-inserted": {
    backgroundColor: "color-mix(in srgb, var(--change-add, #2f9e44) 20%, transparent)",
    borderBottom: "2px solid var(--collab-author, var(--change-add, #2f9e44))",
    borderRadius: "2px",
    whiteSpace: "pre-wrap",
  },
  ".cm-collab-suggestion-accepted": { whiteSpace: "pre-wrap" },
  ".cm-collab-suggestion-text": { outline: "none", whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  ".cm-collab-suggestion-editable .cm-collab-suggestion-text": { cursor: "text", caretColor: "currentColor" },
  ".cm-collab-suggestion-editable:focus-within": { backgroundColor: "color-mix(in srgb, var(--change-add, #2f9e44) 30%, transparent)" },
  ".cm-collab-suggestion-inserted-block": { display: "block", paddingInline: "6px 20px", boxShadow: "inset 3px 0 0 var(--change-add, #2f9e44)", borderRadius: "0" },
  ".cm-collab-suggestion-stale": {
    textDecorationStyle: "dashed",
    backgroundColor: "color-mix(in srgb, #d08700 14%, transparent)",
    outline: "1px dashed color-mix(in srgb, #d08700 70%, transparent)",
  },
  ".cm-collab-suggestion-actions": {
    display: "inline-flex",
    gap: "2px",
    alignItems: "center",
    marginInlineStart: "4px",
    fontSize: "0.75em",
    verticalAlign: "baseline",
  },
  ".cm-collab-suggestion-label": {
    padding: "0 5px",
    borderRadius: "999px",
    color: "white",
    backgroundColor: "var(--collab-author, #6b7280)",
    whiteSpace: "nowrap",
  },
  ".cm-collab-suggestion-actions button": { font: "inherit", padding: "0 5px", borderRadius: "4px", border: "1px solid currentColor", background: "transparent", cursor: "pointer" },
  ".cm-collab-suggestion-accept": { color: "var(--change-add, #2f9e44)" },
  ".cm-collab-suggestion-reject": { color: "var(--change-del, #d14343)" },
});

/**
 * Re-resolves and redraws every suggestion, for changes the annotations map
 * does not announce: author names and colours that arrived later, or a role
 * change that shows or hides Accept and Reject.
 */
export function refreshSuggestionPreview(view: EditorView): void {
  const config = view.state.facet(previewConfig);
  if (config) view.dispatch({ effects: setSuggestionItems.of(resolveAll(config, view.state.doc.length)) });
}

/** Renders the overlay suggestions of `annotations` over `ytext` in this editor. */
export function suggestionPreview(options: SuggestionPreviewOptions): Extension {
  return [previewConfig.of(options), inlineEditorExtension, suggestionsField, inlineTargets.of(editableTargets), refresher, theme];
}

/* ---- Stepping -------------------------------------------------------------------- */

function reveal(view: EditorView, group: SuggestionGroupRef) {
  const from = group.suggestions[0].from;
  view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: "center" }) });
  return group;
}

/** Moves the cursor to the next group after it (wrapping), and returns that group. */
export function nextSuggestion(view: EditorView, wrap = true): SuggestionGroupRef | null {
  const groups = previewGroups(view.state);
  if (!groups.length) return null;
  const head = view.state.selection.main.head;
  const next = groups.find((group) => group.suggestions[0].from > head) ?? (wrap ? groups[0] : null);
  return next ? reveal(view, next) : null;
}

/** Moves the cursor to the previous group before it (wrapping), and returns that group. */
export function previousSuggestion(view: EditorView, wrap = true): SuggestionGroupRef | null {
  const groups = previewGroups(view.state);
  if (!groups.length) return null;
  const head = view.state.selection.main.head;
  const previous = [...groups].reverse().find((group) => group.suggestions[0].from < head) ?? (wrap ? groups.at(-1)! : null);
  return previous ? reveal(view, previous) : null;
}
