// Phase 3 part A in the editors (jsdom, a real DocHub, no server): overlay
// suggestions from another replica render in CodeMirror and Visual with
// author colours, AI labels and decide buttons by role; a commenter's editor
// is forced into suggest mode; suggest mode holds IME composition until it
// ends; AI Rewrite on a shared tab writes AI-actor suggestions in LaTeX,
// Visual and Source while non-shared tabs keep today's behaviour.

import { dom } from "./support/wire-dom";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Editor } from "@tiptap/core";
import { setLocalUser } from "../../src/lib/collab/awareness";
import { publishAwarenessCursor } from "../../src/lib/collab/bindings/tiptap-cursors";
import { bypassSuggestMode } from "../../src/lib/collab/suggestions/suggest-mode";
import { createSuggestion, listSuggestions, resolveSuggestion, previewAcceptedText } from "../../src/lib/collab/suggestions/model";
import { previewSuggestions } from "../../src/lib/collab/suggestions/codemirror";
import { editorControllerFor, sharedCodeMirrorSource } from "../../src/lib/collab/bindings/react-codemirror";
import { sharedVisualSource } from "../../src/lib/collab/bindings/react-visual";
import { applyTextToShared } from "../../src/lib/collab/client/apply-text";
import { editedTextIn } from "../../src/lib/collab/client/edited-text";
import { suggestionsFor } from "../../src/lib/collab/client/suggestions";
import { suggestAiOnSharedTab } from "../../src/lib/collab/client/suggestions-ai";
import { createMarkdownExtensions } from "../../src/lib/tiptap-markdown";
import { TiptapCollabHistory } from "../../src/lib/collab/bindings/tiptap-history";
import { SUGGESTIONS_CHANNEL, TiptapChanges, tiptapChangesKey } from "../../src/lib/tiptap-changes";
import { latexReviewExtension, reviewHunksField } from "../../src/lib/latex/codemirror/review";
import { runLatexAi } from "../../src/components/libera/latex/latex-ai";
import { TiptapEditorActions } from "../../src/components/libera/tiptap-editor-actions";
import type { LatexEditorHandle } from "../../src/components/libera/latex/latex-editor";
import type { SuggestionRecord } from "../../src/lib/collab/protocol/schema";
import { waitFor } from "./support/host-helpers";
import { englishTranslator } from "../editor/intl";
import { ADA, BOB, flush, mountCodeMirror, recordingApi, sharedTab } from "./support/p3a-harness";

after(() => dom.window.close());

const bobUser = { kind: "user" as const, userId: "bob" };
const bobAi = { kind: "ai" as const, onBehalfOf: "bob", feature: "rewrite" as const };

async function settle(ms = 0) {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

/** Answers `route` and records the requests to it. The editors also load settings when they mount
 * (the LaTeX paste options, the AI model list): those get an empty answer and are not recorded, so
 * a test reads the AI request itself and not whichever fetch happened to come first. */
function stubFetch(route: string, answer: (body: Record<string, unknown>) => unknown) {
  const original = globalThis.fetch;
  const requests: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url !== route) return Response.json({});
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push(body);
    return Response.json(answer(body));
  }) as typeof fetch;
  return { requests, restore: () => { globalThis.fetch = original; } };
}

test("overlays from another replica render in CodeMirror with author colours, AI labels, decide buttons and stale styling", async () => {
  const text = "Hello brave world.\n\nSecond line here.\n";
  const api = recordingApi();
  const tab = await sharedTab({ text, api });
  const remote = tab.harness.replica();
  const mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    await remote.whenAttached();
    setLocalUser(remote.awareness, BOB);
    const brave = text.indexOf("brave");
    createSuggestion(remote.annotations, { ytext: remote.ytext, start: brave, end: brave + 5, replacement: "bold", actor: bobUser, id: "sg-bob-user-1" });
    const second = text.indexOf("Second");
    createSuggestion(remote.annotations, { ytext: remote.ytext, start: second, end: second + 6, replacement: "Next", actor: bobAi, id: "sg-bob-ai-001", groupId: "run-bob-1" });
    createSuggestion(remote.annotations, { ytext: remote.ytext, start: text.length - 1, end: text.length - 1, replacement: " Done.", actor: bobAi, id: "sg-bob-ai-002", groupId: "run-bob-1" });
    const view = mounted.view;
    await waitFor(() => previewSuggestions(view.state).length === 3, 3000, "the collaborator's suggestions in the editor");
    await waitFor(() => [...view.contentDOM.querySelectorAll(".cm-collab-suggestion-label")].some((label) => label.textContent?.startsWith("Bob")), 3000, "Bob's name from presence");
    const labels = [...view.contentDOM.querySelectorAll(".cm-collab-suggestion-label")].map((label) => label.textContent);
    assert.deepEqual(labels, ["Bob", "AI · on behalf of Bob · 2 changes"], "one label per group; AI says on whose behalf");
    const mark = view.contentDOM.querySelector<HTMLElement>('.cm-collab-suggestion-deleted[data-suggestion-id="sg-bob-user-1"]')!;
    assert.match(mark.getAttribute("style") ?? "", /--collab-author: #22aa66/, "the author's colour from presence");
    assert.equal(view.contentDOM.querySelectorAll('button[data-action="accept"]').length, 2, "an editor sees Accept on each group");
    assert.equal(view.state.doc.toString(), text, "previews never change the text");

    // Accept goes to the server decision with the whole group.
    await act(async () => { view.contentDOM.querySelectorAll<HTMLButtonElement>('button[data-action="accept"]')[1].click(); });
    await waitFor(() => api.decisions.length === 1, 2000, "the decision request");
    assert.deepEqual(api.decisions[0].decisions.map((decision) => decision.suggestionId).sort(), ["sg-bob-ai-001", "sg-bob-ai-002"]);

    // A collaborator edits inside the first suggestion: it turns stale, with old and new text.
    remote.ytext.delete(brave + 1, 3);
    remote.ytext.insert(brave + 1, "lu");
    await waitFor(() => view.contentDOM.querySelector('.cm-collab-suggestion-stale[data-suggestion-id="sg-bob-user-1"]') !== null, 3000, "stale styling");
    const stale = view.contentDOM.querySelector<HTMLElement>('.cm-collab-suggestion-stale[data-suggestion-id="sg-bob-user-1"]')!;
    assert.match(stale.title, /Was: "brave"/);
    assert.match(stale.title, /Now: "blue"/);
  } finally {
    mounted.destroy();
    tab.close();
  }
});

test("a commenter sees no decide buttons and is forced into suggest mode: typing makes overlays, content stays untouched", async () => {
  const text = "Shared text here.\n";
  const tab = await sharedTab({ text, role: "commenter" });
  const remote = tab.harness.replica();
  const mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    await remote.whenAttached();
    createSuggestion(remote.annotations, { ytext: remote.ytext, start: 0, end: 6, replacement: "Common", actor: bobUser, id: "sg-bob-user-2" });
    const view = mounted.view;
    await waitFor(() => previewSuggestions(view.state).length === 1, 3000, "the overlay");
    assert.equal(view.contentDOM.querySelectorAll('button[data-action="accept"]').length, 0, "commenters cannot decide");
    assert.equal(view.contentDOM.querySelectorAll('button[data-action="reply"]').length, 1, "but can reply");
    const controls = editorControllerFor(tab.session.replica).getSnapshot();
    assert.deepEqual([controls.suggesting, controls.suggestForced, controls.canSuggest], [true, true, true]);
    assert.equal(view.state.readOnly, false, "input reaches suggest mode");

    await act(async () => {
      view.dispatch({ changes: { from: 12, insert: " and more" }, selection: { anchor: 21 }, userEvent: "input.type" });
    });
    // Toggling off does nothing for a commenter.
    editorControllerFor(tab.session.replica).setSuggesting(false);
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 6, insert: "" }, userEvent: "delete.backward" });
      // Even an explicit bypass cannot reach content on a commenter's tab.
      view.dispatch({ changes: { from: 0, insert: "X" }, annotations: bypassSuggestMode.of(true) });
    });
    await flush(20);
    assert.equal(tab.session.replica.text(), text, "content is untouched");
    assert.equal(tab.harness.hub.getText(), text, "nothing reached the hub's content");
    assert.equal(view.state.doc.toString(), text);
    const mine = listSuggestions(tab.session.replica.annotations, { createdBy: "ada" });
    assert.deepEqual(mine.map((record) => [record.baseQuote, record.replacement, record.actor.kind]).sort(), [["", " and more", "user"], ["Shared", "X", "user"]].sort(), "deleting a word and typing there is one replacement");
    assert.equal(applyTextToShared({ id: "Shared/note.md" }, "Overwritten", { source: "ai", feature: "rewrite" }, { registry: tab.registry }).applied, false, "programmatic writes are refused");
  } finally {
    mounted.destroy();
    tab.close();
  }
});

