// The Visual (Tiptap) editor on a shared tab (map §7.2, decision D1).
//
// The editor is created empty and the block bridge builds its document from
// the Y.Text, then keeps both in step; nothing on a shared tab calls
// `setContent` on the whole note. The editor calls `attach(editor)` once its
// Tiptap instance exists and `destroy()` when it goes, as the CodeMirror
// editors do with their bindings.
//
// The document's overlay suggestions (plan M3.1) show as preview tracked
// changes on their own channel of the changes plugin, so agentic review's
// previews and the collaborators' suggestions never replace each other.
// They are redrawn from the Y.Text only while the bridge is in step with it,
// since their offsets are Y.Text offsets. Those you may change can be edited
// where they are shown. In the "edited" display of the Suggestions tab the
// bridge binds the edited file instead (suggestions/edited-text.ts), which is
// typed in like any other note.

import type { Editor } from "@tiptap/core";
import { Selection } from "@tiptap/pm/state";
import type { Provenance } from "../protocol/actor";
import { createEditedText, editedScope, editedSuggester, showEditedText } from "../client/edited-text";
import { addUndoScope, registerUndoScope, type SharedDocSession } from "../client/registry";
import type { CollabReplica } from "../client/replica";
import { suggestionsFor, type SuggestionsController } from "../client/suggestions";
import type { SharedSuggester } from "../client/suggestions-ai";
import { getSuggestion, listSuggestions, resolveSuggestions, suggestionsMap } from "../suggestions/model";
import { overlaySuggestionsToTrackedChanges } from "../suggestions/tiptap";
import { changedRange, editedPart, openVisualSuggestionEdit } from "../suggestions/visual-inline-edit";
import { SUGGESTIONS_CHANNEL, tiptapChangesKey, type ChangeEditor, type ChangePiece, type TiptapChangesMeta } from "@/lib/tiptap-changes";
import { editorControllerFor } from "./react-codemirror";
import { READ_ONLY_DESYNC, bindTiptapToYText, type TiptapYTextBridge } from "./tiptap-ytext";

/** Suggestions from the Visual editor: "Suggest edit" and AI results on a shared tab. */
export interface SharedVisualSuggestions {
  readonly controller: SharedSuggester;
  /** Offsets of an editor range in the text the editor shows (local edits are flushed first). */
  sourceRange(range: { from: number; to: number }): { start: number; end: number };
  /** The text the editor shows right now. */
  text(): string;
}

export interface SharedVisualHandle {
  readonly bridge: TiptapYTextBridge;
  readonly suggestions: SharedVisualSuggestions;
  /** The text the editor shows right now (the Visual draft of a shared tab). */
  text(): string;
  /** Provenance for the next local change (Libera's own paste and image handlers). */
  setNextProvenance(provenance: Provenance): void;
  destroy(): void;
}

export interface SharedVisualSource {
  readonly docId: string;
  /** Bumps when the content sub-document is rebuilt; key the editor on it. */
  readonly generation: number;
  attach(editor: Editor): SharedVisualHandle;
}

const READ_ONLY_REASON = "This shared note is read-only for you.";
/** Typing settles (and reaches the Y.Text) before suggestions are redrawn over it. */
const REDRAW_MS = 120;

