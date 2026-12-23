// Editing suggested text in place (plan M3.2).
//
// Suggested text is not in the document, so CodeMirror cannot put its caret in
// it: it is a widget. The widget holds a small text field of its own (an
// editing host inside a `contenteditable=false` wrapper; directly inside
// CodeMirror's content it would not be a host at all, and would get neither
// focus nor `input` events). The browser runs the caret, selection and IME in
// it; every edit is written to the suggestion through suggest mode, so it
// shares its undo history.
//
// The caret crosses the field's edges as if the text were in the document:
// arrow keys walk in and out, Backspace at its start takes the character
// before it, and emptying it gives the caret back to the document.

import { indentUnit } from "@codemirror/language";
import { EditorSelection, Facet, Prec, StateEffect, StateField, findClusterBreak, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, keymap } from "@codemirror/view";
import type { SuggestionRecord } from "../protocol/schema";

/** What the fields need from suggest mode, which owns the writes and their undo history. */
export interface InlineSuggestionEditing {
  /** Whether typing in the document makes suggestions right now. */
  active: (state: EditorState) => boolean;
  /** Whether this account may change a suggestion's text. */
  canEdit(record: SuggestionRecord): boolean;
  replace(id: string, replacement: string): void;
  /** Removes an insertion whose text was emptied. */
  discard(id: string): void;
  /** Extends a suggestion over the character before it (Backspace at the start of its text). */
  extendBack(id: string): void;
  undo(): void;
  redo(): void;
  /** Ends the current undo step. */
  stopCapturing(): void;
}

/** Provided by suggest mode: the pending replacements you may change become editable in place. */
export const inlineSuggestionEditing = Facet.define<InlineSuggestionEditing, InlineSuggestionEditing | null>({ combine: (values) => values[0] ?? null });

/** Where the text of a suggestion is drawn: in the line, or as lines of its own above or below the text it changes. */
export type SuggestionForm = "inline" | "above" | "below";

/** The suggestion whose text has the caret. Its form is kept while typing changes what it would otherwise be. */
export interface ActiveSuggestion {
  id: string;
  form: SuggestionForm;
}
const setActiveSuggestion = StateEffect.define<ActiveSuggestion | null>();
export const activeSuggestionField = StateField.define<ActiveSuggestion | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setActiveSuggestion)) value = effect.value;
    return value;
  },
});

/** An editable suggestion, as the caret meets it in the document. */
export interface InlineTarget {
  id: string;
  from: number;
  to: number;
  form: SuggestionForm;
  isInsertion: boolean;
}

/** Suggestions that have a field now, in document order. The preview provides them. */
export const inlineTargets = Facet.define<(state: EditorState) => readonly InlineTarget[], (state: EditorState) => readonly InlineTarget[]>({
  combine: (values) => values[0] ?? (() => []),
});

const FIELD_CLASS = "cm-collab-suggestion-text";

interface FieldState {
  id: string;
  form: SuggestionForm;
  /** The final line break of text drawn as lines of its own: not shown, but kept. */
  tail: string;
  isInsertion: boolean;
}
const fields = new WeakMap<HTMLElement, FieldState>();

/* ---- Text and caret of a field ---------------------------------------------------- */

function readText(node: Node): string {
  let text = "";
  node.childNodes.forEach((child) => {
    if (child.nodeType === 3) text += (child as Text).data;
    // The browser ends an emptied or newly broken line with a placeholder break.
    else if (child.nodeName === "BR") text += child === node.lastChild ? "" : "\n";
    else text += readText(child);
  });
  return text;
}

function readSelection(field: HTMLElement): { anchor: number; head: number } | null {
  const selection = field.ownerDocument.getSelection();
  if (!selection?.anchorNode || !selection.focusNode || !field.contains(selection.anchorNode) || !field.contains(selection.focusNode)) return null;
  const offset = (node: Node, at: number) => {
    const range = field.ownerDocument.createRange();
    range.setStart(field, 0);
    range.setEnd(node, at);
    return range.toString().length;
  };
  return { anchor: offset(selection.anchorNode, selection.anchorOffset), head: offset(selection.focusNode, selection.focusOffset) };
}

function writeText(field: HTMLElement, text: string) {
  field.textContent = text;
  // A block ends with its last line of text: an empty last line needs a
  // placeholder to be drawn (readText leaves it out again).
  if (field.nodeName === "DIV" && text.endsWith("\n")) field.append(field.ownerDocument.createElement("br"));
}

