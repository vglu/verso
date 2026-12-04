/**
 * The life of an open document: unread, loaded, edited, saving, closed.
 *
 * Everything that changes what a document *is* happens here — whether it has
 * been read, whether its text has reached the disk, what happened to the file
 * behind it, whether recovered text is waiting for an answer. These facts are
 * only safe in combination (an unread tab must never be written, a recovered
 * one never autosaved), so there is one place that combines them.
 *
 * Callers state an intent — typed, save, reload, keep mine — and read the
 * result. `Tab` is read-only for them, so that is checked by the compiler and
 * not by care.
 *
 * What is *not* here: which documents are open, in which half of the window,
 * and which editor shows them. The lifecycle reaches those through
 * `DocumentHost`.
 *
 * Contract: docs/design/DATA-SAFETY.md.
 */
import {
  draftDelete,
  draftGet,
  draftSave,
  draftsList,
  readFile,
  saveFile,
  statFile
} from '../ipc/commands';
import {
  isAppError,
  type DraftInfo,
  type Encoding,
  type Eol,
  type FileMeta,
  type OpenedFile
} from '../ipc/types';
import { pickSaveTarget } from '../ipc/dialogs';
import type { EditorHandle, ScrollAnchor } from '../editor/createEditor';
import { settings } from './settings.svelte';
import { baseName, dirName, pathKey } from '../editor/pathUtil';
import { createDraftQueue } from './draftQueue';
import { t } from './i18n';

export type ExternalState = 'none' | 'modified' | 'removed';

/**
 * Which half of the window a document is in.
 *
 * There is one list of open documents, not two: everything that acts on a
 * document — saving, watching, drafts, reloading — is indifferent to where it
 * is being shown, and splitting that list in two would have meant splitting
 * all of it. A pane is a property of a tab, and the second pane exists only
 * while `split` is true.
 */
export type PaneId = 0 | 1;

/** The record as this module writes it. */
interface DocumentState {
  /**
   * The tab's own identity, for as long as it is on screen.
   *
   * `id` is the *document's* identity and changes when a restored tab is read
   * and on Save As. Anything that has to find the same tab after an await —
   * the editor host, the unsaved-changes dialog — uses this instead.
   */
  uid: string;
  id: string;
  path: string | null;
  fileName: string;
  dirPath: string;
  content: string;
  baseMtimeMs: number | null;
  encoding: Encoding;
  eol: Eol;
  mixedEol: boolean;
  trailingNewline: boolean;
  dirty: boolean;
  /**
   * Whether the file behind this tab has actually been read.
   *
   * A restored session is a list of paths, not a list of documents: reading
   * all of them before the window settles costs an IPC round trip, an encoding
   * pass and a per-line ending scan each, for documents nobody has looked at
   * yet. A tab is read the first time it is shown.
   */
  loaded: boolean;
  /**
   * The read was tried and failed. The tab holds no document, so it is never
   * written: an empty buffer saved over the file would be the whole file lost.
   */
  loadError: boolean;
  readonly: boolean;
  readonlyReason: string | null;
  external: ExternalState;
  /** Marked unsaved only because its file disappeared; nobody typed. */
  cleanBeforeRemoval?: boolean;
  /** Set when the buffer came from a recovered draft rather than the file. */
  recovered: { savedAtMs: number; onDisk: string; onDiskMtimeMs: number } | null;
  cursor: number;
  /** Where the reader was, as a place in the text rather than a pixel count. */
  scroll: ScrollAnchor;
  pane: PaneId;
}

/**
 * An open document as everything outside this module sees it: facts to read.
 * The pane is the one exception — where a tab is shown is the layout's
 * business, not the document's.
 */
export type Tab = Readonly<Omit<DocumentState, 'pane'>> & { pane: PaneId };

