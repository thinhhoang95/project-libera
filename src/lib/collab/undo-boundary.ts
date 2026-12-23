import { isolateHistory } from "@codemirror/commands";
import { Facet, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ySyncFacet } from "y-codemirror.next";

/* Edits made through a widget (a formula or table cell saved in the Visual
 * mode) are one undo step of their own, in every history the editor has:
 * CodeMirror's local history, the shared tab's Y.UndoManager, and suggest
 * mode's undo manager for its annotations. */

/**
 * The undo history an editor binding uses: its Y.UndoManager, or the edited
 * file's (suggestions/edited-text.ts), which undoes more than the text shown
 * and returns the offset the caret belongs at.
 */
export interface TextHistory {
  readonly undoStack: readonly unknown[];
  undo(): unknown;
  redo(): unknown;
  canUndo(): boolean;
  canRedo(): boolean;
  stopCapturing(): void;
}

/** Other undo managers that must not merge across a widget edit (suggest mode's). */
export const undoBoundaries = Facet.define<() => void>();

/** Ends the current undo step in every undo manager, so the next edit starts one of its own. */
export function stopCapturing(view: EditorView) {
  const sync = view.state.facet(ySyncFacet) as unknown as { undoManager?: { stopCapturing?: () => void } } | undefined;
  sync?.undoManager?.stopCapturing?.();
  for (const stop of view.state.facet(undoBoundaries)) stop();
}

/** Dispatches a widget's edit as one undo step that merges with neither the typing before it nor after it. */
export function dispatchAsOneStep(view: EditorView, spec: TransactionSpec) {
  stopCapturing(view);
  view.dispatch({ ...spec, annotations: [...[spec.annotations ?? []].flat(), isolateHistory.of("full")] });
  stopCapturing(view);
}
