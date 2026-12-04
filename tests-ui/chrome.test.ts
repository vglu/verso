import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The window chrome: what it shows, and what the keyboard can do with it. */
const pluginsLoad = vi.fn();

vi.mock('../src/lib/ipc/commands', () => ({
  pluginsLoad: (...a: unknown[]) => pluginsLoad(...a),
  pluginsDir: vi.fn(async () => ''),
  revealInOs: vi.fn(),
  openExternal: vi.fn(),
  readFile: vi.fn(),
  saveFile: vi.fn(),
  statFile: vi.fn(async () => ({ exists: true, mtimeMs: 1 })),
  watchPaths: vi.fn(async () => undefined),
  draftSave: vi.fn(async () => undefined),
  draftGet: vi.fn(async () => null),
  draftDelete: vi.fn(async () => undefined),
  draftsList: vi.fn(async () => []),
  settingsLoad: vi.fn(async () => ({})),
  settingsSave: vi.fn(async () => undefined),
  setMenuLabels: vi.fn(async () => undefined)
}));
vi.mock('../src/lib/ipc/dialogs', () => ({
  pickSaveTarget: vi.fn(async () => null),
  pickThemeFile: vi.fn(async () => null)
}));

const { tabs } = await import('../src/lib/stores/tabs.svelte');
const { workspace } = await import('../src/lib/stores/workspace.svelte');
const { dropTarget } = await import('../src/lib/stores/dropTarget.svelte');
const { createEditor } = await import('../src/lib/editor/createEditor');
const { pluginHost, SANDBOX } = await import('../src/lib/plugins/host');
const { plugins } = await import('../src/lib/plugins/registry.svelte');
const { followFileDrag } = await import('../src/lib/ui/fileDrag');
const Toolbar = (await import('../src/lib/components/Toolbar.svelte')).default;
const TabBar = (await import('../src/lib/components/TabBar.svelte')).default;
const SplitDivider = (await import('../src/lib/components/SplitDivider.svelte')).default;
const SettingsModal = (await import('../src/lib/components/SettingsModal.svelte')).default;
const AboutModal = (await import('../src/lib/components/AboutModal.svelte')).default;

const mounted: Array<Record<string, unknown>> = [];
const noop = (): void => {};

function show<P extends Record<string, unknown>>(
  component: Parameters<typeof mount<P, Record<string, unknown>>>[0],
  props: P
): HTMLElement {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(component, { target, props }));
  flushSync();
  return target;
}

const key = (target: Element, name: string): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  flushSync();
};

