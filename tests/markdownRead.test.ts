import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { describe, expect, it, vi } from 'vitest';
import { createEditor } from '../src/lib/editor/createEditor';
import { markdownSupport } from '../src/lib/editor/markdownLang';
import { headingLevel, hrefAt } from '../src/lib/editor/markdownRead';
import { renderDocumentHtml } from '../src/lib/export/renderHtml';

function stateOf(doc: string): EditorState {
  const state = EditorState.create({ doc, extensions: markdownSupport() });
  ensureSyntaxTree(state, doc.length, 5000);
  return state;
}

/** `^` marks the place that was clicked. */
function at(marked: string): string | null {
  const pos = marked.indexOf('^');
  return hrefAt(stateOf(marked.slice(0, pos) + marked.slice(pos + 1)), pos);
}

describe('where a link points', () => {
  it.each([
    ['see [^a](other.md)', 'other.md'],
    ['see [a](b.md "T^itle")', 'b.md'],
    ["see [^a](b.md 'T')", 'b.md'],
    ['see [^a](<my file.md>)', 'my file.md'],
    ['see [^a](https://w.org/X_(y))', 'https://w.org/X_(y)'],
    ['see <https://x^.dev>', 'https://x.dev'],
    ['see https://x^.dev.', 'https://x.dev'],
    ['[![^i](p.png)](https://x.dev)', 'https://x.dev'],
    ['[https://a.d^ev](b.md)', 'b.md'],
    ['[a](u.md) and [^b](v.md)', 'v.md'],
    ['> [**bo^ld**](q.md)', 'q.md']
  ])('%s', (source, href) => {
    expect(at(source)).toBe(href);
  });

  it.each([
    ['plain ^words'],
    ['[^a]()'],
    ['[^a][r]\n\n[r]: https://r.dev'],
    ['see www.x^.dev'],
    ['see <a^@b.com>']
  ])('follows nothing from %s', (source) => {
    expect(at(source)).toBeNull();
  });

  it('is what a Ctrl+click on a rendered link follows', () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const onLinkClick = vi.fn();
    const handle = createEditor({
      parent,
      doc: 'top\n\nsee [label](<my file.md>)\n',
      dir: '/docs',
      onLinkClick
    });

    const link = handle.view.contentDOM.querySelector('.md-link')!;
    link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, ctrlKey: true }));

    expect(onLinkClick.mock.calls[0]?.[0]).toBe('my file.md');
    handle.destroy();
    parent.remove();
  });
});

describe('a label that is itself an address', () => {
  const render = (doc: string): string => renderDocumentHtml(stateOf(doc));

  it('points where the parentheses say', () => {
    expect(render('[https://a.dev](b.md)')).toContain('<p><a href="b.md">');
  });

  it('does not become the source of a picture', () => {
    expect(render('![https://a.dev](p.png)')).toContain('src="p.png"');
  });
});

describe('heading levels', () => {
  it('reads both kinds of heading and nothing else', () => {
    expect(headingLevel('ATXHeading3')).toBe(3);
    expect(headingLevel('SetextHeading2')).toBe(2);
    expect(headingLevel('HeaderMark')).toBeNull();
  });
});
