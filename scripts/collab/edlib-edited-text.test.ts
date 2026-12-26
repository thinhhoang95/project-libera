// The edited file (every open suggestion accepted) as a text that can be
// typed in: what each edit becomes, undo, and a random run that checks the
// text always reads as the user left it.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { EditedText, type EditedTextSource } from "../../src/lib/collab/suggestions/edited-text";
import { createSuggestion, getSuggestion, listSuggestions, previewAcceptedText, resolveSuggestion, suggestionsMap } from "../../src/lib/collab/suggestions/model";
import { mergeConcurrentEdits } from "../../src/lib/collab/suggestions/concurrent-edits";
import type { Actor, SuggestionRecord } from "../../src/lib/collab/protocol";

const alice: Extract<Actor, { kind: "user" }> = { kind: "user", userId: "alice" };
const bob: Actor = { kind: "user", userId: "bob" };
const aliceAi: Extract<Actor, { kind: "ai" }> = { kind: "ai", onBehalfOf: "alice", feature: "rewrite" };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve));

function setup(text: string, options: { suggesting?: boolean; editor?: boolean } = {}) {
  const content = new Y.Doc(), annotations = new Y.Doc();
  const ytext = content.getText("source");
  ytext.insert(0, text);
  const state = { suggesting: options.suggesting ?? true, editor: options.editor ?? true, reads: false, dropped: [] as string[], refused: [] as string[] };
  const add = (start: number, end: number, replacement: string, actor: Actor = bob, id?: string) => createSuggestion(annotations, { ytext, start, end, replacement, actor, id });
  const open = () => {
    const source: EditedTextSource = {
      content: () => ytext, annotations: () => annotations, actor: () => alice,
      canSuggest: () => !state.reads,
      canEditSuggestion: (record) => record.status === "pending" && (state.editor || record.createdBy === "alice"),
      editsContent: () => state.editor && !state.suggesting,
      drop: (id) => { state.dropped.push(id); },
      refused: (text) => { state.refused.push(text); },
      onRebuild: () => () => {},
    };
    const edited = new EditedText(source);
    return { edited, type: (at: number, insert: string, remove = 0) => edited.ytext.doc!.transact(() => { if (remove) edited.ytext.delete(at, remove); if (insert) edited.ytext.insert(at, insert); }, "editor") };
  };
  const records = () => listSuggestions(annotations).map((record) => [record.baseQuote, record.replacement, record.createdBy, record.actor.kind]);
  return { ytext, annotations, state, add, open, records };
}

test("typing in the edited file makes one suggestion of one change, and never touches the shared text while suggesting", () => {
  const { ytext, open, records } = setup("The quick brown fox.\n");
  const { edited, type } = open();
  for (const [index, character] of [..."very "].entries()) type(4 + index, character);
  assert.equal(edited.text(), "The very quick brown fox.\n");
  assert.deepEqual(records(), [["", "very ", "alice", "user"]]);
  // Backspace through it and on into the text before it.
  for (let at = 8; at >= 1; at--) type(at, "", 1);
  assert.equal(edited.text(), "Tquick brown fox.\n");
  assert.deepEqual(records(), [["he ", "", "alice", "user"]]);
  type(1, "HE ");
  assert.deepEqual(records(), [["he ", "HE ", "alice", "user"]]);
  // Back to what it was: nothing is suggested.
  type(1, "he ", 3);
  assert.deepEqual(records(), []);
  assert.equal(ytext.toString(), "The quick brown fox.\n");
});

test("editing suggested text changes that suggestion, whoever made it, and it stays theirs", () => {
  const { ytext, annotations, add, open } = setup("The cat sat down.\n");
  add(4, 7, "dog", bob, "bob");
  add(8, 11, "slept", aliceAi, "ai");
  const { edited, type } = open();
  assert.equal(edited.text(), "The dog slept down.\n");
  type(5, "0", 1);
  type(13, "!");
  assert.equal(edited.text(), "The d0g slept! down.\n");
  assert.deepEqual([getSuggestion(annotations, "bob")?.replacement, getSuggestion(annotations, "bob")?.createdBy], ["d0g", "bob"]);
  assert.equal(getSuggestion(annotations, "ai")?.replacement, "slept!", "text typed at the end of what AI proposed for you continues it");
  assert.equal(listSuggestions(annotations).length, 2);
  assert.equal(ytext.toString(), "The cat sat down.\n");
});

