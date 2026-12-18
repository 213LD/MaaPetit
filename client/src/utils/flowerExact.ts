import {
  createFastMultiEvalContext,
  fastEvaluateMultiGrid,
  getMultiRecipeTopology,
  isBetterScore,
  type CandidateScore,
  type SolveMultiRecipeParams,
  type SolveMultiRecipeResult,
} from './flowerHybrid';

// ways[t] 是已处理的颜色共占 t 格的排法数。每增加一种颜色，
// 从剩余空格中选 k 格，倒序更新以免重复使用同一种颜色。
function fitsBudget(free: number, caps: number[], total: number, limit: number): boolean {
  const ways = new Float64Array(total + 1);
  ways[0] = 1;
  let states = 1;
  for (const cap of caps) {
    for (let t = total - 1; t >= 0; t--) {
      if (!ways[t]) continue;
      let choices = 1;
      for (let k = 1; k <= Math.min(cap, total - t); k++) {
        choices = (choices * (free - t - k + 1)) / k;
        const added = ways[t] * choices;
        states += added;
        if (states > limit) return false;
        ways[t + k] += added;
      }
    }
  }
  return true;
}

/** 在固定地形上完整枚举预算内的布局。超出计算预算时不返回部分搜索的结果。 */
export function exactFlowerCandidate(
  params: SolveMultiRecipeParams,
  mode: 'quick' | 'deep',
  accept?: (grid: Int8Array, score: CandidateScore) => boolean,
): SolveMultiRecipeResult['cells'] | null {
  const { rows, cols, family, recipes, quantityMode, strictNoByproduct, objective } = params;
  if (params.spaceMode !== 'custom' || recipes.length === 0) return null;

  const grid = new Int8Array(rows * cols);
  const free: number[] = [];
  for (let i = 0; i < grid.length; i++) {
    if (params.obstacles?.[i]) grid[i] = -1;
    else free.push(i);
  }
  const { parentColors, targetColors } = getMultiRecipeTopology(recipes);
  const total = quantityMode === 'auto_split' ? Math.min(free.length, Math.floor(params.totalCount)) : free.length;
  if (total < 2) return null;
  const caps = parentColors.map(c => quantityMode === 'fixed_pair' ? Math.floor(params.colorCounts[c] ?? 4) : total);

  // 每次快速评分都要扫整张画布，障碍多的大图也要限制总扫描量。
  const limit = Math.min(15_000, Math.floor(180_000 / grid.length)) * (mode === 'deep' ? 10 : 1);
  if (!fitsBudget(free.length, caps, total, limit)) return null;

  const ctx = createFastMultiEvalContext(
    rows, cols, params.boundaryMode === 'open_grass', family, parentColors,
    new Set(targetColors), params.effectiveRate, params.targetRanks,
  );
  const best = grid.slice();
  let bestScore = fastEvaluateMultiGrid(grid, ctx);
  const trialChecks = ctx.rankCount > 1 ? new Array<number>(ctx.rankCount) : undefined;

  // 只向后选种植位置，跳过的格子留空。每种布局恰好走到一次。
  function visit(start: number, planted: number) {
    if (planted >= 2) {
      const score = fastEvaluateMultiGrid(grid, ctx, trialChecks);
      // 同分阵型可能覆盖不同目标。先按原阵约束筛选，不能只在枚举结束后拒绝第一名。
      if (isBetterScore(score, bestScore, strictNoByproduct, objective) && (!accept || accept(grid, score))) {
        if (trialChecks) score.checksByRank = trialChecks.slice();
        bestScore = score;
        best.set(grid);
      }
    }
    if (planted >= total) return;
    for (let i = start; i < free.length; i++) {
      const idx = free[i];
      for (let c = 0; c < caps.length; c++) {
        if (caps[c] <= 0) continue;
        grid[idx] = c + 1;
        caps[c]--;
        visit(i + 1, planted + 1);
        caps[c]++;
      }
      grid[idx] = 0;
    }
  }
  visit(0, 0);
  if (!bestScore.targetJudgments) return null;
  return Array.from(best, v => v > 0 ? { family, color: parentColors[v - 1] } : null);
}
