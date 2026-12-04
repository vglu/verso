import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { parseFully } from './support/tree';
import { markdownSupport } from '../src/lib/editor/markdownLang';
import { renderDocumentHtml } from '../src/lib/export/renderHtml';
import { extractOutline } from '../src/lib/editor/outline';

/** Places where the page said something the document did not. */
const stateOf = (doc: string): EditorState =>
  parseFully(EditorState.create({ doc, extensions: [markdownSupport()] }));
const html = (doc: string): string => renderDocumentHtml(stateOf(doc));

describe('quotes and headings', () => {
  it('prints no quote marks inside a quote of several lines', () => {
    expect(html('> line one\n> line two\n')).not.toContain('&gt;');
  });

  it('prints no closing hashes', () => {
    expect(html('## Title ##\n')).toContain('<h2>Title</h2>');
  });

  it('keeps every line of code inside a quote', () => {
    const out = html('> ```js\n> const a = 1;\n> const b = 2;\n> ```\n');
    expect(out).toContain('const a = 1;\nconst b = 2;');
    expect(out).not.toContain('&gt;');
  });
});

describe('tables', () => {
  it('keeps an empty cell in its column', () => {
    const out = html('| a | b | c |\n| - | - | - |\n| 1 |   | 3 |\n').replace(/\n/g, '');
    expect(out).toContain('<tr><td>1</td><td></td><td>3</td></tr>');
  });

  it('does the same without outer pipes', () => {
    const out = html('a | b | c\n--|---|---\n1 |   | 3\n').replace(/\n/g, '');
    expect(out).toContain('<tr><td>1</td><td></td><td>3</td></tr>');
  });
});

describe('reference links', () => {
  it('goes where the definition says', () => {
    const out = html(
      '[docs][d] and [Home] and ![pic][p]\n\n[d]: https://a.dev\n[home]: https://h.dev\n[p]: cat.png\n'
    );
    expect(out).toContain('<a href="https://a.dev">docs</a>');
    expect(out).toContain('<a href="https://h.dev">Home</a>');
    expect(out).toContain('<img src="cat.png" alt="pic">');
  });

  it('leaves brackets that are not a link as they were written', () => {
    expect(html('see [note] below\n')).toContain('see [note] below');
  });
});

describe('the outline', () => {
  const texts = (doc: string) => extractOutline(stateOf(doc)).map((i) => i.text);

  it('keeps underscores and asterisks that are part of the words', () => {
    expect(texts('# Set max_batch_size and CUST_TRANS_OPEN\n\n# 2 * 3 * 4\n')).toEqual([
      'Set max_batch_size and CUST_TRANS_OPEN',
      '2 * 3 * 4'
    ]);
  });

  it('still drops the syntax', () => {
    expect(texts('## **Bold** _it_ `code` [link](https://x.dev) ~~no~~ ##\n')).toEqual([
      'Bold it code link no'
    ]);
  });
});
