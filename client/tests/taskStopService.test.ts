import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  updateInstance: vi.fn(),
  setInstanceTaskStatus: vi.fn(),
  setInstanceCurrentTaskId: vi.fn(),
  clearScheduleExecution: vi.fn(),
  apiGet: vi.fn(),
  isTauri: vi.fn(() => false),
  projectInterface: { agent: { child_exec: 'python', child_args: [] } } as Record<string, unknown> | null,
}));

vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => ({
      projectInterface: mocks.projectInterface,
      updateInstance: mocks.updateInstance,
      setInstanceTaskStatus: mocks.setInstanceTaskStatus,
      setInstanceCurrentTaskId: mocks.setInstanceCurrentTaskId,
      clearScheduleExecution: mocks.clearScheduleExecution,
    }),
  },
}));

vi.mock('@/utils/paths', () => ({
  isTauri: mocks.isTauri,
}));

vi.mock('@/utils/backendApi', () => ({
  apiGet: mocks.apiGet,
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  getApiBase: vi.fn(() => 'http://127.0.0.1:12701/api'),
}));

vi.mock('@/utils/logger', () => {
  const noop = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    createLogger: () => noop,
    loggers: { task: noop, maa: noop, app: noop, config: noop },
  };
});

import { maaService } from '../src/services/maaService';
import {
  clearManualStopRequested,
  consumeManualStopRequested,
  stopInstanceTasks,
} from '@/services/taskStopService';

