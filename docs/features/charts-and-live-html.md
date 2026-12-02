# Charts, diagrams and HTML embeds

Three things draw something instead of showing code, in notes and in slide
decks alike:

- ```` ```chart ```` draws a chart from a few lines of settings.
- ```` ```mermaid ```` draws a diagram (flowchart, sequence, class, state,
  entity-relationship, Gantt, pie, mind map, timeline and more) from Mermaid
  text.
- An embedded HTML page runs a whole web page (HTML, scripts, styles, data) in
  a sandboxed frame, for interactive figures, calculators or custom charts. It
  is written as an image whose source is an `.html` file.

Any fenced code block other than `chart` and `mermaid`, including ```` ```html ````,
stays code.

## Where they render

| Place | Charts, diagrams and HTML embeds |
| --- | --- |
| Visual editor | Under the block's code (charts, diagrams), which stays editable and is redrawn half a second after you stop typing. An embed shows its running page under a bar. |
| Source editor | In the preview beside the source (and in fullscreen preview). The source itself shows the code. |
| Preview window | Yes. |
| PDF export | Yes. Libera waits for each chart, diagram and embedded page to finish loading before printing. |
| Slides | In the preview, the presentation and the PDF. |
| AI chat, search results, citation cards | No. Charts and diagrams show their code, and an embed shows its `[title]` as text, so HTML from those places never runs on its own. |

In notes, colors follow the app's light or dark theme and change with it. In
slides, they follow the deck's `$theme`.

In the Visual editor, **Insert chart** and **Insert diagram** in the toolbar
add a starter block. The toolbar's HTML page button (and **HTML Page…** in the
Insert menu) opens a file picker instead; see [Embedded HTML pages](#embedded-html-pages).

## Charts

````markdown
```chart
type: bar
title: Revenue by quarter ($k)
labels: [Q1, Q2, Q3, Q4]
series:
  2025: [12, 19, 8, 15]
  2026: [14, 22, 11, 18]
```
````

Settings are YAML or JSON. Charts use a colorblind-safe palette, have hover
tooltips, show a legend when there are two or more series, and include a table
of the data for screen readers.

- `type`: `bar` (default), `line`, `area`, `pie`, `doughnut`, `scatter`,
  `bubble`, `radar` or `polarArea`.
- Data comes from `labels` plus `series` (a name for each list of values, or
  one plain list), or from `data`. `data` can be CSV text (`data: |` with the
  rows indented) or the path of a `.csv`/`.tsv` file next to the note or deck,
  such as `data: sales.csv`. The path cannot leave the notebook. In CSV, the
  first column labels the points and each other column is a series; empty or
  non-numeric cells are gaps. For `scatter`, the first column is x.
- `title`, `x` and `y` (axis titles), `stacked`, `horizontal`, `smooth`,
  `legend` (`top`, `bottom`, `left`, `right` or `none`), `height` (pixels, 300
  by default), `min`/`max`, `beginAtZero` (`false` lets the axis start
  elsewhere) and `colors` (CSS colors; quote hex values, as in `["#0d9488"]`,
  because YAML reads `#` as a comment).
- `options` is merged into Chart.js's own options, and `datasets` replaces
  `series` with Chart.js datasets, for anything the shorthand does not cover.
- A mistake in the settings, or a data file that cannot be read, shows a
  message in place of the chart.

Charts are data only, so they render in every notebook, shared ones included.

## Diagrams

````markdown
```mermaid
flowchart LR
  idea[Idea] --> draft[Draft]
  draft --> review{Review}
  review -->|Changes| draft
  review -->|Approved| publish[Publish]
```
````

