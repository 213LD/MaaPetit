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
const roundMotionValue = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
const selectionTranslate = ({ x, y }: SelectionIndicatorPose) =>
  `translate3d(${roundMotionValue(x)}px, ${roundMotionValue(y)}px, 0)`;
const selectionDistance = (previous: SelectionIndicatorPose, next: SelectionIndicatorPose) =>
  Math.hypot(
    next.x + next.width / 2 - (previous.x + previous.width / 2),
    next.y + next.height / 2 - (previous.y + previous.height / 2),
  );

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
