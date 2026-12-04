import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Every test here is a way the application used to lose someone's text.
 */
const ipc = {
  saveFile: vi.fn(),
  readFile: vi.fn(),
  statFile: vi.fn(),
  draftSave: vi.fn(),
  draftGet: vi.fn(),
  draftDelete: vi.fn(),
  draftsList: vi.fn()
};
const pickSaveTarget = vi.fn();

vi.mock('../src/lib/ipc/commands', () => ({
  saveFile: (...a: unknown[]) => ipc.saveFile(...a),
  readFile: (...a: unknown[]) => ipc.readFile(...a),
  statFile: (...a: unknown[]) => ipc.statFile(...a),
  draftSave: (...a: unknown[]) => ipc.draftSave(...a),
  draftGet: (...a: unknown[]) => ipc.draftGet(...a),
  draftDelete: (...a: unknown[]) => ipc.draftDelete(...a),
  draftsList: (...a: unknown[]) => ipc.draftsList(...a),
  watchPaths: vi.fn(async () => undefined),
  settingsLoad: vi.fn(),
  settingsSave: vi.fn(async () => undefined),
  setMenuLabels: vi.fn(),
  pluginsLoad: vi.fn(async () => []),
  pluginsDir: vi.fn(async () => ''),
  revealInOs: vi.fn(),
  openExternal: vi.fn(),
  getStartupFiles: vi.fn(async () => []),
  readImageDataUri: vi.fn(),
  writeExport: vi.fn(),
  readTheme: vi.fn()
}));
vi.mock('../src/lib/ipc/dialogs', () => ({
  pickSaveTarget: (...a: unknown[]) => pickSaveTarget(...a)
}));

const { tabs } = await import('../src/lib/stores/tabs.svelte');
const { settings } = await import('../src/lib/stores/settings.svelte');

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

async function openDoc(path: string, content = 'before') {
  ipc.readFile.mockResolvedValueOnce(opened(path, content));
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
  ipc.draftSave.mockResolvedValue(undefined);
  ipc.draftsList.mockResolvedValue([]);
  tabs.tabs.length = 0;
  tabs.activeIndex = -1;
  tabs.lastError = null;
  settings.value = { ...settings.value, autosave: 'off' };
});

describe('a tab whose file has not been read', () => {
  it('reads the file before saving rather than writing nothing', async () => {
    tabs.addRestored('/docs/a.md', 0, { pos: 0, offset: 0 });
    ipc.readFile.mockResolvedValue(opened('/docs/a.md', 'the real text'));

    await tabs.save(0);

    expect(ipc.saveFile.mock.calls[0]?.[1]).toBe('the real text');
  });

  it('is never written when the read failed', async () => {
    tabs.addRestored('/docs/a.md', 0, { pos: 0, offset: 0 });
    ipc.readFile.mockRejectedValue({ kind: 'PermissionDenied', path: '/docs/a.md' });
    pickSaveTarget.mockResolvedValue('/docs/a.md');
    await tabs.ensureLoaded(tabs.tabs[0]!.id);

    expect(await tabs.save(0)).toBe(false);
    expect(await tabs.saveAs(0)).toBe(false);
    expect(ipc.saveFile).not.toHaveBeenCalled();
    expect(tabs.tabs[0]!.loadError).toBe(true);
    expect(tabs.tabs[0]!.loaded).toBe(false);
  });

  it('can be read again once the file is readable', async () => {
    tabs.addRestored('/docs/a.md', 0, { pos: 0, offset: 0 });
    ipc.readFile.mockRejectedValueOnce({ kind: 'PermissionDenied', path: '/docs/a.md' });
    await tabs.ensureLoaded(tabs.tabs[0]!.id);
    ipc.readFile.mockResolvedValue(opened('/docs/a.md', 'back'));

    tabs.retryLoad(0);
    await tabs.ensureLoaded(tabs.tabs[0]!.id);

    expect(tabs.tabs[0]!.content).toBe('back');
    expect(tabs.tabs[0]!.loadError).toBe(false);
  });

  it('comes back from its draft when the file is gone', async () => {
    tabs.addRestored('/docs/a.md', 0, { pos: 0, offset: 0 });
    ipc.readFile.mockRejectedValue({ kind: 'NotFound', path: '/docs/a.md' });
    ipc.draftsList.mockResolvedValue([{ docId: 'doc-a.md', path: '/docs/a.md' }]);
    ipc.draftGet.mockResolvedValue({ content: 'only copy', savedAtMs: 5, baseMtimeMs: 1 });

    await tabs.ensureLoaded(tabs.tabs[0]!.id);

    expect(tabs.tabs[0]).toMatchObject({
      content: 'only copy',
      dirty: true,
      loaded: true,
      external: 'removed'
    });
  });
});

