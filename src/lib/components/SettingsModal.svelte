<script lang="ts">
  import Modal from './Modal.svelte';
  import { settings } from '../stores/settings.svelte';
  import { tabs } from '../stores/tabs.svelte';
  import { t } from '../stores/i18n';
  import type { AutosaveSetting, LangSetting, ThemeSetting } from '../ipc/types';
  import { pickThemeFile } from '../ipc/dialogs';
  import { plugins } from '../plugins/registry.svelte';
  import { SANDBOX, type PluginFailure } from '../plugins/host';
  import { pluginsDir, themesList } from '../ipc/commands';
  import type { ThemeFolder } from '../ipc/types';
  import { BUILT_IN_THEMES } from '../ui/themes';
  import { revealInOs } from '../ipc/commands';

  async function openPluginsFolder(): Promise<void> {
    try {
      await revealInOs(await pluginsDir());
    } catch (e) {
      console.warn('cannot open the plugins folder', e);
    }
  }

  interface Props {
    onClose: () => void;
  }

  const { onClose }: Props = $props();

  const themes: { value: ThemeSetting; labelKey: string }[] = [
    { value: 'light', labelKey: 'settings.themeLight' },
    { value: 'dark', labelKey: 'settings.themeDark' },
    { value: 'system', labelKey: 'settings.themeSystem' }
  ];

  /** What the themes folder holds; read again whenever the window returns. */
  let folder = $state<ThemeFolder | null>(null);

  async function readThemes(): Promise<void> {
    try {
      folder = await themesList();
    } catch (e) {
      console.warn('cannot read the themes folder', e);
    }
  }
  void readThemes();

  const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path;

  /** A theme chosen from somewhere else stays in the list, under its name. */
  const elsewhere = $derived.by(() => {
    const value = settings.value.themeFile;
    if (!value) return null;
    const listed =
      BUILT_IN_THEMES.some((x) => x.value === value) ||
      (folder?.themes.some((x) => x.path === value) ?? false);
    return listed ? null : value;
  });

  const ANOTHER = ':choose';

  async function chooseTheme(select: HTMLSelectElement): Promise<void> {
    const value = select.value;
    if (value !== ANOTHER) {
      settings.setThemeFile(value || null);
      return;
    }
    // The list goes back to what is in force until a file is actually picked.
    select.value = settings.value.themeFile ?? '';
    const picked = await pickThemeFile(folder?.dir);
    if (picked) settings.setThemeFile(picked);
  }

  async function openThemesFolder(): Promise<void> {
    try {
      folder = await themesList();
      await revealInOs(folder.dir);
    } catch (e) {
      console.warn('cannot open the themes folder', e);
    }
  }

  const autosaveModes: { value: AutosaveSetting; labelKey: string }[] = [
    { value: 'off', labelKey: 'settings.autosaveOff' },
    { value: 'afterDelay', labelKey: 'settings.autosaveDelay' },
    { value: 'onFocusChange', labelKey: 'settings.autosaveFocus' }
  ];

  const langs = $derived<{ value: LangSetting; label: string }[]>([
    { value: 'system', label: t('settings.langSystem') },
    { value: 'en', label: 'English' },
    { value: 'uk', label: 'Українська' }
  ]);

  function failureText(failure: PluginFailure): string {
    const text = t(`plugin.failure.${failure.kind}`);
    return failure.detail ? `${text}: ${failure.detail}` : text;
  }

  /**
   * A field accepts `-5` and `1.5`; the settings file cannot hold them, and
   * one such value stopped every setting from being saved.
   */
  function wholeNumber(field: HTMLInputElement, min: number, max: number): number {
    const value = Math.min(max, Math.max(min, Math.round(Number(field.value) || 0)));
    field.value = String(value);
    return value;
  }
</script>

<svelte:window onfocus={() => void readThemes()} />