function placeSelection(field: HTMLElement, anchor: number, head = anchor) {
  const selection = field.ownerDocument.getSelection();
  if (!selection) return;
  // One text node (and a placeholder), as writeText leaves it: anything else is normalised first.
  if (field.firstChild?.nodeType !== 3 || field.childNodes.length > 1) writeText(field, readText(field));
  const node = field.firstChild as Text | null;
  if (!node) { selection.collapse(field, 0); return; }
  const length = node.data.length;
  // On an empty last line the caret stands between the text and the placeholder; at the end of the text it would be drawn (and type) before the break.
  const point = (offset: number): [Node, number] => (offset >= length && node.nextSibling ? [field, 1] : [node, Math.min(offset, length)]);
  selection.setBaseAndExtent(...point(anchor), ...point(head));
}

/** Where a caret at the end of the difference between two texts stands. */
function caretAfterChange(before: string, after: string): number {
  let tail = 0;
  const limit = Math.min(before.length, after.length);
  while (tail < limit && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return after.length - tail;
}

/** Start of the word (or run of spaces or signs) that ends `text`, as Backspace by word removes it. */
export function lastWordStart(text: string): number {
  return text.length - (/(?:\s*(?:[\p{L}\p{M}\p{N}_]+|[^\s\p{L}\p{M}\p{N}_]+)|\s+)$/u.exec(text)?.[0].length ?? 0);
}

/* ---- Between the document and a field --------------------------------------------- */

// Text drawn in the line sits just before the document's caret at `to`, so the
// end of the field and that caret look the same: only one of them is a stop.
// Text on lines of its own ends where the next document line starts.
function positionAfter(state: EditorState, target: InlineTarget): number {
  if (target.form === "inline") return target.to;
  if (target.form === "above" || state.doc.lineAt(target.to).from === target.to) return target.to;
  return Math.min(state.doc.length, target.to + 1);
}

function fieldOf(view: EditorView, id: string): HTMLElement | null {
  for (const field of view.contentDOM.querySelectorAll<HTMLElement>(`.${FIELD_CLASS}`)) if (fields.get(field)?.id === id) return field;
  return null;
}

/** Puts the caret in the text of a suggestion; false when it has no field on screen. */
export function enterSuggestion(view: EditorView, id: string, place: (text: string) => { anchor: number; head: number }): boolean {
  const field = fieldOf(view, id);
  if (!field) return false;
  const { anchor, head } = place(readText(field));
  field.focus({ preventScroll: true });
  placeSelection(field, anchor, head);
  return true;
}

function leave(view: EditorView, position: number) {
  const pos = Math.max(0, Math.min(position, view.state.doc.length));
  view.dispatch({ selection: EditorSelection.cursor(pos), effects: [setActiveSuggestion.of(null), EditorView.scrollIntoView(pos)] });
  view.focus();
}

/** Leaves through the top or bottom, keeping the caret's column. False when the caret has lines left inside. */
function leaveVertically(view: EditorView, field: HTMLElement, down: boolean): boolean {
  const selection = field.ownerDocument.getSelection();
  if (!selection?.isCollapsed || !selection.rangeCount) return false;
  const contents = field.ownerDocument.createRange();
  contents.selectNodeContents(field);
  const lines = contents.getClientRects();
  const caret = selection.getRangeAt(0).getClientRects()[0];
  if (!caret || !lines.length) return false;
  if (down ? caret.bottom < lines[lines.length - 1].bottom - 2 : caret.top > lines[0].top + 2) return false;
  const y = down ? caret.bottom + view.defaultLineHeight / 2 : caret.top - view.defaultLineHeight / 2;
  const pos = view.posAtCoords({ x: caret.left, y });
  if (pos === null) return false;
  leave(view, pos);
  return true;
}

/* ---- The field -------------------------------------------------------------------- */

const targetFor = (view: EditorView, id: string) => view.state.facet(inlineTargets)(view.state).find((target) => target.id === id) ?? null;

/** Saves what the field holds. Emptied text leaves the field: nothing is left to edit there. */
function commit(view: EditorView, field: HTMLElement, composing: boolean) {
  const state = fields.get(field);
  const editing = view.state.facet(inlineSuggestionEditing);
  if (!state || !editing) return;
  const text = readText(field);
  if (text) { editing.replace(state.id, text + state.tail); return; }
  if (composing) return;
  const at = targetFor(view, state.id)?.to ?? view.state.selection.main.head;
  if (state.isInsertion) editing.discard(state.id); else editing.replace(state.id, "");
  leave(view, at);
}

function insertText(view: EditorView, field: HTMLElement, insert: string) {
  const text = readText(field);
  const selection = readSelection(field) ?? { anchor: text.length, head: text.length };
  const from = Math.min(selection.anchor, selection.head), to = Math.max(selection.anchor, selection.head);
  writeText(field, text.slice(0, from) + insert + text.slice(to));
  placeSelection(field, from + insert.length);
  commit(view, field, false);
}

function onKeyDown(view: EditorView, field: HTMLElement, event: KeyboardEvent) {
  const state = fields.get(field);
  const editing = view.state.facet(inlineSuggestionEditing);
  if (!state || !editing || event.isComposing || event.keyCode === 229) return;
  const handled = () => { event.preventDefault(); };
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key;
  if (mod && !event.altKey && key.toLowerCase() === "z") { handled(); if (event.shiftKey) editing.redo(); else editing.undo(); return; }
  if (mod && !event.altKey && !event.shiftKey && key.toLowerCase() === "y") { handled(); editing.redo(); return; }
  if (mod && !event.altKey && !event.shiftKey && key.toLowerCase() === "a") {
    handled();
    const length = readText(field).length, all = readSelection(field);
    // Everything here first, then everything in the document.
    if (all && Math.abs(all.anchor - all.head) === length) {
      leave(view, 0);
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length }, userEvent: "select" });
    } else placeSelection(field, 0, length);
    return;
  }
  if (key === "Enter" && !mod) { handled(); insertText(view, field, "\n"); return; }
  if (key === "Tab" && !mod && !event.altKey) { handled(); if (!event.shiftKey) insertText(view, field, view.state.facet(indentUnit)); return; }
  const target = targetFor(view, state.id);
  if (!target) return;
  if (key === "Escape") { handled(); event.stopPropagation(); leave(view, target.to); return; }
  if (mod || event.altKey || event.shiftKey) return;
  if (key === "ArrowUp" || key === "ArrowDown") { if (leaveVertically(view, field, key === "ArrowDown")) handled(); return; }
  const selection = readSelection(field);
  if (!selection || selection.anchor !== selection.head) return;
  const atStart = selection.head === 0, atEnd = selection.head === readText(field).length;
  const after = positionAfter(view.state, target);
  const step = (from: number, forward: boolean) => view.moveByChar(EditorSelection.cursor(from), forward).head;
  if (key === "ArrowLeft" && atStart) { handled(); leave(view, target.form === "below" && after > target.to ? target.to : step(target.to, false)); }
  else if (key === "ArrowRight" && atEnd) { handled(); leave(view, target.form === "inline" ? step(target.to, true) : after); }
  else if (key === "Backspace" && atStart) { handled(); if (editing.active(view.state)) editing.extendBack(state.id); }
  else if (key === "Delete" && atEnd) {
    handled();
    if (target.form !== "inline" || !editing.active(view.state)) return;
    const next = step(target.to, true);
    // The document's own Delete, which suggest mode turns into a wider suggestion.
    if (next > target.to) { leave(view, target.to); view.dispatch({ changes: { from: target.to, to: next }, userEvent: "delete.forward" }); }
  }
}

