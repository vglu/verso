/**
 * The open documents: which there are, where each is shown and which editor
 * shows it.
 *
 * CodeMirror instances are kept in a plain Map outside the reactive state,
 * because wrapping an EditorView in a Svelte proxy breaks it.
 *
 * What happens *to* a document — reading, editing, saving, drafts, changes on
 * disk — is `documentLifecycle.ts`. This store passes intents to it by index
 * or id, the way the chrome holds them.
 */
import { draftGet, readFile, statFile, watchPaths } from '../ipc/commands';
import { isAppError, type AppError, type DraftInfo } from '../ipc/types';
import type { EditorHandle, ScrollAnchor } from '../editor/createEditor';
import { settings } from './settings.svelte';
import { baseName, dirName, pathKey } from '../editor/pathUtil';
import {
  createDocumentLifecycle,
  unreadDocument,
  untitledDocument,
  type PaneId,
  type Tab
} from './documentLifecycle';
import { t } from './i18n';

export type { ExternalState, PaneId, Tab } from './documentLifecycle';

/**
 * Editor handles live outside reactive state on purpose (see file header).
 *
 * A `SvelteMap` — what the lint rule asks for — would put every CodeMirror
 * view behind a reactive proxy and re-run whatever read it on each edit. These
 * are imperative handles: nothing renders from them, they are looked up and
 * called. The plain Map is the point.
 */
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const handles = new Map<string, EditorHandle>();

let untitledCounter = 0;

class TabsStore {
  tabs = $state<Tab[]>([]);

  /** Whether the second pane is on screen. */
  split = $state(false);
  /**
   * The half showing a rendered page instead of an editor, if any.
   *
   * ADR-005: the preview is a page, not a second editor. One document is one
   * buffer and one editor — the reader writes on the left and looks on the
   * right, and there is never a question about which caret is the real one.
   */
  previewPane = $state<PaneId | null>(null);
  /** The pane the keyboard, the toolbar and the outline belong to. */
  focusedPane = $state<PaneId>(0);
  /**
   * What each pane is showing, by tab id rather than by index.
   *
   * Indexes shift under every close and every move; an id does not. The
   * active *index* is still what the rest of the store speaks, so it is
   * derived from this — one place where the two representations meet.
   */
  private currentIds = $state<[string | null, string | null]>([null, null]);
  /** Set while a save is in flight, so the UI can show progress. */
  saving = $state(false);
  lastError = $state<string | null>(null);

  /** Everything that changes a document goes through here. */
  private lifecycle = createDocumentLifecycle({
    documents: () => this.tabs,
    indexOfPath: (path) => this.indexOfPath(path),
    handle: (id) => handles.get(id),
    rekey: (oldId, newId) => this.rekey(oldId, newId),
    supersede: (tab) => {
      handles.delete(tab.id);
      this.close(this.tabs.indexOf(tab));
    },
    pathsChanged: () => void this.syncWatchList(),
    saving: (active) => {
      this.saving = active;
    },
    fail: (error, path) => this.reportError(error, path),
    warn: (message) => {
      this.lastError = message;
    }
  });

  /**
   * On while a quit is asking about unsaved documents; see the lifecycle.
   */
  get autosaveSuspended(): boolean {
    return this.lifecycle.autosaveSuspended;
  }

  set autosaveSuspended(on: boolean) {
    this.lifecycle.suspendAutosave(on);
  }

  get activeIndex(): number {
    const id = this.currentIds[this.focusedPane];
    return id === null ? -1 : this.tabs.findIndex((tab) => tab.id === id);
  }

  /**
   * Setting it moves the focus as well: activating a tab is how a reader says
   * which half of the window they are working in.
   */
  set activeIndex(index: number) {
    const tab = this.tabs[index];
    if (!tab) {
      this.currentIds[this.focusedPane] = null;
      return;
    }
    this.focusedPane = tab.pane;
    this.currentIds[tab.pane] = tab.id;
  }

  get active(): Tab | null {
    return this.tabs[this.activeIndex] ?? null;
  }

