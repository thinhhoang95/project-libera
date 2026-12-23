// Editing suggested text where the Visual editor shows it.
//
// A proposal is drawn as rendered Markdown in a widget, which has no caret of
// its own. Clicking it makes that text a field in the same place and the same
// look, with the caret where the click was. Text with markup in it shows its
// Markdown while it is edited. Edits are saved as they are typed; Escape,
// Enter, an arrow key past either end or leaving the field ends it.

/** Offset in `source` of the character shown at `offset` in `rendered`, whose markup is left out. */
export function sourceOffsetOfRendered(source: string, rendered: string, offset: number): number {
  // Text with no markup of its own is found as it is, wherever it starts.
  const verbatim = rendered ? source.indexOf(rendered) : -1;
  if (verbatim >= 0) return verbatim + Math.min(offset, rendered.length);
  let position = 0;
  for (const character of rendered.slice(0, offset)) {
    const found = source.indexOf(character, position);
    if (found >= 0) position = found + character.length;
  }
  return position;
}

function clickedOffset(widget: HTMLElement, event: MouseEvent): number {
  const doc = widget.ownerDocument;
  const caret = doc.caretRangeFromPoint?.(event.clientX, event.clientY);
  if (!caret || !widget.contains(caret.startContainer)) return widget.textContent?.length ?? 0;
  const before = doc.createRange();
  before.setStart(widget, 0);
  before.setEnd(caret.startContainer, caret.startOffset);
  return before.toString().length;
}

export interface VisualSuggestionEdit {
  /** The widget that was clicked. */
  widget: HTMLElement;
  /** Every widget of the same suggestion: one field stands for all of them. */
  widgets: readonly HTMLElement[];
  event: MouseEvent;
  text: string;
  /** Spaces drawn before and after the text that are not part of it: they stay as they are around the field. */
  around?: readonly [before: string, after: string];
  onInput: (text: string) => void;
  onClose: (text: string) => void;
  /** An arrow key left the field over its start (-1) or end (1). */
  onLeave?: (side: -1 | 1) => void;
}

/* ---- Which part of the text an edit is in ------------------------------------------ */

/** One run of the text in a field: a suggestion's, or text that is only drawn with it. */
export interface FieldPart {
  text: string;
  /** Whether typing in it changes a suggestion. */
  editable: boolean;
}

