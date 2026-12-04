import { dropTarget } from '../stores/dropTarget.svelte';
import { tabs, type PaneId } from '../stores/tabs.svelte';

/** The parts of Tauri's native drag-and-drop event that are used here. */
export type FileDragEvent = {
  payload:
    | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
    | { type: 'over'; position: { x: number; y: number } }
    | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
    | { type: 'leave' };
};

/**
 * The pane a dropped file would open in: the one under the pointer, else the
 * one with the keyboard. Never the rendered half, which holds no documents.
 */
function paneFor(position: { x: number; y: number }): PaneId {
  // Native positions are in physical pixels; hit testing wants CSS pixels.
  const scale = window.devicePixelRatio || 1;
  const element = document
    .elementFromPoint(position.x / scale, position.y / scale)
    ?.closest<HTMLElement>('[data-pane]');
  const pane = element ? (Number(element.dataset.pane) as PaneId) : tabs.focusedPane;
  return pane === tabs.previewPane ? (pane === 0 ? 1 : 0) : pane;
}

/**
 * Follow files dragged over the window: show where they would land, and open
 * them there.
 */
export function followFileDrag(
  accepts: (path: string) => boolean,
  open: (path: string) => Promise<void>
): (event: FileDragEvent) => Promise<void> {
  // Only 'enter' and 'drop' say what is being dragged.
  let welcome = false;

  return async ({ payload }) => {
    if (payload.type === 'leave') {
      welcome = false;
      dropTarget.pane = null;
      return;
    }
    if (payload.type === 'enter') welcome = payload.paths.some(accepts);
    if (payload.type !== 'drop') {
      dropTarget.pane = welcome ? paneFor(payload.position) : null;
      return;
    }

    welcome = false;
    dropTarget.pane = null;
    const paths = payload.paths.filter(accepts);
    if (paths.length === 0) return;
    tabs.focusPane(paneFor(payload.position));
    for (const path of paths) await open(path);
  };
}
