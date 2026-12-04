import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Closing tabs, sweeping several and quitting: what is asked, in what order,
 * and what is on disk by the time the window goes.
 */
const log: string[] = [];

const ipc = {
  saveFile: vi.fn(),
  readFile: vi.fn(),
  draftDelete: vi.fn(),
  sessionSave: vi.fn()
};

vi.mock('../src/lib/ipc/commands', () => ({
  saveFile: (...a: unknown[]) => ipc.saveFile(...a),
  readFile: (...a: unknown[]) => ipc.readFile(...a),
  statFile: vi.fn(async () => ({ exists: true, mtimeMs: 1000 })),
  draftSave: vi.fn(async (id: string) => {
    log.push(`draftSave ${id}`);
  }),
  draftGet: vi.fn(async () => null),
  draftDelete: (...a: unknown[]) => ipc.draftDelete(...a),
  draftsList: vi.fn(async () => []),
  watchPaths: vi.fn(async () => undefined),
  settingsLoad: vi.fn(async () => ({})),
  settingsSave: vi.fn(async () => undefined),
  setMenuLabels: vi.fn(async () => undefined),
  sessionLoad: vi.fn(async () => null),
  sessionSave: (...a: unknown[]) => ipc.sessionSave(...a)
}));
vi.mock('../src/lib/ipc/dialogs', () => ({ pickSaveTarget: vi.fn(async () => null) }));

const { tabs } = await import('../src/lib/stores/tabs.svelte');
const { settings } = await import('../src/lib/stores/settings.svelte');
const { createCloseFlow } = await import('../src/lib/stores/closeFlow.svelte');

function opened(path: string) {
  const fileName = path.split('/').pop()!;
  return {
    content: 'text',
    meta: {
      docId: `doc-${fileName}`,
      path,
      fileName,
      dirPath: '/docs',
      mtimeMs: 1000,
      readonly: false,
      encoding: 'utf-8',
      eol: 'lf',
      mixedEol: false,
      trailingNewline: true,
      sizeBytes: 4
    }
  };
}

/** Open the files and type into the ones named in `dirty`. */
async function open(names: string[], dirty: string[] = []) {
  for (const name of names) {
    ipc.readFile.mockResolvedValueOnce(opened(`/docs/${name}`));
    await tabs.openPath(`/docs/${name}`);
  }
  for (const name of dirty) tabs.setContent(`doc-${name}`, `${name} changed`);
}

const names = () => tabs.tabs.map((tab) => tab.fileName);
const asked = (flow: ReturnType<typeof createCloseFlow>) =>
  tabs.tabs.find((tab) => tab.uid === flow.question?.uid)?.fileName;
const settled = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const win = {
    destroy: vi.fn(async () => {
      log.push('destroy');
    }),
    close: vi.fn(async () => {
      log.push('close');
    })
  };
  const changed = vi.fn();
  const flow = createCloseFlow({ window: () => win, changed });
  const requestQuit = async () => {
    const preventDefault = vi.fn();
    await flow.windowCloseRequested({ preventDefault });
    return preventDefault;
  };
  return { flow, win, changed, requestQuit };
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.saveFile.mockImplementation(async (path: string) => {
    log.push(`save ${path}`);
    return { mtimeMs: 2000 };
  });
  ipc.draftDelete.mockImplementation(async (id: string) => {
    log.push(`draftDelete ${id}`);
  });
  ipc.sessionSave.mockImplementation(async () => {
    log.push('session');
  });
  tabs.tabs.length = 0;
  tabs.activeIndex = -1;
  tabs.lastError = null;
  tabs.autosaveSuspended = false;
  settings.value = { ...settings.value, autosave: 'off' };
  log.length = 0;
});

describe('closing one tab', () => {
  it('closes a clean one without a question', async () => {
    const { flow, changed } = setup();
    await open(['a.md', 'b.md']);

    flow.close(0);

    expect(flow.question).toBeNull();
    expect(names()).toEqual(['b.md']);
    expect(changed).toHaveBeenCalled();
  });

  it('asks about an unsaved one, and keeps it on cancel', async () => {
    const { flow } = setup();
    await open(['a.md'], ['a.md']);

    flow.close(0);
    expect(asked(flow)).toBe('a.md');
    flow.cancel();

    expect(flow.question).toBeNull();
    expect(names()).toEqual(['a.md']);
    expect(tabs.tabs[0]!.dirty).toBe(true);
  });

  it('saves and then closes', async () => {
    const { flow } = setup();
    await open(['a.md'], ['a.md']);

    flow.close(0);
    await flow.save();

    expect(ipc.saveFile).toHaveBeenCalledTimes(1);
    expect(names()).toEqual([]);
    expect(flow.question).toBeNull();
  });

  it('keeps the question and the tab when the save is refused', async () => {
    const { flow } = setup();
    await open(['a.md'], ['a.md']);
    ipc.saveFile.mockRejectedValue({ kind: 'ExternalModified', path: '/docs/a.md' });

    flow.close(0);
    await flow.save();

    expect(asked(flow)).toBe('a.md');
    expect(names()).toEqual(['a.md']);
  });

  it('throws the draft away only for the tab that was not saved', async () => {
    const { flow } = setup();
    await open(['a.md', 'b.md'], ['a.md', 'b.md']);

    flow.close(0);
    flow.discard();

    expect(names()).toEqual(['b.md']);
    expect(log).toContain('draftDelete doc-a.md');
    expect(log).not.toContain('draftDelete doc-b.md');
    expect(ipc.saveFile).not.toHaveBeenCalled();
  });
});

