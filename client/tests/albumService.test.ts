import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CUISINE_RECIPES } from '@/utils/cuisineRecipes';

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  isTauri: vi.fn(() => false),
  apiGet: vi.fn(),
  invoke: vi.fn(),
  focusWindow: vi.fn(async () => {}),
  reserveDailyWindow: vi.fn(async () => vi.fn()),
  dailyWindowReserved: vi.fn(() => false),
  syncDisplayProfile: vi.fn(async () => 'Windowed16x9'),
  stopInstanceTasks: vi.fn(async () => true),
  startGlobalCallbackListener: vi.fn(async () => {}),
  waitForCtrlResult: vi.fn(async () => 'succeeded'),
  waitForResResult: vi.fn(async () => 'succeeded'),
  waitForTaskResult: vi.fn(),
  connectPreferredController: vi.fn(async () => ({
    config: { type: 'Win32' },
    deviceName: 'GameWindow',
    targetType: 'win32',
  })),
  resolvePreferredController: vi.fn(() => ({ name: 'Win32', type: 'Win32' })),
  requiresUnlockedWorkstation: vi.fn(() => false),
  computeResourcePaths: vi.fn(() => ['resource']),
  generateTaskPipelineOverride: vi.fn(() => '[]'),
  buildPiEnvVars: vi.fn(() => ({})),
  maaService: {
    isWorkstationLocked: vi.fn(async () => false),
    getAllStates: vi.fn(async () => ({ instances: {} })),
    init: vi.fn(async () => {}),
    createInstance: vi.fn(async () => {}),
    beginManual: vi.fn(async () => 'run-album-42'),
    connectController: vi.fn(async () => 101),
    loadResource: vi.fn(async () => [201]),
    startTasks: vi.fn(async () => [301]),
    destroyInstance: vi.fn(async () => {}),
  },
  appState: {
    instances: [],
    activeInstanceId: null,
    selectedController: {},
    projectInterface: {
      interface_version: 2,
      name: 'MaaPetit',
      controller: [{ name: 'Win32', type: 'Win32' }],
      resource: [{ name: 'Base', path: ['resource'] }],
      task: [],
      agent: [],
    },
    hdrCaptureMode: 'auto',
    hdrBrightness: 100,
    maaInitialized: true,
    basePath: '',
    language: 'zh-CN',
    maaVersion: '5.0.0',
    interfaceTranslations: {},
    globalOptionValues: {},
    tcpCompatMode: false,
    registerCtrlIdName: vi.fn(),
    registerEntryTaskName: vi.fn(),
    registerTaskIdName: vi.fn(),
  },
}));

vi.mock('@/i18n', async () => (await import('./stubs/localeI18n')).localeI18nModule('zh-CN'));
vi.mock('sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: mocks.toastWarning,
  },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/paths', () => ({ isTauri: mocks.isTauri }));
vi.mock('@/utils/backendApi', () => ({ apiGet: mocks.apiGet }));
vi.mock('@/utils/windowUtils', () => ({ focusWindow: mocks.focusWindow }));
vi.mock('../src/services/explorationService', () => ({
  reserveDailyWindow: mocks.reserveDailyWindow,
  dailyWindowReserved: mocks.dailyWindowReserved,
}));
vi.mock('../src/services/displayProfileService', () => ({
  syncDisplayProfile: mocks.syncDisplayProfile,
}));
vi.mock('../src/services/taskStopService', () => ({
  stopInstanceTasks: mocks.stopInstanceTasks,
}));
vi.mock('../src/services/maaService', () => ({
  maaService: mocks.maaService,
}));
vi.mock('@/stores/appStore', () => ({
  useAppStore: { getState: () => mocks.appState },
}));
vi.mock('@/components/connection/callbackCache', () => ({
  startGlobalCallbackListener: mocks.startGlobalCallbackListener,
  waitForCtrlResult: mocks.waitForCtrlResult,
  waitForResResult: mocks.waitForResResult,
  waitForTaskResult: mocks.waitForTaskResult,
}));
vi.mock('@/utils/controller', () => ({
  connectPreferredController: mocks.connectPreferredController,
  resolvePreferredController: mocks.resolvePreferredController,
  requiresUnlockedWorkstation: mocks.requiresUnlockedWorkstation,
}));
vi.mock('@/utils/resourcePath', () => ({
  computeResourcePaths: mocks.computeResourcePaths,
}));
vi.mock('@/utils/pipelineOverride', () => ({
  generateTaskPipelineOverride: mocks.generateTaskPipelineOverride,
}));
vi.mock('@/utils/piEnv', () => ({
  buildPiEnvVars: mocks.buildPiEnvVars,
}));

import { applyAlbumPlan, retryAlbum, startAlbum, stopAlbum, useAlbum } from '@/services/albumService';
import { planAlbumSync } from '@/utils/albumProgress';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();
  get length() { return this.store.size; }
  clear() { this.store.clear(); }
  getItem(key: string) { return this.store.get(key) ?? null; }
  key(index: number) { return [...this.store.keys()][index] ?? null; }
  removeItem(key: string) { this.store.delete(key); }
  setItem(key: string, value: string) { this.store.set(key, String(value)); }
}