/** The difference between two texts as one replaced range. `late` keeps as much as possible after it. */
export function changedRange(before: string, after: string, late = false): { from: number; to: number; insert: string } {
  const limit = Math.min(before.length, after.length);
  let head = 0, tail = 0;
  const growHead = () => { while (head + tail < limit && before[head] === after[head]) head++; };
  const growTail = () => { while (head + tail < limit && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++; };
  if (late) { growTail(); growHead(); } else { growHead(); growTail(); }
  return { from: head, to: before.length - tail, insert: after.slice(head, after.length - tail) };
}

/** The one editable part the field's text differs in, with its new text; null when the change reaches beyond it. */
export function editedPart(parts: readonly FieldPart[], text: string): { index: number; text: string } | null {
  const before = parts.map((part) => part.text).join("");
  for (const late of [false, true]) {
    const change = changedRange(before, text, late);
    let start = 0;
    for (const [index, part] of parts.entries()) {
      const end = start + part.text.length;
      if (part.editable && change.from >= start && change.to <= end) return { index, text: part.text.slice(0, change.from - start) + change.insert + part.text.slice(change.to - start) };
      start = end;
    }
  }
  return null;
}

/* ---- The field ----------------------------------------------------------------------- */

interface Field {
  element: HTMLElement;
  read(): string;
  /** The caret, or null while text is selected. */
  caret(): number | null;
  place(offset: number): void;
}

/** Text of one line flows with the text around it, so it is edited as part of it. */
function lineField(doc: Document, text: string): Field {
  const element = doc.createElement("span");
  element.className = "libera-change-field";
  element.textContent = text;
  element.setAttribute("contenteditable", "true");
  // Plain text only: no markup from paste or formatting shortcuts.
  try { element.contentEditable = "plaintext-only"; } catch { /* older browsers keep "true" */ }
  element.setAttribute("role", "textbox");
  element.spellcheck = true;
  const read = () => element.textContent ?? "";
  return {
    element, read,
    caret() {
      const selection = doc.getSelection();
      if (!selection?.isCollapsed || !selection.focusNode || !element.contains(selection.focusNode)) return null;
      const before = doc.createRange();
      before.setStart(element, 0);
      before.setEnd(selection.focusNode, selection.focusOffset);
      return before.toString().length;
    },
    place(offset) {
      const node = element.firstChild;
      doc.getSelection()?.collapse(node ?? element, node ? Math.min(offset, read().length) : 0);
    },
  };
}

function linesField(doc: Document, text: string): Field {
  const element = doc.createElement("textarea");
  element.className = "libera-change-source";
  element.value = text;
  const fit = () => { element.rows = element.value.split("\n").length; };
  fit();
  element.addEventListener("input", fit);
  return {
    element, read: () => element.value,
    caret: () => (element.selectionStart === element.selectionEnd ? element.selectionStart : null),
    place: (offset) => element.setSelectionRange(offset, offset),
  };
}

/** The element whose children are the text itself, so the field takes its look and keeps its margins. */
function textHost(widget: HTMLElement): HTMLElement {
  let host = widget;
  while (host.childNodes.length === 1 && host.firstChild!.nodeType === 1 && host.firstChild!.childNodes.length) host = host.firstChild as HTMLElement;
  return host;
}

/** Puts the field in the widget. The returned function tells whether it is still open. */
export function openVisualSuggestionEdit({ widget, widgets, event, text, around: [before, after] = ["", ""], onInput, onClose, onLeave }: VisualSuggestionEdit): () => boolean {
  const doc = widget.ownerDocument;
  const oneLine = !text.includes("\n");
  const drawn = widget.textContent ?? "";
  const shown = drawn.slice(before.length, drawn.length - after.length);
  const plain = shown === text;
  const field = oneLine ? lineField(doc, text) : linesField(doc, text);
  const { element } = field;
  element.setAttribute("aria-label", "Edit suggestion");
  const offset = sourceOffsetOfRendered(text, shown, Math.max(0, Math.min(clickedOffset(widget, event) - before.length, shown.length)));
  const host = oneLine ? textHost(widget) : widget;
  const rendered = [...host.childNodes];
  const others = widgets.filter((other) => other !== widget);
  host.replaceChildren(before, element, after);
  widget.dataset.editing = "true";
  for (const other of others) other.hidden = true;
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    const value = field.read();
    // Until it is drawn again, text without markup already reads as it was left.
    if (oneLine && plain && value !== text) host.replaceChildren(before + value + after); else host.replaceChildren(...rendered);
    delete widget.dataset.editing;
    for (const other of others) other.hidden = false;
    onClose(value);
  };
  element.addEventListener("input", () => onInput(field.read()));
  element.addEventListener("blur", close);
  // Dropped content would arrive as markup, and moving text out would edit the document.
  for (const type of ["dragstart", "drop"]) element.addEventListener(type, (drag) => drag.preventDefault());
  element.addEventListener("keydown", (key) => {
    key.stopPropagation();
    if (key.isComposing || key.keyCode === 229) return;
    // Enter ends a change within a line; text of several lines gets another one.
    if (key.key === "Escape" || (key.key === "Enter" && (oneLine || key.metaKey || key.ctrlKey))) { key.preventDefault(); close(); return; }
    if (key.shiftKey || key.metaKey || key.ctrlKey || key.altKey || !onLeave) return;
    const side = key.key === "ArrowLeft" && field.caret() === 0 ? -1 : key.key === "ArrowRight" && field.caret() === field.read().length ? 1 : 0;
    if (side) { key.preventDefault(); close(); onLeave(side); }
  });
  element.focus({ preventScroll: true });
  field.place(offset);
  return () => open && element.isConnected;
}
