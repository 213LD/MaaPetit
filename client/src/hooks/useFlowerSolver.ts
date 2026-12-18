import { useEffect, useMemo, useState } from 'react';
import { FlowerSolverWorker, type FlowerSolution } from '@/services/flowerSolverWorker';
import type { SolveMultiRecipeParams } from '@/utils/flowerHybrid';
import { solveFlowerPlan } from '@/utils/flowerSolver';

// 只调整数量时保留上一帧。不能把旧布局套用到新地形、配方或成功率上。
function canPreview(a: SolveMultiRecipeParams, b: SolveMultiRecipeParams) {
  return a.family === b.family && a.spaceMode === b.spaceMode && a.boundaryMode === b.boundaryMode &&
    a.rows === b.rows && a.cols === b.cols && a.obstacles === b.obstacles &&
    a.quantityMode === b.quantityMode && a.strictNoByproduct === b.strictNoByproduct &&
    a.effectiveRate === b.effectiveRate && a.objective === b.objective && a.targetRanks === b.targetRanks &&
    a.recipes.length === b.recipes.length && a.recipes.every((r, i) => r.id === b.recipes[i].id);
}

export function useFlowerSolver(params: SolveMultiRecipeParams, manual: boolean) {
  const [solution, setSolution] = useState<FlowerSolution | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  const [worker] = useState(() => new FlowerSolverWorker(
    result => {
      setSolution(result);
      setOptimizing(false);
    },
    input => solveFlowerPlan(input, 'quick'),
  ));
  const active = !manual && params.recipes.length > 0;

  useEffect(() => () => worker.cancel(), [worker]);
  useEffect(() => {
    setOptimizing(false);
    if (active) worker.run(params);
    else {
      worker.cancel();
      setSolution(null);
    }
  }, [worker, params, active]);

  const ready = active && solution?.params === params;
  const shown = active && solution && (ready || canPreview(solution.params, params)) ? solution : null;
  const layout = useMemo(
    () => shown?.layout ?? solveFlowerPlan({ ...params, recipes: [] }, 'quick'),
    [shown, params],
  );
  const optimize = () => {
    if (!ready || optimizing || solution.unavailable) return;
    setOptimizing(true);
    worker.run(params, solution.layout);
  };
  const cancel = () => {
    if (!ready || !optimizing) return;
    worker.cancel();
    setOptimizing(false);
    setSolution({ ...solution, outcome: null });
  };

  return {
    layout,
    params: shown?.params ?? params,
    computing: active && (!ready || optimizing),
    optimizing: ready && optimizing,
    optimize,
    cancel,
    unavailable: solution?.unavailable ?? false,
    outcome: ready && !optimizing ? solution.outcome : null,
  };
}
