import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A start that waits for nothing it need not, themes and shipped plugins. */
const ipc = {
  sessionLoad: vi.fn(),
  listDir: vi.fn(),
  resolveTreeRoot: vi.fn(),
  readTheme: vi.fn(),
  themesList: vi.fn(),
  setMenuLabels: vi.fn(),
  pluginsLoad: vi.fn(),
  revealInOs: vi.fn()
};
const pickThemeFile = vi.fn();

vi.mock('../src/lib/ipc/commands', () => ({
  sessionLoad: (...a: unknown[]) => ipc.sessionLoad(...a),
  sessionSave: vi.fn(async () => undefined),
  listDir: (...a: unknown[]) => ipc.listDir(...a),
  resolveTreeRoot: (...a: unknown[]) => ipc.resolveTreeRoot(...a),
  readTheme: (...a: unknown[]) => ipc.readTheme(...a),
  themesList: (...a: unknown[]) => ipc.themesList(...a),
  setMenuLabels: (...a: unknown[]) => ipc.setMenuLabels(...a),
  pluginsLoad: (...a: unknown[]) => ipc.pluginsLoad(...a),
  pluginsDir: vi.fn(async () => ''),
  revealInOs: (...a: unknown[]) => ipc.revealInOs(...a),
  settingsLoad: vi.fn(async () => ({})),
  settingsSave: vi.fn(async () => undefined),
  readFile: vi.fn(),
  saveFile: vi.fn(),
  statFile: vi.fn(async () => ({ exists: true, mtimeMs: 1 })),
  watchPaths: vi.fn(async () => undefined),
  draftSave: vi.fn(async () => undefined),
  draftGet: vi.fn(async () => null),
  draftDelete: vi.fn(async () => undefined),
  draftsList: vi.fn(async () => [])
}));
vi.mock('../src/lib/ipc/dialogs', () => ({
  pickSaveTarget: vi.fn(),
  pickThemeFile: (...a: unknown[]) => pickThemeFile(...a)
}));

const { tabs } = await import('../src/lib/stores/tabs.svelte');
const { workspace } = await import('../src/lib/stores/workspace.svelte');
const { restoreSession } = await import('../src/lib/stores/session');
const { settings } = await import('../src/lib/stores/settings.svelte');
const { plugins } = await import('../src/lib/plugins/registry.svelte');
const { pluginHost } = await import('../src/lib/plugins/host');
const { BUILT_IN_THEMES, builtInThemeCss } = await import('../src/lib/ui/themes');
const SettingsModal = (await import('../src/lib/components/SettingsModal.svelte')).default;
const Sidebar = (await import('../src/lib/components/Sidebar.svelte')).default;

const never = <T>(): Promise<T> => new Promise<T>(() => {});
const mounted: Array<Record<string, unknown>> = [];

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.listDir.mockResolvedValue([]);
  ipc.themesList.mockResolvedValue({ dir: '/cfg/themes', themes: [] });
  ipc.setMenuLabels.mockResolvedValue(undefined);
  ipc.pluginsLoad.mockResolvedValue({ plugins: [], broken: [] });
  pickThemeFile.mockReset();
  vi.spyOn(pluginHost, 'load').mockImplementation(() => {});
  tabs.tabs = [];
  tabs.activeIndex = -1;
  workspace.treeRoot = null;
  workspace.children = {};
  workspace.rootPending = false;
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance);
  document.body.innerHTML = '';
  settings.setThemeFile(null);
  vi.restoreAllMocks();
});

describe('restoring a session', () => {
  it('does not wait for the folder, however long it takes', async () => {
    ipc.sessionLoad.mockResolvedValue({
      tabs: [{ path: '/share/a.md' }],
      activeIndex: 0,
      treeRoot: '/share'
    });
    ipc.listDir.mockReturnValue(never());

    const restored = await restoreSession();

    expect(restored.opened).toBe(1);
    expect(workspace.treeRoot).toBe('/share');
  });

  it('drops a slow answer about a folder once another was chosen', async () => {
    let answer!: (root: string) => void;
    ipc.resolveTreeRoot.mockReturnValue(new Promise<string>((r) => (answer = r)));

    const slow = workspace.setRootFromFile('/share/a.md');
    await workspace.setRoot('/local', { pinned: true });
    answer('/share');
    await slow;

    expect(workspace.treeRoot).toBe('/local');
  });
});

