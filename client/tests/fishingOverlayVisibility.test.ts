import { describe, expect, it, vi } from 'vitest';

import {
  isFishingOverlayActive,
  shouldShowFishingOverlay,
} from '@/hooks/useFishingOverlaySync';
import type { Instance, ProjectInterface, SelectedTask } from '@/types/interface';
import {
  applyIncomingOverlayConfig,
  createOverlaySyncQueue,
  initializeOverlayConfigSubscription,
} from '@/utils/fishingOverlayProtocol';

const PROJECT_INTERFACE: Pick<ProjectInterface, 'task'> = {
  task: [
    { name: 'claim_mail', label: '领取邮件', entry: 'MaaPetit_ClaimMail' },
    { name: 'fishing_spot', label: '定点自动钓鱼', entry: 'MaaPetit_Fishing' },
    { name: 'fishing_coastal', label: '海岸巡逻自动钓鱼', entry: 'MaaPetit_CoastalFishing' },
    { name: 'fishing_bazaar_bridge', label: '星空街市绕桥钓鱼', entry: 'MaaPetit_BazaarBridgeFishing' },
    { name: 'auto_cook', label: '自动做菜', entry: 'MaaPetit_AutoCook' },
    { name: 'close_game', label: '关闭游戏', entry: 'MaaPetit_CloseGame' },
  ],
};

function makeTask(
  id: string,
  taskName: string,
  enabled = true,
  customName?: string,
): SelectedTask {
  return {
    id,
    taskName,
    enabled,
    expanded: false,
    optionValues: {},
    customName,
  };
}

function makeInstance(
  id: string,
  isRunning: boolean,
  selectedTasks: SelectedTask[],
): Pick<Instance, 'id' | 'isRunning' | 'selectedTasks'> {
  return { id, isRunning, selectedTasks };
}

describe('fishing overlay visibility & active detection', () => {
  it('stays inactive when no fishing task is running', () => {
    const active = isFishingOverlayActive({
      quickFishingStatus: 'idle',
      instances: [
        makeInstance('inst-1', false, [makeTask('t1', 'fishing_coastal', true)]),
        makeInstance('inst-2', true, [makeTask('t2', 'auto_cook', true)]),
      ],
      instanceTaskRunStatus: {
        'inst-2': { t2: 'running' },
      },
      projectInterface: PROJECT_INTERFACE,
    });

    expect(active).toBe(false);
    expect(shouldShowFishingOverlay(true, 'fishing', active)).toBe(false);
    expect(shouldShowFishingOverlay(true, 'fishing', active, true)).toBe(true);
    expect(shouldShowFishingOverlay(true, 'always', active)).toBe(true);
    expect(shouldShowFishingOverlay(false, 'always', true)).toBe(false);
    expect(shouldShowFishingOverlay(false, 'fishing', false, true)).toBe(false);
  });

  it('tracks quick fishing status and deactivates once stopping or idle', () => {
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'starting',
        instances: [],
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(true);

    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'fishing',
        instances: [],
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(true);

    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'stopping',
        instances: [],
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(false);
  });

  it('activates only during the fishing step in a multi-task instance queue', () => {
    const instance = makeInstance('inst-queue', true, [
      makeTask('t-mail', 'claim_mail', true),
      makeTask('t-fish', 'fishing_coastal', true),
      makeTask('t-close', 'close_game', true),
    ]);

    // 刚点击开始尚未收到后端状态时，首任务是领邮件，不应提前弹出钓鱼悬浮窗
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [instance],
        instanceTaskRunStatus: {},
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(false);

    // 领邮件执行中
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [instance],
        instanceTaskRunStatus: {
          'inst-queue': { 't-mail': 'running', 't-fish': 'pending', 't-close': 'pending' },
        },
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(false);

    // 领邮件刚结束，即将进入钓鱼任务
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [instance],
        instanceTaskRunStatus: {
          'inst-queue': { 't-mail': 'succeeded', 't-fish': 'pending', 't-close': 'pending' },
        },
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(true);

    // 钓鱼任务执行中
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [instance],
        instanceTaskRunStatus: {
          'inst-queue': { 't-mail': 'succeeded', 't-fish': 'running', 't-close': 'pending' },
        },
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(true);

    // 钓鱼已结束，进入关闭游戏阶段时立即退出挂机态
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [instance],
        instanceTaskRunStatus: {
          'inst-queue': { 't-mail': 'succeeded', 't-fish': 'succeeded', 't-close': 'running' },
        },
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(false);

    // 全部任务终态但 isRunning 尚未回落的一帧也应返回 false
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [instance],
        instanceTaskRunStatus: {
          'inst-queue': { 't-mail': 'succeeded', 't-fish': 'succeeded', 't-close': 'succeeded' },
        },
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(false);
  });

  it('activates immediately when a standalone fishing preset starts and supports single-task runs', () => {
    const fishingPreset = makeInstance('inst-fish', true, [
      makeTask('t-fish', 'fishing_bazaar_bridge', true),
      makeTask('t-close', 'close_game', false),
    ]);

    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [fishingPreset],
        instanceTaskRunStatus: {},
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(true);

    // 未勾选但被单任务触发运行的钓鱼任务同样生效
    const singleRunInstance = makeInstance('inst-single', true, [
      makeTask('t-fish', 'custom_task', false, '自定义钓鱼'),
    ]);
    expect(
      isFishingOverlayActive({
        quickFishingStatus: 'idle',
        instances: [singleRunInstance],
        instanceTaskRunStatus: {
          'inst-single': { 't-fish': 'running' },
        },
        projectInterface: PROJECT_INTERFACE,
      }),
    ).toBe(true);
  });
});

