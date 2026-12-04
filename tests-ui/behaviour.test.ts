import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Things that did something other than what they said they would. */
const listDir = vi.fn();
const resolveTreeRoot = vi.fn();

vi.mock('../src/lib/ipc/commands', () => ({
  listDir: (...a: unknown[]) => listDir(...a),
  resolveTreeRoot: (...a: unknown[]) => resolveTreeRoot(...a),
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
  setMenuLabels: vi.fn(async () => undefined),
  pluginsLoad: vi.fn(async () => [])
}));
vi.mock('../src/lib/ipc/dialogs', () => ({ pickSaveTarget: vi.fn(async () => null) }));

const { tabs } = await import('../src/lib/stores/tabs.svelte');
const { workspace } = await import('../src/lib/stores/workspace.svelte');
const { createEditor } = await import('../src/lib/editor/createEditor');
const { toggleWrap, insertLink } = await import('../src/lib/editor/keymap');
const { setHeading, toggleList } = await import('../src/lib/editor/format');
const { openSearchPanel, searchPanelOpen } = await import('@codemirror/search');
const { pluginHost } = await import('../src/lib/plugins/host');

function editor(doc = 'hello\n') {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  return createEditor({ parent, doc, dir: '/docs', fileName: 'note.md' });
}

const entry = (name: string) => ({ name, path: `/root/${name}`, isDir: false });

beforeEach(() => {
  listDir.mockReset();
  resolveTreeRoot.mockReset();
  tabs.tabs = [];
  tabs.split = false;
  tabs.previewPane = null;
  tabs.focusedPane = 0;
  tabs.activeIndex = -1;
  workspace.treeRoot = null;
  workspace.children = {};
  workspace.expanded = {};
});

describe('Reading Mode', () => {
  it('refuses every editing command', () => {
    const handle = editor();
    const view = handle.view;

    toggleWrap(view, '**');
    insertLink(view);
    setHeading(view, 2);
    toggleList(view, 'bullet');
    handle.replaceAll('formatted');

    expect(handle.getContent()).toBe('hello\n');
    handle.destroy();
  });

  it('still takes a reload from disk, and edits once reading is off', () => {
    const handle = editor();
    handle.setContent('from disk\n');
    expect(handle.getContent()).toBe('from disk\n');

    handle.setReaderMode(false);
    setHeading(handle.view, 1);
    expect(handle.getContent()).toBe('# from disk\n');
    handle.destroy();
  });
});

describe('the search panel', () => {
  it('closes on Escape from its own field', () => {
    const handle = editor();
    openSearchPanel(handle.view);
    const field = handle.view.dom.querySelector<HTMLInputElement>('.md-search-field')!;

    field.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true })
    );

    expect(searchPanelOpen(handle.view.state)).toBe(false);
    handle.destroy();
  });
});

describe('Source and Preview', () => {
  it('leaves no document hidden behind the page', () => {
    tabs.openUntitled('', 'a', 'left');
    tabs.openUntitled('', 'b', 'right');
    tabs.toggleSplit();

    tabs.toggleSourceAndPreview();

    expect(tabs.entriesIn(1)).toHaveLength(0);
    expect(tabs.active?.id).toBe('b');
  });
});

describe('the file tree', () => {
  it('keeps both folders when two are expanded at once', async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    listDir.mockImplementation(async (dir: string) => {
      if (dir === '/root/one') await slow;
      return [entry(`${dir}.md`)];
    });

    const first = workspace.toggleDir('/root/one');
    await workspace.toggleDir('/root/two');
    release();
    await first;

    expect(Object.keys(workspace.children).sort()).toEqual(['/root/one', '/root/two']);
  });

  it('stays on screen while it is being refreshed', async () => {
    listDir.mockResolvedValue([entry('a.md')]);
    await workspace.setRoot('/root');
    let release!: (v: unknown) => void;
    listDir.mockReturnValueOnce(new Promise((r) => (release = r)));

    const refreshing = workspace.refreshTree();
    expect(workspace.children['/root']).toHaveLength(1);

    release([entry('a.md'), entry('b.md')]);
    await refreshing;
    expect(workspace.children['/root']).toHaveLength(2);
  });

  it('follows a file opened from elsewhere, unless the reader chose the folder', async () => {
    listDir.mockResolvedValue([]);
    resolveTreeRoot.mockResolvedValue('/other');
    await workspace.setRoot('/root');

    expect(workspace.needsRootFor('/root/sub/a.md')).toBe(false);
    expect(workspace.needsRootFor('/other/b.md')).toBe(true);

    await workspace.setRoot('/chosen', { pinned: true });
    expect(workspace.needsRootFor('/other/b.md')).toBe(false);
  });
});

describe('a plugin that hangs', () => {
  it('does not take the others down with it', async () => {
    const posted: Array<{ type: string; id: string }> = [];
    vi.stubGlobal(
      'Worker',
      class {
        onmessage = null;
        onerror = null;
        postMessage(message: { type: string; id: string }): void {
          posted.push(message);
        }
        terminate(): void {}
      }
    );
    vi.useFakeTimers();
    const plugin = (id: string) => ({
      manifest: {
        id,
        name: id,
        description: '',
        version: '1',
        author: '',
        entry: 'i.js',
        extensions: []
      },
      source: '',
      dir: ''
    });
    pluginHost.reset();
    pluginHost.load(plugin('good'));
    pluginHost.load(plugin('hangs'));
    posted.length = 0;

    const call = pluginHost.format('hangs', 'x', {
      fileName: 'a.json',
      extension: 'json'
    } as never);
    await vi.advanceTimersByTimeAsync(2500);
    await call;

    expect(posted.filter((m) => m.type === 'load').map((m) => m.id)).toEqual(['good']);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    pluginHost.reset();
  });
});
