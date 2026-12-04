import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => `asset://${path}` }));

import { followReference, referencedFile, resolveImageSrc } from '../src/lib/editor/references';

async function follow(href: string, fromDir: string) {
  const open = {
    external: vi.fn(async () => {}),
    document: vi.fn(async () => {}),
    anchor: vi.fn()
  };
  await followReference(href, fromDir, open);
  return { web: open.external.mock.calls, file: open.document.mock.calls };
}

describe('a link in a document', () => {
  it.each([
    ['b.md', '/docs/notes', '/docs/notes/b.md'],
    ['../b.md', '/docs/notes', '/docs/b.md'],
    ['my%20file.md#part', '/docs', '/docs/my file.md'],
    ['/abs/c.md', '/docs', '/abs/c.md']
  ])('%s from %s opens %s', async (href, fromDir, path) => {
    expect(await follow(href, fromDir)).toEqual({ web: [], file: [[path]] });
  });

  it.each([['https://x.dev/a#b'], ['mailto:a@b.dev']])(
    '%s leaves the application',
    async (href) => {
      expect(await follow(href, '/docs')).toEqual({ web: [[href]], file: [] });
    }
  );

  it('says nothing louder than a warning when the system refuses an address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      followReference('data:text/plain,x', '/docs', {
        external: async () => {
          throw new Error('refused');
        },
        document: async () => {},
        anchor: () => {}
      })
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('a picture in a document', () => {
  it('is asked for from the folder of that document', () => {
    expect(resolveImageSrc('img/a%20b.png?v=1', '/docs')).toBe('asset:///docs/img/a b.png');
  });

  it('is left as written when remote, or when the document has no folder', () => {
    expect(resolveImageSrc('https://x.dev/a.png', '/docs')).toBe('https://x.dev/a.png');
    expect(resolveImageSrc('a.png', '')).toBe('a.png');
  });

  it('names the same file for the screen and for an export', () => {
    expect(referencedFile('..\\logo.png', 'C:\\docs\\notes')).toBe('C:\\docs\\logo.png');
  });
});
