import type { SolveMultiRecipeParams, SolveMultiRecipeResult } from '@/utils/flowerHybrid';
import { solveFlowerPlan } from '@/utils/flowerSolver';

export interface FlowerRequest {
  id: number;
  params: SolveMultiRecipeParams;
  mode: 'quick' | 'deep';
  baseline?: SolveMultiRecipeResult;
}

export interface FlowerReply {
  id: number;
  layout: SolveMultiRecipeResult;
}

self.onmessage = ({ data }: MessageEvent<FlowerRequest>) => {
  const { id, params, mode, baseline } = data;
  self.postMessage({ id, layout: solveFlowerPlan(params, mode, baseline) } satisfies FlowerReply);
};