function bind(view: EditorView, field: HTMLElement) {
  field.addEventListener("focus", () => {
    const state = fields.get(field);
    if (!state) return;
    view.state.facet(inlineSuggestionEditing)?.stopCapturing();
    if (view.state.field(activeSuggestionField, false)?.id === state.id) return;
    const target = targetFor(view, state.id);
    // The document's own caret waits beside the text, so the active line and commands that read it are where the user is.
    const beside = target && (target.form === "below" && positionAfter(view.state, target) === target.to ? target.to - 1 : target.to);
    view.dispatch({ selection: typeof beside === "number" ? EditorSelection.cursor(beside) : undefined, effects: setActiveSuggestion.of({ id: state.id, form: state.form }) });
  });
  field.addEventListener("blur", () => {
    // Deferred: a redraw can blur the field, and the window losing focus does too.
    setTimeout(() => {
      const state = fields.get(field);
      if (!state || field.ownerDocument.activeElement === field || !view.dom.isConnected) return;
      view.state.facet(inlineSuggestionEditing)?.stopCapturing();
      if (view.state.field(activeSuggestionField, false)?.id === state.id && !fieldOf(view, state.id)?.matches(":focus")) view.dispatch({ effects: setActiveSuggestion.of(null) });
    });
  });
  field.addEventListener("input", (event) => commit(view, field, (event as InputEvent).isComposing));
  field.addEventListener("compositionend", () => commit(view, field, false));
  field.addEventListener("beforeinput", (event) => {
    const kind = (event as InputEvent).inputType;
    const editing = view.state.facet(inlineSuggestionEditing);
    if (kind === "historyUndo" || kind === "historyRedo") { event.preventDefault(); if (kind === "historyUndo") editing?.undo(); else editing?.redo(); }
    else if (kind === "insertParagraph" || kind === "insertLineBreak") { event.preventDefault(); insertText(view, field, "\n"); }
  });
  field.addEventListener("paste", (event) => {
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain");
    if (text) insertText(view, field, text.replace(/\r\n?/g, "\n"));
  });
  // Dropped content would arrive as markup, and moving text out would edit the document.
  field.addEventListener("dragstart", (event) => event.preventDefault());
  field.addEventListener("drop", (event) => event.preventDefault());
  field.addEventListener("keydown", (event) => onKeyDown(view, field, event));
}

