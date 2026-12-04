/**
 * Closing documents and leaving the application: which question is on screen,
 * what each answer does, and what is asked next.
 *
 * Three ways in — one tab, a set of tabs, the window — and one rule for all
 * of them: nothing unsaved goes away without having been asked about. The
 * component only draws `question` and passes the answer back.
 */
import { tabs } from './tabs.svelte';
import { settings } from './settings.svelte';
import { flushSession } from './session';

export interface CloseQuestion {
  /** By uid: indexes move under every close while the question is open. */
  uid: string;
  quitting: boolean;
  /** Part of a "close others" sweep: ask about the next one afterwards. */
  sweeping?: boolean;
}

/** The window, as far as leaving it is concerned. */
export interface ClosableWindow {
  destroy(): Promise<void>;
  close(): Promise<void>;
}

export interface CloseFlowOptions {
  /** Looked up when it is time to leave, not before. */
  window: () => ClosableWindow;
  /** Tabs or their contents changed; the chrome should refresh. */
  changed: () => void;
}

export function createCloseFlow(options: CloseFlowOptions) {
  let question = $state<CloseQuestion | null>(null);
  /** Documents a "close others" sweep still has to ask about, by uid. */
  let sweep: string[] = [];
  /** Set once we are on the way out, so the window request goes through. */
  let leaving = false;
  /**
   * Tabs answered "Don't save" during a quit. Nothing happens to them until
   * every question is answered: cancelling the quit must leave them intact,
   * and they stay in the session.
   */
  // Nothing renders from it: it is read when the next question is chosen.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const discarding = new Set<string>();

  /** The next unsaved document nobody has been asked about yet. */
  const nextUnsaved = () => tabs.tabs.find((tab) => tab.dirty && !discarding.has(tab.uid));

  function askAboutNextSweep(): void {
    while (sweep.length > 0) {
      const uid = sweep.shift()!;
      if (tabs.tabs.some((tab) => tab.uid === uid)) {
        question = { uid, quitting: false, sweeping: true };
        return;
      }
    }
  }

  function finish(answered: CloseQuestion): void {
    question = null;
    options.changed();

    if (answered.sweeping) {
      askAboutNextSweep();
      return;
    }
    if (!answered.quitting) return;

    // Quitting asks about every unsaved document, not just the first one.
    const next = nextUnsaved();
    if (next) {
      question = { uid: next.uid, quitting: true };
      return;
    }
    void quitNow();
  }

  /**
   * Persist everything, then close for real.
   *
   * The close handler always cancels the OS request so drafts and the session
   * are written first, which means this function is the only way out — if it
   * failed silently the window would refuse to close, so every step is
   * guarded and there is a fallback path.
   */
  async function quitNow(): Promise<void> {
    leaving = true;
    try {
      await tabs.flushDrafts();
      await tabs.discardDrafts(discarding);
      await settings.flush();
      await flushSession();
    } catch (error) {
      console.error('failed to persist state before closing', error);
    }

    const window = options.window();
    try {
      await window.destroy();
    } catch (error) {
      console.error('destroy failed, falling back to close', error);
      await window.close().catch(() => undefined);
    }
  }

  return {
    /** The question on screen, if there is one. */
    get question(): CloseQuestion | null {
      return question;
    },

    /** Close one tab, asking first if it holds unsaved changes. */
    close(index: number): void {
      const tab = tabs.tabs[index];
      if (!tab) return;
      if (tab.dirty) {
        question = { uid: tab.uid, quitting: false };
        return;
      }
      tabs.close(index);
      options.changed();
    },

    /**
     * Close a set of tabs, asking about each one that has unsaved changes.
     *
     * Taken by id and remembered by uid, never by index: closing one tab
     * renumbers the rest, and an index taken before the first close points at
     * a different document by the time the reader answers the second question.
     */
    closeMany(ids: string[]): void {
      const indexes = ids
        .map((id) => tabs.tabs.findIndex((tab) => tab.id === id))
        .filter((index) => index >= 0);

      sweep = tabs.closeMany(indexes);

      options.changed();
      askAboutNextSweep();
    },

    /** "Save". */
    async save(): Promise<void> {
      const asked = question;
      if (!asked) return;
      // When quitting, the tab does not need removing — the window is going away.
      const saved = await tabs.saveAndClose(asked.uid, { keep: asked.quitting });
      // Conflict, error or a repeated click: the dialog stays as it is. And if
      // it was dismissed meanwhile, there is nothing left to finish.
      if (!saved || question !== asked) return;
      finish(asked);
    },

    /** "Don't save". */
    discard(): void {
      const asked = question;
      if (!asked) return;
      if (asked.quitting) discarding.add(asked.uid);
      else {
        const index = tabs.tabs.findIndex((tab) => tab.uid === asked.uid);
        if (index >= 0) tabs.close(index, { discardDraft: true });
      }
      finish(asked);
    },

    /** "Cancel": calls off the whole sweep or quit, not just this question. */
    cancel(): void {
      question = null;
      sweep = [];
      discarding.clear();
      tabs.autosaveSuspended = false;
    },

    /** The window was asked to close. */
    async windowCloseRequested(event: { preventDefault(): void }): Promise<void> {
      if (leaving) return; // already shutting down — let the close through

      discarding.clear();
      const unsaved = nextUnsaved();
      if (unsaved) {
        tabs.autosaveSuspended = true;
        event.preventDefault();
        question = { uid: unsaved.uid, quitting: true };
        return;
      }

      event.preventDefault();
      await quitNow();
    }
  };
}
