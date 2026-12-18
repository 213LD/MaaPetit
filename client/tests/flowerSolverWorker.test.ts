import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowerSolverWorker } from '@/services/flowerSolverWorker';
import { getFamilyRecipes, solveMultiRecipeFlowerLayout, type SolveMultiRecipeParams } from '@/utils/flowerHybrid';
import type { FlowerReply, FlowerRequest } from '@/workers/flowerSolver.worker';

const params: SolveMultiRecipeParams = {
  family: 'winter_adonis', recipes: getFamilyRecipes('winter_adonis').slice(0, 1),
  spaceMode: 'custom', rows: 3, cols: 4, boundaryMode: 'open_grass', quantityMode: 'fixed_pair',
  colorCounts: { orange: 2, white: 6 }, totalCount: 8,
  objective: 'max_expected', strictNoByproduct: true, effectiveRate: 0.08,
};
const layout = solveMultiRecipeFlowerLayout(params);
const fallback = vi.fn(() => layout);
const workers: TestWorker[] = [];

class TestWorker {
  onmessage!: (event: { data: FlowerReply }) => void;
  onerror!: () => void;
  onmessageerror!: () => void;
  terminate = vi.fn();
  postMessage = vi.fn<(request: FlowerRequest) => void>();
  constructor() { workers.push(this); }
  get lastRequest() { return this.postMessage.mock.lastCall![0]; }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Worker', TestWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  workers.length = 0;
});

describe('flower solver worker', () => {
  it('debounces quick requests, terminates obsolete work and ignores a late reply', () => {
    const publish = vi.fn();
    const queue = new FlowerSolverWorker(publish, fallback);
    queue.run(params);
    queue.run({ ...params, effectiveRate: 0.15 });
    vi.advanceTimersByTime(100);
    expect(workers).toHaveLength(1);
    const old = workers[0];
    expect(old.lastRequest.params.effectiveRate).toBe(0.15);
    const late = old.onmessage;
    queue.run(params);
    expect(old.terminate).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(100);
    const current = workers[1];
    const stale = { data: { id: old.lastRequest.id, layout } };
    late(stale);
    current.onmessage(stale);
    expect(publish).not.toHaveBeenCalled();
    current.onmessage({ data: { id: current.lastRequest.id, layout } });
    expect(publish).toHaveBeenCalledExactlyOnceWith({ params, layout, unavailable: false, outcome: null });
  });

  it('reuses an idle worker and reports kept or applied after an explicit deep search', () => {
    const publish = vi.fn();
    const queue = new FlowerSolverWorker(publish, fallback);
    queue.run(params);
    vi.advanceTimersByTime(100);
    const w = workers[0];
    expect(w.lastRequest.mode).toBe('quick');
    w.onmessage({ data: { id: w.lastRequest.id, layout } });
    queue.run(params, layout);
    expect(w.lastRequest.mode).toBe('deep');
    expect(w.lastRequest.baseline).toBe(layout);
    w.onmessage({ data: { id: w.lastRequest.id, layout: structuredClone(layout) } });
    expect(publish.mock.lastCall![0].outcome).toBe('kept');
    queue.run(params, layout);
    const changed = { ...layout, cells: [...layout.cells.slice(1), layout.cells[0]] };
    w.onmessage({ data: { id: w.lastRequest.id, layout: changed } });
    expect(publish.mock.lastCall![0].outcome).toBe('applied');
    expect(workers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels pending timers and active requests without publishing their results', () => {
    const publish = vi.fn();
    const queue = new FlowerSolverWorker(publish, fallback);
    queue.run(params);
    queue.cancel();
    vi.runAllTimers();
    expect(workers).toHaveLength(0);
    queue.run(params, layout);
    queue.cancel();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    vi.runAllTimers();
    expect(publish).not.toHaveBeenCalled();
  });

  it('times out deep work and preserves the baseline even if a queued reply arrives', () => {
    const publish = vi.fn();
    const queue = new FlowerSolverWorker(publish, fallback);
    queue.run(params, layout);
    const w = workers[0];
    const late = w.onmessage;
    vi.advanceTimersByTime(5000);
    expect(w.terminate).toHaveBeenCalledOnce();
    late({ data: { id: w.lastRequest.id, layout } });
    expect(publish).toHaveBeenCalledExactlyOnceWith({ params, layout, unavailable: false, outcome: 'timeout' });
  });

  it('falls back to quick solving when the browser does not support Worker', () => {
    vi.stubGlobal('Worker', undefined);
    const publish = vi.fn();
    new FlowerSolverWorker(publish, fallback).run(params);
    vi.runAllTimers();
    expect(fallback).toHaveBeenCalledExactlyOnceWith(params);
    expect(publish).toHaveBeenCalledExactlyOnceWith({ params, layout, unavailable: true, outcome: null });
  });

  it.each(['onerror', 'onmessageerror'] as const)('preserves the baseline on %s without running deep on the UI thread', event => {
    const publish = vi.fn();
    const queue = new FlowerSolverWorker(publish, fallback);
    queue.run(params, layout);
    workers[0][event]();
    vi.runAllTimers();
    expect(fallback).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith({ params, layout, unavailable: true, outcome: null });
    queue.run(params);
    vi.runAllTimers();
    expect(fallback).toHaveBeenCalledExactlyOnceWith(params);
    expect(workers).toHaveLength(1);
  });
});
