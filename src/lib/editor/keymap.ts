import { EditorSelection, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { gotoLine, searchKeymap } from '@codemirror/search';
import { Prec } from '@codemirror/state';
import {
  moveBlockDown,
  moveBlockUp,
  nextBlock,
  nextHeading,
  prevBlock,
  prevHeading,
  selectBlock,
  stepDownIntoBlock,
  stepUpIntoBlock
} from './blockNav';
import { setHeading, toggleList, toggleQuote } from './format';
import { foldKeymap } from '@codemirror/language';
import { cancelJump, jumpBack, jumpForward, jumpHistoryKeeper, pushJump } from './history';
import { toggleSectionAt } from './folding';
import { exitTable, nextTableCell, prevTableCell } from './tableNav';
import { keyOf } from '../ui/keys';

/**
 * Editor-level shortcuts. Application-level ones (open, save, close tab) live
 * in the native menu so the OS shows them and one place owns the behaviour
 * (DESIGN-SYSTEM §7).
 */

/** Wrap the selection in `marker`, or unwrap it if it is already wrapped. */
export function toggleWrap(view: EditorView, marker: string): boolean {
  const changes = view.state.changeByRange((range) => {
    const { from, to } = range;
    const before = view.state.doc.sliceString(Math.max(0, from - marker.length), from);
    const after = view.state.doc.sliceString(to, to + marker.length);

    if (before === marker && after === marker) {
      return {
        changes: [
          { from: from - marker.length, to: from },
          { from: to, to: to + marker.length }
        ],
        range: EditorSelection.range(from - marker.length, to - marker.length)
      };
    }

    const selected = view.state.doc.sliceString(from, to);
    if (
      selected.startsWith(marker) &&
      selected.endsWith(marker) &&
      selected.length > marker.length * 2
    ) {
      const inner = selected.slice(marker.length, selected.length - marker.length);
      return {
        changes: { from, to, insert: inner },
        range: EditorSelection.range(from, from + inner.length)
      };
    }

    return {
      changes: { from, to, insert: `${marker}${selected}${marker}` },
      range: selected
        ? EditorSelection.range(from + marker.length, to + marker.length)
        : EditorSelection.cursor(from + marker.length)
    };
  });

  view.dispatch(changes, { userEvent: 'input.format' });
  return true;
}

/** Turn the selection into a link, using the clipboard text when it is a URL. */
export function insertLink(view: EditorView): boolean {
  const range = view.state.selection.main;
  const selected = view.state.doc.sliceString(range.from, range.to);
  const insert = `[${selected}]()`;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    // Put the caret inside the parentheses, ready for the URL.
    selection: EditorSelection.cursor(range.from + insert.length - 1),
    userEvent: 'input.format'
  });
  return true;
}

export interface KeymapHooks {
  onFind?: () => void;
  onSave?: () => void;
  onGoToHeading?: () => void;
  onToggleSource?: () => void;
}

/**
 * Bind a key to a hook only when the hook exists.
 *
 * A binding wired to a hook nobody supplies is worse than no binding: it
 * swallows the key, so the default that would otherwise have run never does,
 * and the feature looks broken rather than absent.
 */
function fromHook(hook: (() => void) | undefined): () => boolean {
  return () => {
    if (!hook) return false;
    hook();
    return true;
  };
}

/**
 * Wrap a jump so it can be undone with Back.
 *
 * Anything that can move the caret more than a screen records where it came
 * from; ordinary caret movement does not.
 */
function asJump(command: (view: EditorView) => boolean) {
  return (view: EditorView): boolean => {
    pushJump(view);
    const moved = command(view);
    // Undo the record rather than "going back": walking back would push the
    // abandoned position onto the forward stack, so a later Forward would
    // travel somewhere the reader never went.
    if (!moved) cancelJump(view);
    return moved;
  };
}

export function editorKeymap(hooks: KeymapHooks = {}): Extension {
  return [
    history(),
    jumpHistoryKeeper,
    Prec.high(
      keymap.of([
        // Which key is which, and why, is in ui/keys.ts.
        // — Inline formatting —
        { key: keyOf('bold'), run: (view) => toggleWrap(view, '**') },
        { key: keyOf('italic'), run: (view) => toggleWrap(view, '*') },
        { key: keyOf('strike'), run: (view) => toggleWrap(view, '~~') },
        { key: keyOf('link'), run: insertLink },

        // — Block structure —
        { key: keyOf('heading1'), run: (view) => setHeading(view, 1) },
        { key: keyOf('heading2'), run: (view) => setHeading(view, 2) },
        { key: keyOf('heading3'), run: (view) => setHeading(view, 3) },
        { key: keyOf('bulletList'), run: (view) => toggleList(view, 'bullet') },
        { key: keyOf('orderedList'), run: (view) => toggleList(view, 'ordered') },
        { key: keyOf('taskList'), run: (view) => toggleList(view, 'task') },
        { key: keyOf('quote'), run: toggleQuote },

        // — Plain Up/Down step *into* a rendered block rather than over it.
        //   These return false whenever no block is adjacent, so ordinary
        //   line movement is untouched. —
        { key: 'ArrowDown', run: stepDownIntoBlock },
        { key: 'ArrowUp', run: stepUpIntoBlock },

        // — Moving around by block, the way a document editor does —
        { key: keyOf('nextBlock'), run: nextBlock },
        { key: keyOf('previousBlock'), run: prevBlock },
        { key: keyOf('nextHeading'), run: asJump(nextHeading) },
        { key: keyOf('previousHeading'), run: asJump(prevHeading) },
        { key: keyOf('selectBlock'), run: selectBlock },

        // — Folding a section away —
        {
          key: keyOf('foldSection'),
          run: (view) => toggleSectionAt(view, view.state.selection.main.head)
        },

        // — Moving the block itself —
        { key: keyOf('moveBlockUp'), run: moveBlockUp },
        { key: keyOf('moveBlockDown'), run: moveBlockDown },

        // — Where was I? Consumed either way: falling through to the default
        //   would move the caret a word sideways, which reads as a bug. —
        { key: keyOf('jumpBack'), run: (view) => (jumpBack(view), true) },
        { key: keyOf('jumpForward'), run: (view) => (jumpForward(view), true) },

        // — Tables. All three fall through when the caret is elsewhere, so Tab
        //   still indents, Shift+Tab still outdents and Escape still closes
        //   whatever is open. —
        { key: 'Tab', run: nextTableCell },
        { key: 'Shift-Tab', run: prevTableCell },
        { key: 'Escape', run: exitTable },

        { key: keyOf('find'), run: fromHook(hooks.onFind) },
        { key: keyOf('goToHeading'), run: fromHook(hooks.onGoToHeading) },
        { key: keyOf('goToLine'), run: gotoLine },
        { key: keyOf('toggleSource'), run: fromHook(hooks.onToggleSource) },
        { key: keyOf('save'), run: fromHook(hooks.onSave) }
      ])
    ),
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap, indentWithTab])
  ];
}
