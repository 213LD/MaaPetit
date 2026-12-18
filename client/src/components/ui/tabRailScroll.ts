export interface TabRailScrollCalcInput {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  itemLeft: number;
  itemWidth: number;
  padding?: number;
}

/** Compute the horizontal scrollLeft needed to bring one tab fully into view. */
export function computeTabRailScrollLeftForItem({
  scrollLeft,
  clientWidth,
  scrollWidth,
  itemLeft,
  itemWidth,
  padding = 12,
}: TabRailScrollCalcInput): number {
  const maxScroll = Math.max(0, scrollWidth - clientWidth);
  if (maxScroll <= 0 || clientWidth <= 0 || itemWidth <= 0) {
    return 0;
  }
  const current = Math.max(0, Math.min(maxScroll, scrollLeft));
  const itemRight = itemLeft + itemWidth;
  if (itemLeft < current) {
    return Math.max(0, Math.min(maxScroll, itemLeft - padding));
  }
  if (itemRight > current + clientWidth) {
    return Math.max(0, Math.min(maxScroll, itemRight - clientWidth + padding));
  }
  return current;
}

/**
 * Resolve the next scroll target for a wheel gesture. Returns null when the rail cannot move
 * any further in the requested direction, so the event can fall through to normal page scroll.
 */
export function resolveTabRailWheelTarget(
  currentTarget: number,
  delta: number,
  maxScroll: number,
): number | null {
  if (delta === 0 || maxScroll <= 0) return null;
  const current = Math.max(0, Math.min(maxScroll, currentTarget));
  const next = Math.max(0, Math.min(maxScroll, current + delta));
  return Math.abs(next - current) < 0.5 ? null : next;
}
