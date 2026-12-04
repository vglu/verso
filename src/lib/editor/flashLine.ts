import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';

/**
 * A brief highlight on the line a click jumped to. The scroll is instant, so
 * this is what says where the reader landed. The fade itself is CSS
 * (`.cm-flash`); the class is taken off once it has run.
 */
const FLASH_MS = 300;

const setFlash = StateEffect.define<number | null>();
const line = Decoration.line({ class: 'cm-flash' });

const field = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setFlash)) continue;
      if (effect.value === null) return Decoration.none;
      return Decoration.set([line.range(tr.state.doc.lineAt(effect.value).from)]);
    }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (f) => EditorView.decorations.from(f)
});

const timers = new WeakMap<EditorView, number>();

export function flashLine(view: EditorView, pos: number): void {
  window.clearTimeout(timers.get(view));
  view.dispatch({ effects: setFlash.of(pos) });
  timers.set(
    view,
    window.setTimeout(() => {
      if (view.dom.isConnected) view.dispatch({ effects: setFlash.of(null) });
    }, FLASH_MS)
  );
}

export function flashing(): Extension {
  return field;
}
