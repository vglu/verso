import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Data safety and toolbar defects found by review. */
const ipc = {
  saveFile: vi.fn(),
  readFile: vi.fn(),
  statFile: vi.fn(),
  draftGet: vi.fn(),
  draftsList: vi.fn()
};

vi.mock('../src/lib/ipc/commands', () => ({
  saveFile: (...a: unknown[]) => ipc.saveFile(...a),
  readFile: (...a: unknown[]) => ipc.readFile(...a),
  statFile: (...a: unknown[]) => ipc.statFile(...a),
  draftGet: (...a: unknown[]) => ipc.draftGet(...a),
  draftsList: (...a: unknown[]) => ipc.draftsList(...a),
  draftSave: vi.fn(async () => undefined),
  draftDelete: vi.fn(async () => undefined),
  watchPaths: vi.fn(async () => undefined),
  settingsLoad: vi.fn(async () => ({})),
  settingsSave: vi.fn(async () => undefined),
  setMenuLabels: vi.fn(async () => undefined),
  sessionLoad: vi.fn(async () => null),
  sessionSave: vi.fn(async () => undefined),
  pluginsLoad: vi.fn(async () => ({ plugins: [], broken: [] }))
}));
vi.mock('../src/lib/ipc/dialogs', () => ({ pickSaveTarget: vi.fn(async () => null) }));

const { tabs } = await import('../src/lib/stores/tabs.svelte');
const { settings } = await import('../src/lib/stores/settings.svelte');
const { createCloseFlow } = await import('../src/lib/stores/closeFlow.svelte');
const { createEditor } = await import('../src/lib/editor/createEditor');
const Toolbar = (await import('../src/lib/components/Toolbar.svelte')).default;

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

function opened(path: string, content: string, mtimeMs = 1000) {
  const fileName = path.split('/').pop()!;
  return {
    content,
    meta: {
      docId: `doc-${fileName}`,
      path,
      fileName,
      dirPath: '/docs',
      mtimeMs,
      readonly: false,
      encoding: 'utf-8',
      eol: 'lf',
      mixedEol: false,
      trailingNewline: true,
      sizeBytes: content.length
    }
  };
}

async function openDoc(content = 'before') {
  ipc.readFile.mockResolvedValueOnce(opened('/docs/a.md', content));
  await tabs.openPath('/docs/a.md');
  return tabs.tabs[0]!;
}

/** A restored tab whose file is gone, held from its draft. */
async function orphan() {
  tabs.addRestored('/docs/a.md', 0, { pos: 0, offset: 0 });
  ipc.readFile.mockRejectedValueOnce({ kind: 'NotFound', path: '/docs/a.md' });
  ipc.statFile.mockResolvedValue({ exists: false, mtimeMs: 0 });
  ipc.draftsList.mockResolvedValue([{ docId: 'doc-a.md', path: '/docs/a.md', baseMtimeMs: 1 }]);
  ipc.draftGet.mockResolvedValue({ content: 'only copy', savedAtMs: 5, baseMtimeMs: 1 });
  await tabs.ensureLoaded(tabs.tabs[0]!.id);
  return tabs.tabs[0]!;
}

const mounted: Array<Record<string, unknown>> = [];

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.saveFile.mockResolvedValue({ mtimeMs: 2000 });
  ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 1000 });
  ipc.draftGet.mockResolvedValue(null);
  ipc.draftsList.mockResolvedValue([]);
  tabs.tabs = [];
  tabs.unsplit();
  tabs.activeIndex = -1;
  tabs.autosaveSuspended = false;
  settings.value = { ...settings.value, autosave: 'off' };
});

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('text held for a missing file', () => {
  it('is marked modified when a file turns up again', async () => {
    await orphan();
    ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 3000 });
    await tabs.recheckAll();
    expect(tabs.tabs[0]!.external).toBe('modified');
  });

  it('does not overwrite a file that reappeared unnoticed', async () => {
    await orphan();
    ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 3000 });
    expect(await tabs.save(0)).toBe(false);
    expect(ipc.saveFile).not.toHaveBeenCalled();
    expect(tabs.tabs[0]!.external).toBe('modified');
  });

  it('is still written by an explicit save when there is no file', async () => {
    await orphan();
    expect(await tabs.save(0)).toBe(true);
    expect(ipc.saveFile.mock.calls[0]?.[1]).toBe('only copy');
  });
});

