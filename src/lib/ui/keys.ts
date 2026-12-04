/**
 * Every keyboard shortcut of the application, described once.
 *
 * A key can be heard in three places — the native menu, the window, the
 * editor — and the same press reaching two of them toggles something twice.
 * So each shortcut says here where it is heard; the window handler, the editor
 * keymap and the tooltips read this table instead of spelling keys of their
 * own. The menu's accelerators are declared in `src-tauri/src/menu.rs`, and a
 * test holds this table to that file.
 *
 * Not here: keys that belong to one widget (arrows in a tab strip, Escape in a
 * dialog) and the editor's contextual movement keys, which mean something only
 * where they are bound.
 */

/**
 * Where a shortcut is heard. `builtin` is CodeMirror's or the system's own
 * binding: nothing of ours listens, but the key is taken and is shown.
 */
export type KeyPlace = 'menu' | 'window' | 'editor' | 'builtin';

export interface KeyBinding {
  command: string;
  /** CodeMirror's notation: `Mod-Alt-1`, `Alt-Shift-f`. */
  key: string;
  at: readonly KeyPlace[];
  /**
   * The window leaves it alone inside the document: there the menu already
   * has it, and acting here as well would toggle twice.
   */
  outsideDocument?: boolean;
  /** Modifiers the window does not care about for this one. */
  either?: readonly ('Alt' | 'Shift')[];
}

const TAB_NUMBERS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;
const ZOOM = { at: ['window'], either: ['Alt', 'Shift'] } as const;

export const KEY_BINDINGS = [
  // — The file. —
  { command: 'newFile', key: 'Mod-n', at: ['menu'] },
  { command: 'open', key: 'Mod-o', at: ['menu'] },
  { command: 'openFolder', key: 'Mod-Shift-o', at: ['menu'] },
  // The editor's `find`, `save`, `goToHeading` and `goToLine` are a second
  // route for when the menu is not the one that got the key: WebView2 takes
  // Ctrl+P for printing before the page is asked, and the window's
  // accelerators run first.
  { command: 'save', key: 'Mod-s', at: ['menu', 'editor'] },
  { command: 'saveAs', key: 'Mod-Shift-s', at: ['menu'] },
  { command: 'exportHtml', key: 'Mod-Shift-e', at: ['menu'] },
  { command: 'print', key: 'Mod-Shift-p', at: ['menu'] },
  { command: 'closeTab', key: 'Mod-w', at: ['menu'] },
  { command: 'quit', key: 'Mod-q', at: ['menu'] },

  // — Finding one's way. —
  { command: 'find', key: 'Mod-f', at: ['menu', 'editor'] },
  { command: 'goToHeading', key: 'Mod-p', at: ['menu', 'editor'] },
  { command: 'goToLine', key: 'Mod-g', at: ['menu', 'editor'] },
  { command: 'toggleSource', key: 'Mod-/', at: ['editor'] },
  { command: 'nextTab', key: 'Mod-Tab', at: ['window'], either: ['Alt'] },
  { command: 'previousTab', key: 'Mod-Shift-Tab', at: ['window'], either: ['Alt'] },
  // The ninth is the last tab, however many there are. Not with Alt:
  // Ctrl+Alt+digit is a heading level, and AltGr types symbols.
  ...TAB_NUMBERS.map((n) => ({
    command: `tab${n}` as const,
    key: `Mod-${n}`,
    at: ['window'] as const,
    either: ['Shift'] as const
  })),

  // — Panels and views. Files on the left, outline on the right, two
  //   documents side by side: one key each, no mode switch. —
  { command: 'toggleSidebar', key: 'Mod-\\', at: ['menu', 'window'], outsideDocument: true },
  { command: 'toggleOutline', key: 'Mod-Alt-o', at: ['menu'] },
  { command: 'toggleOutline', key: 'Mod-Shift-\\', at: ['window'], outsideDocument: true },
  {
    command: 'toggleSplit',
    key: 'Mod-Alt-\\',
    at: ['menu', 'window'],
    outsideDocument: true,
    either: ['Shift']
  },
  // Source on the left, the page on the right. Alt because Ctrl+P is the
  // heading palette.
  {
    command: 'toggleSourceAndPreview',
    key: 'Mod-Alt-p',
    at: ['menu', 'window'],
    outsideDocument: true,
    either: ['Shift']
  },
  // Reading Mode. The menu shows it without an accelerator, so that
  // Ctrl+Shift+E can stay Export.
  { command: 'toggleReader', key: 'Mod-e', at: ['window'] },
  { command: 'foldAll', key: 'Mod-Alt-[', at: ['menu'] },
  { command: 'unfoldAll', key: 'Mod-Alt-]', at: ['menu'] },
  { command: 'formatDocument', key: 'Alt-Shift-f', at: ['menu'] },
  { command: 'settings', key: 'Mod-,', at: ['menu'] },
  // Zoom, as everywhere else: the whole window, not only the text.
  { command: 'zoomIn', key: 'Mod-=', ...ZOOM },
  { command: 'zoomIn', key: 'Mod-+', ...ZOOM },
  { command: 'zoomOut', key: 'Mod--', ...ZOOM },
  { command: 'zoomReset', key: 'Mod-0', ...ZOOM },

  // — Writing. Ctrl+E belongs to Reading Mode, so inline code has no shortcut
  //   until a free one is chosen rather than borrowed. —
  { command: 'bold', key: 'Mod-b', at: ['editor'] },
  { command: 'italic', key: 'Mod-i', at: ['editor'] },
  { command: 'strike', key: 'Mod-Shift-x', at: ['editor'] },
  { command: 'link', key: 'Mod-k', at: ['editor'] },
  { command: 'heading1', key: 'Mod-Alt-1', at: ['editor'] },
  { command: 'heading2', key: 'Mod-Alt-2', at: ['editor'] },
  { command: 'heading3', key: 'Mod-Alt-3', at: ['editor'] },
  { command: 'bulletList', key: 'Mod-Shift-8', at: ['editor'] },
  { command: 'orderedList', key: 'Mod-Shift-7', at: ['editor'] },
  { command: 'taskList', key: 'Mod-Shift-t', at: ['editor'] },
  { command: 'quote', key: 'Mod-Shift-q', at: ['editor'] },
  { command: 'undo', key: 'Mod-z', at: ['builtin'] },
  { command: 'redo', key: 'Mod-y', at: ['builtin'] },
  { command: 'cut', key: 'Mod-x', at: ['builtin'] },
  { command: 'copy', key: 'Mod-c', at: ['builtin'] },
  { command: 'paste', key: 'Mod-v', at: ['builtin'] },

  // — Moving around by block, and moving the block itself. Alt+arrows stay
  //   with CodeMirror's own move-line; the block move is the Ctrl+Shift pair,
  //   which Typora and Notion use. —
  { command: 'nextBlock', key: 'Mod-ArrowDown', at: ['editor'] },
  { command: 'previousBlock', key: 'Mod-ArrowUp', at: ['editor'] },
  { command: 'nextHeading', key: 'Mod-Alt-ArrowDown', at: ['editor'] },
  { command: 'previousHeading', key: 'Mod-Alt-ArrowUp', at: ['editor'] },
  { command: 'selectBlock', key: 'Mod-l', at: ['editor'] },
  // Ctrl+Shift+[ / ] are CodeMirror's own pair; this one adds "the section
  // the caret is in", which is what a document editor is usually asked for.
  { command: 'foldSection', key: 'Mod-Shift-f', at: ['editor'] },
  { command: 'moveBlockUp', key: 'Mod-Shift-ArrowUp', at: ['editor'] },
  { command: 'moveBlockDown', key: 'Mod-Shift-ArrowDown', at: ['editor'] },
  { command: 'jumpBack', key: 'Alt-ArrowLeft', at: ['editor'] },
  { command: 'jumpForward', key: 'Alt-ArrowRight', at: ['editor'] }
] as const satisfies readonly KeyBinding[];

