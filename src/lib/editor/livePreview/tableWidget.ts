import { isolateHistory, redo, undo } from '@codemirror/commands';
import { Annotation, EditorSelection, Facet, type ChangeSpec } from '@codemirror/state';
import { EditorView, WidgetType, runScopeHandlers } from '@codemirror/view';
import { isReaderMode, setEditing } from './editing';
import { keyOf, parseKey } from '../../ui/keys';
import { renderInline } from './inline';
import {
  appendRow,
  cellAt,
  clipboardCells,
  deleteColumn,
  deleteRow,
  editCell,
  extendDelimiter,
  fillCell,
  insertColumn,
  insertRow,
  pasteCells,
  readGrid,
  setAlign,
  toDisplayOffset,
  toSourceOffset,
  unescapeCell,
  type CellEdit,
  type Grid
} from '../tableModel';
import { pendingAt, setPendingCell, tableEdit } from './pendingCell';
import type { CellAlign } from './table';
import { t } from '../../stores/i18n';

/**
 * A GFM table, edited in the rendered grid (ADR-003 §3).
 *
 * The cell with the keyboard holds a textarea showing that cell's source.
 * It is a window onto the document, not a copy of it: every input is written
 * straight into the cell's range, so undo, the dirty flag, drafts and
 * autosave see each keystroke, and whatever changes the document underneath
 * (undo, a formatter, a reload) is read back into the field.
 */

/** A selection the grid set, which must not be mistaken for one arriving in it. */
export const tableCaret = Annotation.define<boolean>();

export interface TableMenuItem {
  label: string;
  onSelect: () => void;
  divider?: boolean;
  disabled?: boolean;
  checked?: boolean;
}

export interface TableMenuRequest {
  x: number;
  y: number;
  /** Asked for from the keyboard: the menu is simply there. */
  instant: boolean;
  items: TableMenuItem[];
}

/**
 * Who draws the row and column menu. The grid knows what the actions are; the
 * application owns what a menu looks like.
 */
export const tableMenu = Facet.define<
  (request: TableMenuRequest) => void,
  ((request: TableMenuRequest) => void) | null
>({ combine: (openers) => openers[0] ?? null });

interface Session {
  row: number;
  col: number;
  /** Where the field's text starts within the cell's slot, and what it is. */
  lead: number;
  source: string;
  composing: boolean;
}

interface Host {
  view: EditorView;
  source: string;
  grid: Grid | null;
  locked: boolean;
  field: HTMLTextAreaElement | null;
  session: Session | null;
  /** Set while the field's own text is being written to the document. */
  writing: boolean;
  /** The menu has the keyboard for a moment; the cell stays open under it. */
  menuOpen: boolean;
}

const hosts = new WeakMap<HTMLElement, Host>();
const rendered = new WeakMap<HTMLTableCellElement, string>();

type Caret = number | 'start' | 'end' | 'all' | [number, number];

/** The grid at the widget's current place in the document. */
function gridOf(wrap: HTMLElement, host: Host): Grid | null {
  const from = host.view.posAtDOM(wrap);
  return readGrid(host.view.state.doc.sliceString(from, from + host.source.length), from);
}

function cellElement(wrap: HTMLElement, row: number, col: number): HTMLTableCellElement | null {
  return wrap.querySelector('table')?.rows[row]?.cells[col] ?? null;
}

function paintCell(td: HTMLTableCellElement, source: string): void {
  if (rendered.get(td) === source && !td.classList.contains('md-cell-active')) return;
  rendered.set(td, source);
  td.classList.remove('md-cell-active');
  td.replaceChildren();
  renderInline(td, unescapeCell(source));
}

function cellSource(host: Host, grid: Grid, row: number, col: number): string {
  const cell = grid.rows[row]?.cells[col];
  return cell ? host.view.state.doc.sliceString(cell.from, cell.to) : '';
}

