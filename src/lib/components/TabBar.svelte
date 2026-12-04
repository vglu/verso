<script lang="ts">
  import { flip } from 'svelte/animate';
  import { tabs, type PaneId } from '../stores/tabs.svelte';
  import { t } from '../stores/i18n';
  import { revealInOs } from '../ipc/commands';
  import { flipMotion } from '../ui/motion';
  import { scrollFade } from '../ui/scrollFade';
  import { tip } from '../ui/tooltip';
  import { splitName, tabHints } from '../ui/tabLabel';
  import { startTabDrag } from '../ui/tabDrag';
  import ContextMenu, { type ContextItem } from './ContextMenu.svelte';

  interface Props {
    /** The half of the window this strip belongs to. */
    pane: PaneId;
    onCloseTab: (index: number) => void;
    /** Close a set of tabs, asking about any with unsaved changes. */
    onCloseTabs: (ids: string[]) => void;
  }

  const { pane, onCloseTab, onCloseTabs }: Props = $props();

  const entries = $derived(tabs.entriesIn(pane));
  // Over every tab, not this strip's: twins in the two halves are twins too.
  const hints = $derived(tabHints(tabs.tabs));
  /** What this strip shows as current — its own, whether focused or not. */
  const currentIndex = $derived(tabs.activeIndexIn(pane));

  let context = $state<{ x: number; y: number; items: ContextItem[] } | null>(null);
  let strip = $state<HTMLElement | null>(null);

  /**
   * Keep the open document visible in the strip.
   *
   * With a dozen files open the tab that was just activated — or the one that
   * was just opened, which lands at the end — can be past the right edge. The
   * document changes and the strip shows no sign of it, which reads as the
   * click having missed.
   */
  $effect(() => {
    void currentIndex;
    void entries.length;
    const active = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  /**
   * The menu a tab strip is expected to have.
   *
   * Right-clicking a tab used to produce the webview's own menu — Back,
   * Refresh, Print, "Send tab to your devices" — which is a browser showing
   * through a desktop application. These are the things the tab itself can do.
   */
  function openTabMenu(event: MouseEvent, index: number): void {
    event.preventDefault();
    event.stopPropagation();

    const tab = tabs.tabs[index];
    if (!tab) return;

    const ids = (list: number[]): string[] =>
      list.map((i) => tabs.tabs[i]?.id).filter((id): id is string => Boolean(id));

    const items: ContextItem[] = [
      { label: t('tab.close'), onSelect: () => onCloseTab(index) },
      {
        label: t('tab.closeOthers'),
        onSelect: () => onCloseTabs(ids(tabs.othersThan(index))),
        disabled: tabs.othersThan(index).length === 0
      },
      {
        label: t('tab.closeRight'),
        onSelect: () => onCloseTabs(ids(tabs.rightOf(index))),
        disabled: tabs.rightOf(index).length === 0
      },
      {
        label: t('tab.closeAll'),
        onSelect: () => onCloseTabs(ids(tabs.tabs.map((_, i) => i)))
      },
      {
        label: pane === 0 ? t('tab.toRight') : t('tab.toLeft'),
        onSelect: () => tabs.moveToPane(index, pane === 0 ? 1 : 0),
        divider: true,
        // The rendered half takes no tabs.
        disabled: tabs.previewPane === (pane === 0 ? 1 : 0)
      },
      {
        label: t('tab.save'),
        onSelect: () => void tabs.save(index),
        divider: true,
        // A file that already matches the disk has nothing to write.
        disabled: !tab.dirty && Boolean(tab.path)
      },
      { label: t('tab.saveAs'), onSelect: () => void tabs.saveAs(index) }
    ];

    if (tab.path) {
      items.push(
        { label: t('tab.copyPath'), onSelect: () => void copy(tab.path!), divider: true },
        { label: t('tab.copyName'), onSelect: () => void copy(tab.fileName) },
        { label: t('tree.reveal'), onSelect: () => void revealInOs(tab.path!) },
        {
          label: t('tab.reload'),
          onSelect: () => void tabs.reloadFromDisk(index),
          divider: true
        }
      );
    }

    context = { x: event.clientX, y: event.clientY, items };
  }

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      console.warn('copy failed', error);
    }
  }

  function onAuxClick(event: MouseEvent, index: number): void {
    if (event.button === 1) {
      event.preventDefault();
      onCloseTab(index);
    }
  }

  /**
   * A tab strip is one stop on the Tab key, not one per document.
   *
   * With every tab tabbable, reaching the editor from the sidebar meant
   * pressing Tab once for each open file. Arrow keys move between tabs, which
   * is what a tablist is supposed to do.
   */
  function onTabKeydown(event: KeyboardEvent, index: number): void {
    // Keys pressed on the close button inside the tab are its own.
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Delete') {
      event.preventDefault();
      onCloseTab(index);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const target = entries[event.key === 'Home' ? 0 : entries.length - 1];
      if (target) tabs.activate(target.index);
      focusActiveTab(event.currentTarget as HTMLElement);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      tabs.activate(index);
      return;
    }

    const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (delta === 0) return;

    event.preventDefault();
    tabs.activateNext(delta);
    focusActiveTab(event.currentTarget as HTMLElement);
  }

  function focusActiveTab(from: HTMLElement): void {
    const strip = from.closest('.tabbar');
    const at = entries.findIndex((entry) => entry.index === tabs.activeIndexIn(pane));
    const next = strip?.querySelectorAll<HTMLElement>('[role="tab"]')[at];
    next?.focus();
  }

  /** The name read out: all of it, wherever the eye sees an ellipsis. */
  function spoken(name: string, hint: string | undefined, dirty: boolean): string {
    return [name, hint, dirty ? t('common.unsaved') : undefined].filter(Boolean).join(', ');
  }

  function onWheel(event: WheelEvent): void {
    const el = event.currentTarget as HTMLElement;
    if (el.scrollWidth > el.clientWidth) {
      el.scrollLeft += event.deltaY;
    }
  }