test("typing beside someone else's insertion is a suggestion of its own", () => {
  const { annotations, add, open } = setup("one two\n");
  add(3, 3, " and", bob, "bob");
  const { edited, type } = open();
  type(7, " a");
  assert.equal(edited.text(), "one and a two\n");
  type(3, ",");
  assert.equal(edited.text(), "one, and a two\n");
  assert.equal(getSuggestion(annotations, "bob")?.replacement, " and");
});

test("replacing a passage hides the suggestions of others inside it, and undo brings them back", () => {
  const { annotations, add, open } = setup("alpha beta gamma delta\n");
  add(6, 10, "BETA", bob, "bob");
  const { edited, type } = open();
  type(2, "x", 14);
  assert.equal(edited.text(), "alx delta\n");
  assert.equal(getSuggestion(annotations, "bob")?.replacement, "BETA", "Bob's suggestion is not touched");
  edited.undo();
  assert.equal(edited.text(), "alpha BETA gamma delta\n");
  assert.deepEqual(listSuggestions(annotations).map((record) => record.id), ["bob"]);
  edited.redo();
  assert.equal(edited.text(), "alx delta\n");
});

test("a commenter's edit of someone else's suggested text is a suggestion of their own over it", async () => {
  const { annotations, add, open, records } = setup("one two\n", { editor: false });
  add(4, 7, "TWO", bob, "bob");
  const { edited, type } = open();
  type(5, "x");
  type(6, "y");
  await tick();
  assert.equal(edited.text(), "one TxyWO\n");
  type(0, "Say: ");
  await tick();
  assert.equal(edited.text(), "Say: one TxyWO\n");
  assert.equal(getSuggestion(annotations, "bob")?.replacement, "TWO", "Bob's stays as it was");
  assert.deepEqual(records().filter((record) => record[2] === "alice").map((record) => record[1]).sort(), [" TxyWO", "Say: "]);
});

test("what may be edited follows a role that changed since the text was read, and text that cannot be recorded is handed back", async () => {
  const { annotations, state, add, open } = setup("one two\n");
  add(4, 7, "TWO", bob, "bob");
  const { edited, type } = open();
  assert.equal(edited.text(), "one TWO\n");
  state.editor = false;
  type(5, "x");
  assert.equal(getSuggestion(annotations, "bob")?.replacement, "TWO", "no longer an editor: Bob's suggestion is not theirs to change");
  assert.deepEqual(state.refused, []);
  state.reads = true;
  type(0, "Lost words");
  await tick();
  assert.deepEqual(state.refused, ["Lost words"]);
  assert.equal(edited.text(), "one TxWO\n");
});

test("two people typing in one suggestion at the same moment both keep what they typed", async () => {
  const docs = [new Y.Doc(), new Y.Doc()];
  const text = new Y.Doc().getText("source");
  text.insert(0, "one two\n");
  createSuggestion(docs[0], { ytext: text, start: 4, end: 7, replacement: "the second", actor: bob, id: "bob" });
  Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]));
  const write = (doc: Y.Doc, replacement: string) => { const map = suggestionsMap(doc); map.set("bob", { ...map.get("bob")!, replacement }); };
  const stops = docs.map((doc) => mergeConcurrentEdits(suggestionsMap(doc), (_id, _theirs, merged) => write(doc, merged)));
  const sync = async () => {
    for (let round = 0; round < 3; round++) {
      const updates = docs.map((doc) => Y.encodeStateAsUpdate(doc));
      Y.applyUpdate(docs[0], updates[1]);
      Y.applyUpdate(docs[1], updates[0]);
      await tick();
    }
  };
  for (const text of ["the 2second", "the 22second"]) write(docs[0], text);
  for (const text of ["the second!", "the second!!"]) write(docs[1], text);
  await sync();
  assert.deepEqual(docs.map((doc) => getSuggestion(doc, "bob")?.replacement), ["the 22second!!", "the 22second!!"]);
  // Edits made one after the other replace each other as usual.
  write(docs[1], "short");
  await sync();
  assert.deepEqual(docs.map((doc) => getSuggestion(doc, "bob")?.replacement), ["short", "short"]);
  for (const stop of stops) stop();
});

