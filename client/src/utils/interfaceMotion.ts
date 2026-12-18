const activeEntries = new WeakMap<HTMLElement, Animation>();

export function playInterfaceEntry(
  element: HTMLElement | null,
  enabled: boolean,
): Animation | null {
  if (!element) return null;

  activeEntries.get(element)?.cancel();
  activeEntries.delete(element);

  if (
    !enabled ||
    typeof window === 'undefined' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
    typeof element.animate !== 'function'
  ) {
    return null;
  }

  const animation = element.animate([
    { opacity: 0.96, transform: 'translate3d(0, 4px, 0)' },
    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
  ], {
    duration: 200,
    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
  });
  activeEntries.set(element, animation);
  return animation;
}

export interface SelectionIndicatorPose {
  x: number;
  y: number;
  width: number;
  height: number;
}

const activeSelections = new WeakMap<HTMLElement, Animation>();
/** 远距离移动会形成突兀的横扫效果，因此直接落到新选项。 */
export const MAX_SELECTION_INDICATOR_DISTANCE = 200;
const SELECTION_TRAVERSAL_BASE_DURATION = 280;
const SELECTION_TRAVERSAL_HOP_DURATION = 20;
const MAX_SELECTION_TRAVERSAL_DURATION = 480;
const SELECTION_TRAVERSAL_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const roundMotionValue = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
const selectionTranslate = ({ x, y }: SelectionIndicatorPose) =>
  `translate3d(${roundMotionValue(x)}px, ${roundMotionValue(y)}px, 0)`;
const selectionDistance = (previous: SelectionIndicatorPose, next: SelectionIndicatorPose) =>
  Math.hypot(
    next.x + next.width / 2 - (previous.x + previous.width / 2),
    next.y + next.height / 2 - (previous.y + previous.height / 2),
  );
const selectionCenter = (pose: SelectionIndicatorPose) => ({
  x: pose.x + pose.width / 2,
  y: pose.y + pose.height / 2,
});

/**
 * Returns every rendered stop between the previous and next selection in visual order.
 * The caller supplies the rendered stops, so no second navigation order has to be maintained.
 */
export function getSelectionTraversalPath<T extends { key: string }>(
  stops: readonly T[],
  previousKey: string,
  nextKey: string,
): T[] {
  const previousIndex = stops.findIndex((stop) => stop.key === previousKey);
  const nextIndex = stops.findIndex((stop) => stop.key === nextKey);
  if (previousIndex < 0 || nextIndex < 0 || previousIndex === nextIndex) return [];

  const step = nextIndex > previousIndex ? 1 : -1;
  const path: T[] = [];
  for (let index = previousIndex; ; index += step) {
    path.push(stops[index]);
    if (index === nextIndex) break;
  }
  return path;
}

