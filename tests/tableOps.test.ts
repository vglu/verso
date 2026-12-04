import { describe, expect, it } from 'vitest';
import { undo } from '@codemirror/commands';
import { createEditor, type EditorHandle } from '../src/lib/editor/createEditor';
import { pasteIntoTable, renderedBlocks } from '../src/lib/editor/livePreview';
import type { TableMenuRequest } from '../src/lib/editor/livePreview/tableWidget';
import { toggleWrap } from '../src/lib/editor/keymap';
import { clipboardCells } from '../src/lib/editor/tableModel';
import { parseViewFully } from './support/tree';

/** Row, alignment and multi-cell paste actions of the in-grid table (ADR-003 §3). */

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const DOC = [
  'before',
  '',
  '| Name  | Role      |',
  '| :---- | --------- |',
  '| Ann   | Reviewer  |',
  '| Bo    | Dev       |',
  '',
  'after'
].join('\n');

let menu: TableMenuRequest | null = null;

function open(doc = DOC, options: { reader?: boolean; readOnly?: boolean } = {}): EditorHandle {
  document.body.innerHTML = '';
  menu = null;
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const handle = createEditor({
    parent,
    doc,
    dir: '/docs',
    fileName: 'note.md',
    readerMode: options.reader ?? false,
    readOnly: options.readOnly ?? false,
    onTableMenu: (request) => (menu = request)
  });
  parseViewFully(handle.view);
  return handle;
}

const text = (h: EditorHandle): string => h.getContent();
const lines = (h: EditorHandle): string[] => text(h).split('\n');

function cell(h: EditorHandle, row: number, col: number): HTMLTableCellElement {
  const grid = h.view.contentDOM.querySelector('table.md-table') as HTMLTableElement;
  return grid.rows[row]!.cells[col]!;
}

function field(): HTMLTextAreaElement {
  const active = document.activeElement;
  if (!(active instanceof HTMLTextAreaElement)) throw new Error('no cell has the keyboard');
  return active;
}

function enter(h: EditorHandle, row: number, col: number): HTMLTextAreaElement {
  cell(h, row, col).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  return field();
}

function where(): string {
  const td = field().closest('td, th') as HTMLTableCellElement;
  return `${(td.parentElement as HTMLTableRowElement).rowIndex}:${td.cellIndex}`;
}

function openMenu(): TableMenuRequest {
  (document.querySelector('.md-table-handle') as HTMLElement).click();
  if (!menu) throw new Error('no menu was asked for');
  return menu;
}

function pick(label: string): void {
  const item = openMenu().items.find((i) => i.label === label);
  if (!item || item.disabled) throw new Error(`not available: ${label}`);
  item.onSelect();
}

const disabled = (label: string): boolean =>
  openMenu().items.find((i) => i.label === label)!.disabled === true;

function paste(plain: string, html = ''): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: (type: string) => (type === 'text/html' ? html : plain) }
  });
  field().dispatchEvent(event);
  return event;
}

/** One action must be one undo step, and come back byte for byte. */
function undoesTo(h: EditorHandle, doc: string): void {
  expect(undo(h.view)).toBe(true);
  expect(text(h)).toBe(doc);
}

describe('rows', () => {
  it('deletes a body row and nothing else', () => {
    const h = open();
    enter(h, 1, 1);
    pick('Delete row');
    expect(text(h)).toBe(DOC.replace('| Ann   | Reviewer  |\n', ''));
    expect(where()).toBe('1:1');
    undoesTo(h, DOC);
    h.destroy();
  });

  it('deletes the last row', () => {
    const h = open();
    enter(h, 2, 0);
    pick('Delete row');
    expect(text(h)).toBe(DOC.replace('\n| Bo    | Dev       |', ''));
    expect(where()).toBe('1:0');
    expect(renderedBlocks(h.view.state)).toHaveLength(1);
    h.destroy();
  });

  it('keeps the header', () => {
    const h = open();
    enter(h, 0, 0);
    expect(disabled('Delete row')).toBe(true);
    expect(disabled('Insert row above')).toBe(true);
    h.destroy();
  });

  it('inserts a row above and below in the middle', () => {
    const h = open();
    enter(h, 2, 1);
    pick('Insert row above');
    expect(lines(h)[5]).toBe('|       |           |');
    expect(lines(h)[6]).toBe('| Bo    | Dev       |');
    expect(where()).toBe('2:1');
    undoesTo(h, DOC);
    enter(h, 1, 0);
    pick('Insert row below');
    expect(lines(h)[5]).toBe('|       |           |');
    expect(lines(h)[4]).toBe('| Ann   | Reviewer  |');
    expect(where()).toBe('2:0');
    undoesTo(h, DOC);
    h.destroy();
  });

  it('inserts below the header after the delimiter, in a quoted table too', () => {
    const doc = '> a | b\n> --- | ---\n> 1 | 2\n';
    const h = open(doc);
    enter(h, 0, 0);
    pick('Insert row below');
    expect(lines(h)[1]).toBe('> --- | ---');
    expect(lines(h)[2]).toMatch(/^> \|/);
    expect(lines(h)[3]).toBe('> 1 | 2');
    expect(h.view.contentDOM.querySelectorAll('tbody tr')).toHaveLength(2);
    undoesTo(h, doc);
    h.destroy();
  });
});