</script>

{#if entries.length > 0}
  <!-- The frame carries the surface and the hairline; the strip inside it
       scrolls and fades at the edges, so the chrome never dissolves with it. -->
  <div class="tabbar-frame">
    <div
      class="tabbar strip-scroll"
      role="tablist"
      onwheel={onWheel}
      bind:this={strip}
      use:scrollFade
    >
      {#each entries as { tab, index } (tab.id)}
        {@const label = splitName(tab.fileName)}
        {@const hint = hints.get(tab.id)}
        <div
          class="tab"
          class:active={index === currentIndex}
          role="tab"
          tabindex={index === currentIndex ? 0 : -1}
          aria-selected={index === currentIndex}
          aria-label={spoken(tab.fileName, hint, tab.dirty)}
          class:twin={hint}
          animate:flip={flipMotion()}
          use:tip={tab.path ?? tab.fileName}
          onpointerdown={(e) => startTabDrag(e, tab.id)}
          onclick={() => tabs.activate(index)}
          onauxclick={(e) => onAuxClick(e, index)}
          oncontextmenu={(e) => openTabMenu(e, index)}
          onkeydown={(e) => onTabKeydown(e, index)}
        >
          <!-- No spaces between these: the two halves are one word. -->
          <span class="name">
            <span class="head">{label.head}</span><span class="tail">{label.tail}</span>
          </span>
          {#if hint}<span class="hint">{hint}</span>{/if}

          <!-- The unsaved dot and the close button share one cell: they
             cross-fade instead of swapping, so nothing shifts on hover. -->
          <span class="affordance" class:dirty={tab.dirty}>
            <span
              class="dot"
              role={tab.dirty ? 'img' : undefined}
              aria-label={tab.dirty ? t('common.unsaved') : undefined}
            ></span>

            <button
              class="close"
              aria-label={t('menu.closeTab')}
              tabindex="-1"
              onclick={(e) => {
                e.stopPropagation();
                onCloseTab(index);
              }}
            >
              <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
                <path
                  d="M3.5 3.5l7 7M10.5 3.5l-7 7"
                  stroke="currentColor"
                  stroke-width="1.6"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </span>
        </div>
      {/each}
    </div>
  </div>
{/if}

{#if context}
  <ContextMenu x={context.x} y={context.y} items={context.items} onClose={() => (context = null)} />
{/if}

<style>
  .tabbar-frame {
    flex-shrink: 0;
    background: var(--bg-app);
    border-bottom: 1px solid var(--border);
  }

  .tabbar {
    display: flex;
    align-items: stretch;
    height: var(--tabbar-height);
    overflow-y: hidden;
    user-select: none;
  }

  .tab {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 0 var(--sp-2) 0 var(--sp-3);
    max-width: 180px;
    min-width: 90px;
    border-right: 1px solid var(--border);
    color: var(--fg-muted);
    font-size: 12.5px;
    cursor: default;
    transition:
      background-color var(--t-fast) var(--ease),
      color var(--t-fast) var(--ease);
  }

  @media (hover: hover) and (pointer: fine) {
    .tab:hover {
      background: var(--bg-hover);
    }
  }

  /* Instant: tabs are switched from the keyboard, and the document under
     them swaps instantly too. */
  .tab.active {
    background: var(--bg);
    color: var(--fg-ui);
    transition: none;
  }

  /* The strip scrolls and fades at its edges: an outer ring gets clipped. */
  .tab:focus-visible {
    outline-offset: -2px;
  }

  .tab.twin {
    max-width: 260px;
  }

  /* Truncated in the middle: the head gives way, the end stays. */
  .name {
    flex: 1;
    min-width: 0;
    display: flex;
    overflow: hidden;
    white-space: pre;
  }

  .head {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .tail {
    flex-shrink: 0;
  }

  /* Gives way before the name does: it only has to tell two tabs apart. */
  .hint {
    flex: 0 1 auto;
    min-width: 3em;
    max-width: 90px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--fg-faint);
    font-size: 11px;
  }

  .tab:global(.dragged) {
    opacity: 0.5;
  }

  .affordance {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    flex-shrink: 0;
  }

  .dot,
  .close {
    grid-area: 1 / 1;
  }

  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    opacity: 0;
    transition: opacity var(--t-fast) var(--ease);
  }

  .affordance.dirty .dot {
    opacity: 1;
  }

  .close {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: var(--radius-s);
    color: var(--fg-faint);
    opacity: 0;
    transition:
      opacity var(--t-fast) var(--ease),
      background-color var(--t-fast) var(--ease),
      color var(--t-fast) var(--ease),
      transform var(--t-press) var(--ease-out);
  }

  /* A clean active tab shows its close button; a modified one keeps the dot,
     so the unsaved signal is never traded away for an affordance. */
  .tab.active .affordance:not(.dirty) .close,
  .close:focus-visible {
    opacity: 1;
  }

  .close:active {
    transform: scale(var(--press-scale-icon));
  }

  @media (hover: hover) and (pointer: fine) {
    .tab:hover .close {
      opacity: 1;
    }

    .tab:hover .affordance.dirty .dot {
      opacity: 0;
    }

    .close:hover {
      background: var(--bg-active);
      color: var(--fg-ui);
    }
  }
</style>