The block holds [Mermaid](https://mermaid.js.org/intro/) text, the same syntax
GitHub and many other Markdown tools draw. The first line names the kind of
diagram: `flowchart`, `sequenceDiagram`, `classDiagram`, `stateDiagram-v2`,
`erDiagram`, `gantt`, `pie`, `mindmap`, `timeline`, `journey`, `gitGraph`,
`quadrantChart`, `xychart-beta`, `block-beta` and others Mermaid supports.

- Colors come from the theme: node borders and pie slices use the chart
  palette, fills are pale tints of it, and text uses the theme's text color.
  A diagram's own `%%{init: …}%%` line or `config:` front matter can still
  change Mermaid's settings.
- A diagram is as wide as Mermaid draws it, and shrinks to fit a narrower note
  or slide. Its text is the size of the text around it, so on a slide it
  follows `$fontsize`, and a slide that is too full shrinks the
  diagram along with the text.
- Images in labels load like a note's: in a shared notebook only `https:`
  images, so a collaborator cannot make readers fetch other addresses.
- `accTitle:` and `accDescr:` lines give the diagram a title and description
  for screen readers.
- A mistake in the text shows Mermaid's message in place of the diagram. In
  the Visual editor, the last good drawing stays up while you type.

Diagrams run in Mermaid's strict mode: `click` lines that call scripts or open
links, and HTML inside labels, are ignored, and the drawing is sanitized again
before it is shown. So, like charts, diagrams render in every notebook, shared
ones included. For a diagram that needs scripting, use an embedded HTML page and load
Mermaid from a CDN.

## Embedded HTML pages

````markdown
![Growth model](_assets/my-note/growth@html/growth.html)
````

An image whose source is an `.html` or `.htm` file is not drawn as a picture.
Libera runs the page in a frame. The alt text is the frame's title. The path
starts at `_assets`, as in a link to any notebook file, and names a file in a
note's asset folder (`_assets/<folder>/…/<page>.html`). An image address of
the asset route (`/api/markdown-assets/raw?document=…&asset=_assets/…`) or a
library file address (below) also embeds. Any other relative `.html` path,
such as `site/index.html`, is an ordinary image link, because Libera could
not serve it as a page.

An embed is a block of its own. On a line by itself, or with other embeds on
the line, each one runs as a page. An embed among text, in a heading or
inside a link (`[![t](page.html)](…)`) shows its `[title]` instead, so a
frame never sits inside a sentence or a link.

### Adding one

Drop an HTML file into the Visual editor, or paste it, or use **HTML Page…**
in the Insert menu (the file picker takes several files). You can drop:

- one `.html` file;
- an HTML file together with the `.js`, `.css`, data, image and font files it
  uses;
- a whole folder.

Libera copies everything into a new folder next to the note's other assets,
`_assets/<the note's asset folder>/<name>@html/`, and embeds the page. The name
comes from the dropped folder, or from the page's file name; a number (`-2`,
`-3`) is added when it is taken. The page that gets embedded is the shallowest
`.html` file; among pages at the same depth, `index.html` comes first. The alt
text is the page's `<title>` (from the page's head, not a drawing's), or its
file name, as words, when it has none.

Hidden and system files (`.DS_Store`, `__MACOSX`, names starting with a dot)
are skipped, and hidden folders and `node_modules` below a dropped folder are
not read. A bundle holds up to 500 files and 100 MB: a bigger folder is
refused before anything is uploaded, never embedded in part. Two files whose
names differ only in case (`App.js`, `app.js`) are refused too, because they
would be one file on most disks. The **HTML Page…** picker needs an `.html`
file among the files you choose. An untitled note that has not been saved
cannot embed a page, and shared notebooks cannot add embeds yet. Errors are
shown in the app's language.

Copying an embed and pasting it into a note in another notebook copies its
bundle into that note's assets and points the pasted embed at the copy. Within
one notebook the address already works and is pasted as it is. Cutting an
embed and pasting it in another notebook pastes the address alone.

A library file address, `/api/files/raw/<notebook>/<path>.html`, also works as
the image source. A page inside an `…@html` folder loads with its folder's
files; any other page loads alone, without its sibling files.

### What the page can load

The page loads its own files from its bundle folder by relative path
(`<script src="app.js">`, `fetch("data.json")`, module scripts, images, fonts,
audio and video). It cannot read anything else in the notebook. Inline scripts
and styles, `data:` and `blob:` URLs work.

### Size and behavior

- The frame grows to fit the page, up to 12000 pixels tall. The height is the
  lowest edge of the page: the body (with its offset and margin), the root, and
  any element that is laid out, so absolutely positioned content that grows in
  a fixed-size body counts. Elements inside `position: fixed` boxes do not.
  The page is measured again when the frame resizes, fonts and images load,
  and the page's DOM changes.
- A page whose height follows the frame's own height (`min-height: 100vh`,
  `height: 100%`) would otherwise grow or stay at the first size. Libera sees
  that the page tracks the frame and settles it at 480 pixels (or its content
  height when taller).
