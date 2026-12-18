import { describe, expect, it } from 'vitest';
import {
  computeEffectiveBreedingRate,
  estimateYieldDistribution,
  evaluateGarden,
  getFamilyRecipes,
  solveMultiRecipeFlowerLayout,
  type SolveMultiRecipeParams,
  type SolveMultiRecipeResult,
} from '@/utils/flowerHybrid';
import { solveFlowerPlan } from '@/utils/flowerSolver';

const winter = getFamilyRecipes('winter_adonis');
const pair: SolveMultiRecipeParams = {
  family: 'winter_adonis', recipes: winter.slice(0, 1),
  spaceMode: 'unbounded', rows: 7, cols: 7, boundaryMode: 'open_grass',
  quantityMode: 'fixed_pair', colorCounts: { orange: 23, white: 92 }, totalCount: 115,
  strictNoByproduct: true, objective: 'max_expected', effectiveRate: 0.08,
};

function stats(params: SolveMultiRecipeParams, layout: SolveMultiRecipeResult) {
  const { rows, cols, cells, boundaryMode, obstacles } = layout;
  const targetColors = params.recipes.map(r => r.result);
  const options = { boundaryMode, obstacles, targetFamily: params.family, targetColors };
  const garden = evaluateGarden(rows, cols, cells, options);
  const estimate = estimateYieldDistribution(rows, cols, cells, {
    ...options, baseRate: params.effectiveRate, guestWaterCount: 0, npcWaterCount: 0,
  });
  return {
    judgments: garden.targetJudgments, blocked: garden.blockedCount, byproducts: garden.byproductJudgments,
    checks: targetColors.map(color => garden.outcomeCounts.find(o => o.color === color)?.judgments ?? 0),
    expected: estimate.expectedTargetYield,
  };
}

