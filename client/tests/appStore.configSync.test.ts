import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  saved: [] as Array<{ dataPath: string; config: Record<string, unknown>; projectName: string }>,
  saveImpl: null as
    | ((dataPath: string, config: Record<string, unknown>, projectName: string) => Promise<boolean>)
    | null,
  credentialCalls: [] as Array<{ op: 'set' | 'delete'; kind: string; value?: string }>,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@/services/appearanceStorage', async () => {
  return await import('../src/services/appearanceStorage');
});

vi.mock('@/services/configService', () => ({
  saveConfig: async (dataPath: string, config: Record<string, unknown>, projectName: string) => {
    if (h.saveImpl) {
      return await h.saveImpl(dataPath, config, projectName);
    }
    h.saved.push({ dataPath, config, projectName });
    return true;
  },
}));

vi.mock('@/services/credentialService', () => ({
  setCredential: vi.fn(async (kind: string, value: string) => {
    h.credentialCalls.push({ op: 'set', kind, value });
    return {
      storage: 'os' as const,
      available: true,
      cdkConfigured: kind === 'cdk',
      cdkLast4: value.slice(-4),
      githubPatConfigured: kind === 'githubPat',
      credentialVersion: 3,
      legacyPending: false,
    };
  }),
  deleteCredential: vi.fn(async (kind: string) => {
    h.credentialCalls.push({ op: 'delete', kind });
    return {
      storage: 'os' as const,
      available: true,
      cdkConfigured: false,
      githubPatConfigured: false,
      credentialVersion: 3,
      legacyPending: false,
    };
  }),
  getCredentialStatus: vi.fn(),
}));

import { loadWebUILayout } from '../src/services/appearanceStorage';
import {
  flushPendingConfig,
  flushSaveConfigAsync,
  hasPendingConfigSave,
  useAppStore,
} from '@/stores/appStore';
import type { MxuConfig } from '@/types/config';
import type { ProjectInterface } from '@/types/interface';

const initialState = useAppStore.getState();

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

const TEST_INTERFACE: ProjectInterface = {
  name: 'MaaPetit',
  version: '0.2.2',
  controller: [{ name: 'win32_ctrl', type: 'Win32' }],
  resource: [{ name: 'default_res', path: 'resource' }],
  task: [
    { name: 'daily_reward', entry: 'DailyReward' },
    { name: 'fishing_coastal', entry: 'CoastalFishing' },
  ],
  option: {},
};

function makeConfig(overrides: Partial<MxuConfig> = {}): MxuConfig {
  return {
    version: '1.0',
    instances: [
      {
        id: 'tab-1',
        name: '日常领奖',
        controllerName: 'win32_ctrl',
        resourceName: 'default_res',
        tasks: [
          {
            id: 'task-1',
            taskName: 'daily_reward',
            enabled: true,
            optionValues: {},
            expanded: true,
          },
        ],
      },
      {
        id: 'tab-2',
        name: '海岸巡逻自动钓鱼',
        controllerName: 'win32_ctrl',
        resourceName: 'default_res',
        tasks: [
          {
            id: 'task-2',
            taskName: 'fishing_coastal',
            enabled: true,
            optionValues: {},
            expanded: false,
          },
        ],
      },
    ],
    settings: {
      theme: 'dark',
      language: 'zh-CN',
    },
    globalOptionValues: {},
    recentlyClosed: [],
    interfaceTaskSnapshot: ['daily_reward', 'fishing_coastal'],
    newTaskNames: [],
    lastActiveInstanceId: 'tab-1',
    presetInitialized: true,
    ...overrides,
  };
}

function setTauriEnv(isDesktop: boolean): void {
  const win = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
  if (isDesktop) {
    win.__TAURI__ = {};
  } else {
    delete win.__TAURI__;
  }
}