test("the Suggesting toggle turns an editor's typing into suggestions and back", async () => {
  const tab = await sharedTab({ text: "One two.\n" });
  const mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    const view = mounted.view;
    const controller = editorControllerFor(tab.session.replica);
    assert.deepEqual([controller.getSnapshot().suggesting, controller.getSnapshot().suggestForced, controller.getSnapshot().canSuggest], [false, false, true]);
    controller.setSuggesting(true);
    view.dispatch({ changes: { from: 3, insert: " and a half" }, userEvent: "input.type" });
    await flush(10);
    assert.equal(tab.session.replica.text(), "One two.\n");
    assert.deepEqual(listSuggestions(tab.session.replica.annotations).map((record) => record.replacement), [" and a half"]);
    controller.setSuggesting(false);
    view.dispatch({ changes: { from: 0, insert: "> " }, userEvent: "input.type" });
    assert.equal(tab.session.replica.text(), "> One two.\n", "typing edits content again");
  } finally {
    mounted.destroy();
    tab.close();
  }
});

test("suggest mode holds an IME composition until it ends, moves remote edits over it, then converts it", async () => {
  const text = "Hello world.\n";
  const tab = await sharedTab({ text });
  const remote = tab.harness.replica();
  const mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    await remote.whenAttached();
    const view = mounted.view;
    editorControllerFor(tab.session.replica).setSuggesting(true);
    // The browser composes "日本" at offset 5 in two steps.
    view.dispatch({ changes: { from: 5, insert: "に" }, selection: { anchor: 6 }, userEvent: "input.type.compose.start" });
    view.dispatch({ changes: { from: 5, to: 6, insert: "日本" }, selection: { anchor: 7 }, userEvent: "input.type.compose" });
    await flush(10);
    assert.equal(view.state.doc.toString(), "Hello日本 world.\n", "the composition shows in the editor");
    assert.equal(tab.session.replica.text(), text, "but never reaches the Y.Text");
    assert.equal(listSuggestions(tab.session.replica.annotations).length, 0, "nor a suggestion, while composing");

    // A collaborator types before and after the composition meanwhile.
    remote.ytext.insert(0, "> ");
    remote.ytext.insert(remote.ytext.length - 1, " Bye");
    await waitFor(() => view.state.doc.toString() === "> Hello日本 world. Bye\n", 3000, "remote edits around the held composition");

    view.contentDOM.dispatchEvent(new dom.window.Event("compositionend", { bubbles: true }));
    await waitFor(() => listSuggestions(tab.session.replica.annotations).length === 1, 2000, "the composition converted");
    const record = listSuggestions(tab.session.replica.annotations)[0];
    const resolved = resolveSuggestion(tab.session.replica.ytext, record);
    assert.deepEqual([record.baseQuote, record.replacement, resolved.start], ["", "日本", "> Hello".length]);
    assert.equal(tab.session.replica.text(), "> Hello world. Bye\n", "content holds only the remote edits");
    assert.equal(view.state.doc.toString(), tab.session.replica.text(), "the editor is back in step with the Y.Text");
    await waitFor(() => tab.harness.hub.getText() === "> Hello world. Bye\n", 2000, "the hub agrees");
    assert.equal(view.contentDOM.querySelector(".cm-collab-suggestion-inserted")?.textContent, "日本", "and shows it as a suggestion");

    // Typing after a composition while it is still held converts both together.
    view.dispatch({ changes: { from: 2, insert: "が" }, selection: { anchor: 3 }, userEvent: "input.type.compose.start" });
    view.dispatch({ changes: { from: 3, insert: "!" }, selection: { anchor: 4 }, userEvent: "input.type" });
    await flush(10);
    assert.equal(view.state.doc.toString(), tab.session.replica.text());
    assert.ok(listSuggestions(tab.session.replica.annotations).some((item) => item.replacement === "が!"), JSON.stringify(listSuggestions(tab.session.replica.annotations).map((item) => item.replacement)));
  } finally {
    mounted.destroy();
    tab.close();
  }
});

test("overlays render in Visual on their own preview channel, with author labels and buttons by role", async () => {
  const text = "# Notes\n\nThe quick brown fox.\n\nAnother paragraph.\n";
  for (const role of ["editor", "commenter"] as const) {
    const api = recordingApi();
    const tab = await sharedTab({ text, role, api });
    const remote = tab.harness.replica();
    const editor = new Editor({ extensions: [...createMarkdownExtensions("Shared/note.md"), TiptapCollabHistory, TiptapChanges.configure({ documentPath: "Shared/note.md" })], content: "", contentType: "markdown" });
    const handle = sharedVisualSource(tab.session).attach(editor);
    try {
      await remote.whenAttached();
      setLocalUser(remote.awareness, BOB);
      const quick = text.indexOf("quick");
      createSuggestion(remote.annotations, { ytext: remote.ytext, start: quick, end: quick + 5, replacement: "slow", actor: bobUser, id: "sg-visual-user" });
      const another = text.indexOf("Another");
      createSuggestion(remote.annotations, { ytext: remote.ytext, start: another, end: another + 7, replacement: "One more", actor: bobAi, id: "sg-visual-ai01" });
      // An agentic-review preview on the default channel must survive the overlay's redraws.
      editor.view.dispatch(editor.state.tr.setMeta(tiptapChangesKey, { type: "preview", changes: [] }));
      await waitFor(() => (tiptapChangesKey.getState(editor.state)?.changes ?? []).filter((change) => change.channel === SUGGESTIONS_CHANNEL).length >= 2, 3000, "suggestion previews in Visual");
      await waitFor(() => [...editor.view.dom.querySelectorAll(".libera-change-author")].map((element) => element.textContent).join("|") === "Bob|AI · on behalf of Bob", 3000, "author labels");
      // A commenter is always suggesting, so there the document holds the suggested text.
      assert.equal(editor.getMarkdown().includes("slow"), role === "commenter", "previews do not change the document");
      const buttons = editor.view.dom.querySelectorAll('.libera-change-actions button[data-decision="accept"]').length;
      if (role === "editor") {
        assert.equal(buttons, 2);
        await act(async () => { editor.view.dom.querySelector<HTMLButtonElement>('.libera-change-actions button[data-decision="accept"]')!.click(); });
        await waitFor(() => api.decisions.length === 1, 2000, "the decision request from Visual");
        assert.deepEqual(api.decisions[0].decisions, [{ suggestionId: "sg-visual-user", decision: "accept" }]);
      } else {
        assert.equal(buttons, 0, "a commenter sees the label without Accept and Reject");
      }
    } finally {
      handle.destroy();
      editor.destroy();
      tab.close();
    }
  }
});