describe('taskStopService & maaService.isRunning (Issue #207)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    clearManualStopRequested('inst-1');
    mocks.projectInterface = { agent: { child_exec: 'python', child_args: [] } };
    mocks.isTauri.mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('propagates network/HTTP errors in WebUI maaService.isRunning instead of returning false', async () => {
    mocks.apiGet.mockRejectedValueOnce(new Error('HTTP 500'));
    await expect(maaService.isRunning('inst-1')).rejects.toThrow('HTTP 500');

    mocks.apiGet.mockResolvedValueOnce({ instances: { 'inst-1': { is_running: true } } });
    await expect(maaService.isRunning('inst-1')).resolves.toBe(true);

    mocks.apiGet.mockResolvedValueOnce({ instances: { 'inst-1': { is_running: false } } });
    await expect(maaService.isRunning('inst-1')).resolves.toBe(false);
  });

  it('tolerates transient isRunning errors during waitForTaskStop and cleans up on stop', async () => {
    vi.spyOn(maaService, 'stopTask').mockResolvedValueOnce('round');
    vi.spyOn(maaService, 'isRunning')
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    vi.spyOn(maaService, 'stopAgent').mockResolvedValueOnce(true);

    const promise = stopInstanceTasks('inst-1');
    await vi.advanceTimersByTimeAsync(500);
    await expect(promise).resolves.toBe(true);

    expect(mocks.updateInstance).toHaveBeenCalledWith('inst-1', { isRunning: false });
    expect(consumeManualStopRequested('inst-1')).toBe(true);
  });

  it('leaves a replacement queue untouched when the old Agent cleanup is rejected', async () => {
    vi.spyOn(maaService, 'stopTask').mockResolvedValueOnce('old');
    vi.spyOn(maaService, 'isRunning').mockResolvedValueOnce(false);
    const stopAgent = vi.spyOn(maaService, 'stopAgent').mockResolvedValueOnce(false);
    await expect(stopInstanceTasks('inst-1')).resolves.toBe(false);
    expect(stopAgent).toHaveBeenCalledWith('inst-1', 'old');
    expect(mocks.updateInstance).not.toHaveBeenCalled();
  });

  it('does not fall through to the timeout disconnect after a stale retry', async () => {
    const stop = vi.spyOn(maaService, 'stopTask').mockResolvedValueOnce('old').mockResolvedValue(null);
    vi.spyOn(maaService, 'isRunning').mockResolvedValue(true);
    const disconnect = vi.spyOn(maaService, 'stopAgent');
    const pending = stopInstanceTasks('inst-1');
    await vi.advanceTimersByTimeAsync(9000);
    await expect(pending).resolves.toBe(false);
    expect(stop).toHaveBeenLastCalledWith('inst-1', 'old');
    expect(disconnect).not.toHaveBeenCalled();
    expect(mocks.updateInstance).not.toHaveBeenCalled();
  });

  it('throttles stopTask reposts even when repost throws', async () => {
    const callTimes: number[] = [];
    const stopSpy = vi.spyOn(maaService, 'stopTask').mockImplementation(async () => {
      callTimes.push(Date.now());
      if (callTimes.length > 1) {
        throw new Error('backend busy');
      }
      return 'round';
    });
    vi.spyOn(maaService, 'isRunning').mockResolvedValue(true);

    const promise = stopInstanceTasks('inst-1');
    await vi.advanceTimersByTimeAsync(2500);
    // 1 initial (t=0) + 3 reposts (t=800, 1600, 2400) within 2500ms
    expect(stopSpy).toHaveBeenCalledTimes(4);
    for (let i = 1; i < callTimes.length; i++) {
      expect(callTimes[i] - callTimes[i - 1]).toBeGreaterThanOrEqual(800);
    }

    await vi.advanceTimersByTimeAsync(9500);
    await expect(promise).resolves.toBe(false);
    expect(consumeManualStopRequested('inst-1')).toBe(false);
  });

  it('disconnects dead/stalled agent on stop timeout so Tasker unblocks and completes stop cleanly', async () => {
    let agentDisconnected = false;
    vi.spyOn(maaService, 'stopTask').mockResolvedValue('round');
    vi.spyOn(maaService, 'isRunning').mockImplementation(async () => !agentDisconnected);
    const stopAgentSpy = vi.spyOn(maaService, 'stopAgent').mockImplementation(async () => {
      agentDisconnected = true;
      return true;
    });

    const promise = stopInstanceTasks('inst-1');
    await vi.advanceTimersByTimeAsync(8500);
    await expect(promise).resolves.toBe(true);

    expect(stopAgentSpy).toHaveBeenCalledTimes(1);
    expect(mocks.updateInstance).toHaveBeenCalledWith('inst-1', { isRunning: false });
    expect(consumeManualStopRequested('inst-1')).toBe(true);
  });

  it('keeps fail-closed semantics and clears manualStopRequests when initial stopTask and isRunning both fail', async () => {
    vi.spyOn(maaService, 'stopTask').mockRejectedValueOnce(new Error('HTTP 500'));
    vi.spyOn(maaService, 'isRunning').mockRejectedValueOnce(new Error('network down'));

    await expect(stopInstanceTasks('inst-1')).rejects.toThrow('HTTP 500');
    expect(consumeManualStopRequested('inst-1')).toBe(false);
    expect(mocks.updateInstance).not.toHaveBeenCalled();
  });

  it('cleans up when the instance disappears during Agent shutdown', async () => {
    vi.spyOn(maaService, 'stopTask').mockResolvedValueOnce('round');
    vi.spyOn(maaService, 'isRunning')
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('Instance not found'));
    vi.spyOn(maaService, 'stopAgent').mockRejectedValueOnce(new Error('Instance not found'));

    await expect(stopInstanceTasks('inst-1')).resolves.toBe(true);
    expect(mocks.updateInstance).toHaveBeenCalledWith('inst-1', { isRunning: false });
    expect(mocks.setInstanceTaskStatus).toHaveBeenCalledWith('inst-1', null);
    expect(mocks.setInstanceCurrentTaskId).toHaveBeenCalledWith('inst-1', null);
    expect(mocks.clearScheduleExecution).toHaveBeenCalledWith('inst-1');
    expect(consumeManualStopRequested('inst-1')).toBe(true);
  });

  it('preserves state when Agent shutdown and the final status check both lose connectivity', async () => {
    vi.spyOn(maaService, 'stopTask').mockResolvedValueOnce('round');
    vi.spyOn(maaService, 'isRunning')
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('network down'));
    vi.spyOn(maaService, 'stopAgent').mockRejectedValueOnce(new Error('agent unavailable'));

    await expect(stopInstanceTasks('inst-1')).rejects.toThrow('network down');
    expect(mocks.updateInstance).not.toHaveBeenCalled();
    expect(mocks.clearScheduleExecution).not.toHaveBeenCalled();
    expect(consumeManualStopRequested('inst-1')).toBe(false);
  });

  it('still cleans up frontend state when stopAgent throws', async () => {
    vi.spyOn(maaService, 'stopTask').mockResolvedValueOnce('round');
    vi.spyOn(maaService, 'isRunning').mockResolvedValue(false);
    vi.spyOn(maaService, 'stopAgent').mockRejectedValueOnce(new Error('agent already exited'));

    await expect(stopInstanceTasks('inst-1')).resolves.toBe(true);
    expect(mocks.updateInstance).toHaveBeenCalledWith('inst-1', { isRunning: false });
    expect(mocks.setInstanceTaskStatus).toHaveBeenCalledWith('inst-1', null);
    expect(consumeManualStopRequested('inst-1')).toBe(true);
  });
});
