// Overlay suggestions in the Visual (Tiptap) editor (plan M3.1).
//
// Each suggestion group becomes one agentic-review style preview: its
// resolved ranges are turned into source-offset edits and handed to
// `tiptapReviewChanges`, which re-parses only the touched blocks and diffs
// them against the live nodes. The result is ordinary `mode: "preview"`
// TrackedChanges, so the change bar, keyboard shortcuts and Accept/Reject
// buttons work unchanged; `group` is the suggestion groupId, which the
// `decide` callback receives and the app turns into server decisions.

import type { Editor } from "@tiptap/core";
import type { ReviewEdit } from "../../markdown-review";
import type { ChangeAuthor, TrackedChange } from "../../tiptap-changes";
import { tiptapReviewChanges, type ReviewProposal } from "../../tiptap-review";
import type * as Y from "yjs";
import type { SuggestionRecord } from "../protocol/schema";
import { groupSuggestions, listSuggestions, resolveSuggestions, type ResolvedSuggestion, type SuggestionsTarget } from "./model";

export interface TiptapSuggestionOptions {
  /** Display name and colour of a suggestion's account (for AI, the user it acted for). */
  author: (record: SuggestionRecord) => { name: string; color: string };
  /** Label shown next to the author; defaults to the suggestion's title. */
  label?: (record: SuggestionRecord) => string;
  /** The document already reads as suggested: `resolved` turns it back (see `shownSuggestionsToTrackedChanges`). */
  applied?: boolean;
}

/**
 * The source-offset edit for a resolved suggestion. Insertions are widened
 * by a neighbouring character so they fall inside a source block (an
 * insertion exactly at a block boundary belongs to no block, and neither do
 * the line breaks between blocks).
 */
export function suggestionEdit(source: string, item: ResolvedSuggestion): ReviewEdit | null {
  const { start, end, record } = item;
  if (end > source.length || source.slice(start, end) !== record.baseQuote) return null;
  if (start < end) return { start, end, before: record.baseQuote, after: record.replacement };
  const breaks = (character: string | undefined) => character === undefined || character === "\n" || character === "\r";
  let from = start, to = end;
  if (!breaks(source[start - 1])) from--;
  else if (!breaks(source[end])) to++;
  else {
    while (from > 0 && breaks(source[from - 1])) from--;
    if (from > 0) from--;
    else {
      from = start;
      while (to < source.length && breaks(source[to])) to++;
      if (to < source.length) to++;
    }
  }
  if (from < to) return { start: from, end: to, before: source.slice(from, to), after: source.slice(from, start) + record.replacement + source.slice(start, to) };
  // An empty document (a file just added with its content suggested) has no block to widen into;
  // tiptapReviewChanges previews a blank document as one region.
  return { start: 0, end: 0, before: "", after: record.replacement };
}

/**
 * Preview TrackedChanges for pending, non-stale suggestions. Stale ones are
 * left to the Suggestions panel rather than drawn over text that changed.
 * `source` must be the Markdown the editor currently shows (the Y.Text).
 */
export function overlaySuggestionsToTrackedChanges(editor: Editor, source: string, resolved: readonly ResolvedSuggestion[], options: TiptapSuggestionOptions): TrackedChange[] {
  const groups = groupSuggestions(resolved.filter((item) => item.record.status === "pending"));
  const proposals: ReviewProposal[] = [];
  const meta = new Map<string, { author: ChangeAuthor; createdAt: number }>();
  for (const group of groups) {
    if (group.isStale) continue;
    const edits = group.suggestions.flatMap((item) => {
      const edit = suggestionEdit(source, item);
      return edit ? [options.applied ? edit : { ...edit, source: item.record.id, offset: item.start - edit.start, length: item.record.replacement.length }] : [];
    });
    if (edits.length < group.suggestions.length) continue;
    const sorted = edits.sort((a, b) => a.start - b.start);
    // Widened insertions can overlap a neighbour; such groups stay in the panel.
    if (sorted.some((edit, index) => index > 0 && sorted[index - 1].end > edit.start)) continue;
    const first = group.suggestions[0].record;
    const author = options.author(first);
    meta.set(group.id, {
      author: { name: author.name, color: author.color, kind: first.actor.kind === "ai" ? "ai" : "user" },
      createdAt: Math.min(...group.suggestions.map((item) => item.record.createdAt)),
    });
    proposals.push({ id: group.id, label: options.label?.(first) ?? first.title ?? "", edits: sorted });
  }
  if (!proposals.length) return [];
  return tiptapReviewChanges(editor, source, proposals, { applied: options.applied }).map((change) => {
    const info = meta.get(change.group);
    return info ? { ...change, author: info.author, createdAt: info.createdAt } : change;
  });
}

/**
 * The same for an editor whose document reads as if the suggestions were
 * accepted: what they add is marked in the document, what they take away is
 * drawn beside it. `shown` says where each suggestion's text is in `source`,
 * the Markdown the editor shows.
 */
export function shownSuggestionsToTrackedChanges(editor: Editor, source: string, shown: readonly { record: SuggestionRecord; start: number; end: number }[], options: TiptapSuggestionOptions): TrackedChange[] {
  const reverse = shown.map(({ record, start, end }): ResolvedSuggestion => ({
    record: { ...record, baseQuote: record.replacement, replacement: record.baseQuote },
    start, end, currentText: record.replacement, isStale: false, isInsertion: !record.replacement,
  }));
  return overlaySuggestionsToTrackedChanges(editor, source, reverse, { ...options, applied: true });
}

/** Convenience: resolve the annotations doc's suggestions and build the preview. */
export function tiptapSuggestionPreview(editor: Editor, ytext: Y.Text, annotations: SuggestionsTarget, options: TiptapSuggestionOptions): TrackedChange[] {
  const resolved = resolveSuggestions(ytext, listSuggestions(annotations, { status: "pending" }));
  return overlaySuggestionsToTrackedChanges(editor, ytext.toString(), resolved, options);
}
