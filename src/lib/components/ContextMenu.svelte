<script lang="ts">
  import { untrack } from 'svelte';
  import { menuIn, menuOut } from '../ui/motion';

  export interface ContextItem {
    label: string;
    onSelect: () => void;
    /** Drawn as a separator above this item. */
    divider?: boolean;
    /** Shown, dimmed and not selectable: the menu keeps its shape. */
    disabled?: boolean;
    /** Present for an on/off command; drawn with a check mark when true. */
    checked?: boolean;
    shortcut?: string;
  }

  interface Props {
    x: number;
    y: number;
    items: ContextItem[];
    onClose: () => void;
    /** Opened from the keyboard: it is simply there, and simply gone. */
    instant?: boolean;
  }

  const { x, y, items, onClose, instant = false }: Props = $props();

  const uid = $props.id();

  /** Indexes the highlight may land on. */
  const reachable = $derived(items.flatMap((item, index) => (item.disabled ? [] : [index])));
  const checkable = $derived(items.some((item) => item.checked !== undefined));

  let picked = $state<number | null>(null);
  /** An item can turn disabled while the menu is open; the highlight moves on. */
  const selected = $derived(
    picked !== null && reachable.includes(picked) ? picked : (reachable[0] ?? -1)
  );

  // Taken once: by the time the menu leaves, the state its props came from may
  // already be gone.
  const still = untrack(() => instant);
  const enter = (node: Element) => (still ? { duration: 0 } : menuIn(node));
  const leave = (node: Element) => (still ? { duration: 0 } : menuOut(node));

  function step(delta: 1 | -1): void {
    if (reachable.length === 0) return;
    const at = reachable.indexOf(selected);
    picked = reachable[(at + delta + reachable.length) % reachable.length]!;
  }

  let width = $state(220);
  let height = $state(0);
  let closing = $state(false);

  /**
   * Keep the menu on screen.
   *
   * A right-click near the bottom edge is the common case, not the exception,
   * and a menu that opens off-screen is a menu with no items.
   */
  const placement = $derived.by(() => {
    const left = Math.min(x, Math.max(8, window.innerWidth - width - 8));
    const top = Math.min(y, Math.max(8, window.innerHeight - height - 8));
    // Grow out of the corner the click happened in. When the menu had to move
    // to stay on screen the click is no longer at its top left, and scaling
    // from the wrong corner is the one thing that makes a menu look like it
    // came from somewhere else.
    const originX = left < x ? 'right' : 'left';
    const originY = top < y ? 'bottom' : 'top';
    return `left: ${left}px; top: ${top}px; transform-origin: ${originX} ${originY};`;
  });

  function choose(index: number): void {
    const item = items[index];
    if (!item || item.disabled) return;
    onClose();
    item.onSelect();
  }

  function onKeydown(event: KeyboardEvent): void {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        step(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        step(-1);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        choose(selected);
        break;
      case 'Home':
        event.preventDefault();
        picked = reachable[0] ?? null;
        break;
      case 'End':
        event.preventDefault();
        picked = reachable.at(-1) ?? null;
        break;
      case 'Tab':
        event.preventDefault();
        onClose();
        break;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        onClose();
        break;
    }
  }

  function autofocus(node: HTMLElement) {
    const before = document.activeElement as HTMLElement | null;
    node.focus();
    // The real size, once it exists: long menus and long words both vary.
    width = node.offsetWidth || width;
    height = node.offsetHeight;
    return {
      destroy(): void {
        // Only if nothing else has taken the keyboard in the meantime.
        const now = document.activeElement;
        if ((now === document.body || now === node) && before?.isConnected) before.focus();
      }
    };
  }
</script>

<svelte:window onresize={onClose} onblur={onClose} />

<!-- The backdrop is invisible but real: it catches the click that dismisses
     the menu, including the right-click that opens another one. -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="catcher"
  class:closing
  onclick={onClose}
  oncontextmenu={(e) => {
    e.preventDefault();
    // A pointer dismisses: a right click, or Ctrl+click on macOS. The
    // keyboard's own menu key sends this event too, to the menu it has just
    // opened, with neither.
    if (e.button === 2 || e.ctrlKey) onClose();
  }}
>
  <div
    class="menu"
    role="menu"
    tabindex="-1"
    style={placement}
    aria-activedescendant={selected >= 0 ? `${uid}-${selected}` : undefined}
    use:autofocus
    onkeydown={onKeydown}
    onclick={(e) => e.stopPropagation()}
    in:enter
    out:leave
    onoutrostart={() => (closing = true)}
  >
    {#each items as item, index (item.label)}
      {#if item.divider}<div class="divider"></div>{/if}
      <button
        class="item"
        class:selected={index === selected}
        class:checkable
        id={`${uid}-${index}`}
        role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
        aria-checked={item.checked}
        aria-disabled={item.disabled ? 'true' : undefined}
        tabindex="-1"
        onmouseenter={() => !item.disabled && (picked = index)}
        onclick={() => choose(index)}
      >
        {#if checkable}
          <span class="check" aria-hidden="true">{item.checked ? '✓' : ''}</span>
        {/if}
        <span class="text">{item.label}</span>
        {#if item.shortcut}<span class="key" aria-hidden="true">{item.shortcut}</span>{/if}
      </button>
    {/each}
  </div>
</div>

<style>
  .catcher {
    position: fixed;
    inset: 0;
    z-index: 110;
  }

  /* On its way out it must not swallow the next click. */
  .catcher.closing {
    pointer-events: none;
  }

  .menu {
    position: absolute;
    min-width: 200px;
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    padding: 4px;
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
    box-shadow: var(--shadow-panel);
    outline: none;
  }

  .item {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    width: 100%;
    padding: 5px 10px;
    text-align: left;
    font-size: 12.5px;
    color: var(--fg-ui);
    border-radius: var(--radius-s);
    white-space: nowrap;
    /* No colour transition: arrow keys drive the highlight, and it must not
       trail behind them. */
    transition: transform var(--t-press) var(--ease-out);
  }

  .item:active {
    transform: scale(var(--press-scale-row));
  }

  .item.selected {
    background: var(--bg-hover);
  }

  .item[aria-disabled='true'] {
    opacity: 0.4;
    cursor: default;
    transform: none;
  }

  .item[aria-checked='true'] {
    color: var(--accent);
  }

  .check {
    width: 12px;
    flex-shrink: 0;
  }

  .text {
    flex: 1;
  }

  .key {
    color: var(--fg-faint);
    font-family: var(--font-mono);
    font-size: 10.5px;
  }

  .divider {
    height: 1px;
    margin: 4px 6px;
    background: var(--border);
  }
</style>
