import { describe, expect, it } from 'vitest';
import { redo, undo } from '@codemirror/commands';
import { EditorSelection } from '@codemirror/state';
import { stepUpIntoBlock } from '../src/lib/editor/blockNav';
import { createEditor, type EditorHandle } from '../src/lib/editor/createEditor';
import { renderedBlocks } from '../src/lib/editor/livePreview';
import { editingField } from '../src/lib/editor/livePreview/editing';
import { spaceAfterTable } from '../src/lib/editor/livePreview';
import type { TableMenuRequest } from '../src/lib/editor/livePreview/tableWidget';
import { parseViewFully } from './support/tree';

/**
 * ADR-003 §3: a table is edited in the rendered grid, and every keystroke is a
 * targeted change to the table's own range in the Markdown text.
 */

const DOC = [
  'before **bold**',
  '',
  '| Name  | Role      |',
  '| ----- | --------- |',
  '| Ann   | Reviewer  |',
  '| Bo    |           |',
  '',
  'after'
].join('\n');

// jsdom lays nothing out; the editor's measure pass asks for these anyway.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

let menu: TableMenuRequest | null = null;

function pick(label: string): void {
  (document.querySelector('.md-table-handle') as HTMLElement).click();
  menu!.items.find((item) => item.label === label)!.onSelect();
}

function open(doc = DOC, options: { reader?: boolean; readOnly?: boolean } = {}): EditorHandle {
  document.body.innerHTML = '';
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

function cell(h: EditorHandle, row: number, col: number, table = 0): HTMLTableCellElement {
  const grid = h.view.contentDOM.querySelectorAll('table.md-table')[table] as HTMLTableElement;
  return grid.rows[row]!.cells[col]!;
}

function press(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function enter(h: EditorHandle, row: number, col: number, table = 0): HTMLTextAreaElement {
  cell(h, row, col, table).dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  );
  return field();
}

function field(): HTMLTextAreaElement {
  const active = document.activeElement;
  if (!(active instanceof HTMLTextAreaElement)) throw new Error('no cell has the keyboard');
  return active;
}

function where(): string {
  const td = field().closest('td, th') as HTMLTableCellElement;
  const tr = td.parentElement as HTMLTableRowElement;
  return `${tr.rowIndex}:${td.cellIndex}`;
}

/** What a keystroke does to a textarea, without a real keyboard. */
function type(value: string, area = field()): void {
  area.setRangeText(value, area.selectionStart, area.selectionEnd, 'end');
  area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
}

function setValue(value: string): void {
  const area = field();
  area.value = value;
  area.setSelectionRange(value.length, value.length);
  area.dispatchEvent(new InputEvent('input', { bubbles: true }));
}

describe('typing in a cell', () => {
  it('opens the clicked cell with its source and keeps the grid', () => {
    const h = open();
    const area = enter(h, 1, 1);
    expect(area.value).toBe('Reviewer');
    expect(h.view.contentDOM.querySelector('table.md-table')).not.toBeNull();
    expect(h.view.contentDOM.querySelector('.md-table-src')).toBeNull();
    h.destroy();
  });

  it('writes every keystroke into that range and nowhere else', () => {
    const h = open();
    const area = enter(h, 1, 0);
    area.setSelectionRange(3, 3);
    type('a');
    expect(text(h)).toBe(DOC.replace('| Ann   |', '| Anna   |'));
    type(' ');
    type('B');
    expect(text(h)).toBe(DOC.replace('| Ann   |', '| Anna B   |'));
    expect(field()).toBe(area);
    expect(area.value).toBe('Anna B');
    h.destroy();
  });

  it('keeps the CodeMirror selection on the textarea caret', () => {
    const h = open();
    enter(h, 1, 0).setSelectionRange(3, 3);
    type('!');
    expect(h.view.state.selection.main.head).toBe(DOC.indexOf('Ann') + 4);
    h.destroy();
  });

  it('can be undone and redone from inside the cell', () => {
    const h = open();
    enter(h, 1, 1);
    setValue('Boss');
    press(field(), 'z', { ctrlKey: true });
    expect(text(h)).toBe(DOC);
    expect(field().value).toBe('Reviewer');
    press(field(), 'y', { ctrlKey: true });
    expect(text(h)).toContain('| Boss  |');
    expect(field().value).toBe('Boss');
    expect(undo(h.view)).toBe(true);
    expect(redo(h.view)).toBe(true);
    h.destroy();
  });

  it('turns the native menu undo into a document undo', () => {
    const h = open();
    enter(h, 1, 1);
    setValue('x');
    const event = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'historyUndo'
    });
    field().dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(text(h)).toBe(DOC);
    h.destroy();
  });

  it('escapes a typed pipe and shows it as a pipe', () => {
    const h = open();
    enter(h, 1, 0);
    type('x');
    setValue('a|b');
    expect(text(h)).toContain('| a\\|b   | Reviewer  |');
    expect(field().value).toBe('a|b');
    expect(renderedBlocks(h.view.state)).toHaveLength(1);
    expect(cell(h, 1, 1).textContent).toBe('Reviewer');
    h.destroy();
  });

  it('types into an empty cell with padding', () => {
    const h = open();
    expect(enter(h, 2, 1).value).toBe('');
    type('Dev');
    expect(text(h).split('\n')[5]).toMatch(/^\| Bo {4}\| Dev +\|$/);
    h.destroy();
  });

  it('turns pasted line breaks into spaces', () => {
    const h = open();
    enter(h, 1, 0);
    setValue('one\r\ntwo\nthree');
    expect(field().value).toBe('one two three');
    expect(text(h)).toContain('| one two three   |');
    h.destroy();
  });

  it('waits for the end of a composition before writing', () => {
    const h = open();
    const area = enter(h, 1, 0);
    area.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    area.value = 'Annに';
    area.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    expect(text(h)).toBe(DOC);
    area.value = 'Ann日';
    area.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    expect(text(h)).toContain('| Ann日   |');
    expect(area.value).toBe('Ann日');
    h.destroy();
  });

  it('does not reveal source elsewhere while a cell is open', () => {
    const h = open();
    enter(h, 1, 0);
    type('a');
    expect(h.view.state.field(editingField, false)).toBe(false);
    h.destroy();
  });
});