test("Visual: a suggestion is edited where it is shown, by its author or an editor", async () => {
  const text = "The quick brown fox.\n\nAnother paragraph.\n";
  const tab = await sharedTab({ text });
  const replica = tab.session.replica;
  const editor = new Editor({ extensions: [...createMarkdownExtensions("Shared/note.md"), TiptapCollabHistory, TiptapChanges.configure({ documentPath: "Shared/note.md" })], content: "", contentType: "markdown" });
  document.body.append(editor.view.dom);
  const handle = sharedVisualSource(tab.session).attach(editor);
  try {
    const quick = text.indexOf("quick"), another = text.indexOf("Another");
    createSuggestion(replica.annotations, { ytext: replica.ytext, start: quick, end: quick + 5, replacement: "slow", actor: { kind: "user", userId: "ada" }, id: "sg-own-visual" });
    createSuggestion(replica.annotations, { ytext: replica.ytext, start: another, end: another + 7, replacement: "One more", actor: bobUser, id: "sg-bob-visual" });
    const editable = () => [...editor.view.dom.querySelectorAll<HTMLElement>(".libera-change-editable")];
    await waitFor(() => editor.view.dom.querySelectorAll(".libera-change-inserted").length === 2, 3000, "both suggestions");
    assert.deepEqual(editable().map((element) => element.textContent), ["slow", "One more"], "an editor may change anyone's");

    editable()[0].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    const field = editor.view.dom.querySelector<HTMLElement>(".libera-change-field")!;
    assert.equal(field.textContent, "slow");
    field.textContent = "slower";
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const own = () => listSuggestions(replica.annotations).find((record) => record.id === "sg-own-visual");
    assert.equal(own()?.replacement, "slower");
    await flush(200);
    assert.ok(field.isConnected, "saving does not close the field");
    field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await waitFor(() => editable()[0]?.textContent === "slower", 3000, "the new text rendered");

    // Someone else's suggestion takes the edit and stays theirs.
    editable()[1].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    const theirs = editor.view.dom.querySelector<HTMLElement>(".libera-change-field")!;
    theirs.textContent = "Yet another";
    theirs.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const bobs = listSuggestions(replica.annotations).find((record) => record.id === "sg-bob-visual");
    assert.deepEqual([bobs?.replacement, bobs?.createdBy], ["Yet another", "bob"]);
    assert.equal(replica.text(), text, "content is untouched");
  } finally {
    handle.destroy();
    editor.destroy();
    tab.close();
  }
});

test("Visual: each drawn piece of a suggestion is edited by itself, and text drawn with it by a suggestion of one's own", async () => {
  const text = "The quick brown fox jumps over the lazy dog.\n\n- one\n- second point\n\nEnd.\n";
  const tab = await sharedTab({ text });
  const { replica } = tab.session;
  const editor = new Editor({ extensions: [...createMarkdownExtensions("Shared/note.md"), TiptapCollabHistory, TiptapChanges.configure({ documentPath: "Shared/note.md" })], content: "", contentType: "markdown" });
  document.body.append(editor.view.dom);
  const handle = sharedVisualSource(tab.session).attach(editor);
  const put = (id: string, find: string, replacement: string, groupId?: string) => createSuggestion(replica.annotations, { ytext: replica.ytext, start: text.indexOf(find), end: text.indexOf(find) + find.length, replacement, actor: bobUser, id, groupId });
  const widget = (shown: string) => [...editor.view.dom.querySelectorAll<HTMLElement>(".libera-change-editable")].find((element) => element.textContent?.trim() === shown);
  const type = async (shown: string, source: string, next: string) => {
    await waitFor(() => !!widget(shown), 3000, `"${shown}" drawn`);
    widget(shown)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    const field = editor.view.dom.querySelector<HTMLElement>(".libera-change-field")!;
    assert.equal(field?.textContent, source);
    field.textContent = next;
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  const all = () => Object.fromEntries(listSuggestions(replica.annotations).map((record) => [record.id.startsWith("sg-bob") ? record.id : "own", [record.createdBy, record.baseQuote, record.replacement]]));
  try {
    put("sg-bob-list", "- second point\n", "- second point, longer\n- three\n");
    put("sg-bob-a", "quick", "really **slow**", "run");
    // Only the middle of a word is the suggestion's: the whole word is drawn as proposed.
    put("sg-bob-b", "az", "on", "run");
    await type(", longer", ", longer", ", much longer");
    await type("three", "three", "3");
    assert.deepEqual(all()["sg-bob-list"], ["bob", "- second point\n", "- second point, much longer\n- 3\n"]);
    await type("really slow", "really **slow**", "really **sluggish**");
    assert.deepEqual(all()["sg-bob-a"], ["bob", "quick", "really **sluggish**"]);
    await type("lony", "lony", "loony");
    assert.deepEqual(all()["sg-bob-b"], ["bob", "az", "oon"]);
    assert.equal(Object.keys(all()).length, 3, "no suggestion of one's own was needed");
    await flush(200); // jsdom cannot find the redrawn element under the pointer, as a browser does
    await type("loony", "loony", "loonies");
    assert.equal(replica.text(), text, "content is untouched");
    assert.equal(previewAcceptedText(replica.ytext, replica.annotations).text, "The really **sluggish** brown fox jumps over the loonies dog.\n\n- one\n- second point, much longer\n- 3\n\nEnd.\n");
    assert.deepEqual(all()["sg-bob-b"][0], "bob");
  } finally {
    handle.destroy();
    editor.destroy();
    tab.close();
  }
});

test("Visual: the comment review leaves a note its reader may not edit read-only", async () => {
  const { useTiptapReview } = await import("../../src/components/libera/use-editor-review");
  const editor = new Editor({ extensions: createMarkdownExtensions("Shared/note.md"), content: "Text", contentType: "markdown", editable: false });
  document.body.append(editor.view.dom);
  const lastValue = { current: "Text" };
  const Probe = () => { useTiptapReview(editor, lastValue, () => "Text", () => {}); return null; };
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Probe)); });
  assert.equal(editor.isEditable, false);
  await act(async () => { root.unmount(); });
  assert.equal(editor.isEditable, false);
  editor.destroy();
});

/** The Suggestions tab's display buttons for a session. */
async function displayButtons(session: Parameters<typeof sharedVisualSource>[0]) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const { SuggestionsPanel } = await import("../../src/components/libera/collab/suggestions");
  await act(async () => root.render(createElement(SuggestionsPanel, { session })));
  const button = (display: string) => host.querySelector<HTMLButtonElement>(`[data-display="${display}"]`)!;
  return {
    button,
    show: (display: "changes" | "edited") => act(async () => { button(display).click(); }),
    async close() { await act(async () => root.unmount()); host.remove(); },
  };
}

