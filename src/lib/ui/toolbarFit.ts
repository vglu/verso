/**
 * How many toolbar buttons fit in the room there is.
 *
 * Worked out from the metrics rather than by measuring the buttons: a button
 * that has moved into the overflow menu is not in the DOM to be measured, and
 * a theme cannot change these sizes (it overrides tokens, not components).
 * The numbers mirror the styles in Toolbar.svelte.
 */
export const TOOLBAR_METRICS = {
  /** A button's width. */
  tool: 26,
  /** The rule between groups, with its margins. */
  divider: 17,
  /** Flex gap between neighbours. */
  gap: 1,
  /** The least room between the last group and what is on the right. */
  spacer: 12,
  /** Left and right padding of the strip, together. */
  padding: 16
} as const;

/** Width of the first `count` buttons, dividers and gaps included. */
function widthOf(groups: readonly number[], count: number): number {
  const m = TOOLBAR_METRICS;
  let width = 0;
  let left = count;
  for (let i = 0; i < groups.length && left > 0; i++) {
    const here = Math.min(left, groups[i]!);
    if (here === 0) continue;
    if (width > 0) width += m.gap + m.divider + m.gap;
    width += here * m.tool + (here - 1) * m.gap;
    left -= here;
  }
  return width;
}

/**
 * @param groups buttons per group, in order
 * @param width the strip's `clientWidth`; 0 means not laid out yet
 * @returns how many buttons stay on the strip; the rest go in the menu
 */
export function fitToolbar(groups: readonly number[], width: number): number {
  const total = groups.reduce((sum, n) => sum + n, 0);
  if (width <= 0) return total;

  const m = TOOLBAR_METRICS;
  const room = width - m.padding;
  // The spacer is a child too, with a gap on each side of it.
  if (widthOf(groups, total) + m.spacer + 2 * m.gap <= room) return total;

  // The menu button takes its own place at the right end, past the spacer.
  const forButtons = room - m.tool - m.spacer - 2 * m.gap;
  let count = 0;
  while (count < total && widthOf(groups, count + 1) <= forButtons) count++;
  return count;
}
