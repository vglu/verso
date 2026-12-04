<script lang="ts">
  import { tabs } from '../stores/tabs.svelte';
  import ContextMenu, { type ContextItem } from './ContextMenu.svelte';
  import { fitToolbar } from '../ui/toolbarFit';
  import { shortcutOf } from '../ui/keys';
  import { tip } from '../ui/tooltip';
  import { settings } from '../stores/settings.svelte';
  import { t } from '../stores/i18n';
  import { toggleWrap, insertLink } from '../editor/keymap';
  import { redo, undo } from '@codemirror/commands';
  import {
    insertCodeBlock,
    insertDiagram,
    insertImage,
    insertMath,
    insertRule,
    insertTable,
    setHeading,
    toggleList,
    toggleQuote
  } from '../editor/format';
  import { pasteIntoTable, selectionInTable } from '../editor/livePreview';

  interface Props {
    /** Bumped by the parent on every edit and cursor move. */
    revision: number;
    /** True for Markdown; the text-formatting half is hidden for data files. */
    markdown: boolean;
    onNew: () => void;
    onOpen: () => void;
    onSave: () => void;
    onFormat: () => void;
  }

  const { revision, markdown, onNew, onOpen, onSave, onFormat }: Props = $props();

  const activeTab = $derived.by(() => {
    void revision;
    return tabs.active;
  });

  /**
   * Whether the file and edit buttons have anything to do.
   *
   * A toolbar of permanently-enabled buttons tells the reader nothing; one
   * where Save dims the moment the file is saved is telling them the truth
   * about their document at a glance.
   */
  const canSave = $derived.by(() => {
    void revision;
    return Boolean(activeTab?.dirty) && !readonly;
  });

  /**
   * What the editor says about itself, asked again on every revision: it
   * lives outside reactive state.
   */
  const facts = $derived.by(() => {
    void revision;
    const tab = tabs.active;
    return (tab ? tabs.handleOf(tab.id)?.getEditFacts() : null) ?? null;
  });

  const canUndo = $derived(facts?.canUndo ?? false);
  const canRedo = $derived(facts?.canRedo ?? false);
  const hasSelection = $derived(facts?.hasSelection ?? false);
  const inTable = $derived(facts?.inTable ?? false);
  const fmt = $derived(facts?.format ?? null);

  /** Run a command that does not care whether the document is Markdown. */
  function edit(action: (view: import('@codemirror/view').EditorView) => boolean): void {
    const tab = tabs.active;
    const handle = tab ? tabs.handleOf(tab.id) : null;
    if (!handle) return;
    handle.beginEditing();
    action(handle.view);
    handle.focus();
  }

  /**
   * The clipboard as a paste into a table needs it: the HTML flavour is what
   * tells a copied column from a few lines of text. Where only the text may be
   * read, the text is what gets pasted.
   */
  async function readWithHtml(): Promise<{ text: string; html: string }> {
    try {
      const items = await navigator.clipboard.read();
      const flavour = async (type: string): Promise<string> => {
        const item = items.find((candidate) => candidate.types.includes(type));
        return item ? (await item.getType(type)).text() : '';
      };
      const text = await flavour('text/plain');
      if (text) return { text, html: await flavour('text/html') };
    } catch (error) {
      console.warn('clipboard formats unavailable, reading text only', error);
    }
    return { text: await navigator.clipboard.readText(), html: '' };
  }

  /**
   * Cut, copy and paste go through the system clipboard rather than through
   * `document.execCommand`, which browsers have been retiring for years.
   * Paste is an edit like any other, so it lands in the undo history.
   */
  async function clipboard(kind: 'cut' | 'copy' | 'paste'): Promise<void> {
    const tab = tabs.active;
    const handle = tab ? tabs.handleOf(tab.id) : null;
    if (!handle) return;
    const view = handle.view;
    const range = view.state.selection.main;

    try {
      if (kind === 'paste') {
        if (view.state.readOnly) return;
        const { text, html } = selectionInTable(view.state)
          ? await readWithHtml()
          : { text: await navigator.clipboard.readText(), html: '' };
        if (!text) return;
        handle.beginEditing();
        // In a table the text goes through the cell, not raw into its row.
        // Asked now, not before the await: the selection may have moved.
        if (!pasteIntoTable(view, text, html)) {
          const at = view.state.selection.main;
          view.dispatch({
            changes: { from: at.from, to: at.to, insert: text },
            selection: { anchor: at.from + text.length },
            userEvent: 'input.paste'
          });
        }
      } else {
        if (range.empty) return;
        await navigator.clipboard.writeText(view.state.sliceDoc(range.from, range.to));
        if (kind === 'cut' && !view.state.readOnly) {
          handle.beginEditing();
          view.dispatch({ changes: { from: range.from, to: range.to }, userEvent: 'delete.cut' });
        }
      }
    } catch (error) {
      // A clipboard the system refused is not worth an error banner; the
      // keyboard shortcuts go through the webview and still work.
      console.warn(`clipboard ${kind} failed`, error);
    }
    handle.focus();
  }

  // Reader mode and a read-only file are different reasons for the same
  // answer: nothing on this bar may change the document.
  const readonly = $derived.by(() => {
    void revision;
    const tab = tabs.active;
    if (!tab) return true;
    if (tab.readonly) return true;
    return facts?.readOnly ?? false;
  });

  function run(action: (view: import('@codemirror/view').EditorView) => boolean): void {
    const tab = tabs.active;
    if (!tab) return;
    const handle = tabs.handleOf(tab.id);
    if (!handle || handle.isReadOnly()) return;
    // Pressing a formatting button is an edit, even though the pointer never
    // touched the document — without this the change lands while the page is
    // still frozen and the result is invisible until something else happens.
    handle.beginEditing();
    action(handle.view);
    handle.focus();
  }

  interface Tool {
    label: string;
    shortcut: string;
    enabled: boolean;
    /** Only for commands that are on or off. */
    pressed?: boolean;
    run: () => void;
    icon: import('svelte').Snippet;
  }

  /** A command that acts when there is something for it to act on. */
  function command(
    key: string,
    shortcut: string,
    enabled: boolean,
    onRun: () => void,
    icon: Tool['icon']
  ): Tool {
    return { label: t(key), shortcut, enabled, run: onRun, icon };
  }

  /** A formatting command, which also says whether it applies at the caret. */
  function format(
    key: string,
    shortcut: string,
    pressed: boolean,
    onRun: () => void,
    icon: Tool['icon']
  ): Tool {
    return { label: t(key), shortcut, enabled: !readonly, pressed, run: onRun, icon };
  }

  /** A command that makes blocks, which a table cell cannot hold. */
  function block(tool: Tool): Tool {
    return { ...tool, enabled: tool.enabled && !inTable };
  }

  const groups = $derived.by((): Tool[][] => {
    // The file, first: this is the group people look for when they arrive from
    // an editor that has always had one.
    const out: Tool[][] = [
      [
        command('toolbar.new', shortcutOf('newFile'), true, onNew, newIcon),
        command('toolbar.open', shortcutOf('open'), true, onOpen, openIcon),
        command('toolbar.save', shortcutOf('save'), canSave, onSave, saveIcon)
      ],
      [
        command('toolbar.undo', shortcutOf('undo'), canUndo, () => edit(undo), undoIcon),
        command('toolbar.redo', shortcutOf('redo'), canRedo, () => edit(redo), redoIcon)
      ],
      [
        command(
          'toolbar.cut',
          shortcutOf('cut'),
          hasSelection && !readonly,
          () => void clipboard('cut'),
          cutIcon
        ),
        command(
          'toolbar.copy',
          shortcutOf('copy'),
          hasSelection,
          () => void clipboard('copy'),
          copyIcon
        ),
        command(
          'toolbar.paste',
          shortcutOf('paste'),
          !readonly,
          () => void clipboard('paste'),
          pasteIcon
        )
      ]
    ];

    if (markdown) {
      const heading = (level: 1 | 2 | 3, icon: Tool['icon']): Tool =>
        block(
          format(
            `toolbar.h${level}`,
            shortcutOf(`heading${level}`),
            fmt?.heading === level,
            () => run((v) => setHeading(v, level)),
            icon
          )
        );

      // Headings first: the structural decision comes before the wording.
      out.push(
        [heading(1, h1Icon), heading(2, h2Icon), heading(3, h3Icon)],
        [
          format(
            'toolbar.bold',
            shortcutOf('bold'),
            fmt?.bold ?? false,
            () => run((v) => toggleWrap(v, '**')),
            boldIcon
          ),
          format(
            'toolbar.italic',
            shortcutOf('italic'),
            fmt?.italic ?? false,
            () => run((v) => toggleWrap(v, '*')),
            italicIcon
          ),
          format(
            'toolbar.strike',
            shortcutOf('strike'),
            false,
            () => run((v) => toggleWrap(v, '~~')),
            strikeIcon
          ),
          format(
            'toolbar.code',
            '',
            fmt?.code ?? false,
            () => run((v) => toggleWrap(v, '`')),
            codeIcon
          )
        ],
        [
          block(
            format(
              'toolbar.bullet',
              shortcutOf('bulletList'),
              fmt?.bullet ?? false,
              () => run((v) => toggleList(v, 'bullet')),
              bulletIcon
            )
          ),
          block(
            format(
              'toolbar.ordered',
              shortcutOf('orderedList'),
              fmt?.ordered ?? false,
              () => run((v) => toggleList(v, 'ordered')),
              orderedIcon
            )
          ),
          block(
            format(
              'toolbar.task',
              shortcutOf('taskList'),
              fmt?.task ?? false,
              () => run((v) => toggleList(v, 'task')),
              taskIcon
            )
          ),
          block(
            format(
              'toolbar.quote',
              shortcutOf('quote'),
              fmt?.quote ?? false,
              () => run(toggleQuote),
              quoteIcon
            )
          )
        ],
        [
          format('toolbar.link', shortcutOf('link'), false, () => run(insertLink), linkIcon),
          format('toolbar.image', '', false, () => run(insertImage), imageIcon),
          block(format('toolbar.table', '', false, () => run((v) => insertTable(v)), tableIcon)),
          block(
            format('toolbar.codeBlock', '', false, () => run((v) => insertCodeBlock(v)), blockIcon)
          ),
          block(format('toolbar.rule', '', false, () => run(insertRule), ruleIcon)),
          block(format('toolbar.math', '', false, () => run(insertMath), mathIcon)),
          block(format('toolbar.diagram', '', false, () => run(insertDiagram), diagramIcon))
        ]
      );
    }

    // An action on the whole document, so it sits apart, at the far end.
    out.push([
      command('toolbar.format', shortcutOf('formatDocument'), !readonly, onFormat, formatIcon)
    ]);
    return out;
  });

  // ---- what fits ----

  let strip = $state<HTMLElement | null>(null);
  let stripWidth = $state(0);

  function measure(node: HTMLElement) {
    strip = node;
    stripWidth = node.clientWidth;
    // jsdom, where the component tests run, has no ResizeObserver.
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => (stripWidth = node.clientWidth))
        : null;
    observer?.observe(node);
    return { destroy: () => observer?.disconnect() };
  }

  const visible = $derived(
    fitToolbar(
      groups.map((group) => group.length),
      stripWidth
    )
  );

  /** The buttons on the strip, by group, each with its place in the whole row. */
  const shown = $derived.by(() => {
    let at = 0;
    return groups
      .map((group) => group.map((tool) => ({ tool, at: at++ })).filter((e) => e.at < visible))
      .filter((group) => group.length > 0);
  });

  const hidden = $derived(groups.flat().slice(visible));

  // ---- one tab stop, arrows inside ----

  let current = $state(0);
  /** The "more" button is the stop after the last visible one. */
  const stops = $derived([
    ...groups
      .flat()
      .slice(0, visible)
      .flatMap((tool, at) => (tool.enabled ? [at] : [])),
    ...(hidden.length > 0 ? [visible] : [])
  ]);
  const tabStop = $derived(stops.includes(current) ? current : (stops[0] ?? -1));

  function onArrows(event: KeyboardEvent): void {
    const at = stops.indexOf(Number((event.target as HTMLElement).dataset.at));
    if (at < 0) return;
    let next: number;
    if (event.key === 'ArrowRight') next = (at + 1) % stops.length;
    else if (event.key === 'ArrowLeft') next = (at - 1 + stops.length) % stops.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = stops.length - 1;
    else return;

    event.preventDefault();
    current = stops[next]!;
    strip?.querySelector<HTMLElement>(`[data-at="${current}"]`)?.focus();
  }

  // ---- the overflow menu ----

  let menu = $state<{ x: number; y: number; instant: boolean } | null>(null);

  const menuItems = $derived.by((): ContextItem[] => {
    let at = 0;
    return groups.flatMap((group) => {
      let first = true;
      return group.flatMap((tool) => {
        if (at++ < visible) return [];
        const item: ContextItem = {
          label: tool.label,
          shortcut: tool.shortcut,
          disabled: !tool.enabled,
          checked: tool.pressed,
          onSelect: tool.run,
          divider: first && at - 1 > visible
        };
        first = false;
        return [item];
      });
    });
  });

  function openMenu(event: MouseEvent): void {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    // A click with no pointer behind it was Enter or Space.
    menu = { x: box.left, y: box.bottom + 4, instant: event.detail === 0 };
  }

  // A wider window brings everything back; the menu has nothing left to show.
  $effect(() => {
    if (hidden.length === 0) menu = null;
  });
