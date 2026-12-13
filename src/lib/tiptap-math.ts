import { InputRule } from '@tiptap/core';
import { Fragment, Slice, type Node as ProseMirrorNode, type Schema } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { InlineMath, BlockMath } from '@tiptap/extension-mathematics';
import katex from 'katex';
import { macroLatexAt, onMacrosChange } from './tiptap-macros';
import { highlightMarkdownOpening } from './tiptap-markdown';
import { mathMarkerPairs, matchMath, escapedAt, preferredMathMarkerPair, type MathMarkerPair, type MathMarkerSettings } from './math-markers';

/** Display math at the start of `source`, which may be indented by up to three
 * spaces like any Markdown block (four is an indented code block). The preview's
 * micromark parser allows the same, so a chat reply that indents `\[` under a
 * list item renders as math there and must paste as math here. The body's lines
 * lose the opener's indentation, as a list item's lines lose the item's. */
export function matchBlockMath(source: string, pairs: MathMarkerPair[]) {
  const indent = /^ {0,3}/.exec(source)![0];
  const match = matchMath(source.slice(indent.length), pairs, true);
  if (!match) return;
  const latex = indent ? match.latex.replace(new RegExp(`\\n {0,${indent.length}}`, 'g'), '\n') : match.latex;
  return { ...match, raw: indent + match.raw, latex };
}

/** Turns literal, delimited math in text (outside code) into math nodes. */
export function convertLiteralMath(fragment: Fragment, schema: Schema, pairs: MathMarkerPair[]): Fragment {
  const result: ProseMirrorNode[] = [];
  fragment.forEach(node => {
    if (node.type.spec.code || node.marks.some(mark => mark.type.spec.code)) { result.push(node); return; }
    if (node.isText) {
      const text = node.text!;
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        if (escapedAt(text, i)) continue;
        const match = matchMath(text.slice(i), pairs, false);
        if (!match) continue;
        if (i > start) result.push(schema.text(text.slice(start, i), node.marks));
        result.push(schema.nodes.inlineMath.create({ latex: match.latex, mathOpen: match.open, mathClose: match.close }, null, node.marks));
        i += match.raw.length - 1;
        start = i + 1;
      }
      if (start < text.length) result.push(schema.text(text.slice(start), node.marks));
    } else if (node.type.name === 'paragraph' && node.content.content.every(child => child.isText || child.type.name === 'hardBreak')) {
      // Rich text has no indented code blocks, so any leading whitespace may go.
      const text = node.textBetween(0, node.content.size, '', '\n').replace(/^[ \t ]+/, '');
      const block = matchMath(text, pairs, true);
      if (block && block.raw.length === text.trimEnd().length) {
        result.push(schema.nodes.blockMath.create({ latex: block.latex, mathOpen: block.open, mathClose: block.close }));
      } else result.push(node.copy(convertLiteralMath(node.content, schema, pairs)));
    } else result.push(node.copy(convertLiteralMath(node.content, schema, pairs)));
  });
  return Fragment.fromArray(result);
}

