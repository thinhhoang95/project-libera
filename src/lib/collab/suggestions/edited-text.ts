// The edited file as a text of its own (plan M3.2, "Edited file" display).
//
// The shared text never holds pending suggestions, so an editor bound to it
// can only draw the edited file, not edit it. This is a local Y.Text that
// reads as the file would with every open suggestion accepted. Editors bind
// to it as they do to a shared text, and it stays level with what it is made
// of in both directions:
//
// - a change of the shared text or of a suggestion is applied to it as the
//   smallest difference, so carets stay where they are;
// - an edit made in it is written to the shared text and the suggestions as
//   edited-plan.ts lays out. It is never sent anywhere itself.
//
// After writing, the edited file is worked out again. Where that is not what
// the user typed (text they may not change, a collaborator's edit at the same
// moment), the difference comes back into the editors.
//
// Undo goes back over what was written, not over this text: undoing a deleted
// passage has to bring back its suggestions too.

import * as Y from "yjs";
import type { Actor, Provenance } from "../protocol/actor";
import type { SuggestionRecord } from "../protocol/schema";
import { relativeRange } from "../anchors";
import type { TextHistory } from "../undo-boundary";
import { PROVENANCE_META_KEY, provenanceForTransaction } from "../bindings/codemirror";
import { provenanceOfOrigin } from "../bindings/tiptap-ytext";
import { applyTextOps, deltaToOps, diffText, rebaseOps, type TextOp } from "../bindings/tiptap-text-diff";
import { editedText, planEditedOps, type EditedNode, type EditedPiece } from "./edited-plan";
import { acceptableSuggestions, buildSuggestion, listSuggestions, mapSnapshotEdits, newSuggestionId, resolveSuggestion, resolveSuggestions, suggestionsMap, type SnapshotEdit, type SuggestionsTarget } from "./model";

export interface TextRange {
  start: number;
  end: number;
}

/** What the edited file is made of, and what the local account may do to it. */
export interface EditedTextSource {
  content(): Y.Text;
  annotations(): SuggestionsTarget;
  actor(): Extract<Actor, { kind: "user" }> | null;
  canEditSuggestion(record: SuggestionRecord): boolean;
  canSuggest(): boolean;
  /** Whether typing outside suggestions changes the shared text (an editor with Suggesting off). */
  editsContent(): boolean;
  /** Takes back someone else's insertion the user emptied. */
  drop(id: string): void;
  /** Keeps text the user typed that could not be recorded: the right to suggest was lost since. */
  refused?(text: string): void;
  /** Called when the shared text or the suggestions moved to another Y.Doc. */
  onRebuild(listener: () => void): () => void;
}

export interface EditedAiEdit {
  actor: Extract<Actor, { kind: "ai" }>;
  title?: string;
}

/** Typing pauses longer than this start another undo step. */
const UNDO_STEP_MS = 500;

/** Markup without words: emphasis, list markers, quotes, fences, table pipes, HTML tags. */
const MARKUP = /^(?:[^\p{L}\p{N}]*|\s*\d+[.)]\s*|\s*<[^<>]*>\s*)$/u;

/** Origin of what this file writes to the shared text and the suggestions. */
class EditedTextOrigin {}
/** Origin of changes that come from there. */
const FROM_SOURCE = { editedText: "source" };

interface UndoStep {
  content: boolean;
  suggestions: boolean;
}

export class EditedText implements TextHistory {
  readonly ytext: Y.Text;
  /** Origin for programmatic edits of the edited file (toolbar actions, inserted images). */
  readonly origin = new EditedTextOrigin();
  private readonly doc = new Y.Doc();
  private content!: Y.Text;
  private map!: Y.Map<SuggestionRecord>;
  private contentUndo!: Y.UndoManager;
  private suggestionsUndo!: Y.UndoManager;
  undoStack: UndoStep[] = [];
  private redoSteps: UndoStep[] = [];
  private lastWrite = 0;
  private lastProvenance: Provenance["source"] | null = null;
  /** What the edited file is made of; null after a change there. */
  private model: EditedNode[] | null = null;
  /** The text of `ytext` before the change being handled. */
  private shown = "";
  private writing = false;
  private scheduled = false;
  private paused = false;
  private aiEdit: EditedAiEdit | null = null;
  private groupId: string | undefined;
  /** The parts of the edit being written stand or fall together. */
  private linked = false;
  private suggestOnly = false;
  private holders = 1;
  private destroyed = false;
  private readonly offRebuild: () => void;
  private unbind = () => {};