/** Keeps the editor's suggestion previews in step with the overlay; returns the cleanup. */
function showOverlaySuggestions(editor: Editor, bridge: TiptapYTextBridge, replica: CollabReplica, suggestions: SuggestionsController): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  let dirty = true;
  let shown = false;
  /** Whether a suggestion's text is open in place: a redraw would close it under the caret. */
  let editing: (() => boolean) | null = null;
  /** Puts the caret beside the text a field was opened for. */
  const leave = (widget: HTMLElement) => (side: -1 | 1) => {
    if (editor.isDestroyed || !widget.isConnected) return;
    const { state, dom } = editor.view;
    if (!dom.contains(widget)) return;
    const position = Math.max(0, Math.min(editor.view.posAtDOM(widget.parentNode!, [...widget.parentNode!.childNodes].indexOf(widget)), state.doc.content.size));
    editor.view.dispatch(state.tr.setSelection(Selection.near(state.doc.resolve(position), side)));
    editor.view.focus();
  };
  /** One drawn piece of a proposal, edited as the text it shows. False when its place is not certain. */
  const editPiece = (piece: ChangePiece, widget: HTMLElement, event: MouseEvent): boolean => {
    const parts = piece.map(({ source, start, text }) => {
      const record = source ? getSuggestion(replica.annotations, source) : null;
      return { text, source, start, record, editable: !!record && suggestions.canEditSuggestion(record), emptied: false };
    });
    // The space beside a passage may be drawn with it: what is typed at the passage's end belongs before that space.
    const spaces = (part?: (typeof parts)[number]) => (part && !part.source && parts.length > 1 && !/\S/.test(part.text) ? part.text : "");
    const before = spaces(parts[0]), after = spaces(parts.at(-1));
    if (before) parts.shift();
    if (after) parts.pop();
    const current = parts.every(({ source, start, text, record }) => (source ? record?.replacement : replica.ytext.toString())?.startsWith(text, start));
    if (!current || !parts.some((part) => part.editable)) return false;
    // An edit that reaches beyond one suggestion, into text only drawn with it, is made as in the edited file: with a suggestion.
    const passage = parts.length === 1 ? null : createEditedText(replica, suggestions, () => true);
    const place = () => passage!.place(parts[0].source, parts[0].start);
    if (passage && place() === null) { passage.release(); return false; }
    const whole = () => parts.map((part) => part.text).join("");
    const text = whole();
    const save = (value: string): boolean => {
      if (value === whole()) return true;
      const change = editedPart(parts, value);
      if (!change) return false;
      const part = parts[change.index];
      const now = part.record!.replacement;
      const replacement = now.slice(0, part.start) + change.text + now.slice(part.start + part.text.length);
      // An insertion with no text is no suggestion: decided when the field closes.
      part.emptied = !replacement && !part.record!.baseQuote;
      if (!part.emptied && getSuggestion(replica.annotations, part.record!.id) && !suggestions.edit(part.record!.id, replacement).ok) return false;
      part.record = { ...part.record!, replacement };
      part.text = change.text;
      return true;
    };
    editing = openVisualSuggestionEdit({
      widget, event, text, around: [before, after], widgets: [widget],
      onInput: save,
      onLeave: leave(widget),
      onClose: (value) => {
        editing = null;
        if (!save(value) && passage) {
          const start = place(), saved = whole(), snapshot = passage.text();
          const { from, to, insert } = changedRange(saved, value);
          if (start !== null && snapshot.startsWith(saved, start)) passage.suggestEdits(snapshot, [{ start: start + from, end: start + to, before: saved.slice(from, to), after: insert }], null);
        }
        passage?.release();
        for (const part of parts) if (part.emptied) suggestions.drop(part.record!.id);
        schedule();
      },
    });
    return true;
  };
  const edit: ChangeEditor = (sources, widget, event, piece) => {
    // Clicked right after another edit: what is drawn, and where it is from, is brought up to date first.
    if (dirty && !editing?.()) {
      if (timer) clearTimeout(timer);
      draw();
      if (!widget.isConnected) {
        const redrawn = widget.ownerDocument.elementFromPoint?.(event.clientX, event.clientY)?.closest<HTMLElement>(".libera-change-editable");
        redrawn?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY }));
        return;
      }
    }
    const place = piece();
    if (place && editPiece(place, widget, event)) return;
    const shownText = widget.textContent ?? "";
    // Linked suggestions within one block are drawn together: the one that holds the clicked text is meant.
    const candidates = sources.flatMap((id) => getSuggestion(replica.annotations, id) ?? []).filter((item) => suggestions.canEditSuggestion(item));
    const record = candidates.find((item) => item.replacement.includes(shownText)) ?? candidates.find((item) => item.replacement);
    if (!record) return;
    const save = (text: string) => {
      const current = getSuggestion(replica.annotations, record.id);
      if (current && current.replacement !== text) suggestions.edit(record.id, text);
    };
    editing = openVisualSuggestionEdit({
      widget, event, text: record.replacement,
      widgets: sources.length > 1 ? [widget] : [...editor.view.dom.querySelectorAll<HTMLElement>(".libera-change-editable")].filter((element) => element.dataset.changeSources === record.id),
      onInput: (text) => { if (text || record.baseQuote) save(text); },
      onLeave: leave(widget),
      onClose: (text) => {
        editing = null;
        if (text || record.baseQuote) save(text); else suggestions.drop(record.id);
        schedule();
      },
    });
  };
  const draw = () => {
    timer = null;
    if (destroyed || editor.isDestroyed) return;
    // Mid-typing the editor is ahead of the Y.Text; offsets would not match.
    if (!bridge.isSynced() || editing?.()) { retry(); return; }
    editing = null;
    if (!dirty) return;
    dirty = false;
    const ytext = replica.ytext;
    const source = ytext.toString();
    const records = listSuggestions(replica.annotations, { status: "pending" });
    const decidable = suggestions.canDecide();
    const editable = new Set(records.filter((record) => suggestions.canEditSuggestion(record)).map((record) => record.id));
    const changes = records.length
      ? overlaySuggestionsToTrackedChanges(editor, source, resolveSuggestions(ytext, records), { author: suggestions.author, label: (record) => record.title ?? "" })
        .map((change) => ({ ...change, decidable, editable: !!change.sources?.some((id) => editable.has(id)) }))
      : [];
    if (!changes.length && !shown) return;
    shown = changes.length > 0;
    const meta: TiptapChangesMeta = {
      type: "preview",
      channel: SUGGESTIONS_CHANNEL,
      changes,
      decide: (groups, decision) => { suggestions.decideGroups(groups, decision); },
      edit,
    };
    editor.view.dispatch(editor.state.tr.setMeta(tiptapChangesKey, meta).setMeta("addToHistory", false));
  };
  const schedule = () => {
    dirty = true;
    if (timer || destroyed) return;
    timer = setTimeout(draw, REDRAW_MS);
  };
  const retry = () => {
    if (timer || destroyed) return;
    timer = setTimeout(draw, REDRAW_MS);
  };
  let map = suggestionsMap(replica.annotations);
  let ytext = replica.ytext;
  map.observe(schedule);
  ytext.observe(schedule);
  const offRebuild = replica.onRebuild(() => {
    map.unobserve(schedule);
    ytext.unobserve(schedule);
    map = suggestionsMap(replica.annotations);
    ytext = replica.ytext;
    map.observe(schedule);
    ytext.observe(schedule);
    schedule();
  });
  const offSuggestions = suggestions.subscribe(schedule);
  schedule();
  return () => {
    destroyed = true;
    if (timer) clearTimeout(timer);
    map.unobserve(schedule);
    ytext.unobserve(schedule);
    offRebuild();
    offSuggestions();
  };
}

