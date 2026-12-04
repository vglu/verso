<script lang="ts">
  import type { Snippet } from 'svelte';
  import { fade } from 'svelte/transition';
  import { DURATION, easeOut, modalIn, modalOut, scrimIn, scrimOut } from '../ui/motion';
  import { t } from '../stores/i18n';

  interface Props {
    title: string;
    onClose: () => void;
    children: Snippet;
    footer?: Snippet;
    /** When it changes, the dialog stays and its words are new: they fade in. */
    contentKey?: string;
    /** The change was asked for from the keyboard: no fade. */
    still?: boolean;
  }

  const { title, onClose, children, footer, contentKey = '', still = false }: Props = $props();

  // Opacity only, so reduced motion needs nothing different.
  const arrive = (node: Element) =>
    fade(node, { duration: still ? 0 : DURATION.press, easing: easeOut });

  let dialog = $state<HTMLElement | null>(null);
  /** Only a press that began on the scrim dismisses: releasing a text
      selection outside the panel must not. */
  let pressedScrim = false;

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Tab') trapTab(event);
  }

  /**
   * Keep Tab inside the dialog.
   *
   * A modal covers the window, so tabbing out of it means moving focus to
   * things the reader cannot see or reach — the editor behind the scrim, the
   * sidebar, the browser chrome. They come back to a dialog that no longer
   * answers the keyboard.
   */
  function trapTab(event: KeyboardEvent): void {
    if (!dialog) return;

    const focusable = [
      ...dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
      )
    ].filter((el) => el.offsetParent !== null || el === document.activeElement);

    if (focusable.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }

    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = document.activeElement;

    if (event.shiftKey && (active === first || active === dialog)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /**
   * Focus the dialog on mount — or the button it marks as the answer — and give
   * the keyboard back where it was when the dialog goes.
   */
  function autofocus(node: HTMLElement) {
    const before = document.activeElement as HTMLElement | null;
    (node.querySelector<HTMLElement>('[data-autofocus]') ?? node).focus();
    return {
      destroy(): void {
        if (before?.isConnected) before.focus();
      }
    };
  }
</script>

<svelte:window onkeydown={onKeydown} />

<!-- Click-outside is a pointer convenience; keyboard users close with Escape,
     handled by the window listener above. -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
  class="scrim"
  role="presentation"
  onpointerdown={(e) => (pressedScrim = e.target === e.currentTarget)}
  onclick={() => pressedScrim && onClose()}
  in:scrimIn
  out:scrimOut
>
  <div
    class="modal"
    role="dialog"
    aria-modal="true"
    aria-label={title}
    tabindex="-1"
    bind:this={dialog}
    use:autofocus
    onclick={(e) => e.stopPropagation()}
    in:modalIn
    out:modalOut
  >
    <header>
      {#key contentKey}
        <h2 in:arrive>{title}</h2>
      {/key}
      <button class="icon-btn" aria-label={t('common.close')} onclick={onClose}>
        <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
          <path
            d="M3.5 3.5l7 7M10.5 3.5l-7 7"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </header>

    <div class="body">
      {#key contentKey}
        <div class="content" in:arrive>
          {@render children()}
        </div>
      {/key}
    </div>

    {#if footer}
      <footer>{@render footer()}</footer>
    {/if}
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--sp-5);
    background: var(--scrim);
    backdrop-filter: blur(3px);
  }

  .modal {
    width: min(460px, 100%);
    max-height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-l);
    box-shadow: var(--shadow-panel);
    outline: none;
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--sp-3) var(--sp-4);
    border-bottom: 1px solid var(--border);
  }

  h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--fg-ui);
    min-width: 0;
    overflow-wrap: anywhere;
  }

  header .icon-btn {
    flex-shrink: 0;
    margin-left: auto;
  }

  .body {
    padding: var(--sp-4);
    overflow-y: auto;
  }

  footer {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
    padding: var(--sp-3) var(--sp-4);
    border-top: 1px solid var(--border);
  }
</style>