  constructor(private readonly source: EditedTextSource, private readonly now: () => number = Date.now) {
    this.ytext = this.doc.getText("edited");
    this.bind();
    this.pull();
    this.ytext.observe(this.onEdit);
    this.offRebuild = source.onRebuild(() => { this.unbind(); this.bind(); this.onSource(); });
  }

  private bind() {
    this.content = this.source.content();
    this.map = suggestionsMap(this.source.annotations());
    const { content, map } = this;
    // Steps are set by `beginStep`, so neither manager starts one by itself.
    const options = { trackedOrigins: new Set([this.origin]), captureTimeout: Number.MAX_SAFE_INTEGER };
    this.contentUndo = new Y.UndoManager(content, options);
    this.suggestionsUndo = new Y.UndoManager(map, options);
    this.undoStack = [];
    this.redoSteps = [];
    this.model = null;
    const managers = [this.contentUndo, this.suggestionsUndo];
    const stamp = (transaction: Y.Transaction) => {
      if (managers.includes(transaction.origin as Y.UndoManager)) transaction.meta.set(PROVENANCE_META_KEY, { source: "undo" } satisfies Provenance);
    };
    const contentDoc = content.doc!;
    contentDoc.on("beforeTransaction", stamp);
    content.observe(this.onSource);
    map.observe(this.onSource);
    this.unbind = () => {
      contentDoc.off("beforeTransaction", stamp);
      content.unobserve(this.onSource);
      map.unobserve(this.onSource);
      for (const manager of managers) manager.destroy();
    };
  }

  /** Keeps this text alive for an editor until the returned function is called. */
  retain(): () => void {
    this.holders++;
    let held = true;
    return () => { if (held) { held = false; this.release(); } };
  }

  /** Ends when nothing holds it any more: an editor being closed still sends its last edits. */
  release() {
    if (--this.holders > 0 || this.destroyed) return;
    this.destroyed = true;
    this.offRebuild();
    this.unbind();
    this.ytext.unobserve(this.onEdit);
    this.doc.destroy();
  }