  get hasTabs(): boolean {
    return this.tabs.length > 0;
  }

  // ---- panes ----

  /** The tabs of one pane, each with its index in the flat list. */
  entriesIn(pane: PaneId): Array<{ tab: Tab; index: number }> {
    const out: Array<{ tab: Tab; index: number }> = [];
    this.tabs.forEach((tab, index) => {
      if (tab.pane === pane) out.push({ tab, index });
    });
    return out;
  }

  hasTabsIn(pane: PaneId): boolean {
    return this.tabs.some((tab) => tab.pane === pane);
  }

  /** The tab a pane is showing — its own, whether or not the pane has focus. */
  activeIndexIn(pane: PaneId): number {
    const id = this.currentIds[pane];
    return id === null ? -1 : this.tabs.findIndex((tab) => tab.id === id);
  }

  focusPane(pane: PaneId): void {
    if (!this.split && pane === 1) return;
    // A page cannot be typed into, so it never takes the keyboard: clicking
    // the preview must not leave the next keystroke with nowhere to go.
    if (this.previewPane === pane) return;
    this.focusedPane = pane;
  }

  /**
   * Show the document beside its own rendering, or stop.
   *
   * Turning it on splits the window and gives the right half to the page. The
   * left half keeps the document and the caret; what the reader asked for was
   * "source and preview on one screen", and the source is where the writing
   * happens.
   */
  toggleSourceAndPreview(): void {
    if (this.previewPane !== null) {
      this.previewPane = null;
      if (!this.hasTabsIn(1)) this.unsplit();
      return;
    }

    this.giveRightHalfToPage();
  }

  /**
   * The page takes the right half, so every document moves to the left one: a
   * tab left behind it would have neither a strip nor an editor, unsaved text
   * and all.
   */
  giveRightHalfToPage(): void {
    const keep = this.currentIds[this.focusedPane] ?? this.currentIds[0];
    for (const tab of this.tabs) tab.pane = 0;
    this.currentIds = [keep, null];
    this.split = true;
    this.previewPane = 1;
    this.focusedPane = 0;
  }

  /**
   * Open the second pane, or fold it back into the first.
   *
   * Opening it takes the current document across when there is another one to
   * leave behind: splitting a window to look at one file twice is not what the
   * gesture means, and a pane that opens empty next to your only document is a
   * pane you then have to fill.
   */
  toggleSplit(): void {
    if (this.split) {
      this.unsplit();
      return;
    }

    const staying = this.tabs.filter((tab) => tab.pane === 0);
    const moving =
      staying.length > 1 ? this.tabs.findIndex((t) => t.id === this.currentIds[0]) : -1;

    this.split = true;
    this.focusedPane = 1;
    this.currentIds[1] = null;
    if (moving >= 0) this.moveToPane(moving, 1);
  }

  /** Everything back into one pane, keeping whatever was in front. */
  unsplit(): void {
    this.previewPane = null;
    const keep = this.currentIds[this.focusedPane] ?? this.currentIds[0] ?? this.currentIds[1];
    for (const tab of this.tabs) tab.pane = 0;
    this.currentIds = [keep, null];
    this.split = false;
    this.focusedPane = 0;
  }

  /** Send one document to the other half of the window. */
  moveToPane(index: number, pane: PaneId): void {
    const tab = this.tabs[index];
    if (!tab || tab.pane === pane || this.previewPane === pane) return;

    const from = tab.pane;
    tab.pane = pane;
    if (pane === 1) this.split = true;
    if (this.currentIds[from] === tab.id) this.currentIds[from] = this.neighbourIn(from, index);
    this.currentIds[pane] = tab.id;
    this.focusedPane = pane;
  }