/** What the lifecycle needs from whoever holds the open documents. */
export interface DocumentHost {
  documents(): Tab[];
  indexOfPath(path: string): number;
  handle(id: string): EditorHandle | undefined;
  /** A document got its real id: panes and its editor must follow it. */
  rekey(oldId: string, newId: string): void;
  /** Close a clean tab whose file another document has just overwritten. */
  supersede(tab: Tab): void;
  /** The set of open paths changed. */
  pathsChanged(): void;
  /** A write started or the last one finished. */
  saving(active: boolean): void;
  /** Something failed; `path` is what it failed on. */
  fail(error: unknown, path: string | null): void;
  /** Something to tell the reader that is not a thrown error. */
  warn(message: string): void;
}

let uidCounter = 0;
let unreadCounter = 0;
const nextUid = (): string => `tab-${++uidCounter}`;

function fromMeta(meta: FileMeta, content: string, pane: PaneId): DocumentState {
  return {
    uid: nextUid(),
    id: meta.docId,
    path: meta.path,
    fileName: meta.fileName,
    dirPath: meta.dirPath,
    content,
    baseMtimeMs: meta.mtimeMs,
    encoding: meta.encoding,
    eol: meta.eol,
    mixedEol: meta.mixedEol,
    trailingNewline: meta.trailingNewline,
    dirty: false,
    loaded: true,
    loadError: false,
    readonly: meta.readonly,
    readonlyReason: meta.readonly ? 'permissions' : null,
    external: 'none',
    recovered: null,
    cursor: 0,
    scroll: { pos: 0, offset: 0 },
    pane
  };
}

/** A document with no file behind it and nothing read from one. */
function blank(pane: PaneId): Omit<DocumentState, 'id' | 'path' | 'fileName' | 'dirPath'> {
  return {
    uid: nextUid(),
    content: '',
    baseMtimeMs: null,
    encoding: 'utf-8',
    eol: 'lf',
    mixedEol: false,
    trailingNewline: true,
    dirty: false,
    loaded: true,
    loadError: false,
    readonly: false,
    readonlyReason: null,
    external: 'none',
    recovered: null,
    cursor: 0,
    scroll: { pos: 0, offset: 0 },
    pane
  };
}

/** A new, empty document: nothing on disk until its first save. */
export function untitledDocument(
  init: { id: string; fileName: string; dirPath: string; content: string },
  pane: PaneId
): Tab {
  return { ...blank(pane), ...init, path: null };
}

/**
 * A tab from a previous session: its path, and nothing else yet.
 *
 * The file is read when the tab is first shown. Restoring twelve documents
 * eagerly meant twelve IPC round trips, twelve encoding passes and twelve
 * per-line ending scans before the window was usable — all for documents
 * behind tabs nobody had chosen.
 */
export function unreadDocument(
  path: string,
  cursor: number,
  scroll: ScrollAnchor,
  pane: PaneId
): Tab {
  unreadCounter += 1;
  return {
    ...blank(pane),
    // Provisional, and deliberately opaque: the real document id comes from
    // the file when it is read. It must not be built out of the path —
    // document ids end up in draft file names, and a path in one is a path
    // in a file name. Nothing is keyed by this until the file is read: a tab
    // with no content has no editor, and so no handle to move.
    id: `unread-${unreadCounter}`,
    path,
    fileName: baseName(path),
    dirPath: dirName(path),
    loaded: false,
    cursor,
    scroll
  };
}