describe('moving around the grid', () => {
  it('Tab and Shift+Tab walk the cells', () => {
    const h = open();
    enter(h, 0, 0);
    press(field(), 'Tab');
    expect(where()).toBe('0:1');
    press(field(), 'Tab');
    expect(where()).toBe('1:0');
    press(field(), 'Tab', { shiftKey: true });
    expect(where()).toBe('0:1');
    expect(text(h)).toBe(DOC);
    h.destroy();
  });

  it('Tab past the last cell adds one row', () => {
    const h = open();
    enter(h, 2, 1);
    press(field(), 'Tab');
    expect(where()).toBe('3:0');
    const lines = text(h).split('\n');
    expect(lines).toHaveLength(DOC.split('\n').length + 1);
    expect(lines[6]).toBe('|       |           |');
    h.destroy();
  });

  it('Enter goes down, and adds a row at the end', () => {
    const h = open();
    enter(h, 0, 1);
    press(field(), 'Enter');
    expect(where()).toBe('1:1');
    press(field(), 'Enter');
    press(field(), 'Enter');
    expect(where()).toBe('3:1');
    expect(renderedBlocks(h.view.state)[0]!.source.split('\n')).toHaveLength(5);
    h.destroy();
  });

  it('arrows cross cells at the ends of the text', () => {
    const h = open();
    const area = enter(h, 1, 0);
    area.setSelectionRange(3, 3);
    press(area, 'ArrowRight');
    expect(where()).toBe('1:1');
    expect(field().selectionStart).toBe(0);
    press(field(), 'ArrowLeft');
    expect(where()).toBe('1:0');
    press(field(), 'ArrowDown');
    expect(where()).toBe('2:0');
    press(field(), 'ArrowUp');
    expect(where()).toBe('1:0');
    h.destroy();
  });

  it('leaves arrows alone inside the text', () => {
    const h = open();
    const area = enter(h, 1, 0);
    area.setSelectionRange(1, 1);
    expect(press(area, 'ArrowRight').defaultPrevented).toBe(false);
    expect(where()).toBe('1:0');
    h.destroy();
  });

  it('Escape leaves the table for the line after it', () => {
    const h = open();
    enter(h, 1, 0);
    press(field(), 'Escape');
    expect(document.activeElement).toBe(h.view.contentDOM);
    const line = h.view.state.doc.lineAt(h.view.state.selection.main.head);
    expect(line.number).toBe(7);
    expect(h.view.contentDOM.querySelector('textarea')).toBeNull();
    expect(text(h)).toBe(DOC);
    h.destroy();
  });

  it('never changes the file when the table ends the document', () => {
    const doc = 'x\n\n| a | b |\n| - | - |\n| 1 | 2 |';
    const h = open(doc);
    enter(h, 1, 1);
    press(field(), 'Escape');
    expect(text(h)).toBe(doc);
    expect(h.view.state.selection.main.head).toBeLessThan(doc.indexOf('| a'));
    h.destroy();
  });

  it('keeps what is typed after the table out of the table', () => {
    const h = open();
    const blank = h.view.state.doc.line(7).from;
    const spec = spaceAfterTable(h.view.state, blank, blank, 'n');
    expect(spec).not.toBeNull();
    h.view.dispatch(spec!);
    expect(text(h)).toContain('|           |\n\nn\nafter');
    expect(spaceAfterTable(h.view.state, 0, 0, 'n')).toBeNull();
    expect(spaceAfterTable(h.view.state, blank, blank, '| x')).toBeNull();
    h.destroy();
  });

  it('moves a caret that lands inside the table into its cell', async () => {
    const h = open();
    h.focus();
    h.view.dispatch({ selection: EditorSelection.cursor(DOC.indexOf('Reviewer') + 2) });
    await Promise.resolve();
    expect(where()).toBe('1:1');
    expect(field().selectionStart).toBe(2);
    h.destroy();
  });

  it('enters from below at the first cell of the last row', async () => {
    const h = open();
    h.focus();
    h.view.dispatch({ selection: EditorSelection.cursor(h.view.state.doc.line(7).from) });
    expect(stepUpIntoBlock(h.view)).toBe(true);
    await Promise.resolve();
    expect(where()).toBe('2:0');
    h.destroy();
  });

  it('marks the cell holding a selection made from outside', () => {
    const h = open();
    const from = DOC.indexOf('Reviewer');
    h.view.dispatch({ selection: EditorSelection.range(from, from + 3) });
    expect(cell(h, 1, 1).classList.contains('md-cell-hit')).toBe(true);
    h.destroy();
  });
});