beforeEach(() => {
  tabs.tabs = [];
  tabs.unsplit();
  tabs.activeIndex = -1;
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance);
  document.body.innerHTML = '';
  tabs.tabs = [];
  tabs.unsplit();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the toolbar', () => {
  function toolbar(width: number): HTMLElement {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
    tabs.openUntitled('', 'doc', 'text');
    const parent = document.createElement('div');
    const handle = createEditor({ parent, doc: 'text', dir: '', fileName: 'a.md' });
    handle.setReaderMode(false);
    tabs.registerHandle('doc', handle);
    return show(Toolbar, {
      revision: 1,
      markdown: true,
      onNew: noop,
      onOpen: noop,
      onSave: noop,
      onFormat: noop
    });
  }
  const onStrip = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>('.tool')];

  it('is one Tab stop, moved by arrows over what is enabled', () => {
    const el = toolbar(2000);
    expect(el.querySelector('.more')).toBeNull();
    const stops = () => onStrip(el).filter((b) => b.tabIndex === 0);
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.getAttribute('aria-label')).toBe('New file');

    stops()[0]!.focus();
    key(document.activeElement!, 'ArrowRight');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Open file');
    expect(stops()).toEqual([document.activeElement]);

    key(document.activeElement!, 'End');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Format document');
    key(document.activeElement!, 'ArrowRight');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('New file');
    // Undo has nothing to undo, so the arrows step over it.
    expect(onStrip(el).find((b) => b.getAttribute('aria-label') === 'Undo')!.disabled).toBe(true);
  });

  it('moves what does not fit into a menu with the same state', () => {
    const el = toolbar(300);
    const strip = onStrip(el);
    const more = el.querySelector<HTMLButtonElement>('.more')!;
    expect(strip.length).toBeLessThan(12);
    expect(more.getAttribute('aria-expanded')).toBe('false');
    // The view switch is not part of what overflows.
    expect(el.querySelectorAll('.mode-btn')).toHaveLength(2);

    more.focus();
    more.click();
    flushSync();
    const items = [...document.querySelectorAll<HTMLElement>('.menu .item')];
    const names = [
      ...strip.filter((b) => b !== more).map((b) => b.getAttribute('aria-label')),
      ...items.map((i) => i.querySelector('.text')!.textContent)
    ];
    // Every command is in exactly one of the two places.
    expect(names).toHaveLength(27);
    expect(new Set(names).size).toBe(27);
    const bold = items.find((i) => i.textContent?.includes('Bold'))!;
    expect(bold.getAttribute('role')).toBe('menuitemcheckbox');
    expect(bold.getAttribute('aria-checked')).toBe('false');
    expect(document.activeElement?.getAttribute('role')).toBe('menu');

    // Closing it takes the state its props came from with it.
    key(document.activeElement!, 'Escape');
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('the tab strip', () => {
  const strip = () => show(TabBar, { pane: 0, onCloseTab: noop, onCloseTabs: noop });
  const menu = () => [...document.querySelectorAll<HTMLElement>('.menu .item')];
  const item = (name: string) => menu().find((i) => i.textContent?.trim() === name)!;

  it('dims what a single tab cannot do, and skips it from the keyboard', () => {
    const closeMany = vi.fn();
    tabs.openUntitled('', 'only', 'x');
    const el = show(TabBar, { pane: 0, onCloseTab: noop, onCloseTabs: closeMany });
    el.querySelector('.tab')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    flushSync();

    expect(item('Close others').getAttribute('aria-disabled')).toBe('true');
    expect(item('Close to the right').getAttribute('aria-disabled')).toBe('true');
    expect(item('Close all').hasAttribute('aria-disabled')).toBe(false);

    item('Close others').click();
    flushSync();
    expect(closeMany).not.toHaveBeenCalled();
    expect(menu().length).toBeGreaterThan(0);

    key(document.querySelector('.menu')!, 'ArrowDown');
    expect(document.querySelector('.item.selected')!.textContent?.trim()).toBe('Close all');
  });

  it('tells twins apart and reads the whole name out', () => {
    tabs.openUntitled('', 'one', 'x');
    tabs.openUntitled('', 'two', 'x');
    for (const [i, folder] of ['api', 'web'].entries()) {
      tabs.tabs[i]!.fileName = 'README.md';
      tabs.tabs[i]!.path = `C:/work/${folder}/README.md`;
    }
    const el = strip();
    expect([...el.querySelectorAll('.hint')].map((h) => h.textContent)).toEqual(['api', 'web']);
    expect(el.querySelector('.tab')!.getAttribute('aria-label')).toBe('README.md, api');
  });

  it('drags a tab into the other pane, showing where it would land', () => {
    tabs.openUntitled('', 'a', 'x');
    tabs.openUntitled('', 'b', 'y');
    tabs.toggleSplit();
    const el = strip();
    const other = document.createElement('div');
    other.dataset.pane = '1';
    document.body.appendChild(other);
    document.elementFromPoint = () => other;
    const tab = el.querySelector('.tab')!;
    const pointer = (type: string, target: EventTarget, x: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 0 });
      Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: 'mouse' } });
      target.dispatchEvent(event);
    };

    pointer('pointerdown', tab, 0);
    pointer('pointermove', window, 2);
    expect(dropTarget.pane).toBeNull();
    pointer('pointermove', window, 400);
    expect(dropTarget.pane).toBe(1);

    key(document.body, 'Escape');
    expect(dropTarget.pane).toBeNull();
    pointer('pointerup', window, 400);
    expect(tabs.tabs[0]!.pane).toBe(0);

    pointer('pointerdown', tab, 0);
    pointer('pointermove', window, 400);
    pointer('pointerup', window, 400);
    expect(tabs.tabs[0]!.pane).toBe(1);
    expect(dropTarget.pane).toBeNull();
  });
});

describe('files dragged over the window', () => {
  it('shows the pane they would open in, and opens them there', async () => {
    tabs.openUntitled('', 'a', 'x');
    tabs.openUntitled('', 'b', 'y');
    tabs.toggleSplit();
    tabs.focusPane(1);
    const left = document.createElement('div');
    left.dataset.pane = '0';
    document.elementFromPoint = () => left;
    const opened: Array<[string, number]> = [];
    const follow = followFileDrag(
      (path) => path.endsWith('.md'),
      async (path) => void opened.push([path, tabs.focusedPane])
    );
    const position = { x: 1, y: 1 };

    await follow({ payload: { type: 'enter', paths: ['a.png'], position } });
    expect(dropTarget.pane).toBeNull();
    await follow({ payload: { type: 'leave' } });

    await follow({ payload: { type: 'enter', paths: ['a.md'], position } });
    await follow({ payload: { type: 'over', position } });
    expect(dropTarget.pane).toBe(0);
    await follow({ payload: { type: 'drop', paths: ['a.md', 'a.png'], position } });
    expect(dropTarget.pane).toBeNull();
    expect(opened).toEqual([['a.md', 0]]);
  });
});