const sampleDishes = CUISINE_RECIPES.slice(0, 2);

describe('albumService lifecycle', () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    vi.clearAllMocks();
    storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
      dispatchEvent: vi.fn(),
    });
    useAlbum.setState({
      busy: false,
      stopping: false,
      speed: 1,
      overwrite: false,
      sections: ['dishes'],
      lines: [],
      lastPlan: null,
      pendingPlan: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('propagates beginManual runId, syncs display profile, and collects run cleanly on success (including Web UI)', async () => {
    mocks.waitForTaskResult.mockResolvedValueOnce('succeeded');
    mocks.apiGet.mockResolvedValue({
      status: 'succeeded',
      lines: ['扫描完成'],
      results: { dishes: { count: 1, names: [sampleDishes[0].name] } },
    });

    await startAlbum();

    expect(mocks.maaService.beginManual).toHaveBeenCalledWith('maapetit-album-sync');
    expect(mocks.maaService.connectController).toHaveBeenCalledWith(
      'maapetit-album-sync',
      { type: 'Win32' },
      'run-album-42',
    );
    expect(mocks.syncDisplayProfile).toHaveBeenCalledWith('maapetit-album-sync');
    expect(mocks.maaService.loadResource).toHaveBeenCalledWith(
      'maapetit-album-sync',
      ['resource'],
      'run-album-42',
    );
    expect(mocks.maaService.startTasks).toHaveBeenCalledWith(
      'maapetit-album-sync',
      expect.any(Array),
      expect.any(Array),
      '',
      false,
      {},
      { name: 'Win32', type: 'Win32' },
      undefined,
      'run-album-42',
    );
    expect(mocks.appState.registerTaskIdName).toHaveBeenCalledWith(301, expect.any(String));
    expect(mocks.stopInstanceTasks).toHaveBeenCalledWith(
      'maapetit-album-sync',
      'run-album-42',
      'collect',
    );
    expect(mocks.maaService.destroyInstance).toHaveBeenCalledWith('maapetit-album-sync');
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!)).toEqual([sampleDishes[0].id]);
  });

  it('reports all blocked tabs on scan and replay without overwriting manual progress', async () => {
    const key = 'maapetit-creature-owned-v1';
    storage.setItem(key, '["41052"]');
    const results = {
      fish: { count: 2, names: ['银鯧', '赤紅'] },
      star: { count: 2, names: ['普通黃道蟹'] },
      flower: { count: 1, names: ['錯雏菊'] },
      dishes: { count: 1, names: ['海鮮大铺面'] },
    };
    mocks.waitForTaskResult.mockResolvedValueOnce('succeeded');
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: ['扫描完成'], results });
    useAlbum.setState({ overwrite: true, lastPlan: planAlbumSync(results, false) });

    for (const run of [startAlbum, retryAlbum]) {
      await run();
      const { lines, lastPlan, pendingPlan } = useAlbum.getState();
      expect(lastPlan).toBeNull();
      expect(pendingPlan).toBeNull();
      expect(lines).toEqual([
        '扫描完成',
        '水生 1/2 · 未匹配: 赤紅\n海岸 1/2\n花 0/1 · 未匹配: 錯雏菊',
        expect.stringContaining('覆盖模式已拦截'),
      ]);
      expect(storage.getItem(key)).toBe('["41052"]');
      expect(storage.getItem('maapetit-cuisine-owned-v1')).toBeNull();
    }

    useAlbum.setState({ overwrite: false });
    await retryAlbum();
    expect(JSON.parse(storage.getItem(key)!)).toContain('41052');
    expect(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!)).toEqual(['海鲜大铺面']);
    expect(useAlbum.getState().lastPlan?.totalUnmatched).toBe(1);
  });

  it('sends stop action with observed runId when user aborts via stopAlbum()', async () => {
    mocks.waitForTaskResult.mockImplementationOnce(
      (_id: number, options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    mocks.apiGet.mockResolvedValue(null);

    const pending = startAlbum();
    await vi.waitFor(() => {
      expect(mocks.maaService.startTasks).toHaveBeenCalledTimes(1);
    });
    stopAlbum();
    await pending;

    expect(mocks.stopInstanceTasks).toHaveBeenCalledWith(
      'maapetit-album-sync',
      'run-album-42',
      'stop',
    );
    expect(mocks.maaService.destroyInstance).toHaveBeenCalledWith('maapetit-album-sync');
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(useAlbum.getState().busy).toBe(false);
    expect(useAlbum.getState().stopping).toBe(false);
  });

  it('shows warning toast when overwrite requires confirmation so closed-dialog users are notified', async () => {
    storage.setItem(
      'maapetit-cuisine-owned-v1',
      JSON.stringify([sampleDishes[0].id, sampleDishes[1].id]),
    );
    const plan = planAlbumSync({ dishes: { count: 1, names: [sampleDishes[0].name] } }, true);
    applyAlbumPlan(plan, ['扫描完成']);

    expect(useAlbum.getState().pendingPlan).toBe(plan);
    await vi.waitFor(() => {
      expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    });
  });
});