describe('a folder that has not answered yet', () => {
  it('is not called empty', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(
      mount(Sidebar, {
        target,
        props: { onOpenFile: () => {}, onNewFile: () => {}, onAbout: () => {} }
      })
    );
    ipc.listDir.mockReturnValue(never());
    void workspace.setRoot('/share');
    flushSync();

    expect(target.textContent).not.toContain('No Markdown files');

    workspace.children = { '/share': [] };
    flushSync();
    expect(target.textContent).toContain('No Markdown files');
  });
});

describe('the themes that ship', () => {
  it('are five, each with a stylesheet', async () => {
    expect(BUILT_IN_THEMES.map((t) => t.name)).toEqual([
      'Blush',
      'Mint',
      'Overworld',
      'Paper',
      'Tiffany'
    ]);
    for (const theme of BUILT_IN_THEMES) {
      expect(await builtInThemeCss(theme.value)).toContain('--bg');
    }
  });

  it('are applied without reading any file', async () => {
    settings.setThemeFile('builtin:mint');

    await vi.waitFor(() =>
      expect(document.getElementById('verso-user-theme')?.textContent).toContain('Mint')
    );
    expect(ipc.readTheme).not.toHaveBeenCalled();
  });

  it('say so when this version has no theme of that name', async () => {
    settings.setThemeFile('builtin:gone');

    await vi.waitFor(() => expect(settings.themeError).not.toBeNull());
  });
});

describe('the theme list in Settings', () => {
  async function open(): Promise<HTMLSelectElement> {
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(mount(SettingsModal, { target, props: { onClose: () => {} } }));
    await vi.waitFor(() => expect(ipc.themesList).toHaveBeenCalled());
    await Promise.resolve();
    flushSync();
    return document.querySelector<HTMLSelectElement>('select.theme-select')!;
  }

  const choose = (select: HTMLSelectElement, value: string): void => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
  };

  it('offers what ships and what is in the folder', async () => {
    ipc.themesList.mockResolvedValue({
      dir: '/cfg/themes',
      themes: [{ name: 'mine', path: '/cfg/themes/mine.css' }]
    });
    ipc.readTheme.mockResolvedValue(':root { --bg: red; }');
    const select = await open();
    const names = [...select.options].map((o) => o.textContent);

    expect(names).toEqual(expect.arrayContaining(['Mint', 'Paper', 'mine']));
    choose(select, '/cfg/themes/mine.css');
    expect(settings.value.themeFile).toBe('/cfg/themes/mine.css');
  });

  it('keeps the theme in force when the file dialog is cancelled', async () => {
    settings.setThemeFile('builtin:paper');
    pickThemeFile.mockResolvedValue(null);
    const select = await open();

    choose(select, ':choose');
    await Promise.resolve();

    expect(settings.value.themeFile).toBe('builtin:paper');
    expect(select.value).toBe('builtin:paper');
  });
});

describe('the plugins that ship, in the application', () => {
  it('are listed and off', async () => {
    await plugins.load([]);

    expect(plugins.installed.map((p) => p.manifest.id)).toContain('fix-markdown');
    expect(plugins.runnable()).toEqual([]);
    expect(pluginHost.load).not.toHaveBeenCalled();
  });

  it('give way to a folder with the same id', async () => {
    const own = {
      manifest: {
        id: 'fix-markdown',
        name: 'Mine',
        description: '',
        version: '9',
        author: '',
        entry: 'index.js',
        extensions: []
      },
      source: '',
      dir: '/cfg/plugins/fix-markdown'
    };
    ipc.pluginsLoad.mockResolvedValue({ plugins: [own], broken: [] });

    await plugins.load(['fix-markdown']);

    expect(plugins.installed.filter((p) => p.manifest.id === 'fix-markdown')).toHaveLength(1);
    expect(plugins.runnable()).toEqual([{ id: 'fix-markdown', name: 'Mine' }]);
  });

  it('reach the menu as soon as one is switched on', async () => {
    await plugins.load([]);
    settings.setPluginEnabled('align-tables', true);

    await vi.waitFor(() =>
      expect(ipc.setMenuLabels).toHaveBeenLastCalledWith(expect.any(Object), [
        { id: 'align-tables', name: 'Align Tables' }
      ])
    );
    settings.setPluginEnabled('align-tables', false);
  });
});
