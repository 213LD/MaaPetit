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
  begin: vi.fn(),
  windowListeners: new Map<string, () => void>(),
  documentListeners: new Map<string, () => void>(),
}));

vi.mock('react', () => ({ useRef: hookHarness.useRef, useEffect: hookHarness.useEffect }));
vi.mock('@/utils/paths', () => ({ isTauri: () => true }));
vi.mock('@/services/aggregatorService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/aggregatorService')>();
  return {
    ...actual,
    aggregatorFetch: notifier.fetch,
    aggregatorWindowKey: () => 'shop_items',
  };
});
vi.mock('@/utils/logger', () => ({ loggers: { app: { warn: vi.fn() } } }));

vi.mock('@/components/app/subscriptionNotifications/subscriptionNotification', () => ({
  beginSubscriptionNotification: notifier.begin,
}));

import { useAggregatorItemSubscriptionNotifier } from '@/components/app/subscriptionNotifications/useAggregatorItemSubscriptionNotifier';

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  beginNotificationDispatch: vi.fn(() => 7),
  finishNotificationDispatch: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@/stores/appStore', () => ({ useAppStore: { getState: () => bridge } }));

describe('subscription receipts', () => {
  async function start() {
    const { beginSubscriptionNotification } = await vi.importActual<
      typeof import('@/components/app/subscriptionNotifications/subscriptionNotification')
    >('@/components/app/subscriptionNotifications/subscriptionNotification');
    bridge.invoke.mockResolvedValueOnce({ token: 'once', recipients: [{ id: 'wx', type: 'clawbotLive' }] });
    return (await beginSubscriptionNotification('shopping'))!;
  }

  it.each(['unknown', 'partial'] as const)('does not retry a %s submission or report success', async (status) => {
    const plan = await start();
    const receipt = { id: 'wx', type: 'clawbotLive', status, success: false, safeErrorCode: 'weixin_candidate' };
    bridge.invoke.mockResolvedValueOnce([receipt]);
    expect(await plan.submit('title', 'body')).toMatchObject({ outcome: 'unconfirmed' });
    expect(bridge.finishNotificationDispatch).toHaveBeenCalledWith(7, [receipt], 'run');
  });

  it('keeps revoked targets retryable and closes their pending history', async () => {
    const plan = await start();
    bridge.invoke.mockResolvedValueOnce([]);
    expect(await plan.submit('title', 'body')).toMatchObject({ outcome: 'notAccepted' });
    expect(bridge.finishNotificationDispatch).toHaveBeenCalledWith(7, [
      expect.objectContaining({ id: 'wx', status: 'not_attempted', success: false }),
    ], 'run');
  });

  it('does not resubmit after losing the host reply', async () => {
    const plan = await start();
    bridge.invoke.mockRejectedValueOnce(new Error('IPC interrupted'));
    expect(await plan.submit('title', 'body')).toMatchObject({ outcome: 'unconfirmed' });
    expect(bridge.finishNotificationDispatch).toHaveBeenCalledWith(7, [
      expect.objectContaining({ id: 'wx', status: 'unknown', success: false }),
    ], 'run');
  });
});

const storageKey = 'maapetit.aggregator.itemSubscriptions';

afterEach(() => {
  hookHarness.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  notifier.windowListeners.clear();
  notifier.documentListeners.clear();
});

describe('aggregator item subscription notifier', () => {
  it('backs off when the pending state cannot be saved before sending', async () => {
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
    notifier.begin.mockResolvedValue({ requestId: 'request', submit: notifier.dispatch, cancel: vi.fn() });
    notifier.dispatch.mockResolvedValue({ outcome: 'accepted' });

    hookHarness.begin();
    useAggregatorItemSubscriptionNotifier();
    hookHarness.flush();
    await vi.advanceTimersByTimeAsync(0);

    expect(notifier.fetch).toHaveBeenCalledTimes(1);
    expect(notifier.dispatch).not.toHaveBeenCalled();
    expect(notifier.fetch.mock.calls[0][0]).not.toHaveProperty('forceRefresh', true);

    notifier.windowListeners.get('focus')?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(notifier.fetch).toHaveBeenCalledTimes(1);
    expect(notifier.dispatch).not.toHaveBeenCalled();
  });

  it.each([false, 'unconfirmed'] as const)('persists only attempted reminders after a %s result', async (outcome) => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(Date.parse('2026-12-14T09:00:00+08:00'));
    const subscription = { id: 'due', itemName: '小麦', remindAt: Date.now() - 1 };
    let saved = JSON.stringify([subscription]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === storageKey ? saved : null,
      setItem: vi.fn((_key, value: string) => { saved = value; }),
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
    notifier.fetch.mockResolvedValue({ stale: false, windowKey: 'shop_items', data: { items: [] } });
    notifier.begin.mockResolvedValue({ requestId: 'request', submit: notifier.dispatch, cancel: vi.fn() });
    notifier.dispatch.mockResolvedValue({ outcome: outcome === false ? 'notAccepted' : outcome });

    hookHarness.begin();
    useAggregatorItemSubscriptionNotifier();
    hookHarness.flush();
    await vi.advanceTimersByTimeAsync(0);

    expect(notifier.begin).toHaveBeenCalledWith('shopping');
    expect(notifier.dispatch).toHaveBeenCalledWith(expect.any(String), expect.any(String));
    if (outcome === false) {
      expect(localStorage.setItem).toHaveBeenCalledTimes(2);
      expect(JSON.parse(saved)).toEqual([subscription]);
    } else {
      const [key, value] = vi.mocked(localStorage.setItem).mock.calls[0];
      expect(key).toBe(storageKey);
      expect(JSON.parse(value)).toEqual([{ ...subscription, sentAt: Date.now(), unconfirmed: true, pendingRequestId: 'request' }]);
      hookHarness.clear();
      hookHarness.begin();
      useAggregatorItemSubscriptionNotifier();
      hookHarness.flush();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(notifier.dispatch).toHaveBeenCalledTimes(1);
    }
  });
});
