import {
  CUSTOM_GARDEN_MAX_SIZE,
  MAX_PLACEMENT_SIDE,
  createFastMultiEvalContext,
  evaluateGarden,
  fastEvaluateMultiGrid,
  flowerBudget,
  getMultiRecipeTopology,
  isBetterScore,
  solveMultiRecipeFlowerLayout,
  summarizeFlowerLayout,
  type CandidateScore,
  type SolveMultiRecipeParams as Params,
  type SolveMultiRecipeResult as Layout,
} from './flowerHybrid';
import { exactFlowerCandidate } from './flowerExact';

type Field = Pick<Layout, 'rows' | 'cols' | 'cells' | 'obstacles' | 'boundaryMode'>;

function transpose<T>(values: readonly T[], rows: number, cols: number): T[] {
  return Array.from({ length: rows * cols }, (_, i) => values[(i % rows) * cols + Math.floor(i / rows)]);
}

function encode(params: Params, field: Field) {
  const { rows, cols, cells, boundaryMode, obstacles } = field;
  const { targetColors, parentColors } = getMultiRecipeTopology(params.recipes);
  const context = createFastMultiEvalContext(
    rows, cols, boundaryMode === 'open_grass', params.family, parentColors,
    new Set(targetColors), params.effectiveRate, params.targetRanks,
  );
  const grid = Int8Array.from(cells, (cell, i) => obstacles[i] ? -1 : cell ? parentColors.indexOf(cell.color) + 1 : 0);
  return { context, grid };
}

// 对已经赋色的完整阵型复核，同一有效概率下比较所有目标。
function inspect(params: Params, field: Field, score?: CandidateScore) {
  const { rows, cols, cells, boundaryMode, obstacles } = field;
  const { targetColors } = getMultiRecipeTopology(params.recipes);
  if (!score) {
    const { grid, context } = encode(params, field);
    score = fastEvaluateMultiGrid(grid, context);
  }
  const garden = evaluateGarden(rows, cols, cells, {
    obstacles, boundaryMode, targetFamily: params.family, targetColors,
  });
  const checks = targetColors.map(color => garden.outcomeCounts.find(x => x.color === color)?.judgments ?? 0);
  const isolated: number[] = [];
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i] || garden.perCell[i].judgments > 0) continue;
    const row = Math.floor(i / cols);
    const col = i % cols;
    let alone = true;
    for (let r = Math.max(0, row - 1); alone && r <= Math.min(row + 1, rows - 1); r++) {
      for (let c = Math.max(0, col - 1); c <= Math.min(col + 1, cols - 1); c++) {
        if (r * cols + c !== i && cells[r * cols + c]) alone = false;
      }
    }
    if (alone) isolated.push(i);
  }
  return { score, checks, isolated, blocked: garden.blockedCount, side: Math.max(rows, cols) };
}

function betterScore(params: Params, next: CandidateScore, prior: CandidateScore) {
  if (next.byproductJudgments > prior.byproductJudgments) return false;
  if (params.objective === 'max_expected' && next.expectedYield < prior.expectedYield - 1e-6) return false;
  if (params.objective === 'max_judgments' && next.targetJudgments < prior.targetJudgments) return false;
  return isBetterScore(next, prior, params.strictNoByproduct, params.objective);
}

function preservesLayout(next: ReturnType<typeof inspect>, prior: ReturnType<typeof inspect>) {
  if (prior.side <= MAX_PLACEMENT_SIDE && next.side > MAX_PLACEMENT_SIDE) return false;
  if (next.blocked > prior.blocked || next.isolated.length > prior.isolated.length) return false;
  // 不用总分掩盖混种中个别目标的损失。同档的目标也逐个保护。
  return prior.checks.every((n, i) => next.checks[i] >= (prior.checks.length > 1 ? n : Math.min(n, 1)));
}

// 同时调整两个相邻格，允许单独改一格不能提升的组合。按全盘评分开销分层取样。
function refinePairs(params: Params, field: Layout, accept: (grid: Int8Array, score: CandidateScore) => boolean) {
  const { rows, cols, parentColors } = field;
  const { context, grid } = encode(params, field);
  const pairs: [number, number][] = [];
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] < 0) continue;
    if (i % cols + 1 < cols && grid[i + 1] >= 0) pairs.push([i, i + 1]);
    if (i + cols < rows * cols && grid[i + cols] >= 0) pairs.push([i, i + cols]);
  }
  const choices = parentColors.length + 1;
  const limit = Math.max(1, Math.floor(1_800_000 / (grid.length * (choices ** 2 - 1))));
  const samples = Math.min(pairs.length, limit);
  const remaining = [Infinity, ...parentColors.map(c =>
    params.quantityMode === 'fixed_pair' ? field.unusedByColor[c]! : Infinity)];
  let spare = params.quantityMode === 'auto_split' ? field.totalUnused : Infinity;
  for (let step = 0; step < samples; step++) {
    const [i, j] = pairs[Math.floor((step + 0.5) * pairs.length / samples)];
    const origA = grid[i];
    const origB = grid[j];
    remaining[origA]++;
    remaining[origB]++;
    spare += Number(origA > 0) + Number(origB > 0);
    let bestA = origA;
    let bestB = origB;
    for (let a = 0; a < choices; a++) {
      if (!remaining[a]) continue;
      for (let b = 0; b < choices; b++) {
        if (a === origA && b === origB) continue;
        if (remaining[b] <= Number(a === b) || Number(a > 0) + Number(b > 0) > spare) continue;
        grid[i] = a;
        grid[j] = b;
        if (accept(grid, fastEvaluateMultiGrid(grid, context))) {
          bestA = a;
          bestB = b;
        }
      }
    }
    grid[i] = bestA;
    grid[j] = bestB;
    remaining[bestA]--;
    remaining[bestB]--;
    spare -= Number(bestA > 0) + Number(bestB > 0);
  }
}

