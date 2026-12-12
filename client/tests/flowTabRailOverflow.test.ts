import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FlowQuickPickMenu,
  computeTabRailScrollLeftForItem,
  computeTabRailWheelScrollDelta,
} from '@/components/shell/DesktopMainWorkspace';
import { makeWorkbenchDom } from './stubs/workbenchDom';

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;

beforeEach(async () => {
  dom = makeWorkbenchDom();
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render(element: React.ReactElement) {
  await React.act(async () => root.render(element));
  dom.flushFrames();
}

describe('flow tab rail horizontal scroll helpers', () => {
  it('scrolls trailing clipped tabs fully into view without exceeding max scroll', () => {
    expect(
      computeTabRailScrollLeftForItem({
        scrollLeft: 0,
        clientWidth: 400,
        scrollWidth: 680,
        itemLeft: 560,
        itemWidth: 120,
      }),
    ).toBe(280);

    expect(
      computeTabRailScrollLeftForItem({
        scrollLeft: 0,
        clientWidth: 400,
        scrollWidth: 680,
        itemLeft: 380,
        itemWidth: 120,
      }),
    ).toBe(112);
  });

  it('scrolls leading clipped tabs back into view and leaves visible tabs unchanged', () => {
    expect(
      computeTabRailScrollLeftForItem({
        scrollLeft: 200,
        clientWidth: 400,
        scrollWidth: 680,
        itemLeft: 120,
        itemWidth: 100,
      }),
    ).toBe(108);

    expect(
      computeTabRailScrollLeftForItem({
        scrollLeft: 100,
        clientWidth: 400,
        scrollWidth: 680,
        itemLeft: 180,
        itemWidth: 100,
      }),
    ).toBe(100);
  });

  it('returns 0 when the rail does not overflow', () => {
    expect(
      computeTabRailScrollLeftForItem({
        scrollLeft: 0,
        clientWidth: 500,
        scrollWidth: 420,
        itemLeft: 300,
        itemWidth: 100,
      }),
    ).toBe(0);
  });

  it('translates vertical wheel deltas to horizontal scroll while preserving native horizontal gestures', () => {
    expect(computeTabRailWheelScrollDelta(0, 120, 0)).toBe(120);
    expect(computeTabRailWheelScrollDelta(0, -3, 1)).toBe(-72);
    expect(computeTabRailWheelScrollDelta(0, 1, 2)).toBe(160);
    expect(computeTabRailWheelScrollDelta(48, 12, 0)).toBe(0);
    expect(computeTabRailWheelScrollDelta(0, 0, 0)).toBe(0);
  });
});

describe('FlowQuickPickMenu close actions', () => {
  it('renders close buttons for closable overflowing flows without triggering selection on close', async () => {
    const onSelect = vi.fn();
    const onCloseInstance = vi.fn();
    const instances = [
      { id: 'f1', name: '日常领奖', isRunning: false },
      { id: 'f2', name: '海岸巡逻自动钓鱼', isRunning: true },
      { id: 'f3', name: 'Config 1', isRunning: false },
    ];

    await render(
      React.createElement(FlowQuickPickMenu, {
        instances,
        activeInstanceId: 'f3',
        closingTabIds: [],
        closeLabel: '关闭',
        onSelect,
        onCloseInstance,
      }),
    );

    const buttons = dom.document.body.elements('button');
    const closeF1 = buttons.find((b) => b.getAttribute('data-testid') === 'quick-pick-close-f1');
    const closeF2 = buttons.find((b) => b.getAttribute('data-testid') === 'quick-pick-close-f2');
    const closeF3 = buttons.find((b) => b.getAttribute('data-testid') === 'quick-pick-close-f3');

    expect(closeF1).toBeDefined();
    expect(closeF2).toBeUndefined(); // running flow cannot be closed
    expect(closeF3).toBeDefined();

    await React.act(async () => {
      closeF3!.click();
    });
    expect(onCloseInstance).toHaveBeenCalledTimes(1);
    expect(onCloseInstance).toHaveBeenCalledWith(instances[2]);
    expect(onSelect).not.toHaveBeenCalled();

    const selectF1 = buttons.find((b) => b.getAttribute('role') === 'menuitem' && b.textContent.includes('日常领奖'));
    expect(selectF1).toBeDefined();
    await React.act(async () => {
      selectF1!.click();
    });
    expect(onSelect).toHaveBeenCalledWith('f1');
  });

  it('hides close buttons when only one non-closing flow remains', async () => {
    await render(
      React.createElement(FlowQuickPickMenu, {
        instances: [
          { id: 'f1', name: '日常领奖', isRunning: false },
          { id: 'f2', name: 'Config 1', isRunning: false },
        ],
        activeInstanceId: 'f1',
        closingTabIds: ['f2'],
        closeLabel: '关闭',
        onSelect: vi.fn(),
        onCloseInstance: vi.fn(),
      }),
    );

    const closeButtons = dom.document.body
      .elements('button')
      .filter((b) => b.getAttribute('data-testid')?.startsWith('quick-pick-close-'));
    expect(closeButtons).toHaveLength(0);
  });
});
