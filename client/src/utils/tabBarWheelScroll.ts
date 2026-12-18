/**
 * Unified horizontal mouse-wheel scrolling for all tab bars across the app.
 *
 * Translates vertical mouse-wheel deltas into horizontal scrolling when hovering
 * an overflowing horizontal tab bar, prevents outer-page vertical scroll chaining,
 * preserves native trackpad horizontal gestures, and leaves wheel scrolling
 * outside tab bars completely untouched.
 */

export const TAB_BAR_CANDIDATE_SELECTOR =
  '.mp-rail-scroll, .mp-rail, .mp-tabs, .mp-segmented, #tab-bar-area, [role="tablist"], [data-tab-wheel-scroll="true"]';

const EXCLUDED_OVERLAY_SELECTOR = '[role="menu"], [role="listbox"]';
const TAB_RAIL_SELECTOR = '[data-mp-tab-rail]';

export interface TabBarWheelEventLike {
  target: EventTarget | null;
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey?: boolean;
  defaultPrevented: boolean;
  preventDefault(): void;
}

/** Translate vertical mouse-wheel deltas into horizontal scroll offsets when a tab rail overflows. */
export function computeTabRailWheelScrollDelta(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
): number {
  if (deltaY === 0) return 0;
  if (deltaX !== 0 && Math.abs(deltaX) >= Math.abs(deltaY)) return 0;
  const scale = deltaMode === 1 ? 24 : deltaMode === 2 ? 160 : 1;
  return deltaY * scale;
}

function asElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null;
  if ('closest' in target && typeof (target as Element).closest === 'function') {
    return target as Element;
  }
  if ('parentElement' in target) {
    const parent = (target as Node).parentElement;
    if (parent && typeof parent.closest === 'function') {
      return parent;
    }
  }
  return null;
}

function isHorizontallyScrollableStyle(el: HTMLElement): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return true;
  }
  try {
    const overflowX = window.getComputedStyle(el).overflowX;
    if (!overflowX) return true;
    return overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay';
  } catch {
    return true;
  }
}

/**
 * Resolves the horizontally scrollable tab-bar container for a wheel event target,
 * or returns null when the pointer is outside a horizontal tab bar.
 */
export function resolveTabBarScrollContainer(target: EventTarget | null): HTMLElement | null {
  const start = asElement(target);
  if (!start) return null;
  if (start.closest(EXCLUDED_OVERLAY_SELECTOR)) return null;
  // TabRail owns its own smooth scrolling and edge fall-through; the document-level
  // fallback must not consume the same wheel event a second time.
  if (start.closest(TAB_RAIL_SELECTOR)) return null;

  const candidate = start.closest<HTMLElement>(TAB_BAR_CANDIDATE_SELECTOR);
  if (!candidate) return null;

  let scroller: HTMLElement = candidate;
  if (
    candidate.classList.contains('mp-rail') ||
    (candidate.getAttribute('role') === 'tablist' && !candidate.classList.contains('mp-rail-scroll'))
  ) {
    const innerRail = candidate.querySelector<HTMLElement>('.mp-rail-scroll');
    if (innerRail) {
      scroller = innerRail;
    }
  }

  if (scroller.getAttribute('aria-orientation') === 'vertical') {
    return null;
  }

  return scroller;
}

/**
 * Handles a wheel event on a horizontal tab bar.
 * Returns true when the event was intercepted and handled as horizontal scrolling.
 */
export function handleTabBarWheelEvent(event: TabBarWheelEventLike): boolean {
  if (event.defaultPrevented || event.ctrlKey) return false;

  const scroller = resolveTabBarScrollContainer(event.target);
  if (!scroller) return false;

  const maxScroll = scroller.scrollWidth - scroller.clientWidth;
  if (maxScroll <= 1) return false;
  if (!isHorizontallyScrollableStyle(scroller)) return false;

  const delta = computeTabRailWheelScrollDelta(event.deltaX, event.deltaY, event.deltaMode);
  if (delta === 0) return false;

  event.preventDefault();
  const nextScrollLeft = Math.max(0, Math.min(maxScroll, scroller.scrollLeft + delta));
  if (nextScrollLeft !== scroller.scrollLeft) {
    scroller.scrollLeft = nextScrollLeft;
  }
  return true;
}

let installed = false;

/**
 * Installs a single lightweight document-level non-passive wheel listener so every
 * horizontal tab bar across all pages supports direct mouse-wheel horizontal scrolling.
 */
export function installTabBarWheelScroll(
  target: Pick<Document, 'addEventListener' | 'removeEventListener'> | null =
    typeof document !== 'undefined' ? document : null,
): () => void {
  if (!target) return () => {};
  const isDefaultDocument = typeof document !== 'undefined' && target === document;
  if (isDefaultDocument && installed) {
    return () => {};
  }
  if (isDefaultDocument) {
    installed = true;
  }

  const onWheel = (event: Event) => {
    handleTabBarWheelEvent(event as unknown as WheelEvent);
  };

  target.addEventListener('wheel', onWheel, { passive: false });

  return () => {
    target.removeEventListener('wheel', onWheel);
    if (isDefaultDocument) {
      installed = false;
    }
  };
}