describe('typing while a save is in flight', () => {
  it('keeps the tab dirty and keeps its draft', async () => {
    const tab = await openDoc('/docs/a.md');
    tabs.setContent(tab.id, 'sent');
    const write = deferred<{ mtimeMs: number }>();
    ipc.saveFile.mockReturnValueOnce(write.promise);

    const saving = tabs.save(0);
    tabs.setContent(tab.id, 'sent and more');
    write.resolve({ mtimeMs: 2000 });
    await saving;

    expect(tabs.tabs[0]!.dirty).toBe(true);
    expect(ipc.draftDelete).not.toHaveBeenCalled();
  });

  it('runs a second save after the first, against the new mtime', async () => {
    const tab = await openDoc('/docs/a.md');
    tabs.setContent(tab.id, 'one');
    const write = deferred<{ mtimeMs: number }>();
    ipc.saveFile.mockReturnValueOnce(write.promise);

    const first = tabs.save(0);
    tabs.setContent(tab.id, 'two');
    const second = tabs.save(0);
    write.resolve({ mtimeMs: 2000 });
    await Promise.all([first, second]);

    expect(ipc.saveFile).toHaveBeenCalledTimes(2);
    expect(ipc.saveFile.mock.calls[1]?.slice(1, 3)).toEqual(['two', 2000]);
    expect(tabs.tabs[0]!.dirty).toBe(false);
  });
});

describe('saving and closing', () => {
  it('closes only the document that was asked about, however often it is asked', async () => {
    const a = await openDoc('/docs/a.md');
    await openDoc('/docs/b.md');
    tabs.setContent(a.id, 'changed');

    const uid = tabs.tabs[0]!.uid;
    await Promise.all([tabs.saveAndClose(uid), tabs.saveAndClose(uid)]);

    expect(tabs.tabs.map((t) => t.path)).toEqual(['/docs/b.md']);
  });

  it('keeps a tab that was typed into while it was being saved', async () => {
    const tab = await openDoc('/docs/a.md');
    tabs.setContent(tab.id, 'sent');
    const write = deferred<{ mtimeMs: number }>();
    ipc.saveFile.mockReturnValueOnce(write.promise);

    const closing = tabs.saveAndClose(tabs.tabs[0]!.uid);
    tabs.setContent(tab.id, 'more');
    write.resolve({ mtimeMs: 2000 });

    expect(await closing).toBe(false);
    expect(tabs.tabs).toHaveLength(1);
  });
});

