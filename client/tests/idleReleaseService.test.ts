import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  releaseController: vi.fn(),
  reserved: false,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@/services/configService', () => ({
  saveConfig: vi.fn(async () => true),
}));

vi.mock('@/services/credentialService', () => ({
  setCredential: vi.fn(),
  deleteCredential: vi.fn(),
  getCredentialStatus: vi.fn(),
}));

vi.mock('@/utils/logger', () => {
  const noop = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    createLogger: () => noop,
    loggers: { task: noop, maa: noop, app: noop, config: noop, ui: noop },
  };
});

// idleReleaseService 用相对路径引入这两个模块，这里按实际文件路径替换
vi.mock('../src/services/maaService', () => ({
  maaService: { releaseController: h.releaseController },
}));

vi.mock('../src/services/explorationService', () => ({
  dailyWindowReserved: () => h.reserved,
  queueWindowWork: <T>(work: () => Promise<T>) => work(),
}));

import { useAppStore } from '@/stores/appStore';
import { releaseIdleInstance } from '@/services/idleReleaseService';
import type { Instance, ProjectInterface } from '@/types/interface';

const ID = 'tab-1';
const initialState = useAppStore.getState();

const TEST_INTERFACE = {
  name: 'MaaPetit',
  version: '0.2.6',
  controller: [{ name: 'win32_ctrl', type: 'Win32' }],
  resource: [{ name: 'default_res', path: 'resource' }],
  task: [],
  option: {},
} as unknown as ProjectInterface;

function backendStates(connected: boolean) {
  return {
    instances: {
      [ID]: {
        connected,
        resourceLoaded: true,
        taskerInited: false,
        isRunning: false,
        taskRunState: {
          statuses: { 'task-1': 'succeeded' },
          mappings: { 1: 'task-1' },
          pendingTaskIds: [1],
          currentTaskIndex: 0,
          overallStatus: 'Succeeded',
        },
      },
    },
    cachedAdbDevices: [],
    cachedWin32Windows: [],
    cachedWlrootsSockets: [],
    cachedGamescopeInstances: [],
  };
}

function setRunning(isRunning: boolean) {
  useAppStore.setState((state) => ({
    instances: state.instances.map((item) => (item.id === ID ? { ...item, isRunning } : item)),
  }));
}

function logMessages(): string[] {
  return (useAppStore.getState().instanceLogs[ID] ?? []).map((entry) => entry.message);
}

describe('idle release keeps the run results', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.reserved = false;
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      projectInterface: TEST_INTERFACE,
      instances: [
        { id: ID, name: '日常', selectedTasks: [], isRunning: false } as unknown as Instance,
      ],
      releaseWindowWhenIdle: true,
      instanceConnectionStatus: { [ID]: 'Connected' },
      instanceResourceLoaded: { [ID]: true },
      instanceTaskStatus: { [ID]: 'Succeeded' },
      instanceTaskRunStatus: { [ID]: { 'task-1': 'succeeded' } },
      instanceLogs: { [ID]: [] },
    });
    useAppStore.getState().addLog(ID, { type: 'success', message: '任务完成' });
  });

  afterEach(() => {
    useAppStore.setState(initialState, true);
  });

  it('keeps logs, task results and the loaded resource after releasing the window', async () => {
    h.releaseController.mockResolvedValue('released');

    await releaseIdleInstance(ID);

    expect(h.releaseController).toHaveBeenCalledWith(ID);
    const state = useAppStore.getState();
    expect(state.instanceConnectionStatus[ID]).toBe('Disconnected');
    expect(state.instanceResourceLoaded[ID]).toBe(true);
    expect(state.instanceTaskStatus[ID]).toBe('Succeeded');
    expect(state.instanceTaskRunStatus[ID]).toEqual({ 'task-1': 'succeeded' });
    expect(logMessages()).toEqual(['任务完成', 'controller.idleReleased']);
  });

  it('stays connected when the backend says a task is running or starting', async () => {
    h.releaseController.mockResolvedValue('busy');

    await releaseIdleInstance(ID);

    expect(useAppStore.getState().instanceConnectionStatus[ID]).toBe('Connected');
    expect(logMessages()).toEqual(['任务完成']);
  });

  it('syncs the status quietly when the backend was already disconnected', async () => {
    h.releaseController.mockResolvedValue('notConnected');

    await releaseIdleInstance(ID);

    expect(useAppStore.getState().instanceConnectionStatus[ID]).toBe('Disconnected');
    expect(logMessages()).toEqual(['任务完成']);
  });

  it('does not ask the backend while a task is running or being started here', async () => {
    setRunning(true);
    await releaseIdleInstance(ID);

    setRunning(false);
    h.reserved = true;
    await releaseIdleInstance(ID);

    expect(h.releaseController).not.toHaveBeenCalled();
    expect(useAppStore.getState().instanceConnectionStatus[ID]).toBe('Connected');
  });

  it('releases again after the next task reconnects, keeping every round of logs', async () => {
    h.releaseController.mockResolvedValue('released');
    await releaseIdleInstance(ID);

    // 下一轮任务：开始时重新连接，跑完后再次空闲
    const state = useAppStore.getState();
    state.setInstanceConnectionStatus(ID, 'Connected');
    setRunning(true);
    state.addLog(ID, { type: 'success', message: '第二轮完成' });
    setRunning(false);
    await releaseIdleInstance(ID);

    expect(h.releaseController).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().instanceConnectionStatus[ID]).toBe('Disconnected');
    expect(logMessages()).toEqual([
      '任务完成',
      'controller.idleReleased',
      '第二轮完成',
      'controller.idleReleased',
    ]);
  });

  it('applies a completion without resetting a concurrently starting instance', () => {
    const current = { ...useAppStore.getState().instances[0], isRunning: true };
    useAppStore.setState({
      instances: [current, { ...current, id: 'other' }],
      instanceTaskStatus: { [ID]: 'Running', other: 'Running' },
    });
    const snapshot = backendStates(true);
    useAppStore.getState().restoreBackendStates(
      { ...snapshot, instances: { ...snapshot.instances, other: snapshot.instances[ID] } },
      { skipRunningFor: new Set(['other']) },
    );
    const state = useAppStore.getState();
    expect(state.instances.map((i) => i.isRunning)).toEqual([false, true]);
    expect(state.instanceTaskStatus).toEqual({ [ID]: 'Succeeded', other: 'Running' });
  });

  it('still clears the run results on a full disconnect', () => {
    useAppStore.getState().setInstanceConnectionStatus(ID, 'Disconnected');

    expect(logMessages()).toEqual([]);
    expect(useAppStore.getState().instanceTaskRunStatus[ID]).toBeUndefined();
  });

  it('keeps "Connecting" across backend refreshes until the connection finishes', () => {
    const state = useAppStore.getState();
    state.setInstanceConnectionStatus(ID, 'Connecting');
    useAppStore.setState({
      instanceConnectionStatus: { [ID]: 'Connecting', 'not-created-yet': 'Connecting' },
    });

    state.restoreBackendStates(backendStates(false), { skipRunningState: true });
    expect(useAppStore.getState().instanceConnectionStatus).toEqual({
      [ID]: 'Connecting',
      'not-created-yet': 'Connecting',
    });

    state.restoreBackendStates(backendStates(true), { skipRunningState: true });
    expect(useAppStore.getState().instanceConnectionStatus[ID]).toBe('Connected');
  });
});