/** Bring the DOM in line with the grid, touching only what differs. */
function paint(wrap: HTMLElement, host: Host): void {
  const grid = host.grid;
  const table = wrap.querySelector('table');
  if (!grid || !table) return;

  const head = table.tHead!;
  const body = table.tBodies[0]!;
  if (head.rows.length === 0) head.insertRow();
  while (body.rows.length > grid.rows.length - 1) body.deleteRow(-1);
  while (body.rows.length < grid.rows.length - 1) body.insertRow();

  for (let r = 0; r < grid.rows.length; r++) {
    const tr = r === 0 ? head.rows[0]! : body.rows[r - 1]!;
    while (tr.cells.length > grid.width) tr.deleteCell(-1);
    while (tr.cells.length < grid.width) {
      tr.appendChild(document.createElement(r === 0 ? 'th' : 'td'));
    }
    for (let c = 0; c < grid.width; c++) {
      const td = tr.cells[c]!;
      td.style.textAlign = grid.align[c] ?? '';
      const cell = grid.rows[r]!.cells[c];
      const source = cell ? host.source.slice(cell.from - grid.from, cell.to - grid.from) : '';
      if (host.field && td.contains(host.field)) continue;
      paintCell(td, source);
    }
  }
}

/** Show which cell holds a selection made from outside: a search match, say. */
function markHit(wrap: HTMLElement, hit: string | null): void {
  wrap.querySelector('.md-cell-hit')?.classList.remove('md-cell-hit');
  if (!hit) return;
  const [row, col] = hit.split(':').map(Number);
  cellElement(wrap, row!, col!)?.classList.add('md-cell-hit');
}

function setField(field: HTMLTextAreaElement, value: string): void {
  if (field.value !== value) field.value = value;
  field.parentElement!.dataset.value = value;
}

function applyCaret(field: HTMLTextAreaElement, caret: Caret): void {
  const end = field.value.length;
  if (caret === 'all') field.setSelectionRange(0, end);
  else if (Array.isArray(caret)) field.setSelectionRange(caret[0], caret[1]);
  else {
    const at = caret === 'start' ? 0 : caret === 'end' ? end : Math.max(0, Math.min(caret, end));
    field.setSelectionRange(at, at);
  }
}

/** Whether the field still shows the document, wherever the cell has moved to. */
function inSync(host: Host, grid: Grid, session: Session): boolean {
  const cell = grid.rows[session.row]?.cells[session.col];
  if (!cell) return session.source === '';
  const doc = host.view.state.doc;
  const from = cell.segFrom + session.lead;
  const to = from + session.source.length;
  return (
    from >= cell.segFrom &&
    to <= cell.segTo &&
    doc.sliceString(from, to) === session.source &&
    doc.sliceString(cell.segFrom, from).trim() === '' &&
    doc.sliceString(to, cell.segTo).trim() === ''
  );
}

function adopt(host: Host, grid: Grid, session: Session): void {
  const cell = grid.rows[session.row]?.cells[session.col];
  session.lead = cell ? cell.from - cell.segFrom : 0;
  session.source = cellSource(host, grid, session.row, session.col);
}

/** The document changed under an open cell: read it back into the field. */
function resync(wrap: HTMLElement, host: Host): void {
  const { field, session, grid } = host;
  if (!field || !session || !grid || session.composing || host.writing) return;

  const row = Math.min(session.row, grid.rows.length - 1);
  const col = Math.min(session.col, grid.width - 1);
  const td = cellElement(wrap, row, col);
  if (!td?.contains(field)) {
    close(host);
    return;
  }
  if (inSync(host, grid, session)) return;

  adopt(host, grid, session);
  setField(field, unescapeCell(session.source));
  const cell = grid.rows[row]!.cells[col];
  const main = host.view.state.selection.main;
  if (cell && main.from >= cell.segFrom && main.to <= cell.segTo) {
    applyCaret(field, [
      toDisplayOffset(session.source, main.from - cell.from),
      toDisplayOffset(session.source, main.to - cell.from)
    ]);
  } else {
    applyCaret(field, 'end');
  }
}

/** Point the editor's own selection where the field's caret is. */
function mirrorSelection(wrap: HTMLElement, host: Host): void {
  const { field, session } = host;
  if (!field || !session || session.composing || !wrap.isConnected) return;
  const grid = gridOf(wrap, host);
  const line = grid?.rows[session.row];
  if (!grid || !line) return;
  const cell = line.cells[session.col];
  if (!cell) {
    standFor(host.view, grid, session, line.to);
    return;
  }

  const from = cell.segFrom + session.lead;
  const start = from + toSourceOffset(session.source, field.selectionStart);
  const end = from + toSourceOffset(session.source, field.selectionEnd);
  const backward = field.selectionDirection === 'backward';
  const anchor = backward ? end : start;
  const head = backward ? start : end;
  const main = host.view.state.selection.main;
  if (main.anchor === anchor && main.head === head) return;
  host.view.dispatch({ selection: { anchor, head }, annotations: tableCaret.of(true) });
}

