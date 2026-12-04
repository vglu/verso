<script lang="ts">
  import { tabs, type PaneId } from '../stores/tabs.svelte';
  import { workspace } from '../stores/workspace.svelte';
  import { settings } from '../stores/settings.svelte';
  import { createEditor } from '../editor/createEditor';
  import ContextMenu from './ContextMenu.svelte';
  import type { TableMenuRequest } from '../editor/livePreview/tableWidget';
  import { createOutlineSync } from '../editor/outlineSync';

  interface Props {
    /** Which half of the window this host draws. */
    pane: PaneId;
    /** With the folder of the document it was clicked in. */
    onLinkClick: (href: string, fromDir: string) => void;
    onFind: () => void;
    onSave: () => void;
    onToggleSource: () => void;
    onGoToHeading: () => void;
    /** Fired on any edit or cursor move, so the chrome can refresh. */
    onActivity: () => void;
  }

  const { pane, onLinkClick, onFind, onSave, onToggleSource, onGoToHeading, onActivity }: Props =
    $props();

  /** The document this pane is showing — its own, focused or not. */
  const shownIndex = $derived(tabs.activeIndexIn(pane));
  const shown = $derived(tabs.tabs[shownIndex] ?? null);

  // A mode switch applies to every open document, not just the active one.
  $effect(() => {
    const source = settings.value.editorMode === 'source';
    for (const tab of tabs.tabs) tabs.handleOf(tab.id)?.setSourceMode(source);
  });

  /** Outline refresh is debounced: typing must not pay for a tree walk. */
  const outlineSync = createOutlineSync(
    {
      activeId: () => tabs.active?.id ?? null,
      outlineOf: (id) => tabs.handleOf(id)?.getOutline() ?? null,
      activeIndexOf: (id) => tabs.handleOf(id)?.getActiveOutlineIndex() ?? -1
    },
    (items, activeIndex) => workspace.setOutline(items, activeIndex)
  );

  function scheduleOutlineUpdate(tabId: string): void {
    outlineSync.schedule(tabId);
  }

  /**
   * Which section the reader is in — decided by what is on screen, not by
   * where the caret happens to sit.
   *
   * They are different questions, and answering the second while the reader
   * is scrolling means the outline highlights a heading nowhere near the
   * text in front of them.
   */
  function updateActiveOutlineOnly(tabId: string): void {
    const handle = tabs.handleOf(tabId);
    if (!handle || tabs.active?.id !== tabId) return;
    workspace.activeOutline = handle.getActiveOutlineIndex();
    workspace.viewportFrom = handle.getViewportStart();
  }

  /** The row and column menu of a table cell, while it is asked for. */
  let tableMenu = $state.raw<TableMenuRequest | null>(null);

  /** Svelte action: the editor's lifetime is tied to its host element. */
  function mountEditor(node: HTMLElement, uid: string) {
    const find = () => tabs.tabs.find((t) => t.uid === uid);
    const tab = find();
    if (!tab) return;
    // Read afresh each time: a document's id changes on Save As, and the
    // editor outlives that.
    const currentId = (): string => find()?.id ?? '';

    const handle = createEditor({
      parent: node,
      doc: tab.content,
      dir: tab.dirPath,
      fileName: tab.fileName,
      readOnly: tab.readonly,
      // A new document is there to be written in; a file is there to be read.
      readerMode: tab.path !== null,
      sourceMode: settings.value.editorMode === 'source',
      spellcheck: settings.value.spellcheck,
      onChange: (content, meta) => {
        tabs.setContent(currentId(), content, meta.userInitiated);
        scheduleOutlineUpdate(currentId());
        onActivity();
      },
      onSelectionChange: () => {
        updateActiveOutlineOnly(currentId());
        onActivity();
      },
      onStructureChange: () => scheduleOutlineUpdate(currentId()),
      onViewportChange: () => updateActiveOutlineOnly(currentId()),
      onLinkClick: (href) => onLinkClick(href, find()?.dirPath ?? ''),
      keymapHooks: { onFind, onSave, onToggleSource, onGoToHeading },
      onTableMenu: (request) => (tableMenu = request)
    });

    const tabId = tab.id;
    tabs.registerHandle(tabId, handle);

    if (tab.cursor > 0) handle.setCursor(tab.cursor);
    if (tab.scroll.pos > 0 || tab.scroll.offset !== 0) handle.setScrollAnchor(tab.scroll);

    // The editor is built the first time its tab is shown, which is after the
    // effect that would normally hand it the focus and the outline has already
    // run and found nothing. So it does that work here, where the editor
    // actually exists.
    if (tabs.active?.id === tabId) {
      handle.focus();
      outlineSync.schedule(tabId);
      outlineSync.flush();
    } else {
      scheduleOutlineUpdate(tabId);
    }

    return {
      destroy(): void {
        tabs.unregisterHandle(handle);
      }
    };
  }

  // A document shown in the other pane still has to be read: it is on screen,
  // it is simply not the one being typed into.
  $effect(() => {
    const tab = shown;
    if (!tab) return;
    if (!tab.loaded) {
      if (!tab.loadError) void tabs.ensureLoaded(tab.id);
      return;
    }
    if (!opened.includes(tab.uid)) opened = [...opened, tab.uid];
  });

  /**
   * Documents that have been looked at, and so have an editor.
   *
   * A restored session can be a dozen files, and building a CodeMirror
   * instance for each one before the first is on screen is work done for
   * nobody: twelve of them are behind a tab the reader has not chosen. The
   * editor is built when its tab is first shown and kept from then on, so
   * coming back to it is instant.
   */
  let opened = $state<string[]>([]);

  // Focus follows the active tab, and the outline follows with it. Only the
  // pane being worked in does this: the other one keeps its document on
  // screen without taking the keyboard or repainting the outline panel.
  $effect(() => {
    if (tabs.focusedPane !== pane) return;
    const active = tabs.active;
    if (!active) {
      workspace.setOutline([], -1);
      return;
    }
    // A tab restored from the last session is only a path until now. Reading
    // it flips `loaded`, which brings this effect back with a document.
    if (!active.loaded) {
      if (!active.loadError) void tabs.ensureLoaded(active.id);
      return;
    }

    if (!opened.includes(active.uid)) opened = [...opened, active.uid];

    const handle = tabs.handleOf(active.id);
    if (!handle) return;
    handle.focus();
    if (active.scroll.pos > 0 || active.scroll.offset !== 0) handle.setScrollAnchor(active.scroll);
    // Switching documents refreshes the panel at once: a debounce here would
    // leave the previous document's headings on screen next to this one's text.
    outlineSync.schedule(active.id);
    outlineSync.flush();
  });
</script>

{#each tabs.entriesIn(pane) as entry (entry.tab.uid)}
  {#if opened.includes(entry.tab.uid)}
    <div
      class="host"
      class:hidden={entry.index !== shownIndex}
      use:mountEditor={entry.tab.uid}
      data-tab={entry.tab.fileName}
    ></div>
  {/if}
{/each}

{#if tableMenu}
  <ContextMenu
    x={tableMenu.x}
    y={tableMenu.y}
    items={tableMenu.items}
    instant={tableMenu.instant}
    onClose={() => (tableMenu = null)}
  />
{/if}

<style>
  .host {
    position: absolute;
    inset: 0;
    overflow: hidden;
  }

  /* Inactive editors stay alive: keeping the instance preserves undo
     history, scroll position and selection when switching back. */
  .hidden {
    display: none;
  }
</style>