- Each page's last height is remembered (in the browser's local storage, a few
  hundred pages, per note and frame width), so reopening a note or switching
  tabs reserves the right space before the page loads and the scroll position
  you left comes back to the same place. Pages mount when they are within
  about 800 pixels of the viewport; the page holding the position to restore
  mounts at once. While the page is being restored, and until you scroll,
  click or type, a page above the viewport that changes height moves the
  scroll position with it (also in the Source preview).
- The frame's color scheme follows the app (notes) or the deck's theme
  (slides), so `prefers-color-scheme` inside the page follows them too.
- Script errors, unhandled promise rejections and scripts, stylesheets, images,
  audio and video that fail to load show under the frame (a handful per load;
  not in PDF exports).
- If the page cannot be found (a bundle that has not synced yet), Libera looks
  again with a short backoff and whenever the window regains focus, so the
  page appears without **Reload**.
- In a presentation, keys pressed inside the page move the slides only on the
  active slide of the presenting view (not the speaker view, overview or
  thumbnails), only for the deck's navigation keys (arrows, Page Up/Down,
  Home, End, Space, Enter, Backspace, `n`, `p`, Escape, without Ctrl, Cmd or
  Alt), and not when focus is in a control (input, textarea, select, button,
  link, `[contenteditable]`, an interactive ARIA role, or an element with a
  non-negative `tabindex`) or the page handled the key itself
  (`preventDefault()`).
- PDF export waits for each page to report that it has loaded, with a valid
  size, and one render turn later. A page that does async work (a chart that
  draws after fetching data) can hold the export with
  `const release = window.libera.hold()` and call `release()` (or
  `window.libera.release()`) when it has drawn; holds are counted. Each page
  gets 6 seconds in total, even if its frame is replaced; a page that is not
  ready by then is not printed, and a message says so in its place.

### In the Visual editor

The page runs under a bar with its title, its file name and two buttons.
**Reload** runs the page again. **Edit HTML** opens the page file in a code
tab; save it, then **Reload**. Click the bar to select the embed, and press
Backspace to remove it.

### Safety

The page runs in a sandboxed `<iframe>` with its own opaque origin. It has no
access to Libera, your session, your other files or the page around it.

- **Your own notebooks:** `sandbox="allow-scripts allow-forms allow-popups"`
  and `allow="fullscreen; clipboard-write"`. The page may also load scripts,
  styles, images, fonts and data over `https:`.
- **Shared notebooks:** the page waits for the reader's **Run** button, and it
  runs with `sandbox="allow-scripts"` only: no network, no popups, no
  fullscreen, no clipboard. The server enforces the button too: it gives a
  shared page's address only after the reader has asked. PDF exports of a
  shared notebook print the button's placeholder instead.
- **A page copied out of a shared notebook** (by Copy, a move or a migration)
  keeps its bundle marked as a collaborator's (`.libera-embed-origin.json` in
  the bundle, never served) and never gets network access, even in your own
  notebook.
- No page can show `alert()`/`confirm()` dialogs (they would block the note
  window), navigate the app, or reach Libera's own addresses. In the desktop
  app, a frame may only navigate within its own bundle, and the hidden PDF
  export window opens no popups.

Whether the page gets network access is decided when its address is made: it
does when neither the note nor the page is in a shared notebook and the bundle
is not marked as a collaborator's.

The frame loads from `/api/html-embeds/<token>/<path>`. The token is signed
with the session secret, expires after 4 hours, and names the one bundle
folder (or single file) the frame may read, that folder's identity on disk and
the network decision, so the frame needs no session cookie. A bundle replaced
at the same path does not open with an old token. A page that is already
running keeps running when its token expires; **Reload**, or reopening the
note, gets a new one. The page and its files are read only when they really
lie in the bundle, as regular files: symbolic links are refused. Files other
than the page are streamed, and audio and video can seek (`Range` requests).
Every response carries a Content-Security-Policy that includes `sandbox`
(the page stays sandboxed even if opened directly) and `default-src 'none'`,
with allowances for the bundle's own address (not the rest of Libera's),
inline scripts and styles, and `data:`/`blob:`. `https:` is allowed only when
the page has network access. Responses are `no-store` and `nosniff`, and
allow any origin to read them, which module scripts and `fetch` from a
sandboxed frame need.

### Lifecycle

- A bundle's files count as the note's assets, and a bundle is kept or removed
  as one unit: it stays while any note, in any notebook, shows or links to
  any of its files, by relative path, asset address or library address.