/** Point the editor's selection at a cell the row does not have yet. */
function standFor(view: EditorView, grid: Grid, session: Session, pos: number): void {
  const pending = pendingAt(view.state);
  if (pending?.pos === pos && pending.col === session.col) return;
  view.dispatch({
    selection: { anchor: pos },
    effects: setPendingCell.of({
      pos,
      table: grid.from,
      end: grid.to,
      row: session.row,
      col: session.col
    }),
    annotations: tableCaret.of(true)
  });
}

/** Write the field's text into the cell. */
function commit(wrap: HTMLElement, host: Host): void {
  const { field, session, view } = host;
  if (!field || !session || session.composing || !wrap.isConnected) return;
  if (view.state.readOnly) return;

  const flat = field.value.replace(/\r\n|\r|\n/g, ' ');
  if (flat !== field.value) {
    const at = field.value.slice(0, field.selectionStart).replace(/\r\n|\r/g, '\n').length;
    field.value = flat;
    field.setSelectionRange(at, at);
  }
  field.parentElement!.dataset.value = flat;

  const grid = gridOf(wrap, host);
  const row = grid?.rows[session.row];
  if (!grid || !row) return;
  const cell = row.cells[session.col];

  let changes: ChangeSpec[];
  let edit: CellEdit | null = null;
  let deleting = false;
  if (cell) {
    if (!inSync(host, grid, session)) adopt(host, grid, session);
    const before = unescapeCell(session.source);
    if (before === flat) return;
    deleting = flat.length < before.length;
    const at = cell.segFrom + session.lead;
    const end = at + session.source.length;
    const next = view.state.doc.sliceString(end, end + 1);
    edit = editCell(row, session.col, at, session.source, flat, next);
    changes = edit.changes;
  } else {
    if (flat === '') return;
    changes = [fillCell(row, session.col, flat)];
    if (session.row === 0) changes.push(...extendDelimiter(grid, session.col));
  }
  if (changes.length === 0) return;

  let caret = field.selectionStart;
  // The field already shows the result: reading it back would lose the spaces
  // being typed at either end.
  host.writing = true;
  view.dispatch({
    changes,
    userEvent: deleting ? 'delete' : 'input.type',
    annotations: [tableEdit.of(true), tableCaret.of(true)]
  });
  host.writing = false;

  const fresh = host.grid;
  const written = fresh?.rows[session.row]?.cells[session.col];
  if (host.field !== field || !fresh || !written) return;
  if (edit) {
    session.source = edit.source;
    session.lead = edit.from - written.segFrom;
  } else {
    adopt(host, fresh, session);
  }
  if (edit?.adjusted) {
    const { at, by } = edit.adjusted;
    if (caret >= at) caret = Math.max(at, caret + by);
    setField(field, unescapeCell(edit.source));
  }
  field.setSelectionRange(caret, caret);
  mirrorSelection(wrap, host);
}

/**
 * Write out what an input method is still composing, before the field it is
 * composing in is taken away: no `compositionend` reaches a detached field.
 */
function settle(view: EditorView): void {
  for (const wrap of view.contentDOM.querySelectorAll<HTMLElement>('.md-table-wrap')) {
    const host = hosts.get(wrap);
    if (!host?.session?.composing) continue;
    host.session.composing = false;
    commit(wrap, host);
  }
}

/** A change to the table's structure: one undo step of its own. */
function change(view: EditorView, changes: ChangeSpec[], userEvent: string): void {
  view.dispatch({
    changes,
    userEvent,
    annotations: [tableEdit.of(true), tableCaret.of(true), isolateHistory.of('full')]
  });
}

/**
 * Put `text` into the table starting at `from`, in the cell the selection is
 * in, through the same escaping and flattening that typing goes through.
 * Several cells' worth fills the grid from that cell on. `html` is the
 * clipboard's other flavour, where it could be read.
 */