export function sharedVisualSource(session: SharedDocSession, options: { onError?: (error: unknown) => void } = {}): SharedVisualSource {
  const { replica } = session;
  return {
    docId: session.docId,
    generation: replica.getSnapshot().generation,
    attach(editor) {
      const controller = suggestionsFor(session);
      const controls = editorControllerFor(replica);
      controls.useSuggestions(controller);
      const edited = controls.edited;
      const release = edited?.retain();
      const ytext = edited?.ytext ?? replica.ytext;
      const readOnlyReason = () => ((edited ? edited.canEdit() : replica.canEditContent()) ? null : READ_ONLY_REASON);
      const bridge = bindTiptapToYText({
        editor,
        ytext,
        // Presence is about the shared text, which the edited file is not.
        ...(edited ? { history: edited } : { awareness: replica.awareness }),
        readOnlyReason: readOnlyReason(),
        onError: options.onError,
      });
      // Role, schema and access changes arrive as replica snapshots.
      let last = readOnlyReason();
      const applyReadOnly = () => {
        const next = readOnlyReason();
        // A bridge that fell out of step stays read-only, whatever else changes.
        if (next === last || bridge.readOnlyReason === READ_ONLY_DESYNC) return;
        last = next;
        bridge.setReadOnly(next);
      };
      const unsubscribe = replica.subscribe(applyReadOnly);
      // A commenter's edited file is writable once the account and role are known.
      const unsubscribeControls = controls.subscribe(applyReadOnly);
      // AI results, review applies and image insertions undo through this
      // editor's Undo while it is mounted.
      const unregisterUndo = edited
        ? addUndoScope(replica, editedScope(edited, () => bridge.flush()))
        : registerUndoScope(replica, bridge.undoManager, () => bridge.flush());
      const hideSuggestions = edited ? showEditedText(editor, edited) : showOverlaySuggestions(editor, bridge, replica, controller);
      const unregisterReveal = controller.registerRevealer((start, end) => {
        if (editor.isDestroyed || !editor.view.dom.isConnected) return false;
        const pos = bridge.sourceOffsetToPos(edited ? edited.shownFor({ start, end }).start : start);
        editor.chain().setTextSelection(pos).scrollIntoView().run();
        editor.view.focus();
        return true;
      });
      const suggestions: SharedVisualSuggestions = {
        controller: edited ? editedSuggester(edited, controller) : controller,
        sourceRange(range) {
          bridge.flush();
          const start = bridge.posToSourceOffset(range.from);
          const end = range.to === range.from ? start : bridge.posToSourceOffset(range.to);
          return { start: Math.min(start, end), end: Math.max(start, end) };
        },
        text: () => (edited?.ytext ?? replica.ytext).toString(),
      };
      return {
        bridge,
        suggestions,
        text: () => ytext.toString(),
        setNextProvenance: (provenance) => bridge.setNextProvenance(provenance),
        destroy() {
          unregisterReveal();
          hideSuggestions();
          unregisterUndo();
          unsubscribe();
          unsubscribeControls();
          bridge.destroy();
          release?.();
        },
      };
    },
  };
}