describe('closing several tabs', () => {
  const ids = () => tabs.tabs.map((tab) => tab.id);

  it('closes the clean ones and asks about each unsaved one in turn', async () => {
    const { flow } = setup();
    await open(['a.md', 'b.md', 'c.md'], ['a.md', 'b.md']);

    flow.closeMany(ids());
    expect(names()).toEqual(['a.md', 'b.md']);

    // Right to left, the order the set was closed in.
    expect(asked(flow)).toBe('b.md');
    flow.discard();
    expect(asked(flow)).toBe('a.md');
    await flow.save();

    expect(flow.question).toBeNull();
    expect(names()).toEqual([]);
  });

  it('still asks when a clean tab to the left was closed first', async () => {
    const { flow } = setup();
    await open(['a.md', 'b.md'], ['b.md']);

    flow.closeMany(ids());

    expect(names()).toEqual(['b.md']);
    expect(asked(flow)).toBe('b.md');
  });

  it('stops asking once one question is cancelled', async () => {
    const { flow } = setup();
    await open(['a.md', 'b.md'], ['a.md', 'b.md']);

    flow.closeMany(ids());
    flow.cancel();

    expect(flow.question).toBeNull();
    expect(names()).toEqual(['a.md', 'b.md']);
  });
});

describe('quitting', () => {
  it('writes drafts and the session, then lets the window go', async () => {
    const { win, requestQuit } = setup();
    await open(['a.md']);

    const first = await requestQuit();

    expect(first).toHaveBeenCalled();
    expect(win.destroy).toHaveBeenCalledTimes(1);
    expect(log.indexOf('session')).toBeLessThan(log.indexOf('destroy'));

    // The request our own destroy raises must not be intercepted again.
    const second = await requestQuit();
    expect(second).not.toHaveBeenCalled();
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });

  it('asks about every unsaved document before doing anything', async () => {
    const { flow, win, requestQuit } = setup();
    await open(['a.md', 'b.md', 'c.md'], ['a.md', 'c.md']);

    await requestQuit();
    expect(asked(flow)).toBe('a.md');
    expect(tabs.autosaveSuspended).toBe(true);

    flow.discard();
    expect(asked(flow)).toBe('c.md');
    expect(log).not.toContain('draftDelete doc-a.md');
    expect(win.destroy).not.toHaveBeenCalled();

    await flow.save();
    await settled();

    expect(log).toContain('save /docs/c.md');
    expect(log).toContain('draftDelete doc-a.md');
    expect(log).not.toContain('save /docs/a.md');
    // Nothing is closed on the way out: the session keeps all three.
    expect(names()).toEqual(['a.md', 'b.md', 'c.md']);
    expect(win.destroy).toHaveBeenCalledTimes(1);
  });

  it('is called off whole by Cancel, leaving "Don\'t save" tabs intact', async () => {
    const { flow, win, requestQuit } = setup();
    await open(['a.md', 'b.md'], ['a.md', 'b.md']);

    await requestQuit();
    flow.discard();
    flow.cancel();
    await settled();

    expect(tabs.autosaveSuspended).toBe(false);
    expect(tabs.tabs[0]!.dirty).toBe(true);
    expect(log).not.toContain('draftDelete doc-a.md');
    expect(win.destroy).not.toHaveBeenCalled();

    // The next quit starts over, from the first unsaved document.
    await requestQuit();
    expect(asked(flow)).toBe('a.md');
  });

  it('falls back to close when destroy fails, even if persisting failed too', async () => {
    const { win, requestQuit } = setup();
    await open(['a.md']);
    ipc.sessionSave.mockRejectedValue(new Error('disk full'));
    win.destroy.mockRejectedValue(new Error('no'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await requestQuit();

    expect(win.close).toHaveBeenCalledTimes(1);
    quiet.mockRestore();
    warned.mockRestore();
  });
});
