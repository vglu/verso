import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { parseFully } from './support/tree';
import { markdownSupport } from '../src/lib/editor/markdownLang';
import { renderDocumentHtml } from '../src/lib/export/renderHtml';
import { followReference, headingSlug } from '../src/lib/editor/references';

const html = (doc: string): string =>
  renderDocumentHtml(parseFully(EditorState.create({ doc, extensions: [markdownSupport()] })));

describe('an address written as a link’s own label', () => {
  it('is text inside the one link, not a second link inside it', () => {
    const out = html('[https://a.dev](b.md)\n');
    expect(out).toContain('<a href="b.md">https://a.dev</a>');
    expect(out.match(/<a /g)).toHaveLength(1);
  });
});

describe('a link to a heading of the same document', () => {
  it('goes to the heading and opens nothing', async () => {
    const open = { external: vi.fn(), document: vi.fn(), anchor: vi.fn() };

    await followReference(
      '#%D0%9C%D0%BE%D0%B9-%D1%80%D0%B0%D0%B7%D0%B4%D0%B5%D0%BB',
      '/docs',
      open
    );

    expect(open.anchor).toHaveBeenCalledWith('мой-раздел');
    expect(open.document).not.toHaveBeenCalled();
  });

  it('names headings the way GitHub does', () => {
    expect(headingSlug('Set max_batch_size: the “why”?')).toBe('set-max_batch_size-the-why');
    expect(headingSlug('Мой раздел')).toBe('мой-раздел');
  });
});