/** Finds where an in-flight highlight currently belongs in the rendered order. */
export function getNearestSelectionStop<T extends { key: string; pose: SelectionIndicatorPose }>(
  stops: readonly T[],
  pose: SelectionIndicatorPose,
): T | null {
  let nearest: T | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const stop of stops) {
    const distance = selectionDistance(pose, stop.pose);
    if (distance < nearestDistance) {
      nearest = stop;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/**
 * Returns the rendered stops still ahead of an in-flight highlight. The nearest stop is only a
 * visual anchor: if the highlight has already passed it in the direction of the new target,
 * including it again would make the highlight reverse or overshoot before continuing.
 */
export function getRemainingSelectionTraversalPath<
  T extends { key: string; pose: SelectionIndicatorPose },
>(
  stops: readonly T[],
  currentPose: SelectionIndicatorPose,
  targetKey: string,
): T[] {
  const target = stops.find((stop) => stop.key === targetKey);
  if (!target) return [];

  const current = selectionCenter(currentPose);
  const targetCenter = selectionCenter(target.pose);
  const directionX = targetCenter.x - current.x;
  const directionY = targetCenter.y - current.y;
  if (Math.hypot(directionX, directionY) < 0.5) return [target];

  const anchor = getNearestSelectionStop(stops, currentPose);
  if (!anchor) return [target];

  const path = getSelectionTraversalPath(stops, anchor.key, targetKey);
  if (path.length === 0) return [target];

  const remaining = path.filter((stop) => {
    const center = selectionCenter(stop.pose);
    const projection =
      (center.x - current.x) * directionX + (center.y - current.y) * directionY;
    return projection >= 0;
  });

  if (!remaining.some((stop) => stop.key === targetKey)) remaining.push(target);
  return remaining;
}

const isSameSelectionPose = (left: SelectionIndicatorPose, right: SelectionIndicatorPose) =>
  Math.abs(left.x - right.x) < 0.5 &&
  Math.abs(left.y - right.y) < 0.5 &&
  Math.abs(left.width - right.width) < 0.5 &&
  Math.abs(left.height - right.height) < 0.5;

/**
 * Starts from the highlight's real current box, then walks the remaining stops. Consecutive
 * duplicates are collapsed so a click that interrupts an animation continues smoothly.
 */
export function composeSelectionTraversalPoses(
  current: SelectionIndicatorPose | null,
  stops: readonly SelectionIndicatorPose[],
): SelectionIndicatorPose[] {
  const poses: SelectionIndicatorPose[] = [];
  const append = (pose: SelectionIndicatorPose) => {
    const last = poses[poses.length - 1];
    if (!last || !isSameSelectionPose(last, pose)) poses.push(pose);
  };
  if (current) append(current);
  stops.forEach(append);
  return poses;
}

const getSelectionTraversalDuration = (stopCount: number) =>
  Math.min(
    MAX_SELECTION_TRAVERSAL_DURATION,
    SELECTION_TRAVERSAL_BASE_DURATION +
      Math.max(0, stopCount - 2) * SELECTION_TRAVERSAL_HOP_DURATION,
  );

/**
 * Distributes keyframe offsets by traveled distance so the highlight keeps a continuous speed
 * through the whole route. The single easing curve then shapes the complete sweep instead of
 * restarting at every navigation row.
 */
export function getSelectionTraversalOffsets(
  stops: readonly SelectionIndicatorPose[],
): number[] {
  if (stops.length <= 1) return stops.map(() => 0);

  const offsets = [0];
  for (let index = 1; index < stops.length; index += 1) {
    const previous = stops[index - 1];
    const next = stops[index];
    offsets.push(
      offsets[index - 1] +
        selectionDistance(previous, next) +
        Math.hypot(previous.width - next.width, previous.height - next.height),
    );
  }
  const total = offsets[offsets.length - 1];
  if (!(total > 0)) return stops.map((_, index) => index / (stops.length - 1));
  return offsets.map((offset) => offset / total);
}

/**
 * Sweeps the highlight through the rendered rows as one continuous motion. Stops only shape
 * the route; they are not individual animation phases, so there is no per-row easing or pause.
 */
export function playSelectionTraversal(
  element: HTMLElement | null,
  stops: readonly SelectionIndicatorPose[],
  enabled: boolean,
): Animation | null {
  if (!element) return null;

  activeSelections.get(element)?.cancel();
  activeSelections.delete(element);

  if (
    stops.length < 2 ||
    !enabled ||
    typeof window === 'undefined' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
    typeof element.animate !== 'function'
  ) {
    return null;
  }

  const target = stops[stops.length - 1];
  const offsets = getSelectionTraversalOffsets(stops);
  const keyframes: Keyframe[] = stops.map((stop, index) => ({
    transform: `${selectionTranslate(stop)} scale(${roundMotionValue(stop.width / target.width)}, ${roundMotionValue(stop.height / target.height)})`,
    offset: offsets[index],
  }));
  const animation = element.animate(keyframes, {
    duration: getSelectionTraversalDuration(stops.length),
    easing: SELECTION_TRAVERSAL_EASING,
  });
  activeSelections.set(element, animation);
  return animation;
}

export function getSelectionIndicatorTransforms(
  previous: SelectionIndicatorPose,
  next: SelectionIndicatorPose,
) {
  const scaleX = roundMotionValue(previous.width / next.width);
  const scaleY = roundMotionValue(previous.height / next.height);
  return {
    from: `${selectionTranslate(previous)} scale(${scaleX}, ${scaleY})`,
    to: `${selectionTranslate(next)} scale(1, 1)`,
  };
}

export function playSelectionIndicator(
  element: HTMLElement | null,
  previous: SelectionIndicatorPose,
  next: SelectionIndicatorPose,
  enabled: boolean,
): Animation | null {
  if (!element) return null;

  activeSelections.get(element)?.cancel();
  activeSelections.delete(element);

  if (selectionDistance(previous, next) > MAX_SELECTION_INDICATOR_DISTANCE) {
    return null;
  }

  if (
    !enabled ||
    typeof window === 'undefined' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
    typeof element.animate !== 'function'
  ) {
    return null;
  }

  const transforms = getSelectionIndicatorTransforms(previous, next);
  const animation = element.animate([
    { transform: transforms.from },
    { transform: transforms.to },
  ], {
    duration: 220,
    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
  });
  activeSelections.set(element, animation);
  return animation;
}