  /**
   * A document's id changes twice in its life: when a restored tab is finally
   * read, and when an untitled buffer is saved to a path. Both replace a
   * provisional id with the real one — and panes and editors are looked up
   * by id, so both have to be followed here or the pane goes blank while the
   * document is right there.
   */
  private rekey(oldId: string, newId: string): void {
    if (oldId === newId) return;
    for (const pane of [0, 1] as PaneId[]) {
      if (this.currentIds[pane] === oldId) this.currentIds[pane] = newId;
    }
    const handle = handles.get(oldId);
    if (handle) {
      handles.delete(oldId);
      handles.set(newId, handle);
    }
  }

  /** The tab a pane should fall back to once one of its own is gone. */
  private neighbourIn(pane: PaneId, hole: number): string | null {
    const entries = this.entriesIn(pane).filter((entry) => entry.index !== hole);
    if (entries.length === 0) return null;
    const after = entries.find((entry) => entry.index >= hole);
    return (after ?? entries[entries.length - 1]!).tab.id;
  }

  /**
   * A pane that has just lost its last document gives the window back.
   *
   * Only after a close: moving a document out of a pane deliberately leaves
   * an empty one, which is how a reader makes room for the next file.
   */
  private collapseEmptyPane(): void {
    if (!this.split) return;
    if (this.hasTabsIn(0) && this.hasTabsIn(1)) return;
    this.unsplit();
  }

  handleOf(id: string): EditorHandle | null {
    return handles.get(id) ?? null;
  }

  /**
   * Turn spell checking on or off, everywhere at once.
   *
   * Lives here rather than in the settings store because this is the side
   * that knows the open editors — and because a settings store that reached
   * back into the tabs would close a circle between the two.
   *
   * Applied to editors that are already open as well as ones opened later: a
   * setting that only takes effect in new tabs is a setting people report as
   * broken.
   */
  setSpellcheck(on: boolean): void {
    settings.update({ spellcheck: on });
    for (const tab of this.tabs) handles.get(tab.id)?.setSpellcheck(on);
  }

  registerHandle(id: string, handle: EditorHandle): void {
    const previous = handles.get(id);
    if (previous !== handle) previous?.destroy();
    handles.set(id, handle);
  }

  /**
   * Called when the host element unmounts. The view layer owns the editor's
   * lifetime — closing a tab removes the element, which lands here.
   */
  unregisterHandle(handle: EditorHandle): void {
    // By the handle itself, not by id: a document's id changes on Save As, and
    // may by then belong to the editor of another tab.
    for (const [id, value] of handles) {
      if (value === handle) handles.delete(id);
    }
    handle.destroy();
  }

  indexOfPath(path: string): number {
    const target = pathKey(path);
    return this.tabs.findIndex((t) => t.path && pathKey(t.path) === target);
  }

  private byId(id: string): Tab | undefined {
    return this.tabs.find((t) => t.id === id);
  }

  // ---- opening ----

  async openPath(path: string, options: { activate?: boolean } = {}): Promise<boolean> {
    const existing = this.indexOfPath(path);
    if (existing >= 0) {
      this.activate(existing);
      return true;
    }

    try {
      const opened = await readFile(path);
      const tab = await this.lifecycle.fromFile(opened, this.focusedPane);

      // Opened or restored by someone else while this read was running.
      const meanwhile = this.indexOfPath(path);
      if (meanwhile >= 0) {
        if (options.activate !== false) this.activate(meanwhile);
        return true;
      }

      this.tabs.push(tab);
      if (options.activate !== false) this.activateLast();
      settings.pushRecent(tab.path!);
      void this.syncWatchList();
      return true;
    } catch (error) {
      this.reportError(error, path);
      return false;
    }
  }

  /** A tab from a previous session; its file is read when it is first shown. */
  addRestored(path: string, cursor: number, scroll: ScrollAnchor, pane: PaneId = 0): void {
    if (this.indexOfPath(path) >= 0) return;
    this.tabs.push(unreadDocument(path, cursor, scroll, pane));
  }

  /** Read the file behind a restored tab, if it has not been read yet. */
  ensureLoaded(id: string): Promise<boolean> {
    const tab = this.byId(id);
    return tab ? this.lifecycle.ensureLoaded(tab) : Promise.resolve(false);
  }

