import type { PaneId } from './tabs.svelte';

/** The pane something being dragged would land in, so it can show itself. */
class DropTarget {
  pane = $state<PaneId | null>(null);
}

export const dropTarget = new DropTarget();