<Modal title={t('settings.title')} {onClose}>
  <div class="rows">
    <section class="group" aria-labelledby="settings-appearance">
      <h3 id="settings-appearance">{t('settings.groupAppearance')}</h3>

      <div class="row">
        <span class="label">{t('settings.theme')}</span>
        <div class="segment">
          {#each themes as option (option.value)}
            <button
              class="seg"
              class:on={settings.value.theme === option.value}
              aria-pressed={settings.value.theme === option.value}
              onclick={() => settings.update({ theme: option.value })}
            >
              {t(option.labelKey)}
            </button>
          {/each}
        </div>
      </div>

      <!-- A theme is one CSS file that overrides design tokens (docs/themes.md).
           It sits under light and dark because it is laid over them. -->
      <div class="row">
        <span class="label">{t('settings.customTheme')}</span>
        <select
          class="theme-select"
          aria-label={t('settings.customTheme')}
          value={settings.value.themeFile ?? ''}
          onchange={(e) => void chooseTheme(e.currentTarget)}
        >
          <option value="">{t('settings.themeNone')}</option>
          <optgroup label={t('settings.themesIncluded')}>
            {#each BUILT_IN_THEMES as theme (theme.value)}
              <option value={theme.value}>{theme.name}</option>
            {/each}
          </optgroup>
          {#if folder?.themes.length}
            <optgroup label={t('settings.themesOwn')}>
              {#each folder.themes as theme (theme.path)}
                <option value={theme.path}>{theme.name}</option>
              {/each}
            </optgroup>
          {/if}
          {#if elsewhere}
            <option value={elsewhere}>{fileName(elsewhere)}</option>
          {/if}
          <option value={ANOTHER}>{t('settings.themeChoose')}</option>
        </select>
      </div>

      <div class="row">
        <span class="hint">{t('settings.themesHint')}</span>
        <button class="btn" onclick={openThemesFolder}>{t('settings.themesFolder')}</button>
      </div>

      {#if settings.themeError}
        <div class="row">
          <span class="label"></span>
          <span class="theme-error">{t('settings.themeFailed')}</span>
        </div>
      {/if}

      <div class="row">
        <span class="label">{t('settings.language')}</span>
        <select
          aria-label={t('settings.language')}
          value={settings.value.uiLang}
          onchange={(e) => settings.update({ uiLang: e.currentTarget.value as LangSetting })}
        >
          {#each langs as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      </div>

      <div class="row">
        <span class="label">{t('settings.fontSize')}</span>
        <div class="stepper">
          <input
            type="range"
            aria-label={t('settings.fontSize')}
            min="12"
            max="24"
            step="1"
            value={settings.value.editorFontSize}
            oninput={(e) => settings.update({ editorFontSize: Number(e.currentTarget.value) })}
          />
          <span class="value">{settings.value.editorFontSize}px</span>
        </div>
      </div>

      <div class="row">
        <span class="label">{t('settings.maxWidth')}</span>
        <div class="stepper">
          <input
            type="range"
            aria-label={t('settings.maxWidth')}
            min="560"
            max="1800"
            step="20"
            value={settings.value.editorMaxWidth}
            oninput={(e) => settings.update({ editorMaxWidth: Number(e.currentTarget.value) })}
          />
          <span class="value">{settings.value.editorMaxWidth}px</span>
        </div>
      </div>
    </section>

    <section class="group" aria-labelledby="settings-saving">
      <h3 id="settings-saving">{t('settings.groupSaving')}</h3>

      <div class="row">
        <span class="label">{t('settings.autosaveFile')}</span>
        <div class="segment">
          {#each autosaveModes as option (option.value)}
            <button
              class="seg"
              class:on={settings.value.autosave === option.value}
              aria-pressed={settings.value.autosave === option.value}
              onclick={() => settings.update({ autosave: option.value })}
            >
              {t(option.labelKey)}
            </button>
          {/each}
        </div>
      </div>

      {#if settings.value.autosave === 'afterDelay'}
        <div class="row">
          <span class="label">{t('settings.autosaveDelayMs')}</span>
          <input
            class="num"
            type="number"
            aria-label={t('settings.autosaveDelayMs')}
            min="200"
            max="60000"
            step="100"
            value={settings.value.autosaveDelayMs}
            onchange={(e) =>
              settings.update({ autosaveDelayMs: wholeNumber(e.currentTarget, 200, 60000) })}
          />
        </div>
      {/if}

      <div class="row">
        <span class="label">{t('settings.autosave')}</span>
        <input
          class="num"
          type="number"
          aria-label={t('settings.autosave')}
          min="0"
          max="10000"
          step="100"
          value={settings.value.autosaveDraftMs}
          onchange={(e) =>
            settings.update({ autosaveDraftMs: wholeNumber(e.currentTarget, 0, 10000) })}
        />
      </div>

      <label class="row check">
        <span class="label">{t('settings.spellcheck')}</span>
        <input
          type="checkbox"
          checked={settings.value.spellcheck}
          onchange={(e) => tabs.setSpellcheck(e.currentTarget.checked)}
        />
      </label>
    </section>

    <section class="group" aria-labelledby="settings-window">
      <h3 id="settings-window">{t('settings.groupWindow')}</h3>

      <label class="row check">
        <span class="label">{t('settings.showToolbar')}</span>
        <input
          type="checkbox"
          checked={settings.value.showToolbar}
          onchange={(e) => settings.update({ showToolbar: e.currentTarget.checked })}
        />
      </label>

      <label class="row check">
        <span class="label">{t('settings.showStatus')}</span>
        <input
          type="checkbox"
          checked={settings.value.showStatusStrip}
          onchange={(e) => settings.update({ showStatusStrip: e.currentTarget.checked })}
        />
      </label>

      <label class="row check">
        <span class="label">{t('settings.restoreSession')}</span>
        <input
          type="checkbox"
          checked={settings.value.restoreSession}
          onchange={(e) => settings.update({ restoreSession: e.currentTarget.checked })}
        />
      </label>
    </section>

    <section class="group" aria-labelledby="settings-plugins">
      <h3 id="settings-plugins">{t('settings.plugins')}</h3>

      <div class="row">
        <span class="label">{t('settings.pluginsLocation')}</span>
        <button class="btn" onclick={openPluginsFolder}>{t('settings.pluginsFolder')}</button>
      </div>

      {#if plugins.loadError}
        <p class="plugin-error" role="status">{t('plugin.folderFailed')}: {plugins.loadError}</p>
      {/if}
      {#if plugins.failures[SANDBOX]}
        <p class="plugin-error" role="status">{failureText(plugins.failures[SANDBOX])}</p>
      {/if}

      <p class="hint">{t('settings.pluginsHint')}</p>

      {#if plugins.installed.length > 0}
        <ul class="plugin-list">
          {#each plugins.installed as plugin (plugin.manifest.id)}
            <li class="plugin">
              <label class="plugin-main">
                <input
                  type="checkbox"
                  checked={plugins.enabled.includes(plugin.manifest.id)}
                  onchange={(e) =>
                    settings.setPluginEnabled(plugin.manifest.id, e.currentTarget.checked)}
                />
                <span class="plugin-text">
                  <span class="plugin-name">
                    {plugins.title(plugin)}
                    {#if plugin.manifest.version && !plugin.bundled}<span class="plugin-version"
                        >{plugin.manifest.version}</span
                      >{/if}
                  </span>
                  {#if plugins.summary(plugin)}
                    <span class="plugin-desc">{plugins.summary(plugin)}</span>
                  {/if}
                  {#if plugins.failures[plugin.manifest.id]}
                    <span class="plugin-error" role="status"
                      >{failureText(plugins.failures[plugin.manifest.id]!)}</span
                    >
                  {/if}
                </span>
              </label>
            </li>
          {/each}
        </ul>
      {/if}

      {#if plugins.broken.length > 0}
        <ul class="plugin-list" aria-label={t('plugin.brokenList')}>
          {#each plugins.broken as plugin (plugin.folder)}
            <li class="plugin plugin-text broken">
              <span class="plugin-name">{plugin.folder}</span>
              <span class="plugin-error">
                {t(`plugin.broken.${plugin.reason}`)}{plugin.detail ? `: ${plugin.detail}` : ''}
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
</Modal>

<style>
  .rows {
    display: flex;
    flex-direction: column;
    gap: var(--sp-5);
  }

  .group {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }

  .group + .group {
    padding-top: var(--sp-4);
    border-top: 1px solid var(--border);
  }

  h3 {
    margin: 0;
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--fg-faint);
  }

  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4);
  }

  .row.check {
    cursor: pointer;
  }

  .label {
    font-size: 13px;
    color: var(--fg-ui);
  }

  .theme-select {
    min-width: 180px;
    max-width: 240px;
  }

  .hint {
    margin: 0;
    font-size: 12px;
    color: var(--fg-muted);
    line-height: 1.5;
  }

  .plugin-list {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .plugin-main {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-3);
    cursor: pointer;
  }

  .plugin-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .plugin-name {
    font-size: 13px;
    color: var(--fg-ui);
  }

  .plugin-version {
    margin-left: var(--sp-2);
    font-size: 11px;
    color: var(--fg-faint);
  }

  .plugin-desc {
    font-size: 12px;
    color: var(--fg-muted);
    line-height: 1.45;
  }

  .plugin-error {
    margin: 0;
    font-size: 12px;
    color: var(--warning);
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .broken {
    padding-left: calc(16px + var(--sp-3));
  }

  .theme-error {
    font-size: 12px;
    color: var(--warning);
    text-align: right;
  }

  .segment {
    display: flex;
    gap: 2px;
    padding: 2px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
  }

  .seg {
    padding: 3px 10px;
    border-radius: var(--radius-s);
    font-size: 12px;
    color: var(--fg-muted);
    transition:
      background-color var(--t-fast) var(--ease),
      color var(--t-fast) var(--ease),
      transform var(--t-press) var(--ease-out);
  }

  .seg:active {
    transform: scale(var(--press-scale));
  }

  .seg.on {
    background: var(--accent-soft);
    color: var(--accent);
  }

  @media (hover: hover) and (pointer: fine) {
    .seg:hover:not(.on) {
      background: var(--bg-hover);
    }
  }

  select,
  .num {
    padding: 4px 8px;
    min-width: 120px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-s);
    color: var(--fg-ui);
    font-family: var(--font-ui);
    font-size: 13px;
  }

  .stepper {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }

  .value {
    min-width: 48px;
    text-align: right;
    font-size: 12px;
    color: var(--fg-muted);
  }

  input[type='range'] {
    width: 150px;
    accent-color: var(--accent);
  }

  input[type='checkbox'] {
    width: 16px;
    height: 16px;
    accent-color: var(--accent);
  }
</style>
