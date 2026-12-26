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
//
// While suggesting (the "Suggesting" toggle, and always for a commenter) the
// bridge binds the edited file too, but the suggestions stay marked in it:
// text they add is in the document, where it is clicked, selected and typed in
// like the rest, and text they take away is drawn struck through beside it.
// The toggle changes the binding of the open editor, which keeps its caret.

import type { Editor } from "@tiptap/core";
import * as Y from "yjs";
import { Selection, TextSelection } from "@tiptap/pm/state";
import type { Provenance } from "../protocol/actor";
import type { SuggestionRecord } from "../protocol/schema";
import { SHOWN_TEXT_EVENT, createEditedText, editedScope, editedSuggester, showEditedText } from "../client/edited-text";
import { addUndoScope, registerUndoScope, type SharedDocSession } from "../client/registry";
import type { CollabReplica } from "../client/replica";
import { suggestionsFor, type SuggestionsController } from "../client/suggestions";
import type { SharedSuggester } from "../client/suggestions-ai";
import { getSuggestion, listSuggestions, resolveSuggestions, suggestionsMap } from "../suggestions/model";
import { overlaySuggestionsToTrackedChanges, shownSuggestionsToTrackedChanges } from "../suggestions/tiptap";
import type { EditedText } from "../suggestions/edited-text";
import { changedRange, editedPart, openVisualSuggestionEdit } from "../suggestions/visual-inline-edit";
import { SUGGESTIONS_CHANNEL, tiptapChangesKey, type ChangeEditor, type ChangePiece, type TiptapChangesMeta } from "@/lib/tiptap-changes";
import { adoptReviewBlocks } from "@/lib/tiptap-review";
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
  /**
   * For an edit that ends later (an upload, a clipboard read): returns what
   * makes it then. Begun while suggesting, it stays a suggestion.
   */
  later(): (edit: (moved: boolean) => void) => void;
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

