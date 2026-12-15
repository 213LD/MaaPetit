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
      instances: [{ id: "inst-1", activeRunId: "A" }],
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
  stopInstanceTasks,
} from '@/services/taskStopService';

describe('taskStopService & maaService.isRunning (Issue #207)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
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

  it('sends exactly one stop and waits through transient read failures', async () => {
    const stop = vi.spyOn(maaService, 'stopTask').mockResolvedValue('requested');
    vi.spyOn(maaService, 'getAllStates')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ instances: {} } as Awaited<ReturnType<typeof maaService.getAllStates>>);
    const waiting = stopInstanceTasks('inst-1');
    await vi.advanceTimersByTimeAsync(600);
    expect(await waiting).toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith('inst-1', 'A');
  });

  it('waits for collection without changing a terminal result into cancellation', async () => {
    const stop = vi.spyOn(maaService, 'stopTask');
    vi.spyOn(maaService, 'getAllStates')
      .mockResolvedValueOnce({ instances: { 'inst-1': { isRunning: true, activeRun: { id: 'A' } } } } as Awaited<ReturnType<typeof maaService.getAllStates>>)
      .mockResolvedValue({ instances: {} } as Awaited<ReturnType<typeof maaService.getAllStates>>);
    const waiting = stopInstanceTasks('inst-1', 'A', 'collect');
    await vi.advanceTimersByTimeAsync(250);
    expect(await waiting).toBe(true);
    expect(stop).not.toHaveBeenCalled();
  });

  it('never stops or clears a replacement run', async () => {
    const stop = vi.spyOn(maaService, 'stopTask').mockResolvedValue('noLongerActive');
    vi.spyOn(maaService, 'getAllStates').mockResolvedValue({
      instances: { 'inst-1': { isRunning: true, activeRun: { id: 'B' } } },
    } as Awaited<ReturnType<typeof maaService.getAllStates>>);
    expect(await stopInstanceTasks('inst-1')).toBe(false);
    expect(stop).toHaveBeenCalledExactlyOnceWith('inst-1', 'A');
    expect(mocks.updateInstance).not.toHaveBeenCalled();
  });

  it('fails closed when the host cannot confirm release', async () => {
    vi.spyOn(maaService, 'stopTask').mockResolvedValue('alreadyStopping');
    vi.spyOn(maaService, 'getAllStates').mockResolvedValue(null);
    const waiting = stopInstanceTasks('inst-1');
    await vi.advanceTimersByTimeAsync(12000);
    expect(await waiting).toBe(false);
  });
});