describe('an automatic reload', () => {
  it('keeps what was typed while the file was being read', async () => {
    const tab = await openDoc();
    let finish!: (value: unknown) => void;
    ipc.readFile.mockReturnValueOnce(new Promise((r) => (finish = r)));
    ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 5000 });

    const pending = tabs.onExternalChange('/docs/a.md', 'modified');
    await vi.waitFor(() => expect(ipc.readFile).toHaveBeenCalledTimes(2));
    tabs.setContent(tab.id, 'typed meanwhile');
    finish(opened('/docs/a.md', 'from disk', 5000));
    await pending;

    expect(tabs.tabs[0]).toMatchObject({
      content: 'typed meanwhile',
      dirty: true,
      external: 'modified'
    });
  });

  it('still replaces the text when asked for by name', async () => {
    const tab = await openDoc();
    tabs.setContent(tab.id, 'mine');
    ipc.readFile.mockResolvedValueOnce(opened('/docs/a.md', 'from disk', 5000));
    await tabs.reloadFromDisk(0);
    expect(tabs.tabs[0]!.content).toBe('from disk');
  });
});

describe('a cancelled quit', () => {
  it('resumes the autosave whose timer fired while it was suspended', async () => {
    vi.useFakeTimers();
    settings.value = { ...settings.value, autosave: 'afterDelay', autosaveDelayMs: 500 };
    const tab = await openDoc();
    tabs.setContent(tab.id, 'typed');
    const flow = createCloseFlow({
      window: () => ({ destroy: async () => {}, close: async () => {} }),
      changed: () => {}
    });
    await flow.windowCloseRequested({ preventDefault: () => {} });
    await vi.advanceTimersByTimeAsync(2000);
    expect(ipc.saveFile).not.toHaveBeenCalled();

    flow.cancel();
    await vi.advanceTimersByTimeAsync(2000);
    expect(ipc.saveFile.mock.calls[0]?.[1]).toBe('typed');
  });
});

describe('the toolbar over a table', () => {
  const doc = '| a | b |\n| - | - |\n| 1 | 2 |\n';

  function toolbar() {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
    tabs.openUntitled('', 'doc', doc);
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const handle = createEditor({
      parent,
      doc,
      dir: '',
      fileName: 'a.md',
      readerMode: false
    });
    handle.view.dispatch({ selection: { anchor: doc.indexOf('1') + 1 } });
    tabs.registerHandle('doc', handle);
    const target = document.createElement('div');
    document.body.appendChild(target);
    const noop = (): void => {};
    mounted.push(
      mount(Toolbar, {
        target,
        props: {
          revision: 1,
          markdown: true,
          onNew: noop,
          onOpen: noop,
          onSave: noop,
          onFormat: noop
        }
      })
    );
    flushSync();
    const button = (name: string) =>
      target.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
    return { handle, button };
  }

  it('dims the block commands and leaves the inline ones', () => {
    const { button } = toolbar();
    for (const name of [
      'Heading 1',
      'Heading 2',
      'Heading 3',
      'Bulleted list',
      'Numbered list',
      'Quote',
      'Table',
      'Code block'
    ]) {
      expect(button(name).disabled, name).toBe(true);
    }
    expect(button('Bold').disabled).toBe(false);
    expect(button('Paste').disabled).toBe(false);
  });

  it('reads a copied column as Ctrl+V does, from the HTML flavour', async () => {
    const flavours: Record<string, string> = {
      'text/plain': 'x\ny\n',
      'text/html': '<table><tr><td>x</td></tr><tr><td>y</td></tr></table>'
    };
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: {
        read: async () => [
          {
            types: Object.keys(flavours),
            getType: async (type: string) => ({ text: async () => flavours[type] })
          }
        ],
        readText: async () => flavours['text/plain']
      }
    });
    const { handle, button } = toolbar();
    button('Paste').click();
    await vi.waitFor(() => expect(handle.getContent()).not.toBe(doc));
    expect(handle.getContent()).toMatch(/\| x +\|[^\n]*\n\| y +\|/);
  });

  it('falls back to plain text when the clipboard refuses', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: {
        read: async () => Promise.reject(new Error('NotAllowedError')),
        readText: async () => 'z'
      }
    });
    const { handle, button } = toolbar();
    button('Paste').click();
    await vi.waitFor(() => expect(handle.getContent()).not.toBe(doc));
    expect(handle.getContent()).toBe(doc.replace('| 1 |', '| 1z |'));
  });

  it('pastes into the cell rather than into the row', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { readText: async () => 'x|y\nz' }
    });
    const { handle, button } = toolbar();
    button('Paste').click();
    await vi.waitFor(() => expect(handle.getContent()).not.toBe(doc));
    expect(handle.getContent()).toBe(doc.replace('| 1 |', '| 1x\\|y z |'));
  });
});