export function pasteIntoCell(
  view: EditorView,
  source: string,
  from: number,
  text: string,
  html = ''
): void {
  const grid = readGrid(source, from);
  if (!grid || view.state.readOnly) return;
  const main = view.state.selection.main;
  const pending = pendingAt(view.state);
  const { row, col } = pending?.table === from ? pending : cellAt(grid, main.head);
  const line = grid.rows[row]!;

  const values = clipboardCells(text, html);
  if (values) {
    change(view, pasteCells(source, from, row, col, values), 'input.paste');
    const fresh = readGrid(view.state.doc.sliceString(from), from)?.rows[row]?.cells[col];
    if (fresh) {
      view.dispatch({ selection: { anchor: fresh.to }, annotations: tableCaret.of(true) });
    }
    return;
  }

  const flat = text.replace(/\r\n|\r|\n/g, ' ');
  const cell = line.cells[col];
  if (!cell) {
    if (!flat) return;
    const fill = fillCell(line, col, flat) as { from: number; insert: string };
    view.dispatch({
      changes: row === 0 ? [fill, ...extendDelimiter(grid, col)] : fill,
      selection: { anchor: line.to + fill.insert.length - 2 },
      userEvent: 'input.paste',
      annotations: [tableEdit.of(true), tableCaret.of(true)]
    });
    return;
  }

  const current = view.state.doc.sliceString(cell.from, cell.to);
  const shown = unescapeCell(current);
  const at = (pos: number): number =>
    toDisplayOffset(current, Math.max(cell.from, Math.min(pos, cell.to)) - cell.from);
  const value = shown.slice(0, at(main.from)) + flat + shown.slice(at(main.to));
  if (value === shown) return;

  const next = view.state.doc.sliceString(cell.to, cell.to + 1);
  const edit = editCell(line, col, cell.from, current, value, next);
  const caret = edit.from + toSourceOffset(edit.source, at(main.from) + flat.length);
  view.dispatch({
    changes: edit.changes,
    selection: { anchor: caret },
    userEvent: 'input.paste',
    annotations: [tableEdit.of(true), tableCaret.of(true)]
  });
}

function close(host: Host): void {
  const { field } = host;
  if (!field) return;
  const td = field.closest('td, th') as HTMLTableCellElement | null;
  host.field = null;
  host.session = null;
  host.menuOpen = false;
  if (!td) return;

  const row = (td.parentElement as HTMLTableRowElement).rowIndex;
  const cell = host.grid?.rows[row]?.cells[td.cellIndex];
  const source = cell
    ? host.source.slice(cell.from - host.grid!.from, cell.to - host.grid!.from)
    : '';
  rendered.delete(td);
  paintCell(td, source);
  host.view.requestMeasure();
}

/** Give a cell the keyboard. */
function activate(wrap: HTMLElement, row: number, col: number, caret: Caret): void {
  const host = hosts.get(wrap);
  if (!host || host.locked || !host.grid) return;
  const td = cellElement(wrap, row, col);
  if (!td) return;

  if (host.field && td.contains(host.field)) {
    host.field.focus({ preventScroll: true });
    applyCaret(host.field, caret);
    mirrorSelection(wrap, host);
    return;
  }
  settle(host.view);
  close(host);

  const grid = gridOf(wrap, host);
  if (!grid) return;
  const session: Session = { row, col, lead: 0, source: '', composing: false };
  adopt(host, grid, session);

  const box = document.createElement('div');
  box.className = 'md-cell-edit';
  const field = document.createElement('textarea');
  field.className = 'md-cell-field';
  field.rows = 1;
  field.cols = 1;
  field.spellcheck = host.view.contentDOM.getAttribute('spellcheck') === 'true';
  field.setAttribute('autocorrect', 'off');
  field.setAttribute('autocapitalize', 'off');
  field.setAttribute('aria-label', t('table.cell', { row: String(row + 1), col: String(col + 1) }));
  box.appendChild(field);
  td.replaceChildren(box);
  td.classList.add('md-cell-active');
  rendered.delete(td);

  host.field = field;
  host.session = session;
  setField(field, unescapeCell(session.source));
  wire(wrap, host, field);
  if (host.view.state.facet(tableMenu)) td.appendChild(menuHandle(wrap, host));

  field.focus({ preventScroll: true });
  applyCaret(field, caret);
  mirrorSelection(wrap, host);
  td.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  host.view.requestMeasure();
}