describe('shapes people actually write', () => {
  it('edits a table without outer pipes', () => {
    const doc = 'a | b\n--- | ---\n1 | 2\n';
    const h = open(doc);
    enter(h, 1, 1);
    type('0');
    expect(text(h)).toBe('a | b\n--- | ---\n1 | 20\n');
    h.destroy();
  });

  it('keeps both columns when an edge cell of such a table is emptied', () => {
    const h = open('a | b\n--- | ---\n1 | 2\n');
    enter(h, 1, 0);
    setValue('');
    expect(field().isConnected).toBe(true);
    expect(cell(h, 1, 1).textContent).toBe('2');
    enter(h, 1, 1);
    setValue('');
    expect(cell(h, 1, 1)).toBeDefined();
    expect(renderedBlocks(h.view.state)).toHaveLength(1);
    expect(h.view.contentDOM.querySelectorAll('tbody td')).toHaveLength(2);
    h.destroy();
  });

  it('does not let a first cell turn its row into a list', () => {
    const h = open('a | b\n--- | ---\n1 | 2\n');
    enter(h, 0, 0);
    setValue('- a');
    expect(text(h).split('\n')[0]).toBe('| - a | b');
    expect(renderedBlocks(h.view.state).filter((b) => b.kind === 'table')).toHaveLength(1);
    expect(field().value).toBe('- a');
    h.destroy();
  });

  it('edits a table inside a quote and keeps the quote', () => {
    const doc = '> | a | b |\n> | - | - |\n> | 1 | 2 |\n\nend\n';
    const h = open(doc);
    expect(h.view.contentDOM.querySelectorAll('tbody td')).toHaveLength(2);
    expect(h.view.contentDOM.querySelector('.md-table-quoted')).not.toBeNull();
    enter(h, 1, 1);
    type('!');
    expect(text(h)).toBe(doc.replace('| 2 |', '| 2! |'));
    press(field(), 'Tab');
    expect(text(h).split('\n')[3]).toBe('> |   |    |');
    h.destroy();
  });

  it('edits a table inside a list item', () => {
    const doc = '- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n';
    const h = open(doc);
    enter(h, 1, 0);
    press(field(), 'Enter');
    expect(text(h).split('\n')[5]).toBe('  |   |   |');
    h.destroy();
  });

  it('fills a cell a short row does not have yet', () => {
    const h = open('| a | b | c |\n| - | - | - |\n| 1 |\n');
    enter(h, 1, 2);
    type('z');
    expect(text(h).split('\n')[2]).toBe('| 1 |  | z |');
    expect(field().value).toBe('z');
    h.destroy();
  });

  it('does not merge cells when a backtick is typed', () => {
    const h = open('| a | b |\n| - | - |\n| 1 | `x` |\n');
    enter(h, 1, 0);
    type('`');
    expect(cell(h, 1, 1).textContent).toBe('x');
    h.destroy();
  });

  it('inserts and deletes a column with targeted changes', () => {
    const h = open();
    enter(h, 1, 0);
    pick('Add column to the right');
    expect(text(h)).toContain('| Name  |   | Role      |');
    expect(text(h)).toContain('| ----- | --- | --------- |');
    expect(where()).toBe('1:1');
    pick('Delete column');
    expect(text(h)).toBe(DOC);
    h.destroy();
  });
});

