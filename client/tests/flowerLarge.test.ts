import { describe, expect, it } from 'vitest';
import {
  estimateYieldDistribution,
  getFamilyRecipes,
  solveMultiRecipeFlowerLayout,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';

const pair: SolveMultiRecipeParams = {
  family: 'winter_adonis', recipes: getFamilyRecipes('winter_adonis').slice(0, 1),
  spaceMode: 'unbounded', rows: 7, cols: 7, boundaryMode: 'open_grass',
  quantityMode: 'fixed_pair', colorCounts: { orange: 100, white: 100 }, totalCount: 200,
  objective: 'max_expected', strictNoByproduct: true, effectiveRate: 0.08,
};

describe('large flower gardens', () => {
  it('still searches local moves above 160 plants on the same canvas', () => {
    const quick = solveMultiRecipeFlowerLayout(pair);
    const expanded = solveMultiRecipeFlowerLayout(pair, true);
    const score = (layout: typeof quick) => estimateYieldDistribution(
      layout.rows, layout.cols, layout.cells, {
        boundaryMode: layout.boundaryMode, targetFamily: pair.family, targetColor: 'cream',
        baseRate: pair.effectiveRate, guestWaterCount: 0, npcWaterCount: 0,
      },
    ).expectedTargetYield;
    expect(quick.totalUsed).toBeGreaterThan(160);
    expect(expanded.usedByColor).toEqual(quick.usedByColor);
    expect(score(expanded)).toBeGreaterThan(score(quick) + 1e-6);
  });

  it('respects the requested dimensions and obstacles beyond row 20', () => {
    const obstacles = Array.from({ length: 32 * 27 }, (_, i) => i < 31 * 27);
    for (const recipes of [[], pair.recipes, getFamilyRecipes('portulaca')]) {
      const result = solveMultiRecipeFlowerLayout({
        ...pair, recipes, family: recipes[0]?.family ?? pair.family,
        spaceMode: 'custom', rows: 32, cols: 27, obstacles, quantityMode: 'unlimited',
      });
      expect([result.rows, result.cols]).toEqual([32, 27]);
      expect(result.obstacles).toEqual(obstacles);
      expect(result.cells.every((cell, i) => !cell || !obstacles[i])).toBe(true);
      if (recipes.length) expect(result.totalUsed).toBeGreaterThan(0);
    }
  });

  it.each([
    { family: 'winter_adonis', recipes: pair.recipes },
    { family: 'portulaca', recipes: getFamilyRecipes('portulaca') },
  ] as const)('expands the search within the total budget for $family', ({ family, recipes }) => {
    const result = solveMultiRecipeFlowerLayout({
      ...pair, family, recipes, quantityMode: 'auto_split', totalCount: 999, colorCounts: {},
    }, true);
    expect(Math.min(result.rows, result.cols)).toBeGreaterThan(32);
    expect(Math.max(result.rows, result.cols)).toBeLessThanOrEqual(48);
    expect(result.totalUsed).toBeLessThanOrEqual(999);
    expect(result.totalUsed + result.totalUnused).toBe(999);
    expect(result.cells.filter(Boolean)).toHaveLength(result.totalUsed);
  });
});
