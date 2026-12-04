import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor } from '../src/lib/editor/createEditor';
import { parseViewFully } from './support/tree';

/** Small motion: only where a pointer asked for it, only once. */

vi.mock('mermaid', () => ({
  default: {
    initialize: () => undefined,
    render: async () => ({ svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' })
  }
}));

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

function open(doc: string) {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const handle = createEditor({ parent, doc, dir: '/docs', fileName: 'note.md' });
  parseViewFully(handle.view);
  return handle;
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('the heading a click jumped to', () => {
  const doc = 'intro\n\n## Target\n\ntext\n';

  it('is highlighted for a moment', () => {
    vi.useFakeTimers();
    const h = open(doc);
    h.revealPos(doc.indexOf('##'), true);
    const lit = h.view.contentDOM.querySelector('.cm-flash');
    expect(lit?.textContent).toContain('Target');
    vi.advanceTimersByTime(400);
    expect(h.view.contentDOM.querySelector('.cm-flash')).toBeNull();
    expect(h.getContent()).toBe(doc);
    h.destroy();
  });

  it('is left alone for a keyboard jump', () => {
    const h = open(doc);
    h.revealPos(doc.indexOf('##'));
    expect(h.view.contentDOM.querySelector('.cm-flash')).toBeNull();
    h.destroy();
  });
});

describe('a diagram', () => {
  const doc = '```mermaid\ngraph TD; A-->B\n```\n';

  it('fades in the first time only', async () => {
    const first = open(doc);
    await vi.waitFor(() =>
      expect(first.view.contentDOM.querySelector('.md-mermaid svg')).not.toBeNull()
    );
    expect(first.view.contentDOM.querySelector('svg.md-first-paint')).not.toBeNull();
    first.destroy();

    const again = open(doc);
    await vi.waitFor(() =>
      expect(again.view.contentDOM.querySelector('.md-mermaid svg')).not.toBeNull()
    );
    expect(again.view.contentDOM.querySelector('svg.md-first-paint')).toBeNull();
    again.destroy();
  });
});

describe('the Copied mark', () => {
  it.each([
    [1, false],
    [0, true]
  ])('animates for a pointer click only (detail %i)', async (detail, still) => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => undefined }
    });
    const h = open('text\n\n```js\nlet a;\n```\n');
    const copy = h.view.contentDOM.querySelector('.md-fence-copy') as HTMLElement;
    copy.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
    await vi.waitFor(() => expect(copy.classList.contains('is-copied')).toBe(true));
    expect(copy.classList.contains('is-still')).toBe(still);
    h.destroy();
  });
});