/**
 * Give the keyboard to the cell of the table starting at `from`.
 *
 * Looked up by position, not by element: after a change the editor is free to
 * have redrawn the table.
 */
export function focusCell(
  view: EditorView,
  from: number,
  row: number,
  col: number,
  caret: Caret
): boolean {
  for (const wrap of view.contentDOM.querySelectorAll<HTMLElement>('.md-table-wrap')) {
    if (!hosts.has(wrap) || view.posAtDOM(wrap) !== from) continue;
    activate(wrap, row, col, caret);
    return true;
  }
  return false;
}

/** Hand a document position inside a table to the cell that shows it. */
export function focusPosition(
  view: EditorView,
  source: string,
  from: number,
  anchor: number,
  head: number
): boolean {
  const grid = readGrid(source, from);
  if (!grid) return false;
  const pending = pendingAt(view.state);
  if (pending?.table === from && anchor === head) {
    return focusCell(view, from, pending.row, pending.col, 'end');
  }
  const { row, col } = cellAt(grid, head);
  const cell = grid.rows[row]!.cells[col];
  if (!cell) return focusCell(view, from, row, col, 'start');
  const text = source.slice(cell.from - from, cell.to - from);
  const at = (pos: number): number => toDisplayOffset(text, pos - cell.from);
  return focusCell(view, from, row, col, [at(Math.min(anchor, head)), at(Math.max(anchor, head))]);
}

/**
 * Step out of the table. Leaving never writes to the file: with no line after
 * the table the caret goes before it, and with neither the grid keeps focus.
 */
function leave(wrap: HTMLElement, host: Host, direction: 1 | -1): void {
  const { view } = host;
  const from = view.posAtDOM(wrap);
  const to = from + host.source.length;
  const doc = view.state.doc;
  const after = to < doc.length ? to + 1 : null;
  const startLine = doc.lineAt(from);
  const before = startLine.number > 1 ? startLine.from - 1 : null;
  const target = direction === 1 ? (after ?? before) : (before ?? after);

  close(host);
  if (target === null) {
    wrap.focus({ preventScroll: true });
    return;
  }
  view.dispatch({
    selection: EditorSelection.cursor(target),
    effects: setEditing.of(true),
    annotations: tableCaret.of(true),
    scrollIntoView: true
  });
  view.focus();
}

function addRow(wrap: HTMLElement, host: Host, col: number): void {
  const grid = gridOf(wrap, host);
  if (!grid || host.view.state.readOnly) return;
  const from = grid.from;
  const rows = grid.rows.length;
  host.view.dispatch({
    changes: appendRow(grid, host.view.state.doc.sliceString(grid.from, grid.to)),
    userEvent: 'input.table',
    annotations: [tableEdit.of(true), tableCaret.of(true)]
  });
  focusCell(host.view, from, rows, col, 'start');
}

/** One cell along in reading order. Returns false at the table's end. */
function step(wrap: HTMLElement, host: Host, direction: 1 | -1, caret: Caret): boolean {
  const { session, grid } = host;
  if (!session || !grid) return false;
  let { row, col } = session;
  col += direction;
  if (col < 0) {
    row -= 1;
    col = grid.width - 1;
  } else if (col >= grid.width) {
    row += 1;
    col = 0;
  }
  if (row < 0 || row >= grid.rows.length) return false;
  activate(wrap, row, col, caret);
  return true;
}

function vertical(wrap: HTMLElement, host: Host, direction: 1 | -1): void {
  const { session, grid } = host;
  if (!session || !grid) return;
  const row = session.row + direction;
  if (row < 0 || row >= grid.rows.length) leave(wrap, host, direction);
  else activate(wrap, row, session.col, 'end');
}

/** Whether Up or Down from the caret would still stay inside a wrapped cell. */
function staysInCell(field: HTMLTextAreaElement, direction: 1 | -1): boolean {
  const line = parseFloat(getComputedStyle(field).lineHeight);
  if (!line || field.scrollHeight < line * 1.5) return false;
  return direction === 1 ? field.selectionStart < field.value.length : field.selectionStart > 0;
}

/** Editor shortcuts that make sense with the caret in a cell. */
const FORWARDED = new Set(
  (
    ['bold', 'italic', 'link', 'find', 'goToLine', 'goToHeading', 'save', 'toggleSource'] as const
  ).map((command) => parseKey(keyOf(command)).name)
);
/** The same, for the one that takes Shift. */
const FORWARDED_SHIFTED = parseKey(keyOf('strike')).name;

