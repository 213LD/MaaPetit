import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLOWER_INVENTORY_KEY, getInventoryLayoutInputs, readInventory } from '@/utils/flowerBoard';
import {
  estimateYieldDistribution,
  evaluateGarden,
  flowerKey,
  getFamilyRecipes,
  solveMultiRecipeFlowerLayout,
  type FlowerColorId,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';
import {
  FLOWER_PLAN_KEY,
  defaultFlowerPlan,
  defaultFlowerTrial,
  flowerPlanSettings,
  getTargetPriority,
  loadFlowerPlan,
  type FlowerPlan,
  type TargetPriority,
} from '@/utils/flowerPlan';

const winter: SolveMultiRecipeParams = {
  family: 'winter_adonis',
  recipes: getFamilyRecipes('winter_adonis').filter(r => r.result !== 'blush'),
  spaceMode: 'unbounded', rows: 7, cols: 7, boundaryMode: 'open_grass',
  quantityMode: 'fixed_pair', colorCounts: { white: 41, orange: 7, cream: 4, sky_blue: 4 },
  totalCount: 56, strictNoByproduct: false, objective: 'max_judgments', effectiveRate: 0.08,
};

function run(params: SolveMultiRecipeParams, mode: TargetPriority, order: FlowerColorId[] = []) {
  const targetColors = params.recipes.map(r => r.result);
  const priority = getTargetPriority(params.family, targetColors, mode, order);
  const layout = solveMultiRecipeFlowerLayout({ ...params, targetRanks: priority.ranks });
  const result = evaluateGarden(layout.rows, layout.cols, layout.cells, {
    obstacles: layout.obstacles, boundaryMode: layout.boundaryMode,
    targetFamily: params.family, targetColors,
  });
  const checks = Object.fromEntries(result.outcomeCounts.map(o => [o.color, o.judgments]));
  const positions = (color: FlowerColorId) => layout.cells.flatMap((cell, i) =>
    cell?.color === color ? [result.perCell[i].targetJudgments] : []);
  return { priority, layout, result, checks, positions };
}

describe('flower layout target priority', () => {
  it('assigns all four best spots to the parents of gold Frostwhite without losing total checks', () => {
    const balanced = run(winter, 'balanced');
    const quality = run(winter, 'quality');
    expect(balanced.layout).toEqual(solveMultiRecipeFlowerLayout(winter));
    expect(balanced.checks.frostwhite).toBe(50);
    expect(quality.priority.ordered).toEqual(['frostwhite', 'sky_blue', 'cream']);
    expect(quality.positions('sky_blue')).toEqual([7, 7, 7, 7]);
    expect(quality.checks).toEqual({ frostwhite: 56, sky_blue: 48, cream: 82 });
    expect(quality.layout.usedByColor).toEqual(winter.colorCounts);
    expect(quality.result.targetJudgments).toBe(balanced.result.targetJudgments);
    expect(quality.result.targetJudgments).toBe(186);
  });

  it('lets custom order override quality and keeps unranked targets in quality order', () => {
    const custom = run(winter, 'custom', ['blush', 'sky_blue']);
    expect(custom.priority.ordered).toEqual(['sky_blue', 'frostwhite', 'cream']);
    expect(custom.positions('cream')).toEqual([7, 7, 7, 7]);
    expect(custom.checks.sky_blue).toBe(56);
    expect(custom.result.targetJudgments).toBe(186);
    const equal = getTargetPriority('winter_adonis', ['white', 'blush', 'cream'], 'quality', []);
    expect(equal.ranks.blush).toBe(equal.ranks.cream);
    expect(equal.ordered.at(-1)).toBe('white');
  });

  it('reserves scarce spots before filling the highest-priority parent budget', () => {
    const limited: SolveMultiRecipeParams = {
      ...winter, spaceMode: 'custom', rows: 3, cols: 3,
      colorCounts: { white: 8, orange: 50, cream: 2, sky_blue: 3 },
    };
    const quality = run(limited, 'quality');
    expect(quality.layout.usedByColor).toMatchObject({ sky_blue: 3, cream: 1, orange: 1 });
    expect(quality.checks.sky_blue).toBeGreaterThan(0);
    const custom = run(limited, 'custom', ['sky_blue', 'frostwhite', 'cream']);
    expect(custom.layout.usedByColor).toMatchObject({ cream: 2, sky_blue: 2, orange: 1 });
    const balanced = run(limited, 'balanced');
    expect(balanced.layout).toEqual(solveMultiRecipeFlowerLayout(limited));
    expect(quality.result.targetJudgments).toBe(balanced.result.targetJudgments);
  });

  it('keeps terrain, wall and quantity constraints with max expected yield', () => {
    const obstacles = Array.from({ length: 49 }, (_, i) => i % 8 === 0);
    const params: SolveMultiRecipeParams = {
      ...winter, spaceMode: 'custom', obstacles, boundaryMode: 'walled',
      objective: 'max_expected', quantityMode: 'auto_split', totalCount: 21,
    };
    const { layout, positions } = run(params, 'custom', ['cream', 'sky_blue', 'frostwhite']);
    expect(layout.boundaryMode).toBe('walled');
    expect(layout.totalUsed).toBeLessThanOrEqual(21);
    expect(layout.cells.every((c, i) => !obstacles[i] || !c)).toBe(true);
    expect(Math.min(...positions('orange'))).toBeGreaterThanOrEqual(Math.max(...positions('cream')));
    expect(Math.min(...positions('cream'))).toBeGreaterThanOrEqual(Math.max(...positions('sky_blue')));
    expect(layout.bestSplitByColor).toEqual(layout.usedByColor);
  });

  it('uses custom target checks to distinguish tied layouts in a four-color chain', () => {
    const params: SolveMultiRecipeParams = {
      ...winter, family: 'violet', recipes: getFamilyRecipes('violet').slice(0, 3),
      spaceMode: 'custom', rows: 5, cols: 5,
      colorCounts: { purple: 3, teal: 3, pink: 3, fuchsia: 3 },
    };
    const a = run(params, 'custom', ['fuchsia', 'primrose', 'twilight']);
    const b = run(params, 'custom', ['twilight', 'primrose', 'fuchsia']);
    expect(a.result.targetJudgments).toBe(b.result.targetJudgments);
    expect(a.checks.fuchsia).toBeGreaterThan(b.checks.fuchsia);
    expect(b.checks.twilight).toBeGreaterThan(a.checks.twilight);
  });

  it('keeps the balanced solution as a candidate when priorities change the search path', () => {
    const params: SolveMultiRecipeParams = {
      ...winter, family: 'violet', recipes: getFamilyRecipes('violet').slice(0, 3),
      spaceMode: 'custom', rows: 5, cols: 5,
      colorCounts: { purple: 5, teal: 5, pink: 5, fuchsia: 5 },
    };
    const balanced = run(params, 'balanced');
    const custom = run(params, 'custom', ['twilight', 'fuchsia', 'primrose']);
    expect(custom.result.targetJudgments).toBeGreaterThanOrEqual(balanced.result.targetJudgments);
    expect(custom.checks.twilight).toBeGreaterThan(balanced.checks.twilight);

    const expected = (mode: TargetPriority) => {
      const { layout } = run({ ...params, objective: 'max_expected' }, mode, ['primrose', 'twilight', 'fuchsia']);
      return estimateYieldDistribution(layout.rows, layout.cols, layout.cells, {
        boundaryMode: layout.boundaryMode, targetFamily: params.family,
        targetColors: params.recipes.map(r => r.result),
        baseRate: params.effectiveRate, guestWaterCount: 0, npcWaterCount: 0,
      }).expectedTargetYield;
    };
    expect(expected('custom')).toBeGreaterThanOrEqual(expected('balanced') - 1e-6);
  });

  it('keeps strict byproduct avoidance ahead of target priority', () => {
    const recipes = getFamilyRecipes('portulaca');
    const { result } = run({
      ...winter, family: 'portulaca', recipes: [recipes[1], recipes[3]],
      spaceMode: 'custom', strictNoByproduct: true, colorCounts: { yellow: 7, purple: 3, blush: 4 },
    }, 'custom', ['sunset', 'tangerine']);
    expect(result.byproductJudgments).toBe(0);
    expect(result.outcomeCounts.filter(o => o.isTarget)).toHaveLength(2);
  });
});

describe('last flower layout', () => {
  afterEach(() => vi.unstubAllGlobals());

  function restore(value: unknown) {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === FLOWER_PLAN_KEY ? JSON.stringify(value) : null,
    });
    return loadFlowerPlan();
  }

  it('keeps the last solver objective when reopening on another tab (#426)', () => {
    const initial = defaultFlowerPlan();
    expect(initial.objective).toBe('max_judgments');

    const reopen = (plan: FlowerPlan, objective: FlowerPlan['objective']) =>
      restore({ plan: flowerPlanSettings({ ...plan, objective }), showSimulator: false });
    const expected = reopen(initial, 'max_expected');
    expect(expected.showSimulator).toBe(false);
    expect(expected.plan.objective).toBe('max_expected');
    expect(reopen(expected.plan, 'max_judgments').plan.objective).toBe('max_judgments');
  });

  it('clears trial counts and hand placement without resetting session preferences', () => {
    const prefs = { strictNoByproduct: true, guestWaterCount: 2, npcWaterCount: 3, baseRatePct: 10 };
    const trial: FlowerPlan = {
      ...defaultFlowerPlan(), ...prefs, quantityMode: 'fixed_pair', totalCount: 28,
      colorCounts: { white: 13 }, customTool: 'plant', manualCells: [null],
    };
    const reset = { ...trial, ...defaultFlowerTrial('white') };
    expect(reset).toEqual({ ...defaultFlowerPlan(), ...prefs, brushColor: 'white' });
    const reopened = restore({ plan: flowerPlanSettings(reset), showSimulator: true });
    expect(reopened.plan).toEqual(defaultFlowerPlan());
  });

  it('retains recipes, priority and terrain while dropping old counts and saved cells', () => {
    const customObstacles = new Array<boolean>(49).fill(false);
    customObstacles[5] = true;
    const plan: FlowerPlan = {
      ...defaultFlowerPlan(), simFamily: winter.family,
      activeTargets: winter.recipes.map(r => r.result),
      customOrder: ['sky_blue', 'cream', 'frostwhite'], priorityMode: 'custom', objective: 'max_expected',
      spaceMode: 'custom', boundaryMode: 'walled', customObstacles,
      quantityMode: 'fixed_pair', colorCounts: winter.colorCounts, totalCount: 56,
      customTool: 'plant', brushColor: 'frostwhite', manualCells: new Array(49).fill(null),
      guestWaterCount: 2, npcWaterCount: 4, baseRatePct: 11, strictNoByproduct: true,
    };
    const settings = flowerPlanSettings(plan);
    expect(settings).toEqual({
      simFamily: winter.family, activeTargets: ['cream', 'sky_blue', 'frostwhite'],
      customOrder: ['sky_blue', 'cream', 'frostwhite'], priorityMode: 'custom', objective: 'max_expected',
      spaceMode: 'custom', boundaryMode: 'walled', customRows: 7, customCols: 7, customObstacles,
    });
    const old = restore({ plan, showSimulator: true, layout: run(winter, 'quality').layout });
    const current = restore({ plan: settings, showSimulator: true });
    expect(old).toEqual(current);
    expect(current).toEqual({
      plan: { ...defaultFlowerPlan(), ...settings, brushColor: winter.recipes[0].parentA },
      showSimulator: true,
    });
  });

  it('recomputes a three-target layout from the latest board counts and respects the inventory key', () => {
    const stock = {
      'winter_adonis:white': 41, 'winter_adonis:orange': 7, 'winter_adonis:cream': 4,
      'winter_adonis:sky_blue': 4, 'daisy:white': 10,
    };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === FLOWER_INVENTORY_KEY ? JSON.stringify(stock) : null,
    });
    const fromBoard = () => run({
      ...winter, ...getInventoryLayoutInputs(winter.recipes, readInventory()),
    }, 'quality');
    expect(fromBoard().layout.usedByColor).toEqual(winter.colorCounts);
    stock['winter_adonis:cream'] = 5;
    const updated = fromBoard();
    expect(updated.layout.totalUsed).toBe(57);
    expect(updated.layout.usedByColor).toEqual({ ...winter.colorCounts, cream: 5 });
    stock['winter_adonis:cream'] = 0;
    const partial = fromBoard();
    expect(partial.layout.usedByColor).toMatchObject({ orange: 7, sky_blue: 4 });
    expect(partial.layout.usedByColor.cream).toBeUndefined();
    expect(partial.layout.usedByColor.white! + partial.layout.unusedByColor.white!).toBe(41);
    expect(partial.checks.sky_blue).toBeUndefined();
    stock['winter_adonis:white'] = 0;
    expect(fromBoard().layout.totalUsed).toBe(0);
  });

  it('uses actual board stock above the manual slider limit and requires two parents for self-crosses', () => {
    const self = getFamilyRecipes('daisy').find(r => r.parentA === r.parentB)!;
    const key = flowerKey(self.family, self.parentA);
    const inputs = (n: number) => getInventoryLayoutInputs([self], { [key]: n });
    expect(inputs(1).recipes).toHaveLength(0);
    expect(inputs(2).recipes).toEqual([self]);
    expect(inputs(80).colorCounts[self.parentA]).toBe(80);
  });

  it('ignores obsolete recipes or broken terrain and can start without local storage', () => {
    const fallback = { plan: defaultFlowerPlan(), showSimulator: false };
    expect(restore({ plan: { ...defaultFlowerPlan(), activeTargets: ['obsolete'] } })).toEqual(fallback);
    expect(restore({ plan: { ...defaultFlowerPlan(), customRows: 900 } })).toEqual(fallback);
    vi.stubGlobal('localStorage', { getItem: () => '{' });
    expect(loadFlowerPlan()).toEqual(fallback);
    vi.stubGlobal('localStorage', { getItem() { throw new Error('storage unavailable'); } });
    expect(loadFlowerPlan()).toEqual(fallback);
  });
});
