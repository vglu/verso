import type { ChangeSpec } from '@codemirror/state';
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

const PREFIX = /^[ \t]*(?:>[ \t]*)*/;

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
function escapePipes(before: string, inserted: string): string {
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

/** A new empty row after the last one, shaped like the one above it. */
export function appendRow(grid: Grid, source: string): ChangeSpec {
  const model = grid.rows.length > 1 ? grid.rows[grid.rows.length - 1]! : grid.delimiter;
  const body = source.slice(model.from - grid.from, model.to - grid.from);

  let row: string;
  if (grid.rows.length > 1 && model.cells.length === grid.width) {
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
  return { from: Math.max(grid.delimiter.to, model.to), insert: `\n${prefix}${row}` };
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
