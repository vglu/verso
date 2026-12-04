<script lang="ts">
  import { onMount } from 'svelte';
  import { gotoLine, openSearchPanel } from '@codemirror/search';
  import { foldAll, unfoldAll } from '@codemirror/language';
  import type { EditorView } from '@codemirror/view';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { getCurrentWebview } from '@tauri-apps/api/webview';

  import TabBar from './lib/components/TabBar.svelte';
  import Toolbar from './lib/components/Toolbar.svelte';
  import Breadcrumbs from './lib/components/Breadcrumbs.svelte';
  import Sidebar from './lib/components/Sidebar.svelte';
  import OutlinePanel from './lib/components/OutlinePanel.svelte';
  import EditorPane from './lib/components/EditorPane.svelte';
  import StatusStrip from './lib/components/StatusStrip.svelte';
  import HeadingPalette from './lib/components/HeadingPalette.svelte';
  import Banner from './lib/components/Banner.svelte';
  import Modal from './lib/components/Modal.svelte';
  import SettingsModal from './lib/components/SettingsModal.svelte';
  import AboutModal from './lib/components/AboutModal.svelte';
  import SplitDivider from './lib/components/SplitDivider.svelte';

  import { tabs } from './lib/stores/tabs.svelte';
  import { followFileDrag } from './lib/ui/fileDrag';
  import { workspace } from './lib/stores/workspace.svelte';
  import { settings } from './lib/stores/settings.svelte';
  import { restoreSession, scheduleSessionSave } from './lib/stores/session';
  import { createCloseFlow } from './lib/stores/closeFlow.svelte';
  import { t } from './lib/stores/i18n';
  import { draftDelete, draftsList, getStartupFiles, openExternal } from './lib/ipc/commands';
  import { onFsChanged, onMenuAction, onOpenFile } from './lib/ipc/events';
  import { pickFile, pickFolder } from './lib/ipc/dialogs';
  import type { DraftInfo, MenuActionId } from './lib/ipc/types';
  // Imported outright: the module is in the first chunk either way (several
  // modules here import it statically), so loading it again on demand only
  // bought an await on the path a reader takes to open a linked document.
  import { baseName } from './lib/editor/pathUtil';
  import { followReference, headingFor } from './lib/editor/references';
  import { pushJump } from './lib/editor/history';
  import { windowCommand, type WindowCommand } from './lib/ui/keys';
  import { isMarkdownFile } from './lib/editor/language';
  import { exportToHtml, printDocument, type ExportRequest } from './lib/export';
  import { formatDocument, runPlugin } from './lib/format';
  import { isBuiltInTheme } from './lib/ui/themes';

  /** What the window accepts by drag and drop. Mirrors the open dialog. */
  const OPENABLE =
    /\.(md|markdown|mdown|mkd|mdx|txt|csv|tsv|json|jsonc|ya?ml|toml|xml|html?|css|js|ts|sql|ini|log)$/i;

  let revision = $state(0);
  let showSettings = $state(false);
  let showAbout = $state(false);
  let showPalette = $state(false);
  let pendingRecovery = $state<DraftInfo[]>([]);
  let narrow = $state(false);
  /**
   * Restoring a session is asynchronous. Until it settles we render nothing
   * in the document area — showing "no document open" first and filling it
   * with tabs a moment later reads as the app changing its mind.
   */
  let booted = $state(false);
  const activeTab = $derived(tabs.active);
  const activeIsMarkdown = $derived(isMarkdownFile(activeTab?.fileName ?? 'untitled.md'));

  // The folder on screen is watched for as long as it is on screen, whatever
  // happens to the tabs in the meantime. The user's theme file joins it, so
  // that editing a theme repaints the application as you save it — which is
  // the difference between writing a theme and guessing at one.
  $effect(() => {
    // Expanded sub-folders too: the watcher does not look inside folders.
    const expanded = Object.keys(workspace.expanded).filter((dir) => workspace.expanded[dir]);
    // A shipped theme is not a file to watch.
    const theme = settings.value.themeFile;
    const own = theme && !isBuiltInTheme(theme) ? theme : null;
    const extras = [workspace.treeRoot, own, ...expanded].filter((p): p is string => Boolean(p));
    tabs.setWatchExtras(extras);
  });

  function bump(): void {
    revision += 1;
    // The page beside the document, if there is one, has no other way to hear
    // that the text moved on: the document lives in CodeMirror, outside
    // reactive state.
    if (tabs.previewPane !== null) workspace.previewRevision += 1;
    scheduleSessionSave();
  }

  // ---- opening ----

  async function openPath(path: string): Promise<void> {
    const ok = await tabs.openPath(path);
    if (!ok) return;
    bump();
    // Deliberately not awaited: the tree fills in after the document is on
    // screen. See workspace.scheduleRootFromFile.
    workspace.scheduleRootFromFile(path);
  }

  async function chooseFile(): Promise<void> {
    const picked = await pickFile(activeTab?.dirPath ?? null);
    if (picked) await openPath(picked);
  }

  async function chooseFolder(): Promise<void> {
    const picked = await pickFolder(workspace.treeRoot);
    if (!picked) return;
    await workspace.setRoot(picked, { pinned: true });
    workspace.sidebarVisible = true;
    bump();
  }

  // ---- saving ----

  async function save(): Promise<void> {
    await tabs.save();
    bump();
  }

  async function saveAs(): Promise<void> {
    await tabs.saveAs();
    bump();
  }

  /** Closing tabs and leaving: the questions and their order. */
  const closing = createCloseFlow({ window: () => getCurrentWindow(), changed: bump });

  /** Whether the last answer was keyed: the next question then just appears. */
  let keyedAnswer = $state(false);

  /** A click with no pointer behind it has `detail` 0. */
  function answer(event: MouseEvent, reply: () => unknown): void {
    keyedAnswer = event.detail === 0;
    void reply();
  }

  // ---- export ----

  /**
   * What the active document needs to become a page of its own.
   *
   * Null when there is nothing open, or when the tab is a path the file has
   * not been read from yet — exporting an empty buffer would be worse than
   * refusing.
   */
  function exportRequest(): ExportRequest | null {
    const tab = activeTab;
    const handle = tab ? tabs.handleOf(tab.id) : null;
    if (!tab || !handle || !tab.loaded) return null;

    return {
      state: handle.view.state,
      name: tab.fileName.replace(/\.[^.]+$/, ''),
      dir: tab.dirPath,
      pageWidth: settings.value.editorMaxWidth,
      onIncomplete: ({ images, diagrams }) => {
        tabs.lastError = t('export.incomplete', {
          images: String(images),
          diagrams: String(diagrams)
        });
      }
    };
  }

  async function exportDocument(): Promise<void> {
    const request = exportRequest();
    if (!request) return;
    try {
      await exportToHtml(request);
    } catch (error) {
      tabs.lastError = String(error);
    }
  }

  /**
   * Something worth saying that is nobody's fault. Kept apart from
   * `tabs.lastError`, which is drawn and announced as a warning.
   */
  let notice = $state<string | null>(null);

  /**
   * Format the open document, if anything knows how.
   *
   * One undoable edit, and nothing at all when there is no formatter for this
   * file type or the document is already as the formatter would leave it —
   * an edit that changes no text would still cost a clean file its clean
   * state and a place in the undo history.
   */
  async function formatActive(plugin?: string): Promise<void> {
    const tab = activeTab;
    const handle = tab ? tabs.handleOf(tab.id) : null;
    if (!tab || !handle) return;
    notice = null;

    if (handle.isReadOnly()) {
      notice = t('format.readonly');
      return;
    }

    // The document may have moved on while a plugin was thinking, and
    // replacing text that is no longer there would undo whatever was typed
    // in the meantime.
    const before = handle.getContent();
    const result = plugin
      ? await runPlugin(plugin, before, tab.fileName)
      : await formatDocument(before, tab.fileName);
    if (!result) {
      notice = t('format.none');
      return;
    }
    if (handle.getContent() !== before) return;

    handle.replaceAll(result.text);
    bump();
  }

  async function printActive(): Promise<void> {
    const request = exportRequest();
    if (!request) return;
    try {
      await printDocument(request);
    } catch (error) {
      tabs.lastError = String(error);
    }
  }

  // ---- links ----

  /** A link clicked in a document, read from that document's folder. */
  function handleLink(href: string, fromDir: string): void {
    void followReference(href, fromDir, {
      external: openExternal,
      document: openPath,
      anchor: (slug) => {
        const heading = headingFor(workspace.outline, slug);
        if (heading) revealHeading(heading.from);
      }
    });
  }

  /**
   * Jump to a heading and remember where the reader came from. `flash` marks
   * it, for a jump made with the pointer.
   */
  function revealHeading(pos: number, flash = false): void {
    const handle = activeTab ? tabs.handleOf(activeTab.id) : null;
    if (!handle) return;
    pushJump(handle.view);
    handle.revealPos(pos, flash);
  }

  /** Give the keyboard back to the document after an overlay closes. */
  function focusEditor(): void {
    if (activeTab) tabs.handleOf(activeTab.id)?.focus();
  }

  /** Run something against the active document's editor, if there is one. */
  function withEditor(action: (view: EditorView) => void): void {
    const handle = activeTab ? tabs.handleOf(activeTab.id) : null;
    if (handle) action(handle.view);
  }

  function focusSearch(): void {
    const handle = activeTab ? tabs.handleOf(activeTab.id) : null;
    if (!handle) return;
    // Remember where the reader was before they went looking. Escape leaves
    // them wherever the search took them — which is right, they chose to go —
    // and this is what makes Back bring them home.
    pushJump(handle.view);
    openSearchPanel(handle.view);
  }

  /**
   * Live preview and plain source are two ways of looking at one file, not
   * two documents. Whatever the rendering makes awkward, source mode makes
   * ordinary — so it is one key away, and remembered.
   */
  function toggleSourceMode(): void {
    settings.update({ editorMode: settings.value.editorMode === 'source' ? 'live' : 'source' });
    bump();
  }

  function toggleReader(): void {
    if (!activeTab) return;
    const handle = tabs.handleOf(activeTab.id);
    if (!handle) return;
    handle.setReaderMode(!handle.isReaderMode());
    bump();
  }

  /**
   * A new document, opened where the reader is looking.
   *
   * Nothing is written until they save it — an empty file created on Ctrl+N
   * would litter the folder every time someone changed their mind — but the
   * save dialog opens in the folder the tree is showing, which is almost
   * always where they meant to put it.
   */
  function newFile(dirPath?: string): void {
    tabs.openUntitled(dirPath ?? tabs.active?.dirPath ?? workspace.treeRoot ?? '');
    bump();
  }

  // ---- recovery ----

  async function restoreDraft(info: DraftInfo): Promise<void> {
    // The offer is withdrawn only once the text is actually on screen.
    if (!(await tabs.restoreDraft(info))) return;
    pendingRecovery = pendingRecovery.filter((d) => d.docId !== info.docId);
    bump();
  }

  function discardDraft(info: DraftInfo): void {
    pendingRecovery = pendingRecovery.filter((d) => d.docId !== info.docId);
    void draftDelete(info.docId).catch(() => undefined);
  }

  // ---- menu / keyboard ----

  function runAction(id: MenuActionId): void {
    // A question is on screen; the menu must not act behind it.
    if (closing.question && id !== 'quit') return;
    if (id.startsWith('plugin:')) {
      void formatActive(id.slice('plugin:'.length));
      return;
    }
    switch (id) {
      case 'newFile':
        newFile();
        break;
      case 'open':
        void chooseFile();
        break;
      case 'openFolder':
        void chooseFolder();
        break;
      case 'save':
        void save();
        break;
      case 'saveAs':
        void saveAs();
        break;
      case 'closeTab':
        if (tabs.activeIndex >= 0) closing.close(tabs.activeIndex);
        break;
      case 'settings':
        showSettings = true;
        break;
      case 'toggleSidebar':
        workspace.toggleSidebar();
        bump();
        break;
      case 'toggleOutline':
        workspace.toggleOutline();
        bump();
        break;
      case 'toggleSplit':
        tabs.toggleSplit();
        bump();
        break;
      case 'toggleSourceAndPreview':
        tabs.toggleSourceAndPreview();
        bump();
        // The page appearing beside the text must not take the keyboard from
        // it: the reader pressed the key mid-sentence and expects to go on
        // typing the sentence.
        focusEditor();
        break;
      case 'toggleReader':
        toggleReader();
        break;
      case 'find':
        focusSearch();
        break;
      case 'goToHeading':
        showPalette = true;
        break;
      case 'exportHtml':
        void exportDocument();
        break;
      case 'print':
        void printActive();
        break;
      case 'formatDocument':
        void formatActive();
        break;
      case 'zoomIn':
        settings.stepZoom(1);
        break;
      case 'zoomOut':
        settings.stepZoom(-1);
        break;
      case 'zoomReset':
        settings.stepZoom(null);
        break;
      case 'foldAll':
        withEditor((view) => foldAll(view));
        break;
      case 'unfoldAll':
        withEditor((view) => unfoldAll(view));
        break;
      case 'goToLine':
        withEditor((view) => {
          pushJump(view);
          gotoLine(view);
        });
        break;
      case 'about':
        showAbout = true;
        break;
      case 'quit':
        // Through the window, so that unsaved documents are asked about.
        void getCurrentWindow().close();
        break;
    }
  }

  /** Anywhere the user is typing something that is not the document. */
  function typingElsewhere(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    const tag = el.tagName;
    return (
      tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true
    );
  }

  function onKeydown(event: KeyboardEvent): void {
    // Someone nearer the event already dealt with it — the editor's own
    // keymap, a modal, the search panel. Acting again would fire twice.
    if (event.defaultPrevented) return;
    // Shortcuts act on what is behind a dialog, which nobody can see.
    if (closing.question || showSettings || showAbout || showPalette) return;
    // Ctrl+A in the filter field must select the field's text, not switch tabs.
    // The document is editable ground too, but the keys with no menu item
    // behind them — reading mode, zoom, switching tabs — have to work there.
    const inDocument = Boolean((event.target as HTMLElement | null)?.closest?.('.cm-content'));
    if (!inDocument && typingElsewhere(event.target)) return;

    // Which keys the window listens for, and where it stands back for the
    // menu, is one table: see ui/keys.ts.
    const command = windowCommand(event, inDocument);
    if (!command) return;
    event.preventDefault();

    if (command === 'nextTab') tabs.activateNext(1);
    else if (command === 'previousTab') tabs.activateNext(-1);
    else if (isTabNumber(command)) {
      const n = Number(command.slice('tab'.length));
      tabs.activate(n === 9 ? tabs.tabs.length - 1 : n - 1);
    } else runAction(command);
  }

  const isTabNumber = (command: string): command is Extract<WindowCommand, `tab${string}`> =>
    /^tab[1-9]$/.test(command);

  /**
   * Ctrl and the wheel, the way every other program does it.
   *
   * Passive listeners cannot preventDefault, and without that the webview
   * does its own zoom on top of ours — two zooms fighting over one gesture.
   * Svelte marks wheel handlers passive unless told otherwise, hence the
   * explicit non-passive listener below.
   */
  function onWheel(event: WheelEvent): void {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    settings.stepZoom(event.deltaY < 0 ? 1 : -1);
  }

  /**
   * The webview's own context menu has no business here.
   *
   * Right-clicking a tab offered Back, Refresh, Print and "Send tab to your
   * devices" — a browser showing through a desktop application. It is
   * suppressed everywhere we have something of our own to put in its place,
   * and kept inside the document's text, where the system menu is genuinely
   * the right one: cut, copy and paste cannot be reimplemented from a webview
   * without asking for clipboard permissions we do not want.
   */
  function onContextMenu(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (target?.closest('.cm-content') || target?.closest('input, textarea')) return;
    event.preventDefault();
  }

  function onResize(): void {
    narrow = window.innerWidth < 900;
    workspace.setOverlayMode(narrow);
  }

  // ---- lifecycle ----

  onMount(() => {
    onResize();
    const unlisteners: Array<() => void> = [];

    // Registered by hand rather than through <svelte:window>: wheel handlers
    // there are passive, a passive handler cannot call preventDefault, and
    // without that the webview zooms on top of us — two zooms on one gesture.
    window.addEventListener('wheel', onWheel, { passive: false });
    unlisteners.push(() => window.removeEventListener('wheel', onWheel));

    void (async () => {
      // Listening comes first: a document handed over while the session is
      // still being restored must not fall between the two.
      unlisteners.push(
        await onOpenFile(async ({ paths }) => {
          for (const path of paths) await openPath(path);
        })
      );

      // The document someone double-clicked is what they are waiting for, so
      // it opens first and the session fills in behind it. Restoring first
      // meant reading every file of the last session — a dozen of them —
      // before the one they actually asked for reached the screen.
      const startup = await getStartupFiles().catch(() => [] as string[]);

      for (const path of startup) await openPath(path);
      booted = startup.length > 0;

      if (settings.value.restoreSession) {
        // Do not let the restore steal the tab they opened.
        const restored = await restoreSession({ activate: startup.length === 0 }).catch((e) => {
          console.warn('session restore failed', e);
          return null;
        });

        // Unless there is nothing to steal. A document that cannot be opened —
        // an encoding we do not read, a file that has moved — must not leave a
        // window of tabs above an empty page.
        if (restored && tabs.activeIndex < 0 && restored.activeIndex >= 0) {
          tabs.activate(restored.activeIndex);
        }
      }

      booted = true;

      // Neither is awaited: both go to the disk for every document there is,
      // and one unreachable folder must not leave the window without its menu.
      void draftsList()
        .catch(() => [] as DraftInfo[])
        .then((drafts) => {
          // By the time this answers the reader may have documents of their
          // own open, drafts included.
          pendingRecovery = drafts.filter(
            (d) => tabs.indexOfPath(d.path) < 0 && !tabs.tabs.some((tab) => tab.id === d.docId)
          );
        });
      void tabs.syncWatchList();

      unlisteners.push(
        await onFsChanged(async ({ path, kind }) => {
          // The theme file is watched too: save it in your editor and the
          // application repaints.
          if (settings.value.themeFile && path === settings.value.themeFile) {
            await settings.applyUserTheme();
            return;
          }
          await tabs.onExternalChange(path, kind);
          if (workspace.treeRoot && path.startsWith(workspace.treeRoot)) {
            await workspace.refreshTree();
          }
          revision += 1;
        })
      );

      unlisteners.push(await onMenuAction(({ id }) => runAction(id)));

      unlisteners.push(
        await getCurrentWebview().onDragDropEvent(
          followFileDrag(
            // Anything textual: Markdown renders, the rest opens as itself.
            (path) => OPENABLE.test(path),
            openPath
          )
        )
      );

      unlisteners.push(
        await getCurrentWindow().onCloseRequested((event) => closing.windowCloseRequested(event))
      );
    })();

    return () => {
      for (const off of unlisteners) off();
    };
  });
