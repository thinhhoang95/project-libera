"use client";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useTranslations } from "next-intl";
import type { Editor } from "@tiptap/core";
import { EditorView } from "@codemirror/view";
import { closeHistory } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";
import { TIPTAP_BRIDGE_META } from "@/lib/collab/bindings/tiptap-ytext";
import { SHOWN_TEXT_EVENT, editedTextIn } from "@/lib/collab/client/edited-text";
import { sourceRangeForTiptapTextSelection, tiptapReviewBlocks, tiptapReviewChanges, tiptapReviewKey, tiptapSelectionForSourceRange } from "@/lib/tiptap-review";
import { tiptapChangesKey, type ChangeDecider, type TiptapChangesMeta } from "@/lib/tiptap-changes";
import { installCodeMirrorReview, setCodeMirrorReviewLocked, setReviewHighlights } from "@/lib/codemirror-review";
import { scrollTextareaToOffset } from "@/lib/textarea-position";
import { useMarkdownReview } from "./markdown-review-context";
import { useReviewViewportReporter } from "./review-viewport";

function sourceCommentPoint(input: { getBoundingClientRect: () => DOMRect }) {
  const rect = input.getBoundingClientRect();
  return { x: rect.left + 30, y: rect.top + 30 };
}

type Review = NonNullable<ReturnType<typeof useMarkdownReview>>;

/**
 * Comments are about the shared text. An editor that shows the edited file
 * (its suggestions accepted) has offsets of its own; these go between the two.
 */
function reviewed(editor: object, range: { start: number; end: number }) {
  return editedTextIn(editor)?.toShared(range) ?? range;
}
function shown(editor: object, range: { start: number; end: number }) {
  return editedTextIn(editor)?.fromShared(range) ?? range;
}

/**
 * Escape in an editor leaves Review mode. A press that closes an open passage
 * selection does only that (`escapeSelection`, in the capture phase, ahead of
 * the editor). Otherwise `escapeReview` turns the mode off in the bubble
 * phase, after the editor's own handlers, so popups, menus and selection
 * collapsing that claim Escape keep it.
 */
function escapeSelection(event: KeyboardEvent, review: Review) {
  if (event.key !== "Escape" || !review.selection) return false;
  review.clearSelection();
  return true;
}
function escapeReview(event: KeyboardEvent, review: Review | null | undefined, claimed: Event | null) {
  if (event.key !== "Escape" || event === claimed || event.defaultPrevented || event.isComposing || !review?.enabled || review.busy) return;
  event.preventDefault();
  void review.action("toggle", { enabled: false });
}

/**
 * Reports the source range an editor shows while it scrolls, so the Comments
 * panel of a shared document can line its cards up with the text (plan M2.1).
 * Scrolling may happen in the editor or in any container around it, hence the
 * capturing listener on the document. One measurement per animation frame.
 */
function watchViewport(root: HTMLElement, measure: (top: number, bottom: number) => { start: number; end: number } | null, report: (range: { start: number; end: number } | null) => void) {
  let frame = 0;
  const run = () => {
    frame = 0;
    const rect = root.getBoundingClientRect();
    const top = Math.max(rect.top, 0) + 2;
    const bottom = Math.min(rect.bottom, window.innerHeight || rect.bottom) - 2;
    if (bottom <= top) return;
    try { report(measure(top, bottom)); } catch { /* Layout is not available (hidden pane). */ }
  };
  const onScroll = (event: Event) => {
    const target = event.target;
    if (target instanceof Node && target !== document && !target.contains(root) && !root.contains(target)) return;
    if (!frame) frame = window.requestAnimationFrame(run);
  };
  document.addEventListener("scroll", onScroll, true);
  frame = window.requestAnimationFrame(run);
  return () => { document.removeEventListener("scroll", onScroll, true); if (frame) window.cancelAnimationFrame(frame); };
}

