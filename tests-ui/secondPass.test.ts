import { beforeEach, describe, expect, it, vi } from 'vitest';

/** What an independent review found in the first round of fixes. */
const ipc = {
  saveFile: vi.fn(),
  readFile: vi.fn(),
  statFile: vi.fn(),
  draftGet: vi.fn(),
  draftDelete: vi.fn()
};
const pickSaveTarget = vi.fn();

vi.mock('../src/lib/ipc/commands', () => ({
  saveFile: (...a: unknown[]) => ipc.saveFile(...a),
  readFile: (...a: unknown[]) => ipc.readFile(...a),
  statFile: (...a: unknown[]) => ipc.statFile(...a),
  draftGet: (...a: unknown[]) => ipc.draftGet(...a),
  draftDelete: (...a: unknown[]) => ipc.draftDelete(...a),
  draftSave: vi.fn(async () => undefined),
  draftsList: vi.fn(async () => []),
  watchPaths: vi.fn(async () => undefined),
  settingsLoad: vi.fn(),
  settingsSave: vi.fn(async () => undefined),
  setMenuLabels: vi.fn(),
  pluginsLoad: vi.fn(async () => [])
}));
vi.mock('../src/lib/ipc/dialogs', () => ({
  pickSaveTarget: (...a: unknown[]) => pickSaveTarget(...a)
}));

const { tabs } = await import('../src/lib/stores/tabs.svelte');
const { settings } = await import('../src/lib/stores/settings.svelte');
const { createEditor } = await import('../src/lib/editor/createEditor');
const { renderDocumentHtml } = await import('../src/lib/export/renderHtml');
const { extractOutline } = await import('../src/lib/editor/outline');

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

async function openDoc(path: string, content = 'before', mtimeMs = 1000) {
  ipc.readFile.mockResolvedValueOnce(opened(path, content, mtimeMs));
  await tabs.openPath(path);
  return tabs.tabs.find((t) => t.path === path)!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  pickSaveTarget.mockReset();
  ipc.saveFile.mockResolvedValue({ mtimeMs: 2000 });
  ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 1000 });
  ipc.draftGet.mockResolvedValue(null);
  ipc.draftDelete.mockResolvedValue(undefined);
  tabs.tabs.length = 0;
  tabs.activeIndex = -1;
  tabs.autosaveSuspended = false;
  settings.value = { ...settings.value, autosave: 'off' };
});

describe('autosave while the app is asking whether to quit', () => {
  it('writes nothing', async () => {
    const tab = await openDoc('/docs/a.md');
    settings.value = { ...settings.value, autosave: 'onFocusChange' };
    tabs.setContent(tab.id, 'rejected');
    tabs.autosaveSuspended = true;

    await tabs.autosaveAll();

    expect(ipc.saveFile).not.toHaveBeenCalled();
  });
});

describe('a restored tab with a draft', () => {
  it('is not shown as loaded before the draft is in it', async () => {
    tabs.addRestored('/docs/a.md', 0, { pos: 0, offset: 0 });
    ipc.readFile.mockResolvedValue(opened('/docs/a.md', 'disk'));
    const draft = deferred<unknown>();
    ipc.draftGet.mockReturnValue(draft.promise);

    const loading = tabs.ensureLoaded(tabs.tabs[0]!.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(tabs.tabs[0]!.loaded).toBe(false);

    draft.resolve({ content: 'typed', savedAtMs: 5000, baseMtimeMs: 1000 });
    await loading;
    expect(tabs.tabs[0]).toMatchObject({ loaded: true, content: 'typed' });
  });
});

describe('a draft typed against another version of the file', () => {
  it('stays guarded however recently the draft was re-written', async () => {
    ipc.draftGet.mockResolvedValue({ content: 'typed', savedAtMs: 9999, baseMtimeMs: 5 });
    await openDoc('/docs/a.md', 'pulled');

    expect(tabs.tabs[0]!.baseMtimeMs).toBe(5);
  });
});

describe('a file that goes away and comes back', () => {
  it('leaves a tab nobody typed in clean, with what the file now holds', async () => {
    await openDoc('/docs/a.md', 'one');
    ipc.statFile.mockResolvedValueOnce({ exists: false, mtimeMs: 0 });
    await tabs.onExternalChange('/docs/a.md', 'removed');
    ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 500 });
    ipc.readFile.mockResolvedValue(opened('/docs/a.md', 'two', 500));

    await tabs.recheckAll();

    expect(tabs.tabs[0]).toMatchObject({ dirty: false, external: 'none', content: 'two' });
  });

  it('asks about it when the reader typed meanwhile', async () => {
    const tab = await openDoc('/docs/a.md', 'one');
    ipc.statFile.mockResolvedValueOnce({ exists: false, mtimeMs: 0 });
    await tabs.onExternalChange('/docs/a.md', 'removed');
    tabs.setContent(tab.id, 'mine');
    ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 5000 });

    await tabs.onExternalChange('/docs/a.md', 'modified');

    expect(tabs.tabs[0]).toMatchObject({ dirty: true, external: 'modified', content: 'mine' });
  });
});

