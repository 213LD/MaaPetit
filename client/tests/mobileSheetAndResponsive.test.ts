import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileSheet } from '@/components/shell/MobileSheet';
import { useDropdownPosition } from '@/components/ui/SelectDropdown';
import { SwitchButton } from '@/components/FormControls';
import { ScheduleButton } from '@/components/toolbar/ScheduleButton';
import cn from '@/i18n/locales/zh-CN';
import tw from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en-US';
import ja from '@/i18n/locales/ja-JP';
import ko from '@/i18n/locales/ko-KR';
import { makeWorkbenchDom } from './stubs/workbenchDom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;

beforeEach(async () => {
  dom = makeWorkbenchDom();
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', Object.assign(dom.document.defaultView, { clearTimeout, setTimeout }));
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '0px' }));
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

describe('MobileSheet modal focus stack, a11y, and gesture safety', () => {
  it('uses aria-labelledby for JSX titles instead of falling back to common.close', async () => {
    await render(
      React.createElement(
        MobileSheet,
        {
          open: true,
          onClose: vi.fn(),
          title: React.createElement('span', null, '最近关闭'),
        },
        React.createElement('button', { type: 'button' }, 'Restore'),
      ),
    );

    const dialog = dom.document.body.elements('section').find((el) => el.getAttribute('role') === 'dialog');
    expect(dialog).toBeDefined();
    expect(dialog?.getAttribute('aria-label')).toBeNull();
    const labelledBy = dialog?.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    const titleEl = dom.document.body.elements('div').find((el) => el.getAttribute('id') === labelledBy);
    expect(titleEl?.textContent).toContain('最近关闭');
  });

  it('closes only the topmost nested modal on Escape before closing parent MobileSheet', async () => {
    const onSheetClose = vi.fn();
    const onNestedClose = vi.fn();

    function Harness() {
      const [sheetOpen, setSheetOpen] = React.useState(true);
      const [nestedOpen, setNestedOpen] = React.useState(true);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          MobileSheet,
          {
            open: sheetOpen,
            onClose: () => {
              onSheetClose();
              setSheetOpen(false);
            },
            title: 'Parent Sheet',
          },
          React.createElement('button', { type: 'button' }, 'Inside Sheet'),
        ),
        React.createElement(
          MobileSheet,
          {
            open: nestedOpen,
            onClose: () => {
              onNestedClose();
              setNestedOpen(false);
            },
            title: 'Nested Confirm',
          },
          React.createElement('button', { type: 'button' }, 'Confirm'),
        ),
      );
    }

    await render(React.createElement(Harness));

    await React.act(async () => {
      dom.document.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });

    expect(onNestedClose).toHaveBeenCalledTimes(1);
    expect(onSheetClose).toHaveBeenCalledTimes(0);

    await React.act(async () => {
      dom.document.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });

    expect(onSheetClose).toHaveBeenCalledTimes(1);
  });

  it('keeps sibling portal clicks from bubbling into a clickable parent row', async () => {
    const onRowSelect = vi.fn();
    const onSheetClose = vi.fn();

    await render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'div',
          { onClick: onRowSelect },
          React.createElement('span', null, 'Task Row'),
        ),
        React.createElement(
          MobileSheet,
          { open: true, onClose: onSheetClose, title: 'Task Actions' },
          React.createElement('button', { type: 'button', onClick: onSheetClose }, 'Rename'),
        ),
      ),
    );

    const renameBtn = dom.document.body.elements('button').find((el) => el.textContent.trim() === 'Rename');
    expect(renameBtn).toBeDefined();
    await React.act(async () => {
      renameBtn!.click();
    });

    expect(onSheetClose).toHaveBeenCalledTimes(1);
    expect(onRowSelect).toHaveBeenCalledTimes(0);
  });

  it('ignores Escape during IME composition in useDropdownPosition and closes once composition ends', async () => {
    const onClose = vi.fn();

    function DropdownHarness() {
      const triggerRef = React.useRef<HTMLButtonElement>(null);
      const menuRef = React.useRef<HTMLDivElement>(null);
      useDropdownPosition({
        open: true,
        triggerRef,
        menuRef,
        onClose,
      });
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'button',
          {
            ref: (node: HTMLButtonElement | null) => {
              if (node && typeof node.getBoundingClientRect !== 'function') {
                const stub = node as unknown as {
                  getBoundingClientRect: () => DOMRect;
                  closest: () => null;
                };
                stub.getBoundingClientRect = () =>
                  ({ top: 100, bottom: 132, left: 20, right: 160, width: 140, height: 32 }) as DOMRect;
                stub.closest = () => null;
              }
              triggerRef.current = node;
            },
            type: 'button',
          },
          'Trigger',
        ),
        React.createElement('div', { ref: menuRef }, 'Menu'),
      );
    }

    await render(React.createElement(DropdownHarness));

    await React.act(async () => {
      dom.document.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        isComposing: true,
        keyCode: 229,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });
    expect(onClose).toHaveBeenCalledTimes(0);

    await React.act(async () => {
      dom.document.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        isComposing: false,
        keyCode: 27,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('exposes switch semantics on SwitchButton and preserves desktop ScheduleButton accessible name', async () => {
    await render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(SwitchButton, {
          value: true,
          ariaLabel: '定时任务',
          onChange: vi.fn(),
        }),
        React.createElement(ScheduleButton, {
          desktopHeaderMode: true,
          enabledCount: 2,
          nextScheduleLabel: '08:30',
          scheduleExecution: null,
          showPanel: false,
          onToggle: vi.fn(),
        }),
        React.createElement(ScheduleButton, {
          desktopHeaderMode: true,
          compactIconOnly: true,
          enabledCount: 2,
          nextScheduleLabel: '08:30',
          scheduleExecution: null,
          showPanel: false,
          onToggle: vi.fn(),
        }),
      ),
    );

    const switchEl = dom.document.body.elements('button').find((el) => el.getAttribute('role') === 'switch');
    expect(switchEl?.getAttribute('aria-checked')).toBe('true');
    expect(switchEl?.getAttribute('aria-label')).toBe('定时任务');

    const triggers = dom.document.body
      .elements('button')
      .filter((el) => el.getAttribute('data-schedule-trigger') === 'true');
    expect(triggers).toHaveLength(2);
    expect(triggers[0].getAttribute('aria-label')).toBeNull();
    expect(triggers[0].textContent).toContain('08:30');
    expect(triggers[1].getAttribute('aria-label')).toContain('08:30');
    expect(triggers[1].getAttribute('aria-label')).toContain('(2)');
  });

  it('marks the desktop ScheduleButton label for narrow-window collapse while keeping title and badge', async () => {
    await render(
      React.createElement(ScheduleButton, {
        desktopHeaderMode: true,
        enabledCount: 2,
        nextScheduleLabel: '08:30',
        scheduleExecution: null,
        showPanel: false,
        onToggle: vi.fn(),
      }),
    );

    const trigger = dom.document.body
      .elements('button')
      .find((el) => el.getAttribute('data-schedule-trigger') === 'true');
    expect(trigger).toBeDefined();
    expect(trigger?.getAttribute('title')).toContain('08:30');
    const spans = trigger?.elements('span') ?? [];
    const label = spans.find((el) => el.textContent === '08:30');
    expect(label?.className).toContain('mp-header-action-label');
    expect(label?.className).not.toContain('sm:inline');
    expect(spans.some((el) => el.textContent === '2')).toBe(true);
  });

  it('defines all redesign.mobile keys across all 5 locales', () => {
    const baseKeys = Object.keys(cn.redesign.mobile).sort();
    expect(baseKeys.length).toBeGreaterThan(0);
    for (const [name, locale] of [
      ['zh-TW', tw],
      ['en-US', en],
      ['ja-JP', ja],
      ['ko-KR', ko],
    ] as const) {
      expect(Object.keys(locale.redesign.mobile).sort(), name).toEqual(baseKeys);
      for (const key of baseKeys) {
        expect(
          locale.redesign.mobile[key as keyof typeof cn.redesign.mobile].trim().length,
          `${name}.${key}`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
