<script lang="ts">
  /**
   * The divider between the two panes: dragged with the pointer, or moved
   * with the arrow keys once it has the keyboard.
   */
  import { workspace } from '../stores/workspace.svelte';
  import { t } from '../stores/i18n';

  /** One arrow press, as a share of the room. */
  const STEP = 0.02;

  let resizing = $state(false);

  /**
   * Drag the divider between the panes.
   *
   * The ratio is worked out against the content area rather than the window:
   * the sidebar and the outline panel are outside it, and measuring against
   * the window would make the divider drift away from the pointer by exactly
   * their width.
   */
  function startResize(event: PointerEvent): void {
    if (resizing) return;
    const area = (event.currentTarget as HTMLElement).parentElement;
    if (!area) return;

    resizing = true;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    document.documentElement.classList.add('resizing');

    const move = (e: PointerEvent): void => {
      const box = area.getBoundingClientRect();
      workspace.setSplitRatio((e.clientX - box.left) / box.width);
    };
    // Cancelled counts as let go: the system took the pointer away, and no
    // pointerup is coming.
    const stop = (): void => {
      resizing = false;
      document.documentElement.classList.remove('resizing');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  }

  function resizeByKey(event: KeyboardEvent): void {
    let next: number;
    if (event.key === 'ArrowRight') next = workspace.splitRatio + STEP;
    else if (event.key === 'ArrowLeft') next = workspace.splitRatio - STEP;
    // The store holds the ratio inside its limits.
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = 1;
    else return;
    event.preventDefault();
    workspace.setSplitRatio(next);
  }
</script>

<!-- A focusable separator is the ARIA pattern for a splitter. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="split-divider"
  class:active={resizing}
  role="separator"
  tabindex="0"
  aria-orientation="vertical"
  aria-label={t('view.split')}
  aria-valuemin={20}
  aria-valuemax={80}
  aria-valuenow={Math.round(workspace.splitRatio * 100)}
  onpointerdown={startResize}
  onkeydown={resizeByKey}
></div>

<style>
  .split-divider {
    flex: 0 0 6px;
    margin: 0 -2px;
    z-index: 6;
    cursor: col-resize;
    background: var(--border);
    background-clip: content-box;
    border-inline: 2px solid transparent;
    transition: background-color var(--t-fast) var(--ease);
  }

  .split-divider.active {
    background: var(--accent-soft);
  }

  /* Reached from the keyboard, so it answers at once. */
  .split-divider:focus-visible {
    background: var(--accent);
    background-clip: content-box;
    /* The bar itself turning accent is the ring; two would read as two bars. */
    outline: none;
    transition: none;
  }

  /* There the tint is replaced by the system's colours, so draw the ring. */
  @media (forced-colors: active) {
    .split-divider:focus-visible {
      outline: 2px solid Highlight;
    }
  }

  @media (hover: hover) and (pointer: fine) {
    .split-divider:hover {
      background: var(--accent-soft);
      background-clip: content-box;
    }
  }
</style>
