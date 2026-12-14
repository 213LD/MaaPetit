import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => {
  let cursor = 0;
  const slots: Array<{ current?: unknown; cleanup?: () => void }> = [];
  const effects: Array<() => void> = [];
  return {
    begin() { cursor = 0; },
    flush() { while (effects.length) effects.shift()!(); },
    clear() { for (const slot of slots) slot.cleanup?.(); slots.length = 0; effects.length = 0; },
    useRef(value: unknown) {
      const index = cursor++;
      slots[index] ??= { current: value };
      return slots[index];
    },
    useEffect(effect: () => (() => void) | undefined) {
      const index = cursor++;
      if (!slots[index]) {
        slots[index] = {};
        effects.push(() => { slots[index].cleanup = effect(); });
      }
    },
  };
});

const notifier = vi.hoisted(() => ({
  fetch: vi.fn(),
  dispatch: vi.fn(),
  settings: {
    delivery: { enable: true },
    configs: [{ id: 'hook', type: 'customWebhook', url: 'https://example.com', headers: '', body: '' }],
  },
  windowListeners: new Map<string, () => void>(),
  documentListeners: new Map<string, () => void>(),
}));

vi.mock('react', () => ({ useRef: hookHarness.useRef, useEffect: hookHarness.useEffect }));
vi.mock('@/stores/appStore', () => ({ useAppStore: { getState: () => ({ externalNotification: notifier.settings }) } }));
vi.mock('@/utils/paths', () => ({ isTauri: () => true }));
vi.mock('@/utils/sendExternalNotification', () => ({ dispatchExternalNotification: notifier.dispatch }));
vi.mock('@/utils/notificationConfig', () => ({
  getConfiguredExternalNotificationConfigs: (settings: typeof notifier.settings) =>
    settings.delivery.enable ? settings.configs.filter((config) => config.url.trim()) : [],
}));
vi.mock('@/services/aggregatorService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/aggregatorService')>();
  return {
    ...actual,
    aggregatorFetch: notifier.fetch,
    aggregatorWindowKey: () => 'shop_items',
  };
});
vi.mock('@/utils/logger', () => ({ loggers: { app: { warn: vi.fn() } } }));

import { useAggregatorItemSubscriptionNotifier } from '@/utils/useAggregatorItemSubscriptionNotifier';

const storageKey = 'maapetit.aggregator.itemSubscriptions';

afterEach(() => {
  hookHarness.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  notifier.windowListeners.clear();
  notifier.documentListeners.clear();
  notifier.settings.delivery.enable = true;
});

describe('aggregator item subscription notifier', () => {
  it('backs off after a successful notification cannot be saved and ignores focus until retry time', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(Date.parse('2026-12-14T09:00:00+08:00'));
    const subscription = { id: 'due', itemName: '小麦', remindAt: Date.now() - 1 };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === storageKey ? JSON.stringify([subscription]) : null,
      setItem: () => { throw new Error('quota exceeded'); },
    });
    vi.stubGlobal('window', {
      setInterval,
      clearInterval,
      addEventListener: (name: string, listener: () => void) => notifier.windowListeners.set(name, listener),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: (name: string, listener: () => void) => notifier.documentListeners.set(name, listener),
      removeEventListener: vi.fn(),
    });
    notifier.fetch.mockResolvedValue({
      stale: false,
      windowKey: 'shop_items',
      data: { items: [{ id: 1, item_name: '小麦', star_code: 'AA11BB22' }] },
    });
    notifier.dispatch.mockResolvedValue(true);

    hookHarness.begin();
    useAggregatorItemSubscriptionNotifier();
    hookHarness.flush();
    await vi.advanceTimersByTimeAsync(0);

    expect(notifier.fetch).toHaveBeenCalledTimes(1);
    expect(notifier.dispatch).toHaveBeenCalledTimes(1);
    expect(notifier.fetch.mock.calls[0][0]).not.toHaveProperty('forceRefresh', true);

    notifier.windowListeners.get('focus')?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(notifier.fetch).toHaveBeenCalledTimes(1);
    expect(notifier.dispatch).toHaveBeenCalledTimes(1);
  });

  it('rechecks notification settings after completing the shop lookup', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(Date.parse('2026-12-14T09:00:00+08:00'));
    const subscription = { id: 'due', itemName: '小麦', remindAt: Date.now() - 1 };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === storageKey ? JSON.stringify([subscription]) : null,
      setItem: vi.fn(),
    });
    vi.stubGlobal('window', {
      setInterval,
      clearInterval,
      addEventListener: (name: string, listener: () => void) => notifier.windowListeners.set(name, listener),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: (name: string, listener: () => void) => notifier.documentListeners.set(name, listener),
      removeEventListener: vi.fn(),
    });
    notifier.fetch.mockImplementation(async () => {
      notifier.settings.delivery.enable = false;
      return { stale: false, windowKey: 'shop_items', data: { items: [] } };
    });
    notifier.dispatch.mockImplementation(async (configs: unknown[]) => configs.length > 0);

    hookHarness.begin();
    useAggregatorItemSubscriptionNotifier();
    hookHarness.flush();
    await vi.advanceTimersByTimeAsync(0);

    expect(notifier.dispatch).toHaveBeenCalledWith(
      [],
      expect.any(String),
      expect.any(String),
      'run',
      { multilineContent: true },
    );
  });
});