function onKey(wrap: HTMLElement, host: Host, event: KeyboardEvent): void {
  const { field, session, grid, view } = host;
  if (!field || !session || !grid) return;
  if (event.isComposing || event.keyCode === 229) return;

  const mod = event.ctrlKey || event.metaKey;
  const key = event.key;
  const handled = (): void => event.preventDefault();

  if (key === 'ContextMenu' || (key === 'F10' && event.shiftKey && !mod && !event.altKey)) {
    handled();
    openMenu(wrap, host, true);
    return;
  }
  if (mod && !event.altKey) {
    const letter = key.toLowerCase();
    if (letter === 'z' || letter === 'y') {
      handled();
      if (letter === 'y' || event.shiftKey) redo(view);
      else undo(view);
      if (!field.isConnected) view.focus();
    } else if (FORWARDED.has(letter) || (letter === FORWARDED_SHIFTED && event.shiftKey)) {
      mirrorSelection(wrap, host);
      if (runScopeHandlers(view, event, 'editor')) handled();
    }
    return;
  }
  if (event.altKey) return;

  const collapsed = field.selectionStart === field.selectionEnd;
  if (key === 'Tab') {
    handled();
    if (!step(wrap, host, event.shiftKey ? -1 : 1, 'all') && !event.shiftKey) {
      addRow(wrap, host, 0);
    }
  } else if (key === 'Enter') {
    handled();
    if (event.shiftKey) return;
    if (session.row + 1 < grid.rows.length) activate(wrap, session.row + 1, session.col, 'end');
    else addRow(wrap, host, session.col);
  } else if (key === 'Escape') {
    handled();
    leave(wrap, host, 1);
  } else if ((key === 'ArrowUp' || key === 'ArrowDown') && !event.shiftKey) {
    const direction = key === 'ArrowDown' ? 1 : -1;
    if (staysInCell(field, direction)) return;
    handled();
    vertical(wrap, host, direction);
  } else if (key === 'ArrowLeft' && !event.shiftKey && collapsed && field.selectionStart === 0) {
    handled();
    if (!step(wrap, host, -1, 'end')) leave(wrap, host, -1);
  } else if (
    key === 'ArrowRight' &&
    !event.shiftKey &&
    collapsed &&
    field.selectionStart === field.value.length
  ) {
    handled();
    if (!step(wrap, host, 1, 'start')) leave(wrap, host, 1);
  }
}

function wire(wrap: HTMLElement, host: Host, field: HTMLTextAreaElement): void {
  const own = (): boolean => host.field === field && field.isConnected;

  field.addEventListener('input', (event) => {
    if (!own() || (event as InputEvent).isComposing) return;
    commit(wrap, host);
  });
  field.addEventListener('compositionstart', () => {
    if (own()) host.session!.composing = true;
  });
  field.addEventListener('compositionend', () => {
    if (!own()) return;
    host.session!.composing = false;
    commit(wrap, host);
  });
  // The system Edit menu undoes the field's own history, which would walk it
  // out of step with the document: the document's history answers instead.
  field.addEventListener('beforeinput', (event) => {
    if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return;
    event.preventDefault();
    if (event.inputType === 'historyUndo') undo(host.view);
    else redo(host.view);
  });
  field.addEventListener('paste', (event) => {
    const data = event.clipboardData;
    if (!own() || !data || host.view.state.readOnly) return;
    const values = clipboardCells(data.getData('text/plain'), data.getData('text/html'));
    if (!values) return;
    event.preventDefault();
    act(
      wrap,
      host,
      (grid, source, row, col) => ({
        changes: pasteCells(source, grid.from, row, col, values),
        row,
        col
      }),
      'input.paste'
    );
  });
  field.addEventListener('focus', () => {
    host.menuOpen = false;
  });
  field.addEventListener('keydown', (event) => {
    if (own()) onKey(wrap, host, event);
  });
  for (const type of ['keyup', 'mouseup', 'select'] as const) {
    field.addEventListener(type, () => {
      if (own() && document.activeElement === field) mirrorSelection(wrap, host);
    });
  }
  field.addEventListener('blur', () => {
    // Switching windows blurs without moving focus; the cell stays open then.
    if (own() && document.activeElement !== field && !host.menuOpen) close(host);
  });
}

