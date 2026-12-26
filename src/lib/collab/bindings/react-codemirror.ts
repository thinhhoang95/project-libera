// CodeMirror editors (LaTeX, code, Markdown Source) on a shared tab.
//
// An editor receives a `SharedCodeMirrorSource` and calls `create()` in the
// same layout effect that creates its EditorView, and `destroy()` in that
// effect's cleanup. Creating the binding there, not in render, keeps it
// one-to-one with the view under Strict Mode's double effects and across tab
// switches, while the replica and its undo history live on in the registry.
//
// One controller per replica tracks the views bound to it in this window: it
// applies read-only states (role, newer schema, access changed) to every view,
// and drives quiet mode and follow mode for the presence avatars, and the
// "Suggesting" toggle (plan M3.2): every view of a shared document renders
// the overlay suggestions with Accept and Reject for editors, and runs
// suggest mode, which a commenter's editor cannot leave.
//
// In the "edited" display of the Suggestions tab the editors bind to the
// edited file instead: a text of its own that reads as the document would
// with every open suggestion accepted, and that is typed in like any other
// (suggestions/edited-text.ts). Editors are keyed on the display.
//
// The Visual editor cannot take typing into suggestions the document does not
// hold, so while suggesting it binds to that text too, and marks in it what is
// suggested (react-visual.ts). The display stays "changes".

import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ySyncAnnotation } from "y-codemirror.next";
import { minimalTextChange } from "@/lib/markdown-codemirror/value-sync";
import { quietMode, sectionTracker, setQuietMode, startFollowing } from "../awareness";
import type { DocKind } from "../protocol/schema";
import type { CollabReplica } from "../client/replica";
import type { SharedDocRegistry, SharedDocSession } from "../client/registry";
import { getSharedDocRegistry } from "../client/registry";
import { collabExtension, type CollabBinding } from "./codemirror";
import { refreshSuggestionPreview, suggestionPreview } from "../suggestions/codemirror";
import { suggestMode, type SuggestMode } from "../suggestions/suggest-mode";
import type { EditedText } from "../suggestions/edited-text";
import { createEditedText, editedSuggester, editedTextIn, openEditedText, showEditedText } from "../client/edited-text";
import { suggestionsFor, type SuggestionsController } from "../client/suggestions";
import { sharedSuggester } from "../client/suggestions-ai";

export interface SharedCodeMirrorBinding {
  /** The text the view must start from (the Y.Text right now). */
  readonly initialText: string;
  readonly extension: Extension;
  /** Call with the created view; it reconciles the document and applies read-only and quiet mode. */
  attach(view: EditorView): void;
  destroy(): void;
}

export interface SharedCodeMirrorSource {
  readonly docId: string;
  readonly kind: DocKind;
  /** Bumps when the content sub-document is rebuilt; key the editor on it. */
  readonly generation: number;
  create(): SharedCodeMirrorBinding;
}

/** "changes": originals struck through beside the proposals. "edited": the file as it would read with them accepted. */
export type SuggestionDisplay = "changes" | "edited";

type FollowState = { clientId: number; stop: () => void } | null;

export interface SharedEditorSnapshot {
  quiet: boolean;
  followingClientId: number | null;
  views: number;
  /** The "Suggesting" toggle (user choice; commenters are forced on regardless). */
  suggesting: boolean;
  /** A commenter: always suggesting. */
  suggestForced: boolean;
  /** Whether the local user may suggest at all (role, account known). */
  canSuggest: boolean;
  /** Suggested changes, or the file as it would read with them accepted. */
  display: SuggestionDisplay;
}

/** What the controls ask of a Visual editor. */
export interface VisualEditorState {
  composing(): boolean;
  /** Calls `then` once what is being composed is in the text, or the editor closes. */
  afterComposing(then: () => void): void;
}

interface ViewEntry {
  binding: CollabBinding;
  suggest: SuggestMode | null;
}

/** Views, quiet mode, follow mode and suggest mode of one replica in this window. */
export class SharedEditorController {
  private readonly views = new Map<EditorView, ViewEntry>();
  private lastFocused: EditorView | null = null;
  private quiet = false;
  private suggesting = false;
  private opened: { text: EditedText; close: () => void } | null = null;
  /** The edited file Visual editors show while suggesting, and how many do. */
  private visual: { text: EditedText; close: () => void; holders: number } | null = null;
  /** The same text, kept while none does: it has the undo history of what was suggested in them. */
  private visualText: EditedText | null = null;
  private readonly visuals = new Set<VisualEditorState>();
  private displayWaits = false;
  private following: FollowState = null;
  private readonly listeners = new Set<() => void>();
  private readonly displayListeners = new Set<(offset: (from: number) => number) => void>();
  private snapshot: SharedEditorSnapshot = { quiet: false, followingClientId: null, views: 0, suggesting: false, suggestForced: false, canSuggest: false, display: "changes" };
  private readonly unsubscribe: () => void;
  private suggestions: SuggestionsController | null = null;
  private unsubscribeSuggestions: (() => void) | null = null;
  private presentation = "";