export function useSourceReview(textareaRef: RefObject<HTMLTextAreaElement | null>, apply: (text: string) => void) {
  const r = useMarkdownReview();
  const t = useTranslations("useEditorReview");
  const latest = useRef({ r, apply, t });
  useLayoutEffect(() => { latest.current = { r, apply, t }; }, [r, apply, t]);
  const register = r?.register;
  useEffect(() => {
    const input = textareaRef.current;
    if (!input || !register) return;
    let composing = false;
    const unregister = register({ isComposing: () => composing, snapshot: () => { if (composing) throw new Error(latest.current.t("finishComposingError")); return input.value; }, apply: (text) => latest.current.apply(text),
      selection: () => (input.selectionEnd > input.selectionStart ? { start: input.selectionStart, end: input.selectionEnd } : null), focus: (range) => {
      input.focus(); input.setSelectionRange(range.start, range.end); scrollTextareaToOffset(input, range.start);
    } });
    const start = () => { composing = true; }, end = () => { composing = false; };
    let claimed: Event | null = null;
    function select(event: MouseEvent) {
      if (!latest.current.r?.enabled || composing) return;
      latest.current.r.select({ start: input!.selectionStart, end: input!.selectionEnd }, event.clientX, event.clientY);
    }
    function key(event: KeyboardEvent) {
      const review = latest.current.r;
      if (!review?.enabled) return;
      if ((event.metaKey || event.ctrlKey) && event.altKey && event.key.toLowerCase() === "m") {
        event.preventDefault(); event.stopImmediatePropagation(); const point = sourceCommentPoint(input!); review.select({ start: input!.selectionStart, end: input!.selectionEnd }, point.x, point.y);
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z" && review.doc?.undo.at(-1)?.after === input!.value) { event.preventDefault(); event.stopImmediatePropagation(); void review.action("undo"); }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "z" && review.doc?.redo?.at(-1)?.before === input!.value) { event.preventDefault(); event.stopImmediatePropagation(); void review.action("redo"); }
      if (escapeSelection(event, review)) claimed = event;
    }
    const escape = (event: KeyboardEvent) => escapeReview(event, latest.current.r, claimed);
    const changed = () => latest.current.r?.clearSelection();
    input.addEventListener("input", changed);
    input.addEventListener("compositionstart", start); input.addEventListener("compositionend", end); input.addEventListener("mouseup", select); input.addEventListener("keydown", key, true); input.addEventListener("keydown", escape);
    return () => { unregister(); input.removeEventListener("input", changed); input.removeEventListener("compositionstart", start); input.removeEventListener("compositionend", end); input.removeEventListener("mouseup", select); input.removeEventListener("keydown", key, true); input.removeEventListener("keydown", escape); };
  }, [register, textareaRef]);
  return r;
}
export function useCodeMirrorReview(view: EditorView | null, apply: (text: string) => void, sourceTextarea?: RefObject<HTMLTextAreaElement | null>) {
  const r = useMarkdownReview();
  const t = useTranslations("useEditorReview");
  const latest = useRef({ r, apply, t });
  useLayoutEffect(() => { latest.current = { r, apply, t }; }, [r, apply, t]);
  const register = r?.register;
  useEffect(() => {
    if (!view || !register) return;
    installCodeMirrorReview(view);
    const root = view.contentDOM;
    const range = () => { const { from, to } = view.state.selection.main; return reviewed(view, { start: from, end: to }); };
    let claimed: Event | null = null;
    const composing = () => sourceTextarea ? view.compositionStarted : view.composing;
    const unregister = register({ isComposing: composing, snapshot: () => { if (composing()) throw new Error(latest.current.t("finishComposingError")); return editedTextIn(view)?.sharedText() ?? view.state.doc.toString(); }, apply: (text) => latest.current.apply(text),
      selection: () => { const { from, to } = view.state.selection.main; return to > from ? range() : null; }, focus: (source) => {
      const target = shown(view, source);
      const length = view.state.doc.length;
      const anchor = Math.min(target.start, length), head = Math.min(target.end, length);
      view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
      view.focus();
    } });
    function select(event: MouseEvent) {
      if (!latest.current.r?.enabled || composing() || (!sourceTextarea && event.button !== 0)) return;
      // Let CodeMirror settle the selection from this mouseup first.
      const { clientX, clientY } = event;
      window.setTimeout(() => latest.current.r?.enabled && latest.current.r.select(range(), clientX, clientY), 0);
    }
    function key(event: KeyboardEvent) {
      const review = latest.current.r;
      if (!review?.enabled) return;
      const text = () => view!.state.doc.toString();
      if ((event.metaKey || event.ctrlKey) && event.altKey && event.key.toLowerCase() === "m") {
        event.preventDefault(); event.stopImmediatePropagation();
        const rect = sourceTextarea?.current ? null : view!.coordsAtPos(view!.state.selection.main.head);
        const point = sourceTextarea?.current ? sourceCommentPoint(sourceTextarea.current) : { x: rect?.left ?? 30, y: rect?.bottom ?? 30 };
        review.select(range(), point.x, point.y);
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z" && review.doc?.undo.at(-1)?.after === text()) { event.preventDefault(); event.stopImmediatePropagation(); void review.action("undo"); }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "z" && review.doc?.redo?.at(-1)?.before === text()) { event.preventDefault(); event.stopImmediatePropagation(); void review.action("redo"); }
      if (escapeSelection(event, review)) claimed = event;
    }
    const escape = (event: KeyboardEvent) => escapeReview(event, latest.current.r, claimed);
    const changed = () => latest.current.r?.clearSelection();
    root.addEventListener("input", changed); root.addEventListener("mouseup", select); root.addEventListener("keydown", key, true); root.addEventListener("keydown", escape);
    return () => { unregister(); root.removeEventListener("input", changed); root.removeEventListener("mouseup", select); root.removeEventListener("keydown", key, true); root.removeEventListener("keydown", escape); };
  }, [view, register, sourceTextarea]);
  useEffect(() => { if (view) { installCodeMirrorReview(view); setCodeMirrorReviewLocked(view, !!r?.locked); } }, [view, r?.locked]);
  const sharedDoc = !!r?.shared;
  // Null unless a Comments rail follows this pane's document.
  const reportViewport = useReviewViewportReporter();
  useEffect(() => {
    if (!view || !sharedDoc || !reportViewport) return;
    const left = () => view.contentDOM.getBoundingClientRect().left + 4;
    return watchViewport(view.dom, (top, bottom) => {
      const start = view.posAtCoords({ x: left(), y: top }, false);
      const end = view.posAtCoords({ x: left(), y: bottom }, false);
      return reviewed(view, { start, end: Math.max(start, end) });
    }, reportViewport);
  }, [view, sharedDoc, reportViewport]);
  useEffect(() => {
    if (!view) return;
    installCodeMirrorReview(view);
    const ranges = r?.enabled ? [
      ...(r.doc?.threads.filter((t) => t.anchor.state === "attached" && t.status === "open").map((t) => t.anchor) ?? []),
      // A shared document shows proposals as overlay suggestions instead
      // (the agent's SuggestEdit there makes collaborative suggestions too).
      ...(r.shared ? [] : r.doc?.session?.suggestions.filter((s) => s.status === "pending").flatMap((s) => s.edits) ?? []),
      ...(r.shared ? [] : r.doc?.agentSuggestions?.filter((s) => s.status === "pending").flatMap((s) => s.edits) ?? []),
      ...(r.selection ? [r.selection.range] : []),
    ] : [];
    view.dispatch({ effects: setReviewHighlights.of(ranges.map((range) => ({ ...range, ...shown(view, range) }))) });
  }, [view, r?.doc, r?.enabled, r?.selection, r?.shared]);
  return r;
}
export function useTiptapReview(editor: Editor | null, lastValue: RefObject<string>, read: () => string, replace: (markdown: string) => void) {
  const r = useMarkdownReview();
  const t = useTranslations("useEditorReview");
  const latest = useRef(r);
  useLayoutEffect(() => { latest.current = r; }, [r]);
  const tRef = useRef(t);
  useLayoutEffect(() => { tRef.current = t; }, [t]);
  // The editor whose last preview dispatch carried no ranges and no changes.
  const idleEditor = useRef<Editor | null>(null);
  const register = r?.register;
  useEffect(() => {
    if (!editor || !register) return;
    const root = editor.view.dom;
    let claimed: Event | null = null;
    const unregister = register({ isComposing: () => editor.view.composing, snapshot: () => { if (editor.view.composing) throw new Error(tRef.current("finishComposingError")); return editedTextIn(editor)?.sharedText() ?? read(); }, apply: (text) => {
      editor.view.dispatch(closeHistory(editor.state.tr));
      replace(text);
      editor.view.dispatch(closeHistory(editor.state.tr));
    }, selection: () => {
      const { from, to } = editor.state.selection;
      const range = to > from ? sourceRangeForTiptapTextSelection(editor, read(), from, to) : null;
      return range && reviewed(editor, range);
    }, focus: (range) => {
      const target = tiptapSelectionForSourceRange(editor, read(), shown(editor, range));
      if (!target) return;
      editor.commands.setTextSelection(target);
      editor.commands.scrollIntoView(); editor.view.focus();
    } });
    function select(x: number, y: number) {
      const review = latest.current;
      if (!review?.enabled || editor!.view.composing) return;
      const { from, to } = editor!.state.selection;
      const range = sourceRangeForTiptapTextSelection(editor!, read(), from, to);
      // A selection of nothing but blank lines has no passage to comment on;
      // like an empty click in the source editor, it opens nothing.
      if (range) review.select(reviewed(editor!, range), x, y);
    }
    const mouse = (event: MouseEvent) => select(event.clientX, event.clientY);
    function key(event: KeyboardEvent) {
      const review = latest.current;
      if (!review?.enabled) return;
      if ((event.metaKey || event.ctrlKey) && event.altKey && event.key.toLowerCase() === "m") { event.preventDefault(); event.stopImmediatePropagation(); const rect = editor!.view.coordsAtPos(editor!.state.selection.from); select(rect.left, rect.bottom); }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z" && review.doc?.undo.at(-1)?.after === read()) { event.preventDefault(); event.stopImmediatePropagation(); void review.action("undo"); }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "z" && review.doc?.redo?.at(-1)?.before === read()) { event.preventDefault(); event.stopImmediatePropagation(); void review.action("redo"); }
      if (escapeSelection(event, review)) claimed = event;
    }
    // Only the user's own edits invalidate the selection. The shared Visual
    // bridge also dispatches document changes (a collaborator's typing, the
    // rebuild after a blur sync); clearing on those closed the comment
    // popover between a real mousedown and its click.
    const changed = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.getMeta(TIPTAP_BRIDGE_META)) return;
      latest.current?.clearSelection();
    };
    const escape = (event: KeyboardEvent) => escapeReview(event, latest.current, claimed);
    editor.on("update", changed);
    root.addEventListener("mouseup", mouse); root.addEventListener("keydown", key, true); root.addEventListener("keydown", escape);
    return () => { unregister(); editor.off("update", changed); root.removeEventListener("mouseup", mouse); root.removeEventListener("keydown", key, true); root.removeEventListener("keydown", escape); };
  }, [editor, register, lastValue, read, replace]);
  // Only a lock made here is lifted here: a shared note its reader may not edit stays read-only.
  useEffect(() => {
    if (!editor || editor.isDestroyed || !r?.locked || !editor.isEditable) return;
    editor.setEditable(false, false);
    return () => { if (!editor.isDestroyed) editor.setEditable(true, false); };
  }, [editor, r?.locked]);
  const sharedDoc = !!r?.shared;
  // Null unless a Comments rail follows this pane's document.
  const reportViewport = useReviewViewportReporter();
  useEffect(() => {
    if (!editor || !sharedDoc || !reportViewport) return;
    const root = editor.view.dom;
    const sourceAt = (y: number) => {
      const left = root.getBoundingClientRect().left + 4;
      const pos = editor.view.posAtCoords({ left, top: y })?.pos;
      if (pos === undefined) return null;
      const block = tiptapReviewBlocks(editor, read()).find((item) => item.to > pos) ?? null;
      return block ? block.start : read().length;
    };
    return watchViewport(root, (top, bottom) => {
      const start = sourceAt(top);
      if (start === null) return null;
      return reviewed(editor, { start, end: Math.max(start, sourceAt(bottom) ?? start) });
    }, reportViewport);
  }, [editor, sharedDoc, reportViewport, read]);
  // Turning Suggesting on or off gives the editor another text: the highlights are placed again.
  const [shownText, setShownText] = useState(0);
  useEffect(() => {
    if (!editor || !sharedDoc) return;
    const root = editor.view.dom;
    const changed = () => setShownText((count) => count + 1);
    root.addEventListener(SHOWN_TEXT_EVENT, changed);
    return () => root.removeEventListener(SHOWN_TEXT_EVENT, changed);
  }, [editor, sharedDoc]);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    // A shared tab's Visual editor is built from the shared text, which the
    // draft ref only catches up with on read; anchors resolve against it.
    const source = sharedDoc ? read() : lastValue.current;
    const ranges = r?.enabled ? [
      ...(r.doc?.threads.filter((t) => t.anchor.state === "attached" && t.status === "open").map((t) => ({ ...t.anchor, kind: "comment" })) ?? []),
      ...(r.selection ? [{ ...r.selection.range, kind: "selection" }] : []),
    ].flatMap((range) => {
      const place = shown(editor, range);
      // A suggestion takes the commented text away here: there is nothing to highlight.
      if (place.start === place.end && range.start < range.end) return [];
      const mapped = tiptapSelectionForSourceRange(editor, source, place);
      return mapped ? [{ ...mapped, kind: range.kind }] : [];
    }) : [];
    // Pending agentic-review proposals are previewed inline as changes; their
    // decisions still go through the review so its undo/CAS state stays exact.
    // On a shared document they are overlay suggestions, drawn on their own
    // channel. Agent suggestions (SuggestEdit) preview like Agentic Review's,
    // labelled as the agent's.
    const suggestions = sharedDoc ? [] : r?.doc?.session?.suggestions ?? [];
    const agentSuggestions = sharedDoc ? [] : r?.doc?.agentSuggestions ?? [];
    const changes = tiptapReviewChanges(editor, source, [
      ...suggestions.flatMap((s, index) => s.status === "pending" ? [{ id: s.id, label: t("changeLabel", { number: index + 1 }), edits: s.edits }] : []),
      ...agentSuggestions.flatMap((s, index) => s.status === "pending" ? [{ id: s.id, label: t("agentEditLabel", { number: index + 1 }), edits: s.edits }] : []),
    ]);
    const decide: ChangeDecider = (ids, decision) => {
      const review = latest.current;
      if (!review || review.busy || (decision === "accept" && review.recovery)) return;
      const agentIds = new Set(review.doc?.agentSuggestions?.map((s) => s.id));
      const agent = ids.filter((id) => agentIds.has(id)), session = ids.filter((id) => !agentIds.has(id));
      if (session.length) void review.action("decision", { ids: session, decision });
      else if (agent.length) void review.action("agent-decision", { ids: agent, decision });
    };
    // Nothing to draw and nothing drawn: the dispatch would only rebuild empty
    // state. `decide` reads `latest`, so the one installed earlier stays valid.
    // The first run for an editor, and any run after a non-empty one, dispatch.
    const empty = !ranges.length && !changes.length;
    const drawn = tiptapChangesKey.getState(editor.state), highlighted = tiptapReviewKey.getState(editor.state);
    if (empty && idleEditor.current === editor && drawn?.decide && !drawn.changes.some((change) => change.mode === "preview" && change.channel === undefined) && !highlighted?.find().length) return;
    idleEditor.current = empty ? editor : null;
    editor.view.dispatch(editor.state.tr.setMeta(tiptapReviewKey, ranges).setMeta(tiptapChangesKey, { type: "preview", changes, decide } satisfies TiptapChangesMeta));
  }, [editor, r?.doc, r?.enabled, r?.selection, lastValue, sharedDoc, shownText, read, t]);
}
