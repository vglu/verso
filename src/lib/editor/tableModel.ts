import { ChangeSet, Text, type ChangeSpec } from '@codemirror/state';
import { isDelimiterRow, splitRow, type CellAlign } from './livePreview/table';

/**
 * The text of one table seen as a grid, and the targeted changes that edit it.
 *
 * Pure: it takes the table's source and its offset in the document, and every
 * edit it describes touches only the characters it has to. Nothing here ever
 * reformats a row the reader did not change (ADR-001, ADR-003 §3).
 */

export interface GridCell {
  /** The whole slot between two pipes, padding included. */
  segFrom: number;
  segTo: number;
  /** The text inside the slot, padding excluded. */
  from: number;
  to: number;
}

export interface GridLine {
  /** Start of the row proper, after quote markers and indentation. */
  from: number;
  to: number;
  /** The quote markers and indentation in front of the row. */
  prefix: string;
  leadingPipe: boolean;
  trailingPipe: boolean;
  cells: GridCell[];
}

export interface Grid {
  from: number;
  to: number;
  /** Header first, then the body. The delimiter is not a row you type in. */
  rows: GridLine[];
  delimiter: GridLine;
  align: CellAlign[];
  width: number;
}

/** The quote markers and indentation in front of a row. */
export const PREFIX = /^[ \t]*(?:>[ \t]*)*/;

/** Offsets of unescaped pipes; with `code`, those inside a code span are text. */
function pipesOf(line: string, code: boolean): number[] {
  const out: number[] = [];
  let inCode = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') i += 1;
    else if (code && ch === '`') inCode = !inCode;
    else if (ch === '|' && !inCode) out.push(i);
  }
  return out;
}

function readLine(text: string, lineFrom: number, columns: number): GridLine {
  const prefix = PREFIX.exec(text)![0];
  const body = text.slice(prefix.length);
  const from = lineFrom + prefix.length;

  // GFM splits on every unescaped pipe, code span or not. A row that comes out
  // wider than the table that way is one whose author meant the pipe in
  // `a | b` as text, and only then is the code span allowed to protect it —
  // otherwise typing one backtick would glue two cells together.
  let pipes = pipesOf(body, false);
  const segmentsFor = (at: number[]): [number, number][] => {
    const parts: [number, number][] = [];
    let start = 0;
    for (const p of at) {
      parts.push([start, p]);
      start = p + 1;
    }
    parts.push([start, body.length]);
    return parts;
  };
  const trimEdges = (parts: [number, number][]): [number, number][] => {
    const blank = (p: [number, number]): boolean => body.slice(p[0], p[1]).trim() === '';
    if (parts.length > 1 && blank(parts[0]!)) parts.shift();
    if (parts.length > 1 && blank(parts[parts.length - 1]!)) parts.pop();
    return parts;
  };

  let parts = trimEdges(segmentsFor(pipes));
  if (columns > 0 && parts.length > columns) {
    pipes = pipesOf(body, true);
    parts = trimEdges(segmentsFor(pipes));
  }

  const cells = parts.map(([a, b]) => {
    const raw = body.slice(a, b);
    const empty = raw.trim() === '';
    const start = empty ? Math.min(a + 1, b) : a + raw.length - raw.trimStart().length;
    const end = empty ? start : a + raw.trimEnd().length;
    return { segFrom: from + a, segTo: from + b, from: from + start, to: from + end };
  });

  const first = pipes[0];
  const last = pipes[pipes.length - 1];
  return {
    from,
    to: lineFrom + text.length,
    prefix,
    leadingPipe: first !== undefined && body.slice(0, first).trim() === '',
    trailingPipe: last !== undefined && body.slice(last + 1).trim() === '',
    cells
  };
}

/** The grid of a table whose source starts at `from`, or null if it is not one. */
export function readGrid(source: string, from: number): Grid | null {
  const lines = source.split('\n');
  if (lines.length < 2) return null;
  const second = lines[1]!.slice(PREFIX.exec(lines[1]!)![0].length);
  if (!isDelimiterRow(second)) return null;

  const align = splitRow(second).map((cell): CellAlign => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });

  let offset = from;
  const read: GridLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (i < 2 || text.slice(PREFIX.exec(text)![0].length).trim() !== '') {
      read.push(readLine(text, offset, align.length));
    }
    offset += text.length + 1;
  }

  const delimiter = read.splice(1, 1)[0]!;
  const width = Math.max(align.length, ...read.map((r) => r.cells.length));
  while (align.length < width) align.push(null);

  return { from, to: from + source.length, rows: read, delimiter, align, width };
}