export type KeyCommand = (typeof KEY_BINDINGS)[number]['command'];
/** What the window handler can be asked to do. */
export type WindowCommand = Extract<
  (typeof KEY_BINDINGS)[number],
  { at: readonly ['window'] | readonly ['menu', 'window'] }
>['command'];

const bindings: readonly KeyBinding[] = KEY_BINDINGS;

export interface Chord {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  /** As `KeyboardEvent.key` spells it, lower-cased for letters. */
  name: string;
}

export function parseKey(key: string): Chord {
  // The name may itself be `-`, so the modifiers are peeled off the front.
  const [, mods = '', name = ''] = /^((?:(?:Mod|Alt|Shift)-)*)(.+)$/.exec(key) ?? [];
  return {
    mod: mods.includes('Mod-'),
    alt: mods.includes('Alt-'),
    shift: mods.includes('Shift-'),
    name
  };
}

/** The first key of a command — the one the editor binds and a tooltip shows. */
export function keyOf(command: KeyCommand): string {
  return bindings.find((b) => b.command === command)!.key;
}

/** `Mod-Shift-x` as a reader sees it: `Ctrl+Shift+X`. */
export function shortcutOf(command: KeyCommand): string {
  const key = keyOf(command);
  const { name } = parseKey(key);
  const mods = key.slice(0, key.length - name.length).replace(/-/g, '+');
  return mods.replace('Mod+', 'Ctrl+') + (name.length === 1 ? name.toUpperCase() : name);
}

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Whether the window's binding is the one just pressed. */
export function matchesPress(binding: KeyBinding, press: KeyPress): boolean {
  const chord = parseKey(binding.key);
  const either = binding.either ?? [];
  return (
    chord.mod === (press.ctrlKey || press.metaKey) &&
    (either.includes('Alt') || chord.alt === press.altKey) &&
    (either.includes('Shift') || chord.shift === press.shiftKey) &&
    chord.name.toLowerCase() === press.key.toLowerCase()
  );
}

/** What the window should do about a key press, if anything. */
export function windowCommand(press: KeyPress, inDocument: boolean): WindowCommand | null {
  const hit = bindings.find(
    (b) => b.at.includes('window') && !(inDocument && b.outsideDocument) && matchesPress(b, press)
  );
  return (hit?.command as WindowCommand | undefined) ?? null;
}