  /** Forget a failed read, so the next time the tab is shown it tries again. */
  retryLoad(index: number): void {
    const tab = this.tabs[index];
    if (tab) this.lifecycle.retryLoad(tab);
  }

  /**
   * Put a recovered draft back on screen.
   *
   * False means it could not be done, and the offer should stay where it is.
   */
  async restoreDraft(info: DraftInfo): Promise<boolean> {
    if (this.restoring.has(info.docId)) return false;
    this.restoring.add(info.docId);
    try {
      return await this.putBack(info);
    } finally {
      this.restoring.delete(info.docId);
    }
  }

  /** Drafts being restored right now, by document id. */
  private restoring = new Set<string>();

  private async putBack(info: DraftInfo): Promise<boolean> {
    const draft = await draftGet(info.docId).catch(() => null);
    if (!draft) return false;

    // A draft with no path was a document that had never been saved. It comes
    // back as itself — same id, so it keeps its own draft.
    if (!info.path) {
      const id = this.openUntitled('', info.docId, draft.content);
      const tab = this.byId(id);
      if (tab) this.lifecycle.markUnsaved(tab);
      return true;
    }

    if (this.indexOfPath(info.path) < 0 && !(await this.openPath(info.path))) {
      const stat = await statFile(info.path).catch(() => null);
      // There, but unreadable: nothing may be put over it.
      if (stat?.exists) return false;
      this.lastError = null;
      this.addRestored(info.path, 0, { pos: 0, offset: 0 }, this.focusedPane);
      const orphan = this.tabs[this.indexOfPath(info.path)]!;
      this.lifecycle.holdOrphan(orphan, info.docId, draft.content);
      this.activate(this.indexOfPath(info.path));
      return true;
    }

    const tab = this.tabs[this.indexOfPath(info.path)];
    if (!tab || !(await this.ensureLoaded(tab.id))) return false;
    this.lifecycle.putDraftText(tab, draft.content);
    this.activate(this.tabs.indexOf(tab));
    return true;
  }

  /**
   * A new, empty document. Nothing is written to disk until the first save:
   * a file created the moment someone presses Ctrl+N would leave a trail of
   * empty files behind every time they changed their mind.
   *
   * `dirPath` is where the save dialog will open, so "new file here" in the
   * tree lands in the folder the reader pointed at.
   */
  openUntitled(dirPath = '', id?: string, content = ''): string {
    untitledCounter += 1;
    const tabId = id ?? `untitled-${untitledCounter}-${Date.now()}`;
    this.tabs.push(
      untitledDocument(
        { id: tabId, fileName: this.nextUntitledName(), dirPath, content },
        this.focusedPane
      )
    );
    this.activateLast();
    return tabId;
  }

  /** `Untitled.md`, then `Untitled 2.md`: two tabs must not share a name. */
  private nextUntitledName(): string {
    const taken = new Set(this.tabs.filter((t) => !t.path).map((t) => t.fileName));
    if (!taken.has('Untitled.md')) return 'Untitled.md';
    for (let n = 2; ; n++) {
      const name = `Untitled ${n}.md`;
      if (!taken.has(name)) return name;
    }
  }

  activate(index: number): void {
    if (index < 0 || index >= this.tabs.length) return;
    const current = this.active;
    if (current) {
      const handle = handles.get(current.id);
      if (handle) {
        this.lifecycle.remember(current, handle.getCursor().pos, handle.getScrollAnchor());
      }
      // Leaving a document counts as a focus change: this is what
      // `onFocusChange` means in the editor people know it from.
      if (settings.value.autosave === 'onFocusChange' && this.lifecycle.autosavable(current)) {
        if (this.tabs.includes(current)) void this.lifecycle.save(current);
      }
    }
    this.activeIndex = index;
  }

  activateLast(): void {
    this.activate(this.tabs.length - 1);
  }