test("with Suggesting off, typing edits the shared text and suggestions keep their place", async () => {
  const { ytext, annotations, add, open } = setup("one two three\n", { suggesting: false });
  add(3, 3, " and a half", bob, "ins");
  add(4, 7, "TWO", bob, "rep");
  const { edited, type } = open();
  assert.equal(edited.text(), "one and a half TWO three\n");
  type(14, ",");
  type(3, "!");
  assert.equal(edited.text(), "one! and a half, TWO three\n");
  assert.equal(ytext.toString(), "one!, two three\n");
  for (const id of ["ins", "rep"]) assert.equal(resolveSuggestion(ytext, getSuggestion(annotations, id)!).isStale, false);
  edited.undo();
  assert.equal(ytext.toString(), "one two three\n");
  assert.equal(edited.text(), "one and a half TWO three\n");
});

test("changes of the shared document reach the edited file, also between two edits", async () => {
  const { ytext, add, open } = setup("one two three\n");
  const { edited, type } = open();
  ytext.insert(0, "Bob: ");
  // Typed before the change was shown.
  type(3, "X");
  await tick();
  assert.equal(edited.text(), "Bob: oneX two three\n");
  add(9, 12, "2", bob, "bob");
  await tick();
  assert.equal(edited.text(), "Bob: oneX 2 three\n");
});

test("AI results and Suggest edit in the edited file are suggestions, also with Suggesting off", async () => {
  const { ytext, annotations, add, open } = setup("one two three\n", { suggesting: false });
  add(0, 3, "ONE", bob, "bob");
  const { edited } = open();
  const snapshot = edited.text();
  const result = edited.suggestEdits(snapshot, [{ start: 4, end: 7, before: "two", after: "2" }, { start: 8, end: 13, before: "three", after: "3" }], { actor: { ...aliceAi, runId: "run-1" }, title: "Rewrite" });
  assert.equal(edited.text(), "ONE 2 3\n");
  assert.equal(ytext.toString(), "one two three\n");
  assert.equal(result.ids.length, 2);
  const made = result.ids.map((id) => getSuggestion(annotations, id)!);
  assert.deepEqual(made.map((record) => [record.actor.kind, record.title, record.groupId]), [["ai", "Rewrite", "run-1"], ["ai", "Rewrite", "run-1"]]);
  edited.undo();
  assert.equal(edited.text(), snapshot);
  const stale = edited.suggestEdits("gone text", [{ start: 0, end: 4, before: "gone", after: "x" }], null);
  assert.deepEqual([stale.ids.length, stale.conflicted.length], [0, 1]);
});

test("offsets go both ways between the shared text and the edited file", () => {
  const { add, open } = setup("one two three\n");
  add(4, 7, "second", bob);
  add(8, 8, "very ", bob);
  const { edited } = open();
  assert.equal(edited.text(), "one second very three\n");
  assert.deepEqual(edited.fromShared({ start: 8, end: 13 }), { start: 16, end: 21 });
  assert.deepEqual(edited.fromShared({ start: 5, end: 6 }), { start: 4, end: 10 }, "a replaced word counts whole");
  assert.deepEqual(edited.toShared({ start: 16, end: 21 }), { start: 8, end: 13 });
  assert.deepEqual(edited.toShared({ start: 0, end: 6 }), { start: 0, end: 7 });
});