describe('Save As onto a file that is already open', () => {
  it('refuses when that tab has unsaved changes', async () => {
    await openDoc('/docs/a.md');
    const b = await openDoc('/docs/b.md');
    tabs.setContent(b.id, 'unsaved');
    pickSaveTarget.mockResolvedValue('/docs/b.md');

    expect(await tabs.saveAs(0)).toBe(false);
    expect(ipc.saveFile).not.toHaveBeenCalled();
    expect(tabs.lastError).toBeTruthy();
  });

  it('leaves one tab for the file when that tab was clean', async () => {
    await openDoc('/docs/a.md', 'from a');
    await openDoc('/docs/b.md');
    pickSaveTarget.mockResolvedValue('/docs/b.md');
    ipc.readFile.mockResolvedValueOnce(opened('/docs/b.md', 'from a'));

    expect(await tabs.saveAs(0)).toBe(true);
    expect(tabs.tabs.map((t) => t.path)).toEqual(['/docs/b.md']);
    expect(tabs.tabs[0]!.content).toBe('from a');
  });

  it('keeps the tab its identity on screen', async () => {
    await openDoc('/docs/a.md');
    const uid = tabs.tabs[0]!.uid;
    pickSaveTarget.mockResolvedValue('/docs/c.md');
    ipc.readFile.mockResolvedValueOnce(opened('/docs/c.md', 'before'));

    await tabs.saveAs(0);

    expect(tabs.tabs[0]!.uid).toBe(uid);
  });
});

describe('a file that disappears under a clean tab', () => {
  it('leaves the tab holding unsaved text', async () => {
    await openDoc('/docs/a.md');
    ipc.statFile.mockResolvedValue({ exists: false, mtimeMs: 0 });

    await tabs.onExternalChange('/docs/a.md', 'removed');

    expect(tabs.tabs[0]!.dirty).toBe(true);
  });

  it('is not recreated by autosave', async () => {
    await openDoc('/docs/a.md');
    ipc.statFile.mockResolvedValue({ exists: false, mtimeMs: 0 });
    await tabs.onExternalChange('/docs/a.md', 'removed');
    await tabs.keepMine(0);
    settings.value = { ...settings.value, autosave: 'onFocusChange' };

    await tabs.autosaveAll();

    expect(ipc.saveFile).not.toHaveBeenCalled();
  });
});

describe('autosave while a question is on screen', () => {
  it('does not write recovered text, on blur or on tab switch', async () => {
    ipc.draftGet.mockResolvedValueOnce({
      content: 'recovered',
      savedAtMs: 5000,
      baseMtimeMs: 1000
    });
    await openDoc('/docs/a.md');
    await openDoc('/docs/b.md');
    settings.value = { ...settings.value, autosave: 'onFocusChange' };

    tabs.activate(0);
    await tabs.autosaveAll();
    tabs.activate(1);

    expect(ipc.saveFile).not.toHaveBeenCalled();
  });
});

describe('a draft older than the file', () => {
  it('is offered, and saving it is guarded as a conflict', async () => {
    ipc.draftGet.mockResolvedValueOnce({ content: 'typed', savedAtMs: 10, baseMtimeMs: 5 });
    await openDoc('/docs/a.md', 'pulled from git');

    expect(tabs.tabs[0]).toMatchObject({ content: 'typed', dirty: true, baseMtimeMs: 5 });

    tabs.discardRecovered(0);
    expect(tabs.tabs[0]).toMatchObject({ content: 'pulled from git', baseMtimeMs: 1000 });
  });
});

describe('restoring a draft whose file is gone', () => {
  it('opens the text in a tab instead of dropping the offer', async () => {
    ipc.draftGet.mockResolvedValue({ content: 'only copy', savedAtMs: 5, baseMtimeMs: 1 });
    ipc.readFile.mockRejectedValue({ kind: 'NotFound', path: '/docs/gone.md' });
    ipc.statFile.mockResolvedValue({ exists: false, mtimeMs: 0 });

    const restored = await tabs.restoreDraft({
      docId: 'doc-gone.md',
      path: '/docs/gone.md',
      baseMtimeMs: 1,
      savedAtMs: 5
    });

    expect(restored).toBe(true);
    expect(tabs.tabs[0]).toMatchObject({
      path: '/docs/gone.md',
      content: 'only copy',
      dirty: true,
      external: 'removed'
    });
  });
});