  /** Next or previous document — within the pane being worked in. */
  activateNext(delta: number): void {
    const entries = this.entriesIn(this.focusedPane);
    if (entries.length === 0) return;
    const at = entries.findIndex((entry) => entry.tab.id === this.currentIds[this.focusedPane]);
    const next = entries[(at + delta + entries.length) % entries.length]!;
    this.activate(next.index);
  }

  // ---- editing and saving ----

  /** The editor's content moved on; `userInitiated: false` for our own rewrites. */
  setContent(id: string, content: string, userInitiated = true): void {
    const tab = this.byId(id);
    if (tab) this.lifecycle.edited(tab, content, userInitiated);
  }

  /**
   * Write every dirty document now — for `onFocusChange`, and for anything
   * else that means "the reader has stepped away".
   */
  async autosaveAll(): Promise<void> {
    if (settings.value.autosave === 'off') return;
    for (let i = 0; i < this.tabs.length; i++) {
      const tab = this.tabs[i];
      if (!tab || !this.lifecycle.autosavable(tab)) continue;
      await this.lifecycle.save(tab);
    }
  }

  async save(index = this.activeIndex, force = false): Promise<boolean> {
    const tab = this.tabs[index];
    return tab ? this.lifecycle.save(tab, force) : false;
  }

  async saveAs(index = this.activeIndex): Promise<boolean> {
    const tab = this.tabs[index];
    return tab ? this.lifecycle.saveAs(tab) : false;
  }

  /** Tabs a save-and-close is already working on. */
  private closing = new Set<string>();

  /**
   * Save one tab and then close it (or keep it, on the way out of the app).
   *
   * Found by uid at every step: other tabs open and close while the file is
   * being written. A second request for the same tab does nothing.
   */
  async saveAndClose(uid: string, { keep = false }: { keep?: boolean } = {}): Promise<boolean> {
    const tab = this.tabs.find((x) => x.uid === uid);
    if (!tab || this.closing.has(uid)) return false;

    this.closing.add(uid);
    try {
      if (!(await this.save(this.tabs.indexOf(tab)))) return false;
      // Typed into while it was being written: still unsaved, so still open.
      if (tab.dirty) return false;
      const now = this.tabs.indexOf(tab);
      if (!keep && now >= 0) this.close(now);
      return true;
    } finally {
      this.closing.delete(uid);
    }
  }

  // ---- closing ----

  /** Removes the tab. Callers handle the "unsaved changes" prompt first. */
  close(index: number, { discardDraft = true }: { discardDraft?: boolean } = {}): void {
    const tab = this.tabs[index];
    if (!tab) return;

    this.lifecycle.closing(tab, discardDraft);

    // Whichever panes were showing it need something else to show, and they
    // look for it among their own tabs — closing a file on the left must not
    // reach across and change what is on the right.
    const orphaned = ([0, 1] as PaneId[]).filter((pane) => this.currentIds[pane] === tab.id);

    // The editor instance is torn down by the host element unmounting.
    this.tabs.splice(index, 1);
    for (const pane of orphaned) this.currentIds[pane] = this.neighbourIn(pane, index);
    this.collapseEmptyPane();
    void this.syncWatchList();
  }

  /**
   * Close several tabs at once.
   *
   * Right to left: closing shifts every index after it, and walking backwards
   * is the only order in which the indexes the caller worked out stay true.
   * Tabs with unsaved changes are left alone and returned, so the caller can
   * ask about them one at a time rather than deciding on the reader's behalf.
   */
  closeMany(indexes: number[]): string[] {
    // By uid: every later close renumbers the tabs still waiting to be asked.
    const dirty: string[] = [];
    for (const index of [...indexes].sort((a, b) => b - a)) {
      const tab = this.tabs[index];
      if (!tab) continue;
      if (tab.dirty) {
        dirty.push(tab.uid);
        continue;
      }
      this.close(index);
    }
    return dirty;
  }

  /** Indexes of every tab except one — "close the others". */
  othersThan(index: number): number[] {
    return this.tabs.map((_, i) => i).filter((i) => i !== index);
  }