/** What the reader sees in a cell: the source with `\|` shown as `|`. */
export function unescapeCell(source: string): string {
  return source.replace(/\\([\s\S])/g, (pair, next: string) => (next === '|' ? '|' : pair));
}

/** Source offset of each display offset, plus one for the end. */
function sourceOffsets(source: string): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < source.length) {
    out.push(i);
    if (source[i] === '\\' && source[i + 1] === '|') i += 2;
    else if (source[i] === '\\' && i + 1 < source.length) {
      out.push(i + 1);
      i += 2;
    } else i += 1;
  }
  out.push(source.length);
  return out;
}

export function toSourceOffset(source: string, display: number): number {
  const offsets = sourceOffsets(source);
  return offsets[Math.max(0, Math.min(display, offsets.length - 1))]!;
}

export function toDisplayOffset(source: string, offset: number): number {
  const offsets = sourceOffsets(source);
  const found = offsets.findIndex((o) => o >= offset);
  return found < 0 ? offsets.length - 1 : found;
}

/** `inserted` as it must be written after `before` so no pipe splits the cell. */
export function escapePipes(before: string, inserted: string): string {
  let slashes = /\\*$/.exec(before)![0].length;
  let out = '';
  for (const ch of inserted) {
    if (ch === '|' && slashes % 2 === 0) out += '\\';
    slashes = ch === '\\' ? slashes + 1 : 0;
    out += ch;
  }
  return out;
}

