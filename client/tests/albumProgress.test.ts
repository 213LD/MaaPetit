import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AlbumMismatchError,
  commitAlbumSync,
  formatAlbumSyncMessage,
  planAlbumSync,
  resolveAlbumItemId,
  saveAlbum,
  type AlbumResults,
} from '@/utils/albumProgress';
import { creatures } from '@/utils/handbookCreatures';
import { CROP_CATALOG } from '@/utils/cropPlantingData';
import { CUISINE_RECIPES } from '@/utils/cuisineRecipes';
import { flowerTargets } from '@/utils/handbookFlowers';
import { flowerKey, getAllBaseFlowerKeys, getFlowerIconName } from '@/utils/flowerHybrid';
import {
  useSaveWorkbenchProgress,
  WORKBENCH_PROGRESS_RELOAD_EVENT,
} from '@/hooks/useSaveWorkbenchProgress';
import { makeWorkbenchDom } from './stubs/workbenchDom';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();
  failOnKey: string | null = null;

  get length() {
    return this.store.size;
  }

  clear() {
    this.store.clear();
  }

  getItem(key: string) {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number) {
    return [...this.store.keys()][index] ?? null;
  }

  removeItem(key: string) {
    this.store.delete(key);
  }

  setItem(key: string, value: string) {
    if (this.failOnKey === key) {
      throw new Error(`quota exceeded for ${key}`);
    }
    this.store.set(key, String(value));
  }
}

const sampleFish = creatures.filter((c) => c.kind === 'fish').slice(0, 2);
const sampleInsect = creatures.filter((c) => c.kind === 'insect').slice(0, 2);
const sampleShore = creatures.filter((c) => c.kind === 'shore').slice(0, 2);
const sampleCrop = CROP_CATALOG.flatMap((c) => c.fruits).slice(0, 2);
const sampleFlower = [...flowerTargets.values()].slice(0, 2);
const sampleDish = CUISINE_RECIPES.slice(0, 2);

let storage: MemoryStorage;
let events: string[];