export function createDocumentLifecycle(host: DocumentHost) {
  /** The open documents, writable: only this module sees them that way. */
  const documents = (): DocumentState[] => host.documents();
  const isOpen = (doc: Tab): boolean => host.documents().includes(doc);

  /**
   * On while a quit is asking about unsaved documents: "Don't save" must not
   * be answered by an autosave while the next question is on screen.
   */
  let autosaveSuspended = false;
  /** Tabs whose autosave came due meanwhile, by uid. */
  const deferredAutosaves = new Set<string>();

  /** Draft writes and their debounce; the rules are in draftQueue.ts. */
  const drafts = createDraftQueue({
    snapshot: (id) => {
      const doc = documents().find((d) => d.id === id);
      if (!doc) return null;
      return {
        path: doc.path,
        baseMtimeMs: doc.baseMtimeMs,
        content: doc.content,
        dirty: doc.dirty
      };
    },
    write: draftSave,
    delay: () => settings.value.autosaveDraftMs,
    onError: () => host.warn(t('error.draft'))
  });

  /** mtimes we produced ourselves — used to ignore our own watch events. */
  const selfWrites = new Map<string, number>();
  const isOwnWrite = (path: string, mtimeMs: number): boolean => {
    const mine = selfWrites.get(pathKey(path));
    // The very time our write left, not merely close to it: another program
    // saving a moment after we did is exactly what must be noticed.
    return mine !== undefined && mtimeMs === mine;
  };

  // ---- reading ----

  /**
   * A draft newer than the file means the app died with unsaved text in it.
   *
   * Shared by opening a file and by loading a restored tab, because both are
   * the moment a document's text first comes into memory — and that is the
   * moment the draft has to be noticed, or it is silently overwritten later.
   */
  async function applyDraft(doc: DocumentState, onDisk: string, mtimeMs: number): Promise<void> {
    const draft = await draftGet(doc.id).catch(() => null);
    if (!draft || draft.content === onDisk) return;

    // Typed on another version of the file — a pull, a sync client, another
    // editor came after. The typing is still offered, but saving it is measured
    // against the version it was typed on, which raises the conflict. Judged by
    // that version and not by when the draft was written: drafts are re-written.
    if (typeof draft.baseMtimeMs === 'number' && draft.baseMtimeMs !== mtimeMs) {
      doc.baseMtimeMs = draft.baseMtimeMs;
    }

    doc.content = draft.content;
    doc.dirty = true;
    // Say so. Opening a file and being handed different text without a word is
    // the one thing an editor must never do, however well meant.
    doc.recovered = { savedAtMs: draft.savedAtMs, onDisk, onDiskMtimeMs: mtimeMs };
    // Re-persist it right away. Recovered text is still unsaved text, and until
    // it is written again it exists only in memory — a second crash, or a
    // cleanup pass that judges the draft stale, would take it for good.
    drafts.schedule(doc.id);
  }

  /** A file just read, with any draft of it already in it. Not yet in a list. */
  async function fromFile(opened: OpenedFile, pane: PaneId): Promise<Tab> {
    const doc = fromMeta(opened.meta, opened.content, pane);
    await applyDraft(doc, opened.content, opened.meta.mtimeMs);
    return doc;
  }

  /** Reads in flight, by tab uid. */
  const loading = new Map<string, Promise<boolean>>();

  /**
   * Read the file behind a restored tab, if it has not been read yet.
   *
   * Returns false when the file could not be read — the tab stays, marked as
   * unreadable, rather than vanishing without explanation. Concurrent callers
   * share one read.
   */
  function ensureLoaded(doc: Tab): Promise<boolean> {
    if (doc.loaded || !doc.path) return Promise.resolve(true);
    if (doc.loadError) return Promise.resolve(false);

    let pending = loading.get(doc.uid);
    if (!pending) {
      pending = load(doc, doc.path).finally(() => loading.delete(doc.uid));
      loading.set(doc.uid, pending);
    }
    return pending;
  }

  async function load(doc: DocumentState, path: string): Promise<boolean> {
    try {
      const opened = await readFile(path);
      const { uid, cursor, scroll, id: provisionalId } = doc;

      // Finished off to one side: `loaded` builds the editor, and it must be
      // built with the recovered text, not with what that text replaces.
      const next = { ...fromMeta(opened.meta, opened.content, doc.pane), uid, cursor, scroll };
      await applyDraft(next, opened.content, opened.meta.mtimeMs);
      Object.assign(doc, next, { pane: doc.pane });
      host.rekey(provisionalId, doc.id);

      host.pathsChanged();
      return true;
    } catch (error) {
      const gone = isAppError(error) && error.kind === 'NotFound';
      if (gone && (await loadFromDraft(doc, path))) return true;
      doc.loadError = true; // do not retry on every render
      host.fail(error, path);
      return false;
    }
  }

  /** The file is gone, and a draft of it is the only copy left. */
  async function loadFromDraft(doc: DocumentState, path: string): Promise<boolean> {
    const all = await draftsList().catch(() => [] as DraftInfo[]);
    const info = all.find((d) => d.path && pathKey(d.path) === pathKey(path));
    const draft = info ? await draftGet(info.docId).catch(() => null) : null;
    if (!info || !draft) return false;

    holdOrphan(doc, info.docId, draft.content);
    return true;
  }

  /**
   * A document that now exists only here: unsaved, with no file behind it,
   * under the id its draft was written with.
   */
  function holdOrphan(doc: DocumentState, draftId: string, content: string): void {
    const previousId = doc.id;
    doc.id = draftId;
    host.rekey(previousId, draftId);
    doc.content = content;
    doc.loaded = true;
    doc.loadError = false;
    doc.dirty = true;
    doc.external = 'removed';
    doc.baseMtimeMs = null;
    drafts.schedule(doc.id);
  }

  /** Forget a failed read, so the next time the tab is shown it tries again. */
  function retryLoad(doc: DocumentState): void {
    doc.loadError = false;
  }

  // ---- editing ----

  /**
   * Mirror the editor's content into the document. `userInitiated: false` is
   * used when the app itself rewrote the buffer (a reload from disk) — that
   * must not mark it as having unsaved changes.
   */
  function edited(doc: DocumentState, content: string, userInitiated: boolean): void {
    doc.content = content;
    if (!userInitiated) return;
    doc.cleanBeforeRemoval = false;
    doc.dirty = true;
    drafts.schedule(doc.id);
    scheduleAutosave(doc);
  }

  /** Text that exists nowhere but in a recovered draft of a never-saved file. */
  function markUnsaved(doc: DocumentState): void {
    doc.dirty = true;
  }

  /** Put the text of a draft over an open document, editor included. */
  function putDraftText(doc: DocumentState, content: string): void {
    doc.content = content;
    doc.dirty = true;
    host.handle(doc.id)?.setContent(content);
    drafts.schedule(doc.id);
  }

  /** Where the reader is, noted as they leave the document. */
  function remember(doc: DocumentState, cursor: number, scroll: ScrollAnchor): void {
    doc.cursor = cursor;
    doc.scroll = scroll;
  }

  // ---- autosave ----

  /**
   * The timer is per tab and restarts on every keystroke, so a document is
   * written once the typing stops rather than in the middle of a word. A file
   * that has never been saved is left alone: `save` would open a dialog, and a
   * dialog nobody asked for is not an autosave.
   *
   * Drafts are unaffected either way — they are the crash net, and they are
   * always on. This is about the file itself.
   */
  const autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleAutosave(doc: DocumentState): void {
    if (settings.value.autosave !== 'afterDelay' || !doc.path || doc.readonly) return;

    const existing = autosaveTimers.get(doc.id);
    if (existing) clearTimeout(existing);

    const delay = Math.max(200, settings.value.autosaveDelayMs);
    autosaveTimers.set(
      doc.id,
      setTimeout(() => {
        autosaveTimers.delete(doc.id);
        const current = documents().find((x) => x.id === doc.id);
        if (!current) return;
        if (autosaveSuspended) deferredAutosaves.add(current.uid);
        if (!autosavable(current)) return;
        void save(current);
      }, delay)
    );
  }

  /**
   * Whether autosave may write this document.
   *
   * Not while a question is on screen — a conflict, a recovered draft — because
   * writing would answer it for the reader. And never a file that is not there:
   * deleting it was somebody's decision.
   */
  function autosavable(doc: Tab): boolean {
    return (
      !autosaveSuspended &&
      doc.dirty &&
      doc.loaded &&
      doc.path !== null &&
      !doc.readonly &&
      doc.external === 'none' &&
      !doc.recovered &&
      doc.baseMtimeMs !== null
    );
  }

  /** Resuming gives back the autosaves that came due while suspended. */
  function suspendAutosave(on: boolean): void {
    autosaveSuspended = on;
    if (on) return;
    for (const doc of documents()) {
      if (deferredAutosaves.has(doc.uid) && doc.dirty) scheduleAutosave(doc);
    }
    deferredAutosaves.clear();
  }

  // ---- saving ----

  /** The write in flight for each tab, by uid. */
  const writes = new Map<string, Promise<boolean>>();

  /** One write at a time per document: the next starts from the last's mtime. */
  function serially(uid: string, job: () => Promise<boolean>): Promise<boolean> {
    const previous = writes.get(uid);
    const next = previous ? previous.then(job, job) : job();
    writes.set(uid, next);
    host.saving(true);
    const settle = (): void => {
      if (writes.get(uid) === next) writes.delete(uid);
      host.saving(writes.size > 0);
    };
    void next.then(settle, settle);
    return next;
  }

  async function save(doc: Tab, force = false): Promise<boolean> {
    // A tab that has not been read holds no document to write.
    if (!doc.loaded && !(await ensureLoaded(doc))) return false;
    if (doc.readonly && doc.readonlyReason !== null) return saveAs(doc);
    if (!doc.path) return saveAs(doc);

    return serially(doc.uid, () => write(doc, force));
  }

  async function write(doc: DocumentState, force: boolean): Promise<boolean> {
    // Closed while waiting its turn: the reader has already decided about it.
    if (!isOpen(doc) || !doc.path) return false;

    const path = doc.path;
    // No base means there was no file to measure against. One that is there
    // now appeared since, and overwriting it is the reader's decision.
    if (!force && doc.baseMtimeMs === null) {
      const stat = await statFile(path).catch(() => null);
      if (stat?.exists) {
        doc.external = 'modified';
        return false;
      }
    }
    const sent = doc.content;
    try {
      const result = await saveFile(path, sent, force ? null : doc.baseMtimeMs, {
        encoding: doc.encoding,
        eol: doc.eol,
        trailingNewline: doc.trailingNewline
      });

      doc.baseMtimeMs = result.mtimeMs;
      doc.external = 'none';
      doc.recovered = null; // the draft is now the file
      selfWrites.set(pathKey(path), result.mtimeMs);
      await settleAfterWrite(doc, sent, doc.id);
      return true;
    } catch (error) {
      if (isAppError(error) && error.kind === 'ExternalModified') {
        doc.external = 'modified';
        return false;
      }
      host.fail(error, path);
      return false;
    }
  }

  /**
   * The file now holds `sent`. The document is clean only if it still does too
   * — whatever was typed while the write was running is unsaved text, and keeps
   * its draft.
   */
  async function settleAfterWrite(
    doc: DocumentState,
    sent: string,
    draftId: string
  ): Promise<void> {
    drafts.cancel(draftId);
    if (doc.content === sent) {
      doc.dirty = false;
      await draftDelete(draftId).catch(() => undefined);
      return;
    }
    doc.dirty = true;
    if (draftId !== doc.id) await draftDelete(draftId).catch(() => undefined);
    drafts.schedule(doc.id);
    scheduleAutosave(doc);
  }

  async function saveAs(doc: Tab): Promise<boolean> {
    if (!isOpen(doc)) return false;
    if (!doc.loaded && !(await ensureLoaded(doc))) return false;

    const target = await pickSaveTarget(doc.fileName, doc.dirPath || null);
    if (!target) return false;

    // One file is one buffer (ADR-005). Writing over a file that is open with
    // unsaved text would leave two, and lose one of them.
    const clash = (): DocumentState | undefined => {
      const other = documents()[host.indexOfPath(target)];
      return other === doc ? undefined : other;
    };
    if (clash()?.dirty) {
      host.warn(t('save.targetOpen', { name: baseName(target) }));
      return false;
    }

    const state: DocumentState = doc;
    return serially(doc.uid, async () => {
      if (!isOpen(state)) return false;
      const sent = state.content;
      try {
        const result = await saveFile(target, sent, null, {
          encoding: state.encoding,
          eol: state.eol,
          trailingNewline: state.trailingNewline
        });
        // Re-read so the tab picks up the canonical path and fresh identity.
        const opened = await readFile(target);

        const other = clash();
        // Typed in while we were writing: that text stays where it is, and
        // this tab stays the document it was.
        if (other?.dirty) {
          other.external = 'modified';
          host.warn(t('save.targetOpen', { name: baseName(target) }));
          return false;
        }
        if (other) host.supersede(other);

        const oldId = state.id;
        const { uid, cursor, scroll, pane, content } = state;
        Object.assign(state, fromMeta(opened.meta, content, pane), { uid, cursor, scroll });
        state.baseMtimeMs = result.mtimeMs;
        host.rekey(oldId, state.id);
        host.handle(state.id)?.setLocation(state.dirPath, state.fileName, state.readonly);

        await settleAfterWrite(state, sent, oldId);
        settings.pushRecent(state.path!);
        host.pathsChanged();
        return true;
      } catch (error) {
        host.fail(error, target);
        return false;
      }
    });
  }

  // ---- closing ----

  /** The tab is about to leave the list. */
  function closing(doc: Tab, discardDraft: boolean): void {
    drafts.cancel(doc.id);
    // A tab whose file was never read has no draft of its own, and its id is
    // provisional. Any draft on disk belongs to text the reader has not seen,
    // so it stays and is offered at the next launch.
    if (discardDraft && doc.loaded) void draftDelete(doc.id).catch(() => undefined);
  }

  /** Delete the draft of a document that stays open — "Don't save" on quit. */
  async function discardDraft(doc: Tab): Promise<void> {
    await draftDelete(doc.id).catch(() => undefined);
  }

  // ---- external changes ----

  /** `automatic`: nobody asked for it, so it never replaces fresh typing. */
  async function reload(doc: DocumentState, automatic = false): Promise<void> {
    if (!doc.path) return;
    // Nothing to reload into: the file has not been read yet, and it will be
    // read fresh the moment this tab is opened.
    // Closed while the file was being looked at: there is nothing left to fill.
    if (!doc.loaded || !isOpen(doc)) return;
    const before = doc.content;
    try {
      const opened = await readFile(doc.path);
      // Typed (or typed and saved) while the file was being read: what was
      // read is older news than the reader's own text.
      if (automatic && doc.content !== before) {
        if (doc.dirty) doc.external = 'modified';
        return;
      }
      const handle = host.handle(doc.id);
      const cursor = handle?.getCursor().pos ?? 0;
      // A file changing on disk is not a reason to lose the reader's place.
      const scroll = handle?.getScrollAnchor() ?? doc.scroll;

      doc.content = opened.content;
      doc.baseMtimeMs = opened.meta.mtimeMs;
      doc.encoding = opened.meta.encoding;
      doc.eol = opened.meta.eol;
      doc.trailingNewline = opened.meta.trailingNewline;
      doc.dirty = false;
      doc.external = 'none';
      doc.recovered = null;

      handle?.setContent(opened.content);
      handle?.setCursor(Math.min(cursor, opened.content.length));
      handle?.setScrollAnchor({
        pos: Math.min(scroll.pos, opened.content.length),
        offset: scroll.offset
      });
      drafts.cancel(doc.id);
      await draftDelete(doc.id).catch(() => undefined);
    } catch (error) {
      host.fail(error, doc.path);
    }
  }

  /** A watch event for the file behind this document. */
  async function externalChange(
    doc: DocumentState,
    kind: 'modified' | 'removed' | 'renamed'
  ): Promise<void> {
    // An unread tab has nothing to conflict with; it takes the file as it
    // finds it when someone opens it.
    if (!doc.loaded) return;

    if (kind === 'removed' || kind === 'renamed') {
      // Confirm before alarming the user: a rename-based save looks like a
      // delete for a moment, and the file is usually right back.
      const stat = await statFile(doc.path!).catch(() => null);
      if (stat?.exists) return;
      markRemoved(doc);
      return;
    }

    const stat = await statFile(doc.path!).catch(() => null);
    if (!stat?.exists) return;

    // Back again, perhaps with an older date than the one we knew.
    if (doc.external === 'removed') {
      if (doc.cleanBeforeRemoval) return takeBack(doc);
      doc.external = 'none';
    }

    // Ignore the event our own save just produced.
    if (isOwnWrite(doc.path!, stat.mtimeMs)) return;
    if (doc.baseMtimeMs !== null && stat.mtimeMs <= doc.baseMtimeMs) return;

    if (doc.dirty) {
      doc.external = 'modified';
    } else {
      await reload(doc, true);
    }
  }

  /**
   * The file is gone, so the text on screen is all there is: it is unsaved,
   * it gets a draft, and closing the tab asks first.
   */
  function markRemoved(doc: DocumentState): void {
    if (doc.external !== 'removed') doc.cleanBeforeRemoval = !doc.dirty;
    doc.external = 'removed';
    doc.dirty = true;
    drafts.schedule(doc.id);
  }

  /** A file that came back under a tab nobody had typed in. */
  async function takeBack(doc: DocumentState): Promise<void> {
    doc.cleanBeforeRemoval = false;
    await reload(doc, true);
  }

  /** Compare one document with its file, with no watch event to go on. */
  async function recheck(doc: DocumentState): Promise<void> {
    if (!doc.path || !doc.loaded || doc.external === 'modified') return;
    const stat = await statFile(doc.path).catch(() => null);
    if (!stat) return;
    if (!stat.exists) {
      markRemoved(doc);
      return;
    }
    if (doc.external === 'removed') {
      if (doc.cleanBeforeRemoval) await takeBack(doc);
      // Typed in meanwhile: which version wins is the reader's to say.
      else doc.external = 'modified';
      return;
    }
    // With no base there was no file: any that is there now is news.
    if (doc.baseMtimeMs === null || stat.mtimeMs > doc.baseMtimeMs) {
      if (isOwnWrite(doc.path, stat.mtimeMs)) return;
      if (doc.dirty) doc.external = 'modified';
      else await reload(doc, true);
    }
  }

  // ---- answers to the questions a document can put ----

  /** Drop recovered text and go back to what the file on disk holds. */
  function discardRecovered(doc: DocumentState): void {
    if (!doc.recovered) return;

    const { onDisk, onDiskMtimeMs } = doc.recovered;
    doc.recovered = null;
    doc.baseMtimeMs = onDiskMtimeMs;
    doc.external = 'none';
    doc.content = onDisk;
    doc.dirty = false;
    host.handle(doc.id)?.setContent(onDisk);
    drafts.cancel(doc.id);
    void draftDelete(doc.id).catch(() => undefined);
  }

  /** Keep the recovered text; it becomes an ordinary unsaved change. */
  function acceptRecovered(doc: DocumentState): void {
    doc.recovered = null;
  }

  /**
   * "Keep my version": acknowledge what is on disk and carry on from here.
   *
   * The guard is re-armed against the current state of the file rather than
   * switched off. Disabling it left the tab permanently unguarded, so a
   * *later*, unrelated change by another program would be overwritten without
   * a word.
   */
  async function keepMine(doc: DocumentState): Promise<void> {
    doc.external = 'none';

    if (!doc.path) {
      doc.baseMtimeMs = null;
      return;
    }
    const stat = await statFile(doc.path).catch(() => null);
    doc.baseMtimeMs = stat?.exists ? stat.mtimeMs : null;
  }

  return {
    fromFile,
    ensureLoaded,
    retryLoad,
    holdOrphan,
    edited,
    markUnsaved,
    putDraftText,
    remember,
    autosavable,
    suspendAutosave,
    get autosaveSuspended(): boolean {
      return autosaveSuspended;
    },
    save,
    saveAs,
    closing,
    discardDraft,
    reload,
    externalChange,
    recheck,
    discardRecovered,
    acceptRecovered,
    keepMine,
    /** Write every queued draft now — called before the window closes. */
    flushDrafts: (): Promise<void> => drafts.flush()
  };
}