/** Text that would open a block of its own at the start of a line. */
const BLOCK_OPENER =
  /^(?:#{1,6}(?:\s|$)|[-+*](?:\s|$)|>|\d{1,9}[.)](?:\s|$)|```|~~~|<|---|___|===)/;

export interface CellEdit {
  changes: ChangeSpec[];
  /** Where the cell's text starts once the changes are applied. */
  from: number;
  /** The cell's text as written. */
  source: string;
  /**
   * Set when a backslash was added or taken to keep an escaped pipe escaped:
   * the source then reads differently from what was typed, from `at` on, by
   * `by` characters.
   */
  adjusted: { at: number; by: number } | null;
}

/** How many backslashes `text` ends with: an odd number escapes what follows. */
function trailingSlashes(text: string): number {
  return /\\*$/.exec(text)![0].length;
}

/**
 * Make a cell that currently reads `current` (the document text at `from`) show
 * `value` instead, changing only the stretch that differs.
 */
export function editCell(
  row: GridLine,
  col: number,
  from: number,
  current: string,
  value: string,
  next: string
): CellEdit {
  const before = unescapeCell(current);
  let head = 0;
  while (head < before.length && head < value.length && before[head] === value[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < value.length - head &&
    before[before.length - 1 - tail] === value[value.length - 1 - tail]
  ) {
    tail += 1;
  }

  let start = toSourceOffset(current, head);
  const end = toSourceOffset(current, before.length - tail);
  let kept = current.slice(0, start);
  let insert = escapePipes(kept, value.slice(head, value.length - tail));
  const rest = current.slice(end);

  // A pipe that was escaped must stay escaped, or the cell splits in two: the
  // backslashes before it are counted across what is kept, typed and left.
  let adjustedAt: number | null = null;
  const lead = /^\\*(?=\|)/.exec(rest)?.[0].length;
  if (
    lead !== undefined &&
    (trailingSlashes(current.slice(0, end)) + lead) % 2 === 1 &&
    (trailingSlashes(kept + insert) + lead) % 2 === 0
  ) {
    if (!insert && kept.endsWith('\\')) {
      start -= 1;
      kept = kept.slice(0, -1);
    } else {
      adjustedAt = unescapeCell(kept + insert).length;
      insert += '\\';
    }
    adjustedAt ??= unescapeCell(kept).length;
  }
  let source = kept + insert + rest;

  // A trailing backslash would swallow the pipe that closes the cell.
  const closing: ChangeSpec[] = [];
  if (next === '|' && trailingSlashes(source) % 2 === 1) {
    if (rest) closing.push({ from: from + current.length, insert: ' ' });
    else insert += ' ';
    source += ' ';
  }

  const changes: ChangeSpec[] = [];
  let shift = 0;
  const blank = value.trim() === '';

  // Without a border pipe an empty edge cell is not a cell at all, and text
  // such as `- ` would turn the row into a list: both need the border written.
  if (col === 0 && !row.leadingPipe && (blank || BLOCK_OPENER.test(value.trimStart()))) {
    changes.push({ from: row.from, insert: '| ' });
    shift = 2;
  }
  if (start !== end || insert) changes.push({ from: from + start, to: from + end, insert });
  changes.push(...closing);
  if (col === row.cells.length - 1 && col > 0 && !row.trailingPipe && blank) {
    changes.push({ from: row.to, insert: ' |' });
  }

  const adjusted =
    adjustedAt === null ? null : { at: adjustedAt, by: unescapeCell(source).length - value.length };
  return { changes, from: from + shift, source, adjusted };
}

/** Give a short row the cells it lacks, with `value` in the last of them. */
export function fillCell(row: GridLine, col: number, value: string): ChangeSpec {
  const missing = col - row.cells.length;
  const lead = row.trailingPipe ? '' : ' |';
  return {
    from: row.to,
    insert: `${lead}${'  |'.repeat(missing)} ${escapePipes('', value)} |`
  };
}

/**
 * The delimiter cells a header cell in column `col` needs. A header wider than
 * its delimiter is no longer a table, so the two change together.
 */
export function extendDelimiter(grid: Grid, col: number): ChangeSpec[] {
  const missing = col + 1 - grid.delimiter.cells.length;
  if (missing <= 0) return [];
  const lead = grid.delimiter.trailingPipe ? '' : ' |';
  return [{ from: grid.delimiter.to, insert: `${lead}${' --- |'.repeat(missing)}` }];
}

/**
 * A new empty row that becomes row `at` (1 is the first body row), shaped like
 * its neighbour.
 */
export function insertRow(grid: Grid, source: string, at: number): ChangeSpec {
  // The row it follows, or the first body row when that is the header.
  const near = grid.rows[Math.max(1, at - 1)];
  const model = near ?? grid.delimiter;
  const body = source.slice(model.from - grid.from, model.to - grid.from);

  let row: string;
  if (near && model.cells.length === grid.width) {
    // The pipes the grid itself split on: a lone backtick in a cell must not
    // hide the ones after it.
    const pipes = new Set(
      model.cells.flatMap((c) => [c.segFrom - model.from - 1, c.segTo - model.from])
    );
    row = Array.from({ length: body.length }, (_, i) =>
      pipes.has(i) && body[i] === '|' ? '|' : ' '
    ).join('');
    if (!model.leadingPipe) row = `|${row}`;
    if (!model.trailingPipe) row = `${row.trimEnd()} |`;
  } else {
    row = `|${'   |'.repeat(grid.width)}`;
  }

  const prefix = model.prefix.replace(/[^>\s]/g, ' ');
  const after = at > 1 ? grid.rows[Math.min(at, grid.rows.length) - 1]! : grid.delimiter;
  return { from: after.to, insert: `\n${prefix}${row}` };
}

/** A new empty row after the last one. */
export function appendRow(grid: Grid, source: string): ChangeSpec {
  return insertRow(grid, source, grid.rows.length);
}

/** Take a body row out, line break and all. The header stays. */
export function deleteRow(grid: Grid, row: number): ChangeSpec[] {
  const line = grid.rows[row];
  if (row < 1 || !line) return [];
  return [{ from: line.from - line.prefix.length - 1, to: line.to }];
}

const MARKERS: Record<'left' | 'center' | 'right' | 'none', [string, string]> = {
  left: [':', ''],
  center: [':', ':'],
  right: ['', ':'],
  none: ['', '']
};

/**
 * Set a column's alignment in the delimiter row, keeping the width it was
 * written with. A column the delimiter does not reach has no alignment to set.
 */
export function setAlign(grid: Grid, source: string, col: number, align: CellAlign): ChangeSpec[] {
  const cell = grid.delimiter.cells[col];
  if (!cell || (grid.align[col] ?? null) === align) return [];
  const before = source.slice(cell.from - grid.from, cell.to - grid.from);
  const [lead, tail] = MARKERS[align ?? 'none'];
  const dashes = Math.max(1, before.length - lead.length - tail.length);
  return [difference(cell.from, before, `${lead}${'-'.repeat(dashes)}${tail}`)];
}

/**
 * How many rows the table has that `html` consists of, or 0 when it is anything
 * other than one table: prose that merely contains one is not a grid.
 */
function htmlTableRows(html: string): number {
  if (!/<table[\s>]/i.test(html)) return 0;
  // Parsed inert: nothing runs and nothing is fetched.
  let node: Element = new DOMParser().parseFromString(html, 'text/html').body;
  while (node.nodeName !== 'TABLE') {
    // Wrappers are walked through; anything beside them is content of its own.
    const parts = [...node.childNodes].filter((child) =>
      child instanceof Element
        ? !/^(?:STYLE|META|LINK|SCRIPT|TITLE|BR)$/.test(child.nodeName)
        : child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== ''
    );
    const only = parts[0];
    if (parts.length !== 1 || !(only instanceof Element)) return 0;
    node = only;
  }
  return (node as HTMLTableElement).rows.length;
}

/**
 * A field is quoted only when its closing quote ends it. Any other quote is
 * text, so it neither disappears nor swallows the rows after it.
 */
const QUOTED_FIELD = /"([^"]*(?:""[^"]*)*)"(?=[\t\n]|$)/y;
const PLAIN_FIELD = /[^\t\n]*/y;

/** Tab-separated records as they were copied, empty lines included. */
function readTsv(body: string): string[][] {
  let row: string[] = [];
  const rows = [row];
  let at = 0;
  for (;;) {
    QUOTED_FIELD.lastIndex = at;
    const quoted = QUOTED_FIELD.exec(body);
    if (quoted) {
      row.push(quoted[1]!.replace(/""/g, '"'));
      at = QUOTED_FIELD.lastIndex;
    } else {
      PLAIN_FIELD.lastIndex = at;
      row.push(PLAIN_FIELD.exec(body)![0]);
      at = PLAIN_FIELD.lastIndex;
    }
    if (at >= body.length) return rows;
    if (body[at] === '\n') rows.push((row = []));
    at += 1;
  }
}

/**
 * What a clipboard holds, when it is more than the text of one cell: a pipe
 * table, or the cells a spreadsheet copies. Null whenever that is in doubt,
 * which pastes plain text into the one cell rather than over its neighbours.
 *
 * The evidence for a spreadsheet is an HTML flavour that is a table through and
 * through, or tabs that divide every line alike with text at both ends.
 */
export function clipboardCells(text: string, html = ''): string[][] | null {
  const lf = text.replace(/\r\n?/g, '\n');

  const trimmed = lf.replace(/\n+$/, '');
  if (trimmed.split('\n').every((line) => line.includes('|'))) {
    const source = trimmed.trimStart();
    const grid = readGrid(source, 0);
    if (grid) {
      return grid.rows.map((row) =>
        row.cells.map((cell) => unescapeCell(source.slice(cell.from, cell.to)))
      );
    }
  }

  const tableRows = htmlTableRows(html);
  if (!tableRows && !lf.includes('\t')) return null;
  // Only the final line break goes: an empty line before it is an empty cell.
  const rows = readTsv(lf.replace(/\n$/, '')).map((row) =>
    row.map((value) => value.replace(/\s*\n\s*/g, ' ').trim())
  );
  const width = rows[0]!.length;
  if (rows.length === 1 && width === 1) return null;
  // More lines than the table has rows means a cell holds several of them.
  if (rows.length <= tableRows) return rows;
  const even = width > 1 && rows.every((row) => row.length === width && row[0] && row[width - 1]);
  return even ? rows : null;
}

/** `values` written into one row's own text, from column `col` on. */
function fillLine(text: string, columns: number, col: number, values: string[]): ChangeSet {
  let line = Text.of([text]);
  let total = ChangeSet.empty(line.length);
  const apply = (spec: ChangeSpec): void => {
    const changes = ChangeSet.of(spec, line.length);
    line = changes.apply(line);
    total = total.compose(changes);
  };

  values.forEach((value, c) => {
    const row = readLine(line.toString(), 0, columns);
    const at = col + c;
    const cell = row.cells[at];
    if (!cell) {
      if (value) apply(fillCell(row, at, value));
      return;
    }
    const current = line.sliceString(cell.from, cell.to);
    if (unescapeCell(current) === value) return;
    const after = line.sliceString(cell.to, cell.to + 1);
    apply(editCell(row, at, cell.from, current, value, after).changes);
  });
  return total;
}

/**
 * Fill the table from (`row`, `col`) with `values`, growing rows and columns as
 * needed. Each step is the same targeted change typing would make; they are
 * composed, so the whole paste is one change to the document. Each row is
 * worked on by itself, so the table is not read again for every cell.
 */
export function pasteCells(
  source: string,
  from: number,
  row: number,
  col: number,
  values: string[][]
): ChangeSpec[] {
  let doc = Text.of(source.split('\n'));
  let total = ChangeSet.empty(doc.length);
  const grid = (): Grid => readGrid(doc.toString(), 0)!;
  const apply = (spec: ChangeSpec): void => {
    const changes = ChangeSet.of(spec, doc.length);
    doc = changes.apply(doc);
    total = total.compose(changes);
  };

  const width = col + Math.max(...values.map((r) => r.length));
  let now = grid();
  while (now.rows[0]!.cells.length < width) {
    const header = now.rows[0]!;
    const next = header.cells.length;
    if (next === now.width) apply(insertColumn(now, next - 1));
    else apply([fillCell(header, next, ''), ...extendDelimiter(now, next)]);
    now = grid();
  }

  const missing = row + values.length - now.rows.length;
  if (missing > 0) {
    // Every appended row takes the same shape, so one is read and repeated.
    const added = appendRow(now, doc.toString()) as { from: number; insert: string };
    apply({ from: added.from, insert: added.insert.repeat(missing) });
    now = grid();
  }

  const filled: ChangeSpec[] = [];
  values.forEach((value, r) => {
    const target = now.rows[row + r]!;
    const start = target.from - target.prefix.length;
    const changes = fillLine(
      doc.sliceString(start, target.to),
      now.delimiter.cells.length,
      col,
      value
    );
    changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      filled.push({ from: start + fromA, to: start + toA, insert: inserted });
    });
  });
  apply(filled);

  const out: ChangeSpec[] = [];
  total.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out.push({ from: from + fromA, to: from + toA, insert: inserted.toString() });
  });
  return out;
}

