import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  appState: {
    logRetentionDays: 7,
    lastLogCleanupAt: 0,
    lastCacheCleanupAt: 0,
    downloadStatus: 'idle',
    installStatus: 'idle',
    instances: [{ id: 'inst-1', isRunning: true }],
    setLastLogCleanupAt: vi.fn(),
    setLastCacheCleanupAt: vi.fn(),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => mocks.appState,
  },
}));

vi.mock('@/utils/logger', () => ({
  getCurrentLogFileName: () => '2026-12-12-1.log',
  loggers: {
    app: {
      info: vi.fn(),
      warn: vi.fn(),
    },
  },
}));

beforeEach(() => {
  vi.resetModules();
  mocks.invoke.mockReset();
  mocks.appState.logRetentionDays = 7;
  mocks.appState.lastLogCleanupAt = 0;
  mocks.appState.instances = [{ id: 'inst-1', isRunning: true }];
  mocks.appState.setLastLogCleanupAt.mockReset();
  mocks.appState.setLastLogCleanupAt.mockImplementation((ts: number) => {
    mocks.appState.lastLogCleanupAt = ts;
  });
});

describe('logRetention maintenance while active', () => {
  it('runs cleanupExpiredLogs even when tasks are actively running', async () => {
    mocks.invoke.mockResolvedValueOnce(5);
    const { cleanupExpiredLogs } = await import('../src/utils/logRetention');

    await cleanupExpiredLogs();

    expect(mocks.invoke).toHaveBeenCalledWith('cleanup_expired_logs', {
      retentionDays: 7,
      excludeFileName: '2026-12-12-1.log',
    });
    expect(mocks.appState.setLastLogCleanupAt).toHaveBeenCalledTimes(1);

    // Respects 24h cooldown on immediate re-invocation.
    await cleanupExpiredLogs();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('runs trimLogBudgets even when tasks are actively running and honors cooldown', async () => {
    mocks.invoke.mockResolvedValueOnce({ deletedFiles: 3, freedBytes: 120_000_000 });
    const { trimLogBudgets } = await import('../src/utils/logRetention');

    await trimLogBudgets();

    expect(mocks.invoke).toHaveBeenCalledWith('trim_log_budgets', {
      excludeFileName: '2026-12-12-1.log',
    });

    // Respects 10m cooldown on immediate re-invocation.
    await trimLogBudgets();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });
});