  constructor(private readonly replica: CollabReplica) {
    this.unsubscribe = replica.subscribe(() => this.applyReadOnly());
  }

  /**
   * Links the document's suggestions: previews redraw when authors or the
   * right to decide change, and suggest mode follows the role.
   */
  useSuggestions(suggestions: SuggestionsController) {
    if (this.suggestions === suggestions) return;
    this.unsubscribeSuggestions?.();
    this.suggestions = suggestions;
    this.presentation = suggestions.presentationKey();
    this.unsubscribeSuggestions = suggestions.subscribe(() => {
      const key = suggestions.presentationKey();
      if (key === this.presentation) return;
      this.presentation = key;
      for (const view of this.views.keys()) refreshSuggestionPreview(view);
      this.applyReadOnly();
      this.emit();
    });
  }

  /** Whether local content edits are refused (viewer or commenter, schema newer, access changed, closed). */
  get readOnly(): boolean {
    return !this.replica.canEditContent();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  private emit() {
    const forced = this.suggestions?.isCommenter() ?? false;
    this.snapshot = {
      quiet: this.quiet,
      followingClientId: this.following?.clientId ?? null,
      views: this.views.size,
      suggesting: this.suggesting || forced,
      suggestForced: forced,
      canSuggest: (!!this.opened || (this.visuals.size > 0 && !!this.suggestions?.userActor()) || [...this.views.values()].some((entry) => entry.suggest)) && (this.suggestions?.canSuggest() ?? false),
      display: this.display,
    };
    for (const listener of [...this.listeners]) listener();
  }

  get isQuiet(): boolean { return this.quiet; }

  /** The toggle's state, for views created later. */
  get isSuggesting(): boolean { return this.suggesting; }

  addView(view: EditorView, binding: CollabBinding, suggest: SuggestMode | null = null) {
    this.views.set(view, { binding, suggest });
    this.lastFocused ??= view;
    view.dom.addEventListener("focusin", () => { this.lastFocused = view; });
    // Forced first: a commenter's read-only binding must already let input
    // reach suggest mode when it turns read-only.
    suggest?.setForced(view, this.suggestions?.isCommenter() ?? false);
    binding.setReadOnly(view, this.refuses(view));
    setQuietMode(view, this.quiet);
    this.emit();
  }

  removeView(view: EditorView) {
    this.views.delete(view);
    if (this.lastFocused === view) this.lastFocused = this.views.keys().next().value ?? null;
    this.emit();
  }

  /** The edited file takes a commenter's typing too, as suggestions. */
  private refuses(view: EditorView): boolean {
    const edited = editedTextIn(view);
    return edited ? !edited.canEdit() : this.readOnly;
  }

  private applyReadOnly() {
    const forced = this.suggestions?.isCommenter() ?? false;
    const apply = (view: EditorView, entry: ViewEntry) => {
      entry.suggest?.setForced(view, forced);
      entry.binding.setReadOnly(view, this.refuses(view));
    };
    for (const [view, entry] of this.views) {
      // Deferred when an update is running (a hub message can arrive during a
      // dispatch in tests and in synchronous Electron ports).
      try { apply(view, entry); }
      catch { queueMicrotask(() => { if (this.views.has(view)) apply(view, entry); }); }
    }
    if (forced !== this.snapshot.suggestForced) this.emit();
  }

  /** The "Suggesting" toggle in the shared tab's toolbar. */
  setSuggesting(suggesting: boolean) {
    this.suggesting = suggesting;
    for (const [view, entry] of this.views) entry.suggest?.setEnabled(view, suggesting);
    this.emit();
  }

  get display(): SuggestionDisplay { return this.opened ? "edited" : "changes"; }

  /** The edited file, while the display is "edited". */
  get edited(): EditedText | null { return this.opened?.text ?? null; }

  /** The edited file, while any editor shows it: also a Visual editor that is suggesting. */
  get shown(): EditedText | null { return this.edited ?? this.visual?.text ?? null; }

  /** Whether typing in a Visual editor makes suggestions, for which it shows the edited file with the changes marked. */
  get suggestsInVisual(): boolean {
    const { suggestions } = this;
    return !this.opened && !!suggestions && (this.suggesting || suggestions.isCommenter()) && suggestions.canSuggest() && !!suggestions.userActor();
  }

  /** Counts a Visual editor of the document, which has the "Suggesting" toggle too, until the returned function is called. */
  addVisual(state: VisualEditorState): () => void {
    this.visuals.add(state);
    this.emit();
    return () => { this.visuals.delete(state); this.emit(); };
  }

  /** The edited file for a Visual editor that is suggesting. Whatever is typed in it is a suggestion. */
  openVisualText(): { text: EditedText; close: () => void } {
    const suggesting = () => true;
    const kept = (this.visualText ??= createEditedText(this.replica, this.suggestions!, suggesting));
    if (!this.visual) {
      kept.resume();
      // Released when it closes; the controls keep theirs.
      kept.retain();
      this.visual = { ...openEditedText(this.replica, this.suggestions!, suggesting, kept), holders: 0 };
    }
    const { visual } = this;
    visual.holders++;
    let held = true;
    this.emit();
    return {
      text: visual.text,
      close: () => {
        if (!held) return;
        held = false;
        if (--visual.holders) return;
        if (this.visual === visual) this.visual = null;
        visual.close();
        visual.text.pause();
        this.emit();
      },
    };
  }

  /**
   * Called before editors are replaced for another display, with where each
   * offset of what they show now is in what they show next.
   */
  onDisplayChange = (listener: (offset: (from: number) => number) => void) => {
    this.displayListeners.add(listener);
    return () => { this.displayListeners.delete(listener); };
  };

  /** The display mode of the Suggestions tab. Editors created from now on bind to what it shows. */
  setDisplay(display: SuggestionDisplay) {
    if (this.display === display) return;
    // The editors are replaced: one in which a word is being composed keeps it first.
    const composing = [...this.visuals].find((visual) => visual.composing());
    if (composing) {
      if (this.displayWaits) return;
      this.displayWaits = true;
      composing.afterComposing(() => { this.displayWaits = false; this.setDisplay(display); });
      return;
    }
    this.stopFollowing();
    const leaving = this.opened;
    if (!leaving) {
      if (!this.suggestions) return;
      this.opened = openEditedText(this.replica, this.suggestions, () => this.suggesting);
    }
    const text = this.opened!.text;
    for (const listener of [...this.displayListeners]) {
      listener((from) => (leaving ? text.toShared({ start: from, end: from }) : text.fromShared({ start: from, end: from })).start);
    }
    if (leaving) {
      this.opened = null;
      leaving.close();
    }
    this.emit();
  }

  setQuiet(quiet: boolean) {
    this.quiet = quiet;
    for (const view of this.views.keys()) setQuietMode(view, quiet);
    this.emit();
  }

  /** Scrolls this window's editor to a collaborator's cursor until the user acts. */
  follow(clientId: number) {
    this.stopFollowing();
    const view = this.lastFocused ?? this.views.keys().next().value;
    if (!view) return;
    const handle = startFollowing({
      view,
      awareness: this.replica.awareness,
      ytext: this.replica.ytext,
      clientId,
      position: (offset) => editedTextIn(view)?.fromShared({ start: offset, end: offset }).start ?? offset,
      onStop: () => {
        if (this.following?.clientId === clientId) {
          this.following = null;
          this.emit();
        }
      },
    });
    this.following = { clientId, stop: handle.stop };
    this.emit();
  }

  stopFollowing() {
    const current = this.following;
    this.following = null;
    current?.stop();
    if (current) this.emit();
  }

  destroy() {
    this.stopFollowing();
    this.opened?.close();
    this.opened = null;
    this.visualText?.release();
    this.visualText = null;
    this.unsubscribe();
    this.unsubscribeSuggestions?.();
    this.listeners.clear();
  }
}

const controllers = new WeakMap<CollabReplica, SharedEditorController>();

export function editorControllerFor(replica: CollabReplica): SharedEditorController {
  let controller = controllers.get(replica);
  if (!controller) {
    controller = new SharedEditorController(replica);
    controllers.set(replica, controller);
  }
  return controller;
}

/** An editor on the edited file: no overlays, presence or suggest mode, since the text itself holds the suggestions. */
function editedBinding(text: EditedText, controller: SharedEditorController, suggestions: SuggestionsController, registry: SharedDocRegistry): SharedCodeMirrorBinding {
  const release = text.retain();
  const binding = collabExtension({ ytext: text.ytext, awareness: null, history: text, user: registry.localUser, readOnly: !text.canEdit() });
  let detach: (() => void) | null = null;
  return {
    initialText: text.text(),
    extension: [binding.extension, sharedSuggester.of(editedSuggester(text, suggestions)), quietMode(controller.isQuiet)],
    attach(view) {
      const change = minimalTextChange(view.state.doc.toString(), text.text());
      if (change) view.dispatch({ changes: change, annotations: ySyncAnnotation.of(binding.origin) });
      const hide = showEditedText(view, text);
      controller.addView(view, binding);
      const unregisterReveal = suggestions.registerRevealer((start, end) => {
        if (!view.dom.isConnected) return false;
        const shown = text.shownFor({ start, end });
        view.dispatch({ selection: { anchor: shown.start, head: shown.end }, effects: EditorView.scrollIntoView(shown.start, { y: "center" }) });
        view.focus();
        return true;
      });
      detach = () => { unregisterReveal(); controller.removeView(view); hide(); };
    },
    destroy() {
      detach?.();
      detach = null;
      binding.destroy();
      release();
    },
  };
}

/**
 * The binding source for a session. Each `create()` makes one
 * y-codemirror.next binding on the session's Y.Text, sharing the session's
 * undo manager (so the history survives remounts) and the window's presence.
 */
export function sharedCodeMirrorSource(session: SharedDocSession, registry: SharedDocRegistry = getSharedDocRegistry()): SharedCodeMirrorSource {
  const { replica } = session;
  const kind = session.resolved.kind;
  return {
    docId: session.docId,
    kind,
    generation: replica.getSnapshot().generation,
    create() {
      const controller = editorControllerFor(replica);
      const suggestions = suggestionsFor(session, { registry });
      controller.useSuggestions(suggestions);
      if (controller.edited) return editedBinding(controller.edited, controller, suggestions, registry);
      const ytext = replica.ytext;
      const binding = collabExtension({
        ytext,
        awareness: replica.awareness,
        undoManager: session.undoManager,
        user: registry.localUser,
        readOnly: false,
      });
      const annotations = replica.annotations;
      const actor = suggestions.userActor();
      // Without a known account nothing can be attributed: the overlay still
      // shows, but typing cannot become suggestions.
      const suggest = actor ? suggestMode({ ytext, annotations, actor, enabled: controller.isSuggesting, forced: suggestions.isCommenter(), canEdit: (record) => suggestions.canEditSuggestion(record), drop: (id) => suggestions.drop(id) }) : null;
      const preview = suggestionPreview({
        ytext,
        annotations,
        author: suggestions.author,
        canDecide: () => suggestions.canDecide(),
        onAccept: (group) => { suggestions.decide(group.ids, "accept"); },
        onReject: (group) => { suggestions.decide(group.ids, "reject"); },
        onReply: (group) => { suggestions.reply(group.groupId); },
      });
      let attached: EditorView | null = null;
      let unregisterReveal: (() => void) | null = null;
      return {
        initialText: ytext.toString(),
        extension: [
          // Before the binding, so suggest mode's Undo (also Prec.highest) runs first.
          ...(suggest ? [suggest.extension] : []),
          binding.extension,
          preview,
          sharedSuggester.of(suggestions),
          sectionTracker(replica.awareness, kind),
          quietMode(controller.isQuiet),
        ],
        attach(view) {
          attached = view;
          // y-codemirror.next assumes the view starts equal to the Y.Text. A
          // lazily loaded editor can be created after remote updates arrived,
          // so bring it level without sending anything back.
          const change = minimalTextChange(view.state.doc.toString(), ytext.toString());
          if (change) view.dispatch({ changes: change, annotations: ySyncAnnotation.of(binding.origin) });
          controller.addView(view, binding, suggest);
          if (view.state.doc.toString() !== ytext.toString()) throw new Error("The shared editor did not retain the document's exact characters.");
          unregisterReveal = suggestions.registerRevealer((start, end) => {
            if (!view.dom.isConnected || end > view.state.doc.length) return false;
            view.dispatch({ selection: { anchor: start, head: end }, effects: EditorView.scrollIntoView(start, { y: "center" }) });
            view.focus();
            return true;
          });
        },
        destroy() {
          unregisterReveal?.();
          unregisterReveal = null;
          if (attached) controller.removeView(attached);
          attached = null;
          suggest?.destroy();
          binding.destroy();
        },
      };
    },
  };
}
