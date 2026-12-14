import type { ChannelDeliveryResult, DeliveryHistory, DeliverySource } from '@/stores/types';

export function beginDelivery(history: DeliveryHistory, ids: string[], source: DeliverySource): DeliveryHistory {
  const generation = history.generation + 1;
  const channels = {
    ...history.channels,
    ...Object.fromEntries(ids.map((id) => [id, { generation, source, result: null }])),
  };
  const pendingTests = new Map(history.pendingTests);
  if (source === 'test') {
    for (const id of ids) {
      pendingTests.set(id, generation);
    }
  }
  return { ...history, generation, channels, pendingTests };
}

export function finishDelivery(history: DeliveryHistory, generation: number, results: ChannelDeliveryResult[], source: DeliverySource, at: number): DeliveryHistory {
  const channels = { ...history.channels };
  const pendingTests = new Map(history.pendingTests);
  for (const result of results) {
    if (Object.prototype.hasOwnProperty.call(channels, result.id) && channels[result.id].generation === generation) {
      channels[result.id] = { generation, source, result };
    }
  }
  if (source === 'test') {
    for (const [id, testGeneration] of pendingTests) {
      if (testGeneration === generation) pendingTests.delete(id);
    }
  }
  return {
    ...history,
    channels,
    pendingTests,
    latest: history.generation === generation ? { at, source, results } : history.latest,
  };
}

export type LegacyChannelResult = Pick<ChannelDeliveryResult, 'id' | 'type' | 'success'> & { error?: string | null };

export function normalizeDeliveryResult(result: ChannelDeliveryResult | LegacyChannelResult): ChannelDeliveryResult {
  if ('status' in result) return result;
  return {
    ...result,
    error: null,
    status: result.success ? 'accepted' : 'unknown',
    phase: result.success ? 'finished' : null,
    acceptedSegments: 0,
    totalSegments: null,
    currentSegment: { index: null, state: result.success ? 'accepted' : 'unknown' },
    safeErrorCode: null,
  };
}