describe('reading, read-only and source mode', () => {
  it('offers no editing while reading', () => {
    const h = open(DOC, { reader: true });
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    cell(h, 1, 0).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(h.view.contentDOM.querySelector('textarea')).toBeNull();
    h.destroy();
  });

  it('offers no editing for a read-only file', () => {
    const h = open(DOC, { readOnly: true });
    cell(h, 1, 0).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(h.view.contentDOM.querySelector('textarea')).toBeNull();
    h.destroy();
  });

  it('closes the open cell when reading mode comes on', () => {
    const h = open();
    enter(h, 1, 0);
    h.setReaderMode(true);
    expect(h.view.contentDOM.querySelector('textarea')).toBeNull();
    expect(cell(h, 1, 0).textContent).toBe('Ann');
    h.destroy();
  });

  it('shows the pipes in source mode', () => {
    const h = open();
    h.setSourceMode(true);
    expect(h.view.contentDOM.querySelector('table')).toBeNull();
    h.destroy();
  });

  it('survives the file being reloaded under an open cell', () => {
    const h = open();
    const area = enter(h, 1, 0);
    const next = DOC.replace('Ann', 'Zed');
    h.setContent(next);
    area.dispatchEvent(new InputEvent('input', { bubbles: true }));
    expect(text(h)).toBe(next);
    h.destroy();
  });

  it('follows an edit made elsewhere while a cell is open', () => {
    const h = open();
    enter(h, 1, 0);
    h.view.dispatch({ changes: { from: 0, insert: 'new line\n' } });
    expect(field().value).toBe('Ann');
    type('a');
    expect(text(h)).toBe('new line\n' + DOC.replace('| Ann   |', '| Anna   |'));
    h.destroy();
  });
});

describe('a large table', () => {
  it('patches only the edited cell', () => {
    const rows = Array.from({ length: 600 }, (_, i) => `| r${i} | v${i} |`);
    const h = open(['| a | b |', '| - | - |', ...rows].join('\n'));
    const untouched = cell(h, 500, 1).firstChild;
    enter(h, 300, 0);
    type('!');
    expect(cell(h, 500, 1).firstChild).toBe(untouched);
    expect(text(h)).toContain('| r299! | v299 |');
    h.destroy();
  });
});