  /** Indexes to the right of one — "close those to the right". */
  rightOf(index: number): number[] {
    return this.tabs.map((_, i) => i).filter((i) => i > index);
  }

  // ---- external changes ----

  async reloadFromDisk(index: number): Promise<void> {
    const tab = this.tabs[index];
    if (tab) await this.lifecycle.reload(tab);
  }

  /** Called for every `fs:changed` event. */
  async onExternalChange(path: string, kind: 'modified' | 'removed' | 'renamed'): Promise<void> {
    const tab = this.tabs[this.indexOfPath(path)];
    if (tab) await this.lifecycle.externalChange(tab, kind);
  }

  /** Re-check every open file — cheap safety net when the window regains focus. */
  async recheckAll(): Promise<void> {
    // Side by side: a file on a slow drive keeps nobody else waiting.
    await Promise.all(this.tabs.map((tab) => this.lifecycle.recheck(tab)));
  }

  /** Drop recovered text and go back to what the file on disk holds. */
  discardRecovered(index: number): void {
    const tab = this.tabs[index];
    if (tab) this.lifecycle.discardRecovered(tab);
  }

  /** Keep the recovered text; it becomes an ordinary unsaved change. */
  acceptRecovered(index: number): void {
    const tab = this.tabs[index];
    if (tab) this.lifecycle.acceptRecovered(tab);
  }

  /** "Keep my version" of a document whose file changed. */
  async keepMine(index: number): Promise<void> {
    const tab = this.tabs[index];
    if (tab) await this.lifecycle.keepMine(tab);
  }

  /**
   * Paths to watch besides the open files — the folder the tree is showing.
   *
   * Kept here rather than passed in at each call: every `syncWatchList()` from
   * opening, closing or saving replaces the whole list, so a root supplied
   * once at startup was dropped the first time a tab changed. The tree then
   * stopped noticing files appearing and disappearing, for the rest of the
   * session, silently.
   */
  private watchExtras: string[] = [];

  setWatchExtras(paths: string[]): void {
    this.watchExtras = paths.filter(Boolean);
    void this.syncWatchList();
  }

  /** Tell the backend which paths to observe (open files + their folders). */
  async syncWatchList(extra: string[] = []): Promise<void> {
    const paths = this.tabs
      .map((t) => t.path)
      .filter((p): p is string => Boolean(p))
      .concat(this.watchExtras, extra);
    await watchPaths([...new Set(paths)]).catch((e) => console.warn('watch failed', e));
  }

  /** Flush pending drafts — called before the window closes. */
  async flushDrafts(): Promise<void> {
    await this.lifecycle.flushDrafts();
  }

  /** Delete the drafts of documents the reader chose not to save on quit. */
  async discardDrafts(uids: ReadonlySet<string>): Promise<void> {
    for (const tab of this.tabs) {
      if (uids.has(tab.uid)) await this.lifecycle.discardDraft(tab);
    }
  }

  private reportError(error: unknown, path: string | null): void {
    const message = describeError(error, path);
    this.lastError = message;
    console.error('[verso]', message, error);
  }
}

function describeError(error: unknown, path: string | null): string {
  if (!isAppError(error)) return String(error);
  const e = error as AppError;
  switch (e.kind) {
    case 'NotFound':
      return `File not found: ${e.path}`;
    case 'PermissionDenied':
      return `Permission denied: ${e.path}`;
    case 'IsBinary':
      return `Not a text file: ${e.path}`;
    case 'EncodingLoss':
      // Naming the character matters: it is usually one pasted symbol, and
      // knowing which one is the difference between "save as UTF-8" and
      // hunting through the document.
      return t('error.encodingLoss', { character: e.character, encoding: e.encoding });
    case 'UnsupportedEncoding':
      return `Unsupported encoding (${e.detected}): ${e.path}`;
    case 'ExternalModified':
      return `File changed on disk: ${e.path}`;
    default:
      return e.message || `Failed to open ${path ?? 'file'}`;
  }
}

export const tabs = new TabsStore();
export { baseName, dirName };
