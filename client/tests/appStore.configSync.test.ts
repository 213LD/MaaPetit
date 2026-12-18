import { migrateSharedTab, migrateSpotFlow } from '@/utils/spotFishingMigration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  saved: [] as Array<{ dataPath: string; config: Record<string, unknown>; projectName: string }>,
  saveImpl: null as
    | ((
        dataPath: string,
        config: Record<string, unknown>,
        projectName: string,
      ) => Promise<
        | boolean
        | {
            ok: boolean;
            lockedSecrets?: unknown[];
            storeError?: string | null;
            errorKind?: string;
            errorMessage?: string;
          }
      >)
    | null,
  loadImpl: null as null | (() => Promise<{ config: Record<string, unknown>; lockedSecrets: unknown[]; storeError?: string | null }>),
  resetImpl: null as
    | ((
        dataPath?: string,
        projectName?: string,
      ) => Promise<{ config: Record<string, unknown>; lockedSecrets: unknown[]; storeError?: string | null }>)
    | null,
  credentialCalls: [] as Array<{ op: 'set' | 'delete'; kind: string; value?: string }>,
}));

// Use real availability rules instead of the permissive Vitest stub for migration tests.
vi.mock('@/utils/developerTasks', () => import('../src/utils/developerTasks'));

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
    // 与生产返回结构一致，确保 drainConfigSaveQueue 的锁定状态/合成键分支被真正执行
    return { ok: true, lockedSecrets: [] };
  },
  refreshConfiguration: async (apply: (config: unknown, status: unknown) => boolean) => {
    const status = await h.loadImpl!();
    return apply(status.config, status);
  },
  resetLockedConfigSecrets: async (dataPath?: string, projectName?: string) => {
    if (h.resetImpl) {
      return await h.resetImpl(dataPath, projectName);
    }
    return { config: {}, lockedSecrets: [], storeError: null };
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
import { pinnedOpacity, type MxuConfig } from '@/types/config';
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
    h.loadImpl = null;
    h.resetImpl = null;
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

  it('persists interface motion preference and keeps legacy defaults enabled', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    expect(useAppStore.getState().interfaceMotionEnabled).toBe(true);

    useAppStore.getState().setInterfaceMotionEnabled(false);
    useAppStore.getState().setConfigPersistenceReady(true);
    await flushSaveConfigAsync();

    expect(h.saved).toHaveLength(1);
    const saved = h.saved[0].config as unknown as MxuConfig;
    expect(saved.settings.interfaceMotionEnabled).toBe(false);

    useAppStore.getState().setInterfaceMotionEnabled(true);
    useAppStore.getState().importConfig(saved);
    expect(useAppStore.getState().interfaceMotionEnabled).toBe(false);
  });

  it('removes retired spot fishing without changing other tasks or switching fishing modes', () => {
    const config = makeConfig();
    config.instances[1].tasks.unshift({
      id: 'old-spot', taskName: 'fishing_spot', enabled: true, expanded: false, optionValues: {},
    });
    useAppStore.getState().importConfig(config);
    const tabs = useAppStore.getState().instances;
    expect(tabs.map((tab) => tab.selectedTasks.map((task) => task.taskName))).toEqual([
      ['daily_reward'], ['fishing_coastal'],
    ]);
    expect(tabs[1].selectedTasks[0].enabled).toBe(true);
  });

  const policy = { id: 'p', name: 'daily', enabled: true, weekdays: [1], times: ['08:00'] };
  const spot = { id: 'spot', taskName: 'fishing_spot', enabled: true, optionValues: {} };
  const close = { id: 'close', taskName: 'close_game', enabled: true, optionValues: {} };

  it('persists a safe one-time migration of scheduled spot-only flows', async () => {
    setTauriEnv(true);
    useAppStore.setState({ projectInterface: {
      ...TEST_INTERFACE,
      task: [...TEST_INTERFACE.task, { name: 'close_game', entry: 'MaaPetit_CloseGame' }],
    } });
    const config = makeConfig();
    const flow = config.instances[0];
    flow.tasks = [spot, { ...flow.tasks[0], enabled: false }, close];
    flow.schedulePolicies = [policy];
    flow.preAction = { enabled: true, program: 'start', args: '', waitForExit: false, skipIfRunning: true, useCmd: false };
    expect(useAppStore.getState().importConfig(config)).toEqual([flow.name]);
    const migrated = useAppStore.getState().instances[0];
    expect(migrated.selectedTasks.map((t) => [t.taskName, t.enabled])).toEqual([
      ['daily_reward', false], ['close_game', false],
    ]);
    expect(migrated.schedulePolicies).toEqual([{ ...policy, enabled: false }]);
    expect(migrated.preActions?.[0].enabled).toBe(false);
    expect(flow.tasks[2].enabled).toBe(true);
    useAppStore.getState().setConfigPersistenceReady(true);
    await flushSaveConfigAsync();
    expect(h.saved).toHaveLength(1);
    const saved = h.saved[0].config as unknown as MxuConfig;
    expect(saved.instances[0].schedulePolicies?.[0].enabled).toBe(false);
    expect(useAppStore.getState().importConfig(saved)).toEqual([]);
    await flushSaveConfigAsync();
    expect(h.saved).toHaveLength(1);
  });

  it('also migrates recently closed flows and preserves mixed schedules on restore', () => {
    const config = makeConfig();
    config.recentlyClosed = [
      { id: 'old', name: 'old', closedAt: 1, tasks: [spot, close], schedulePolicies: [policy] },
      { id: 'mixed', name: 'mixed', closedAt: 2, tasks: [spot, ...config.instances[1].tasks, close], schedulePolicies: [policy] },
    ];
    const store = useAppStore.getState();
    expect(store.importConfig(config)).toEqual(['old', 'mixed']);
    const oldId = store.reopenRecentlyClosed('old');
    const mixedId = store.reopenRecentlyClosed('mixed');
    const tabs = useAppStore.getState().instances;
    const old = tabs.find((tab) => tab.id === oldId)!;
    const mixed = tabs.find((tab) => tab.id === mixedId)!;
    expect(old.selectedTasks.some((t) => t.enabled)).toBe(false);
    expect(old.schedulePolicies?.[0].enabled).toBe(false);
    expect(mixed.selectedTasks.map((t) => t.taskName)).toEqual(['fishing_coastal', 'close_game']);
    expect(mixed.schedulePolicies).toEqual([policy]);
  });

  it('leaves independent schedules unchanged when spot fishing was already unchecked', () => {
    const config = makeConfig();
    config.instances[0].tasks = [{ ...spot, enabled: false }, close];
    config.instances[0].schedulePolicies = [policy];
    useAppStore.setState({ projectInterface: {
      ...TEST_INTERFACE,
      task: [...TEST_INTERFACE.task, { name: 'close_game', entry: 'MaaPetit_CloseGame' }],
    } });
    useAppStore.getState().importConfig(config);
    const migrated = useAppStore.getState().instances[0];
    expect(migrated.schedulePolicies).toEqual([policy]);
    expect(migrated.selectedTasks.map((task) => task.enabled)).toEqual([true]);
  });

  it.each([
    { reason: 'background', constraints: {}, background: true },
    { reason: 'controller', constraints: { controller: ['other'] }, background: false },
    { reason: 'resource', constraints: { resource: ['other'] }, background: false },
    { reason: 'developer', constraints: { developer_only: true }, background: false },
  ])('pauses a migrated flow with only $reason-incompatible work', ({ constraints, background }) => {
    const pi: ProjectInterface = {
      ...TEST_INTERFACE,
      task: [{ name: 'fishing_coastal', entry: 'CoastalFishing', ...constraints }],
    };
    const flow = {
      tasks: [spot, ...makeConfig().instances[1].tasks, close], schedulePolicies: [policy],
    };
    const result = migrateSpotFlow(flow, {
      projectInterface: pi, devMode: false,
      globalOptionValues: { FocusLostBehavior: { type: 'select', caseName: background ? 'Background' : 'Pause' } },
    });
    expect(result.tasks.map((t) => [t.taskName, t.enabled])).toEqual([
      ['fishing_coastal', true], ['close_game', false],
    ]);
    expect(result.schedulePolicies?.[0].enabled).toBe(false);
  });

  it('protects new and existing tabs when importing a shared spot-only queue', () => {
    const config = makeConfig();
    config.instances[0].schedulePolicies = [policy];
    useAppStore.getState().importConfig(config);
    const payload = {
      selectedTasks: [spot, { ...close, enabledByController: { win32_ctrl: true } }],
      preActions: [{ id: 'launch', enabled: true, program: 'start', args: '', waitForExit: false, skipIfRunning: true, useCmd: false }],
    };
    for (const id of [undefined, 'tab-1']) {
      const result = migrateSharedTab(payload, useAppStore.getState(), id);
      expect(result.migrated).toBe(true);
      expect(result.payload.selectedTasks).toEqual([{ ...close, enabled: false }]);
      expect(result.payload.preActions?.[0].enabled).toBe(false);
      expect(result.schedulePolicies?.[0].enabled).toBe(id ? false : undefined);
    }
    expect(payload.selectedTasks[1].enabled).toBe(true);
  });

  it('keeps runnable work in shared tabs and does not touch unrelated imports', () => {
    const tasks = makeConfig().instances[1].tasks;
    const state = useAppStore.getState();
    const result = migrateSharedTab({ selectedTasks: [spot, ...tasks, close] }, state);
    expect(result.payload.selectedTasks).toEqual([...tasks, close]);
    expect(migrateSharedTab({ selectedTasks: [close] }, state).migrated).toBe(false);
  });

  it('does not write back a migration received from another client', async () => {
    setTauriEnv(true);
    const config = makeConfig();
    config.instances[0].tasks = [spot];
    config.instances[0].schedulePolicies = [policy];
    useAppStore.getState().setConfigPersistenceReady(true);
    useAppStore.getState().importConfig(config, { preserveLocalState: true });
    expect(useAppStore.getState().instances[0].schedulePolicies?.[0].enabled).toBe(false);
    await flushSaveConfigAsync();
    expect(h.saved).toHaveLength(0);
  });

  it('defaults legacy overlays to protected and persists their capture settings independently', async () => {
    const config = makeConfig();
    const { importConfig, setFishingOverlay, setDebugOverlay } = useAppStore.getState();
    importConfig(config);
    useAppStore.getState().setConfigPersistenceReady(true);
    expect(useAppStore.getState().debugOverlay.antiCapture).toBe(true);
    expect(useAppStore.getState().fishingOverlay.antiCapture).toBe(true);
    setFishingOverlay({ antiCapture: false });
    expect(useAppStore.getState().debugOverlay.antiCapture).toBe(true);
    await flushSaveConfigAsync();
    expect(h.saved).toHaveLength(1);
    const saved = h.saved[0].config as unknown as MxuConfig;
    setDebugOverlay({ antiCapture: false });
    setFishingOverlay({ antiCapture: true });
    expect(useAppStore.getState().debugOverlay.antiCapture).toBe(false);
    expect(useAppStore.getState().fishingOverlay.antiCapture).toBe(true);
    importConfig(saved);
    expect(useAppStore.getState().debugOverlay.antiCapture).toBe(true);
    expect(useAppStore.getState().fishingOverlay.antiCapture).toBe(false);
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

  it('restores a scheduled run on reconnect without echoing runtime state to config', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    useAppStore.getState().updateInstance('tab-1', {
      isRunning: true, activeRunId: 'previous', runFrameSize: '1280×720',
    });
    useAppStore.getState().importConfig(makeConfig(), { preserveLocalState: true });
    expect(useAppStore.getState().instances[0].runFrameSize).toBe('1280×720');

    useAppStore.getState().restoreBackendStates({
      instances: {
        'tab-1': {
          connected: true,
          resourceLoaded: true,
          taskerInited: true,
          isRunning: true,
          activeRun: { id: 'run-1', policy: 'daily', startedAt: 42, trigger: 'schedule' },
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
    expect(useAppStore.getState().instances[0].activeRunId).toBe('run-1');
    expect(useAppStore.getState().instances[0].runFrameSize).toBeUndefined();
    expect(useAppStore.getState().scheduleExecutions['tab-1']).toEqual({
      policyName: 'daily', startTime: 42,
    });
    useAppStore.getState().importConfig(makeConfig(), { preserveLocalState: true });
    expect(useAppStore.getState().instances[0].activeRunId).toBe('run-1');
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

    useAppStore.setState({ dataPath: '' });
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

  it('persists edits made while a save with lockedSecrets is in flight', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);

    let releaseFirstSave!: () => void;
    let firstSaveStarted!: () => void;
    const firstSaveStartedPromise = new Promise<void>((res) => {
      firstSaveStarted = res;
    });
    const firstSaveGate = new Promise<void>((res) => {
      releaseFirstSave = res;
    });
    let saveCount = 0;

    h.saveImpl = async (dataPath, config, projectName) => {
      saveCount++;
      if (saveCount === 1) {
        firstSaveStarted();
        await firstSaveGate;
      }
      h.saved.push({ dataPath, config, projectName });
      return { ok: true, lockedSecrets: [] };
    };

    useAppStore.getState().setWebServerPort(18081);
    await vi.advanceTimersByTimeAsync(500);
    await firstSaveStartedPromise;

    // 保存请求在途期间产生的新编辑不能被当成已落盘
    useAppStore.getState().setTheme('light');
    releaseFirstSave();
    await flushSaveConfigAsync();

    expect(saveCount).toBe(2);
    const last = h.saved[h.saved.length - 1].config as { settings: { theme: string } };
    expect(last.settings.theme).toBe('light');
    expect(hasPendingConfigSave()).toBe(false);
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
    await expect(flushPromise).rejects.toThrow('Failed to persist host configuration');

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

  it('keeps the game clock independent of the market source across saves', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig({ settings: { aggregatorSource: 'gameta_eu' } }));
    expect(useAppStore.getState().gameServer).toBeUndefined();
    useAppStore.getState().setConfigPersistenceReady(true);
    await vi.advanceTimersByTimeAsync(1000);
    h.saved.length = 0;
    useAppStore.getState().setGameServer('us');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved[0].config.settings).toMatchObject({ gameServer: 'us', aggregatorSource: 'gameta_eu' });
    useAppStore.getState().importConfig(h.saved[0].config as unknown as MxuConfig);
    expect(useAppStore.getState().gameServer).toBe('us');
  });

  it('persists the click-through preference on its own', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);
    await vi.advanceTimersByTimeAsync(1000);
    h.saved.length = 0;

    // 只切穿透开关、不动任何其它设置，也必须落盘——这是持久化订阅漏项时的典型回归。
    useAppStore.getState().setWindowPin({ clickThrough: true });
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.saved).toHaveLength(1);
    expect((h.saved[0].config.settings as Record<string, unknown>).windowPinClickThrough).toBe(
      true,
    );
  });

  it('saves only the final slider value and restores it without pinning on startup', async () => {
    setTauriEnv(true);
    const { importConfig, setConfigPersistenceReady, setWindowPin } = useAppStore.getState();
    importConfig(makeConfig({ settings: { windowPinClickThrough: true } }));
    setConfigPersistenceReady(true);
    await vi.advanceTimersByTimeAsync(1000);
    h.saved.length = 0;

    setWindowPin({ enabled: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(0);
    setWindowPin({ opacity: 72 });
    setWindowPin({ opacity: 65 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.saved).toHaveLength(1);
    const saved = h.saved[0].config as unknown as MxuConfig;
    expect(saved.settings.windowPinOpacity).toBe(65);

    importConfig(saved);
    expect(useAppStore.getState().windowPin).toEqual({ enabled: false, clickThrough: true, opacity: 65 });
    setWindowPin({ enabled: true });
    expect(pinnedOpacity(useAppStore.getState().windowPin)).toBe(65);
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

    // 旧配置没有不透明度偏好，沿用自动值。
    useAppStore.getState().importConfig(makeConfig({ settings: { windowPinClickThrough: false } }));

    const { windowPin } = useAppStore.getState();
    expect(windowPin.enabled).toBe(false);
    expect(windowPin.opacity).toBeUndefined();
    expect(pinnedOpacity(windowPin)).toBe(100);
    expect(windowPin.clickThrough).toBe(false);
  });

  it('keeps edits made while the host is reopening locked fields', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setLockedSecretStatus({ lockedSecrets: [], storeError: 'offline' });
    useAppStore.getState().setConfigPersistenceReady(true);
    h.loadImpl = async () => {
      useAppStore.getState().setTheme('dark');
      return { config: makeConfig({ settings: { theme: 'light' } }) as unknown as Record<string, unknown>, lockedSecrets: [] };
    };
    useAppStore.getState().setTheme('light');
    await vi.advanceTimersByTimeAsync(600);
    expect(useAppStore.getState().theme).toBe('dark');
    expect(useAppStore.getState().secretStoreError).toBe('offline');
  });

  it('reloads full config when saveConfig returns staleDegradedView or exits degraded mode', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setLockedSecretStatus({
      lockedSecrets: [
        {
          scope: {
            kind: 'preAction',
            container: 'instances',
            instanceId: 'tab-1',
            actionKey: 'pa-1',
            legacyWithoutId: false,
            index: 0,
          },
          field: 'args',
          reason: 'storeUnavailable',
        },
      ],
      storeError: 'keychain locked',
    });
    useAppStore.getState().setConfigPersistenceReady(true);

    let loadCalls = 0;
    h.loadImpl = async () => {
      loadCalls++;
      return {
        config: makeConfig({ settings: { theme: 'light' } }) as unknown as Record<string, unknown>,
        lockedSecrets: [],
        storeError: null,
      };
    };
    h.saveImpl = async () => ({ ok: false, errorKind: 'staleDegradedView', errorMessage: 'stale' });

    useAppStore.getState().setTheme('light');
    await vi.advanceTimersByTimeAsync(600);

    expect(loadCalls).toBe(1);
    expect(useAppStore.getState().lockedSecrets).toEqual([]);
    expect(useAppStore.getState().secretStoreError).toBeNull();
  });

  it('blocks reopenRecentlyClosed immediately after removeInstance and flushes before reset', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setLockedSecretStatus({
      lockedSecrets: [
        {
          scope: {
            kind: 'preAction',
            container: 'instances',
            instanceId: 'tab-2',
            actionKey: 'pa-1',
            legacyWithoutId: false,
            index: 0,
          },
          field: 'args',
          reason: 'keyMissing',
        },
      ],
      storeError: null,
    });
    useAppStore.getState().setConfigPersistenceReady(true);

    // Close tab-2 and immediately attempt to reopen BEFORE 500ms debounce fires
    useAppStore.getState().removeInstance('tab-2');
    expect(useAppStore.getState().reopenRecentlyClosed('tab-2')).toBeNull();

    // Edit theme (within 500ms debounce) then immediately call resetLockedConfigSecrets
    const callOrder: string[] = [];
    h.saveImpl = async (dataPath, config, projectName) => {
      callOrder.push('save');
      h.saved.push({ dataPath, config, projectName });
      return { ok: true, lockedSecrets: useAppStore.getState().lockedSecrets };
    };
    h.resetImpl = async () => {
      callOrder.push('reset');
      return {
        config: makeConfig({ settings: { theme: 'dark' } }) as unknown as Record<string, unknown>,
        lockedSecrets: [],
        storeError: null,
      };
    };

    useAppStore.getState().setTheme('light');
    const ok = await useAppStore.getState().resetLockedConfigSecrets();
    expect(ok).toBe(true);
    expect(callOrder).toEqual(['save', 'reset']);
  });

  it('reloads config with allowFallback=false when exiting degraded view after save clears lockedSecrets', async () => {
    setTauriEnv(true);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setLockedSecretStatus({
      lockedSecrets: [
        {
          scope: {
            kind: 'preAction',
            container: 'instances',
            instanceId: 'tab-2',
            actionKey: 'pa-1',
            legacyWithoutId: false,
            index: 0,
          },
          field: 'args',
          reason: 'keyMissing',
        },
      ],
      storeError: null,
    });
    useAppStore.getState().setConfigPersistenceReady(true);

    let loadCalls = 0;
    h.saveImpl = async () => ({ ok: true, lockedSecrets: [] });
    h.loadImpl = async () => {
      loadCalls++;
      return {
        config: makeConfig({ settings: { theme: 'light' } }) as unknown as Record<string, unknown>,
        lockedSecrets: [],
        storeError: null,
      };
    };

    useAppStore.getState().setTheme('light');
    await vi.advanceTimersByTimeAsync(600);

    expect(loadCalls).toBe(1);
    expect(useAppStore.getState().lockedSecrets).toEqual([]);
    expect(useAppStore.getState().secretStoreError).toBeNull();
  });

  it('flushes multiAccountStats toggle immediately without waiting for the 500ms debounce', async () => {
    setTauriEnv(false);
    useAppStore.getState().importConfig(makeConfig());
    useAppStore.getState().setConfigPersistenceReady(true);
    h.saved.length = 0;

    useAppStore.getState().setMultiAccountStats(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(h.saved.length).toBe(1);
    expect((h.saved[0].config.settings as { multiAccountStats?: boolean }).multiAccountStats).toBe(false);

    useAppStore.getState().setMultiAccountStats(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(h.saved.length).toBe(2);
    expect((h.saved[1].config.settings as { multiAccountStats?: boolean }).multiAccountStats).toBe(true);
  });
});
