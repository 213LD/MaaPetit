import { describe, expect, it } from 'vitest';
import type { ChannelDeliveryResult, DeliveryHistory } from '@/stores/types';
import { beginDelivery, finishDelivery, normalizeDeliveryResult } from '@/utils/notificationDeliveryHistory';

const initial: DeliveryHistory = { generation: 0, pendingTests: new Map(), channels: {}, latest: null };

function accepted(id: string): ChannelDeliveryResult {
  return {
    id, type: 'qqBot', success: true, error: null, status: 'accepted', phase: 'finished',
    acceptedSegments: 1, totalSegments: 1, currentSegment: { index: 1, state: 'accepted' },
    safeErrorCode: null,
  };
}

describe('delivery history', () => {
  it('keeps the latest attempt globally and per channel when run and test return out of order', () => {
    let history = beginDelivery(initial, ['qq', 'webhook'], 'run');
    history = beginDelivery(history, ['qq'], 'test');
    const uncertain = { ...accepted('qq'), success: false, status: 'unknown' as const };
    history = finishDelivery(history, 2, [uncertain], 'test', 2);
    history = finishDelivery(history, 1, [accepted('qq'), accepted('webhook')], 'run', 3);
    expect(history.latest?.results).toEqual([uncertain]);
    expect(history.channels.qq.result?.status).toBe('unknown');
    expect(history.channels.webhook.result?.status).toBe('accepted');
  });

  it('ignores old test results once a newer run starts', () => {
    let history = beginDelivery(initial, ['qq'], 'test');
    history = beginDelivery(history, ['qq'], 'run');
    history = finishDelivery(history, 1, [accepted('qq')], 'test', 2);
    expect(history.latest).toBeNull();
    expect(history.channels.qq.result).toBeNull();
  });

  it('keeps a manual test pending even after a newer run finishes', () => {
    let history = beginDelivery(initial, ['qq'], 'test');
    history = beginDelivery(history, ['qq'], 'run');
    const runResult = accepted('qq');
    history = finishDelivery(history, 2, [runResult], 'run', 2);
    expect(history.pendingTests.has('qq')).toBe(true);
    history = finishDelivery(history, 1, [], 'test', 3);
    expect(history.pendingTests.has('qq')).toBe(false);
    expect(history.channels.qq.result).toBe(runResult);
  });

  it('supports legacy results without guessing segment totals or exposing arbitrary errors', () => {
    expect(normalizeDeliveryResult({ id: 'qq', type: 'qqBot', success: true })).toMatchObject({
      status: 'accepted', totalSegments: null, acceptedSegments: 0,
    });
    expect(normalizeDeliveryResult({ id: 'qq', type: 'qqBot', success: false, error: 'secret' })).toMatchObject({
      status: 'unknown', phase: null, error: null,
    });
    const partial = { ...accepted('qq'), success: false, status: 'partial' as const, totalSegments: 2 };
    expect(normalizeDeliveryResult(partial)).toEqual(partial);
  });
});