describe('column alignment', () => {
  const cases = [
    ['Align left', '| :---- | :-------- |'],
    ['Align center', '| :---- | :-------: |'],
    ['Align right', '| :---- | --------: |']
  ] as const;

  it.each(cases)('%s changes only the delimiter cell', (label, delimiter) => {
    const h = open();
    enter(h, 1, 1);
    pick(label);
    expect(lines(h)[3]).toBe(delimiter);
    expect(text(h).replace(delimiter, '| :---- | --------- |')).toBe(DOC);
    expect(where()).toBe('1:1');
    undoesTo(h, DOC);
    h.destroy();
  });

  it('removes an alignment and marks the current one', () => {
    const h = open();
    enter(h, 1, 0);
    const checked = openMenu()
      .items.filter((i) => i.checked)
      .map((i) => i.label);
    expect(checked).toEqual(['Align left']);
    pick('No alignment');
    expect(lines(h)[3]).toBe('| ----- | --------- |');
    expect(cell(h, 1, 0).style.textAlign).toBe('');
    h.destroy();
  });

  it('grows a delimiter cell too short for the markers', () => {
    const h = open('a|b\n-|-\n1|2\n');
    enter(h, 1, 0);
    pick('Align center');
    expect(lines(h)[1]).toBe(':-:|-');
    h.destroy();
  });
});

describe('pasting several cells', () => {
  it('fills from the focused cell with TSV, growing rows and columns', () => {
    const h = open();
    enter(h, 2, 1);
    const event = paste('x\ty\r\nz\tw|v\r\n');
    expect(event.defaultPrevented).toBe(true);
    expect(lines(h)[2]).toBe('| Name  | Role      |   |');
    expect(lines(h)[3]).toBe('| :---- | --------- | --- |');
    expect(lines(h)[4]).toBe('| Ann   | Reviewer  |   |');
    expect(lines(h)[5]).toMatch(/^\| Bo {4}\| x +\| y +\|$/);
    expect(lines(h)[6]).toMatch(/^\| +\| z +\| w\\\|v +\|$/);
    expect(lines(h).slice(0, 2)).toEqual(['before', '']);
    expect(lines(h).slice(7)).toEqual(['', 'after']);
    expect(where()).toBe('2:1');
    expect(field().value).toBe('x');
    undoesTo(h, DOC);
    h.destroy();
  });

  it('fills from a pipe table, dropping its delimiter', () => {
    const h = open();
    enter(h, 1, 0);
    paste('| p | q |\n|---|---|\n| r | s |');
    expect(lines(h)[4]).toMatch(/^\| p +\| q +\|$/);
    expect(lines(h)[5]).toMatch(/^\| r +\| s +\|$/);
    expect(lines(h)).toHaveLength(DOC.split('\n').length);
    undoesTo(h, DOC);
    h.destroy();
  });

  it('keeps cells the clipboard does not cover byte for byte', () => {
    const doc = '|a|b|c|\n|-|-|-|\n|1|  2  |3|\n';
    const h = open(doc);
    enter(h, 0, 0);
    paste('A\tb');
    expect(text(h)).toBe(doc.replace('|a|', '|A|'));
    h.destroy();
  });

  it('fills short rows and a new header column', () => {
    const doc = '| a | b |\n| - | - |\n| 1 |\n';
    const h = open(doc);
    enter(h, 0, 1);
    paste('B\tC\n2\t3');
    expect(h.view.contentDOM.querySelectorAll('thead th')).toHaveLength(3);
    expect([...h.view.contentDOM.querySelectorAll('tbody td')].map((n) => n.textContent)).toEqual([
      '1',
      '2',
      '3'
    ]);
    expect(renderedBlocks(h.view.state)).toHaveLength(1);
    undoesTo(h, doc);
    h.destroy();
  });

  it('takes a spreadsheet column apart, but leaves ordinary lines as one text', () => {
    const column = '<table><tr><td>a</td></tr><tr><td>b</td></tr></table>';
    expect(clipboardCells('a\nb\n', column)).toEqual([['a'], ['b']]);
    expect(clipboardCells('a\nb')).toBeNull();
    expect(clipboardCells('plain')).toBeNull();
    expect(clipboardCells('one\n', column)).toBeNull();
    expect(clipboardCells('"two\nlines"\tx')).toEqual([['two lines', 'x']]);
    const h = open();
    enter(h, 1, 0);
    expect(paste('hello').defaultPrevented).toBe(false);
    h.destroy();
  });

  it('works through the toolbar paste too', () => {
    const h = open();
    enter(h, 1, 0).blur();
    expect(pasteIntoTable(h.view, 'k\tl')).toBe(true);
    expect(lines(h)[4]).toMatch(/^\| k +\| l +\|$/);
    undoesTo(h, DOC);
    h.destroy();
  });
});

