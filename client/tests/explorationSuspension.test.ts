import { beforeEach, describe, expect, it, vi } from 'vitest';

// 常驻辅助的 updateSuspended 状态机只依赖「当前是否被更新暂停」与开关偏好，
// 这里把窗口/后端相关依赖整体挡掉，只保留状态迁移本身可观察。
const mocks = vi.hoisted(() => ({
  setExplorationEnabledPreference: vi.fn(),
  getAllStates: vi.fn<() => Promise<{ instances: Record<string, { isRunning: boolean }> } | null>>(async () => null),
  globalOptionValues: {} as Record<string, { type: 'select'; caseName: string }>,
  startTasks: vi.fn(async () => [42]),
  stopInstanceTasks: vi.fn(async () => true),
}));

vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => ({
      instances: [],
      explorationSettings: { autoDaily: true },
      maaInitialized: true,
      projectInterface: { controller: [], resource: [{ name: 'default' }], task: [] },
      globalOptionValues: mocks.globalOptionValues,
      interfaceTranslations: {},
      registerCtrlIdName: vi.fn(),
      registerEntryTaskName: vi.fn(),
      registerTaskIdName: vi.fn(),
      activeInstanceId: '',
      selectedController: {},
      hdrCaptureMode: 'off',
      hdrBrightness: 0,
      addLog: vi.fn(),
      setExplorationEnabledPreference: mocks.setExplorationEnabledPreference,
    }),
  },
}));

