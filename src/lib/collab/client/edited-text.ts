// The edited file of a shared document in this window: the text its editors
// bind to while the Suggestions tab shows the document as it would read with
// the open suggestions accepted, and its Visual editor while suggesting
// (suggestions/edited-text.ts). It belongs to
// the document's editor controls, so it outlives a tab switch like the
// replica does, with its undo history.

import type { Actor } from "../protocol/actor";
import { EditedText, type TextRange } from "../suggestions/edited-text";
import { addUndoScope, type SharedDocSession } from "./registry";
import type { CollabReplica } from "./replica";
import { suggestionsFor, type CreateSuggestionsResult, type SuggestionsController } from "./suggestions";
import type { SharedSuggester } from "./suggestions-ai";

const open = new WeakMap<CollabReplica, EditedText>();

/** The edited file its editors show now, or null while they show the shared text itself. */
export function editedTextFor(session: { replica: CollabReplica } | null | undefined): EditedText | null {
  return (session && open.get(session.replica)) ?? null;
}

/** Dispatched on an open editor's element when it was given another text to show, whose offsets differ. */
export const SHOWN_TEXT_EVENT = "libera-shown-text";

const shownIn = new WeakMap<object, EditedText>();

/** The edited file a CodeMirror view or Tiptap editor shows, or null when it shows the text itself. */
export function editedTextIn(editor: object | null | undefined): EditedText | null {
  return (editor && shownIn.get(editor)) ?? null;
}

/** Binds an editor to the edited file until the returned function is called. */
export function showEditedText(editor: object, text: EditedText): () => void {
  shownIn.set(editor, text);
  return () => { shownIn.delete(editor); };
}

/**
 * Where an editor shows a range of `markdown`, given that it shows `shown`:
 * the same range, or its place in the edited file when `markdown` is the
 * shared text that one is made of. Null when it shows neither.
 */
export function rangeShown(edited: EditedText | null, shown: string, markdown: string, range: TextRange): TextRange | null {
  if (markdown === shown) return range;
  return edited?.sharedText() === markdown ? edited.fromShared(range) : null;
}

/** The edited file of a document, for the caller to release. */
export function createEditedText(replica: CollabReplica, suggestions: SuggestionsController, suggesting: () => boolean): EditedText {
  return new EditedText({
    content: () => replica.ytext,
    annotations: () => replica.annotations,
    actor: () => suggestions.userActor(),
    canEditSuggestion: (record) => suggestions.canEditSuggestion(record),
    canSuggest: () => suggestions.canSuggest(),
    editsContent: () => replica.canEditContent() && !suggesting() && !suggestions.isCommenter(),
    drop: (id) => suggestions.drop(id),
    refused: (text) => replica.keepRefused(text),
    onRebuild: (listener) => replica.onRebuild((subdoc) => { if (subdoc === "content" || subdoc === "annotations") listener(); }),
  });
}

/** Starts showing the edited file (one made before, or a new one); `close` releases it, and it ends once the last editor on it is gone. */
export function openEditedText(replica: CollabReplica, suggestions: SuggestionsController, suggesting: () => boolean, text = createEditedText(replica, suggestions, suggesting)): { text: EditedText; close: () => void } {
  open.set(replica, text);
  const removeScope = addUndoScope(replica, editedScope(text));
  return {
    text,
    close() {
      removeScope();
      // The one opened before it (another display's editors not gone yet) is not brought back: it is about to close.
      if (open.get(replica) === text) open.delete(replica);
      text.release();
    },
  };
}

/** Programmatic edits (toolbar actions, inserted images, review results) go where the user is typing. */
export function editedScope(text: EditedText, flush?: () => void) {
  return { origin: text.origin, undoManager: text, ytext: text.ytext, canEdit: () => text.canEdit(), flush };
}

/** "Suggest edit" and AI results in an editor that shows the edited file, whose offsets are its own. */
export function editedSuggester(text: EditedText, suggestions: SuggestionsController): SharedSuggester {
  const refused = (): CreateSuggestionsResult | null => (suggestions.canSuggest() ? null : suggestions.suggest(0, 0, ""));
  return {
    canSuggest: () => suggestions.canSuggest(),
    suggest(start, end, replacement) {
      const snapshot = text.text();
      if (end > snapshot.length || snapshot.slice(start, end) === replacement) return refused() ?? { ok: false, reason: "empty", message: "The replacement is the same as the text.", ref: { key: "sameText" } };
      const no = refused();
      if (no) return no;
      const { ids } = text.suggestEdits(snapshot, [{ start, end, before: snapshot.slice(start, end), after: replacement }], null);
      return { ok: true, ids, matched: 1, conflicted: 0 };
    },
    suggestAi(snapshot, edits, hint) {
      const changes = edits.filter((edit) => edit.before !== edit.after);
      const actor = suggestions.aiActor(hint);
      // Refusals read the same as on the shared text.
      if (!suggestions.canSuggest() || !changes.length || !actor) return suggestions.suggestAi(snapshot, edits, hint);
      const { ids, conflicted } = text.suggestEdits(snapshot, changes, { actor: actor as Extract<Actor, { kind: "ai" }>, title: suggestions.aiTitle(hint) });
      // What no longer fits is kept as a conflicted suggestion, with what the AI saw.
      const rest = conflicted.length ? suggestions.suggestAi(snapshot, conflicted, hint) : null;
      return { ok: true, ids: [...ids, ...(rest?.ok ? rest.ids : [])], matched: changes.length - conflicted.length, conflicted: conflicted.length };
    },
  };
}

/** The suggester for whatever a tab's editors show. */
export function suggesterFor(session: SharedDocSession): SharedSuggester {
  const suggestions = suggestionsFor(session), edited = editedTextFor(session);
  return edited ? editedSuggester(edited, suggestions) : suggestions;
}
