import { describe, expect, it, vi } from 'vitest';
import {
  computeTabRailWheelScrollDelta,
  handleTabBarWheelEvent,
  installTabBarWheelScroll,
  resolveTabBarScrollContainer,
  type TabBarWheelEventLike,
} from '@/utils/tabBarWheelScroll';

interface MockElement {
  id: string;
  classes: Set<string>;
  attrs: Map<string, string>;
  parentElement: MockElement | null;
  children: MockElement[];
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  classList: { contains: (name: string) => boolean };
  getAttribute: (name: string) => string | null;
  closest: (selector: string) => MockElement | null;
  querySelector: (selector: string) => MockElement | null;
}

function matchesSingleSelector(el: MockElement, selector: string): boolean {
  const s = selector.trim();
  if (s.startsWith('.')) return el.classes.has(s.slice(1));
  if (s.startsWith('#')) return el.id === s.slice(1);
  const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(s);
  if (attrMatch) {
    const [, name, value] = attrMatch;
    if (value === undefined) return el.attrs.has(name);
    return el.attrs.get(name) === value;
  }
  return false;
}

function matchesSelector(el: MockElement, selectorList: string): boolean {
  return selectorList.split(',').some((part) => matchesSingleSelector(el, part));
}

function createEl(opts: {
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  scrollWidth?: number;
  clientWidth?: number;
  scrollLeft?: number;
  parent?: MockElement | null;
} = {}): MockElement {
  const classes = new Set(opts.classes ?? []);
  const attrs = new Map(Object.entries(opts.attrs ?? {}));
  const el: MockElement = {
    id: opts.id ?? '',
    classes,
    attrs,
    parentElement: opts.parent ?? null,
    children: [],
    scrollLeft: opts.scrollLeft ?? 0,
    scrollWidth: opts.scrollWidth ?? 200,
    clientWidth: opts.clientWidth ?? 200,
    classList: {
      contains: (name: string) => classes.has(name),
    },
    getAttribute: (name: string) => attrs.get(name) ?? null,
    closest(selector: string) {
      let cur: MockElement | null = el;
      while (cur) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector: string) {
      const stack = [...el.children];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (matchesSelector(node, selector)) return node;
        stack.push(...node.children);
      }
      return null;
    },
  };
  if (opts.parent) {
    opts.parent.children.push(el);
  }
  return el;
}

function createWheelEvent(
  target: EventTarget | null,
  overrides: Partial<TabBarWheelEventLike> = {},
): TabBarWheelEventLike {
  const ev: TabBarWheelEventLike = {
    target,
    deltaX: 0,
    deltaY: 100,
    deltaMode: 0,
    ctrlKey: false,
    defaultPrevented: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    ...overrides,
  };
  return ev;
}

