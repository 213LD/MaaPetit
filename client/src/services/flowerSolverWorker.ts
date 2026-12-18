import type { SolveMultiRecipeParams, SolveMultiRecipeResult } from '@/utils/flowerHybrid';
import type { FlowerReply, FlowerRequest } from '@/workers/flowerSolver.worker';

export interface FlowerSolution {
  params: SolveMultiRecipeParams;
  layout: SolveMultiRecipeResult;
  outcome: 'applied' | 'kept' | 'timeout' | null;
  unavailable: boolean;
}

const DEBOUNCE_MS = 75;
const OPTIMIZE_TIMEOUT_MS = 5000;

/** 单工作台复用一个空闲 Worker。求解是同步计算，正在执行时必须终止线程才能取消。 */
export class FlowerSolverWorker {
  private worker?: Worker;
  private timer?: ReturnType<typeof setTimeout>;
  private id = 0;
  private unavailable = false;

  constructor(
    private readonly publish: (result: FlowerSolution) => void,
    private readonly quickFallback: (params: SolveMultiRecipeParams) => SolveMultiRecipeResult,
  ) {}

  cancel() {
    this.id++;
    clearTimeout(this.timer);
    this.worker?.terminate();
    this.worker = undefined;
  }

  run(params: SolveMultiRecipeParams, baseline?: SolveMultiRecipeResult) {
    if (this.worker?.onmessage) this.cancel();
    clearTimeout(this.timer);
    const id = ++this.id;
    const finish = (layout: SolveMultiRecipeResult, outcome: FlowerSolution['outcome']) => {
      this.publish({ params, layout, outcome, unavailable: this.unavailable });
    };
    const fail = () => {
      if (id !== this.id) return;
      this.cancel();
      this.unavailable = true;
      // 深度优化失败时保留已展示的结果，不在主线程补算。
      finish(baseline ?? this.quickFallback(params), null);
    };
    const start = () => {
      if (this.unavailable) return fail();
      try {
        const worker = (this.worker ??= new Worker(
          new URL('../workers/flowerSolver.worker.ts', import.meta.url), { type: 'module' },
        ));
        worker.onerror = worker.onmessageerror = fail;
        worker.onmessage = ({ data }: MessageEvent<FlowerReply>) => {
          if (id !== this.id || data.id !== id) return;
          clearTimeout(this.timer);
          worker.onmessage = worker.onerror = worker.onmessageerror = null;
          const next = data.layout;
          if (!baseline) return finish(next, null);
          const same = next.rows === baseline.rows && next.cols === baseline.cols &&
            next.cells.every((cell, i) => cell?.color === baseline.cells[i]?.color);
          finish(next, same ? 'kept' : 'applied');
        };
        worker.postMessage({ id, params, mode: baseline ? 'deep' : 'quick', baseline } satisfies FlowerRequest);
      } catch {
        fail();
      }
    };
    if (!baseline) {
      this.timer = setTimeout(start, DEBOUNCE_MS);
      return;
    }
    this.timer = setTimeout(() => {
      this.cancel();
      finish(baseline, 'timeout');
    }, OPTIMIZE_TIMEOUT_MS);
    start();
  }
}
