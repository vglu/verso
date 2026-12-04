import { pluginsLoad } from '../ipc/commands';
import { t } from '../stores/i18n';
import { BUNDLED } from './bundled';
import { pluginHost, type BrokenPlugin, type LoadedPlugin, type PluginFailure } from './host';
import type { FormatContext, FormatResult } from '../format/types';

/**
 * Which plugins are installed, which are on, and what they can format.
 *
 * Installing a plugin is putting a folder somewhere; enabling it is a
 * separate, deliberate act. Nothing here runs a line of anyone's code until
 * the second one has happened — see ADR-004.
 */
class PluginRegistry {
  installed = $state<LoadedPlugin[]>([]);
  enabled = $state<string[]>([]);
  /** Folders that are not working plugins, with the reason to show. */
  broken = $state<BrokenPlugin[]>([]);
  /** Plugins that would not run in the sandbox, by id, with the reason. */
  failures = $state<Record<string, PluginFailure>>({});
  /** Why the plugins folder itself could not be read. */
  loadError = $state<string | null>(null);
  loaded = $state(false);

  constructor() {
    pluginHost.onFailure = () => (this.failures = Object.fromEntries(pluginHost.failures));
  }

  /** Read the folder and start whichever plugins the reader has turned on. */
  async load(enabledIds: string[]): Promise<void> {
    this.enabled = [...enabledIds];
    try {
      const scan = await pluginsLoad();
      this.installed = withBundled(scan.plugins);
      this.broken = scan.broken;
      this.loadError = null;
    } catch (error) {
      console.warn('plugins could not be read', error);
      this.installed = withBundled([]);
      this.broken = [];
      this.loadError =
        error && typeof error === 'object' && 'message' in error
          ? String(error.message)
          : String(error);
    }
    this.loaded = true;
    this.startEnabled();
  }

  /** Turn one on or off, and reflect that in the sandbox immediately. */
  setEnabled(id: string, on: boolean): string[] {
    this.enabled = on ? [...new Set([...this.enabled, id])] : this.enabled.filter((x) => x !== id);
    // Rebuilt rather than patched: turning a plugin off must actually remove
    // its code from the worker, not merely stop calling it.
    pluginHost.reset();
    this.startEnabled();
    return [...this.enabled];
  }

  /** What to call it: the shipped ones are named in the reader's language. */
  title(plugin: LoadedPlugin): string {
    return plugin.bundled ? t(`plugin.bundled.${plugin.manifest.id}.name`) : plugin.manifest.name;
  }

  summary(plugin: LoadedPlugin): string {
    return plugin.bundled
      ? t(`plugin.bundled.${plugin.manifest.id}.desc`)
      : plugin.manifest.description;
  }

  /** The plugins that are on, as the menu offers them. */
  runnable(): { id: string; name: string }[] {
    return this.installed
      .filter((p) => this.enabled.includes(p.manifest.id))
      .map((p) => ({ id: p.manifest.id, name: this.title(p) }));
  }

  private startEnabled(): void {
    for (const plugin of this.installed) {
      if (plugin.run || !this.enabled.includes(plugin.manifest.id)) continue;
      pluginHost.load(plugin);
    }
  }

  /** The enabled plugins that offer themselves for this extension. */
  formattersFor(ext: string): LoadedPlugin[] {
    const lower = ext.toLowerCase().replace(/^\./, '');
    return this.installed.filter(
      (p) =>
        this.enabled.includes(p.manifest.id) &&
        (p.manifest.extensions.length === 0 || p.manifest.extensions.includes(lower))
    );
  }

  /** Run one. If it hung, the host records why and tells `failures`. */
  async format(
    plugin: LoadedPlugin,
    text: string,
    context: FormatContext
  ): Promise<FormatResult | null> {
    const result = plugin.run
      ? runShipped(plugin.run, text, context)
      : await pluginHost.format(plugin.manifest.id, text, context);
    if (!result || result.text === text) return null;
    return result;
  }
}

/** A plugin that threw has declined: the document stays as it is. */
function runShipped(
  run: NonNullable<LoadedPlugin['run']>,
  text: string,
  context: FormatContext
): FormatResult | null {
  try {
    return run(text, context);
  } catch (error) {
    console.warn('plugin failed', error);
    return null;
  }
}

/** A folder of the reader's with the same id stands in for the shipped one. */
function withBundled(own: LoadedPlugin[]): LoadedPlugin[] {
  const taken = new Set(own.map((p) => p.manifest.id));
  return [...BUNDLED.filter((p) => !taken.has(p.manifest.id)), ...own];
}

export const plugins = new PluginRegistry();
