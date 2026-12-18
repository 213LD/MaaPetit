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
    keepPreparationAlive: vi.fn(() => vi.fn()),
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

import {
  applyAlbumChoices,
  applyAlbumPlan,
  confirmPendingAlbumOverwrite,
  retryAlbum,
  setAlbumOverwrite,
  startAlbum,
  stopAlbum,
  toggleAlbumSection,
  toggleCreatureTab,
  useAlbum,
} from '@/services/albumService';
import { clearCorrections, correctionCount, recallChoices } from '@/utils/albumCorrections';
import { planAlbumSync, readCreatureCounts } from '@/utils/albumProgress';
import { creatures } from '@/utils/handbookCreatures';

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
      retrying: false,
      stopping: false,
      speed: 1,
      overwrite: false,
      sections: ['dishes'],
      creatureTabs: ['fish', 'land', 'star'],
      skipUnchanged: false,
      lines: [],
      lastPlan: null,
      pendingPlan: null,
      review: null,
    });
    mocks.appState.globalOptionValues = {};
    mocks.appState.maaVersion = '5.0.0';
    mocks.stopInstanceTasks.mockResolvedValue(true);
    mocks.isTauri.mockReturnValue(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function sentParams() {
    const [, tasks] = mocks.maaService.startTasks.mock.calls[0] as unknown as [string, { pipeline_override: string }[]];
    const overrides = JSON.parse(tasks[0].pipeline_override);
    return overrides[overrides.length - 1].MaaPetit_AlbumSync.custom_action_param;
  }

  it('counts unique known IDs by tab and handles a fully skipped scan without writing', async () => {
    const insect = creatures.find((item) => item.kind === 'insect')!;
    const raw = JSON.stringify([insect.id, insect.id, 'unknown']);
    storage.setItem('maapetit-creature-owned-v1', raw);
    useAlbum.setState({ sections: ['creature'], skipUnchanged: true });
    toggleCreatureTab('fish');
    toggleCreatureTab('star');
    toggleCreatureTab('land'); // Cannot deselect the last tab.
    mocks.waitForTaskResult.mockResolvedValueOnce('succeeded');
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], results: {}, skipped: { land: 1 } });
    await startAlbum();
    expect(sentParams().creature_tabs).toEqual(['land']);
    expect(sentParams().creature_counts).toEqual(readCreatureCounts());
    expect(readCreatureCounts()).toMatchObject({ fish: { owned: 0 }, land: { owned: 1 }, star: { owned: 0 } });
    expect(storage.getItem('maapetit-creature-owned-v1')).toBe(raw);
    expect(useAlbum.getState().lastPlan).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledOnce());
  });

  it('preserves unselected tabs on partial overwrite and replay with mixed-script OCR', async () => {
    const key = 'maapetit-creature-owned-v1';
    const insect = creatures.find((item) => item.kind === 'insect')!;
    const fish = creatures.find((item) => item.names['zh-CN'] === '银鲳')!;
    storage.setItem(key, JSON.stringify([insect.id]));
    useAlbum.setState({ sections: ['creature'], creatureTabs: ['fish'], overwrite: true, skipUnchanged: true });
    mocks.waitForTaskResult.mockResolvedValueOnce('succeeded');
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [],
      results: { fish: { count: 1, names: ['银鯧'] } } });

    for (const run of [startAlbum, retryAlbum]) {
      await run();
      expect(JSON.parse(storage.getItem(key)!)).toEqual([insect.id, fish.id]);
      expect(useAlbum.getState().pendingPlan).toBeNull();
      expect(useAlbum.getState().lastPlan?.totalRemoved).toBe(0);
    }
    expect(sentParams().creature_tabs).toEqual(['fish']);
    expect(sentParams().creature_counts).toBeUndefined();
    expect(useAlbum.getState().lastPlan?.totalAdded).toBe(0);
  });

  it('never sends skip counts in overwrite mode or presents a stale running report as success', async () => {
    useAlbum.setState({ sections: ['creature'], overwrite: true, skipUnchanged: true });
    mocks.waitForTaskResult.mockResolvedValueOnce('failed');
    mocks.apiGet.mockResolvedValue({ status: 'running', lines: ['OCR in progress'], results: {} });
    await startAlbum();
    expect(sentParams().creature_counts).toBeUndefined();
    expect(useAlbum.getState().lines).toHaveLength(2);
    expect(mocks.toastError).toHaveBeenCalledOnce();
  });

  it('merges changed tabs only when another tab is skipped', async () => {
    const fish = creatures.find((item) => item.kind === 'fish')!;
    const shore = creatures.find((item) => item.kind === 'shore')!;
    storage.setItem('maapetit-creature-owned-v1', JSON.stringify([fish.id]));
    useAlbum.setState({ sections: ['creature'], skipUnchanged: true, creatureTabs: ['fish', 'star'] });
    mocks.waitForTaskResult.mockResolvedValueOnce('succeeded');
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], skipped: { fish: 1 },
      results: { star: { count: 1, names: [shore.names['zh-CN']] } } });
    await startAlbum();
    expect(useAlbum.getState().lastPlan?.completedTabs).toEqual(['star']);
    expect(JSON.parse(storage.getItem('maapetit-creature-owned-v1')!)).toEqual([fish.id, shore.id]);
  });

  it('reviews only scanned tabs and discards stale choices when the next scan skips all tabs', async () => {
    const key = 'maapetit-creature-owned-v1';
    const fish = creatures.find((item) => item.kind === 'fish')!;
    storage.setItem(key, JSON.stringify([fish.id]));
    useAlbum.setState({ sections: ['creature'], creatureTabs: ['fish', 'star'], skipUnchanged: true });
    mocks.waitForTaskResult.mockResolvedValueOnce('succeeded').mockResolvedValueOnce('succeeded');
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], skipped: { fish: 1 },
      results: { star: { count: 2, names: ['n海胆', '绿海胆'] } } });
    await startAlbum();
    const review = useAlbum.getState().review!;
    expect(review.rows).toMatchObject([{ tab: 'star', candidates: ['海胆'] }]);
    applyAlbumChoices(review, new Map([[0, '海胆']]), true);
    expect(readCreatureCounts()).toMatchObject({ fish: { owned: 1 }, star: { owned: 2 } });
    expect(correctionCount()).toBe(1);
    await retryAlbum();
    expect(useAlbum.getState().lastPlan?.totalUnmatched).toBe(0);
    expect(useAlbum.getState().lastPlan?.totalAdded).toBe(0);

    clearCorrections();
    await retryAlbum();
    const stale = useAlbum.getState().review!;
    expect(stale.rows).toHaveLength(1);
    const before = storage.getItem(key);
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], results: {}, skipped: { fish: 1, star: 2 } });
    await startAlbum();
    expect(useAlbum.getState().review).toBeNull();
    expect(useAlbum.getState().lastPlan).toBeNull();
    applyAlbumChoices(stale, new Map([[0, '海胆']]), true);
    expect(correctionCount()).toBe(0);
    expect(storage.getItem(key)).toBe(before);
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

  it('rechecks choices in stages, keeps the cache unchanged and asks before deleting', async () => {
    const key = 'maapetit-flower-owned-v1';
    storage.setItem(key, '["daisy:white"]');
    storage.setItem('maapetit-album-session-v1', 'a'.repeat(32));
    useAlbum.setState({ overwrite: true });
    const results = {
      fish: { count: 2, names: ['银鯧', '赤紅'] },
      flower: { count: 1, names: ['錯雏菊'] },
    };
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], results });
    await retryAlbum();
    const first = useAlbum.getState().review!;
    expect(first.rows[0].candidates[0]).toBe('赤魟');
    expect(first.rows[1].candidates).toContain('黄雏菊');
    applyAlbumChoices(first, new Map([[0, '黄雏菊']]));
    expect(useAlbum.getState().review).toBe(first);
    applyAlbumChoices(first, new Map([[0, '赤魟']]));
    expect(storage.getItem('maapetit-creature-owned-v1')).toBeNull();
    const second = useAlbum.getState().review!;
    expect(second.rows.map((r) => r.raw)).toEqual(['錯雏菊']);
    applyAlbumChoices(second, new Map([[0, '黄雏菊']]));
    expect(storage.getItem(key)).toBe('["daisy:white"]');
    expect(useAlbum.getState().review).toBeNull();
    expect(useAlbum.getState().pendingPlan?.totalRemoved).toBe(1);
    confirmPendingAlbumOverwrite();
    expect(JSON.parse(storage.getItem(key)!)).toEqual(['daisy:yellow']);
    expect(JSON.parse(storage.getItem('maapetit-creature-owned-v1')!)).toHaveLength(2);
    expect(results.fish.names).toEqual(['银鯧', '赤紅']);
    expect(results.flower.names).toEqual(['錯雏菊']);
  });

  it('only adds selected names, rejecting duplicate or stale choices and unrelated guesses', async () => {
    const key = 'maapetit-flower-owned-v1';
    storage.setItem(key, '[]');
    storage.setItem('maapetit-album-session-v1', 'b'.repeat(32));
    const results = { flower: { count: 4, names: ['白雏菊', '錯雏菊', '某雏菊', '无相关候选XYZ'] } };
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], results });
    await retryAlbum();
    const first = useAlbum.getState().review!;
    expect(first.rows).toHaveLength(2);
    expect(first.rows[0].candidates).not.toContain('白雏菊');
    expect(first.rows[0].candidates.length).toBeLessThanOrEqual(6);
    applyAlbumChoices(first, new Map([[0, '黄雏菊'], [1, '黄雏菊']]));
    expect(JSON.parse(storage.getItem(key)!)).toEqual(['daisy:white']);
    applyAlbumChoices(first, new Map([[1, '黄雏菊']]));
    expect(JSON.parse(storage.getItem(key)!)).toEqual(['daisy:white', 'daisy:yellow']);
    expect(useAlbum.getState().lastPlan?.totalUnmatched).toBe(2);
    mocks.apiGet.mockResolvedValue(null);
    await retryAlbum();
    expect(useAlbum.getState().review).toBeNull();
    applyAlbumChoices(first, new Map([[0, '红雏菊']]));
    expect(JSON.parse(storage.getItem(key)!)).toEqual(['daisy:white', 'daisy:yellow']);
  });

  it('offers cached names on task failure but only adds the choices, never replacing progress', async () => {
    const key = 'maapetit-flower-owned-v1';
    storage.setItem(key, '["daisy:white"]');
    useAlbum.setState({ overwrite: true });
    mocks.waitForTaskResult.mockResolvedValueOnce('failed');
    mocks.apiGet.mockResolvedValue({ status: 'failed', lines: ['扫描中断'], results: {
      flower: { count: 2, names: ['青雏菊', '錯雏菊'] },
    } });
    await startAlbum();
    expect(useAlbum.getState().review?.rows[0].raw).toBe('錯雏菊');
    await retryAlbum();
    expect(storage.getItem(key)).toBe('["daisy:white"]');
    applyAlbumChoices(useAlbum.getState().review!, new Map([[0, '黄雏菊']]), true);
    expect(correctionCount()).toBe(0);
    expect(JSON.parse(storage.getItem(key)!)).toEqual(['daisy:white', 'daisy:yellow']);
    expect(useAlbum.getState().pendingPlan).toBeNull();
    expect(useAlbum.getState().review).toBeNull();
  });

  it('remembers only opted-in successful choices and never bypasses overwrite checks', async () => {
    const key = 'maapetit-flower-owned-v1';
    storage.setItem(key, '[]');
    storage.setItem('maapetit-album-session-v1', 'a'.repeat(32));
    const results = { flower: { count: 1, names: ['錯雏菊'] } };
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], results });
    await retryAlbum();
    applyAlbumChoices(useAlbum.getState().review!, new Map([[0, '黄雏菊']]));
    expect(correctionCount()).toBe(0);
    await retryAlbum();
    applyAlbumChoices(useAlbum.getState().review!, new Map([[0, '黄雏菊']]), true);
    expect(correctionCount()).toBe(1);
    storage.setItem(key, '[]');
    await retryAlbum();
    expect(useAlbum.getState().review).toBeNull();
    expect(storage.getItem(key)).toBe('["daisy:yellow"]');
    expect(useAlbum.getState().lines.join(' ')).toContain('已应用 1 条');
    expect(results.flower.names).toEqual(['錯雏菊']);
    useAlbum.setState({ overwrite: true });
    await retryAlbum();
    expect(useAlbum.getState().review?.rows[0].raw).toBe('錯雏菊');
    expect(useAlbum.getState().pendingPlan).toBeNull();
    clearCorrections();
    useAlbum.setState({ overwrite: false });
    await retryAlbum();
    expect(useAlbum.getState().review?.rows).toHaveLength(1);
    expect(storage.getItem(key)).toBe('["daisy:yellow"]');
  });

  it('does not learn a selection when saving progress fails', async () => {
    storage.setItem('maapetit-flower-owned-v1', '[]');
    storage.setItem('maapetit-album-session-v1', 'a'.repeat(32));
    const results = { flower: { count: 1, names: ['錯雏菊'] } };
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], results });
    await retryAlbum();
    const review = useAlbum.getState().review!;
    vi.spyOn(storage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    applyAlbumChoices(review, new Map([[0, '黄雏菊']]), true);
    expect(useAlbum.getState().review).toBe(review);
    expect(correctionCount()).toBe(0);
    expect(storage.getItem('maapetit-flower-owned-v1')).toBe('[]');
  });

  it('ignores malformed, stale, wrong-tab, ambiguous and colliding memories', () => {
    const key = 'maapetit-album-corrections-v1';
    const row = { tab: 'flower' as const, raw: '錯雏菊', index: 0, candidates: ['黄雏菊'] };
    const item = { tab: row.tab, raw: row.raw, label: '黄雏菊' };
    const results = { flower: { count: 2, names: [row.raw, '某雏菊'] } };
    for (const bad of ['{', '[null]', '{}', JSON.stringify([{ ...item, tab: 'fish' }]),
      JSON.stringify([{ ...item, label: '无效名称' }]), JSON.stringify([item, item])]) {
      storage.setItem(key, bad);
      expect(recallChoices(results, [row])).toEqual([]);
    }
    storage.setItem(key, JSON.stringify([item, { ...item, raw: '某雏菊' }]));
    expect(recallChoices(results, [row, { ...row, raw: '某雏菊', index: 1 }])).toEqual([]);
    expect(recallChoices({ flower: { count: 2, names: [row.raw, row.raw] } }, [row])).toEqual([]);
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

  it('re-reads store state after syncDisplayProfile and keeps preparation alive', async () => {
    const stopKeepAlive = vi.fn();
    mocks.maaService.keepPreparationAlive.mockReturnValueOnce(stopKeepAlive);
    mocks.syncDisplayProfile.mockImplementationOnce(async () => {
      mocks.appState.globalOptionValues = { DisplayProfile: { caseName: 'Fullscreen16x10' } };
      mocks.appState.maaVersion = '5.4.0';
      return 'Fullscreen16x10';
    });
    mocks.waitForTaskResult.mockResolvedValueOnce('succeeded');
    mocks.apiGet.mockResolvedValue({
      status: 'succeeded',
      lines: ['扫描完成'],
      results: { dishes: { count: 1, names: [sampleDishes[0].name] } },
    });

    await startAlbum();

    expect(mocks.maaService.keepPreparationAlive).toHaveBeenCalledWith(
      'maapetit-album-sync',
      'run-album-42',
    );
    expect(stopKeepAlive).toHaveBeenCalled();
    expect(mocks.generateTaskPipelineOverride).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      'Win32',
      'Base',
      { DisplayProfile: { caseName: 'Fullscreen16x10' } },
    );
    expect(mocks.buildPiEnvVars).toHaveBeenCalledWith(
      expect.objectContaining({ maaVersion: '5.4.0' }),
    );
  });

  it('skips destroyInstance and focusWindow when stopInstanceTasks reports still running', async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.stopInstanceTasks.mockResolvedValueOnce(false);
    mocks.waitForTaskResult.mockResolvedValueOnce('failed');
    mocks.invoke.mockResolvedValue(null);

    await startAlbum();

    expect(mocks.maaService.destroyInstance).not.toHaveBeenCalled();
    expect(mocks.focusWindow).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalled();
  });

  it('skips destroyInstance and focusWindow when stopInstanceTasks rejects', async () => {
    mocks.isTauri.mockReturnValue(true);
    mocks.stopInstanceTasks.mockRejectedValueOnce(new Error('IPC stop failed'));
    mocks.waitForTaskResult.mockResolvedValueOnce('failed');
    mocks.invoke.mockResolvedValue(null);

    await startAlbum();

    expect(mocks.maaService.destroyInstance).not.toHaveBeenCalled();
    expect(mocks.focusWindow).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('IPC stop failed');
  });

  it('aborts active album sync on global mxu-stop-tasks event', async () => {
    const doc = new EventTarget();
    vi.stubGlobal('document', doc);
    mocks.waitForTaskResult.mockImplementationOnce(
      (_id: number, options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

    const pending = startAlbum();
    await vi.waitFor(() => {
      expect(mocks.maaService.startTasks).toHaveBeenCalledTimes(1);
    });
    doc.dispatchEvent(new Event('mxu-stop-tasks'));
    await pending;

    expect(mocks.stopInstanceTasks).toHaveBeenCalledWith(
      'maapetit-album-sync',
      'run-album-42',
      'stop',
    );
    expect(useAlbum.getState().busy).toBe(false);
  });

  it('clears stale pendingPlan on option toggle and refreshes on localStorage drift before overwrite', () => {
    storage.setItem(
      'maapetit-cuisine-owned-v1',
      JSON.stringify([sampleDishes[0].id, sampleDishes[1].id]),
    );
    const results = { dishes: { count: 1, names: [sampleDishes[0].name] } };
    const plan = planAlbumSync(results, true);
    applyAlbumPlan(plan, ['扫描完成'], results);
    expect(useAlbum.getState().pendingPlan?.totalRemoved).toBe(1);

    // Manual edit in workbench while waiting for confirmation adds a third dish.
    const thirdDish = CUISINE_RECIPES[2];
    storage.setItem(
      'maapetit-cuisine-owned-v1',
      JSON.stringify([sampleDishes[0].id, sampleDishes[1].id, thirdDish.id]),
    );

    // First confirmation detects drift and recalculates removal count (2) instead of blindly writing.
    confirmPendingAlbumOverwrite();
    expect(useAlbum.getState().pendingPlan?.totalRemoved).toBe(2);
    expect(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!)).toHaveLength(3);

    // Second confirmation with stable storage commits cleanly.
    confirmPendingAlbumOverwrite();
    expect(useAlbum.getState().pendingPlan).toBeNull();
    expect(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!)).toEqual([sampleDishes[0].id]);

    // Option toggles clear pending overwrite confirmations.
    storage.setItem(
      'maapetit-cuisine-owned-v1',
      JSON.stringify([sampleDishes[0].id, sampleDishes[1].id]),
    );
    applyAlbumPlan(planAlbumSync(results, true), ['扫描完成'], results);
    expect(useAlbum.getState().pendingPlan).not.toBeNull();
    setAlbumOverwrite(false);
    expect(useAlbum.getState().pendingPlan).toBeNull();

    applyAlbumPlan(planAlbumSync(results, true), ['扫描完成'], results);
    expect(useAlbum.getState().pendingPlan).not.toBeNull();
    toggleAlbumSection('creature');
    expect(useAlbum.getState().pendingPlan).toBeNull();
  });

  it('fires warning toast instead of green success when incremental scan matches zero of non-zero expected', async () => {
    const plan = planAlbumSync({ dishes: { count: 3, names: ['   ', '   ', '   '] } }, false);
    applyAlbumPlan(plan, ['扫描完成']);
    await vi.waitFor(() => {
      expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    });
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it('detects drift in an unchanged group during multi-section overwrite confirmation', () => {
    // Dishes has 1 removal; flower initially matches local storage (0 diff -> not in plan.changes).
    storage.setItem(
      'maapetit-cuisine-owned-v1',
      JSON.stringify([sampleDishes[0].id, sampleDishes[1].id]),
    );
    storage.setItem('maapetit-flower-owned-v1', JSON.stringify(['daisy:white']));
    const results = {
      dishes: { count: 1, names: [sampleDishes[0].name] },
      flower: { count: 1, names: ['白雏菊'] },
    };
    const plan = planAlbumSync(results, true);
    expect(plan.changes.map((c) => c.key)).toEqual(['maapetit-cuisine-owned-v1']);
    applyAlbumPlan(plan, ['扫描完成'], results);

    // User manually ticks another flower while overwrite confirmation is waiting.
    storage.setItem('maapetit-flower-owned-v1', JSON.stringify(['daisy:white', 'daisy:yellow']));
    confirmPendingAlbumOverwrite();
    // Drift in the previously-unchanged flower group is detected and recalculated (now 2 removals total)!
    expect(useAlbum.getState().pendingPlan?.totalRemoved).toBe(2);
    expect(JSON.parse(storage.getItem('maapetit-flower-owned-v1')!)).toEqual([
      'daisy:white',
      'daisy:yellow',
    ]);
  });

  it('prunes committed candidates on failed-scan review, preserves lastPlan, and shows cached log on replay failure', async () => {
    storage.setItem('maapetit-flower-owned-v1', '[]');
    storage.setItem('maapetit-album-session-v1', 'c'.repeat(32));
    useAlbum.setState({ overwrite: true });
    mocks.apiGet.mockResolvedValue({
      status: 'failed',
      lines: ['水生 · 已缓存识别结果', '页面已切换，停止输入。'],
      results: {
        flower: { count: 2, names: ['錯雏菊', '某雏菊'] },
      },
    });
    await retryAlbum();
    // Cached failure log is surfaced before the generic failure toast/line.
    expect(useAlbum.getState().lines).toContain('页面已切换，停止输入。');
    const review = useAlbum.getState().review!;
    expect(review.rows).toHaveLength(2);
    expect(review.rows[1].candidates).toContain('黄雏菊');

    applyAlbumChoices(review, new Map([[0, '黄雏菊']]));
    // Failed-scan incremental apply does NOT fabricate a 1/1 lastPlan and prunes '黄雏菊' from row 1.
    expect(useAlbum.getState().lastPlan).toBeNull();
    const remaining = useAlbum.getState().review!;
    expect(remaining.rows).toHaveLength(1);
    expect(remaining.rows[0].candidates).not.toContain('黄雏菊');
  });

  it('prevents staged apply from remembering originally duplicate raw strings and blocks alias duplicates', async () => {
    storage.setItem('maapetit-flower-owned-v1', '[]');
    storage.setItem('maapetit-album-session-v1', 'd'.repeat(32));
    // Same raw OCR string appears twice -> ambiguous, must never be remembered even across stages.
    const dupResults = { flower: { count: 2, names: ['錯雏菊', '錯雏菊'] } };
    mocks.apiGet.mockResolvedValue({ status: 'succeeded', lines: [], results: dupResults });
    await retryAlbum();
    const stage1 = useAlbum.getState().review!;
    expect(stage1.rows).toHaveLength(2);
    applyAlbumChoices(stage1, new Map([[0, '黄雏菊']]), true);
    expect(correctionCount()).toBe(0);
    const stage2 = useAlbum.getState().review!;
    expect(stage2.rows).toHaveLength(1);
    applyAlbumChoices(stage2, new Map([[0, '白雏菊']]), true);
    expect(correctionCount()).toBe(0);

    // Rejects picking two different labels that resolve to the same canonical flower ID.
    const aliasReview = {
      report: {
        status: 'succeeded' as const,
        lines: [],
        results: { flower: { count: 2, names: ['白大花马齿x', '白马齿x'] } },
      },
      overwrite: false,
      rows: [
        { tab: 'flower' as const, index: 0, raw: '白大花马齿x', candidates: ['白大花马齿苋'] },
        { tab: 'flower' as const, index: 1, raw: '白马齿x', candidates: ['白马齿苋'] },
      ],
    };
    useAlbum.setState({ review: aliasReview, overwrite: false });
    storage.setItem('maapetit-flower-owned-v1', '[]');
    applyAlbumChoices(aliasReview, new Map([[0, '白大花马齿苋'], [1, '白马齿苋']]));
    // Rejected as canonical duplicate -> review stays untouched and nothing written.
    expect(useAlbum.getState().review).toBe(aliasReview);
    expect(storage.getItem('maapetit-flower-owned-v1')).toBe('[]');
  });
});