vi.mock('../src/services/maaService', () => ({
  maaService: {
    getAllStates: mocks.getAllStates,
    connectController: vi.fn(async () => 1),
    loadResource: vi.fn(async () => [2]),
    beginManual: vi.fn(async () => 'assist-run'),
    startTasks: mocks.startTasks,
    init: vi.fn(async () => undefined),
    destroyInstance: vi.fn(async () => undefined),
    createInstance: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/services/displayProfileService', () => ({ syncDisplayProfile: vi.fn() }));
vi.mock('../src/services/taskStopService', () => ({ stopInstanceTasks: mocks.stopInstanceTasks }));
vi.mock('../src/services/taskService', () => ({ taskService: {} }));
vi.mock('@/components/connection/callbackCache', () => ({
  startGlobalCallbackListener: vi.fn(),
  waitForCtrlResult: vi.fn(async () => 'succeeded'),
  waitForResResult: vi.fn(async () => 'succeeded'),
}));
vi.mock('@/utils/controller', () => ({
  connectPreferredController: vi.fn(async () => ({ config: {} })),
  getLinuxDiscoveryNeeds: () => null,
  requiresUnlockedWorkstation: () => false,
  resolvePreferredController: () => ({ type: 'Win32', name: 'test' }),
}));
vi.mock('@/utils/resourcePath', () => ({ computeResourcePaths: () => [] }));
vi.mock('@/utils/pipelineOverride', () => ({ generateTaskPipelineOverride: () => undefined }));
vi.mock('@/utils/piEnv', () => ({ buildPiEnvVars: () => ({}) }));
vi.mock('@/utils/paths', () => ({
  isTauri: () => false,
  detectPlatform: () => 'windows',
  isLinuxOS: () => false,
  isWindowsOS: () => true,
  isWaylandSession: () => false,
}));
vi.mock('@/i18n', () => ({
  default: { t: (key: string) => key },
  getInterfaceLangKey: () => 'zh-CN',
}));
vi.mock('@/utils/logger', () => {
  const stub = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
  return {
    loggers: { task: stub(), app: stub(), agent: stub() },
    createLogger: () => stub(),
  };
});
vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

import {
  explorationEnabled,
  explorationOwnsWindow,
  initializeExploration,
  queueWindowWork,
  resumeExplorationAfterUpdate,
  setExplorationEnabled,
  suspendExplorationForUpdate,
  useExplorationStore,
} from '@/services/explorationService';

import { EXPLORATION_INSTANCE_ID } from '@/types/exploration';

const status = () => useExplorationStore.getState().status;

it('does not restart a running assist for queue power changes, but still applies game settings', async () => {
  mocks.getAllStates.mockResolvedValue({ instances: { [EXPLORATION_INSTANCE_ID]: { isRunning: true } } });
  const reconcile = async () => {
    initializeExploration(true);
    await queueWindowWork(async () => {});
    expect(status()).toBe('running');
  };
  try {
    await reconcile();
    for (const caseName of ['Off', 'Display', 'System']) {
      mocks.globalOptionValues.TaskKeepAwake = { type: 'select', caseName };
      await reconcile();
    }
    expect(mocks.stopInstanceTasks).not.toHaveBeenCalled();
    expect(mocks.startTasks).toHaveBeenCalledTimes(1);

    mocks.globalOptionValues.FocusLostBehavior = { type: 'select', caseName: 'Return' };
    await reconcile();
    expect(mocks.stopInstanceTasks).toHaveBeenCalledTimes(1);
    expect(mocks.stopInstanceTasks).toHaveBeenCalledWith(EXPLORATION_INSTANCE_ID, expect.any(String), 'explorationRestart');
    expect(mocks.startTasks).toHaveBeenCalledTimes(2);
    setExplorationEnabled(false);
    await queueWindowWork(async () => {});
    expect(mocks.stopInstanceTasks).toHaveBeenLastCalledWith(EXPLORATION_INSTANCE_ID, expect.any(String), 'stop');
  } finally {
    setExplorationEnabled(false);
    await queueWindowWork(async () => {});
    mocks.getAllStates.mockResolvedValue(null);
    mocks.globalOptionValues = {};
  }
});

describe('resident assist suspension around update install', () => {
  beforeEach(async () => {
    // updateSuspended 是模块级状态：跨用例必须显式复位，否则后面每条都会卡在 paused。
    resumeExplorationAfterUpdate();
    useExplorationStore.setState({ enabled: false, status: 'off', error: '' });
    await Promise.resolve();
    await Promise.resolve();
    mocks.getAllStates.mockClear();
    mocks.setExplorationEnabledPreference.mockClear();
  });

  it('pauses an enabled assist without touching the persisted preference', async () => {
    initializeExploration(true);
    await vi.waitFor(() => expect(status()).toBe('waiting'));

    await expect(suspendExplorationForUpdate()).resolves.toBe(true);

    expect(status()).toBe('paused');
    expect(useExplorationStore.getState().enabled).toBe(true);
    expect(explorationEnabled()).toBe(true);
    expect(explorationOwnsWindow()).toBe(false);
    expect(mocks.setExplorationEnabledPreference).not.toHaveBeenCalled();
  });

  it('resumes the assist after the install gives the window back', async () => {
    initializeExploration(true);
    await vi.waitFor(() => expect(status()).toBe('waiting'));
    await suspendExplorationForUpdate();

    resumeExplorationAfterUpdate();

    await vi.waitFor(() => expect(status()).toBe('waiting'));
  });

  it('ignores a second resume and stays paused when nothing was suspended', async () => {
    initializeExploration(true);
    await vi.waitFor(() => expect(status()).toBe('waiting'));

    resumeExplorationAfterUpdate();
    resumeExplorationAfterUpdate();

    await Promise.resolve();
    expect(status()).toBe('waiting');
  });

  it('does not suspend when the assist switch is off', async () => {
    await expect(suspendExplorationForUpdate()).resolves.toBe(false);
    expect(status()).toBe('off');
  });

  it('lets the user switch win over a pending suspension', async () => {
    // 暂停期间关开关必须真的 stop(true) 并落到 off，不能被 updateSuspended 分支吞掉。
    initializeExploration(true);
    await vi.waitFor(() => expect(status()).toBe('waiting'));
    await suspendExplorationForUpdate();
    expect(status()).toBe('paused');

    setExplorationEnabled(false);

    await vi.waitFor(() => expect(status()).toBe('off'));
    expect(useExplorationStore.getState().enabled).toBe(false);
    expect(mocks.setExplorationEnabledPreference).toHaveBeenCalledWith(false);
  });
});