  /**
   * Stops following the shared document while no editor shows this text, which
   * keeps its undo history, until `resume`.
   */
  pause() { this.paused = true; }
  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.stopCapturing();
    this.model = null;
    this.pull();
  }

  text(): string { return this.ytext.toString(); }

  /** The shared text itself, which presence is about. */
  sharedYText(): Y.Text { return this.content; }

  /** The shared text the edited file is shown for. */
  sharedText(): string { return this.content.toString(); }

  /** Whether the local account may type in the edited file at all. */
  canEdit(): boolean { return this.source.editsContent() || (this.source.canSuggest() && !!this.source.actor()); }

  /* ---- From the shared document ---------------------------------------------------- */

  private onSource = () => {
    this.model = null;
    if (this.writing || this.scheduled || this.destroyed || this.paused) return;
    // Deferred: a change can arrive while an editor is updating.
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.destroyed && !this.paused) this.pull();
    });
  };

  private nodes(): EditedNode[] {
    if (this.model) return this.model;
    const text = this.content.toString();
    const me = this.source.actor()?.userId;
    const { chosen } = acceptableSuggestions(resolveSuggestions(this.content, listSuggestions(this.map, { status: ["pending", "stale"] })));
    const nodes: EditedNode[] = [];
    let position = 0;
    for (const { record, start, end } of chosen) {
      if (start > position) nodes.push({ kind: "base", text: text.slice(position, start), at: position });
      nodes.push({ kind: "piece", id: record.id, at: start, quote: record.baseQuote, text: record.replacement, ...this.rights(record, me) });
      position = end;
    }
    if (position < text.length) nodes.push({ kind: "base", text: text.slice(position), at: position });
    return (this.model = nodes);
  }

  private rights(record: SuggestionRecord, me: string | undefined) {
    const editable = this.source.canEditSuggestion(record), mine = record.createdBy === me;
    return { mine, editable, own: mine && editable && record.actor.kind === "user" };
  }

  /** What the edited file is made of, with what may be changed now: a role or a pending decision changes that and nothing else. */
  private editableNodes(): EditedNode[] {
    const me = this.source.actor()?.userId;
    for (const node of this.nodes()) {
      const record = node.kind === "piece" && node.id ? this.map.get(node.id) : undefined;
      if (record) Object.assign(node, this.rights(record, me));
    }
    return this.nodes();
  }

  /** Brings the edited file level with what it is made of; returns where the last difference ends. */
  private pull(): number | null {
    const before = this.ytext.toString();
    this.shown = editedText(this.nodes());
    const ops = diffText(before, this.shown);
    if (!ops.length) return null;
    this.doc.transact(() => {
      for (const op of [...ops].reverse()) {
        if (op.to > op.from) this.ytext.delete(op.from, op.to - op.from);
        if (op.insert) this.ytext.insert(op.from, op.insert);
      }
    }, FROM_SOURCE);
    const last = ops[ops.length - 1];
    return applyTextOps(before.slice(0, last.to), ops).length;
  }

  /* ---- From the editors -------------------------------------------------------------- */

  private onEdit = (event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === FROM_SOURCE) return;
    // Read now: the event's delta is only there inside the transaction.
    const ops = deltaToOps(event.delta as Parameters<typeof deltaToOps>[0]);
    const provenance = provenanceForTransaction(transaction) ?? provenanceOfOrigin(transaction.origin) ?? { source: "typing" };
    const before = this.shown;
    this.shown = this.ytext.toString();
    const current = editedText(this.nodes());
    // A change of the shared document that the editors have not shown yet comes first.
    const placed = current === before ? ops : rebaseOps(ops, diffText(before, current));
    // In a rendered editor one action can write markup in several places (both ends of bold text): half of it is no edit.
    this.linked = placed.length > 1 && provenanceOfOrigin(transaction.origin) !== undefined && placed.some((op) => MARKUP.test(op.insert) && MARKUP.test(current.slice(op.from, op.to)));
    try { this.write(placed, provenance); } finally { this.linked = false; }
    if (editedText(this.nodes()) !== this.shown) this.onSource();
  };

  private write(ops: readonly TextOp[], provenance: Provenance) {
    const actor = this.source.actor();
    const direct = !this.suggestOnly && this.source.editsContent();
    if (!ops.length) return;
    if (!direct && (!actor || !this.source.canSuggest())) { this.refuse(ops.map((op) => op.insert).join("")); return; }
    // What AI wrote becomes a suggestion of its own; with Suggesting off its edits are edits, as everywhere else.
    const ai = this.aiEdit ?? (provenance.source === "ai" && actor ? { actor: { kind: "ai", onBehalfOf: actor.userId, feature: provenance.feature ?? "rewrite", ...(provenance.model ? { model: provenance.model } : {}), ...(provenance.runId ? { runId: provenance.runId } : {}) } as const } : null);
    const plan = planEditedOps(this.editableNodes(), ops, { direct, ai: !!ai });
    this.beginStep(provenance);
    this.writing = true;
    try {
      if (plan.content.length) this.content.doc!.transact((transaction) => {
        transaction.meta.set(PROVENANCE_META_KEY, { ...provenance });
        for (const op of [...plan.content].reverse()) {
          if (op.to > op.from) this.content.delete(op.from, op.to - op.from);
          if (op.insert) this.content.insert(op.from, op.insert);
        }
      }, this.origin);
      this.writeSuggestions(plan.nodes, plan.discarded, plan.content.length > 0, ai, actor);
    } finally {
      this.writing = false;
      this.model = null;
      this.endStep();
    }
    for (const id of plan.emptied) this.source.drop(id);
    this.refuse(plan.refused);
  }

  private refuse(text: string) {
    if (text.trim()) this.source.refused?.(text);
  }

  /** The group of the suggestions one action writes, when they have to be decided together. */
  private linkOf(nodes: readonly EditedNode[], ai: EditedAiEdit | null): string | undefined {
    if (!this.linked || ai) return undefined;
    const parts = nodes.flatMap((node) => (node.kind === "piece" && node.changed && node.own ? [node] : []));
    if (parts.length < 2) return undefined;
    for (const { id } of parts) {
      const groupId = id ? this.map.get(id)?.groupId : undefined;
      if (groupId) return groupId;
    }
    return newSuggestionId("edit");
  }

  private writeSuggestions(nodes: readonly EditedNode[], discarded: ReadonlySet<string>, moved: boolean, ai: EditedAiEdit | null, actor: Extract<Actor, { kind: "user" }> | null) {
    const text = this.content.toString();
    const writes: SuggestionRecord[] = [];
    const link = this.linkOf(nodes, ai);
    let start = 0;
    for (const node of nodes) {
      const end = start + (node.kind === "base" ? node.text.length : node.quote.length);
      if (node.kind === "piece") {
        const record = this.record(node, start, end, moved, () => text, ai, actor);
        if (record) writes.push(link && node.changed && node.own && !record.groupId ? { ...record, groupId: link } : record);
      }
      start = end;
    }
    if (!writes.length && !discarded.size) return;
    this.map.doc!.transact((transaction) => {
      if (ai) transaction.meta.set(PROVENANCE_META_KEY, { source: "ai", feature: ai.actor.feature, ...(ai.actor.model ? { model: ai.actor.model } : {}), ...(ai.actor.runId ? { runId: ai.actor.runId } : {}) } satisfies Provenance);
      for (const id of discarded) this.map.delete(id);
      for (const record of writes) this.map.set(record.id, record);
    }, this.origin);
  }

  /** The suggestion a piece has to be stored as, or null when it is stored as it is. */
  private record(piece: EditedPiece, start: number, end: number, moved: boolean, text: () => string, ai: EditedAiEdit | null, actor: Extract<Actor, { kind: "user" }> | null): SuggestionRecord | null {
    if (!piece.id) {
      const by = ai?.actor ?? actor;
      return by && buildSuggestion({ ytext: this.content, start, end, replacement: piece.text, actor: by, ...(ai?.title ? { title: ai.title } : {}), ...(ai && this.groupId ? { groupId: this.groupId } : {}), now: this.now() });
    }
    const record = this.map.get(piece.id);
    if (!record || !piece.editable) return null;
    // Text typed or deleted right beside a suggestion takes its place away unless it is given its place again.
    const at = moved || piece.changed ? resolveSuggestion(this.content, record, text) : null;
    const placed = !at || (at.start === start && at.end === end && !at.isStale && record.baseQuote === piece.quote);
    if (placed && !piece.changed) return null;
    const range = placed ? record : relativeRange(this.content, start, end);
    return { ...record, start: range.start, end: range.end, baseQuote: piece.quote, replacement: piece.text, updatedAt: this.now() };
  }

  /* ---- Undo --------------------------------------------------------------------------- */

  /** Ends the current undo step. */
  stopCapturing() { this.lastWrite = 0; }

  private beginStep(provenance: Provenance) {
    const time = Date.now();
    const joins = this.undoStack.length > 0 && time - this.lastWrite < UNDO_STEP_MS && provenance.source !== "ai" && provenance.source === this.lastProvenance;
    this.lastWrite = time;
    this.lastProvenance = provenance.source;
    this.contentUndo.clear(false, true);
    this.suggestionsUndo.clear(false, true);
    this.redoSteps = [];
    if (joins) return;
    this.contentUndo.stopCapturing();
    this.suggestionsUndo.stopCapturing();
    this.undoStack.push({ content: false, suggestions: false });
  }

  private endStep() {
    const step = this.undoStack.at(-1);
    if (!step) return;
    const count = (key: keyof UndoStep) => this.undoStack.filter((item) => item[key]).length;
    if (this.contentUndo.undoStack.length > count("content")) step.content = true;
    if (this.suggestionsUndo.undoStack.length > count("suggestions")) step.suggestions = true;
    if (!step.content && !step.suggestions) this.undoStack.pop();
  }

  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoSteps.length > 0; }

  /** Undoes the last step made in the edited file; returns the offset where the change ends, or null when nothing changed. */
  undo(): number | null { return this.step("undo"); }
  redo(): number | null { return this.step("redo"); }

  private step(direction: "undo" | "redo"): number | null {
    const from = direction === "undo" ? this.undoStack : this.redoSteps, to = direction === "undo" ? this.redoSteps : this.undoStack;
    const step = from.pop();
    if (!step) return null;
    this.lastWrite = 0;
    this.writing = true;
    try {
      for (const [key, manager] of [["content", this.contentUndo], ["suggestions", this.suggestionsUndo]] as const) {
        if (!step[key]) continue;
        const stack = direction === "undo" ? manager.undoStack : manager.redoStack;
        const before = stack.length;
        if (!manager[direction]()) step[key] = false;
        // A step with nothing left to do is passed over by Yjs, which then takes the one before it.
        for (let extra = before - stack.length - 1, index = from.length - 1; extra > 0 && index >= 0; index--) if (from[index][key]) { from[index][key] = false; extra--; }
      }
    } finally {
      this.writing = false;
      this.model = null;
    }
    if (step.content || step.suggestions) to.push(step);
    return this.pull();
  }

  /* ---- Suggestions made for a passage ----------------------------------------------------- */

  /**
   * Replaces ranges of the edited file with suggestions, whatever Suggesting
   * says: "Suggest edit", and AI results (made against `snapshot`, the edited
   * file the AI was given). Returns the edits that no longer fit the text.
   */
  suggestEdits(snapshot: string, edits: readonly SnapshotEdit[], ai: EditedAiEdit | null): { ids: string[]; conflicted: SnapshotEdit[] } {
    const known = new Set(this.map.keys());
    const text = this.text();
    const mapped = mapSnapshotEdits(text, snapshot, edits);
    const fitting = mapped.filter((item) => item.matched).sort((a, b) => a.start - b.start || a.end - b.end);
    this.aiEdit = ai;
    this.groupId = ai && edits.length > 1 ? ai.actor.runId ?? newSuggestionId("run") : undefined;
    this.suggestOnly = true;
    this.stopCapturing();
    try {
      this.doc.transact((transaction) => {
        transaction.meta.set(PROVENANCE_META_KEY, { source: ai ? "ai" : "typing" } satisfies Provenance);
        for (const { start, end, edit } of [...fitting].reverse()) {
          if (end > start) this.ytext.delete(start, end - start);
          if (edit.after) this.ytext.insert(start, edit.after);
        }
      }, this.origin);
    } finally {
      this.aiEdit = null;
      this.groupId = undefined;
      this.suggestOnly = false;
      this.stopCapturing();
    }
    const ids = [...this.map.keys()].filter((id) => !known.has(id));
    return { ids, conflicted: mapped.filter((item) => !item.matched).map((item) => item.edit) };
  }

  /** The suggestions the edited file shows, with where each one's text is in it. */
  shownSuggestions(): { record: SuggestionRecord; start: number; end: number }[] {
    if (this.scheduled) this.pull();
    let position = 0;
    return this.nodes().flatMap((node) => {
      const start = position;
      position += node.text.length;
      const record = node.kind === "piece" && node.id ? this.map.get(node.id) : undefined;
      return record ? [{ record, start, end: position }] : [];
    });
  }

  /** Where the text of a suggestion, or the text at an offset of the shared text, starts here; null when it is not shown. */
  place(id: string | null, offset: number): number | null {
    if (this.scheduled) this.pull();
    let position = 0;
    for (const node of this.nodes()) {
      if (id ? node.kind === "piece" && node.id === id : node.kind === "base" && offset >= node.at! && offset < node.at! + node.text.length) return position + offset - (id ? 0 : (node as { at?: number }).at!);
      position += node.text.length;
    }
    return null;
  }

  /* ---- Offsets --------------------------------------------------------------------------------- */

  /** The range of the edited file that shows a range of the shared text. Text a suggestion touches counts whole. */
  fromShared(range: TextRange): TextRange { return this.convert(range, (node) => (node.kind === "base" ? node.text : node.quote).length, (node) => node.text.length); }

  /** The text shown for a suggestion's place: with what it inserts there, when that is a point. */
  shownFor({ start, end }: TextRange): TextRange {
    const shown = this.fromShared({ start, end });
    if (end > start) return shown;
    let from = 0, to = 0;
    for (const node of this.nodes()) {
      const length = node.kind === "base" ? node.text.length : node.quote.length;
      if (start <= from + length) return { start: to + (start === from ? 0 : node.kind === "base" ? start - from : node.text.length), end: shown.end };
      from += length;
      to += node.text.length;
    }
    return shown;
  }

  /** The range of the shared text behind a range of the edited file. */
  toShared(range: TextRange): TextRange { return this.convert(range, (node) => node.text.length, (node) => (node.kind === "base" ? node.text : node.quote).length); }

  private convert({ start, end }: TextRange, fromLength: (node: EditedNode) => number, toLength: (node: EditedNode) => number): TextRange {
    let from = 0, to = 0;
    let first: number | null = null, last: number | null = null;
    for (const node of this.nodes()) {
      const length = fromLength(node), other = toLength(node);
      const inside = (offset: number) => to + (node.kind === "base" ? offset - from : 0);
      // The start belongs to the character after it, the end to the one before it.
      if (first === null && start < from + length) first = inside(start);
      if (end > from && end <= from + length) last = node.kind === "base" ? inside(end) : to + other;
      from += length;
      to += other;
    }
    first ??= to;
    if (start === end) return { start: first, end: first };
    return { start: first, end: Math.max(first, last ?? to) };
  }
}
