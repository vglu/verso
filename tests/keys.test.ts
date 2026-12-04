import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  KEY_BINDINGS,
  matchesPress,
  parseKey,
  shortcutOf,
  windowCommand,
  type KeyBinding,
  type KeyPress
} from '../src/lib/ui/keys';

const bindings: readonly KeyBinding[] = KEY_BINDINGS;

/** One spelling per chord, so `Alt-Mod-o` and `Mod-Alt-o` are the same key. */
function chordId(key: string): string {
  const c = parseKey(key);
  return [c.mod && 'Mod', c.alt && 'Alt', c.shift && 'Shift', c.name.toLowerCase()]
    .filter(Boolean)
    .join('-');
}

function press(key: string, mods: Partial<KeyPress> = {}): KeyPress {
  return { key, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, ...mods };
}

describe('the table of keys', () => {
  it('gives no key to two bindings', () => {
    const seen = new Map<string, string>();
    for (const b of bindings) {
      const id = chordId(b.key);
      expect(seen.get(id), `${b.key}: ${seen.get(id)} and ${b.command}`).toBeUndefined();
      seen.set(id, b.command);
    }
  });

  it('has no key press that two window bindings would answer', () => {
    const inWindow = bindings.filter((b) => b.at.includes('window'));
    for (const name of new Set(inWindow.map((b) => parseKey(b.key).name))) {
      for (const altKey of [false, true]) {
        for (const shiftKey of [false, true]) {
          const hits = inWindow.filter((b) => matchesPress(b, press(name, { altKey, shiftKey })));
          expect(hits.map((b) => b.command).length, `${name} ${altKey} ${shiftKey}`).toBeLessThan(
            2
          );
        }
      }
    }
  });

  it('lets the window stand back for the menu inside the document', () => {
    for (const b of bindings) {
      if (b.at.includes('menu') && b.at.includes('window')) {
        expect(b.outsideDocument, b.command).toBe(true);
      }
    }
  });

  it('hears these, and only these, in both the menu and the editor', () => {
    const both = bindings.filter((b) => b.at.includes('menu') && b.at.includes('editor'));
    expect(both.map((b) => b.command)).toEqual(['save', 'find', 'goToHeading', 'goToLine']);
  });

  it("agrees with the native menu's accelerators", () => {
    const rust = readFileSync('src-tauri/src/menu.rs', 'utf8');
    const declared = new Map<string, string>();
    const item = /MenuItemBuilder::with_id\(\s*"(\w+)"[\s\S]*?\.build\(app\)\?/g;
    for (const [block, id] of rust.matchAll(item)) {
      const accelerator = /\.accelerator\("((?:[^"\\]|\\.)*)"\)/.exec(block)?.[1];
      if (!accelerator) continue;
      const key = accelerator
        .replace(/\\\\/g, '\\')
        .replace('CmdOrCtrl', 'Mod')
        .replace(/\+/g, '-');
      declared.set(id!, chordId(key));
    }
    const listed = new Map(
      bindings.filter((b) => b.at.includes('menu')).map((b) => [b.command, chordId(b.key)])
    );
    expect(declared.size).toBeGreaterThan(15);
    expect(Object.fromEntries(listed)).toEqual(Object.fromEntries(declared));
  });
});

describe('what the window does with a key', () => {
  const cases: Array<[KeyPress, boolean, string | null]> = [
    [press('Tab'), true, 'nextTab'],
    [press('Tab', { shiftKey: true }), true, 'previousTab'],
    [press('\\'), false, 'toggleSidebar'],
    [press('\\'), true, null],
    [press('\\', { shiftKey: true }), false, 'toggleOutline'],
    [press('\\', { altKey: true, shiftKey: true }), false, 'toggleSplit'],
    [press('p', { altKey: true }), false, 'toggleSourceAndPreview'],
    [press('p', { altKey: true }), true, null],
    [press('p'), false, null],
    [press('E'), true, 'toggleReader'],
    [press('e', { shiftKey: true }), false, null],
    [press('+', { shiftKey: true }), true, 'zoomIn'],
    [press('='), true, 'zoomIn'],
    [press('-'), false, 'zoomOut'],
    [press('0'), false, 'zoomReset'],
    [press('9'), false, 'tab9'],
    [press('1', { shiftKey: true }), false, 'tab1'],
    [press('1', { altKey: true }), false, null],
    [press('s'), false, null],
    [press('e', { ctrlKey: false }), false, null],
    [press('e', { ctrlKey: false, metaKey: true }), false, 'toggleReader']
  ];

  it.each(cases)('%o in document: %s → %s', (event, inDocument, expected) => {
    expect(windowCommand(event, inDocument)).toBe(expected);
  });
});

describe('how a key is shown', () => {
  it('reads the way the toolbar has always shown it', () => {
    expect(shortcutOf('newFile')).toBe('Ctrl+N');
    expect(shortcutOf('heading2')).toBe('Ctrl+Alt+2');
    expect(shortcutOf('strike')).toBe('Ctrl+Shift+X');
    expect(shortcutOf('formatDocument')).toBe('Alt+Shift+F');
    expect(shortcutOf('bulletList')).toBe('Ctrl+Shift+8');
    expect(shortcutOf('toggleReader')).toBe('Ctrl+E');
    expect(shortcutOf('zoomOut')).toBe('Ctrl+-');
  });
});
