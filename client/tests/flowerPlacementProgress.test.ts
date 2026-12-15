import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/stores/appStore';
import { FLOWER_INSTANCE_ID, trackFlowerProgress } from '@/services/flowerPlacementProgress';

vi.mock('@/stores/appStore', async () => {
  const { createStore } = await import('zustand/vanilla');
  const { subscribeWithSelector } = await import('zustand/middleware');
  return { useAppStore: createStore(subscribeWithSelector(() => ({ activeInstanceId: 'tab', instanceLogs: {} }))) };
});

const log = (id: string, message: string) => ({ id, message, timestamp: new Date(), type: 'focus' as const });
const reason = '已停止。缺少白百合。';
const stop = log('stop', '【自动摆阵】' + reason);
const failed = log('failed', 'Tasker.Task.Failed');

afterEach(() => {
  vi.useRealTimers();
  useAppStore.setState({ instanceLogs: {} });
});

describe('flower placement progress', () => {
  it.each([FLOWER_INSTANCE_ID, 'tab'])('retains stop details from %s across log rollover and batched failures', async id => {
    const previous = log('last', '【自动摆阵】上一轮');
    useAppStore.setState({ instanceLogs: { [id]: [stop, previous] } });
    const show = vi.fn();
    const tracker = trackFlowerProgress(show);
    useAppStore.setState({ instanceLogs: { [id]: [previous, stop, failed] } });
    useAppStore.setState({ instanceLogs: { [id]: [failed, log('late', '【自动摆阵】检查库存')] } });
    expect(await tracker.failureDetail()).toBe(reason);
    expect(show).toHaveBeenCalledExactlyOnceWith(reason);
    tracker.unsubscribe();
  });

  it('waits for the asynchronous reason after the task has failed', async () => {
    const show = vi.fn();
    const tracker = trackFlowerProgress(show);
    useAppStore.setState({ instanceLogs: { tab: [log('progress', '【自动摆阵】检查库存'), failed] } });
    expect(show).toHaveBeenCalledWith('检查库存');
    const detail = tracker.failureDetail();
    await Promise.resolve();
    useAppStore.setState({ instanceLogs: { tab: [failed, stop] } });
    expect(await detail).toBe(reason);
    tracker.unsubscribe();
  });

  it('falls back without using historical logs or messages from another tab', async () => {
    vi.useFakeTimers();
    useAppStore.setState({ instanceLogs: { tab: [stop] } });
    const show = vi.fn();
    const tracker = trackFlowerProgress(show);
    useAppStore.setState({ instanceLogs: { tab: [stop, failed], other: [stop] } });
    const detail = tracker.failureDetail();
    await vi.advanceTimersByTimeAsync(500);
    expect(await detail).toBe('');
    expect(show).not.toHaveBeenCalled();
    tracker.unsubscribe();
  });
});