/** Repeatable random numbers. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

test("random edits: the edited file reads as typed, suggesting leaves the shared text alone, and undo goes all the way back", async () => {
  for (let seed = 1; seed <= 1000; seed++) {
    const next = random(seed * 7919);
    const suggesting = next(3) > 0;
    const text = Array.from({ length: 12 + next(20) }, () => "ab \n"[next(4)]).join("");
    const { ytext, annotations, add, open } = setup(text, { suggesting });
    let position = 0;
    for (let count = next(6); count > 0 && position <= text.length; count--) {
      const start = Math.min(text.length, position + next(4)), end = Math.min(text.length, start + next(4));
      const replacement = "XYZ".slice(0, next(4));
      if (start < end || replacement) add(start, end, replacement, [bob, alice, aliceAi][next(3)]);
      position = end;
    }
    // A suggestion hidden behind another one can show up when that one goes; the next test covers it.
    if (previewAcceptedText(ytext, annotations).skipped.length) continue;
    const { edited, type } = open();
    const initial = edited.text(), original = JSON.stringify(listSuggestions(annotations));
    const log: string[] = [];
    for (let step = 0; step < 14; step++) {
      const before = edited.text();
      const at = next(before.length + 1), remove = next(3) ? next(Math.min(7, before.length - at + 1)) : 0;
      const insert = remove && next(2) ? "" : "pqr".slice(0, 1 + next(3));
      log.push(JSON.stringify([before, at, remove, insert]));
      type(at, insert, remove);
      const context = `seed ${seed} ${suggesting ? "suggesting" : "direct"} from ${JSON.stringify(text)}\n${log.join("\n")}\n${JSON.stringify(listSuggestions(annotations).map((record) => [record.baseQuote, record.replacement, record.createdBy]))}`;
      const expected = before.slice(0, at) + insert + before.slice(at + remove);
      assert.equal(previewAcceptedText(ytext, annotations).text, expected, context);
      await null;
      assert.equal(edited.text(), expected, context);
      if (suggesting) assert.equal(ytext.toString(), text, context);
      if (next(3) === 0) edited.stopCapturing();
    }
    const last = edited.text();
    let steps = 0;
    while (edited.canUndo() && steps++ < 50) edited.undo();
    assert.equal(edited.text(), initial, `undo, seed ${seed}\n${log.join("\n")}`);
    assert.equal(ytext.toString(), text, `undo of the shared text, seed ${seed}`);
    assert.deepEqual(listSuggestions(annotations).map((record: SuggestionRecord) => [record.id, record.baseQuote, record.replacement]), (JSON.parse(original) as SuggestionRecord[]).map((record) => [record.id, record.baseQuote, record.replacement]), `undo of the suggestions, seed ${seed}`);
    while (edited.canRedo() && steps-- > -50) edited.redo();
    assert.equal(edited.text(), last, `redo, seed ${seed}`);
  }
});

test("random edits of two people: the edited file ends as the accepted text", async () => {
  for (let seed = 1; seed <= 200; seed++) {
    const next = random(seed * 104729);
    const { ytext, annotations, add, open, state } = setup("one two three four five six\n");
    const { edited, type } = open();
    for (let step = 0; step < 20; step++) {
      const length = ytext.length, start = next(length), end = Math.min(length, start + next(5));
      state.suggesting = next(4) > 0;
      state.editor = next(5) > 0;
      const kind = next(5);
      if (kind === 0) ytext.insert(start, "B");
      else if (kind === 1 && end > start) ytext.delete(start, end - start);
      else if (kind === 2) add(start, end, "bob");
      else { const at = next(edited.ytext.length + 1); type(at, next(2) ? "k" : "", next(Math.min(5, edited.ytext.length - at + 1))); }
      if (next(2)) await null;
    }
    await tick();
    assert.equal(edited.text(), previewAcceptedText(ytext, annotations).text, `seed ${seed}`);
  }
});