export interface FieldContent extends FieldState {
  /** The text shown, without `tail`. */
  text: string;
  label: string;
  editable: boolean;
}

/** Draws suggested text in `parent`, as a field when it is editable, keeping the caret when it is being edited. */
export function renderSuggestionText(view: EditorView, parent: HTMLElement, content: FieldContent) {
  const { text, label, editable, ...state } = content;
  let field = parent.querySelector<HTMLElement>(`.${FIELD_CLASS}`);
  if (!field) {
    field = parent.ownerDocument.createElement(state.form === "inline" ? "span" : "div");
    field.className = FIELD_CLASS;
    bind(view, field);
    parent.append(field);
  }
  fields.set(field, state);
  const before = readText(field);
  // The field's own edits come back from the store unchanged: the caret stays where it is.
  if (before !== text || !field.firstChild) {
    const focused = field.ownerDocument.activeElement === field;
    writeText(field, text);
    if (focused) placeSelection(field, caretAfterChange(before, text));
  }
  if (editable) {
    // Plain text only: no markup from paste or formatting shortcuts.
    if (!field.hasAttribute("contenteditable")) {
      field.setAttribute("contenteditable", "true");
      try { field.contentEditable = "plaintext-only"; } catch { /* older browsers keep "true" */ }
      field.setAttribute("role", "textbox");
      field.setAttribute("aria-multiline", "true");
      field.spellcheck = true;
    }
    field.setAttribute("aria-label", label);
  } else for (const name of ["contenteditable", "role", "aria-multiline", "aria-label", "spellcheck"]) field.removeAttribute(name);
}

/* ---- The document's side ---------------------------------------------------------- */

function enterFromDocument(view: EditorView, direction: "left" | "right", mode: "move" | "select" | "word" = "move"): boolean {
  const { main, ranges } = view.state.selection;
  if (ranges.length > 1 || !main.empty) return false;
  const targets = view.state.facet(inlineTargets)(view.state);
  if (!targets.length) return false;
  const head = main.head;
  if (direction === "right") {
    const next = view.moveByChar(main, true).head;
    const target = targets.find((item) => (positionAfter(view.state, item) > item.to ? head === item.to : next === item.to && next !== head));
    return !!target && enterSuggestion(view, target.id, () => ({ anchor: 0, head: 0 }));
  }
  const target = targets.filter((item) => positionAfter(view.state, item) === head).at(-1);
  if (!target) return false;
  return enterSuggestion(view, target.id, (text) => {
    // On lines of its own, the text's end is a place the document's caret is not at.
    const to = mode === "word" ? lastWordStart(text) : target.form === "inline" ? findClusterBreak(text, text.length, false) : text.length;
    return { anchor: mode === "select" ? text.length : to, head: to };
  });
}

/** When the text being edited is gone (undone, decided, stale), its caret goes back to the document. */
const caretKeeper = ViewPlugin.define((view) => {
  let destroyed = false;
  let last: number | null = null;
  return {
    update(update) {
      const active = update.state.field(activeSuggestionField);
      if (!active) { last = null; return; }
      const target = update.state.facet(inlineTargets)(update.state).find((item) => item.id === active.id);
      if (target) { last = target.to; return; }
      const position = last === null ? update.state.selection.main.head : update.changes.mapPos(Math.min(last, update.startState.doc.length));
      last = null;
      queueMicrotask(() => {
        if (destroyed || view.state.field(activeSuggestionField)?.id !== active.id) return;
        const focused = view.dom.ownerDocument.activeElement;
        // Only when nothing else took the focus meanwhile.
        if (!focused || focused === view.dom.ownerDocument.body || view.dom.contains(focused)) leave(view, position);
        else view.dispatch({ effects: setActiveSuggestion.of(null) });
      });
    },
    destroy() { destroyed = true; },
  };
});

export const inlineEditorExtension: Extension = [
  activeSuggestionField,
  caretKeeper,
  Prec.high(keymap.of([
    { key: "ArrowRight", run: (view) => enterFromDocument(view, "right") },
    { key: "ArrowLeft", run: (view) => enterFromDocument(view, "left"), shift: (view) => enterFromDocument(view, "left", "select") },
    { key: "Ctrl-ArrowLeft", mac: "Alt-ArrowLeft", run: (view) => enterFromDocument(view, "left", "word") },
  ])),
];

/** True when an effect moved the caret into or out of a suggestion's text. */
export const changesActiveSuggestion = (effect: StateEffect<unknown>) => effect.is(setActiveSuggestion);
