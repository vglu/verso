import { describe, expect, it } from 'vitest';
import { createEditor, type EditorHandle } from '../src/lib/editor/createEditor';
import { pasteIntoTable } from '../src/lib/editor/livePreview';
import { toggleWrap } from '../src/lib/editor/keymap';
import { clipboardCells } from '../src/lib/editor/tableModel';
import { parseViewFully } from './support/tree';

/** Pasting into a table: when in doubt, it is plain text for the one cell. */

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

function open(doc: string): EditorHandle {
  document.body.innerHTML = '';
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const handle = createEditor({
    parent,
    doc,
    dir: '/docs',
    fileName: 'note.md',
    readerMode: false
  });
  parseViewFully(handle.view);
  return handle;
}

function enter(h: EditorHandle, row: number, col: number): HTMLTextAreaElement {
  const grid = h.view.contentDOM.querySelector('table.md-table') as HTMLTableElement;
  grid.rows[row]!.cells[col]!.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  );
  return document.activeElement as HTMLTextAreaElement;
}

function paste(area: HTMLTextAreaElement, plain: string, html = ''): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: (type: string) => (type === 'text/html' ? html : plain) }
  });
  area.dispatchEvent(event);
  return event;
}

const table = (...rows: string[]): string =>
  `<table>${rows.map((r) => `<tr><td>${r}</td></tr>`).join('')}</table>`;

/** The flavour Excel writes: a whole document around one table. */
const excel = (...rows: string[]): string =>
  `<html><head><meta charset="utf-8"><style>td{}</style></head><body>\n<!--StartFragment-->\n${table(...rows)}\n<!--EndFragment-->\n</body></html>`;

describe('what counts as a grid', () => {
  it.each([
    ['a leading tab', '\tfoo'],
    ['a trailing tab', 'foo\t'],
    ['indented code', '\tif (x) {\n\t\ty();\n\t}'],
    ['evenly indented code', '\ta();\n\tb();'],
    ['an uneven tab count', 'a\tb\nc'],
    ['a blank line among tabbed ones', 'a\tb\n\nc\td']
  ])('is not %s', (_name, text) => {
    expect(clipboardCells(text)).toBeNull();
  });

  it('is an even tab count with text at both ends', () => {
    expect(clipboardCells('a\t\tc\nd\te\tf\n')).toEqual([
      ['a', '', 'c'],
      ['d', 'e', 'f']
    ]);
  });

  it('is not prose whose HTML flavour merely contains a table', () => {
    const html = `<p>Intro</p>${table('x')}<p>Outro</p>`;
    expect(clipboardCells('Intro\nx\nOutro', html)).toBeNull();
    expect(clipboardCells('Intro\nx', `<div>Intro ${table('x')}</div>`)).toBeNull();
  });

  it('is not one table cell holding several paragraphs', () => {
    expect(clipboardCells('one\ntwo', table('<p>one</p><p>two</p>'))).toBeNull();
  });

  it('is an HTML flavour that is a table through and through', () => {
    expect(clipboardCells('a\r\nb\r\n', excel('a', 'b'))).toEqual([['a'], ['b']]);
    const sheets = `<meta charset="utf-8"><google-sheets-html-origin>${table('a', 'b')}</google-sheets-html-origin>`;
    expect(clipboardCells('a\nb', sheets)).toEqual([['a'], ['b']]);
    expect(clipboardCells('\tb\n\td', table('b', 'd'))).toEqual([
      ['', 'b'],
      ['', 'd']
    ]);
  });

  it('leaves indented text in the one cell it was pasted into', () => {
    const doc = '| a | b |\n| - | - |\n| 1 | 2 |\n';
    const h = open(doc);
    expect(paste(enter(h, 1, 0), '\tfoo').defaultPrevented).toBe(false);
    expect(h.getContent()).toBe(doc);
    h.destroy();
  });
});

describe('blank cells in a pasted column', () => {
  it('keep their place', () => {
    expect(clipboardCells('a\r\n\r\nc\r\n', excel('a', '', 'c'))).toEqual([['a'], [''], ['c']]);
    expect(clipboardCells('\na\n', excel('', 'a'))).toEqual([[''], ['a']]);
    expect(clipboardCells('a\n\n', excel('a', ''))).toEqual([['a'], ['']]);
  });

  it('do not shift the values under them up', () => {
    const h = open('| h |\n| - |\n| 1 |\n| 2 |\n| 3 |\n');
    paste(enter(h, 1, 0), 'a\r\n\r\nc\r\n', excel('a', '', 'c'));
    const rows = h.getContent().split('\n');
    expect(rows[2]).toBe('| a |');
    expect(rows[3]).toMatch(/^\| +\|$/);
    expect(rows[4]).toBe('| c |');
    h.destroy();
  });
});

describe('quotes in a pasted field', () => {
  it('stay when they do not wrap the whole field', () => {
    expect(clipboardCells('"yes", he said\tx')).toEqual([['"yes", he said', 'x']]);
    expect(clipboardCells('"open\tx\ny\tz')).toEqual([
      ['"open', 'x'],
      ['y', 'z']
    ]);
    expect(clipboardCells('5" nail\t"a" b\nc\td')).toEqual([
      ['5" nail', '"a" b'],
      ['c', 'd']
    ]);
  });

  it('are quoting when they close right before a tab, a newline or the end', () => {
    expect(clipboardCells('"a\tb"\t"say ""hi"""\n"two\nlines"\tx')).toEqual([
      ['a\tb', 'say "hi"'],
      ['two lines', 'x']
    ]);
  });
});

describe('a missing cell in a table with a row that has no pipes', () => {
  const doc = 'a | b | c\n--|---|--\n1\nlast\n\nend\n';

  it.each([
    [1, 1],
    [2, 2]
  ])('is written in row %i, column %i', (row, col) => {
    const h = open(doc);
    enter(h, row, col).blur();
    toggleWrap(h.view, '**');
    const lines = h.getContent().split('\n');
    const empty = '|  '.repeat(col - 1);
    expect(lines[row + 1]).toBe(`${row === 1 ? '1' : 'last'} ${empty}| **** |`);
    expect(lines.filter((_, i) => i !== row + 1)).toEqual(
      doc.split('\n').filter((_, i) => i !== row + 1)
    );
    h.destroy();
  });

  it('takes a paste from the toolbar too', () => {
    const h = open(doc);
    enter(h, 2, 1).blur();
    pasteIntoTable(h.view, 'x');
    expect(h.getContent().split('\n')[3]).toBe('last | x |');
    h.destroy();
  });
});