describe('tabBarWheelScroll', () => {
  it('computes scaled horizontal deltas for vertical wheel input and preserves native horizontal swipes', () => {
    expect(computeTabRailWheelScrollDelta(0, 120, 0)).toBe(120);
    expect(computeTabRailWheelScrollDelta(0, -3, 1)).toBe(-72);
    expect(computeTabRailWheelScrollDelta(0, 1, 2)).toBe(160);
    expect(computeTabRailWheelScrollDelta(48, 12, 0)).toBe(0);
    expect(computeTabRailWheelScrollDelta(-20, 20, 0)).toBe(0);
    expect(computeTabRailWheelScrollDelta(0, 0, 0)).toBe(0);
  });

  it('leaves wheel handling inside a TabRail to the component', () => {
    const rail = createEl({ attrs: { 'data-mp-tab-rail': '' } });
    const scroller = createEl({
      classes: ['mp-rail-scroll'],
      attrs: { role: 'tablist' },
      parent: rail,
      scrollWidth: 600,
      clientWidth: 300,
      scrollLeft: 0,
    });
    const tab = createEl({ classes: ['mp-rail-tab'], parent: scroller });
    const event = createWheelEvent(tab as unknown as EventTarget, { deltaY: 100 });

    expect(resolveTabBarScrollContainer(tab as unknown as EventTarget)).toBeNull();
    expect(handleTabBarWheelEvent(event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(scroller.scrollLeft).toBe(0);
  });

  it('scrolls overflowing .mp-rail-scroll containers horizontally from child tabs or outer .mp-rail wrapper', () => {
    const rail = createEl({ classes: ['mp-rail'], attrs: { role: 'tablist' } });
    const scroller = createEl({
      classes: ['mp-rail-scroll'],
      parent: rail,
      scrollWidth: 640,
      clientWidth: 320,
      scrollLeft: 40,
    });
    const tab = createEl({ classes: ['mp-rail-tab'], attrs: { role: 'tab' }, parent: scroller });

    const evFromTab = createWheelEvent(tab as unknown as EventTarget, { deltaY: 100 });
    expect(handleTabBarWheelEvent(evFromTab)).toBe(true);
    expect(evFromTab.defaultPrevented).toBe(true);
    expect(scroller.scrollLeft).toBe(140);

    // Hovering on outer .mp-rail padding also resolves and scrolls inner .mp-rail-scroll
    const evFromRail = createWheelEvent(rail as unknown as EventTarget, { deltaY: 50 });
    expect(handleTabBarWheelEvent(evFromRail)).toBe(true);
    expect(evFromRail.defaultPrevented).toBe(true);
    expect(scroller.scrollLeft).toBe(190);
  });

  it('supports .mp-tabs, .mp-segmented, #tab-bar-area, role=tablist, and data-tab-wheel-scroll containers', () => {
    const containers = [
      createEl({ classes: ['mp-tabs'], scrollWidth: 500, clientWidth: 250 }),
      createEl({ classes: ['mp-segmented'], scrollWidth: 500, clientWidth: 250 }),
      createEl({ id: 'tab-bar-area', scrollWidth: 500, clientWidth: 250 }),
      createEl({ attrs: { role: 'tablist' }, scrollWidth: 500, clientWidth: 250 }),
      createEl({ attrs: { 'data-tab-wheel-scroll': 'true' }, scrollWidth: 500, clientWidth: 250 }),
    ];

    for (const container of containers) {
      const child = createEl({ parent: container });
      const textNode = { parentElement: child } as unknown as EventTarget;
      const ev = createWheelEvent(textNode, { deltaY: 80 });
      expect(handleTabBarWheelEvent(ev)).toBe(true);
      expect(ev.defaultPrevented).toBe(true);
      expect(container.scrollLeft).toBe(80);
    }
  });

  it('clamps scrollLeft at start/end boundaries while still preventing outer page scroll', () => {
    const scroller = createEl({
      classes: ['mp-rail-scroll'],
      scrollWidth: 400,
      clientWidth: 300,
      scrollLeft: 100,
    });

    const atEnd = createWheelEvent(scroller as unknown as EventTarget, { deltaY: 120 });
    expect(handleTabBarWheelEvent(atEnd)).toBe(true);
    expect(atEnd.defaultPrevented).toBe(true);
    expect(scroller.scrollLeft).toBe(100);

    scroller.scrollLeft = 0;
    const atStart = createWheelEvent(scroller as unknown as EventTarget, { deltaY: -120 });
    expect(handleTabBarWheelEvent(atStart)).toBe(true);
    expect(atStart.defaultPrevented).toBe(true);
    expect(scroller.scrollLeft).toBe(0);
  });

  it('preserves native trackpad horizontal gestures, browser zoom, and normal page vertical scrolling', () => {
    const scroller = createEl({
      classes: ['mp-rail-scroll'],
      scrollWidth: 600,
      clientWidth: 300,
      scrollLeft: 50,
    });

    // Native trackpad horizontal swipe
    const trackpad = createWheelEvent(scroller as unknown as EventTarget, { deltaX: 40, deltaY: 5 });
    expect(handleTabBarWheelEvent(trackpad)).toBe(false);
    expect(trackpad.defaultPrevented).toBe(false);
    expect(scroller.scrollLeft).toBe(50);

    // Ctrl+wheel zoom
    const zoom = createWheelEvent(scroller as unknown as EventTarget, { deltaY: 100, ctrlKey: true });
    expect(handleTabBarWheelEvent(zoom)).toBe(false);
    expect(zoom.defaultPrevented).toBe(false);

    // Already prevented
    const alreadyHandled = createWheelEvent(scroller as unknown as EventTarget, {
      deltaY: 100,
      defaultPrevented: true,
    });
    expect(handleTabBarWheelEvent(alreadyHandled)).toBe(false);

    // Outside tab bar: normal vertical scroll untouched
    const pageBody = createEl({ classes: ['page-content'], scrollWidth: 800, clientWidth: 400 });
    const pageWheel = createWheelEvent(pageBody as unknown as EventTarget, { deltaY: 120 });
    expect(handleTabBarWheelEvent(pageWheel)).toBe(false);
    expect(pageWheel.defaultPrevented).toBe(false);
  });

  it('ignores non-overflowing tab bars, vertical tablists, and dropdown menus', () => {
    const nonOverflow = createEl({ classes: ['mp-tabs'], scrollWidth: 200, clientWidth: 200 });
    const nonOverflowEvent = createWheelEvent(nonOverflow as unknown as EventTarget, { deltaY: 100 });
    expect(handleTabBarWheelEvent(nonOverflowEvent)).toBe(false);
    expect(nonOverflowEvent.defaultPrevented).toBe(false);

    const verticalTabs = createEl({
      attrs: { role: 'tablist', 'aria-orientation': 'vertical' },
      scrollWidth: 400,
      clientWidth: 200,
    });
    expect(resolveTabBarScrollContainer(verticalTabs as unknown as EventTarget)).toBeNull();

    const rail = createEl({ classes: ['mp-rail'] });
    const menu = createEl({ attrs: { role: 'menu' }, parent: rail });
    const menuItem = createEl({ parent: menu });
    expect(resolveTabBarScrollContainer(menuItem as unknown as EventTarget)).toBeNull();
  });

  it('installs a non-passive wheel listener and removes it cleanly on cleanup', () => {
    let registeredListener: ((e: Event) => void) | null = null;
    let registeredOptions: AddEventListenerOptions | boolean | undefined;

    const fakeDoc = {
      addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'wheel' && typeof listener === 'function') {
          registeredListener = listener;
          registeredOptions = opts;
        }
      }),
      removeEventListener: vi.fn(),
    };

    const cleanup = installTabBarWheelScroll(fakeDoc as unknown as Document);
    expect(fakeDoc.addEventListener).toHaveBeenCalledTimes(1);
    expect(registeredOptions).toEqual({ passive: false });

    const scroller = createEl({ classes: ['mp-tabs'], scrollWidth: 500, clientWidth: 200 });
    const ev = createWheelEvent(scroller as unknown as EventTarget, { deltaY: 60 });
    registeredListener!(ev as unknown as Event);
    expect(scroller.scrollLeft).toBe(60);
    expect(ev.defaultPrevented).toBe(true);

    cleanup();
    expect(fakeDoc.removeEventListener).toHaveBeenCalledWith('wheel', registeredListener);
  });
});