export function createMathExtensions(settings: MathMarkerSettings = {}) {
  const pairs = mathMarkerPairs(settings);
  const openers = pairs.map(pair => pair.open);
  return [InlineMath, BlockMath].map((extension, index) => {
    const display = index === 1;
    const name = display ? 'blockMath' : 'inlineMath';
    const preferred = preferredMathMarkerPair(settings, display);
    return extension.extend({
      // The Markdown writer checks literal brackets against these (tiptap-markdown.ts).
      addStorage() {
        return { ...this.parent?.(), markerPairs: pairs };
      },
      addAttributes() {
        return { ...this.parent?.(), mathOpen: { default: null }, mathClose: { default: null } };
      },
      // The extension's view, plus the document's Markdown macros (tiptap-macros.ts),
      // re-rendered when the formula or the macros it uses change.
      addNodeView() {
        const { katexOptions, onClick } = this.options;
        const editor = this.editor;
        return ({ node, getPos, view }) => {
          const wrapper = document.createElement(display ? 'div' : 'span');
          const target = display ? document.createElement('div') : wrapper;
          wrapper.className = 'tiptap-mathematics-render';
          if (editor.isEditable) wrapper.classList.add('tiptap-mathematics-render--editable');
          wrapper.dataset.type = display ? 'block-math' : 'inline-math';
          if (display) { target.className = 'block-math-inner'; wrapper.appendChild(target); }
          let current = node;
          let rendered: string | null = null;
          const render = () => {
            const pos = getPos();
            const latex = (pos === undefined ? undefined : macroLatexAt(view.state, pos)) ?? String(current.attrs.latex ?? '');
            wrapper.setAttribute('data-latex', String(current.attrs.latex ?? ''));
            if (latex === rendered) return;
            rendered = latex;
            try {
              if (display && !target.isConnected) wrapper.replaceChildren(target);
              katex.render(latex, target, katexOptions);
              wrapper.classList.remove(display ? 'block-math-error' : 'inline-math-error');
            } catch {
              wrapper.textContent = latex;
              wrapper.classList.add(display ? 'block-math-error' : 'inline-math-error');
            }
          };
          const handleClick = (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            const pos = getPos();
            if (pos !== undefined) onClick?.(current, pos);
          };
          if (onClick) wrapper.addEventListener('click', handleClick);
          render();
          const unsubscribe = onMacrosChange(view, render);
          return {
            dom: wrapper,
            update(next) {
              if (next.type !== current.type) return false;
              current = next;
              render();
              return true;
            },
            destroy() {
              unsubscribe();
              wrapper.removeEventListener('click', handleClick);
            },
          };
        };
      },
      // ChatGPT Web supplies the original TeX alongside a formatted fallback.
      // Read the attribute before HTML whitespace and Markdown escaping alter it.
      parseHTML() {
        return [
          ...(this.parent?.() ?? []),
          {
            tag: `span[data-math-source][data-math-display="${display}"]`,
            getAttrs: element => {
              const latex = element.getAttribute('data-math-source')?.trim();
              return latex && !element.closest('pre, code') ? { latex } : false;
            },
          },
        ];
      },
      parseMarkdown(token) {
        return { type: name, attrs: { latex: token.latex, mathOpen: token.open, mathClose: token.close } };
      },
      renderMarkdown(node) {
        const open = node.attrs?.mathOpen ?? preferred?.open ?? (display ? '$$' : '$');
        const close = node.attrs?.mathClose ?? preferred?.close ?? open;
        if (display) return `${open}\n${node.attrs?.latex ?? ''}\n${close}`;
        // Marks are closed around atoms, so a highlight is written here (tiptap-markdown.ts).
        const highlight = node.marks?.find(mark => mark.type === 'highlight');
        const math = `${open}${node.attrs?.latex ?? ''}${close}`;
        return highlight ? `${highlightMarkdownOpening(highlight.attrs?.color)}${math}<<<` : math;
      },
      markdownTokenizer: {
        name, level: display ? 'block' : 'inline',
        // A display block starts at a line start, before any indentation, so
        // the paragraph above is cut there rather than swallowing the block.
        start(source) {
          if (display) {
            // Visit line starts only; a line that cannot begin with any opener (after up to
            // three spaces of indentation) is skipped without slicing or matching it.
            for (let i = 0; i < source.length;) {
              let at = i;
              while (at < i + 3 && source.charCodeAt(at) === 32) at++;
              if (openers.some(open => source.startsWith(open, at)) && matchBlockMath(source.slice(i), pairs)) return i;
              const newline = source.indexOf('\n', i);
              if (newline < 0) break;
              i = newline + 1;
            }
            return -1;
          }
          for (let i = 0; i < source.length; i++) {
            if (matchMath(source.slice(i), pairs, false)) return i;
          }
          return -1;
        },
        tokenize(source) {
          const match = display ? matchBlockMath(source, pairs) : matchMath(source, pairs, false);
          if (match) return { type: name, ...match };
        },
      },
      addProseMirrorPlugins() {
        if (display) return this.parent?.() ?? [];
        return [...(this.parent?.() ?? []), new Plugin({ props: {
          transformPasted: slice => {
            const content = convertLiteralMath(slice.content, this.editor.schema, pairs);
            // Math atoms cannot retain the open paragraph depth of an HTML slice.
            const maxOpen = Slice.maxOpen(content);
            return new Slice(content, Math.min(slice.openStart, maxOpen.openStart), Math.min(slice.openEnd, maxOpen.openEnd));
          },
        } })];
      },
      addInputRules() {
        return [new InputRule({
          find: text => {
            for (let i = 0; i < text.length; i++) {
              if (display && i !== 0) break;
              if (escapedAt(text, i) || (i > 0 && text[i] === '$' && text[i - 1] === '$')) continue;
              const match = matchMath(text.slice(i), pairs, display);
              if (match && i + match.raw.length === text.length) return { index: i, text: match.raw, data: match };
            }
            return null;
          },
          handler: ({ state, range, match }) => {
            const parsed = matchMath(match[0], pairs, display);
            if (!parsed) return;
            const node = this.type.create({ latex: parsed.latex, mathOpen: parsed.open, mathClose: parsed.close });
            if (display) {
              const from = state.doc.resolve(range.from);
              if (from.parent.isTextblock && range.from === from.start() && range.to === from.end() && from.node(-1).canReplaceWith(from.index(-1), from.indexAfter(-1), this.type)) {
                state.tr.replaceWith(from.before(), from.after(), node);
                return;
              }
              return null;
            }
            state.tr.replaceWith(range.from, range.to, node);
          },
        })];
      },
    });
  });
}
