import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import ContextMenu from '../src/lib/components/ContextMenu.svelte';
import Modal from '../src/lib/components/Modal.svelte';
import OutlinePanel from '../src/lib/components/OutlinePanel.svelte';
import { workspace } from '../src/lib/stores/workspace.svelte';
import { reactive } from './state.svelte';

let instance: Record<string, unknown> | null = null;

afterEach(() => {
  if (instance) void unmount(instance);
  instance = null;
  document.body.innerHTML = '';
  workspace.setOutline([], -1);
  vi.restoreAllMocks();
});

function target(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

describe('one question after another', () => {
  function dialog(still: boolean) {
    const props = reactive({
      title: 'Save a.md?',
      contentKey: 'a',
      still,
      onClose: () => {},
      children: createRawSnippet(() => ({ render: () => '<p>body</p>' }))
    });
    const host = target();
    instance = mount(Modal, { target: host, props }) as Record<string, unknown>;
    flushSync();
    const animated: Element[] = [];
    const real = Element.prototype.animate;
    vi.spyOn(Element.prototype, 'animate').mockImplementation(function (
      this: Element,
      ...args: Parameters<Element['animate']>
    ) {
      animated.push(this);
      return real.apply(this, args);
    });
    props.title = 'Save b.md?';
    props.contentKey = 'b';
    flushSync();
    return { host, animated };
  }

  it('fades the next title and body in', () => {
    const { host, animated } = dialog(false);
    expect(host.querySelector('h2')?.textContent).toBe('Save b.md?');
    expect(animated).toContain(host.querySelector('h2'));
    expect(animated).toContain(host.querySelector('.content'));
    // The panel itself stays where it is.
    expect(animated).not.toContain(host.querySelector('.modal'));
  });

  it('simply changes when the answer came from the keyboard', () => {
    const { host, animated } = dialog(true);
    expect(host.querySelector('h2')?.textContent).toBe('Save b.md?');
    expect(animated).toHaveLength(0);
  });
});

describe('a jump from the outline', () => {
  it('is flashed for a pointer click, not for the keyboard', async () => {
    workspace.setOutline([{ level: 1, text: 'One', from: 7 }], 0);
    const jumps: Array<[number, boolean | undefined]> = [];
    const host = target();
    instance = mount(OutlinePanel, {
      target: host,
      props: { onRevealHeading: (pos: number, flash?: boolean) => jumps.push([pos, flash]) }
    }) as Record<string, unknown>;
    await vi.waitFor(() => expect(host.querySelector('.item')).not.toBeNull());
    const item = host.querySelector('.item') as HTMLElement;
    item.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    item.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(jumps).toEqual([
      [7, true],
      [7, false]
    ]);
  });
});

describe('dismissing a menu with the context-menu gesture', () => {
  it.each([
    ['a right click', { button: 2 }, 1],
    ['a Ctrl+click on macOS', { button: 0, ctrlKey: true }, 1],
    ['the keyboard menu key', { button: 0 }, 0]
  ])('%s', (_name, init, closes) => {
    const onClose = vi.fn();
    const host = target();
    instance = mount(ContextMenu, {
      target: host,
      props: { x: 0, y: 0, items: [{ label: 'One', onSelect: () => {} }], onClose }
    }) as Record<string, unknown>;
    flushSync();
    host
      .querySelector('.catcher')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...init }));
    expect(onClose).toHaveBeenCalledTimes(closes);
  });
});