</script>

<svelte:window
  onkeydown={onKeydown}
  onresize={onResize}
  oncontextmenu={onContextMenu}
  onfocus={() => void tabs.recheckAll()}
  onblur={() => void tabs.autosaveAll()}
/>

<div class="app-shell">
  {#if workspace.sidebarVisible}
    <Sidebar
      onOpenFile={(path) => void openPath(path)}
      onNewFile={(dirPath) => newFile(dirPath)}
      onAbout={() => (showAbout = true)}
    />
  {/if}

  <div class="app-main">
    <!-- One strip across the window while there is one pane; split, each
         pane carries its own (see EditorPane). -->
    {#if !tabs.split}
      <TabBar pane={0} onCloseTab={closing.close} onCloseTabs={closing.closeMany} />
    {/if}

    <!-- Bold, headings and tables mean nothing in a JSON file, and neither
         does a preview of it: the toolbar belongs to Markdown. -->
    {#if settings.value.showToolbar && tabs.hasTabs}
      <Toolbar
        {revision}
        markdown={activeIsMarkdown}
        onNew={() => newFile()}
        onOpen={() => void chooseFile()}
        onSave={() => void save()}
        onFormat={() => void formatActive()}
      />
    {/if}

    {#if tabs.hasTabs}
      <Breadcrumbs onRevealHeading={revealHeading} />
    {/if}

    <!-- One scrolling stack: a dozen recovered drafts must not push the
         document and the status strip off the window. -->
    <div class="banners">
      {#each pendingRecovery as draft (draft.docId)}
        <Banner
          tone="info"
          message={`${t('recovery.title')}: ${draft.path ? baseName(draft.path) : t('recovery.untitled')}`}
          actions={[
            {
              label: t('recovery.restore'),
              primary: true,
              onClick: () => void restoreDraft(draft)
            },
            { label: t('recovery.discard'), onClick: () => discardDraft(draft) }
          ]}
        />
      {/each}

      {#if activeTab?.recovered}
        <Banner
          animate={false}
          tone="info"
          message={t('recovery.inTab', {
            time: new Date(activeTab.recovered.savedAtMs).toLocaleString()
          })}
          actions={[
            {
              label: t('recovery.keep'),
              primary: true,
              onClick: () => tabs.acceptRecovered(tabs.activeIndex)
            },
            {
              label: t('recovery.useDisk'),
              onClick: () => tabs.discardRecovered(tabs.activeIndex)
            }
          ]}
        />
      {/if}

      {#if activeTab?.loadError}
        <Banner
          animate={false}
          message={t('conflict.unreadable')}
          actions={[
            {
              label: t('conflict.retry'),
              primary: true,
              onClick: () => tabs.retryLoad(tabs.activeIndex)
            }
          ]}
        />
      {/if}

      {#if activeTab && activeTab.external === 'modified'}
        <Banner
          animate={false}
          message={t('conflict.changed')}
          actions={[
            {
              label: t('conflict.reload'),
              primary: true,
              onClick: () => void tabs.reloadFromDisk(tabs.activeIndex)
            },
            { label: t('conflict.keepMine'), onClick: () => void tabs.keepMine(tabs.activeIndex) }
          ]}
        />
      {:else if activeTab && activeTab.external === 'removed'}
        <Banner
          animate={false}
          message={t('conflict.deleted')}
          actions={[{ label: t('save.save'), primary: true, onClick: () => void saveAs() }]}
          onDismiss={() => tabs.keepMine(tabs.activeIndex)}
        />
      {/if}

      {#if notice}
        <Banner tone="info" message={notice} onDismiss={() => (notice = null)} />
      {/if}

      {#if tabs.lastError}
        <Banner message={tabs.lastError} onDismiss={() => (tabs.lastError = null)} />
      {/if}
    </div>

    <div
      class="app-content"
      class:split={tabs.split}
      style={tabs.split ? `--split-ratio: ${workspace.splitRatio}` : undefined}
    >
      {#snippet pane(id: 0 | 1)}
        <EditorPane
          pane={id}
          {booted}
          onCloseTab={closing.close}
          onCloseTabs={closing.closeMany}
          onLinkClick={handleLink}
          onFind={focusSearch}
          onSave={() => void save()}
          onToggleSource={toggleSourceMode}
          onGoToHeading={() => (showPalette = true)}
          onActivity={bump}
          onNewFile={() => newFile()}
          onOpenFile={() => void chooseFile()}
          onOpenFolder={() => void chooseFolder()}
          onOpenRecent={(path) => void openPath(path)}
        />
      {/snippet}

      {@render pane(0)}

      {#if tabs.split}
        <SplitDivider />
        {@render pane(1)}
      {/if}
    </div>

    {#if settings.value.showStatusStrip}
      <StatusStrip {revision} onToggleReader={toggleReader} />
    {/if}
  </div>

  {#if workspace.outlineVisible && tabs.hasTabs}
    <OutlinePanel onRevealHeading={revealHeading} />
  {/if}
</div>

{#if showSettings}
  <SettingsModal onClose={() => (showSettings = false)} />
{/if}

{#if showAbout}
  <AboutModal onClose={() => (showAbout = false)} />
{/if}

{#if showPalette}
  <HeadingPalette
    onGo={(pos) => revealHeading(pos)}
    onClose={() => {
      showPalette = false;
      focusEditor();
    }}
  />
{/if}

{#if closing.question}
  {@const tab = tabs.tabs.find((x) => x.uid === closing.question?.uid)}
  <Modal
    title={t('save.prompt', { name: tab?.fileName ?? '' })}
    onClose={closing.cancel}
    contentKey={closing.question.uid}
    still={keyedAnswer}
  >
    <!-- The title asks the question; the body states what is at stake. -->
    <p class="prompt">{t('save.body')}</p>

    {#snippet footer()}
      <button class="btn" onclick={closing.cancel}>{t('save.cancel')}</button>
      <button class="btn discard" onclick={(e) => answer(e, closing.discard)}>
        {t('save.dontSave')}
      </button>
      <button class="btn btn-primary" data-autofocus onclick={(e) => answer(e, closing.save)}>
        {t('save.save')}
      </button>
    {/snippet}
  </Modal>
{/if}

<style>
  .app-shell {
    position: relative;
  }

  .banners {
    flex-shrink: 0;
    max-height: 40vh;
    overflow-y: auto;
  }

  /* Throwing work away should not look like backing out. */
  .discard {
    color: var(--danger);
  }

  .prompt {
    margin: 0;
    font-size: 13px;
    color: var(--fg-ui);
  }

  /* Two panes side by side; the ratio is a share of the room, not a width.
     The row itself is in base.css — a single pane needs it just as much. */
  .app-content.split > :global(.pane:first-of-type) {
    flex: 0 0 calc(var(--split-ratio) * 100%);
  }
</style>
