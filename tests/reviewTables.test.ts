import { describe, expect, it } from 'vitest';
import { EditorSelection } from '@codemirror/state';
import { createEditor, type EditorHandle } from '../src/lib/editor/createEditor';
import {
  insertCodeBlock,
  insertDiagram,
  insertMath,
  insertRule,
  insertTable,
  setHeading,
  toggleList,
  toggleQuote
} from '../src/lib/editor/format';
import { renderedBlocks } from '../src/lib/editor/livePreview';
import { appendRow, readGrid } from '../src/lib/editor/tableModel';
import { parseViewFully } from './support/tree';

/** Table editing defects found by review. */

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

function enter(h: EditorHandle, row: number, col: number, table = 0): HTMLTextAreaElement {
  const grid = h.view.contentDOM.querySelectorAll('table.md-table')[table] as HTMLTableElement;
  grid.rows[row]!.cells[col]!.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  );
  return document.activeElement as HTMLTextAreaElement;
}

function type(area: HTMLTextAreaElement, value: string): void {
  area.setRangeText(value, area.selectionStart, area.selectionEnd, 'end');
  area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
}

const tablesOf = (h: EditorHandle) =>
  renderedBlocks(h.view.state).filter((b) => b.kind === 'table');
const cellsOfRow = (h: EditorHandle, line: number): number =>
  readGrid(h.getContent().split('\n').slice(0, 3).join('\n'), 0)!.rows[line]!.cells.length;

describe('a backslash next to an escaped pipe', () => {
  const doc = '| h | k |\n| - | - |\n| a\\|b | z |\n';

  it('does not split the cell when typed, nor lose text on the next keystroke', () => {
    const h = open(doc);
    const area = enter(h, 1, 0);
    expect(area.value).toBe('a|b');
    area.setSelectionRange(1, 1);
    type(area, '\\');
    expect(cellsOfRow(h, 1)).toBe(2);
    expect(h.getContent().split('\n')[2]).toBe('| a\\\\\\|b | z |');
    type(area, 'c');
    expect(cellsOfRow(h, 1)).toBe(2);
    expect(h.getContent()).toMatch(/b \| z \|/);
    h.destroy();
  });

  it('does not split the cell when one is deleted', () => {
    const h = open('| h | k |\n| - | - |\n| a\\\\\\|b | z |\n');
    const area = enter(h, 1, 0);
    expect(area.value).toBe('a\\\\|b');
    area.setSelectionRange(1, 2);
    type(area, '');
    expect(cellsOfRow(h, 1)).toBe(2);
    expect(h.getContent().split('\n')[2]).toBe('| a\\|b | z |');
    expect(area.value).toBe('a|b');
    h.destroy();
  });
});

describe('a header cell that exists only because a body row is longer', () => {
  it('extends the delimiter with it, so the table survives', () => {
    const h = open('| a |\n| - |\n| 1 | 2 |\n');
    const area = enter(h, 0, 1);
    type(area, 'b');
    expect(h.getContent()).toBe('| a | b |\n| - | --- |\n| 1 | 2 |\n');
    expect(tablesOf(h)).toHaveLength(1);
    type(area, 'c');
    expect(h.getContent().split('\n')[0]).toBe('| a | bc |');
    h.destroy();
  });

  it('does so for a table without outer pipes', () => {
    const h = open('a | b\n--- | ---\n1 | 2 | 3 | 4\n');
    type(enter(h, 0, 3), 'd');
    expect(tablesOf(h)).toHaveLength(1);
    expect(readGrid(tablesOf(h)[0]!.source, 0)!.delimiter.cells).toHaveLength(4);
    h.destroy();
  });
});

describe('block commands with the caret in a table', () => {
  const doc = 'x\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nafter\n';
  const commands = {
    heading: (h: EditorHandle) => setHeading(h.view, 1),
    list: (h: EditorHandle) => toggleList(h.view, 'bullet'),
    quote: (h: EditorHandle) => toggleQuote(h.view),
    code: (h: EditorHandle) => insertCodeBlock(h.view),
    rule: (h: EditorHandle) => insertRule(h.view),
    table: (h: EditorHandle) => insertTable(h.view),
    math: (h: EditorHandle) => insertMath(h.view),
    diagram: (h: EditorHandle) => insertDiagram(h.view)
  };

  for (const [name, command] of Object.entries(commands)) {
    it(`${name} changes nothing`, () => {
      const h = open(doc);
      h.view.dispatch({ selection: EditorSelection.cursor(doc.indexOf('1')) });
      command(h);
      expect(h.getContent()).toBe(doc);
      h.destroy();
    });
  }
});

describe('paste and drop on the blank line under a table', () => {
  const doc = '| a |\n| - |\n| 1 |\n\nafter';
  const blank = doc.indexOf('\n\n') + 1;

  for (const userEvent of ['input.paste', 'input.drop']) {
    it(`${userEvent} stays out of the table`, () => {
      const h = open(doc);
      h.view.dispatch({
        changes: { from: blank, insert: 'text' },
        selection: { anchor: blank + 4 },
        userEvent
      });
      expect(h.getContent()).toBe('| a |\n| - |\n| 1 |\n\ntext\nafter');
      expect(h.view.state.selection.main.head).toBe(blank + 5);
      h.destroy();
    });
  }

  it('leaves a pasted row to join the table', () => {
    const h = open(doc);
    h.view.dispatch({ changes: { from: blank, insert: '| 2 |' }, userEvent: 'input.paste' });
    expect(h.getContent()).toBe('| a |\n| - |\n| 1 |\n| 2 |\nafter');
    h.destroy();
  });
});

describe('text still being composed', () => {
  const doc = '| a | b |\n| - | - |\n| 1 | 2 |\n\n| c |\n| - |\n| 3 |\n';

  function compose(area: HTMLTextAreaElement, value: string): void {
    area.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    area.value = value;
    area.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  }

  it('is written when another cell is clicked', () => {
    const h = open(doc);
    compose(enter(h, 1, 0), '1に');
    enter(h, 1, 1);
    expect(h.getContent()).toBe(doc.replace('| 1 |', '| 1に |'));
    expect((document.activeElement as HTMLTextAreaElement).value).toBe('2');
    h.destroy();
  });

  it('is written when a cell of another table is clicked', () => {
    const h = open(doc);
    compose(enter(h, 1, 0), '1に');
    enter(h, 1, 0, 1);
    expect(h.getContent()).toBe(doc.replace('| 1 |', '| 1に |'));
    expect((document.activeElement as HTMLTextAreaElement).value).toBe('3');
    h.destroy();
  });
});

describe('replacing the whole document', () => {
  it('works on a document with a table', () => {
    const doc = '| a |\n| - |\n| 1 |\n';
    const h = open(doc);
    h.replaceAll('formatted\n');
    expect(h.getContent()).toBe('formatted\n');
    h.destroy();
  });

  it('is still refused while reading', () => {
    const doc = '| a |\n| - |\n| 1 |\n';
    const h = open(doc);
    h.setReaderMode(true);
    h.replaceAll('formatted\n');
    expect(h.getContent()).toBe(doc);
    h.destroy();
  });
});

describe('a row added after one with a single backtick', () => {
  it('is shaped like the row as the grid reads it', () => {
    const source = '| a | b |\n| - | - |\n| x` | y |';
    const change = appendRow(readGrid(source, 0)!, source) as { insert: string };
    expect(change.insert).toBe('\n|    |   |');
  });
});