interface Outcome {
  changes: ChangeSpec[];
  /** The cell to open afterwards. */
  row: number;
  col: number;
}

/** Run one structural action against the open cell, as the table stands now. */
function act(
  wrap: HTMLElement,
  host: Host,
  run: (grid: Grid, source: string, row: number, col: number) => Outcome,
  userEvent = 'input.table'
): void {
  const { session, view } = host;
  if (!session || !wrap.isConnected || view.state.readOnly) return;
  settle(view);
  const grid = gridOf(wrap, host);
  if (!grid) return;
  const source = view.state.doc.sliceString(grid.from, grid.to);
  const { changes, row, col } = run(grid, source, session.row, session.col);
  if (changes.length === 0) return;

  close(host);
  change(view, changes, userEvent);
  focusCell(view, grid.from, row, col, 'end');
}

const ALIGNMENTS: readonly [CellAlign, string][] = [
  ['left', 'table.alignLeft'],
  ['center', 'table.alignCenter'],
  ['right', 'table.alignRight'],
  [null, 'table.alignNone']
];

function menuItems(wrap: HTMLElement, host: Host, grid: Grid, session: Session): TableMenuItem[] {
  const { row, col } = session;
  const item = (
    key: string,
    run: Parameters<typeof act>[2],
    extra: Partial<TableMenuItem> = {}
  ): TableMenuItem => ({ label: t(key), onSelect: () => act(wrap, host, run), ...extra });

  return [
    item(
      'table.rowAbove',
      (g, source, r, c) => ({ changes: [insertRow(g, source, r)], row: r, col: c }),
      { disabled: row === 0 }
    ),
    item('table.rowBelow', (g, source, r, c) => ({
      changes: [insertRow(g, source, r + 1)],
      row: r + 1,
      col: c
    })),
    item(
      'table.deleteRow',
      (g, _source, r, c) => ({
        changes: deleteRow(g, r),
        row: Math.min(r, g.rows.length - 2),
        col: c
      }),
      { disabled: row === 0 }
    ),
    item(
      'table.addColumn',
      (g, _source, r, c) => ({ changes: insertColumn(g, c), row: r, col: c + 1 }),
      { divider: true }
    ),
    item(
      'table.deleteColumn',
      (g, source, r, c) => ({
        changes: deleteColumn(g, source, c),
        row: r,
        col: Math.min(c, g.width - 2)
      }),
      { disabled: grid.width < 2 }
    ),
    ...ALIGNMENTS.map(([align, key], index) =>
      item(key, (g, source, r, c) => ({ changes: setAlign(g, source, c, align), row: r, col: c }), {
        divider: index === 0,
        checked: (grid.align[col] ?? null) === align,
        disabled: col >= grid.delimiter.cells.length
      })
    )
  ];
}

/** Offer the row and column actions for the open cell. */
function openMenu(wrap: HTMLElement, host: Host, instant: boolean): void {
  const { field, session, view } = host;
  const open = view.state.facet(tableMenu);
  const grid = gridOf(wrap, host);
  const td = field?.closest('td, th');
  if (!open || !grid || !session || !td || view.state.readOnly) return;

  // By the handle that was pressed, or under the cell for the keyboard.
  const anchor = (instant ? td : (td.querySelector('.md-table-handle') ?? td)) as Element;
  const box = anchor.getBoundingClientRect();
  host.menuOpen = true;
  open({ x: box.left, y: box.bottom + 4, instant, items: menuItems(wrap, host, grid, session) });
}

const HANDLE_ICON =
  '<svg viewBox="0 0 4 16" aria-hidden="true"><circle cx="2" cy="3" r="1.4"/><circle cx="2" cy="8" r="1.4"/><circle cx="2" cy="13" r="1.4"/></svg>';

/**
 * The one control on the open cell. It lives inside the cell's own padding, so
 * it never covers text, here or next door.
 */
function menuHandle(wrap: HTMLElement, host: Host): HTMLElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.tabIndex = -1;
  el.className = 'md-table-handle';
  el.title = t('table.actions');
  el.setAttribute('aria-label', t('table.actions'));
  el.setAttribute('aria-haspopup', 'menu');
  el.innerHTML = HANDLE_ICON;
  // Keep the keyboard in the cell.
  el.addEventListener('mousedown', (event) => event.preventDefault());
  el.addEventListener('click', () => openMenu(wrap, host, false));
  return el;
}