describe('the menu', () => {
  it('opens from the keyboard without animation', () => {
    const h = open();
    enter(h, 1, 0).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })
    );
    expect(menu?.instant).toBe(true);
    menu = null;
    field().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })
    );
    expect(menu).not.toBeNull();
    h.destroy();
  });

  it('leaves the cell open while the menu has the keyboard', () => {
    const h = open();
    const area = enter(h, 1, 0);
    openMenu();
    area.blur();
    expect(area.isConnected).toBe(true);
    area.focus();
    area.blur();
    expect(area.isConnected).toBe(false);
    h.destroy();
  });

  it('is not offered while reading or for a read-only file', () => {
    for (const options of [{ reader: true }, { readOnly: true }]) {
      const h = open(DOC, options);
      cell(h, 1, 0).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      expect(document.querySelector('.md-table-handle')).toBeNull();
      h.destroy();
    }
  });

  it('does nothing once Reading Mode has come on', () => {
    const h = open();
    enter(h, 1, 0);
    const item = openMenu().items.find((i) => i.label === 'Delete row')!;
    h.setReaderMode(true);
    item.onSelect();
    expect(text(h)).toBe(DOC);
    h.destroy();
  });
});

describe('a cell the row does not have yet', () => {
  const short = 'top\n\n| a | b | c |\n| - | - | - |\n| 1 |\n\nend\n';

  it('takes the editor selection, so paste lands in it', () => {
    const h = open(short);
    h.view.dispatch({ selection: { anchor: 0 } });
    enter(h, 1, 2);
    expect(h.view.state.selection.main.head).toBe(short.indexOf('| 1 |') + 5);
    field().blur();
    expect(pasteIntoTable(h.view, 'a|b')).toBe(true);
    expect(lines(h)[4]).toBe('| 1 |  | a\\|b |');
    expect(text(h).startsWith('top\n')).toBe(true);
    h.destroy();
  });

  it('comes back to that cell when the editor gets the keyboard again', async () => {
    const h = open(short);
    enter(h, 1, 2).blur();
    h.focus();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(where()).toBe('1:2');
    expect(text(h)).toBe(short);
    h.destroy();
  });

  it('is written in full by a formatting command', () => {
    const h = open(short);
    enter(h, 1, 1).blur();
    toggleWrap(h.view, '**');
    expect(lines(h)[4]).toBe('| 1 | **** |');
    expect(h.view.state.selection.main.head).toBe(text(h).indexOf('****') + 2);
    h.destroy();
  });

  it('is forgotten once the selection moves on', () => {
    const h = open(short);
    enter(h, 1, 2).blur();
    h.view.dispatch({ selection: { anchor: 0 } });
    expect(pasteIntoTable(h.view, 'x')).toBe(false);
    expect(text(h)).toBe(short);
    h.destroy();
  });
});
