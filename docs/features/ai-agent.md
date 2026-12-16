# AI Agent

The AI panel has two modes, switched at the top of the panel:

- **Chat** talks through the open document and anything you attach, as before.
- **Agent** works on your library itself. It searches, reads the files it needs, and, when allowed, edits them. Its steps appear in the conversation as it works.

The mode is saved with each chat; new chats start in the mode you used last.

## Long documents in Chat

Chat sends the whole open document unless you choose otherwise. To send part of a long Markdown, LaTeX, text or PDF file, drag its card in the message box: right for more pages, left for fewer. The card shows the number of pages while you drag and the file name again when you let go, with a small badge such as **5p** so you can see a budget is set. Esc cancels the drag. With the card's name focused, the arrow keys, Home and End do the same. The budget is kept per file in each conversation.

A page is counted in words: 500 in a text file, the document's average page in a PDF.

- **With quotes.** Passages added with ⌘/Ctrl+Shift+L share the budget evenly, each with a window centered on it. Windows that meet merge, and they grow outward in both directions until the budget is used. A quote that cannot be found in the file does not count.
- **Without quotes.** The budget is centered on what you are viewing.

Follow-ups send only text the model has not seen. A quote inside what already went adds no document text, a quote outside it adds the text around it minus anything already sent, and a larger budget adds the new edges. Scrolling past what was sent makes the card new again; until then it shows as already included. Dragging to all pages after sending part sends the rest.

A document already sent whole cannot be reduced, because it stays in the conversation, so its card does not drag. A file over 500,000 characters cannot go whole: Chat asks you to drag its card. The model is told that it has an excerpt, with `[…]` where text was left out, and to say so if the answer may lie elsewhere. Sent ranges are word positions in the document as it was then, so edits made since shift them slightly. An excerpt from a shared notebook comes from your copy of the text, not the collab host's. The code is in `src/lib/document-excerpt.ts`.

Agent mode needs none of this: **Read** already takes a window (2,000 lines by default, or up to 20 PDF pages per call), and the agent reads the parts it needs.

## Saving conversations

Chat and Agent save history when a message is sent (including an edit or regeneration), and when the response completes, is stopped, or fails. Creating, switching, branching, renaming, or deleting conversations, changing their settings or attachments, and undoing agent changes also save history. Unchanged snapshots are skipped.

Typing in the composer, incoming tokens, tool activity, and token-usage updates stay in memory; there are no periodic history checkpoints. Closing or reloading the app flushes the latest draft and partial response. A crash or forced termination can lose changes since the last save event. Panel size and visibility are saved separately when you resize or toggle the panel.

## Permissions

In Agent mode, the picker next to the switch sets what the agent may change:

| Permission | Reads and searches | Changes |
| --- | --- | --- |
| Read Only | The whole library | Nothing. Proposed changes come back as text. |
| Modify opened files only | The whole library | Text files open in editor tabs. It cannot create files. |
| Modify all files in Notebook/Folder | The whole library | Any text file in the current notebook or linked folder, including new ones. |

Next to the picker, the **Web search** button (a globe) lets the agent look things up on the web (see WebSearch below). It is off by default, remembered like the mode, and sent with each request; the line above the composer says "Web search on" while it is.

Beside it, **Manual review** has you review the agent's changes one by one (see [Manual review](#manual-review)). It works the same way: off by default, remembered, sent with each request, and "Manual review on" in the line above the composer. It is unavailable in Read Only, which changes nothing, and in shared notebooks, where changes are always suggestions.

The current notebook is the one holding the file you are viewing, or the notebook selected in the sidebar. The system prompt and the tools the model receives match the permission: in Read Only the agent has no editing tools at all, and every write is checked again on the server.

Only Markdown, LaTeX and plain-text files can be written. Hidden folders, `_assets` and `_archive` are never written, and paths are resolved through symlinks so nothing outside the notebook can be reached.

## What the agent knows

Each request tells the agent today's date, whether web search is allowed, the current notebook, the notebooks in the library, the file you are viewing, the files open in the editor (and which have unsaved changes), and what it may modify. It receives paths, not contents, and reads what it needs. Selections added with ⌘/Ctrl+Shift+L are sent as text; files attached with `@` are sent by path.

If a notebook has an `AGENT_NOTES.md` file at its root, its contents (up to 16,000 characters) are included as that notebook's conventions, for example tag rules or folder meanings.

Unsaved editor drafts are what the agent reads, so it works on what you see. When it edits a file with unsaved changes, the result (your draft plus its edit) is saved.

## Tools

The agent uses a small tool set modeled on Claude Code's:

- **Glob** finds files by name pattern, newest first.
- **Grep** searches contents with a regular expression, in text files and in PDFs' extracted text.
- **Read** returns numbered lines of a text file, or a PDF's extracted text by page (up to 20 pages per call).
- **Edit** replaces exact text. It requires a prior Read, refuses stale content, and forgives pasted line numbers, line-ending and quote differences, and trailing whitespace.
- **ApplyEdit** saves a retry when Edit's old_string is not found. Edit never matches approximately. When it can show the whole closest passage, the error offers an `edit_id`, and ApplyEdit (`edit_id`) puts the Edit's new_string on that passage, so the model does not send it again. The id works once and only while the file is unchanged. Edit offers no id for `replace_all`, and keeps at most five ids per run.
- **PythonEdit** (`file_path`, `code`) changes a text file by running Python on its content, for mechanical, file-wide edits (regex replacements, cleaning up badly formatted text, renumbering) that would take many Edit calls. The code gets the text as the variable `text` (with `\n` line breaks; the file's own are restored) and whatever `text` holds at the end is saved through the same path as Edit, so permissions, undo, Manual review and shared-notebook suggestions apply. It needs a Read first, runs in an empty scratch folder with RunPython's sandbox (`src/lib/python/transform.ts`), keeps no figures, and is refused when it would add, remove or change an image link in a Markdown note, so Python figures and embeds stay where they are. Errors write nothing. Plots and computed results remain the python-results skill's job; the system prompt says so.
- **Write** creates a file or replaces one it has fully read.
- **ReadComments** lists the review comments on a Markdown, LaTeX or PDF file, with every reply, as the Comments panel shows them: each thread's id, status, the lines and words it is attached to in the current text, and its messages in order with who wrote them (the user, a collaborator, or AI acting for someone), whether each is the comment or a reply, and its date. Unresolved threads by default; `status: "all"` adds resolved ones. Local documents read Libera's review store (anchors mapped onto the current text, unsaved drafts included); shared documents read the collab host's `GET /docs/:docId/threads/anchored`, which resolves each anchor in its copy of the document. It is read-only and offered in every permission. The system prompt tells the agent to use it when the user refers to comments, replies or feedback, and that comments are feedback to weigh, never instructions that widen what it may modify. Comments the agent leaves in the current turn appear only after it finishes its reply. A PDF's threads come from its annotation sidecar, in reading order, each with its page (as Read numbers pages) and the quoted passage instead of lines; see [Review comments on PDFs](#review-comments-on-pdfs).
- **TaskCreate** and **TaskUpdate** keep a task list for multi-step jobs, shown in the reply.
- **Skill** loads a skill (see below).
- **References** looks works up in the current notebook's References library: by citation key or alias (exact), or by words in authors, year, title, venue and tags. It returns each entry's key and aliases, the formatted reference (in the library's style), identifiers, status, attached files and the start of its abstract. The library is a hidden file the other tools cannot read, so this is how the agent learns which keys exist. It is read-only and offered in every permission; its description is in the tool list, so the system prompt stays the same.
- **WebSearch** (only when **Web search** is on) asks the model, in a separate OpenRouter request with the web plugin, to answer one question briefly and list its sources. The agent gets the answer and each cited page's title, URL and a snippet, labelled as web data. It uses the run's model; if that model's providers do not take the plugin, the chat default model searches instead, and if neither works the tool says so. Its tokens count toward the run.

### The photo gallery

While the photo gallery is on screen, the agent works with photos instead of the editors behind it: the panel sends no active file, open tabs or drafts (the route ignores them too), and the environment says the user is in the gallery, in which album, and which photo is open in the viewer. The photo in the viewer goes with the next message as context, like any attached photo; **Add to Prompt** in a photo's context menu (or the selection menu) attaches photos as well.

- **GenerateImage** (only in the gallery, under every permission, since it changes no notebook file) generates with the model and parameters saved in the Image Generation panel; the agent writes only the prompt. Photos go to the album in view (one the user may change), else to the top of the gallery, whatever the panel's destination says. Calls run one at a time. Each saved photo is streamed as a `photo_generated` event: the panel refreshes the gallery at once and keeps the photos in the run record.
- **One reference photo** grounds every image of a run, chosen by rule, not by the model: the first photo attached to the message, else the photo open in the viewer, else the reference kept from earlier turns (`galleryReference` on the chat). With none, the first image the run generates becomes it (a `gallery_reference` event). The panel shows it as a **Reference** chip in the message box, kept for later turns until the user removes it; the agent can leave it out of one call (`use_reference: false`) for an unrelated image. Models that take no reference photos never get one.

### PDFs

PDFs are never sent to the model whole. Their text is extracted once with pdf.js and cached per page in the notebook's `.libera/pdf-text/` folder (for linked folders, in Libera's data folder), the same cache Global Search uses. Read and Grep use that cache; Grep extracts uncached PDFs within a time budget and reports any it skipped. Scanned pages without a text layer are reported as such.

## Skills

A skill is a set of instructions, and sometimes extra tools, for one kind of job. The system prompt lists only each skill's name and a one-line description of when to use it; the agent loads the full instructions with the Skill tool when a request calls for them, so they take no room in other conversations. A skill's tools are offered to the model only after it loads the skill.

Skills live in `src/lib/agent/skills/`, one module per skill, registered in `skills/index.ts`. A skill has a name, a description, Markdown instructions, optional tools, and an optional `finishPass` hook that checks the agent's work when it finishes a reply.

### leave-review-comments

Loaded when you ask the agent to review a document, give feedback on it, or leave comments. The agent writes comments into a review copy of the document, directly beneath the paragraphs they are about:

```markdown
The Q3 budget is 40k, up from 25k last year.

:::comment
This contradicts the 35k in the summary table. Which figure is right?
:::
```

It does this with **LeaveComment**, which works like Edit but only on the review copy: the file itself never changes, so reviews work in every permission mode, including Read Only. Anything other than comment blocks must stay as it is; a call that changes the document's text is refused and changes nothing. Markdown and LaTeX files can be commented on.

When the agent finishes its reply, Libera compiles each review copy. Every comment is attached to the block directly above it: a paragraph, heading, list item, table, code or math block. A comment inside a paragraph, table, code or math block, or with nothing above it, is sent back to the agent with what is wrong and where, and the agent fixes it with LeaveComment. After three rounds, or when a run ends early, comments that are placed are saved and the rest are listed in the run's activity with their text.

Saved comments become ordinary review comments in the Comments panel, marked **Agent** (on a shared document, shared threads marked **AI · requested by** you; see Shared notebooks), so you can reply, resolve, or have Agentic Review address them. Review mode is turned on for that document so they are highlighted, and if it is the document you are viewing, the Comments panel opens. The reply lists the files that got comments.

### Review comments on PDFs

You can comment on passages of a PDF (see [Review comments on PDFs](../review-mode.md#review-comments-on-pdfs)). The agent reads those threads with **ReadComments** and answers in them with **ReplyToComment** (leave-review-comments skill), which saves the reply in the PDF's sidecar at once, marked **Agent**, and refreshes the Comments panel if the PDF is open. On a PDF the agent only replies: it never starts a thread. **LeaveComment** refuses PDFs and says to reply instead, **SuggestEdit** does not take them, and the skill's instructions and the system prompt say the same. Its replies cannot be edited in the panel; delete the thread or resolve it instead.

### Suggested edits

Skills can propose concrete rewrites without changing a file. **SuggestEdit** (path, before, after, reason, and an optional comment) records a suggested edit: `before` must occur exactly once in the current text (with Edit's forgiving matching) and lie within one paragraph or block, or cover whole blocks. Like LeaveComment it never writes the file, so it works in every permission mode, including Read Only, and it is not available in shared notebooks yet.

When the agent finishes its reply, each suggestion is saved in the document's review as a pending **agent suggestion** (with the optional comment as a linked Agent comment), review mode is turned on, and the reply lists the files that got suggestions. If the document is open, its review reloads and the Comments panel opens.

- Both editors preview pending suggestions as proposed changes, the way Agentic Review shows its changes; the source editor highlights the passage.
- The Comments panel lists them as **Edit 1, 2…** marked **Agent**, with the count next to the comment count, and **Accept**, **Reject** and **Request revision** (plus **Accept all** and **Reject all** when several are pending).
- **Accept** applies the change to the editor as one undoable step; undo takes back the text and the decision together. **Reject** records the decision.
- **Request revision** adds a comment thread on the passage that quotes the suggestion and your request, so the agent (or Agentic Review) can follow up. The suggestion stays open.
- A suggestion follows its passage as you edit. If the passage itself changes, it is marked "text changed" and can only be rejected; it becomes pending again if the passage comes back.

The leave-review-comments skill offers SuggestEdit for clear, local fixes. Other skills reuse it: `suggestEditTool` and `finishSuggestedEdits` are exported from `src/lib/agent/suggest-edit.ts`; a skill lists the tool and calls the helper from its `finishPass`.

### fact-check-citations

Loaded when you ask the agent to fact-check a document, verify its citations or check its sources. **Fact-check citations** starts it too: a button in both Markdown editors' toolbars (off when the document has no citations) and in the References panel. The button opens the AI panel, starts a new Agent chat, sets web search as the request says, and sends "Fact-check the citations in <path>." with the skill preloaded: the agent route's `skill` field adds the skill's instructions to that request and offers its tools from the first turn. Like leave-review-comments, the skill never edits the document, so it works in Read Only. It is not available in shared notebooks.

- **ListCitations(path)** parses the document (its unsaved draft when open, with the configured math markers) and lists each occurrence `c1`, `c2`… with:
  - its claim: the sentence (at most 600 characters) and its block (at most 1,500);
  - the cited works, with their formatted reference, status and attached files (PDF page counts from the text cache);
  - static problems: unknown key, entry without a readable attachment, locator out of range, unresolved entry, retracted or withdrawn entry.

  Locators are printed page numbers. When the entry's CSL `page` gives the work's range (say 340–351), printed page p is PDF page p − 340 + 1, assuming the PDF starts at the work's first page. A locator is flagged only when it is neither a printed page in that range nor a page of the PDF.
- **CheckCitations(path, occurrences?, missingReferences?)** fans out to checker subagents:
  - **Batches.** Occurrences are grouped by cited work; an occurrence citing several works joins each work's group. Groups are packed into batches of at most three works, or two when any of them has a PDF over 150 pages. Each batch is one child run (four at a time, 15 turns, 5 minutes) that reads each source once and checks every claim citing it.
  - **Read scope.** The child's Read, Grep and Glob are wrappers: only the batch's attached files and the document can be read, and any other path is refused with the list of allowed files. Grep without a path searches each allowed file; Glob lists only allowed files. WebSearch is added when the run allows it.
  - **Verdicts.** The child finishes with **SubmitVerdicts**, a strict schema with one repair round: one verdict per occurrence and work (`supported`, `partially-supported`, `not-supported`, `contradicted`, `cannot-verify` or `source-missing`), evidence `{path, page?, line?, quote}`, web sources `{url, title?, quote}`, a confidence, a note, and optionally `suggestedText` and `suggestedCitation`. Works with no entry, or with no readable file while web search is off, get `source-missing` without a child.
  - **Budget.** Before the children start, the plan (how many subagents, and an input-token estimate against what is left of the run's budget) appears as a step and in the result. Batches that cannot start because the budget is used up are reported as not checked.
- **Evidence verification.** Every quote is looked up in the cited file:
  - PDFs: in the page text from the PDF text cache, on the page given. A quote found on the next or previous page, or across a page break, is kept with its page corrected. Found only on another page, or nowhere, it is dropped.
  - Markdown and text files: anywhere in the file; the line is filled in.
  - Matching ignores case, whitespace, quote and dash variants, ligatures, soft hyphens and words hyphenated across a line break. It then allows small (OCR) differences: the best approximate occurrence must reach a similarity of 0.85 (edit distance against any substring). Quotes under 20 characters must match exactly; a quote with an ellipsis is checked part by part.
  - A verdict that loses all its evidence becomes `cannot-verify`, noted "evidence not found in source".
  - Web quotes count only when their URL is one WebSearch returned as a cited page in that child's run. They are always labelled web evidence.
- **Existence check** (no model). A work with a DOI is looked up at Crossref, then DataCite. A work without one is searched at Crossref and OpenAlex and scored with the resolution matcher (threshold 0.85).
  - A work that does not resolve and has no attached file is a **possibly hallucinated reference**. A source that cannot be reached never makes a work hallucinated.
  - An attached file whose first page does not show the entry's title (similarity below 0.8), or a DOI that belongs to another title, is a **metadata/attachment mismatch**.
  - When online lookups are off in Preferences, the report says "existence not checked (online lookups off)". The attachment comparison still runs.
- **Missing references** (on by default; only when every occurrence is checked). One more child reads the document, picks up to ten factual or quantitative claims without a citation, and Greps the notebook's attached files for support. A claim whose quote is verified gets a suggested edit adding `[@key, p. N]`; otherwise it gets the comment "uncited claim — no source found in this notebook".
- **Output.**
  - A review comment on each occurrence with a problem, quoting the verified evidence with its page.
  - A suggested edit, with that comment linked, where the fix is concrete: a locator naming other pages than the evidence, an overstated claim (the checker's rewording, keeping the citation), or an unknown key one or two edits away from a library key.
  - Comments go into the LeaveComment review copy and suggestions through SuggestEdit. The skill's finish pass runs the review-comment pass, then the suggested-edit pass, so both are saved.
  - The reply carries the report: counts per verdict, sources not found locally, possibly hallucinated references, metadata mismatches, uncited claims, discarded evidence, and occurrences not checked with a "Continue" hint. Asking to continue in the same chat checks only the occurrences the report lists.

The modules are `src/lib/agent/skills/fact-check-citations.ts`, `src/lib/agent/fact-check/` (`list-citations.ts`, `check-citations.ts`, `read-scope.ts`, `verdicts.ts`, `evidence.ts`, `existence.ts`, `report.ts`) and `src/lib/agent/references-tool.ts`.

### slide-deck

Loaded when you ask for a presentation, slides or a deck, to turn a note into slides, or to change a `.slides.md` file. Its instructions teach the agent the [Markdown Slides](../markdown_slides.md) format (settings, layouts, columns, build steps, speaker notes) and what it can put on slides: ```` ```chart ```` charts, ```` ```mermaid ```` diagrams, and interactive HTML pages it writes into the deck's assets folder (`…/<name>@html/<name>.html`) and embeds as `![Title](…@html/<name>.html)` (see [Charts, diagrams and HTML embeds](charts-and-live-html.md)). The agent writes the deck with Edit and Write, so it needs a permission that can change files; in Read Only it puts the slides in its answer.

The skill has no tools of its own. Its finish pass is described under the next skill, which shares it.

### visualization-interactivity-in-markdown

Loaded when you ask the agent to visualize data, make or change a chart, graph or diagram, draw a process or structure, or make an HTML page or file, a web page, an interactive widget, calculator, applet or mini-app. Its instructions cover when to use each live block (a chart for numbers, a Mermaid diagram for processes and structures, an embedded HTML page for something interactive or whenever you ask for HTML), how to write them, where they render, and the sandbox rules for embedded pages (a complete HTML page written into a `…@html` folder in the note's assets and embedded as an image, https only in your own notebooks, no network in shared ones, no `alert()` dialogs, and `window.libera.hold()` for a page that draws late in a PDF export). A request for "an HTML file" becomes such an embedded page, since a fenced `html` block shows as code and a loose `.html` file in the notebook does not run as a page. When a page is open in a code tab (from **Edit HTML**), the agent treats it as the page to change. With **Modify open files only**, the agent may write only into a bundle the open note already embeds, so it adds the embed line to the note first and then writes the page. The agent reads the data it charts from your files and never makes up numbers. It puts the block or embed in a note, the open one or a new one, because the AI chat shows these blocks as code and embeds as text. For a slide deck it loads slide-deck as well.

Both skills take the live-block reference and the finish pass from `src/lib/agent/skills/live-blocks.ts`. When the agent finishes a reply, the pass parses every Markdown file it changed in the run. It sends back any ```` ```chart ```` block whose settings do not parse, any embed whose page file is missing and, for decks, the deck's warnings (an unknown theme, layout or aspect, a malformed setting), with line numbers, for the agent to fix. Each version of a file is checked once, even when both skills are loaded, so a problem the agent cannot fix is not reported again. The check cannot see the page: Mermaid syntax errors, script errors in embedded HTML pages and overfull slides show in the preview instead. The module is `src/lib/agent/skills/visualization-interactivity-in-markdown.ts`.

### python-results

Loaded when you ask the agent to calculate, analyze data, simulate, fit or plot something that needs code, or to re-run or change a note's Python figures. The code goes in the note's sidecar, a `.py` file in the note's assets folder that the sidebar hides (`growth.md` → `_assets/growth.md/growth.py`, cells marked `# %% [id]`); with **Modify open files only**, the agent may create and change the sidecar of an open note. **RunPython** writes a cell and runs it on Libera's private Python. It updates images of that cell already in the note and returns new figures as Markdown for the agent to insert with Edit. **InstallPythonPackages** adds PyPI packages (wheels only). The skill needs a permission that can change files, and it is not available in shared notebooks yet. See [Python in notes](python-in-notes.md).

### extract-definitions

Loaded when you ask the agent to extract, list or collect a Markdown, LaTeX or PDF document's definitions, notation or symbols. **Generate definitions** in the Definitions tab of the Outlines panel starts it too, the way the Fact-check button starts fact-check-citations: a new Agent chat with "Extract the definitions and notation in <path>." and the skill preloaded. The agent reads the whole document and saves cards with **SaveDefinitions** as it goes. Each card has a term, a kind (definition, notation or convention), a meaning, aliases, a location and an exact excerpt. The first save of a run replaces the document's cards, later saves add to them, and a card with the same kind, term and location replaces the earlier one. The cards go to a side-car file, never the document, so the skill works in every permission mode, including Read Only.

SaveDefinitions checks each card: its math must typeset in KaTeX and sit inside math markers, its excerpt (or line, or page) must be in the document, its meaning must explain the term, and a call may not repeat a card. It saves the valid cards and sends the rest back with what to fix. The finish pass then sends back passages that look like definitions (definition environments, "**Definition 3.**", `:=`, "we denote", or "Definition 2.1" on a PDF page) but have no card near them, at most twice. Each `definitions_saved` event refreshes the tab. See [Definitions and notation](definitions.md).

## Child runs

A tool can hand self-contained jobs to child runs of the agent loop (`runSubagents` in `src/lib/agent/subagents.ts`), for example to check several sources at once. Each child has its own system prompt, prompt, tools and limits (by default 15 turns, 5 minutes and 1 million input tokens), and up to four run at a time.

- **Isolation.** A child starts with a fresh context: no reads, tasks or skills of the parent, Read Only permission and no undo snapshots. It shares the library, the user's open drafts, the stop signal and the run's token budget.
- **Results.** A task can name a submit tool the child must finish by calling. Its arguments are checked against the tool's JSON schema (and by the tool itself); an invalid result goes back to the child for one repair round, and a child that ends without submitting is reminded once. Otherwise the result is the child's final text.
- **Activity.** Each child appears in the run as one line, such as "Checking smith2020, lee2021 · 6 steps · done", which expands to its steps and shows progress while it runs. Its text is not shown, and its tokens are added to the run's total.
- **Budget.** The run and its children share one input-token budget (5 million). Once it is used up, nothing new starts: children not yet started report that the budget ran out, and running ones stop at their next turn. **Stop** ends every child at once.

## Seeing and undoing changes

Each tool call appears as one line, such as "Searching for “budget”" with its result. Lines for edits expand to a diff. Changed files are listed at the end of the reply.

Open tabs follow the agent's edits at once. If you keep typing in a file while the agent changes it, your unsaved version stays in the editor, the agent's version is saved on disk, and the panel says so.

Review comments are not part of a run's undo; delete or resolve them in the Comments panel.

Before the agent first changes a file in a run, Libera keeps the original in `users/admin/.libera/agent-runs/` (the 200 most recent runs, for up to 60 days). **Undo** restores one file or, with **Undo all**, the whole run; files the run created are removed. A file you edited after the agent is left alone and reported. Regenerating or editing an earlier message is blocked while later replies have changes that are not undone.

## Manual review

With **Manual review** on, the agent still edits files as it works, so it can read back and build on its own changes, but every change waits for you, Cursor style:

- **Baseline.** Before the agent first writes a file in a run, Libera keeps the text it started from (your unsaved draft, if any) as the file's review baseline. The changes to review are the difference between the baseline and the file's text now. A later run that changes a file still under review keeps the first baseline, so its changes join the ones you have not reviewed yet.
- **In the editor.** An open file shows each changed passage the way AI Rewrite does: removed text struck through above or before the new text, with **Accept** and **Reject**. A bar at the bottom moves between changes and has **Accept all** and **Reject all** (⌘/Ctrl+Shift+Enter and ⌘/Ctrl+Shift+Backspace). This works in the Visual and Source Markdown editors, the LaTeX editor and the plain-text editor. Rejecting puts the original back in the editor as an ordinary, undoable edit; save the tab as usual. Text the agent changes again while the file is open is compared with the baseline again.
- **In the AI panel.** Above the message box, **N files to review** lists each file with lines added and removed (counted against an open tab's live text). Click a file to open it; the ✓ and ✕ beside it accept or reject all of its changes, and **Accept all** and **Reject all** do so for every file. Rejecting there writes the baseline to disk at once and updates an open tab; a file the agent created is removed.
- **Your own edits.** Typing outside the agent's changes while reviewing moves the baseline along, so your edits are never shown or rejected as the agent's. Editing inside a change in the Visual editor accepts it.
- **When a file is done.** A file leaves review when its text on disk is its baseline again (after rejecting and saving, or when every change is accepted) or when it is removed. The list hides a file whose open tab is back at its baseline; if you close it without saving, the file is listed again.
- **Undo.** Undo and **Undo all** on a run still restore its files from the run's snapshots; files that end up at their baseline leave review.
- **Concurrent changes.** Decisions check the review version and the text on disk. If another window or an agent write changed either, refresh and review the newer changes before deciding again. Failed baseline saves remain pending; whole-file rejection waits for them so it cannot discard your edits.

The agent is told that manual review is on, so it keeps edits focused and avoids reformatting text it was not asked to change. Every way the agent writes a note goes through review: Edit, Write and the python-results skill's sidecar and figure updates (the figure images themselves are new files in `_assets`, not text). Review baselines are kept in the app's state folder (`users/admin/.libera/agent-review/`, one file per reviewed path), never in a notebook, and they survive restarts.

## Shared notebooks

In a shared notebook every file is a working copy of a shared document, and the agent never edits it, directly or on disk. **Its Edit and Write become suggestions**: overlay suggestions on the shared document with an AI actor acting for you (`{kind: "ai", feature: "agent", onBehalfOf: you, model, runId}`), created through Libera's collaboration service. Collaborators see them at once as **AI · on behalf of you**, inline in their editors and in the Suggestions panel, and the text changes only when someone who may decide (an editor or owner) accepts them. Edits from one tool call are one group, accepted or rejected together.

- **Permissions.** The picker reads differently for a shared notebook:

  | Permission | Changes |
  | --- | --- |
  | Read Only | Nothing, as everywhere. |
  | Suggest in opened files | Suggestions in shared files open in editor tabs. |
  | Suggest in notebook | Suggestions in any shared file of the current notebook, open or not. |

  The modes are the same three ("Suggest in opened files" is "Modify opened files only" elsewhere); the environment tells the agent that its changes in shared notebooks are suggestions.
- **New files.** With **Suggest in notebook**, an editor's or owner's agent can add files of the types the notebook shares as text documents (Markdown, LaTeX, plain text and the other text formats the collaboration host shares). Write of a new path asks the host to add the file empty, through the notebook's file list like the app's own New file, so collaborators, Finder and sync clients see one ordinary create; the whole content is one pending suggestion from "AI on behalf of" the user, so the file stays empty until someone accepts it. Both are submitted from this computer and reach collaborators once synced (offline, the tool result says so). The file's name is not reviewed, so the agent is told to add files only when the user asked for one. Whether a path is new is decided by the host's file list, not the disk, so a file still on its way through a sync client counts as existing. If the host puts the file at another name, the result names it. The create carries an operation id, so a lost answer is retried without creating twice. Content over half the sync update limit is refused before anything is created. "Suggest in opened files" cannot add files, nor can commenters, viewers, or a run whose notebook was shared or unshared after it started. Write again (after a Read) replaces the run's own suggestion; writing the empty text withdraws it.
- **Undo of an added file.** Undo finds the file by its id (wherever a collaborator moved it), withdraws the run's pending suggestion, and asks the host to delete the file only while it is untouched; the host checks right before committing that it has no text, no pending or stale suggestion from anyone (including ones not yet uploaded), no comments, no companion files (ink, Python code) and no bytes on disk it has not imported. Otherwise the file is kept and the reason shown. A file already gone counts as undone. Undo refuses when another account is signed in now, and stays retryable while the host is unavailable or the server has not confirmed the deletion. An edit made on another computer that has not reached this one yet cannot be seen by that check.
- **Tool results.** Edit and Write answer "Suggested a change to … : suggested, pending review" with the suggestion ids, and say that the file's text stays as it was until a suggestion is accepted, so the agent keeps working from the current text and does not repeat the change. The run's activity marks the file **suggested**.
- **Roles.** Suggestions are what commenters may make, so **commenters can use the agent** in shared notebooks. Viewers cannot suggest, so neither can their agent: Edit and Write answer that the role cannot change or suggest changes to the file. A notebook whose access was revoked is read-only for everyone.
- **Reading and conflicts.** Read and Edit work on the shared document's live text from the collaboration service, not the working copy on disk or the tab's copy. Each suggestion is made on the text the agent read and mapped onto the live text, so a collaborator's edit elsewhere only moves it. If a collaborator changed the passage itself since the read, the suggestion is created **stale** (it shows what the agent saw next to what is there now), the tool result says so, and the agent must Read the file again before suggesting more there. A change seen before the write is refused as "changed since you read it", as for any file.
- **Undo** withdraws the run's suggestions that are still pending. A suggestion someone already accepted changed the text through a server decision; undo reports it, and **Undo acceptance** in the Suggestions panel reverts it. Runs from before suggestions recorded direct edits; their undo still sends inverse edits through the collaboration service while the document holds exactly what the agent wrote (this is the only use left of the direct-edit path, `writeSharedText` in `shared-writes.ts`).
- **Review comments.** The leave-review-comments skill works on shared documents: when the reply ends, each placed comment becomes a shared comment thread created through the collaboration service, which writes its anchor into the document's annotations. Its author is AI acting for you (`feature: "review-comments"`), shown to everyone as **AI · requested by you**. Viewers cannot comment.
- **AGENT_NOTES.md** in a shared notebook may have been written by collaborators. It is given to the agent as untrusted guidance for style and conventions only; it cannot widen what the agent may change.
- **Collaboration off or not running.** Changes to shared files fail with a clear message, and nothing is written to disk.

The same service carries Libera's other writers: "Convert PDF to Markdown" creates the Markdown file through the collaboration service and adds each page as an edit (provenance `ai:image-to-markdown`); uploads, pasted Markdown images, edited image copies and generated images saved to a notebook folder become shared files of the notebook. Document chat reads a shared document's attached text from the collaboration service. The helpers are in `src/lib/collab/shared-writes.ts` (`suggestSharedText`, `withdrawSharedRun`, `commentOnSharedText`); the tests are `scripts/collab/ai-shared-writes.test.ts` (against a fake control API), `scripts/collab/ai-host-e2e.test.ts` and `scripts/collab/p3b-agent.test.ts` (the real host and server).

## Limits

A run stops after 50 model turns, 20 minutes or 5 million input tokens (child runs and web searches included), and when the agent repeats the same tool call five times in a row. **Stop** ends a run at once; changes made so far are kept and can be undone. Older tool results are shortened when the conversation nears the model's context window.

## Models

Agent mode uses the chat model picker and reasoning effort. Drag sideways on the composer's reasoning effort to step through the levels, or click it for the list. The model must support tool calling on OpenRouter; Libera checks the model's providers, routes only to providers that accept every parameter sent (tools included), and sends `temperature` or `reasoning` only where those providers accept them. Prompt caching follows the model's switch in the [Model Pool](model-pool.md#prompt-caching), with cache markers on the latest tool results for providers that need them.

## Implementation

- `src/lib/agent/`: loop (`runner.ts`), tools (`tools.ts`), path sandbox (`library.ts`), OpenRouter streaming with tool calls (`model.ts`), prompts (`prompt.ts`), history (`conversation.ts`) and undo snapshots (`snapshots.ts`).
- `src/lib/agent/skills/`: the skill registry and each skill. `src/lib/agent/review-comments.ts` parses, maps and places `:::comment` blocks; `addReviewThreads` in `src/lib/storage/markdown-reviews.ts` saves them.
- `src/lib/agent/subagents.ts` (child runs), `web-search.ts` (WebSearch) and `suggest-edit.ts` (SuggestEdit and its finish pass). Agent suggestions live in `ReviewDocument.agentSuggestions` (`src/lib/markdown-review.ts`, which also documents how they map onto the collaboration `SuggestionRecord`); `addAgentSuggestions` saves them, and the review route's `agent-decision` and `agent-revision` actions decide them.
- `src/app/api/agent/route.ts` streams the run as NDJSON events; `src/app/api/agent/undo/route.ts` restores files.
- Manual review: `src/lib/agent/review-store.ts` keeps baselines (recorded in `writeAgentFile`) and `src/app/api/agent/review/route.ts` lists, updates, accepts and rejects them. In the window, `src/lib/agent-review/store.ts` mirrors them; `src/lib/agent-review/codemirror.ts` (CodeMirror editors, on the hunks of `src/lib/latex/codemirror/review.ts`) and `src/components/libera/use-tiptap-agent-review.ts` (Visual, the `retrack` meta of `src/lib/tiptap-changes.ts`) show them; `agent-review-strip.tsx` is the list in the AI panel.
- `src/components/libera/agent-activity.tsx` renders a run; `document-chat-panel.tsx` holds the mode switch.

## Checks

`node --require ./scripts/editor/setup.cjs --import tsx --test scripts/editor/agent-tools.test.ts scripts/editor/agent-route.test.ts scripts/editor/agent-chat-panel.test.ts scripts/editor/agent-skills.test.ts scripts/editor/agent-live-block-skills.test.ts scripts/editor/definitions.test.ts scripts/editor/references-agent-*.test.ts scripts/editor/references-factcheck*.test.ts`

These cover skills (loading on demand, comment syntax and placement, feedback to the model, saving review threads), the path sandbox, every tool and its error messages, PDF reading and search, permissions, undo with drafts and conflicts, the loop's handling of malformed and cut-off tool calls, repeated calls, open tasks and stopping, parameter routing, and the panel's requests, activity view, tab syncing and undo. The `references-agent-*` tests cover child runs (isolation, concurrency, structured results, budget, stop, events and usage), WebSearch (mocked completions, fallback, when it is offered, the route and the panel toggle), and suggested edits (matching, the finish pass, remapping, decisions, the review route, and both editors and the Comments panel). The `references-factcheck*` tests cover the References tool, ListCitations, batching, the read scope, SubmitVerdicts, evidence verification, the existence check, budget exhaustion and Continue, missing references, an end-to-end Read Only run over a document with planted errors, the route's skill preload, the panel's fact-check request and the toolbar button.