/** 深度求解以同一次请求的快速结果为起点，不依赖历史输入或随机数。 */
export function solveFlowerPlan(
  input: Params,
  mode: 'quick' | 'deep',
  baseline?: Layout,
): Layout {
  const params = flowerBudget(input);
  if (params.insufficient || !params.recipes.length) return solveMultiRecipeFlowerLayout(params);
  let best = baseline ?? (mode === 'deep' ? solveFlowerPlan(params, 'quick') : solveMultiRecipeFlowerLayout(params));
  let inspected: ReturnType<typeof inspect> | undefined;
  const consider = (field: Field, score?: CandidateScore) => {
    const summary = summarizeFlowerLayout(params, field.cells);
    if (summary.totalUnused < 0 || summary.parentColors.some(c => summary.unusedByColor[c]! < 0)) return false;
    if (field.cells.some((cell, i) => cell && (field.obstacles[i] || cell.family !== params.family ||
        !summary.parentColors.includes(cell.color)))) return false;
    const next = inspect(params, field, score);
    inspected ??= inspect(params, best);
    if (!betterScore(params, next.score, inspected.score) || !preservesLayout(next, inspected)) return false;
    best = { ...field, ...summary };
    inspected = next;
    return true;
  };
  const decode = (grid: Int8Array) => Array.from(grid, v =>
    v > 0 ? { family: params.family, color: best.parentColors[v - 1] } : null);
  const refine = () => {
    refinePairs(params, best, (grid, score) => {
      inspected ??= inspect(params, best);
      return betterScore(params, score, inspected.score) && consider({ ...best, cells: decode(grid) }, score);
    });
    // 大田采样可能跳过孤株。仅移除八邻域无花的格子，保留能给邻株提供配对的零判定亲本。
    inspected ??= inspect(params, best);
    if (inspected.isolated.length) {
      const cells = best.cells.slice();
      for (const idx of inspected.isolated) cells[idx] = null;
      consider({ ...best, cells });
    }
  };

  if (params.spaceMode === 'custom') {
    const { rows, cols, obstacles, boundaryMode } = best;
    const terrain = { rows, cols, obstacles, boundaryMode };
    const exact = exactFlowerCandidate({ ...params, ...terrain }, mode, (grid, score) => {
      inspected ??= inspect(params, best);
      return betterScore(params, score, inspected.score) &&
        preservesLayout(inspect(params, { ...terrain, cells: decode(grid) }, score), inspected);
    });
    if (exact) consider({ ...terrain, cells: exact });
    if (mode === 'deep' && !exact) {
      // 转置时连同障碍一起变换，结果始终映回原地形。
      const flipped = transpose(obstacles, rows, cols);
      if (rows !== cols || flipped.some((v, i) => v !== obstacles[i])) {
        const other = solveMultiRecipeFlowerLayout({ ...params, rows: cols, cols: rows, obstacles: flipped }, true);
        consider({ ...terrain, cells: transpose(other.cells, cols, rows) });
      } else if (best.totalUsed > 160) {
        consider(solveMultiRecipeFlowerLayout(params, true));
      }
      refine();
    }
    return best;
  }

  if (mode === 'quick' || !best.totalUsed) return best;
  // 由实际占地生成紧凑候选。变更的是搜索窗口，不能截断已有阵型。
  const fit = (side: number) => Math.max(3, Math.min(CUSTOM_GARDEN_MAX_SIZE, side));
  const compact: Params = {
    ...params, spaceMode: 'custom', rows: fit(best.rows), cols: fit(best.cols),
    obstacles: undefined, boundaryMode: 'open_grass',
  };
  const initial = best;
  if (initial.totalUsed > 160 || initial.totalUnused > 160) {
    consider(solveMultiRecipeFlowerLayout(params, true));
  }
  consider(solveMultiRecipeFlowerLayout(compact));
  // 少数亲本不足时，过多的另一色可能挤掉出苗空位。只对中小田额外试一次：
  // 保留原阵用量并加回三分之一余量，最终仍以用户的完整库存复核。
  if (params.quantityMode === 'fixed_pair' && initial.totalUsed <= 160 &&
      initial.parentColors.some(c => initial.unusedByColor[c]! >= 3)) {
    const colorCounts = { ...params.colorCounts };
    for (const c of initial.parentColors) {
      const used = initial.usedByColor[c]!;
      if (used) colorCounts[c] = used + Math.floor(initial.unusedByColor[c]! / 3);
    }
    consider(solveMultiRecipeFlowerLayout({ ...compact, colorCounts }));
  }
  refine();
  return best;
}