describe('flower solver candidate selection', () => {
  it('uses the small-board result in quick mode and leaves the central obstacle intact', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, family: 'dahlia', recipes: getFamilyRecipes('dahlia').filter(r => r.result === 'blush'),
      spaceMode: 'custom', rows: 3, cols: 3, obstacles: Array.from({ length: 9 }, (_, i) => i === 4),
      colorCounts: { cream: 4, pastel_pink: 4 },
    };
    const quick = solveFlowerPlan(input, 'quick');
    expect(quick.cells[4]).toBeNull();
    expect(stats(input, quick)).toMatchObject({ judgments: 16, blocked: 0, byproducts: 0 });
    expect(solveFlowerPlan(input, 'deep')).toEqual(quick);
  });

  it('keeps exploring tied optima when the first loses one of two colors', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, spaceMode: 'custom', rows: 3, cols: 3, recipes: winter.slice(0, 2),
      quantityMode: 'auto_split', totalCount: 7, objective: 'max_judgments',
      obstacles: Array.from({ length: 9 }, (_, i) => i === 6 || i === 7),
    };
    const result = solveFlowerPlan(input, 'deep');
    expect(stats(input, result)).toMatchObject({ checks: [8, 8], blocked: 0, byproducts: 0 });
    expect(result.totalUsed + result.totalUnused).toBe(7);
    expect(result.bestSplitByColor).toEqual(result.usedByColor);
  });

  it('rejects a higher total that would sacrifice the first two targets on transposed terrain', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, family: 'portulaca', recipes: getFamilyRecipes('portulaca').filter(r => r.result !== 'blush'),
      targetRanks: { fuchsia: 4, tangerine: 3, sunset: 2, pink_sunset: 1 },
      spaceMode: 'custom', rows: 6, cols: 8, boundaryMode: 'walled',
      obstacles: Array.from({ length: 48 }, (_, i) => [2, 11, 13, 19, 27, 29, 35, 46].includes(i)),
      quantityMode: 'auto_split', totalCount: 22, objective: 'max_judgments',
      effectiveRate: computeEffectiveBreedingRate(0.14, 1, 3),
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    expect(deep).toMatchObject({ rows: 6, cols: 8, obstacles: input.obstacles, boundaryMode: 'walled' });
    expect(deep.cells.every((cell, i) => !cell || !input.obstacles![i])).toBe(true);
    const { checks } = stats(input, quick);
    expect(checks[0]).toBeGreaterThanOrEqual(20);
    expect(stats(input, deep).checks.every((n, i) => n >= checks[i])).toBe(true);
    expect(deep.totalUsed).toBeLessThanOrEqual(22);
  });

  it('checks compact candidates against the original stock and keeps a placeable layout', () => {
    const quick = solveFlowerPlan(pair, 'quick');
    const deep = solveFlowerPlan(pair, 'deep', quick);
    expect(Math.max(deep.rows, deep.cols)).toBeLessThanOrEqual(15);
    expect(stats(pair, deep).expected).toBeGreaterThan(19.55);
    expect(stats(pair, deep)).toMatchObject({ blocked: 0, byproducts: 0 });
    expect(deep.totalUsed + deep.totalUnused).toBe(115);
    for (const color of deep.parentColors) {
      const used = deep.cells.filter(cell => cell?.color === color).length;
      expect(deep.usedByColor[color]).toBe(used);
      expect(used + deep.unusedByColor[color]!).toBe(pair.colorCounts[color]);
    }
  });

  it('keeps the max-check objective even when another layout produces a higher yield', () => {
    const input = { ...pair, objective: 'max_judgments' } as const;
    const deep = solveFlowerPlan(input, 'deep');
    expect(stats(input, deep).judgments).toBeGreaterThanOrEqual(314);
  });

  it('refines symmetric square terrain without relying on a transpose', () => {
    const input = { ...pair, spaceMode: 'custom', rows: 13, cols: 13 } as const;
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    expect(stats(input, deep).expected).toBeGreaterThan(stats(input, quick).expected);
    expect(solveFlowerPlan(input, 'deep', quick)).toEqual(deep);
  });

  it('saves isolated plants missed by sampling a large five-color chain', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, family: 'portulaca', recipes: getFamilyRecipes('portulaca'),
      targetRanks: { fuchsia: 5, tangerine: 4, blush: 3, sunset: 2, pink_sunset: 1 },
      colorCounts: { purple: 33, white: 33, yellow: 33, blush: 33, fuchsia: 33 },
      spaceMode: 'custom', rows: 32, cols: 29, boundaryMode: 'walled',
      obstacles: Array.from({ length: 32 * 29 }, (_, i) => i % 13 === 0 || i % 13 === 6),
      effectiveRate: computeEffectiveBreedingRate(0.01, 1, 3),
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    const prior = stats(input, quick);
    expect(stats(input, deep).checks.every((n, i) => n >= prior.checks[i])).toBe(true);
    expect(deep.totalUnused).toBeGreaterThanOrEqual(2);
    expect(deep.cells.every((cell, i) => !cell || deep.cells.some((other, j) =>
      other && j !== i && Math.abs(i % deep.cols - j % deep.cols) <= 1 &&
        Math.abs(Math.floor(i / deep.cols) - Math.floor(j / deep.cols)) <= 1))).toBe(true);
  });

  it.each([0.02, 0.08, computeEffectiveBreedingRate(0.25, 4, 4)])(
    'does not accept new blocked plants for a higher yield at rate %f', effectiveRate => {
      const input: SolveMultiRecipeParams = {
        ...pair, spaceMode: 'custom', rows: 3, cols: 3, boundaryMode: 'walled',
        colorCounts: { orange: 3, white: 5 }, effectiveRate,
      };
      const base = stats(input, solveMultiRecipeFlowerLayout(input));
      const after = stats(input, solveFlowerPlan(input, 'deep'));
      expect(after.expected).toBeGreaterThanOrEqual(base.expected - 1e-6);
      expect(after.blocked).toBeLessThanOrEqual(base.blocked);
    },
  );

  it('leaves insufficient and completely blocked gardens empty', () => {
    const small: SolveMultiRecipeParams = {
      ...pair, recipes: winter, spaceMode: 'custom', rows: 4, cols: 5,
      quantityMode: 'auto_split', totalCount: 4,
    };
    expect(solveFlowerPlan(small, 'deep')).toMatchObject({ totalUsed: 0, totalUnused: 4 });
    const blocked = { ...small, totalCount: 99, obstacles: Array(20).fill(true) };
    expect(solveFlowerPlan(blocked, 'deep')).toMatchObject({ totalUsed: 0, totalUnused: 99 });
  });
});