describe('another program writing just after our own save', () => {
  it('is noticed, while the echo of our save is not', async () => {
    const tab = await openDoc('/docs/a.md', 'one');
    tabs.setContent(tab.id, 'ours');
    await tabs.save(0);
    ipc.readFile.mockResolvedValue(opened('/docs/a.md', 'theirs', 2400));

    ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 2000 });
    await tabs.onExternalChange('/docs/a.md', 'modified');
    expect(tabs.tabs[0]!.content).toBe('ours');

    ipc.statFile.mockResolvedValue({ exists: true, mtimeMs: 2400 });
    await tabs.onExternalChange('/docs/a.md', 'modified');
    expect(tabs.tabs[0]!.content).toBe('theirs');
  });
});

describe('opening the same thing twice', () => {
  it('makes one tab for one file', async () => {
    ipc.readFile.mockResolvedValue(opened('/docs/a.md', 'x'));

    await Promise.all([tabs.openPath('/docs/a.md'), tabs.openPath('/docs/a.md')]);

    expect(tabs.tabs).toHaveLength(1);
  });

  it('restores a draft once however often Restore is pressed', async () => {
    ipc.draftGet.mockResolvedValue({ content: 'typed', savedAtMs: 5, baseMtimeMs: 0 });
    const info = { docId: 'untitled-1', path: '', baseMtimeMs: 0, savedAtMs: 5 };

    await Promise.all([tabs.restoreDraft(info), tabs.restoreDraft(info)]);

    expect(tabs.tabs).toHaveLength(1);
  });
});

describe('Reload from disk', () => {
  it('ends the question about recovered text too', async () => {
    ipc.draftGet.mockResolvedValueOnce({ content: 'typed', savedAtMs: 5000, baseMtimeMs: 1000 });
    await openDoc('/docs/a.md', 'disk');
    ipc.readFile.mockResolvedValue(opened('/docs/a.md', 'newer', 3000));

    await tabs.reloadFromDisk(0);

    expect(tabs.tabs[0]).toMatchObject({ content: 'newer', recovered: null });
  });
});

describe('Save As onto a tab that is typed in while the file is written', () => {
  it('keeps that tab and its text', async () => {
    await openDoc('/docs/a.md', 'from a');
    const b = await openDoc('/docs/b.md');
    pickSaveTarget.mockResolvedValue('/docs/b.md');
    ipc.readFile.mockResolvedValueOnce(opened('/docs/b.md', 'from a', 2000));
    const write = deferred<{ mtimeMs: number }>();
    ipc.saveFile.mockReturnValueOnce(write.promise);

    const saving = tabs.saveAs(0);
    await vi.waitFor(() => expect(ipc.saveFile).toHaveBeenCalled());
    tabs.setContent(b.id, 'typed meanwhile');
    write.resolve({ mtimeMs: 2000 });

    expect(await saving).toBe(false);
    expect(tabs.tabs).toHaveLength(2);
    expect(tabs.tabs[1]).toMatchObject({ content: 'typed meanwhile', external: 'modified' });
    expect(tabs.tabs[0]!.path).toBe('/docs/a.md');
  });
});

describe('Save As into another kind of file', () => {
  function editor(fileName: string, doc: string, readOnly = false) {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    return createEditor({ parent, doc, dir: '/docs', fileName, readOnly });
  }

  it.each(['data.csv', 'data.json'])('turns %s into Markdown', (name) => {
    const handle = editor(name, '# Title\n');

    handle.setLocation('/docs', 'notes.md', false);

    expect(extractOutline(handle.view.state).map((i) => i.text)).toEqual(['Title']);
    expect(handle.view.contentDOM.classList.contains('md-reader')).toBe(true);
    handle.destroy();
  });

  it('can be edited after a read-only file was saved elsewhere', () => {
    const handle = editor('locked.md', 'x', true);
    handle.setReaderMode(false);

    handle.setLocation('/docs', 'copy.md', false);

    expect(handle.view.state.readOnly).toBe(false);
    handle.destroy();
  });

  it('shows a file with no grammar as the text it is', () => {
    const handle = editor('table.csv', 'a,<b>\n1,2\n');

    expect(renderDocumentHtml(handle.view.state)).toBe(
      '<pre><code>a,&lt;b&gt;\n1,2\n</code></pre>'
    );
    handle.destroy();
  });
});