describe('multi-client config sync stability (WebUI + Desktop)', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  beforeEach(() => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: storage,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: storage },
    });

    useAppStore.setState(initialState, true);
    h.saved.length = 0;
    h.saveImpl = null;
    h.credentialCalls.length = 0;

    useAppStore.setState({
      projectInterface: TEST_INTERFACE,
      dataPath: 'D:/MaaPetit',
      basePath: 'D:/MaaPetit',
    });
  });

  afterEach(() => {
    useAppStore.setState(initialState, true);
    vi.useRealTimers();
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  });

  it('does not echo saveConfig when applying external config-changed via importConfig', async () => {
    setTauriEnv(false);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);

    // Simulate receiving config-changed from Desktop Client with updated task enabled state
    const remoteUpdate = makeConfig({
      instances: [
        {
          id: 'tab-1',
          name: '日常领奖',
          controllerName: 'win32_ctrl',
          resourceName: 'default_res',
          tasks: [
            {
              id: 'task-1',
              taskName: 'daily_reward',
              enabled: false,
              optionValues: {},
              expanded: true,
            },
          ],
        },
        makeConfig().instances[1],
      ],
    });
    useAppStore.getState().importConfig(remoteUpdate, { preserveLocalState: true });

    await vi.advanceTimersByTimeAsync(1500);
    expect(h.saved).toHaveLength(0);
    expect(useAppStore.getState().instances[0].selectedTasks[0].enabled).toBe(false);
  });

  it('skips saveConfig when only runtime-only isRunning changes via restoreBackendStates', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    useAppStore.getState().restoreBackendStates({
      instances: {
        'tab-1': {
          connected: true,
          resourceLoaded: true,
          taskerInited: true,
          isRunning: true,
          taskRunState: {
            statuses: { 'task-1': 'running' },
            mappings: { '101': 'task-1' },
            pendingTaskIds: [101],
            currentTaskIndex: 0,
            overallStatus: null,
          },
        },
      },
      cachedAdbDevices: [],
      cachedWin32Windows: [],
      cachedWlrootsSockets: [],
      cachedGamescopeInstances: [],
    });

    expect(useAppStore.getState().instances[0].isRunning).toBe(true);
    expect(hasPendingConfigSave()).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);
  });

  it('preserves local active tab, open AddTaskPanel, and runOnce during external config sync', () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    // User switches to tab-2, opens "+ 添加任务", and marks task-2 as runOnce
    useAppStore.getState().setActiveInstance('tab-2');
    useAppStore.getState().setShowAddTaskPanel(true);
    useAppStore.getState().setTaskRunOnce('tab-2', 'task-2', true);

    // External config arrives still pointing lastActiveInstanceId to tab-1
    const remoteConfig = makeConfig({
      lastActiveInstanceId: 'tab-1',
    });
    remoteConfig.instances[0].name = '日常领奖（远端改名）';

    useAppStore.getState().importConfig(remoteConfig, { preserveLocalState: true });

    const afterSync = useAppStore.getState();
    expect(afterSync.activeInstanceId).toBe('tab-2');
    expect(afterSync.showAddTaskPanel).toBe(true);
    expect(afterSync.instances[0].name).toBe('日常领奖（远端改名）');
    expect(afterSync.instances[1].selectedTasks[0].runOnce).toBe(true);

    // If the currently viewed tab-2 is deleted remotely, gracefully fall back to remaining tab
    const remoteDeletedTab2 = makeConfig({
      instances: [remoteConfig.instances[0]],
      lastActiveInstanceId: 'tab-1',
    });
    useAppStore.getState().importConfig(remoteDeletedTab2, { preserveLocalState: true });
    expect(useAppStore.getState().activeInstanceId).toBe('tab-1');
  });

  it('isolates WebUI tab switching into localStorage without triggering backend config saves', async () => {
    setTauriEnv(false);
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    useAppStore.getState().setConfigPersistenceReady(true);

    // Clicking tab-2 on WebUI stores preference locally and does NOT trigger saveConfig
    useAppStore.getState().setActiveInstance('tab-2');
    expect(useAppStore.getState().activeInstanceId).toBe('tab-2');
    expect(loadWebUILayout()?.lastActiveInstanceId).toBe('tab-2');

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);

    // When WebUI makes a real task edit, backend's lastActiveInstanceId ('tab-1') is preserved
    useAppStore.getState().toggleTaskEnabled('tab-2', 'task-2');
    expect(hasPendingConfigSave()).toBe(true);

    await vi.advanceTimersByTimeAsync(600);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0].config.lastActiveInstanceId).toBe('tab-1');

    // Simulating WebUI page reload (cold-start importConfig without preserveLocalState) restores WebUI's own tab-2
    useAppStore.setState({ configPersistenceReady: false, activeInstanceId: null, instances: [] });
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    expect(useAppStore.getState().activeInstanceId).toBe('tab-2');
  });

  it('persists Desktop tab switching and flushes pending edits only when dirty on unload', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    useAppStore.getState().setConfigPersistenceReady(true);

    // Clean state: flushPendingConfig returns null so beforeunload will not overwrite remote edits
    expect(hasPendingConfigSave()).toBe(false);
    expect(flushPendingConfig()).toBeNull();

    // Desktop switches to tab-2 -> schedules dirty save
    useAppStore.getState().setActiveInstance('tab-2');
    expect(hasPendingConfigSave()).toBe(true);

    // Flushing before the 500ms timer fires returns the dirty snapshot once and cancels the timer
    const flushed = flushPendingConfig();
    expect(flushed).not.toBeNull();
    expect(flushed?.lastActiveInstanceId).toBe('tab-2');
    expect(hasPendingConfigSave()).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);
  });

  it('serializes overlapping saves, coalesces edits during an in-flight write, and keeps hasPendingConfigSave true until settled', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig({ lastActiveInstanceId: 'tab-1' }));
    useAppStore.getState().setConfigPersistenceReady(true);

    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveStartedPromise = new Promise<void>((res) => {
      firstSaveStarted = res;
    });
    const firstSaveGate = new Promise<void>((res) => {
      releaseFirstSave = res;
    });

    h.saveImpl = async (dataPath, config, projectName) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (h.saved.length === 0) {
          firstSaveStarted();
          await firstSaveGate;
        }
        h.saved.push({ dataPath, config, projectName });
        return true;
      } finally {
        inFlight--;
      }
    };

    // Edit 1 -> wait for 500ms debounce to start the first async save.
    useAppStore.getState().setTheme('light');
    await vi.advanceTimersByTimeAsync(500);
    await firstSaveStartedPromise;

    // While save 1 is in flight, hasPendingConfigSave must stay true so external sync won't clobber local state.
    expect(hasPendingConfigSave()).toBe(true);

    // Rapid edits while save 1 is still writing, then request an immediate async flush.
    useAppStore.getState().setLanguage('en-US');
    useAppStore.getState().setLanguage('ja-JP');

    let flushDone = false;
    const flushPromise = flushSaveConfigAsync().then(() => {
      flushDone = true;
    });

    await Promise.resolve();
    expect(flushDone).toBe(false);
    expect(maxInFlight).toBe(1);

    releaseFirstSave();
    await flushPromise;

    expect(flushDone).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(hasPendingConfigSave()).toBe(false);
    expect(h.saved).toHaveLength(2);
    expect((h.saved[0].config.settings as Record<string, unknown>).theme).toBe('light');
    expect((h.saved[1].config.settings as Record<string, unknown>).language).toBe('ja-JP');
  });

  it('waits for an already in-flight debounced save before flushSaveConfigAsync or credential updates proceed', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    const events: string[] = [];
    let releaseFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveStartedPromise = new Promise<void>((res) => {
      firstSaveStarted = res;
    });
    const firstSaveGate = new Promise<void>((res) => {
      releaseFirstSave = res;
    });

    h.saveImpl = async (dataPath, config, projectName) => {
      events.push('save:start');
      if (h.saved.length === 0) {
        firstSaveStarted();
        await firstSaveGate;
      }
      h.saved.push({ dataPath, config, projectName });
      events.push('save:done');
      return true;
    };

    // Edit -> debounce fires, clearing saveTimeout while saveConfig is still in flight.
    useAppStore.getState().setWebServerPort(18080);
    await vi.advanceTimersByTimeAsync(500);
    await firstSaveStartedPromise;

    let asyncFlushResolved = false;
    const asyncFlushPromise = flushSaveConfigAsync().then(() => {
      asyncFlushResolved = true;
      events.push('flush:done');
    });

    let credResolved = false;
    const credPromise = useAppStore.getState().saveMirrorChyanCdk('MY_TEST_CDK_9999').then(() => {
      credResolved = true;
      events.push('cred:done');
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(asyncFlushResolved).toBe(false);
    expect(credResolved).toBe(false);
    expect(h.credentialCalls).toHaveLength(0);

    releaseFirstSave();
    await Promise.all([asyncFlushPromise, credPromise]);

    expect(asyncFlushResolved).toBe(true);
    expect(credResolved).toBe(true);
    expect(h.credentialCalls).toHaveLength(1);
    // The in-flight save must complete BEFORE flush resolves and BEFORE credential write completes.
    expect(events.indexOf('save:done')).toBeLessThan(events.indexOf('flush:done'));
    expect(events.indexOf('save:done')).toBeLessThan(events.indexOf('cred:done'));
  });

  it('does not advance the persisted baseline when saveConfig returns false, allowing a subsequent retry', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    let attempt = 0;
    h.saveImpl = async (dataPath, config, projectName) => {
      attempt++;
      if (attempt === 1) {
        return false;
      }
      h.saved.push({ dataPath, config, projectName });
      return true;
    };

    useAppStore.getState().setTheme('light');
    await vi.advanceTimersByTimeAsync(500);
    expect(attempt).toBe(1);
    expect(h.saved).toHaveLength(0);

    await flushSaveConfigAsync();
    expect(attempt).toBe(2);
    expect(h.saved).toHaveLength(1);
    expect((h.saved[0].config.settings as Record<string, unknown>).theme).toBe('light');
  });

  it('drains newer queued snapshots after an in-flight save returns false', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    let attempt = 0;
    let releaseFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveStartedPromise = new Promise<void>((res) => {
      firstSaveStarted = res;
    });
    const firstSaveGate = new Promise<void>((res) => {
      releaseFirstSave = res;
    });

    h.saveImpl = async (dataPath, config, projectName) => {
      attempt++;
      if (attempt === 1) {
        firstSaveStarted();
        await firstSaveGate;
        return false;
      }
      h.saved.push({ dataPath, config, projectName });
      return true;
    };

    // Edit 1 starts saving and stays in flight.
    useAppStore.getState().setTheme('light');
    await vi.advanceTimersByTimeAsync(500);
    await firstSaveStartedPromise;

    // While save 1 is in flight, Edit 2 occurs and its debounce fires (consuming saveTimeout).
    useAppStore.getState().setLanguage('en-US');
    await vi.advanceTimersByTimeAsync(500);

    // Save 1 fails; without any extra edits or manual flushes, the queue must still drain
    // the newer queued snapshot instead of dropping it.
    releaseFirstSave();
    await vi.waitFor(() => {
      expect(attempt).toBe(2);
      expect(hasPendingConfigSave()).toBe(false);
    });

    expect(h.saved).toHaveLength(1);
    expect((h.saved[0].config.settings as Record<string, unknown>).theme).toBe('light');
    expect((h.saved[0].config.settings as Record<string, unknown>).language).toBe('en-US');
  });

  it('does not loop endlessly when a queued flush targets the exact same failed snapshot', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    let attempt = 0;
    let releaseFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveStartedPromise = new Promise<void>((res) => {
      firstSaveStarted = res;
    });
    const firstSaveGate = new Promise<void>((res) => {
      releaseFirstSave = res;
    });

    h.saveImpl = async (dataPath, config, projectName) => {
      attempt++;
      if (attempt === 1) {
        firstSaveStarted();
        await firstSaveGate;
        return false;
      }
      h.saved.push({ dataPath, config, projectName });
      return true;
    };

    useAppStore.getState().setTheme('light');
    await vi.advanceTimersByTimeAsync(500);
    await firstSaveStartedPromise;

    // Queue an immediate flush without changing state while save 1 is still in flight.
    const flushPromise = flushSaveConfigAsync();
    releaseFirstSave();
    await flushPromise;

    // Must not spin-retry the identical failed snapshot inside the same drain cycle.
    expect(attempt).toBe(1);
    expect(h.saved).toHaveLength(0);
    expect(hasPendingConfigSave()).toBe(false);

    // A later explicit flush can still retry because the persisted baseline did not advance.
    await flushSaveConfigAsync();
    expect(attempt).toBe(2);
    expect(h.saved).toHaveLength(1);
    expect((h.saved[0].config.settings as Record<string, unknown>).theme).toBe('light');
  });

  it('persists the click-through preference on its own', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);
    await vi.advanceTimersByTimeAsync(1000);
    h.saved.length = 0;

    // 只切穿透开关、不动任何其它设置，也必须落盘——这是持久化订阅漏项时的典型回归。
    useAppStore.getState().setWindowPin({ clickThrough: false });
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.saved).toHaveLength(1);
    expect((h.saved[0].config.settings as Record<string, unknown>).windowPinClickThrough).toBe(
      false,
    );
  });

  it('keeps runtime pin state when applying a hot-synced config', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    // 桌面端正在置顶并调过透明度
    useAppStore.getState().setWindowPin({ enabled: true, opacity: 55 });
    const before = useAppStore.getState().windowPin;

    // 局域网 WebUI / 后端热同步携带 preserveLocal，不能把正在运行的置顶状态清掉
    useAppStore.getState().importConfig(makeConfig({ settings: { theme: 'light' } }), {
      preserveLocalState: true,
    });

    expect(useAppStore.getState().windowPin).toEqual(before);
    expect(useAppStore.getState().windowPin.enabled).toBe(true);
    expect(useAppStore.getState().windowPin.opacity).toBe(55);
  });

  it('resets runtime pin state on a cold import', async () => {
    setTauriEnv(true);
    useAppStore.getState().setWindowPin({ enabled: true, opacity: 55 });

    // 冷启动（无 preserveLocal）只恢复持久化的穿透偏好，置顶与透明度回到默认
    useAppStore.getState().importConfig(makeConfig({ settings: { windowPinClickThrough: false } }));

    const { windowPin } = useAppStore.getState();
    expect(windowPin.enabled).toBe(false);
    expect(windowPin.opacity).toBe(100);
    expect(windowPin.opacityCustomized).toBe(false);
    expect(windowPin.clickThrough).toBe(false);
  });
});