/** The place in a cell's source that matches where its rendering was clicked. */
function clickedOffset(td: HTMLTableCellElement, event: MouseEvent, source: string): Caret {
  const point = document.caretRangeFromPoint?.(event.clientX, event.clientY);
  if (!point || !td.contains(point.startContainer)) return 'end';

  const upTo = document.createRange();
  upTo.selectNodeContents(td);
  upTo.setEnd(point.startContainer, point.startOffset);
  const seen = upTo.toString();

  // The rendering is the source with its markers left out, so walking both
  // together finds the matching place.
  let at = 0;
  for (const ch of seen) {
    const found = source.indexOf(ch, at);
    if (found < 0) break;
    at = found + 1;
  }
  return at;
}

function onMouseDown(wrap: HTMLElement, host: Host, event: MouseEvent): void {
  // In Reading Mode the painted table is left alone, to select and copy.
  if (host.locked || isReaderMode(host.view.state) || event.button !== 0) return;
  const target = event.target as HTMLElement;
  if (target === host.field || target.closest('.md-table-handle')) return;
  if ((event.ctrlKey || event.metaKey) && target.closest('.md-link')) return;

  const td = target.closest('td, th') as HTMLTableCellElement | null;
  if (!td || !host.grid) return;
  event.preventDefault();

  const row = (td.parentElement as HTMLTableRowElement).rowIndex;
  if (td.classList.contains('md-cell-active')) {
    activate(wrap, row, td.cellIndex, 'end');
    return;
  }
  const text = unescapeCell(cellSource(host, gridOf(wrap, host)!, row, td.cellIndex));
  activate(wrap, row, td.cellIndex, clickedOffset(td, event, text));
}

export class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
    /** Reading Mode or a read-only file: nothing in the grid can be edited. */
    readonly locked = false,
    /** `row:col` of the cell holding the selection, if any. */
    readonly hit: string | null = null,
    readonly quoted = /^[ \t]*>/.test(source)
  ) {
    super();
  }

  eq(other: TableWidget): boolean {
    return other.source === this.source && other.locked === this.locked && other.hit === this.hit;
  }

  /** Keeps the scrollbar honest before the widget is measured. */
  get estimatedHeight(): number {
    const lines = this.source.split('\n').length;
    return Math.max(60, lines * 32 + 12);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'md-table-wrap';
    wrap.tabIndex = -1;

    const grid = readGrid(this.source, this.from);
    if (!grid) {
      // Not a shape we can render: show the source rather than nothing.
      const pre = document.createElement('pre');
      pre.className = 'md-table-src';
      pre.textContent = this.source;
      wrap.appendChild(pre);
      return wrap;
    }

    const table = document.createElement('table');
    table.className = 'md-table';
    table.createTHead();
    table.appendChild(document.createElement('tbody'));
    wrap.appendChild(table);

    const host: Host = {
      view,
      source: this.source,
      grid,
      locked: this.locked,
      field: null,
      session: null,
      writing: false,
      menuOpen: false
    };
    hosts.set(wrap, host);
    wrap.addEventListener('mousedown', (event) => onMouseDown(wrap, host, event));
    this.apply(wrap, host);
    return wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const host = hosts.get(dom);
    const grid = readGrid(this.source, this.from);
    if (!host || !grid) return false;
    host.view = view;
    host.source = this.source;
    host.grid = grid;
    host.locked = this.locked;
    this.apply(dom, host);
    return true;
  }

  private apply(wrap: HTMLElement, host: Host): void {
    wrap.classList.toggle('md-table-quoted', this.quoted);
    wrap.classList.toggle('md-table-editable', !this.locked);
    if (this.locked) close(host);
    paint(wrap, host);
    resync(wrap, host);
    markHit(wrap, this.hit);
  }

  /** The grid answers its own events; only a followed link is the editor's. */
  ignoreEvent(event: Event): boolean {
    const mouse = event as MouseEvent;
    const link = (event.target as Element | null)?.closest?.('.md-link');
    return !(link && (mouse.ctrlKey || mouse.metaKey));
  }
}
