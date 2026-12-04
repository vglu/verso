import { EditorSelection, type EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { setEditing } from './livePreview/editing';
import { isDelimiterRow } from './livePreview/table';
import { appendRow as newRow, PREFIX, readGrid, type GridCell } from './tableModel';

/**
 * Moving around a table by keyboard, over the source text.
 *
 * The table on screen is a rendering; the file is still a handful of lines
 * with pipes in them. Everything here works on those lines and moves only the
 * caret — with one exception, adding a row, which copies the shape of the row
 * above it rather than reformatting anything. Where the cells are is the table
 * model's answer, the same one the rendered grid edits by. A table nobody has touched must
 * come back out of the editor byte for byte, however crooked its pipes are.
 */

export type TableCell = GridCell;

export interface TableRow {
  from: number;
  to: number;
  cells: TableCell[];
}

export interface TableRegion {
  from: number;
  to: number;
  /** Header and body rows. The delimiter row is not one you can type in. */
  rows: TableRow[];
}

/** Any pipe that is not escaped: GFM splits on those, code span or not. */
function looksLikeRow(text: string): boolean {
  return /(?<!\\)(?:\\\\)*\|/.test(text);
}

/** A line without its quote markers and indentation, and how deeply quoted. */
function unquote(text: string): { depth: number; body: string } {
  const prefix = PREFIX.exec(text)![0];
  return { depth: prefix.split('>').length - 1, body: text.slice(prefix.length) };
}

/**
 * The table the given position sits in, or null.
 *
 * Found by looking at the text rather than the syntax tree: this runs on every
 * Tab, and the tree for a large document is parsed lazily, so asking it here
 * would mean either a stall or a wrong answer.
 */
export function tableRegionAt(state: EditorState, pos: number): TableRegion | null {
  const line = state.doc.lineAt(pos);
  if (!looksLikeRow(line.text)) return null;

  // A table ends where its quote does.
  const { depth } = unquote(line.text);
  const joins = (n: number): boolean => {
    const { text } = state.doc.line(n);
    return looksLikeRow(text) && unquote(text).depth === depth;
  };
  let first = line.number;
  while (first > 1 && joins(first - 1)) first -= 1;
  let last = line.number;
  while (last < state.doc.lines && joins(last + 1)) last += 1;

  // The delimiter row is what makes a run of pipes a table; the row above it
  // is the header. Anything before that is a paragraph that happens to touch.
  let delimiter = -1;
  for (let n = first + 1; n <= last; n++) {
    if (isDelimiterRow(unquote(state.doc.line(n).text).body)) {
      delimiter = n;
      break;
    }
  }
  if (delimiter < 0) return null;

  const start = delimiter - 1;
  if (line.number < start) return null;

  const from = state.doc.line(start).from;
  const to = state.doc.line(last).to;
  const grid = readGrid(state.doc.sliceString(from, to), from);
  if (!grid) return null;

  const rows = grid.rows.map((row) => {
    const l = state.doc.lineAt(row.from);
    return { from: l.from, to: l.to, cells: row.cells };
  });
  return { from, to, rows };
}

/** Where the caret is in the grid, clamped to the nearest cell on its row. */
function locate(region: TableRegion, pos: number): { row: number; col: number } | null {
  const rowIndex = region.rows.findIndex((r) => pos >= r.from && pos <= r.to);
  if (rowIndex < 0) return null;

  const cells = region.rows[rowIndex]!.cells;
  if (cells.length === 0) return null;

  let col = cells.findIndex((c) => pos >= c.segFrom && pos <= c.segTo);
  if (col < 0) col = pos < cells[0]!.segFrom ? 0 : cells.length - 1;
  return { row: rowIndex, col };
}

/** The next cell in reading order, or null at either end of the table. */
export function cellStep(region: TableRegion, pos: number, dir: 1 | -1): TableCell | null {
  const at = locate(region, pos);
  if (!at) return null;

  let { row, col } = at;
  col += dir;
  while (col < 0 || col >= (region.rows[row]?.cells.length ?? 0)) {
    row += dir;
    const next = region.rows[row];
    if (!next || next.cells.length === 0) return null;
    col = dir === 1 ? 0 : next.cells.length - 1;
  }

  return region.rows[row]?.cells[col] ?? null;
}

function selectCell(view: EditorView, cell: TableCell): void {
  view.dispatch({
    selection:
      cell.to > cell.from
        ? EditorSelection.range(cell.from, cell.to)
        : EditorSelection.cursor(cell.from),
    effects: setEditing.of(true),
    scrollIntoView: true
  });
}

function move(view: EditorView, dir: 1 | -1): boolean {
  const pos = view.state.selection.main.head;
  const region = tableRegionAt(view.state, pos);
  if (!region) return false;

  const cell = cellStep(region, pos, dir);
  if (cell) {
    selectCell(view, cell);
    return true;
  }

  // Past the last cell: Tab adds a row, which is how every table editor
  // people have used behaves. Past the first cell it does nothing — Shift+Tab
  // is not a request to grow the table upwards.
  if (dir === 1 && !view.state.readOnly) return appendRow(view, region);
  return true;
}

function appendRow(view: EditorView, region: TableRegion): boolean {
  const source = view.state.doc.sliceString(region.from, region.to);
  const grid = readGrid(source, region.from);
  if (!grid) return false;

  view.dispatch({
    changes: newRow(grid, source),
    effects: setEditing.of(true),
    userEvent: 'input.table',
    scrollIntoView: true
  });

  const fresh = tableRegionAt(view.state, region.to + 1);
  const first = fresh?.rows[fresh.rows.length - 1]?.cells[0];
  if (first) selectCell(view, first);
  return true;
}

export function nextTableCell(view: EditorView): boolean {
  return move(view, 1);
}

export function prevTableCell(view: EditorView): boolean {
  return move(view, -1);
}

/**
 * Step out of the table, onto the line below it.
 *
 * Escape means "I am done here": the caret leaves, so the table collapses back
 * into its rendered form without freezing the rest of the document.
 */
export function exitTable(view: EditorView): boolean {
  const region = tableRegionAt(view.state, view.state.selection.main.head);
  if (!region) return false;

  const lastLine = view.state.doc.lineAt(region.to).number;
  const target =
    lastLine < view.state.doc.lines ? view.state.doc.line(lastLine + 1).from : region.to;

  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true });
  return true;
}
