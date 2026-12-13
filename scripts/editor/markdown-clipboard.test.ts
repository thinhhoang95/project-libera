import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownRenderer } from "../../src/components/markdown-renderer";
import { clipboardHtmlToConvert, convertClipboardHtmlToMarkdown, copyRenderedMarkdownSelection, getRenderedSelectionMarkdown, isSourceWrapperHtml } from "../../src/lib/markdown-clipboard";
import { sourcePasteEdit } from "../../src/lib/markdown-source";

const dom = new JSDOM("<!doctype html><body></body>");
for (const key of ["window", "document", "Node", "Element", "HTMLElement", "DOMParser"] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
}
after(() => dom.window.close());

function render(content: string, mathMarkers?: { inlineMathMarkers?: string; blockMathMarkers?: string }) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(MarkdownRenderer, { content, copyAsMarkdown: true, renderImages: false, mathMarkers }));
  document.body.replaceChildren(host);
  return host.firstElementChild as HTMLElement;
}
function full(container: HTMLElement, mathMarkers?: { inlineMathMarkers?: string; blockMathMarkers?: string }) {
  const range = document.createRange();
  range.selectNodeContents(container);
  return getRenderedSelectionMarkdown(container, range, mathMarkers);
}

test("chat copy retains headings, nested formatting, links, lists, code and tables", () => {
  const markdown = full(render('# Title\n\n**Bold and *italic*** with [link](https://example.com).\n\n- First\n  - Nested\n\n> Quote\n\n```js\nconst x = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'));
  assert.match(markdown, /^# Title/);
  assert.match(markdown, /\*\*Bold and \*italic\*\*\*/);
  assert.match(markdown, /\[link\]\(https:\/\/example.com\)/);
  assert.match(markdown, /- First\n\s+- Nested/);
  assert.match(markdown, /> Quote/);
  assert.match(markdown, /```js\nconst x = 1;\n```/);
  assert.match(markdown, /\| A\s*\| B\s*\|/);
});

test("rich clipboard HTML converts through the visual editor schema", () => {
  const markdown = convertClipboardHtmlToMarkdown(`
    <script>alert("ignored")</script>
    <h2 onclick="ignored()">Heading</h2>
    <p><strong>Bold</strong> and <em>italic</em> with <a href="javascript:ignored()">unsafe link</a>.</p>
    <p><span style="color: #123456; font-size: 20px; line-height: 1.5"><u>Styled</u></span></p>
    <ul><li>First</li><li>Second</li></ul>
  `);
  assert.match(markdown, /^## Heading/m);
  assert.match(markdown, /\*\*Bold\*\* and \*italic\*/);
  assert.match(markdown, /unsafe link/);
  assert.match(markdown, /\[color=#123456\]/);
  // Inline size and spacing from other apps are page styling, not document
  // formatting: only Libera's data attributes carry them (see below).
  assert.doesNotMatch(markdown, /data-font-size|data-line-height|<span/);
  assert.match(markdown, /<u>Styled<\/u>/);
  assert.match(markdown, /- First\n- Second/);
  assert.doesNotMatch(markdown, /alert|onclick|javascript:/);
});

test("partial inline selections keep balanced formatting and link destinations", () => {
  const host = render('Before **some bold** and [a link](https://example.com) after');
  const range = document.createRange();
  range.setStart(host.querySelector('strong')!.firstChild!, 5);
  range.setEnd(host.querySelector('a')!.firstChild!, 3);
  assert.equal(getRenderedSelectionMarkdown(host, range), '**bold** and [a l](https://example.com)');
});

test("copy preserves task states, ordered list numbering and escaped literal syntax", () => {
  assert.match(full(render('- [x] Done\n- [ ] Pending')), /- \[x\] Done\n- \[ \] Pending/);
  const host = render('3. First\n4. Second\n5. Third');
  const range = document.createRange();
  range.selectNodeContents(host.querySelectorAll('li')[1]);
  assert.equal(getRenderedSelectionMarkdown(host, range), '4. Second');
  assert.equal(full(render('Literal \\*stars\\* and &amp;')), 'Literal \\*stars\\* and &amp;');
});

test("rendered equations copy LaTeX once, including when partially highlighted", () => {
  const host = render('Inline $x^2$\n\n$$\nE=mc^2\n$$');
  const markdown = full(host);
  assert.match(markdown, /\$x\^2\$/);
  assert.match(markdown, /\\\[\nE=mc\^2\n\\\]/);
  assert.doesNotMatch(markdown, /annotation|katex/);
  const range = document.createRange();
  range.selectNodeContents(host.querySelector('.katex-html .mord')!);
  assert.equal(getRenderedSelectionMarkdown(host, range), '$x^2$');
});

test("rendered equations copy with the preferred configured markers", () => {
  const mathMarkers = { inlineMathMarkers: "@@ @@\n\\( \\)", blockMathMarkers: "%% %%" };
  const host = render("Inline @@x^2@@\n\n%%\nE=mc^2\n%%", mathMarkers);
  assert.equal(full(host, mathMarkers), "Inline @@x^2@@\n\n%%\nE=mc^2\n%%");
  const range = document.createRange();
  range.selectNodeContents(host.querySelector(".katex")!);
  assert.equal(getRenderedSelectionMarkdown(host, range, mathMarkers), "@@x^2@@");
});

test("native copy writes only Markdown, spans messages and leaves outside selections alone", () => {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(createElement(MarkdownRenderer, { content: '**First**', copyAsMarkdown: true })) + renderToStaticMarkup(createElement(MarkdownRenderer, { content: '*Second*', copyAsMarkdown: true }));
  document.body.replaceChildren(host);
  const selection = document.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(host);
  selection.removeAllRanges(); selection.addRange(range);
  const data = new Map<string, string>([['text/html', 'old']]);
  let prevented = false;
  const event = { clipboardData: { clearData: () => data.clear(), setData: (type: string, value: string) => data.set(type, value) } as unknown as DataTransfer, preventDefault: () => { prevented = true; } };
  assert.equal(copyRenderedMarkdownSelection(host, event), true);
  assert.equal(prevented, true);
  // The marker type lets Libera's own editors read the copy as Markdown.
  assert.deepEqual([...data], [['text/plain', '**First**\n\n*Second*'], ['application/x-libera-markdown', '**First**\n\n*Second*']]);
  selection.collapse(host, 0);
  assert.equal(copyRenderedMarkdownSelection(host, event), false);
  range.selectNodeContents(document.body);
  selection.removeAllRanges(); selection.addRange(range);
  assert.equal(copyRenderedMarkdownSelection(host, event), false);
});

test("code editors' styled source counts as plain text, rich HTML does not", () => {
  // VS Code's clipboard HTML for "# Title\n\n- one".
  const vscode = `<meta charset='utf-8'><div style="color: #cccccc;white-space: pre;"><div><span style="color: #569cd6;"># Title</span></div><br><div><span>- one</span></div></div>`;
  assert.equal(isSourceWrapperHtml(vscode), true);
  assert.equal(isSourceWrapperHtml("<meta charset='utf-8'><h1>Title</h1><ul><li>one</li></ul>"), false);
  assert.equal(isSourceWrapperHtml("<span>plain <b>bold</b></span>"), false);
});

test("other apps' inline font size and line height are not kept as Libera spans", () => {
  const html = `<p><span style="line-height: 1.15; font-size: 14px">Critical size</span> is <strong>reached</strong>.</p>`;
  assert.equal(convertClipboardHtmlToMarkdown(html), "Critical size is **reached**.");
  // Libera's own spans still round-trip.
  assert.equal(convertClipboardHtmlToMarkdown(`<p><span data-font-size="18" data-line-height="1.5">big</span></p>`), `<span data-font-size="18" data-line-height="1.5">big</span>`);
});

test("HTML that shows Markdown literally pastes its plain-text Markdown", () => {
  const plain = "## Scaling\n\nThe critical size ($N_{crit}$) is **reached** early.";
  const html = `<meta charset="utf-8"><p style="line-height: 1.15"><span>## Scaling</span></p><p style="line-height: 1.15"><span>The critical size ($N_{crit}$) is **reached** early.</span></p>`;
  assert.equal(clipboardHtmlToConvert(html, plain), "");
  for (const mathOnly of ["($N_{crit}$)", "see \\(x_1\\)"]) {
    assert.equal(clipboardHtmlToConvert(`<p><span>${mathOnly}</span></p>`, mathOnly), "");
  }
  const edit = sourcePasteEdit("", { start: 0, end: 0 }, { html, markdown: "", plain }, { insertPlain: true });
  assert.equal(edit?.replacement, plain);
});

test("rendered rich text still converts from HTML", () => {
  const rich = `<h2>Scaling</h2><p>The size is <strong>reached</strong>.</p>`;
  assert.equal(clipboardHtmlToConvert(rich, "Scaling\n\nThe size is reached."), rich);
  // Dollar amounts are not math, so formatting around them is kept.
  const prices = `<p>It costs $5 and $10, <em>roughly</em>.</p>`;
  assert.equal(clipboardHtmlToConvert(prices, "It costs $5 and $10, roughly."), prices);
  // Styled source from a code editor: the Source editor now reads text/plain too.
  const vscode = `<div><span style="color: #569cd6;"># Title</span></div>`;
  assert.equal(sourcePasteEdit("", { start: 0, end: 0 }, { html: vscode, markdown: "", plain: "# Title" }, { insertPlain: true })?.replacement, "# Title");
});

test("an AI chat's rendered answer pastes as the Markdown copied beside it", () => {
  // Gemini: the HTML is the rendered answer, colour on every element and math
  // left as literal dollars; text/plain is the Markdown source.
  const plain = "## 2.1. Critical demand\n\n**Recommendation:** *Major Revision*\n\nThe benchmark $N_{crit} = 41.67$ uses [Liu et al.](https://example.com/liu) — see `EvaluateDecision(f)`.\n\n1. **Free delay:** $\\rho_f \\in [0,1]$ carries zero cost.\n- Second point";
  const html = `<meta charset='utf-8'><div class="markdown" style="color: rgb(31, 31, 31); line-height: 1.15"><h2 style="color: rgb(31, 31, 31)">2.1. Critical demand</h2><p style="color: rgb(31, 31, 31)"><b>Recommendation:</b> <i>Major Revision</i></p><p style="color: rgb(31, 31, 31)">The benchmark $N_{crit} = 41.67$ uses <a href="https://example.com/liu">Liu et al.</a> — see <code>EvaluateDecision(f)</code>.</p><ol><li><b>Free delay:</b> $\\rho_f \\in [0,1]$ carries zero cost.</li></ol><ul><li>Second point</li></ul></div>`;
  assert.equal(clipboardHtmlToConvert(html, plain), "");
  assert.equal(sourcePasteEdit("", { start: 0, end: 0 }, { html, markdown: "", plain }, { insertPlain: true })?.replacement, plain);
  // A rendering with different words (an extra "Copy" button label) is converted.
  const extra = html.replace("</div>", "<button>Copy code</button></div>");
  assert.equal(clipboardHtmlToConvert(extra, plain), extra);
});

test("a word processor's plain list text does not replace its formatted HTML", () => {
  const html = `<p><b>Plan</b> for <i>today</i></p><ol><li>First</li><li>Second</li></ol>`;
  assert.equal(clipboardHtmlToConvert(html, "Plan for today\n\n1. First\n2. Second"), html);
});

test("ChatGPT Web math uses the original TeX instead of escaped fallback text", () => {
  const html = String.raw`<p>Let <span data-math-source="r^\star" data-math-display="false">\(r^\star\)</span> be valid.</p>
<span data-math-source="v_j(r)=
\begin{cases}
1 &amp; x&lt;y,\\
0 &amp; \text{otherwise}.
\end{cases}" data-math-display="true">\[fallback\]</span>`;
  const expected = String.raw`Let $r^\star$ be valid.

\[
v_j(r)=
\begin{cases}
1 & x<y,\\
0 & \text{otherwise}.
\end{cases}
\]`;
  assert.equal(convertClipboardHtmlToMarkdown(html), expected);
  assert.equal(convertClipboardHtmlToMarkdown(html, {
    inlineMathMarkers: "@@ @@", blockMathMarkers: "%% %%",
  }), expected.replaceAll("$", "@@").replace("\\[", "%%").replace("\\]", "%%"));
});