</script>

{#snippet newIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M9 1.9H4.6A1.6 1.6 0 0 0 3 3.5v9A1.6 1.6 0 0 0 4.6 14h6.8a1.6 1.6 0 0 0 1.6-1.5V5.6z"
    />
    <path d="M9 1.9v3.7h4" />
  </svg>
{/snippet}
{#snippet openIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M1.9 12.2V4.3a1.4 1.4 0 0 1 1.4-1.4h3l1.5 1.8h4.9a1.4 1.4 0 0 1 1.4 1.4v.9" />
    <path d="M1.9 12.2 3.6 7.4h11L12.9 12a1.5 1.5 0 0 1-1.4 1H3.3a1.4 1.4 0 0 1-1.4-.8z" />
  </svg>
{/snippet}
{#snippet saveIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M2.6 4.1a1.5 1.5 0 0 1 1.5-1.5h6.6L13.4 5v6.9a1.5 1.5 0 0 1-1.5 1.5H4.1a1.5 1.5 0 0 1-1.5-1.5z"
    />
    <path d="M5.2 2.6v3.3h5.1V2.6M5.2 13.4v-3.6h5.6v3.6" />
  </svg>
{/snippet}
{#snippet undoIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 7.4h6.4a3.3 3.3 0 0 1 0 6.6H6.2" />
    <path d="M5.6 4.4 2.6 7.4l3 3" />
  </svg>
{/snippet}
{#snippet redoIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M13 7.4H6.6a3.3 3.3 0 0 0 0 6.6h3.2" />
    <path d="M10.4 4.4l3 3-3 3" />
  </svg>
{/snippet}
{#snippet cutIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.1" cy="11.9" r="1.9" />
    <circle cx="11.9" cy="11.9" r="1.9" />
    <path d="M5.4 10.6 11.4 2.4M10.6 10.6 4.6 2.4" />
  </svg>
{/snippet}
{#snippet copyIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.5" />
    <path d="M10.6 2.4H3.9a1.5 1.5 0 0 0-1.5 1.5v6.7" />
  </svg>
{/snippet}
{#snippet pasteIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M6 3.1H4.4A1.4 1.4 0 0 0 3 4.5v8.1A1.4 1.4 0 0 0 4.4 14h7.2a1.4 1.4 0 0 0 1.4-1.4V4.5a1.4 1.4 0 0 0-1.4-1.4H10"
    />
    <rect x="5.9" y="1.9" width="4.2" height="2.6" rx="0.9" />
  </svg>
{/snippet}
{#snippet h1Icon()}<span class="glyph">H1</span>{/snippet}
{#snippet h2Icon()}<span class="glyph">H2</span>{/snippet}
{#snippet h3Icon()}<span class="glyph">H3</span>{/snippet}
{#snippet boldIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4.5 2.5h4.2a2.75 2.75 0 0 1 0 5.5H4.5zM4.5 8h4.9a2.75 2.75 0 0 1 0 5.5H4.5z" />
  </svg>
{/snippet}
{#snippet italicIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M10.5 2.75H6.75M9.25 13.25H5.5M9.75 2.75 6.25 13.25" />
  </svg>
{/snippet}
{#snippet strikeIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M2.5 8h11M11.5 4.75C11 3.4 9.7 2.6 8 2.6c-2 0-3.3 1-3.3 2.4 0 1 .7 1.7 2 2.2M4.5 11.2c.6 1.4 1.9 2.2 3.6 2.2 2.1 0 3.4-1 3.4-2.5 0-.8-.4-1.4-1.2-1.9"
    />
  </svg>
{/snippet}
{#snippet codeIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.75 4.75 2.5 8l3.25 3.25M10.25 4.75 13.5 8l-3.25 3.25" />
  </svg>
{/snippet}
{#snippet bulletIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 4.25h7.5M6 8h7.5M6 11.75h7.5" />
    <circle cx="3" cy="4.25" r="1.05" fill="currentColor" stroke="none" />
    <circle cx="3" cy="8" r="1.05" fill="currentColor" stroke="none" />
    <circle cx="3" cy="11.75" r="1.05" fill="currentColor" stroke="none" />
  </svg>
{/snippet}
{#snippet orderedIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6.25 4.25h7.25M6.25 8h7.25M6.25 11.75h7.25M2.1 3.1h.9v2.5M2 11h1.9l-1.9 2.2h1.9" />
  </svg>
{/snippet}
{#snippet taskIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="2.6" width="4.4" height="4.4" rx="1.1" />
    <rect x="2" y="9" width="4.4" height="4.4" rx="1.1" />
    <path d="M8.6 4.8h5.2M8.6 11.2h5.2M3 4.8l.9.9 1.6-1.7" />
  </svg>
{/snippet}
{#snippet quoteIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 3.5v9M6.5 5.5h7M6.5 8h7M6.5 10.5h4.5" />
  </svg>
{/snippet}
{#snippet linkIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M6.6 9.4a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.4 6.6a2.6 2.6 0 0 0-3.7 0L3.5 8.8a2.6 2.6 0 0 0 3.7 3.7l.9-.9"
    />
  </svg>
{/snippet}
{#snippet imageIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2.2" y="3" width="11.6" height="10" rx="1.8" />
    <circle cx="5.9" cy="6.4" r="1.1" />
    <path d="m2.6 11.4 3-2.9 2.6 2.4 2-1.7 3.2 3" />
  </svg>
{/snippet}
{#snippet tableIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.5" />
    <path d="M2.2 6.6h11.6M6.4 6.6v6.2M10.2 6.6v6.2" />
  </svg>
{/snippet}
{#snippet blockIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3" width="12" height="10" rx="1.8" />
    <path d="M6.2 6.6 4.6 8l1.6 1.4M9.8 6.6 11.4 8l-1.6 1.4" />
  </svg>
{/snippet}
{#snippet ruleIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M2.2 8h11.6M4.4 4.6h7.2M4.4 11.4h7.2" opacity="0.55" />
  </svg>
{/snippet}
{#snippet mathIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 3.2h8l-5 4.6 5 5H3M12.8 3.2v9.6" />
  </svg>
{/snippet}
{#snippet diagramIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <rect x="5.4" y="1.9" width="5.2" height="3.4" rx="1" />
    <rect x="1.7" y="10.7" width="5" height="3.4" rx="1" />
    <rect x="9.3" y="10.7" width="5" height="3.4" rx="1" />
    <path d="M8 5.3v2.6M4.2 10.7V7.9h7.6v2.8" />
  </svg>
{/snippet}
{#snippet formatIcon()}
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M2.4 4.2h11.2M2.4 8h7.4M2.4 11.8h9.2" />
    <path
      d="M12.4 9.4l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5z"
      fill="currentColor"
      stroke="none"
    />
  </svg>
{/snippet}

<!-- The frame keeps the surface and the hairline around the strip. -->
<div class="toolbar-frame">
  <div
    class="toolbar"
    role="toolbar"
    tabindex="-1"
    aria-label={t('toolbar.label')}
    use:measure
    onkeydown={onArrows}
    onfocusin={(e) => {
      const at = (e.target as HTMLElement).dataset.at;
      if (at !== undefined) current = Number(at);
    }}
  >
    {#each shown as group, g (g)}
      <!-- The last group is the one that stands apart, at the far end. -->
      {#if g === groups.length - 1}
        <span class="spacer"></span>
      {:else if g > 0}
        <span class="divider"></span>
      {/if}
      {#each group as { tool, at } (at)}
        <button
          class="tool"
          class:on={tool.pressed}
          data-at={at}
          tabindex={at === tabStop ? 0 : -1}
          disabled={!tool.enabled}
          use:tip={{ text: tool.label, shortcut: tool.shortcut }}
          aria-label={tool.label}
          aria-pressed={tool.pressed}
          onclick={tool.run}
        >
          {@render tool.icon()}
        </button>
      {/each}
    {/each}

    {#if hidden.length > 0}
      <span class="spacer"></span>
      <button
        class="tool more"
        data-at={visible}
        tabindex={visible === tabStop ? 0 : -1}
        use:tip={t('toolbar.more')}
        aria-label={t('toolbar.more')}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onclick={openMenu}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="3.2" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="12.8" cy="8" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      </button>
    {/if}
  </div>

  <!-- The way out of live preview, kept visible rather than buried in a menu:
       whenever the rendering is in the way, this is the answer. A data file
       has no rendering to leave, so it has no switch either. -->
  {#if markdown}
    <div
      class="mode"
      role="group"
      aria-label={t('toolbar.mode')}
      data-mode={settings.value.editorMode}
    >
      <!-- One pill that slides, rather than two that light up in turn: the
           two halves are one setting with two positions, and a thing that
           travels between them says so. -->
      <span class="thumb" aria-hidden="true"></span>
      <button
        class="mode-btn"
        class:on={settings.value.editorMode === 'live'}
        aria-pressed={settings.value.editorMode === 'live'}
        use:tip={{ text: t('toolbar.modeLive'), shortcut: 'Ctrl+/' }}
        onclick={() => settings.update({ editorMode: 'live' })}
      >
        {t('toolbar.modeLive')}
      </button>
      <button
        class="mode-btn"
        class:on={settings.value.editorMode === 'source'}
        aria-pressed={settings.value.editorMode === 'source'}
        use:tip={{ text: t('toolbar.modeSource'), shortcut: 'Ctrl+/' }}
        onclick={() => settings.update({ editorMode: 'source' })}
      >
        {t('toolbar.modeSource')}
      </button>
    </div>
  {/if}
</div>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    instant={menu.instant}
    items={menuItems}
    onClose={() => (menu = null)}
  />
{/if}

<style>
  .toolbar-frame {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
  }

  .toolbar {
    flex: 1;
    min-width: 0;
    /* Until the first measurement, so nothing spills over the switch. */
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 1px;
    height: 34px;
    padding: 0 var(--sp-2);
    user-select: none;
  }

  .tool {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    flex-shrink: 0;
    border-radius: var(--radius-s);
    color: var(--fg-muted);
    transition:
      background-color var(--t-fast) var(--ease),
      color var(--t-fast) var(--ease),
      transform var(--t-press) var(--ease-out);
  }

  .tool:active:not(:disabled) {
    transform: scale(var(--press-scale-icon));
  }

  .tool:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .tool.on {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .tool :global(svg) {
    width: 16px;
    height: 16px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.4;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .glyph {
    font-size: 11px;
    font-weight: 650;
    letter-spacing: -0.02em;
  }

  .divider {
    width: 1px;
    height: 16px;
    margin: 0 var(--sp-2);
    background: var(--border);
    flex-shrink: 0;
  }

  .spacer {
    flex: 1;
    min-width: var(--sp-3);
  }

  /* Two equal columns whatever the two words translate to, so the pill can
     travel by exactly its own width. */
  .mode {
    margin: 0 var(--sp-2);
    position: relative;
    display: grid;
    grid-template-columns: 1fr 1fr;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: var(--radius-m);
    flex-shrink: 0;
  }

  .thumb {
    position: absolute;
    top: 2px;
    bottom: 2px;
    left: 2px;
    width: calc(50% - 2px);
    border-radius: var(--radius-s);
    background: var(--accent-soft);
    transition: transform var(--t-med) var(--ease-out);
  }

  .mode[data-mode='source'] .thumb {
    transform: translateX(100%);
  }

  /* The pill moving *is* the animation; with movement off it is simply where
     it belongs. */
  @media (prefers-reduced-motion: reduce) {
    .thumb {
      transition: none;
    }
  }

  .mode-btn {
    position: relative;
    text-align: center;
    padding: 2px 9px;
    border-radius: var(--radius-s);
    font-size: 11px;
    font-weight: 500;
    color: var(--fg-muted);
    white-space: nowrap;
    transition:
      background-color var(--t-fast) var(--ease),
      color var(--t-fast) var(--ease),
      transform var(--t-press) var(--ease-out);
  }

  .mode-btn:active {
    transform: scale(var(--press-scale));
  }

  .mode-btn.on {
    color: var(--accent);
  }

  @media (hover: hover) and (pointer: fine) {
    .tool:hover:not(:disabled) {
      background: var(--bg-hover);
      color: var(--fg-ui);
    }

    .tool.on:hover:not(:disabled) {
      background: var(--accent-soft);
      color: var(--accent);
    }

    .mode-btn:hover:not(.on) {
      color: var(--fg-ui);
    }
  }
</style>