test("Source: the edited preview is typed in like any text, by an editor and a commenter, and never changes the shared text while suggesting", async () => {
  const text = "The quick brown fox.\nSecond line.\n";
  for (const role of ["editor", "commenter"] as const) {
    const tab = await sharedTab({ text, role });
    const { replica } = tab.session;
    const remote = tab.harness.replica();
    const buttons = await displayButtons(tab.session);
    let mounted = mountCodeMirror(tab.session, tab.registry);
    try {
      await remote.whenAttached();
      createSuggestion(remote.annotations, { ytext: remote.ytext, start: 4, end: 9, replacement: "slow", actor: bobUser, id: "sg-bob-edit" });
      await waitFor(() => listSuggestions(replica.annotations).length === 1, 3000, "Bob's suggestion");
      mounted.destroy();
      const controls = editorControllerFor(replica);
      if (role === "editor") controls.setSuggesting(true);
      await buttons.show("edited");
      assert.equal(buttons.button("edited").getAttribute("aria-pressed"), "true");
      mounted = mountCodeMirror(tab.session, tab.registry);
      const view = mounted.view;
      assert.equal(view.state.doc.toString(), "The slow brown fox.\nSecond line.\n");
      assert.equal(view.contentDOM.querySelectorAll("[class*=cm-collab-suggestion]").length, 0, "plain text: no originals, authors or buttons");
      assert.deepEqual([view.state.readOnly, controls.getSnapshot().canSuggest, controls.getSnapshot().suggesting], [false, true, true]);

      view.dispatch({ changes: { from: 14, insert: " red" }, selection: { anchor: 18 }, userEvent: "input.type" });
      const mine = () => listSuggestions(replica.annotations).filter((record) => record.createdBy === "ada");
      assert.deepEqual(mine().map((record) => [record.baseQuote, record.replacement]), [["", " red"]]);
      // Inside Bob's word: an editor changes it, a commenter suggests their own over it.
      view.dispatch({ changes: { from: 7, insert: "ooo" }, userEvent: "input.type" });
      await flush();
      const bobs = listSuggestions(replica.annotations).find((record) => record.id === "sg-bob-edit")!;
      assert.deepEqual([bobs.replacement, bobs.createdBy], [role === "editor" ? "sloooow" : "slow", "bob"]);
      const shown = "The sloooow brown red fox.";
      assert.equal(view.state.doc.line(1).text, shown);
      assert.equal(replica.text(), text, "content is untouched");

      // A collaborator's edit arrives in it.
      remote.ytext.insert(remote.ytext.length - 1, " End.");
      await waitFor(() => view.state.doc.line(2).text === "Second line. End.", 3000, "the collaborator's edit");
      assert.equal(view.state.doc.line(1).text, shown);

      // Undo takes back this window's edits only.
      const undo = () => view.contentDOM.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }));
      for (let step = 0; step < 4; step++) undo();
      assert.equal(view.state.doc.toString(), "The slow brown fox.\nSecond line. End.\n");
      assert.deepEqual(mine(), []);

      // Image insertion, review results: they go where the user is typing.
      const shownText = view.state.doc.toString();
      const applied = applyTextToShared({ id: "Shared/note.md" }, shownText.replace("fox", "wolf"), { source: "paste" }, { base: shownText, registry: tab.registry });
      assert.equal(applied.applied, true);
      assert.equal(view.state.doc.line(1).text, "The slow brown wolf.");
      assert.deepEqual(mine().map((record) => [record.baseQuote, record.replacement]), [["fox", "wolf"]]);
      assert.equal(replica.text(), "The quick brown fox.\nSecond line. End.\n");

      mounted.destroy();
      await buttons.show("changes");
      mounted = mountCodeMirror(tab.session, tab.registry);
      await waitFor(() => previewSuggestions(mounted.view.state).length === 2, 3000, "both as changes again");
      assert.equal(mounted.view.state.doc.toString(), replica.text());
    } finally {
      await buttons.close();
      mounted.destroy();
      tab.close();
    }
  }
});

test("Source: AI results in the edited preview are AI suggestions in its offsets, and Suggesting off edits the text itself", async () => {
  const text = "one two three\n";
  const tab = await sharedTab({ text });
  const { replica } = tab.session;
  createSuggestion(replica.annotations, { ytext: replica.ytext, start: 0, end: 3, replacement: "number one", actor: bobUser, id: "sg-bob-first" });
  const buttons = await displayButtons(tab.session);
  await buttons.show("edited");
  const mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    const { view } = mounted, shown = "number one two three\n";
    assert.equal(view.state.doc.toString(), shown);
    const result = suggestAiOnSharedTab(tab.registry, "Shared/note.md", shown, { start: 11, end: 14, before: "two", after: "2" }, "rewrite");
    assert.equal(result?.ok, true);
    assert.equal(view.state.doc.toString(), "number one 2 three\n");
    const ai = listSuggestions(replica.annotations).find((record) => record.actor.kind === "ai")!;
    assert.deepEqual([ai.baseQuote, ai.replacement, ai.createdBy], ["two", "2", "ada"]);

    view.dispatch({ changes: { from: 18, insert: " four" }, userEvent: "input.type" });
    assert.equal(replica.text(), "one two three four\n");
    assert.equal(listSuggestions(replica.annotations).length, 2);
    assert.equal(view.state.doc.toString(), "number one 2 three four\n");
  } finally {
    await buttons.close();
    mounted.destroy();
    tab.close();
  }
});

test("Source: emptying someone else's insertion in the edited preview rejects it, and a comment there is anchored in the shared text", async () => {
  const text = "one two three\n";
  const api = recordingApi();
  const tab = await sharedTab({ text, api });
  const { replica } = tab.session;
  createSuggestion(replica.annotations, { ytext: replica.ytext, start: 3, end: 3, replacement: " and", actor: bobUser, id: "sg-bob-ins" });
  const buttons = await displayButtons(tab.session);
  editorControllerFor(replica).setSuggesting(true);
  await buttons.show("edited");
  const mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    const { view } = mounted;
    assert.equal(view.state.doc.toString(), "one and two three\n");
    const edited = editedTextIn(view)!;
    assert.deepEqual(edited.toShared({ start: 8, end: 11 }), { start: 4, end: 7 });
    assert.equal(suggestionsFor(tab.session).reveal("sg-bob-ins"), true);
    assert.deepEqual([view.state.selection.main.from, view.state.selection.main.to], [3, 7], "the list shows the suggestion's text");

    view.dispatch({ changes: { from: 3, to: 7 }, userEvent: "delete.backward" });
    await waitFor(() => api.decisions.length === 1, 2000, "the rejection");
    assert.deepEqual(api.decisions[0].decisions, [{ suggestionId: "sg-bob-ins", decision: "reject" }]);
    assert.equal(view.state.doc.toString(), text);
    assert.equal(replica.text(), text);
  } finally {
    await buttons.close();
    mounted.destroy();
    tab.close();
  }
});

test("the edited preview says where typing goes and switches Suggesting", async () => {
  for (const role of ["editor", "commenter"] as const) {
    const tab = await sharedTab({ text: "one two\n", role });
    const buttons = await displayButtons(tab.session);
    try {
      const controls = editorControllerFor(tab.session.replica);
      const box = () => document.querySelector<HTMLInputElement>("input[data-suggest-edits]");
      const note = () => document.querySelector(".libera-suggestion-display + [role=status]")?.textContent ?? "";
      assert.equal(box(), null, "only the preview needs it");
      await buttons.show("edited");
      assert.deepEqual([box()?.checked, box()?.disabled], role === "editor" ? [false, false] : [true, true]);
      if (role === "editor") {
        assert.match(note(), /change the document itself/);
        await act(async () => { box()!.click(); });
        assert.equal(controls.getSnapshot().suggesting, true);
      }
      assert.match(note(), /become suggestions/);
    } finally {
      await buttons.close();
      tab.close();
    }
  }
});

test("Visual: the edited preview is typed in like any note, with undo", async () => {
  const text = "The quick brown fox.\n\nAnother paragraph.\n";
  const tab = await sharedTab({ text, role: "commenter" });
  const { replica } = tab.session;
  createSuggestion(replica.annotations, { ytext: replica.ytext, start: 4, end: 9, replacement: "**slow**", actor: { kind: "user", userId: "ada" }, id: "sg-ada-bold" });
  const buttons = await displayButtons(tab.session);
  await buttons.show("edited");
  const editor = new Editor({ extensions: [...createMarkdownExtensions("Shared/note.md"), TiptapCollabHistory, TiptapChanges.configure({ documentPath: "Shared/note.md" })], content: "", contentType: "markdown" });
  document.body.append(editor.view.dom);
  const handle = sharedVisualSource(tab.session).attach(editor);
  try {
    assert.equal(editor.state.doc.textContent, "The slow brown fox.Another paragraph.");
    assert.equal(editor.view.dom.querySelector("strong")?.textContent, "slow");
    assert.equal(editor.isEditable, true, "a commenter may type here: it becomes suggestions");
    editor.commands.insertContentAt(editor.state.doc.child(0).nodeSize - 1, " Again.");
    handle.bridge.flush();
    editor.commands.insertContentAt(9, "er");
    handle.bridge.flush();
    assert.equal(editor.getMarkdown().trim(), "The **slower** brown fox. Again.\n\nAnother paragraph.");
    assert.equal(replica.text(), text, "content is untouched");
    assert.deepEqual(listSuggestions(replica.annotations).map((record) => [record.baseQuote, record.replacement]).sort(), [["", " Again."], ["quick", "**slower**"]]);
    assert.deepEqual(handle.bridge.verify(), []);
    while (editor.can().undo()) editor.commands.undo();
    assert.equal(editor.state.doc.textContent, "The slow brown fox.Another paragraph.");
    assert.deepEqual(listSuggestions(replica.annotations).map((record) => record.replacement), ["**slow**"]);
  } finally {
    await buttons.close();
    handle.destroy();
    editor.destroy();
    tab.close();
  }
});