beforeEach(() => {
  storage = new MemoryStorage();
  events = [];
  vi.stubGlobal('localStorage', storage);
  const win = Object.assign(new EventTarget(), {});
  win.addEventListener(WORKBENCH_PROGRESS_RELOAD_EVENT, (event) => {
    events.push((event as CustomEvent<string>).detail);
  });
  vi.stubGlobal('window', win);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('albumProgress', () => {
  it.each(['z香鱼', '香鱼A', 'ｚ香鱼'])('accepts a unique outside letter only in incremental mode: %s', (raw) => {
    const results = { fish: { count: 1, names: [raw] } };
    const plan = planAlbumSync(results, false);
    expect(plan.changes[0]?.next).toEqual(['41024']);
    expect(() => planAlbumSync(results, true)).toThrow();
    expect(results.fish.names).toEqual([raw]);
  });

  it.each(['zz香鱼', '香z鱼', 'z香鱼b', 'n鱼', 'x雏菊', '香鱼zz', 'z香渔'])('does not chain OCR guesses: %s', (raw) => {
    const plan = planAlbumSync({ fish: { count: 1, names: [raw] } }, false);
    expect(plan.totalMatched).toBe(0);
  });

  it('does not silently choose between a stray prefix and a misread first character', () => {
    const plan = planAlbumSync({ star: { count: 1, names: ['n海胆'] } }, false);
    expect(plan.totalMatched).toBe(0);
    expect(plan.summaries[0].suggestions[0].candidates).toEqual(expect.arrayContaining(['海胆', '绿海胆']));
  });

  it.each([
    { names: ['n海胆', '绿海胆'], remaining: ['海胆'] },
    { names: ['海胆', 'n海胆'], remaining: ['绿海胆'] },
    { names: ['n海胆', '海胆', '绿海胆'], remaining: [] },
  ])('excludes IDs already recognized anywhere on this tab: $names', ({ names, remaining }) => {
    const plan = planAlbumSync({ star: { count: names.length, names } }, false);
    expect(plan.totalMatched).toBe(names.length - 1);
    expect(plan.summaries[0].suggestions.flatMap((row) => row.candidates)).toEqual(remaining);
  });

  it('merges all four storage groups incrementally and preserves existing manual entries', () => {
    const existingCreature = creatures.find(
      (c) =>
        c.kind === 'fish' &&
        !sampleFish.some((s) => s.id === c.id),
    )!;
    storage.setItem('maapetit-creature-owned-v1', JSON.stringify([existingCreature.id]));
    storage.setItem('maapetit-crop-owned-v1', JSON.stringify([sampleCrop[1].id]));
    storage.setItem('maapetit-flower-owned-v1', JSON.stringify([]));

    const results: AlbumResults = {
      fish: { count: 1, names: [sampleFish[0].names['zh-CN']] },
      land: { count: 1, names: [sampleInsect[0].names['zh-CN']] },
      star: { count: 1, names: [sampleShore[0].names['zh-CN']] },
      crop: { count: 1, names: [sampleCrop[0].name] },
      flower: {
        count: 1,
        names: [getFlowerIconName(sampleFlower[0].family, sampleFlower[0].color)],
      },
      dishes: { count: 1, names: [sampleDish[0].name] },
    };

    const plan = planAlbumSync(results, false);
    expect(plan.partial).toBe(false);
    expect(plan.totalRemoved).toBe(0);
    expect(plan.totalUnmatched).toBe(0);
    expect(plan.totalMatched).toBe(6);

    const msg = commitAlbumSync(plan);
    expect(msg).toBeTruthy();

    const savedCreatures = JSON.parse(storage.getItem('maapetit-creature-owned-v1')!);
    expect(savedCreatures).toContain(existingCreature.id);
    expect(savedCreatures).toContain(sampleFish[0].id);
    expect(savedCreatures).toContain(sampleInsect[0].id);
    expect(savedCreatures).toContain(sampleShore[0].id);

    const savedCrops = JSON.parse(storage.getItem('maapetit-crop-owned-v1')!);
    expect(savedCrops).toEqual([sampleCrop[1].id, sampleCrop[0].id]);
    expect(savedCrops.every((id: unknown) => typeof id === 'number')).toBe(true);

    const savedFlowers = JSON.parse(storage.getItem('maapetit-flower-owned-v1')!);
    expect(savedFlowers).toEqual([flowerKey(sampleFlower[0].family, sampleFlower[0].color)]);

    const savedDishes = JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!);
    expect(savedDishes).toEqual([sampleDish[0].id]);

    expect(events).toEqual([
      'maapetit-creature-owned-v1',
      'maapetit-crop-owned-v1',
      'maapetit-flower-owned-v1',
      'maapetit-cuisine-owned-v1',
    ]);
  });

  it.each([false, true])('matches mixed scripts on all six tabs (overwrite=%s)', (overwrite) => {
    storage.setItem('maapetit-flower-owned-v1', '[]');
    const results = {
      fish: { count: 2, names: ['银鯧', '黑珍珠鳉'] },
      land: { count: 2, names: ['紅星藍弄蝶', '酢浆灰蝶'] },
      star: { count: 1, names: ['普通黃道蟹'] },
      crop: { count: 1, names: ['小麥'] },
      flower: { count: 1, names: ['黃雏菊', '黄雛菊'] },
      dishes: { count: 1, names: ['海鮮大铺面', '海鮮大鋪麵'] },
    };
    const plan = planAlbumSync(results, overwrite);
    expect(plan.totalMatched).toBe(8);
    expect(plan.totalUnmatched).toBe(0);
    expect(plan.changes.map((change) => change.next)).toEqual([
      ['41254', '41052', '44118', '44157', '43091'],
      [30215],
      ['daisy:yellow'],
      ['海鲜大铺面'],
    ]);
    commitAlbumSync(plan);
    expect(planAlbumSync(results, overwrite).changes).toEqual([]);
  });

  it('does not count a variant twice, match across tabs or guess an ambiguous color', () => {
    const results = {
      fish: { count: 2, names: ['銀鯧', '银鲳'] },
      land: { count: 1, names: ['銀鯧'] },
      flower: { count: 1, names: ['错雏菊'] },
    };
    const plan = planAlbumSync(results, false);
    expect(plan.totalMatched).toBe(1);
    expect(plan.totalUnmatched).toBe(2);
    expect(() => planAlbumSync({ fish: results.fish }, true)).toThrow();
  });

  it('recovers fish OCR variants without guessing other short names or weakening overwrite', () => {
    const results = { fish: { count: 2, names: ['银鯧', '赤紅'] } };
    const plan = planAlbumSync(results, false);
    const ids = ['银鲳', '赤魟'].map((name) => creatures.find((c) => c.names['zh-CN'] === name)!.id);
    expect(plan.changes[0].next).toEqual(ids);
    expect(plan.totalUnmatched).toBe(0);
    expect(() => planAlbumSync(results, true)).toThrow();
    const other = planAlbumSync({ land: results.fish, fish: { count: 1, names: ['银错'] } }, false);
    expect(other.totalMatched).toBe(0);
    expect(other.totalUnmatched).toBe(3);
  });

  it('recovers OCR aliases, punctuation noise, and unique edit-distance-1 typos', () => {
    const bitterling = creatures.find((c) => c.names['zh-CN'] === '彩石鳑鲏');
    const rainbowMinnow = creatures.find((c) => c.names['zh-CN'] === '彩虹鱥');
    const longDish = CUISINE_RECIPES.find((r) => r.name.length >= 4)!;
    const oneCharTypo = longDish.name.slice(0, -1) + 'X';

    const results: AlbumResults = {
      fish: {
        count: (bitterling ? 1 : 0) + (rainbowMinnow ? 1 : 0),
        names: [
          ...(bitterling ? [' 彩石·螃皱 '] : []),
          ...(rainbowMinnow ? ['彩虹鱼'] : []),
        ],
      },
      dishes: {
        count: 1,
        names: [oneCharTypo],
      },
      flower: {
        count: 1,
        names: ['白马齿苋'],
      },
    };

    const plan = planAlbumSync(results, false);
    const fishSummary = plan.summaries.find((s) => s.tab === 'fish')!;
    const dishSummary = plan.summaries.find((s) => s.tab === 'dishes')!;
    const flowerSummary = plan.summaries.find((s) => s.tab === 'flower')!;

    expect(fishSummary.matched).toBe(fishSummary.expected);
    expect(dishSummary.matched).toBe(1);
    expect(flowerSummary.matched).toBe(1);
    expect(plan.totalUnmatched).toBe(0);
  });

  it('keeps matched items in incremental mode when some OCR names are unmatched', () => {
    const results: AlbumResults = {
      dishes: {
        count: 2,
        names: [sampleDish[0].name, '完全不存在的菜名XYZ'],
      },
    };

    const plan = planAlbumSync(results, false);
    expect(plan.totalMatched).toBe(1);
    expect(plan.totalUnmatched).toBe(1);
    expect(plan.summaries[0].unmatched).toEqual(['完全不存在的菜名XYZ']);

    commitAlbumSync(plan);
    expect(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!)).toEqual([sampleDish[0].id]);
  });

  it('blocks overwrite mode on count mismatch and requires explicit confirmation for removals', () => {
    storage.setItem('maapetit-cuisine-owned-v1', JSON.stringify([sampleDish[0].id, sampleDish[1].id]));

    // Mismatch blocked in overwrite mode
    expect(() =>
      planAlbumSync(
        {
          dishes: { count: 2, names: [sampleDish[0].name] },
        },
        true,
      ),
    ).toThrow();

    // Exact match removes sampleDish[1]
    const validOverwrite: AlbumResults = {
      dishes: { count: 1, names: [sampleDish[0].name] },
    };
    const plan = planAlbumSync(validOverwrite, true);
    expect(plan.totalRemoved).toBe(1);

    // Non-interactive helper refuses unconfirmed deletion
    expect(() => saveAlbum(validOverwrite, true, false)).toThrow();
    expect(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!)).toEqual([
      sampleDish[0].id,
      sampleDish[1].id,
    ]);

    // Confirmed deletion succeeds
    saveAlbum(validOverwrite, true, true);
    expect(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1')!)).toEqual([sampleDish[0].id]);
  });

  it('does not delete sibling creature tabs during partial creature scan in overwrite mode', () => {
    storage.setItem(
      'maapetit-creature-owned-v1',
      JSON.stringify([sampleFish[0].id, sampleInsect[0].id]),
    );

    // Only fish tab was present (missing land/star): must NOT wipe insect entry
    const plan = planAlbumSync(
      {
        fish: { count: 1, names: [sampleFish[1].names['zh-CN']] },
      },
      true,
    );
    expect(plan.totalRemoved).toBe(0);
    commitAlbumSync(plan);

    const saved = JSON.parse(storage.getItem('maapetit-creature-owned-v1')!);
    expect(saved).toContain(sampleFish[0].id);
    expect(saved).toContain(sampleFish[1].id);
    expect(saved).toContain(sampleInsect[0].id);
  });

  it('disables fuzzy edit-distance-1 matching in strict overwrite mode', () => {
    const longDish = CUISINE_RECIPES.find((r) => r.name.length >= 4)!;
    const oneCharTypo = longDish.name.slice(0, -1) + 'X';

    // Incremental mode still recovers unique 1-char OCR typo
    const incrementalPlan = planAlbumSync({ dishes: { count: 1, names: [oneCharTypo] } }, false);
    expect(incrementalPlan.summaries[0].matched).toBe(1);

    // Overwrite mode rejects fuzzy match and blocks destructive replace on mismatch
    expect(() => planAlbumSync({ dishes: { count: 1, names: [oneCharTypo] } }, true)).toThrow();
  });

  it('migrates legacy flower/recipe IDs and tolerates corrupted localStorage', () => {
    // Legacy flower key 'daisy:champagne' migrates to 'daisy:pastel_pink'
    // Legacy recipe ID '绵密麦奶' migrates to '绵绵麦奶'
    storage.setItem('maapetit-flower-owned-v1', JSON.stringify(['daisy:champagne']));
    storage.setItem('maapetit-cuisine-owned-v1', JSON.stringify(['绵密麦奶']));
    storage.setItem('maapetit-crop-owned-v1', '{corrupted-json');

    const pastelDaisy = [...flowerTargets.values()].find(
      (item) => item.family === 'daisy' && item.color === 'pastel_pink',
    )!;
    const migratedDish = CUISINE_RECIPES.find((r) => r.id === '绵绵麦奶')!;

    const plan = planAlbumSync(
      {
        flower: {
          count: 1,
          names: [getFlowerIconName(pastelDaisy.family, pastelDaisy.color)],
        },
        dishes: {
          count: 1,
          names: [migratedDish.name],
        },
        crop: {
          count: 1,
          names: [sampleCrop[0].name],
        },
      },
      true,
    );

    // Migrated legacy IDs match scanned entries -> zero spurious removals!
    expect(plan.totalRemoved).toBe(0);
    // Corrupted crop storage was tolerated and replaced cleanly
    commitAlbumSync(plan);
    expect(JSON.parse(storage.getItem('maapetit-crop-owned-v1')!)).toEqual([sampleCrop[0].id]);
  });

  it('rolls back earlier storage writes atomically when a later key fails', () => {
    storage.setItem('maapetit-crop-owned-v1', JSON.stringify([sampleCrop[1].id]));
    storage.failOnKey = 'maapetit-cuisine-owned-v1';

    const plan = planAlbumSync(
      {
        crop: { count: 1, names: [sampleCrop[0].name] },
        dishes: { count: 1, names: [sampleDish[0].name] },
      },
      false,
    );

    expect(() => commitAlbumSync(plan)).toThrow('quota exceeded');
    expect(JSON.parse(storage.getItem('maapetit-crop-owned-v1')!)).toEqual([sampleCrop[1].id]);
    expect(storage.getItem('maapetit-cuisine-owned-v1')).toBeNull();
    expect(events).toEqual([]);
  });

  it('hot-reloads open useSaveWorkbenchProgress consumers without writing stale data back', async () => {
    const dom = makeWorkbenchDom();
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.document.defaultView);

    const setItemSpy = vi.spyOn(storage, 'setItem');
    const load = () => new Set<string>(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1') ?? '[]'));

    let observed: string[] = [];
    function Harness() {
      const [owned, setOwned] = React.useState<Set<string>>(() => load());
      observed = [...owned];
      useSaveWorkbenchProgress(
        'maapetit-cuisine-owned-v1',
        owned,
        true,
        undefined,
        { load, apply: setOwned },
      );
      return null;
    }

    const container = dom.document.body.appendChild(dom.document.createElement('div'));
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as HTMLElement);

    await React.act(async () => root.render(React.createElement(Harness)));
    expect(observed).toEqual([]);
    setItemSpy.mockClear();

    await React.act(async () => {
      saveAlbum({ dishes: { count: 1, names: [sampleDish[0].name] } }, false);
    });

    expect(observed).toEqual([sampleDish[0].id]);
    // Only commitAlbumSync itself wrote localStorage; the hook did NOT trigger a redundant writeback.
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    await React.act(async () => root.unmount());
  });

  it('aligns unset flower storage with base flower defaults across incremental and overwrite modes', () => {
    const baseKeys = new Set(getAllBaseFlowerKeys());
    const hybridFlower = [...flowerTargets.values()].find(
      (f) => !baseKeys.has(flowerKey(f.family, f.color)),
    )!;
    const hybridKey = flowerKey(hybridFlower.family, hybridFlower.color);

    // Incremental mode on unset flower storage preserves all default base flowers and adds hybrid.
    const incPlan = planAlbumSync(
      {
        flower: {
          count: 1,
          names: [getFlowerIconName(hybridFlower.family, hybridFlower.color)],
        },
      },
      false,
    );
    expect(incPlan.totalRemoved).toBe(0);
    commitAlbumSync(incPlan);
    const savedInc = JSON.parse(storage.getItem('maapetit-flower-owned-v1')!);
    expect(savedInc).toContain(hybridKey);
    expect(savedInc.length).toBeGreaterThan(baseKeys.size);

    // Overwrite mode on unset flower storage counts base flowers as removals and writes "[]" for 0.
    storage.removeItem('maapetit-flower-owned-v1');
    const zeroOverwrite = planAlbumSync({ flower: { count: 0, names: [] } }, true);
    expect(zeroOverwrite.totalRemoved).toBeGreaterThan(0);
    expect(zeroOverwrite.changes).toHaveLength(1);
    commitAlbumSync(zeroOverwrite);
    expect(storage.getItem('maapetit-flower-owned-v1')).toBe('[]');
  });

  it('matches simplified/variant creature aliases deterministically even in strict overwrite mode', () => {
    const plan = planAlbumSync(
      {
        fish: { count: 2, names: ['黑珍珠鳉', '黄金突额隆头鱼'] },
        land: { count: 1, names: ['酢浆灰蝶'] },
      },
      true,
    );
    expect(plan.totalMatched).toBe(3);
    expect(plan.totalUnmatched).toBe(0);
    expect(plan.totalShortfall).toBe(0);
  });

  it('surfaces blank OCR shortfalls and rejects null tab payloads', () => {
    const plan = planAlbumSync(
      {
        dishes: { count: 2, names: [sampleDish[0].name, '   '] },
      },
      false,
    );
    expect(plan.summaries[0].blankCount).toBe(1);
    expect(plan.totalShortfall).toBe(1);
    expect(formatAlbumSyncMessage(plan)).toMatch(/album\.savedWithUnmatched|1/);

    expect(() =>
      planAlbumSync({ dishes: null } as unknown as AlbumResults, false),
    ).toThrow();
  });

  it('folds newly added traditional variants, aliases folded curry name, and supports folded fuzzy typos', () => {
    const plan = planAlbumSync(
      {
        dishes: { count: 1, names: ['夢幻蒜蓉海鮮咖哩'] },
        land: { count: 1, names: ['酢浆灰X'] },
      },
      false,
    );
    expect(plan.totalMatched).toBe(2);
    expect(plan.totalUnmatched).toBe(0);
    expect(plan.changes.find((c) => c.group === 'cuisine')?.next).toContain('梦幻蒜蓉海鲜咖');

    // Strict overwrite mode still accepts exact folded alias without fuzzy guessing
    const strictPlan = planAlbumSync(
      { dishes: { count: 1, names: ['夢幻蒜蓉海鮮咖哩'] } },
      true,
    );
    expect(strictPlan.totalMatched).toBe(1);
    expect(() => planAlbumSync({ land: { count: 1, names: ['酢浆灰X'] } }, true)).toThrow(
      AlbumMismatchError,
    );
  });

  it('computes totalMissing per tab, tracks all covered groupSnapshots, and resolves canonical alias IDs', () => {
    storage.setItem('maapetit-crop-owned-v1', JSON.stringify([sampleCrop[0].id]));
    const plan = planAlbumSync(
      {
        crop: { count: 1, names: [sampleCrop[0].name] },
        dishes: { count: 2, names: [sampleDish[0].name, '不存在菜名'] },
        flower: { count: 2, names: ['   ', '   '] },
      },
      false,
    );
    // dishes: max(1 unmatched, 1 shortfall) = 1; flower: max(0 unmatched, 2 shortfall) = 2 -> totalMissing = 3
    expect(plan.totalUnmatched).toBe(1);
    expect(plan.totalShortfall).toBe(3);
    expect(plan.totalMissing).toBe(3);
    // Unchanged crop group is still present in groupSnapshots for overwrite drift checks.
    expect(plan.groupSnapshots.map((s) => s.key)).toEqual([
      'maapetit-crop-owned-v1',
      'maapetit-flower-owned-v1',
      'maapetit-cuisine-owned-v1',
    ]);
    expect(resolveAlbumItemId('flower', '白大花马齿苋')).toBe('portulaca:white');
    expect(resolveAlbumItemId('flower', '白马齿苋')).toBe('portulaca:white');
  });

  it('reloads useSaveWorkbenchProgress on cross-tab storage events', async () => {
    const dom = makeWorkbenchDom();
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.document.defaultView);

    const setItemSpy = vi.spyOn(storage, 'setItem');
    const load = () => new Set<string>(JSON.parse(storage.getItem('maapetit-cuisine-owned-v1') ?? '[]'));

    let observed: string[] = [];
    function Harness() {
      const [owned, setOwned] = React.useState<Set<string>>(() => load());
      observed = [...owned];
      useSaveWorkbenchProgress(
        'maapetit-cuisine-owned-v1',
        owned,
        true,
        undefined,
        { load, apply: setOwned },
      );
      return null;
    }

    const container = dom.document.body.appendChild(dom.document.createElement('div'));
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as HTMLElement);

    await React.act(async () => root.render(React.createElement(Harness)));
    setItemSpy.mockClear();

    await React.act(async () => {
      storage.setItem('maapetit-cuisine-owned-v1', JSON.stringify([sampleDish[1].id]));
      setItemSpy.mockClear();
      const evt = new Event('storage');
      Object.defineProperty(evt, 'key', { value: 'maapetit-cuisine-owned-v1' });
      dom.document.defaultView!.dispatchEvent(evt);
    });

    expect(observed).toEqual([sampleDish[1].id]);
    expect(setItemSpy).not.toHaveBeenCalled();

    await React.act(async () => root.unmount());
  });
});
