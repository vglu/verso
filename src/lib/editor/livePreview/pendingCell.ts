import {
  Annotation,
  EditorState,
  StateEffect,
  StateField,
  type ChangeSpec,
  type Extension
} from '@codemirror/state';
import { extendDelimiter, fillCell, readGrid, type Grid } from '../tableModel';

/**
 * A cell a short row does not have yet.
 *
 * It has no position of its own in the file, so the selection stands at the end
 * of its row and this remembers which column that is meant to be. Paste and the
 * formatting commands then write the cell, instead of whatever happens to be at
 * the end of the line. Any other selection or change forgets it.
 */
export interface PendingCell {
  /** The end of the row, where the selection stands. */
  pos: number;
  /** Where the table starts and ends, as the parser drew it. */
  table: number;
  end: number;
  row: number;
  col: number;
}

/** A change the grid made itself: the table is still there, only its text moved. */
export const tableEdit = Annotation.define<boolean>();

export const setPendingCell = StateEffect.define<PendingCell>();

const field = StateField.define<PendingCell | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setPendingCell)) return effect.value;
    }
    return tr.docChanged || tr.selection ? null : value;
  }
});

/** The pending cell, while the selection is still standing for it. */
export function pendingAt(state: EditorState): PendingCell | null {
  const pending = state.field(field, false);
  const main = state.selection.main;
  return pending && main.empty && main.head === pending.pos ? pending : null;
}

/** The grid of the table holding the pending cell. */
function gridAround(state: EditorState, pending: PendingCell): Grid | null {
  // A row need not have a pipe, so the extent is the rendered block's.
  return readGrid(state.doc.sliceString(pending.table, pending.end), pending.table);
}

/**
 * Text a command puts at the end of the row is wrapped into the missing cell:
 * the pipes before it and the one after, in the same transaction.
 */
const writeWhole = EditorState.transactionFilter.of((tr) => {
  // The grid's own writes already carry their pipes.
  const typed = tr.docChanged && !tr.annotation(tableEdit);
  const pending = typed ? pendingAt(tr.startState) : null;
  if (!pending) return tr;

  let length = 0;
  let elsewhere = false;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (fromA !== pending.pos || toA !== pending.pos || inserted.lines > 1) elsewhere = true;
    else length += inserted.length;
  });
  if (elsewhere || length === 0) return tr;

  const grid = gridAround(tr.startState, pending);
  const row = grid?.rows[pending.row];
  if (!grid || !row || row.to !== pending.pos || row.cells[pending.col]) return tr;

  const whole = (fillCell(row, pending.col, '') as { insert: string }).insert;
  // `... |  |` split where the text goes: after the opening pipe and a space.
  const open = whole.slice(0, -2);
  const changes: ChangeSpec[] = [
    { from: pending.pos, insert: open },
    { from: pending.pos + length, insert: ' |' }
  ];
  if (pending.row === 0) {
    for (const change of extendDelimiter(grid, pending.col)) {
      const { from, insert } = change as { from: number; insert: string };
      changes.push({ from: from + length, insert });
    }
  }
  return [tr, { changes, sequential: true }];
});

export function pendingCell(): Extension {
  return [field, writeWhole];
}