/** A Visual editor on a shared note, for one test. */
async function visualTab(text: string, run: (context: { tab: Awaited<ReturnType<typeof sharedTab>>; editor: Editor; handle: ReturnType<ReturnType<typeof sharedVisualSource>["attach"]>; controls: ReturnType<typeof editorControllerFor> }) => Promise<void>) {
  const tab = await sharedTab({ text });
  const editor = visualEditor();
  const handle = sharedVisualSource(tab.session).attach(editor);
  try {
    await run({ tab, editor, handle, controls: editorControllerFor(tab.session.replica) });
  } finally {
    handle.destroy();
    editor.destroy();
    tab.close();
  }
}

test("Visual: Undo reaches back over a change of Suggesting, on both sides of it", async () => {
  await visualTab("One two.\n", async ({ tab, editor, handle, controls }) => {
    const { replica } = tab.session;
    editor.view.dispatch(editor.state.tr.insertText("Direct ", 1));
    handle.bridge.flush();
    controls.setSuggesting(true);
    await flush();
    editor.view.dispatch(editor.state.tr.insertText("Suggested ", 1));
    handle.bridge.flush();
    assert.equal(proposals(tab.session).length, 1);
    controls.setSuggesting(false);
    await flush();
    editor.commands.undo();
    assert.equal(replica.text(), "One two.\n", "the direct edit from before");
    assert.equal(proposals(tab.session).length, 1);
    controls.setSuggesting(true);
    await flush();
    editor.commands.undo();
    assert.deepEqual(proposals(tab.session), [], "the suggestion from before");
    editor.view.dispatch(editor.state.tr.insertText("Again ", 1));
    handle.bridge.flush();
    assert.deepEqual(proposals(tab.session), [["ada", "", "Again "]], "and typing goes on being suggested");
  });
});

test("Visual: an insertion begun while suggesting stays a suggestion when it ends after the toggle", async () => {
  await visualTab("One two.\n", async ({ tab, editor, handle, controls }) => {
    controls.setSuggesting(true);
    await flush();
    const insert = handle.later();
    controls.setSuggesting(false);
    await flush();
    const moves: boolean[] = [];
    insert((moved) => { moves.push(moved); editor.view.dispatch(editor.state.tr.insertText("Late ", 1)); });
    assert.deepEqual(moves, [true]);
    assert.equal(tab.session.replica.text(), "One two.\n");
    assert.deepEqual(proposals(tab.session), [["ada", "", "Late "]]);
    assert.equal(editor.state.doc.textContent, "One two.", "and the note shows its own text again");
    // Begun with Suggesting off, it is an ordinary edit.
    handle.later()((moved) => { moves.push(moved); editor.view.dispatch(editor.state.tr.insertText("Now ", 1)); });
    assert.deepEqual(moves, [true, false]);
    assert.equal(tab.session.replica.text(), "Now One two.\n");
  });
});

test("Visual: bold is one decision, and a split paragraph and a deleted note are drawn", async () => {
  await visualTab("One two three.\n", async ({ tab, editor, handle, controls }) => {
    const records = () => listSuggestions(tab.session.replica.annotations, { status: "pending" });
    controls.setSuggesting(true);
    await flush();
    editor.chain().setTextSelection({ from: 5, to: 8 }).toggleBold().run();
    handle.bridge.flush();
    assert.equal(handle.text(), "One **two** three.\n");
    assert.equal(new Set(records().map((record) => record.groupId ?? record.id)).size, 1, "both markers together");
    editor.commands.undo();
    assert.deepEqual(records(), []);

    editor.chain().setTextSelection(8).splitBlock().run();
    handle.bridge.flush();
    await waitFor(() => editor.view.dom.querySelectorAll('button[data-decision="accept"]').length === 1, 3000, "the split paragraph marked");
    editor.commands.undo();
    assert.deepEqual(records(), []);

    editor.commands.clearContent(true);
    handle.bridge.flush();
    await waitFor(() => drawn(editor, "deleted").join().includes("One two three."), 3000, "the deleted note drawn");
    assert.equal(tab.session.replica.text(), "One two three.\n");
  });
});

function visualEditor() {
  const editor = new Editor({ extensions: [...createMarkdownExtensions("Shared/note.md"), TiptapCollabHistory, TiptapChanges.configure({ documentPath: "Shared/note.md" })], content: "", contentType: "markdown" });
  document.body.append(editor.view.dom);
  return editor;
}
const drawn = (editor: Editor, kind: "inserted" | "deleted") => [...editor.view.dom.querySelectorAll<HTMLElement>(`.libera-change-${kind}, .libera-change-${kind}-block`)].map((element) => element.textContent);
const shownChanges = (editor: Editor) => (tiptapChangesKey.getState(editor.state)?.changes ?? []).filter((change) => change.channel === SUGGESTIONS_CHANNEL);
const proposals = (session: { replica: { annotations: Parameters<typeof listSuggestions>[0] } }) => listSuggestions(session.replica.annotations, { status: "pending" }).map((record) => [record.createdBy, record.baseQuote, record.replacement]);

test("Visual: Suggesting turns typing in the note into marked suggestions, and back, without losing the caret", async () => {
  const text = "The quick brown fox.\n\nAnother paragraph.\n\nLast one.\n";
  const api = recordingApi();
  const tab = await sharedTab({ text, api });
  const { replica } = tab.session;
  const controls = editorControllerFor(replica);
  const editor = visualEditor();
  const handle = sharedVisualSource(tab.session).attach(editor);
  try {
    createSuggestion(replica.annotations, { ytext: replica.ytext, start: 4, end: 9, replacement: "slow", actor: bobUser, id: "sg-bob-slow" });
    assert.deepEqual([controls.getSnapshot().canSuggest, controls.getSnapshot().suggesting], [true, false], "the toggle is offered in Visual");
    await waitFor(() => shownChanges(editor).length === 1, 3000, "the preview");
    const paragraph = editor.state.doc.child(0).nodeSize;
    editor.commands.setTextSelection(paragraph + 8);
    controls.setSuggesting(true);
    await flush();
    assert.equal(editor.state.doc.textContent, "The slow brown fox.Another paragraph.Last one.", "suggested text is text of the document");
    assert.equal(editor.state.doc.textBetween(editor.state.selection.head, editor.state.selection.head + 9), " paragrap", "the caret is where it was");
    assert.deepEqual([drawn(editor, "inserted"), drawn(editor, "deleted")], [["slow"], ["quick"]], "marked at once, the original beside it");
    assert.equal(controls.display, "changes");
    assert.equal(controls.shown, editedTextIn(editor));

    // Typed text joins the marks as it is typed, and is one suggestion.
    const end = editor.state.doc.child(0).nodeSize - 1;
    for (const [index, character] of [..." Again"].entries()) editor.view.dispatch(editor.state.tr.insertText(character, end + index));
    handle.bridge.flush();
    await waitFor(() => drawn(editor, "inserted").includes(" Again"), 3000, "the typed text marked");
    editor.view.dispatch(editor.state.tr.insertText("!", end + 6));
    assert.ok(drawn(editor, "inserted").includes(" Again!"), "marked before the next redraw");
    handle.bridge.flush();
    // Suggested text of someone else is edited like the rest and stays theirs.
    editor.view.dispatch(editor.state.tr.insertText("o", 8));
    handle.bridge.flush();
    // A deleted word is struck through beside the place it had.
    const last = editor.state.doc.textContent.length - "one.".length;
    assert.ok(last > 0);
    const from = editor.state.doc.content.size - 1 - "one.".length;
    editor.view.dispatch(editor.state.tr.delete(from - 1, from + 3));
    handle.bridge.flush();
    await waitFor(() => drawn(editor, "deleted").some((value) => value?.includes("one")), 3000, "the deleted word");
    assert.deepEqual(proposals(tab.session), [["bob", "quick", "sloow"], ["ada", "", " Again!"], ["ada", " one", ""]]);
    assert.equal(replica.text(), text, "the shared text is untouched");
    assert.deepEqual(handle.bridge.verify(), []);

    // Decisions go to the server as whole suggestions; the document is not changed here.
    const before = editor.getMarkdown();
    await act(async () => { editor.view.dom.querySelector<HTMLButtonElement>('.libera-change-actions button[data-decision="reject"]')!.click(); });
    await waitFor(() => api.decisions.length === 1, 2000, "the decision");
    assert.deepEqual(api.decisions[0].decisions, [{ suggestionId: "sg-bob-slow", decision: "reject" }]);
    assert.equal(editor.getMarkdown(), before);

    // Undo takes back suggestions, never what the note says.
    editor.commands.undo();
    assert.equal(proposals(tab.session).some(([, quote]) => quote === " one"), false);

    controls.setSuggesting(false);
    await flush();
    assert.equal(editor.state.doc.textContent, "The quick brown fox.Another paragraph.Last one.");
    assert.equal(controls.shown, null);
    assert.ok(shownChanges(editor).every((change) => change.mode === "preview"));
    editor.view.dispatch(editor.state.tr.insertText("Now ", 1));
    handle.bridge.flush();
    assert.ok(replica.text().startsWith("Now The quick"), "with Suggesting off, typing edits the note");
  } finally {
    handle.destroy();
    editor.destroy();
    tab.close();
  }
});

