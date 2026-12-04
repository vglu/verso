import type { FormatContext, FormatResult } from '../format/types';

/**
 * The application's side of the plugin sandbox.
 *
 * One worker holds every enabled plugin. It is created the first time a
 * plugin is loaded and destroyed when the last one is turned off, so a reader
 * with no plugins never pays for the machinery — no worker, no blob, nothing.
 */
export interface PluginManifest {
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  entry: string;
  extensions: string[];
}

export interface LoadedPlugin {
  manifest: PluginManifest;
  source: string;
  /** Where it lives; empty for one that ships with the application. */
  dir: string;
  /** It came with Verso. */
  bundled?: boolean;
  /** A shipped one runs here; a reader's own runs from `source` in the sandbox. */
  run?: (text: string, context: FormatContext) => FormatResult | null;
}

export type BrokenReason =
  | 'noManifest'
  | 'badManifest'
  | 'badId'
  | 'duplicateId'
  | 'entryMissing'
  | 'entryOutside'
  | 'tooLarge'
  | 'unreadable';

/** A folder in the plugins directory that is not a working plugin. */
export interface BrokenPlugin {
  folder: string;
  reason: BrokenReason;
  detail: string | null;
}

export interface PluginScan {
  plugins: LoadedPlugin[];
  broken: BrokenPlugin[];
}

/** Why a plugin that was read is not working in the sandbox. */
export interface PluginFailure {
  kind: 'load' | 'timeout' | 'worker';
  detail?: string;
}

/** The key under which a failure of the sandbox itself is recorded. */
export const SANDBOX = '*';

/**
 * How long a plugin gets before it is assumed to be stuck.
 *
 * Generous for a text transform on a document a person is reading, and short
 * enough that a runaway plugin is a message rather than a frozen window.
 */
const TIMEOUT_MS = 2000;

type Pending = { resolve: (value: FormatResult | null) => void; timer: number };

class PluginHost {
  private worker: Worker | null = null;
  private nextCall = 1;
  private pending = new Map<number, Pending>();
  private ready = new Map<string, boolean>();
  /** What the worker holds, so that a restarted one can be given it back. */
  private sources = new Map<string, string>();

  /** Running while a plugin's module is being evaluated in the worker. */
  private loading = new Map<string, number>();

  /** Plugins that failed to load or timed out, with the reason. */
  failures = new Map<string, PluginFailure>();
  /** Told whenever `failures` changes; loading is answered asynchronously. */
  onFailure: (() => void) | null = null;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const worker = new Worker(new URL('./pluginWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as {
        type: string;
        id?: string;
        callId?: number;
        result?: FormatResult | null;
        error?: string;
      };

      if (data.type === 'loading' && data.id) {
        const id = data.id;
        // A module that never finishes evaluating would otherwise sit there
        // looking like a plugin that works.
        this.loading.set(
          id,
          window.setTimeout(() => this.drop(id), TIMEOUT_MS)
        );
      }
      if (data.type === 'loaded' && data.id) {
        this.settle(data.id);
        this.ready.set(data.id, true);
      }
      if (data.type === 'failed' && data.id) {
        this.settle(data.id);
        this.ready.set(data.id, false);
        this.fail(data.id, { kind: 'load', detail: data.error });
      }
      if (data.type === 'result' && typeof data.callId === 'number') {
        const pending = this.pending.get(data.callId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(data.callId);
        pending.resolve(data.result ?? null);
      }
    };
    worker.onerror = (event) => {
      // The worker itself died; everything waiting on it gets an answer
      // rather than hanging, and the next call starts a fresh one.
      console.warn('plugin worker error', event.message);
      this.stop(event.message);
    };

    this.worker = worker;
    return worker;
  }

  /** Hand a plugin's source to the sandbox. */
  load(plugin: LoadedPlugin): void {
    this.failures.delete(plugin.manifest.id);
    this.sources.set(plugin.manifest.id, plugin.source);
    this.send(plugin.manifest.id, plugin.source);
  }

  private send(id: string, source: string): void {
    this.ensureWorker().postMessage({ type: 'load', id, source });
  }

  private settle(id: string): void {
    clearTimeout(this.loading.get(id));
    this.loading.delete(id);
  }

  private fail(id: string, failure: PluginFailure): void {
    this.failures.set(id, failure);
    this.onFailure?.();
  }

  /**
   * A plugin that will not come back is not asked again this session: the
   * worker holding it is destroyed, taking the loop with it. The others go
   * back into a new one.
   */
  private drop(id: string): void {
    this.sources.delete(id);
    this.stop();
    for (const [other, source] of this.sources) this.send(other, source);
    this.fail(id, { kind: 'timeout' });
  }

  /** Forget every plugin and its failures, and stop the worker. */
  reset(): void {
    this.sources.clear();
    this.failures.clear();
    this.stop();
    this.onFailure?.();
  }

  private stop(crash?: string): void {
    for (const id of [...this.loading.keys()]) this.settle(id);
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pending.clear();
    this.ready.clear();
    this.worker?.terminate();
    this.worker = null;
    if (crash !== undefined) this.fail(SANDBOX, { kind: 'worker', detail: crash });
  }

  /**
   * Ask a plugin to format. Resolves to null when it declines, fails, or runs
   * out of time — in every one of those cases the document is left alone.
   */
  format(id: string, text: string, context: FormatContext): Promise<FormatResult | null> {
    if (!this.worker) return Promise.resolve(null);

    const callId = this.nextCall++;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(callId);
        this.drop(id);
        resolve(null);
      }, TIMEOUT_MS);

      this.pending.set(callId, { resolve, timer });
      this.worker?.postMessage({ type: 'format', id, callId, text, context });
    });
  }
}

export const pluginHost = new PluginHost();