/** Keeps the editor's suggestion marks in step with the overlay, over the shared text or, while suggesting, the edited file. */
function showOverlaySuggestions(editor: Editor, bridge: TiptapYTextBridge, replica: CollabReplica, suggestions: SuggestionsController, edited: EditedText | null): { redraw(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  let dirty = true;
  let shown = false;
  /** Drawing waits for the editor and its text to be in step. */
  let waiting = false;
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
    const inPlace = edited?.shownSuggestions();
    // Drawn when the field closes.
    if (editing?.()) return;
    // Mid-typing the editor is ahead of the Y.Text; offsets would not match.
    if (!bridge.isSynced()) { waiting = true; return; }
    editing = null;
    if (!dirty) return;
    dirty = false;
    const records = listSuggestions(replica.annotations, { status: "pending" });
    const decidable = suggestions.canDecide();
    const editable = new Set(records.filter((record) => suggestions.canEditSuggestion(record)).map((record) => record.id));
    const blocks = inPlace?.length ? bridge.blocks() : null;
    if (edited && blocks) adoptReviewBlocks(editor, edited.text(), blocks);
    // One of linked suggestions that is not shown here (it lies under another) would be decided unseen: that is for the panel.
    const hidden = new Set<string>();
    if (inPlace) {
      const drawn = new Set(inPlace.map(({ record }) => record.id));
      for (const record of records) if (record.groupId && !drawn.has(record.id)) hidden.add(record.groupId);
    }
    const options = { author: suggestions.author, label: (record: SuggestionRecord) => record.title ?? "" };
    const changes = edited && inPlace
      ? shownSuggestionsToTrackedChanges(editor, edited.text(), inPlace, options).map((change) => ({ ...change, decidable: decidable && !hidden.has(change.group) }))
      : records.length
      ? overlaySuggestionsToTrackedChanges(editor, replica.ytext.toString(), resolveSuggestions(replica.ytext, records), options)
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
  let map = suggestionsMap(replica.annotations);
  let ytext = replica.ytext;
  map.observe(schedule);
  ytext.observe(schedule);
  edited?.ytext.observe(schedule);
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
  const offSync = bridge.subscribe(() => {
    if (!waiting) return;
    waiting = false;
    schedule();
  });
  schedule();
  return {
    redraw() {
      dirty = true;
      // What another binding drew goes, also when there is nothing to draw now.
      shown = true;
      if (timer) clearTimeout(timer);
      draw();
    },
    stop() {
      destroyed = true;
      if (timer) clearTimeout(timer);
      map.unobserve(schedule);
      ytext.unobserve(schedule);
      edited?.ytext.unobserve(schedule);
      offRebuild();
      offSuggestions();
      offSync();
    },
  };
}

/** One bridge of the editor, on the shared text or the edited file. */
interface VisualBinding {
  readonly bridge: TiptapYTextBridge;
  readonly edited: EditedText | null;
  readonly suggestions: SharedVisualSuggestions;
  /** Draws the suggestions now instead of after the usual delay. */
  redraw(): void;
  destroy(): void;
}

/** What a Visual editor shows: the shared text, the edited file, or the edited file with its suggestions marked. */
type VisualMode = "shared" | "edited" | "suggesting";

function bindVisual(editor: Editor, session: SharedDocSession, mode: VisualMode, undoManager: Y.UndoManager, onError?: (error: unknown) => void): VisualBinding {
  const { replica } = session;
  const controller = suggestionsFor(session);
  const controls = editorControllerFor(replica);
  const opened = mode === "suggesting" ? controls.openVisualText() : null;
  const edited = opened?.text ?? (mode === "edited" ? controls.edited : null);
  const release = edited?.retain();
  const ytext = edited?.ytext ?? replica.ytext;
  const readOnlyReason = () => ((edited ? edited.canEdit() : replica.canEditContent()) ? null : READ_ONLY_REASON);
  const bridge = bindTiptapToYText({
    editor,
    ytext,
    ...(edited ? { history: edited, exact: true } : { undoManager }),
    // Presence is about the shared text. The "edited" display is a preview of another one.
    ...(mode === "edited" ? {} : { awareness: replica.awareness }),
    ...(mode === "suggesting" && edited ? {
      presence: {
        ytext: () => edited.sharedYText(),
        toPresence: (offset: number) => edited.toShared({ start: offset, end: offset }).start,
        fromPresence: (offset: number) => edited.fromShared({ start: offset, end: offset }).start,
      },
    } : {}),
    readOnlyReason: readOnlyReason(),
    onError,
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
  const hideEdited = edited ? showEditedText(editor, edited) : null;
  const overlay = mode === "edited" ? null : showOverlaySuggestions(editor, bridge, replica, controller, edited);
  const unregisterReveal = controller.registerRevealer((start, end) => {
    if (editor.isDestroyed || !editor.view.dom.isConnected) return false;
    const pos = bridge.sourceOffsetToPos(edited ? edited.shownFor({ start, end }).start : start);
    editor.chain().setTextSelection(pos).scrollIntoView().run();
    editor.view.focus();
    return true;
  });
  return {
    bridge,
    edited,
    suggestions: {
      controller: edited ? editedSuggester(edited, controller) : controller,
      sourceRange(range) {
        bridge.flush();
        const start = bridge.posToSourceOffset(range.from);
        const end = range.to === range.from ? start : bridge.posToSourceOffset(range.to);
        return { start: Math.min(start, end), end: Math.max(start, end) };
      },
      text: () => (edited?.ytext ?? replica.ytext).toString(),
    },
    redraw: () => overlay?.redraw(),
    destroy() {
      unregisterReveal();
      overlay?.stop();
      unregisterUndo();
      unsubscribe();
      unsubscribeControls();
      // Sends what was typed last, to the text it was typed in.
      bridge.destroy();
      hideEdited?.();
      release?.();
      opened?.close();
    },
  };
}

export function sharedVisualSource(session: SharedDocSession, options: { onError?: (error: unknown) => void } = {}): SharedVisualSource {
  const { replica } = session;
  return {
    docId: session.docId,
    generation: replica.getSnapshot().generation,
    attach(editor) {
      const controls = editorControllerFor(replica);
      controls.useSuggestions(suggestionsFor(session));
      const mode = (): VisualMode => (controls.edited ? "edited" : controls.suggestsInVisual ? "suggesting" : "shared");
      // Of what is typed in the shared text here; Suggesting comes and goes without losing it.
      const undoManager = new Y.UndoManager(replica.ytext, { trackedOrigins: new Set(), captureTimeout: 500 });
      let shown = mode();
      let binding = bindVisual(editor, session, shown, undoManager, options.onError);
      let destroyed = false, scheduled = false, rebinds = 0;
      /** Where the caret was in a suggestion's text when Suggesting was turned off, and where that left it. */
      let left: { id: string; offset: number; at: number } | null = null;
      const { dom } = editor.view;
      const composed: (() => void)[] = [];
      let settling: ReturnType<typeof setTimeout> | null = null;
      const settle = () => { settling = null; for (const then of composed.splice(0)) then(); };
      // ProseMirror takes the composed text over right after the event.
      const onCompositionEnd = () => { if (composed.length) settling ??= setTimeout(settle, 0); };
      dom.addEventListener("compositionend", onCompositionEnd);

      const rebind = (next: VisualMode) => {
        const { bridge, edited } = binding;
        bridge.flush();
        const { anchor, head } = editor.state.selection;
        const ends = [anchor, head].map((pos) => {
          const offset = bridge.posToSourceOffset(pos);
          return edited ? edited.toShared({ start: offset, end: offset }).start : offset;
        });
        const caret = anchor === head ? bridge.posToSourceOffset(head) : null;
        const within = caret === null ? undefined : edited?.shownSuggestions().find(({ start, end }) => start < caret && caret < end);
        const back = !edited && left && left.at === caret ? left : null;
        left = within ? { id: within.record.id, offset: caret! - within.start, at: ends[1] } : null;
        const inText = editor.state.selection instanceof TextSelection;
        const wasReadOnly = bridge.readOnlyReason !== null;
        undoManager.stopCapturing();
        binding.destroy();
        shown = next;
        rebinds++;
        binding = bindVisual(editor, session, next, undoManager, options.onError);
        if (wasReadOnly && binding.bridge.readOnlyReason === null) editor.setEditable(true, false);
        // A selected image or table cells stay selected as the blocks around them do.
        if (inText) {
          const again = back && binding.edited?.shownSuggestions().find(({ record }) => record.id === back.id);
          const [from, to] = ends.map((offset) => binding.bridge.sourceOffsetToPos(
            again ? Math.min(again.start + back.offset, again.end) : binding.edited ? binding.edited.fromShared({ start: offset, end: offset }).start : offset));
          const { state } = editor;
          const place = (pos: number) => state.doc.resolve(Math.max(0, Math.min(pos, state.doc.content.size)));
          editor.view.dispatch(state.tr.setSelection(TextSelection.between(place(from), place(to))).setMeta("addToHistory", false));
        }
        binding.redraw();
        dom.dispatchEvent(new (dom.ownerDocument.defaultView ?? window).CustomEvent(SHOWN_TEXT_EVENT));
      };
      // Deferred: controls can change while the editor is updating. Another display replaces the editor instead.
      const follow = () => {
        if (scheduled || destroyed || shown === "edited") return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (destroyed || editor.isDestroyed) return;
          const next = mode();
          if (next === shown || next === "edited") return;
          if (editor.view.composing) {
            // Binding another text would end the composition: it waits for that.
            if (!composed.includes(follow)) composed.push(follow);
            return;
          }
          rebind(next);
        });
      };
      const removeVisual = controls.addVisual({
        composing: () => !editor.isDestroyed && editor.view.composing,
        afterComposing: (then) => { composed.push(then); },
      });
      const unsubscribe = controls.subscribe(follow);
      return {
        get bridge() { return binding.bridge; },
        get suggestions() { return binding.suggestions; },
        text: () => (binding.edited?.ytext ?? replica.ytext).toString(),
        later() {
          const began = shown, count = rebinds;
          return (edit) => {
            if (destroyed || editor.isDestroyed) return;
            const now = shown;
            const suggest = began === "suggesting" && now === "shared";
            if (suggest) rebind("suggesting");
            try { edit(rebinds !== count); binding.bridge.flush(); } finally { if (suggest) rebind(now); }
          };
        },
        setNextProvenance: (provenance) => binding.bridge.setNextProvenance(provenance),
        destroy() {
          destroyed = true;
          unsubscribe();
          dom.removeEventListener("compositionend", onCompositionEnd);
          if (settling) clearTimeout(settling);
          binding.destroy();
          undoManager.destroy();
          removeVisual();
          // A display that waited for the editor waits no longer.
          for (const then of composed.splice(0)) if (then !== follow) then();
        },
      };
    },
  };
}