- When a save leaves no note showing a bundle, Libera sets the bundle aside in
  `.libera/retired-html-embeds/` in the notebook instead of deleting it. If a
  later save shows it again (Undo after removing an embed, say), it is put
  back. Set-aside bundles are deleted after 30 days. A bundle added in the
  last 24 hours is not set aside by a save at all, so a page dropped in one
  window survives a save of older text from another, or a note that arrives
  through sync after its bundle.
- Deleting a note or a folder, moving a note to another notebook, a migration
  and **Acknowledge** in the notebook check remove unused bundles at once.
- Copying or moving a note to another notebook copies the whole bundle, once
  however many of its pages the note embeds, and checks the copy against the
  source. A copy that fails part way leaves nothing behind. Copy saves the
  note first, so embeds you have not saved come along. A migration records
  each bundle it copies, and removes the source only when the destination
  holds every file. Copying a note with an embed into a shared notebook is
  refused, since shared notebooks cannot hold embeds yet. Copying out of a
  shared notebook reads the bundle from the notebook's host, not from what
  this computer has synced so far.
- The notebook check reports a missing page like a missing image, one unused
  bundle as one finding (not file by file), a bundle that notes show but that
  holds no page, sync conflict copies (`chart (1).html`, `chart-DESKTOP.html`,
  `x@html (1)`), and an address whose capitalization differs from the file on
  disk. For a missing page it suggests the page it finds under another
  spelling, moved within its bundle or in a renamed bundle of the same note.
- Sharing a notebook that has bundles lists the bundle files that will not be
  shared (hidden files, links, names the shared notebook cannot hold, files
  over 100 MB), so a page does not silently lose a data file.
- Files in `…@html` folders open, save and can be edited like notebook files.
  The file tree and search still hide `_assets`. With **Modify open files
  only**, the agent may write only into a bundle the open note already embeds,
  so it adds the embed line first and then writes the page. Undoing an agent's
  new file does not delete it while another note still shows or links to it.
- Pasting Markdown into a LaTeX file leaves an embed out as a comment and warns
  that LaTeX cannot run it.

## How it works

- `src/components/libera/slide-live-blocks.tsx` holds the renderers
  (`SlideChart`, `SlideDiagram`, picked by `SlideLiveBlock`),
  `isLiveCodeBlock`, and the notes' wrapper
  (`NotebookLiveBlock`, `useNotebookCodeBlockRenderer`), which takes the theme
  from the root element's `dark` class.
- `MarkdownRenderer` hands each fenced block to its `renderCodeBlock` prop.
  The note preview, the preview window, PDF export and slides pass one; other
  callers do not, which is why chat and search show code.
- The Visual editor's code block (`src/components/libera/tiptap-live-code-block-view.tsx`)
  is a React node view for charts and diagrams.
- `src/lib/slide-diagrams.ts` maps the theme to Mermaid's `base` theme
  variables. Mermaid is loaded only when a page has a diagram, and its
  configuration is global, so diagrams render one at a time, each with its
  own theme.
- `src/lib/slide-charts.ts` parses chart settings and builds the Chart.js
  configuration.
- `src/lib/html-embeds.ts` has the shared rules: what counts as an embed
  source, the `@html` folder name, the Content-Security-Policy, content types
  and the script injected into each served page (height, load, errors, keys).
  `src/lib/storage/html-embeds.ts` copies bundles in, signs tokens and reads
  bundle files.
- `POST /api/html-embeds` (`src/app/api/html-embeds/route.ts`) receives a drop
  and returns the embed. `GET /api/html-embeds?document=…&source=…` (signed-in)
  returns the frame's address, and `GET /api/html-embeds/<token>/<path>`
  serves the bundle to the frame.
- `src/components/libera/html-embed-frame.tsx` is the frame (also used by
  notes, slides and PDF export). `tiptap-html-embed-view.tsx` is the Visual
  editor's node view, and `html-embed-drop.ts` handles drops and pastes.
- Notes map the slide color variables to the app theme with the
  `.markdown-notebook-block` class in `src/app/globals.css`.
- The Libera agent learns these blocks from its `visualization-interactivity-in-markdown`
  and `slide-deck` skills (`src/lib/agent/skills/`), which share their
  reference and a finish check in `live-blocks.ts`. They teach the agent to
  write a complete HTML page into a `…@html` folder and embed it, and the
  finish check also reports embeds whose page file is missing.