describe('fishing overlay sync queue and config ordering', () => {
  it('coalesces rapid preview/toggle updates and sends strictly monotonic syncSeq', async () => {
    const sent: Array<{ enabled: boolean; preview: boolean; syncSeq: number }> = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const queue = createOverlaySyncQueue<{ enabled: boolean; preview: boolean }>(async (payload) => {
      sent.push(payload);
      if (sent.length === 1) {
        await firstBlocked;
      }
    });

    // 1. 开启预览（首个请求进入在途）
    queue.enqueue({ enabled: true, preview: true });
    // 2. 在途期间快速修改为关闭预览，随后立刻关闭总开关
    queue.enqueue({ enabled: true, preview: false });
    queue.enqueue({ enabled: false, preview: false });

    expect(sent).toEqual([{ enabled: true, preview: true, syncSeq: 1 }]);

    // 释放首个在途请求后，仅下发合并后的最终态（seq=3），绝不回放中间态或乱序覆写
    releaseFirst();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent).toEqual([
      { enabled: true, preview: true, syncSeq: 1 },
      { enabled: false, preview: false, syncSeq: 3 },
    ]);
    expect(queue.getLastSeq()).toBe(3);
  });

  it('continues draining newer updates after a failed sync call', async () => {
    const sent: number[] = [];
    const errors: unknown[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const queue = createOverlaySyncQueue<{ enabled: boolean }>(
      async (payload) => {
        sent.push(payload.syncSeq);
        if (payload.syncSeq === 1) {
          await firstGate;
          throw new Error('transient ipc failure');
        }
      },
      (err) => errors.push(err),
    );

    queue.enqueue({ enabled: true });
    queue.enqueue({ enabled: false });
    releaseFirst();

    await vi.waitFor(() => {
      expect(sent).toEqual([1, 2]);
    });
    expect(errors).toHaveLength(1);
  });

  it('subscribes before fetching snapshot and prevents stale snapshots from overwriting newer events', async () => {
    const order: string[] = [];
    let emitEvent!: (cfg: { visible: boolean; configSeq: number }) => void;
    let resolveSnapshot!: (cfg: { visible: boolean; configSeq: number }) => void;

    let state = { visible: false, configSeq: 0 };
    let lastSeq = -1;
    const apply = (incoming: Partial<{ visible: boolean; configSeq: number }>) => {
      const res = applyIncomingOverlayConfig(state, lastSeq, incoming);
      if (res.applied) {
        state = res.nextConfig;
        lastSeq = res.nextSeq;
      }
    };

    const initPromise = initializeOverlayConfigSubscription<{ visible: boolean; configSeq: number }>(
      {
        subscribe: async (onEvent) => {
          order.push('subscribe');
          emitEvent = onEvent;
          return () => order.push('unlisten');
        },
        fetchSnapshot: async () => {
          order.push('fetchSnapshot');
          return await new Promise((resolve) => {
            resolveSnapshot = resolve;
          });
        },
        onConfig: apply,
      },
      () => false,
    );

    await vi.waitFor(() => {
      expect(order).toEqual(['subscribe', 'fetchSnapshot']);
    });

    // 快照返回前已收到较新的隐藏事件（seq=5, visible=false）
    emitEvent({ visible: false, configSeq: 5 });
    expect(state).toEqual({ visible: false, configSeq: 5 });

    // 迟到的旧快照（seq=4, visible=true）必须被忽略，不能重新打开前端轮询
    resolveSnapshot({ visible: true, configSeq: 4 });
    const unlisten = await initPromise;
    expect(state).toEqual({ visible: false, configSeq: 5 });

    // 后续更新的恢复显示事件（seq=6, visible=true）正常生效
    emitEvent({ visible: true, configSeq: 6 });
    expect(state).toEqual({ visible: true, configSeq: 6 });

    unlisten();
    expect(order).toEqual(['subscribe', 'fetchSnapshot', 'unlisten']);
  });

  it('allocates distinct syncSession across remounted queues so new queue resets seq while stale in-flight request is identifiable', async () => {
    let nextSessionId = 0;
    const allocateSession = async () => ++nextSessionId;
    const received: Array<{ enabled: boolean; preview: boolean; syncSession?: number; syncSeq: number }> = [];

    let oldSendStarted = false;
    let releaseOldInFlight!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOldInFlight = resolve;
    });

    // 模拟旧队列（session=1）已有在途请求尚未到达后端
    const oldQueue = createOverlaySyncQueue<{ enabled: boolean; preview: boolean }>({
      initSession: allocateSession,
      send: async (payload) => {
        if (payload.syncSeq === 1) {
          oldSendStarted = true;
          await oldGate;
        }
        received.push(payload);
      },
    });
    oldQueue.enqueue({ enabled: true, preview: true });

    // 等待旧队列进入在途发送后再卸载并挂载新队列（模拟前端重载/重挂）
    await vi.waitFor(() => {
      expect(oldSendStarted).toBe(true);
    });
    oldQueue.dispose();

    const newQueue = createOverlaySyncQueue<{ enabled: boolean; preview: boolean }>({
      initSession: allocateSession,
      send: async (payload) => {
        received.push(payload);
      },
    });
    newQueue.enqueue({ enabled: false, preview: false });

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    expect(received[0]).toEqual({
      enabled: false,
      preview: false,
      syncSession: 2,
      syncSeq: 1,
    });

    // 旧队列的迟到在途请求携带旧 session=1 到达，Rust 端按 session=1 < last_sync_session=2 丢弃
    releaseOldInFlight();
    await vi.waitFor(() => {
      expect(received).toHaveLength(2);
    });
    expect(received[1]).toEqual({
      enabled: true,
      preview: true,
      syncSession: 1,
      syncSeq: 1,
    });
    expect(received[0].syncSession!).toBeGreaterThan(received[1].syncSession!);
  });

  it('preserves pending payload and retries with bounded delay after transient initSession failure', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const sent: Array<{ enabled: boolean; syncSession?: number; syncSeq: number }> = [];
      const errors: unknown[] = [];

      const queue = createOverlaySyncQueue<{ enabled: boolean }>({
        initSession: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error('transient session init failure');
          }
          return 9;
        },
        send: async (payload) => {
          sent.push(payload);
        },
        onError: (err) => errors.push(err),
        sessionRetryDelaysMs: [100, 200],
      });

      queue.enqueue({ enabled: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      expect(sent).toEqual([]);
      expect(errors).toHaveLength(1);

      // 延迟 100ms 自动重试并送达被保留的最新快照
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toBe(2);
      expect(sent).toEqual([{ enabled: true, syncSession: 9, syncSeq: 1 }]);
      queue.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps session retries on repeated failure, delivers updated pending, and cancels retry on dispose', async () => {
    vi.useFakeTimers();
    try {
      // 1. 连续失败达到重试上限后停止无限重试
      let failedAttempts = 0;
      const exhaustedQueue = createOverlaySyncQueue<{ enabled: boolean }>({
        initSession: async () => {
          failedAttempts += 1;
          throw new Error('persistent failure');
        },
        send: async () => {},
        sessionRetryDelaysMs: [50, 100],
      });
      exhaustedQueue.enqueue({ enabled: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(failedAttempts).toBe(1);
      await vi.advanceTimersByTimeAsync(50);
      expect(failedAttempts).toBe(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(failedAttempts).toBe(3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(failedAttempts).toBe(3);
      exhaustedQueue.dispose();

      // 2. 等待重试期间更新 pending，并在 dispose 后取消待触发定时器
      let cancelAttempts = 0;
      const cancelQueue = createOverlaySyncQueue<{ enabled: boolean }>({
        initSession: async () => {
          cancelAttempts += 1;
          throw new Error('transient failure');
        },
        send: async () => {},
        sessionRetryDelaysMs: [100, 200],
      });
      cancelQueue.enqueue({ enabled: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(cancelAttempts).toBe(1);
      cancelQueue.dispose();
      await vi.advanceTimersByTimeAsync(500);
      expect(cancelAttempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