/** The smallest change that turns `before` into `after`. */
function difference(at: number, before: string, after: string): ChangeSpec {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  return {
    from: at + head,
    to: at + before.length - tail,
    insert: after.slice(head, after.length - tail)
  };
}

function everyLine(grid: Grid): GridLine[] {
  return [grid.rows[0]!, grid.delimiter, ...grid.rows.slice(1)];
}

/** An empty column to the right of `col`, in every line that reaches it. */
export function insertColumn(grid: Grid, col: number): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  for (const line of everyLine(grid)) {
    const cell = line.cells[col];
    if (!cell) continue;
    const text = line === grid.delimiter ? ' --- ' : '   ';
    const last = col === line.cells.length - 1;
    if (!last || line.trailingPipe) {
      changes.push({ from: cell.segTo, insert: `|${text}` });
    } else {
      changes.push({ from: line.to, insert: ` |${text}|` });
    }
  }
  return changes;
}

/** Take column `col` out. The last remaining column cannot be removed. */
export function deleteColumn(grid: Grid, source: string, col: number): ChangeSpec[] {
  if (grid.width < 2) return [];
  const changes: ChangeSpec[] = [];

  for (const line of everyLine(grid)) {
    const cell = line.cells[col];
    if (!cell) continue;
    const body = source.slice(line.from - grid.from, line.to - grid.from);
    const a = cell.segFrom - line.from;
    const b = cell.segTo - line.from;
    const followed = body[b] === '|';
    const preceded = a > 0 && body[a - 1] === '|';

    let next: string;
    if (followed && (line.leadingPipe || col === 0)) {
      next = body.slice(0, a) + body.slice(b + 1);
    } else if (preceded) {
      next = body.slice(0, a - 1) + body.slice(b);
    } else {
      next = body.slice(0, a) + body.slice(b);
    }
    if (!line.leadingPipe) next = next.trimStart();

    // What is left may no longer read as a row without its border pipes.
    const left = readLine(next, 0, 0);
    const edgeLost = left.cells.length < line.cells.length - 1;
    if (!left.leadingPipe && (grid.width === 2 || edgeLost)) next = `| ${next}`;
    if (!left.trailingPipe && grid.width === 2) next = `${next.trimEnd()} |`;

    changes.push(difference(line.from, body, next));
  }
  return changes;
}

/** The row and column a document position belongs to. */
export function cellAt(grid: Grid, pos: number): { row: number; col: number } {
  let row = grid.rows.findIndex((r) => pos <= r.to);
  if (row < 0) row = grid.rows.length - 1;
  const cells = grid.rows[row]!.cells;
  let col = cells.findIndex((c) => pos <= c.segTo);
  if (col < 0) col = Math.max(0, cells.length - 1);
  return { row, col };
}