test("Visual: a commenter types suggestions, whole paragraphs included, and others' cursors stay in place", async () => {
  const text = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n";
  const tab = await sharedTab({ text, role: "commenter" });
  const remote = tab.harness.replica();
  const { replica } = tab.session;
  const editor = visualEditor();
  const handle = sharedVisualSource(tab.session).attach(editor);
  try {
    await remote.whenAttached();
    assert.equal(editor.isEditable, true);
    assert.deepEqual([editorControllerFor(replica).getSnapshot().suggestForced, editorControllerFor(replica).getSnapshot().canSuggest], [true, true]);
    // A new paragraph after the first, and the second one deleted.
    const first = editor.state.doc.child(0).nodeSize;
    editor.view.dispatch(editor.state.tr.insert(first, editor.schema.nodes.paragraph.create(null, editor.schema.text("Brand new."))));
    handle.bridge.flush();
    await waitFor(() => drawn(editor, "inserted").join() === "Brand new.", 3000, "the new paragraph marked");
    assert.deepEqual(drawn(editor, "deleted"), [], "nothing was taken away");
    const second = first + editor.state.doc.child(1).nodeSize;
    editor.view.dispatch(editor.state.tr.delete(second, second + editor.state.doc.child(2).nodeSize));
    handle.bridge.flush();
    await waitFor(() => drawn(editor, "deleted").join() === "Second paragraph.", 3000, "the deleted paragraph drawn");
    assert.equal(editor.view.dom.querySelectorAll('button[data-decision="accept"]').length, 0, "a commenter does not decide");
    assert.equal(replica.text(), text);
    assert.equal(previewAcceptedText(replica.ytext, replica.annotations).text.replace(/\n+/g, "|"), "First paragraph.|Brand new.|Third paragraph.|");

    // A collaborator's caret, in the shared text, is drawn at the same words here.
    setLocalUser(remote.awareness, BOB);
    publishAwarenessCursor(remote.awareness, remote.ytext, text.indexOf("Third"), text.indexOf("Third"));
    await waitFor(() => !!editor.view.dom.querySelector(".libera-collab-caret"), 3000, "the caret");
    assert.equal(editor.view.dom.querySelector(".libera-collab-caret")!.parentElement!.textContent, "Third paragraph.");
    // A collaborator's edit comes in around the suggestions.
    remote.ytext.insert(text.indexOf("Third"), "The ");
    await waitFor(() => editor.state.doc.textContent.endsWith("The Third paragraph."), 3000, "the remote edit");
  } finally {
    handle.destroy();
    editor.destroy();
    tab.close();
  }
});

test("a plain text file has the same Suggesting toggle, in-place editing and edited preview", async () => {
  const text = "alpha = 1\nbeta = 2\n";
  const tab = await sharedTab({ text, kind: "text", path: "Shared/data.txt" });
  const { replica } = tab.session;
  const controls = editorControllerFor(replica);
  let mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    assert.equal(controls.getSnapshot().canSuggest, true);
    controls.setSuggesting(true);
    await act(async () => { mounted.view.dispatch({ changes: { from: 8, to: 9, insert: "10" }, userEvent: "input.type" }); });
    assert.deepEqual(proposals(tab.session), [["ada", "1", "10"]]);
    await act(async () => { mounted.destroy(); controls.setDisplay("edited"); mounted = mountCodeMirror(tab.session, tab.registry); });
    assert.equal(mounted.view.state.doc.toString(), "alpha = 10\nbeta = 2\n");
    await act(async () => { mounted.view.dispatch({ changes: { from: 10, insert: "0" }, userEvent: "input.type" }); });
    assert.deepEqual(proposals(tab.session), [["ada", "1", "100"]]);
    assert.equal(replica.text(), text);
  } finally {
    mounted.destroy();
    tab.close();
  }
});

const latexProps = {
  documentPath: "Thesis/main.tex", fileName: "main.tex", value: "",
  fontFamily: "monospace", fontSizePx: 14, lineHeight: 1.6, diagnostics: [], project: { labels: [], bibEntries: [], files: [] },
  onChange: () => {}, onEdit: () => {}, onCompile: () => {}, onForwardSync: () => {}, onAiError: () => {}, onAddSnippet: () => {},
  onViewStateChange: () => {}, onRegisterDraft: () => () => {},
};

test("AI Rewrite in LaTeX on a shared tab creates an AI suggestion, and on a regular tab still applies its hunks", async () => {
  const source = "\\section{Intro}\nThis sentence is rather long-winded.\n";
  const fetchStub = stubFetch("/api/ai-rewrite", () => ({ rewrittenText: "This is short." }));
  const tab = await sharedTab({ text: source, kind: "latex", path: "Thesis/main.tex" });
  const { LatexEditor } = await import("../../src/components/libera/latex/latex-editor");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const editorRef = { current: null as LatexEditorHandle | null };
  try {
    await act(async () => root.render(createElement(StrictMode, null, createElement(LatexEditor, { ...latexProps, editorRef, collab: sharedCodeMirrorSource(tab.session, tab.registry) }))));
    await settle(20);
    const view = editorRef.current!.view;
    const from = source.indexOf("This"), to = source.indexOf(".\n") + 1;
    const errors: string[] = [];
    await act(async () => { await runLatexAi(view, "rewrite", { from, to }, "Shorter", (message) => { if (message) errors.push(message); }, undefined, englishTranslator("latex.latexAi")); });
    assert.deepEqual(errors, []);
    assert.deepEqual(fetchStub.requests.map((request) => request.text), ["This sentence is rather long-winded."], "one rewrite request, for the selection");
    assert.equal(view.state.doc.toString(), source, "the text is unchanged until someone accepts");
    assert.equal(tab.session.replica.text(), source);
    assert.equal(view.state.field(reviewHunksField).length, 0, "no applied hunks");
    const [record] = listSuggestions(tab.session.replica.annotations);
    assert.deepEqual([record.actor.kind, (record.actor as { onBehalfOf?: string }).onBehalfOf, (record.actor as { feature?: string }).feature, record.baseQuote, record.replacement, record.status],
      ["ai", "ada", "rewrite", "This sentence is rather long-winded.", "This is short.", "pending"]);
    await waitFor(() => view.contentDOM.querySelector(".cm-collab-suggestion-label")?.textContent === "AI · on behalf of Ada", 3000, "the AI suggestion inline");
    assert.ok(view.contentDOM.querySelector('button[data-action="accept"]'), "with Accept for an editor");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    tab.close();
  }

  // The same action on a regular (non-shared) tab: applied hunks, as before.
  const plain = new EditorView({ state: EditorState.create({ doc: source, extensions: [latexReviewExtension()] }), parent: document.body });
  try {
    await runLatexAi(plain, "rewrite", { from: source.indexOf("This"), to: source.indexOf(".\n") + 1 }, "Shorter", () => {}, undefined, englishTranslator("latex.latexAi"));
    assert.equal(plain.state.doc.toString(), "\\section{Intro}\nThis is short.\n", "the result is applied");
    assert.ok(plain.state.field(reviewHunksField).length > 0, "as tracked hunks to accept or reject");
  } finally {
    plain.destroy();
    fetchStub.restore();
  }
});