describe('the split divider', () => {
  it('moves with the arrows and stops at its limits', () => {
    workspace.splitRatio = 0.5;
    const el = show(SplitDivider, {});
    const divider = el.querySelector<HTMLElement>('[role="separator"]')!;
    expect(divider.tabIndex).toBe(0);

    key(divider, 'ArrowRight');
    expect(workspace.splitRatio).toBeCloseTo(0.52);
    expect(divider.getAttribute('aria-valuenow')).toBe('52');
    key(divider, 'ArrowLeft');
    key(divider, 'ArrowLeft');
    expect(workspace.splitRatio).toBeCloseTo(0.48);
    key(divider, 'End');
    expect(workspace.splitRatio).toBe(0.8);
    key(divider, 'Home');
    expect(workspace.splitRatio).toBe(0.2);
  });

  it('lets go when the pointer is cancelled', () => {
    const el = show(SplitDivider, {});
    const divider = el.querySelector<HTMLElement>('[role="separator"]')!;
    divider.setPointerCapture = noop;
    divider.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(document.documentElement.classList.contains('resizing')).toBe(true);
    window.dispatchEvent(new MouseEvent('pointercancel'));
    flushSync();
    expect(document.documentElement.classList.contains('resizing')).toBe(false);
    expect(divider.classList.contains('active')).toBe(false);
  });
});

/** A worker that answers a load the way the source asks it to. */
function stubWorker(): void {
  vi.stubGlobal(
    'Worker',
    class {
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror = null;
      postMessage(message: { type: string; id: string; source: string }): void {
        if (message.type !== 'load') return;
        const say = (data: object) => this.onmessage?.({ data });
        say({ type: 'loading', id: message.id });
        if (message.source === 'bad') say({ type: 'failed', id: message.id, error: 'SyntaxError' });
        if (message.source === 'good') say({ type: 'loaded', id: message.id });
      }
      terminate(): void {}
    }
  );
}

const plugin = (id: string, source: string) => ({
  manifest: {
    id,
    name: id,
    description: '',
    version: '1',
    author: '',
    entry: 'index.js',
    extensions: []
  },
  source,
  dir: ''
});

describe('plugins that do not work', () => {
  it('are listed in Settings with the reason', async () => {
    vi.useFakeTimers();
    stubWorker();
    pluginsLoad.mockResolvedValue({
      plugins: [plugin('fine', 'good'), plugin('syntax', 'bad'), plugin('stuck', 'hang')],
      broken: [{ folder: 'downloaded', reason: 'entryOutside', detail: '../x.js' }]
    });

    await plugins.load(['fine', 'syntax', 'stuck']);
    await vi.advanceTimersByTimeAsync(2100);
    expect(plugins.failures).toEqual({
      syntax: { kind: 'load', detail: 'SyntaxError' },
      stuck: { kind: 'timeout' }
    });

    show(SettingsModal, { onClose: noop });
    const text = document.body.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('downloaded');
    expect(text).toContain('The entry file is outside the plugin folder: ../x.js');
    expect(text).toContain('Failed to load: SyntaxError');
    expect(text).toContain('Took too long and was stopped');
    expect(plugins.failures[SANDBOX]).toBeUndefined();

    plugins.setEnabled('syntax', false);
    plugins.setEnabled('stuck', false);
    expect(plugins.failures).toEqual({});
    pluginHost.reset();
  });

  it('says so when the folder cannot be read at all', async () => {
    pluginsLoad.mockRejectedValue({ kind: 'Io', message: 'access denied' });
    await plugins.load([]);
    show(SettingsModal, { onClose: noop });
    expect(document.body.textContent).toContain('access denied');
  });
});

describe('Settings', () => {
  it('is grouped, with the two bars next to each other', () => {
    show(SettingsModal, { onClose: noop });
    const headings = [...document.querySelectorAll('h3')].map((h) => h.textContent);
    expect(headings).toEqual(['Appearance', 'Editing and saving', 'Window', 'Plugins']);
    const rows = [...document.querySelectorAll('[aria-labelledby="settings-window"] .label')].map(
      (l) => l.textContent
    );
    expect(rows.slice(0, 2)).toEqual(['Show formatting toolbar', 'Show status bar']);
  });
});

describe('About', () => {
  it('keeps "Copied" on screen and announces it', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => {}) } });
    show(AboutModal, { onClose: noop });
    const live = document.querySelector('.announce')!;
    expect(live.textContent).toBe('');

    const row = [...document.querySelectorAll<HTMLButtonElement>('.row')][1]!;
    row.click();
    await vi.waitFor(() => expect(live.textContent).toBe('Copied'));
    expect(row.querySelector('.hint')!.classList.contains('said')).toBe(true);
  });
});
