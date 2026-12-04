import { dropTarget } from '../stores/dropTarget.svelte';
import { tabs, type PaneId } from '../stores/tabs.svelte';

/**
 * Dragging a tab into the other half of the window.
 *
 * By pointer events rather than HTML5 drag and drop: the window takes dropped
 * files natively (`dragDropEnabled`), and on Windows that switches HTML5 drag
 * and drop off inside the webview altogether.
 */

/** Travel before a press becomes a drag, so that a click stays a click. */
const THRESHOLD = 5;

/** The pane under a point that would take this tab, or null. */
function paneAt(x: number, y: number, id: string): PaneId | null {
  const element = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-pane]');
  if (!element) return null;
  const pane = Number(element.dataset.pane) as PaneId;
  const tab = tabs.tabs.find((t) => t.id === id);
  if (!tab || tab.pane === pane || tabs.previewPane === pane) return null;
  return pane;
}

export function startTabDrag(event: PointerEvent, id: string): void {
  // Touch scrolls the strip; the close button is its own target.
  if (event.button !== 0 || event.pointerType === 'touch') return;
  if ((event.target as Element).closest('button')) return;

  const source = event.currentTarget as HTMLElement;
  const { pointerId, clientX, clientY } = event;
  let dragging = false;

  const move = (e: PointerEvent): void => {
    if (e.pointerId !== pointerId) return;
    if (!dragging) {
      if (Math.hypot(e.clientX - clientX, e.clientY - clientY) < THRESHOLD) return;
      dragging = true;
      document.documentElement.classList.add('tab-dragging');
      source.classList.add('dragged');
    }
    dropTarget.pane = paneAt(e.clientX, e.clientY, id);
  };

  const end = (): void => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', key, true);
    document.documentElement.classList.remove('tab-dragging');
    source.classList.remove('dragged');
    dropTarget.pane = null;
  };

  const up = (e: PointerEvent): void => {
    if (e.pointerId !== pointerId) return;
    const target = dragging ? paneAt(e.clientX, e.clientY, id) : null;
    end();
    if (target === null) return;
    const index = tabs.tabs.findIndex((tab) => tab.id === id);
    if (index >= 0) tabs.moveToPane(index, target);
  };

  const cancel = (e: PointerEvent): void => {
    if (e.pointerId === pointerId) end();
  };

  const key = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    end();
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('keydown', key, true);
}