async function typeInto(input: HTMLTextAreaElement, value: string) {
  await act(async () => { input.blur(); input.focus(); });
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.setSelectionRange(value.length, value.length);
    const event = new dom.window.Event("propertychange", { bubbles: true });
    Object.defineProperty(event, "propertyName", { value: "value" });
    input.dispatchEvent(event);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}

async function openContextMenu(editor: Editor, from: number, to: number) {
  await act(async () => {
    editor.commands.setTextSelection({ from, to });
    editor.view.dom.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
}

test("AI Rewrite and Suggest edit in Visual on a shared tab create overlay suggestions; a regular tab keeps the tracked rewrite", async () => {
  const text = "First paragraph.\n\nRewrite this part please.\n";
  const fetchStub = stubFetch("/api/ai-rewrite", () => ({ rewrittenText: "Rewritten **nicely**." }));
  const tab = await sharedTab({ text });
  const editor = new Editor({ extensions: [...createMarkdownExtensions("Shared/note.md"), TiptapCollabHistory, TiptapChanges.configure({ documentPath: "Shared/note.md" })], content: "", contentType: "markdown" });
  document.body.append(editor.view.dom);
  const handle = sharedVisualSource(tab.session).attach(editor);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const errors: string[] = [];
  try {
    await act(async () => root.render(createElement(TiptapEditorActions, { editor, documentPath: "Shared/note.md", onError: (message: string) => { if (message) errors.push(message); }, shared: () => handle.suggestions })));
    // Select "Rewrite this part please." (the second paragraph).
    let start = 0, end = 0;
    editor.state.doc.descendants((node, pos) => { if (node.isText && node.text?.startsWith("Rewrite")) { start = pos; end = pos + node.text.length; } });
    await openContextMenu(editor, start, end);
    await typeInto(document.querySelector<HTMLTextAreaElement>("#visual-ai-rewrite")!, "Nicer");
    await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Rewrite selected text"]')!.click(); });
    await waitFor(() => listSuggestions(tab.session.replica.annotations).length === 1, 3000, "the AI suggestion");
    assert.deepEqual(errors, []);
    assert.deepEqual(fetchStub.requests.map((request) => request.text), ["Rewrite this part please."], "the AI sees the source text it will replace");
    const [ai] = listSuggestions(tab.session.replica.annotations);
    assert.deepEqual([ai.actor.kind, (ai.actor as { feature?: string }).feature, ai.baseQuote, ai.replacement], ["ai", "rewrite", "Rewrite this part please.", "Rewritten **nicely**."]);
    assert.equal(tab.session.replica.text(), text, "the document is unchanged until accepted");
    await waitFor(() => (tiptapChangesKey.getState(editor.state)?.changes ?? []).some((change) => change.channel === SUGGESTIONS_CHANNEL && change.author?.kind === "ai"), 3000, "the tracked-change preview, backed by the overlay");
    assert.ok(!editor.getMarkdown().includes("nicely"));

    // Suggest edit: a replacement for the selection, by the user.
    editor.state.doc.descendants((node, pos) => { if (node.isText && node.text?.startsWith("First")) { start = pos; end = pos + 5; } });
    await openContextMenu(editor, start, end);
    const prompt = document.querySelector<HTMLTextAreaElement>("#visual-suggest-edit")!;
    assert.equal(prompt.value, "First", "starts from the selected source text");
    await typeInto(prompt, "Opening");
    await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Suggest this replacement"]')!.click(); });
    const user = listSuggestions(tab.session.replica.annotations).find((record) => record.actor.kind === "user");
    assert.deepEqual([user?.baseQuote, user?.replacement, user?.createdBy], ["First", "Opening", "ada"]);
    assert.equal(tab.session.replica.text(), text);
  } finally {
    await act(async () => root.unmount());
    handle.destroy();
    editor.destroy();
    host.remove();
    tab.close();
  }

  // A regular tab: the rewrite is applied as tracked changes, as before.
  const plain = new Editor({ extensions: [...createMarkdownExtensions("Notes/a.md"), TiptapChanges.configure({ documentPath: "Notes/a.md" })], content: text, contentType: "markdown" });
  document.body.append(plain.view.dom);
  const plainHost = document.createElement("div");
  document.body.append(plainHost);
  const plainRoot = createRoot(plainHost);
  try {
    await act(async () => plainRoot.render(createElement(TiptapEditorActions, { editor: plain, documentPath: "Notes/a.md", onError: () => {} })));
    let start = 0, end = 0;
    plain.state.doc.descendants((node, pos) => { if (node.isText && node.text?.startsWith("Rewrite")) { start = pos; end = pos + node.text.length; } });
    await openContextMenu(plain, start, end);
    assert.equal(document.querySelector("#visual-suggest-edit"), null, "no Suggest edit outside shared notes");
    await typeInto(document.querySelector<HTMLTextAreaElement>("#visual-ai-rewrite")!, "Nicer");
    await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Rewrite selected text"]')!.click(); });
    await waitFor(() => plain.getMarkdown().includes("nicely"), 3000, "the applied rewrite");
    assert.ok((tiptapChangesKey.getState(plain.state)?.changes ?? []).some((change) => change.mode === "applied" && change.source === "rewrite"), "as an applied tracked change");
  } finally {
    await act(async () => plainRoot.unmount());
    plain.destroy();
    plainHost.remove();
    fetchStub.restore();
  }
});

test("Source-mode AI on a shared tab maps the result from the text the AI saw (hard case 7); regular tabs are left alone", async () => {
  const text = "Alpha beta gamma.\n\nDelta epsilon.\n";
  const tab = await sharedTab({ text });
  const mounted = mountCodeMirror(tab.session, tab.registry);
  try {
    const base = tab.session.replica.text();
    // While the AI was thinking, a collaborator edited before the passage and inside another one.
    tab.session.replica.ytext.insert(0, "Intro. ");
    const result = suggestAiOnSharedTab(tab.registry, "Shared/note.md", base, { start: 6, end: 10, before: "beta", after: "BETA" }, "rewrite");
    assert.ok(result?.ok && result.matched === 1 && result.conflicted === 0, JSON.stringify(result));
    const record = listSuggestions(tab.session.replica.annotations)[0] as SuggestionRecord;
    const resolved = resolveSuggestion(tab.session.replica.ytext, record);
    assert.deepEqual([resolved.start, resolved.currentText, record.replacement, record.actor.kind], ["Intro. Alpha ".length, "beta", "BETA", "ai"]);
    assert.equal(tab.session.replica.text(), "Intro. Alpha beta gamma.\n\nDelta epsilon.\n", "the text keeps only the human edit");

    const baseTwo = tab.session.replica.text();
    tab.session.replica.ytext.delete(baseTwo.indexOf("epsilon"), 7);
    tab.session.replica.ytext.insert(baseTwo.indexOf("epsilon"), "zeta");
    const conflicted = suggestAiOnSharedTab(tab.registry, "Shared/note.md", baseTwo, { start: baseTwo.indexOf("epsilon"), end: baseTwo.indexOf("epsilon") + 7, before: "epsilon", after: "EPSILON" }, "format");
    assert.ok(conflicted?.ok && conflicted.conflicted === 1, "a passage that changed meanwhile becomes a conflicted (stale) suggestion");
    await waitFor(() => previewSuggestions(mounted.view.state).length === 2, 3000, "both in the editor");
    assert.equal(suggestionsFor(tab.session).getSnapshot().groups.filter((group) => group.state === "stale").length, 1);

    assert.equal(suggestAiOnSharedTab(tab.registry, "Other/plain.md", "x", { start: 0, end: 1, before: "x", after: "y" }, "rewrite"), null, "a regular tab takes its own path");
  } finally {
    mounted.destroy();
    tab.close();
  }
});

test("the Suggestions panel lists, filters, groups, steps with the keyboard and offers author-only actions", async () => {
  const text = "One. Two. Three. Four.\n";
  const api = recordingApi();
  const tab = await sharedTab({ text, api });
  const remote = tab.harness.replica();
  const { SuggestionsPanel } = await import("../../src/components/libera/collab/suggestions");
  const mounted = mountCodeMirror(tab.session, tab.registry);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await remote.whenAttached();
    setLocalUser(remote.awareness, BOB);
    const controller = suggestionsFor(tab.session);
    // Mine (Ada), Bob's, and a linked pair from AI acting for Bob.
    controller.suggest(0, 4, "Uno.");
    createSuggestion(remote.annotations, { ytext: remote.ytext, start: 5, end: 9, replacement: "Dos.", actor: bobUser, id: "sg-panel-bob-1" });
    createSuggestion(remote.annotations, { ytext: remote.ytext, start: 10, end: 16, replacement: "Tres.", actor: bobAi, id: "sg-panel-ai-01", groupId: "run-panel" });
    createSuggestion(remote.annotations, { ytext: remote.ytext, start: 17, end: 22, replacement: "Cuatro.", actor: bobAi, id: "sg-panel-ai-02", groupId: "run-panel" });
    await waitFor(() => listSuggestions(tab.session.replica.annotations).length === 4, 3000, "the overlay");
    await act(async () => root.render(createElement(SuggestionsPanel, { session: tab.session })));
    await settle(30);
    const cards = () => [...host.querySelectorAll<HTMLElement>("[data-suggestion-group]")];
    await waitFor(() => cards().length === 3, 3000, "three groups");
    assert.deepEqual(cards().map((card) => card.querySelector('[data-testid="suggestion-author"]')?.textContent), ["Ada", "Bob", "AI · on behalf of Bob"]);
    assert.match(cards()[2].textContent ?? "", /2 linked changes/);

    // Withdraw on Ada's own suggestion only; an editor may also edit Bob's, but not a linked pair as one.
    const offers = (action: string) => cards().map((card) => !!card.querySelector(`[data-action="${action}"]`));
    assert.deepEqual(offers("withdraw"), [true, false, false]);
    assert.deepEqual(offers("edit"), [true, true, false]);
    assert.deepEqual(controller.withdraw("sg-panel-bob-1"), [{ ok: false, reason: "not-owner" }], "the model refuses others' suggestions too");
    assert.equal(controller.edit("sg-panel-bob-1", "Two!").ok, true);
    const edited = listSuggestions(tab.session.replica.annotations).find((record) => record.id === "sg-panel-bob-1");
    assert.deepEqual([edited?.replacement, edited?.createdBy], ["Two!", "bob"], "it stays Bob's");

    // Filters: AI only, then Bob (his own and his AI's).
    const chooseAuthor = async (label: string) => {
      await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Filter suggestions"]')!.click(); });
      const item = [...dom.window.document.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Author"] [role="menuitemradio"]')].find((option) => option.textContent?.includes(label))!;
      await act(async () => { item.click(); });
    };
    await chooseAuthor("AI suggestions");
    assert.deepEqual(cards().map((card) => card.dataset.suggestionGroup), ["run-panel"]);
    await chooseAuthor("Bob");
    assert.deepEqual(cards().map((card) => card.dataset.suggestionGroup), ["sg-panel-bob-1", "run-panel"]);
    await chooseAuthor("Everyone");

    // In the desktop app the same filters open as the native menu: radio items under group headings.
    type PopupInput = { items: { id?: string; label?: string; type?: string; checked?: boolean; enabled?: boolean }[] };
    const popups: PopupInput[] = [];
    const desktop = window as unknown as { liberaMenu?: { popup: (input: PopupInput) => Promise<string | null> } };
    desktop.liberaMenu = {
      popup: async (input) => {
        popups.push(input);
        return input.items.find((item) => item.type === "radio" && item.label?.startsWith("AI suggestions"))?.id ?? null;
      },
    };
    try {
      await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Filter suggestions"]')!.click(); });
      assert.equal(dom.window.document.querySelector('[role="menuitemradio"]'), null, "no HTML menu beside the native one");
      const items = popups[0].items;
      assert.deepEqual(items.filter((item) => item.enabled === false).map((item) => item.label), ["Status", "Author"]);
      assert.ok(items.some((item) => item.type === "radio" && item.label?.startsWith("Everyone") && item.checked));
      assert.deepEqual(cards().map((card) => card.dataset.suggestionGroup), ["run-panel"], "the native choice applies");
    } finally {
      delete desktop.liberaMenu;
    }
    await chooseAuthor("Everyone");

    // Keyboard stepping selects and reveals in the editor.
    const list = host.querySelector<HTMLElement>('[role="listbox"]')!;
    const key = async (name: string) => act(async () => { list.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: name, bubbles: true })); });
    await key("ArrowDown");
    await key("ArrowDown");
    assert.equal(host.querySelector('[aria-selected="true"]')?.getAttribute("data-suggestion-group"), "sg-panel-bob-1");
    assert.deepEqual([mounted.view.state.selection.main.from, mounted.view.state.selection.main.to], [5, 9], "the editor shows it");
    await key("k");
    assert.equal(host.querySelector('[aria-selected="true"]')?.getAttribute("data-suggestion-group"), cards()[0].dataset.suggestionGroup);
    await key("ArrowUp");
    assert.equal(host.querySelector('[aria-selected="true"]')?.getAttribute("data-suggestion-group"), "run-panel", "wraps around");

    // Edit my suggestion, then withdraw it.
    await act(async () => { cards()[0].querySelector<HTMLButtonElement>('[data-action="edit"]')!.click(); });
    const box = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit suggestion"]')!;
    await typeInto(box, "Una.");
    await act(async () => { box.form!.requestSubmit(); });
    await settle(10);
    assert.equal(listSuggestions(tab.session.replica.annotations, { createdBy: "ada" })[0].replacement, "Una.");
    await act(async () => { cards()[0].querySelector<HTMLButtonElement>('[data-action="withdraw"]')!.click(); });
    await settle(10);
    assert.equal(listSuggestions(tab.session.replica.annotations, { createdBy: "ada" })[0].status, "withdrawn");

    // Accept all goes out with a checkpoint and every pending suggestion; Reject on one card.
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-action="accept-all"]')!.click(); });
    await waitFor(() => api.decisions.length === 1, 2000, "accept-all");
    assert.equal(api.decisions[0].checkpoint, true);
    assert.deepEqual(api.decisions[0].decisions.map((decision) => decision.suggestionId).sort(), ["sg-panel-ai-01", "sg-panel-ai-02", "sg-panel-bob-1"]);
    await settle(10);
    assert.ok([...host.querySelectorAll("[data-outcome]")].some((element) => element.getAttribute("data-outcome") === "applied"), "outcomes show per suggestion");
    assert.ok(ADA.name);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    mounted.destroy();
    tab.close();
  }
});

for (const role of ["viewer", "commenter"] as const) test(`R21: ${role} attachment recovers a refused local draft before shared mirroring`, async () => {
  const { adoptPendingSharedDraft } = await import("../../src/lib/collab/client/apply-text");
  const { journalTab } = await import("../../src/lib/collab/client/workspace");
  const tab = await sharedTab({ text: "shared text", role });
  const recovered: string[] = [];
  try {
    const result = adoptPendingSharedDraft(tab.session, "unsaved local draft", "original disk text", (text) => recovered.push(text));
    assert.deepEqual(result, { applied: false, reason: "read-only" });
    assert.equal(tab.session.replica.ytext.toString(), "shared text");
    assert.deepEqual(recovered, ["unsaved local draft"]);
    const recovery = { id: "untitled-recovered", untitled: true, draft: recovered[0], saved: "", status: "dirty", file: { path: "recovered.md", notebook: "", fileType: "markdown" as const } };
    assert.equal(journalTab(recovery, (id) => id === tab.session.docId).draft, "unsaved local draft");
  } finally { tab.close(); }
});
