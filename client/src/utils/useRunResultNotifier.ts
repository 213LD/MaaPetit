import { automaticWeixin, subscribeWeixin } from '@/utils/weixinSession';
import { useEffect } from 'react';

import { maaService, type MaaCallbackDetails } from '@/services/maaService';
import { consumeScheduleTrigger } from '@/services/scheduleService';
import { clearManualStopRequested, consumeManualStopRequested } from '@/services/taskStopService';
import { useAppStore } from '@/stores/appStore';
import type { SelectedTask } from '@/types/interface';
import type { ExternalNotificationSettings } from '@/types/config';
import { loadFishingAggregate } from '@/utils/fishingSummary';
import { loggers } from '@/utils/logger';
import { buildNotificationReport, type TaskReportEvidence } from '@/utils/notificationReport';
import { renderPlain } from '@/utils/notificationRenderers';
import { notificationSecrets } from '@/utils/notificationText';
import { dispatchExternalNotification } from '@/utils/sendExternalNotification';
import { isChannelLocked } from '@/utils/lockedSecrets';

import { isTauri } from '@/utils/paths';

const log = loggers.task;

/**
 * 一条任务在本轮运行中的终态证据。
 *
 * v0.2.4 的待回放缓存按 task_id 只保留「最后一条」回调，失败→成功的乱序到达会在
 * 回放时覆盖掉失败证据，最终按「全部成功」发送并绕过 sendWhenError 门控。这里改为
 * 同一 task_id 的成功/失败各自独立记录（OR 合并），重复的同终态回调只计一次；
 * 成功与失败同时出现的任务单列为「状态冲突，结果待确认」，既不直接算成功也不直接
 * 算失败，但整体报告按「存在失败证据」走 sendWhenError 门控。
 *
 * 这是有意修正行为：旧版在冲突场景可能误走 sendWhenComplete，本版改为更保守的
 * sendWhenError；常规停止、无可归属结果与定时启动失败的触发边界保持不变。
 */
// The entry name is used only for allowlisted failure guidance.
type TaskEvidence = TaskReportEvidence;

function deliverySnapshot() {
  return {
    settings: useAppStore.getState().externalNotification,
    weixinId: automaticWeixin()?.id,
  };
}

function canAutoSend({ delivery, configs }: ExternalNotificationSettings): boolean {
  return delivery.enable && (configs.some((config) => config.enabled !== false) || !!automaticWeixin());
}

interface RunResult {
  tasks: Map<number, TaskEvidence>;
}

interface TaskCallbackEvent {
  message: string;
  details: MaaCallbackDetails;
  at: number;
}

const TERMINAL_SUCCEEDED = 'Tasker.Task.Succeeded';
const TERMINAL_FAILED = 'Tasker.Task.Failed';

/** 回调先于 maaTaskIdMapping 同步到达时的待回放事件总数上限，避免长时间运行无界增长。 */
const MAX_PENDING_CALLBACKS = 200;

/** 待回放回调的有效期：超过后视为无法归属的残留（如常驻辅助任务）。 */
const PENDING_TTL_MS = 10 * 60 * 1000;

/** 停止后等待回调回放的上限：后端状态回填有 300ms 防抖，1.5s 足够。 */
const PENDING_REPLAY_GRACE_MS = 1_500;

/**
 * 结算约定：一轮运行只结算一次，闸门是「本轮是否由用户主动停止」（后端标记 + 失败条件）。
 *
 * 未来若引入自动重试，回调上下文需携带 run_id / selected_task_id / attempt：
 * 以 run_id 判定是否已结算，attempt 只用于展示，等待重试期间不得结算、不得发送。
 * 当前实现用实例级停止标记与回调时间戳做最小近似，重试功能落地时请据此扩展，
 * 不要在其之上再叠加新的时间窗口逻辑。
 *
 * 冲突检测的边界：只覆盖「结算前收到、且能归属到实例」的回调。映射建立前缓存的
 * 事件会整组回放后再结算；结算之后到达的迟到事件沿用既有丢弃边界，不补发、不撤回、
 * 也不改写已发出的报告。代次与缓存无法证明跨轮归属，未知事件不会被强绑到实例上，
 * 因此不承诺发现所有冲突，也不额外引入等待窗口或持久队列。
 */

/**
 * 运行结果通知器的核心逻辑（不依赖 React，便于在 Node 环境做单测）。
 *
 * 场景定位：定时启动的每日任务与长时间挂机钓鱼都无人值守，报告即用户在手机上
 * 了解执行情况的唯一渠道，因此正文包含触发来源（定时策略）、运行时段与耗时、
 * 确认成功清单、逐条失败原因（仅复用界面失败提示白名单，其次固定兜底）以及
 * 状态冲突清单；本轮有钓鱼活动时再附渔获统计小结（见 fishingSummary）。
 *
 * 状态映射：
 * - 任务结果只来自 Tasker.Task.Succeeded / Failed 回调；被取消、跳过或未知状态的任务
 *   不产生这两种回调，不计入成功 / 失败数。
 * - 同一 task_id 的成功/失败证据分别记录，重复终态幂等；两者同时存在即冲突。
 * - 回调到达时 maaTaskIdMapping 可能尚未同步（后端状态有 300ms 防抖），此时先按
 *   task_id 缓存整组事件，映射就绪后**整组回放**再统一结算，避免逐条回放时提前用
 *   不完整的结果发送。
 * - 实例停止后若仍有未归属回调，结算挂起最多 1.5s；回放到的结果会并入本轮。
 * - 手动停止以后端记录为准：`stop_task_impl` 统一打标（桌面端与 Web UI 的停止都会经过），
 *   结算时 consume，命中时只检查手动停止开关；前端的 isRunning / instanceTaskStatus 只作兜底。
 * - 结算过的实例记入 finishedSettlements，之后的迟到回调直接丢弃，不再污染下一轮。
 * - 每轮运行有独立的代次（runGeneration）：新一轮启动会作废上一轮未结算的缓存与计时器，
 *   结算过程中若代次变化则放弃旧轮，绝不删除新一轮已积累的结果。
 * - 自然结束且没有任何任务结果时不发送；报告按「是否存在失败证据」选择 sendWhenError /
 *   sendWhenComplete 门控，其中状态冲突按失败证据处理。
 * - 发送失败只记日志，不影响任务执行结果与状态结算。
 */
export function createRunResultNotifier(): () => void {
  const results = new Map<string, RunResult>();
  const runStartedAt = new Map<string, number>();
  // 已结算签名（实例 id + 本轮开始时刻 + 每个任务的终态证据）→ 结算时间，防同一轮重复发送。
  // 必须包含开始时刻：同一实例每天跑相同任务、结果相同是常态，只用任务清单做签名
  // 会把后续运行误判为重复而漏发（开始时刻即本轮的运行标识）。
  const settled = new Map<string, number>();
  // task_id → 尚未能归属到实例的终态事件，等待 maaTaskIdMapping 同步后整组回放。
  const pendingCallbacks = new Map<number, TaskCallbackEvent[]>();
  // 已停止但回调还没到齐的实例：暂不结算，等回放或超时兜底。
  type Settlement = { endedAt: number } & ReturnType<typeof deliverySnapshot>;
  const stoppedAwaitingSettle = new Map<string, Settlement>();
  // 已结算过的实例：迟到回调据此丢弃，避免"已停止就丢"误伤尚未结算的轮次。
  const finishedSettlements = new Set<string>();
  const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // 每个实例的运行代次：新一轮启动时 +1，用于判定一次结算是否还属于同一轮。
  const runGeneration = new Map<string, number>();
  let cancelled = false;
  let unlisten: (() => void) | undefined;

  const countPendingCallbacks = (): number => {
    let count = 0;
    for (const events of pendingCallbacks.values()) count += events.length;
    return count;
  };

  const resolveCallbackTarget = (
    taskId: number,
  ): { instanceId: string; task: SelectedTask } | null => {
    const state = useAppStore.getState();
    for (const [instanceId, mapping] of Object.entries(state.maaTaskIdMapping)) {
      const selectedId = mapping[taskId];
      if (!selectedId) continue;
      const task = state.instances
        .find((item) => item.id === instanceId)
        ?.selectedTasks.find((item) => item.id === selectedId);
      if (!task) continue;
      return { instanceId, task };
    }
    return null;
  };

  /** 任务显示名优先使用后端回填，其次取自定义名或任务名。渲染时统一清洗。 */
  const resolveTaskLabel = (taskId: number, task: SelectedTask): string => {
    const state = useAppStore.getState();
    const name = state.taskIdToName[taskId] || task.customName || task.taskName;
    return name || '';
  };

  /**
   * 把一条任务回调记到所属实例的证据缓存里；归属不到时返回 false。
   * 同一终态的重复回调幂等返回，成功/失败各自独立记录。
   */
  const recordCallback = (message: string, details: MaaCallbackDetails): boolean => {
    const taskId = details.task_id;
    if (taskId === undefined) return true;
    const target = resolveCallbackTarget(taskId);
    if (!target) return false;
    const { instanceId, task } = target;
    if (cancelled) return true;
    const state = useAppStore.getState();
    // 结算后迟到的回调：本轮报告已发出，不补发、不撤回、不改写。
    if (
      !state.instances.find((item) => item.id === instanceId)?.isRunning &&
      finishedSettlements.has(instanceId)
    ) {
      log.info(`[notifier] 实例 ${instanceId} 已结算，丢弃迟到的 task_id=${taskId} 回调`);
      return true;
    }
    if (!runStartedAt.has(instanceId)) runStartedAt.set(instanceId, Date.now());
    const result = results.get(instanceId) ?? { tasks: new Map<number, TaskEvidence>() };
    let evidence = result.tasks.get(taskId);
    if (!evidence) {
      evidence = {
        taskId,
        label: resolveTaskLabel(taskId, task),
        entry: details.entry,
        seenSucceeded: false,
        seenFailed: false,
      };
      result.tasks.set(taskId, evidence);
    } else if (!evidence.entry && details.entry) {
      evidence.entry = details.entry;
    }
    // taskIdToName 可能在本轮稍后才补齐，名单更新时刷新显示名。
    evidence.label = resolveTaskLabel(taskId, task);
    if (message === TERMINAL_SUCCEEDED) {
      if (evidence.seenSucceeded) return true;
      evidence.seenSucceeded = true;
    } else {
      if (evidence.seenFailed) return true;
      evidence.seenFailed = true;
    }
    results.set(instanceId, result);
    return true;
  };

  /** 清理超过 TTL 的待回放事件，防止常驻辅助等永不归属的回调无限占用缓存。 */
  const pruneExpiredPending = (): void => {
    const now = Date.now();
    for (const [taskId, events] of Array.from(pendingCallbacks.entries())) {
      const alive = events.filter((event) => now - event.at <= PENDING_TTL_MS);
      if (alive.length === 0) pendingCallbacks.delete(taskId);
      else if (alive.length !== events.length) pendingCallbacks.set(taskId, alive);
    }
  };

  /** 缓存上限按事件总数计算，淘汰全局最旧的一条事件（而不是整组）。 */
  const evictOldestPendingEvent = (): boolean => {
    let oldestTaskId: number | undefined;
    let oldestIndex = -1;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [taskId, events] of pendingCallbacks) {
      for (let index = 0; index < events.length; index += 1) {
        if (events[index].at < oldestAt) {
          oldestAt = events[index].at;
          oldestTaskId = taskId;
          oldestIndex = index;
        }
      }
    }
    if (oldestTaskId === undefined) return false;
    const events = pendingCallbacks.get(oldestTaskId);
    if (!events) return false;
    events.splice(oldestIndex, 1);
    if (events.length === 0) pendingCallbacks.delete(oldestTaskId);
    log.warn(
      `[notifier] 待回放回调缓存已满（${MAX_PENDING_CALLBACKS}），淘汰最旧事件 task_id=${oldestTaskId}`,
    );
    return true;
  };

  const cachePending = (taskId: number, event: TaskCallbackEvent) => {
    pruneExpiredPending();
    while (countPendingCallbacks() >= MAX_PENDING_CALLBACKS && evictOldestPendingEvent()) {
      // 继续淘汰直到低于上限；evictOldestPendingEvent 返回 false 表示已无可淘汰事件。
    }
    const events = pendingCallbacks.get(taskId) ?? [];
    // 同一任务同一终态只保留一次：重复回调不重复计数，也不占额外容量。
    if (events.some((item) => item.message === event.message)) return;
    events.push({ message: event.message, details: event.details, at: Date.now() });
    pendingCallbacks.set(taskId, events);
  };

  const applyCallback = (message: string, details: MaaCallbackDetails) => {
    if (message !== TERMINAL_SUCCEEDED && message !== TERMINAL_FAILED) return;
    if (details.task_id === undefined || details.entry === 'MaaTaskerPostStop') return;
    if (recordCallback(message, details)) return;
    cachePending(details.task_id, { message, details, at: Date.now() });
  };

  const clearSettleTimer = (instanceId: string) => {
    const timer = settleTimers.get(instanceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      settleTimers.delete(instanceId);
    }
  };

  /** 结算一次运行；定时来源、手动停止与后端取消标记都在这里消费，不留给下一轮。 */
  const trySettle = async (instanceId: string) => {
    clearSettleTimer(instanceId);
    const settlement = stoppedAwaitingSettle.get(instanceId);
    if (!settlement) return;
    stoppedAwaitingSettle.delete(instanceId);
    if (cancelled) return;
    const state = useAppStore.getState();
    if (state.instances.find((item) => item.id === instanceId)?.isRunning) return;
    const generation = runGeneration.get(instanceId) ?? 0;
    // 后端标记覆盖 Web UI 发起的停止：浏览器侧的停止不会经过桌面端前端的内存标记。
    const backendStop = await maaService.takeStopRequest(instanceId);
    if (cancelled) return;

    const latest = useAppStore.getState();
    // 等待后端标记期间可能已经启动了新一轮，此时代次已变，旧轮直接放弃。
    // 必须在删除缓存之前判断：否则会把新一轮刚开始积累的结果一并清掉（漏报）。
    if ((runGeneration.get(instanceId) ?? 0) !== generation) {
      log.info(`[notifier] 实例 ${instanceId} 在结算等待期间启动新一轮，放弃旧轮结算`);
      return;
    }
    if (latest.instances.find((item) => item.id === instanceId)?.isRunning) return;

    const scheduleMark = consumeScheduleTrigger(instanceId);
    const manualStop = consumeManualStopRequested(instanceId);
    const result = results.get(instanceId);
    results.delete(instanceId);
    const startedAt = runStartedAt.get(instanceId);
    runStartedAt.delete(instanceId);
    finishedSettlements.add(instanceId);

    const { instanceTaskStatus } = latest;
    const stopped = manualStop || backendStop;
    if (!stopped && (instanceTaskStatus[instanceId] === null || !result)) return;

    const evidence = Array.from(result?.tasks.values() ?? []);
    const signature = `${instanceId}|${startedAt ?? 'unknown'}|${evidence
      .map((item) => `${item.taskId}:${item.seenSucceeded ? 's' : ''}${item.seenFailed ? 'f' : ''}`)
      .join('\u0000')}`;
    if (settled.has(signature)) return;
    settled.set(signature, Date.now());
    // 清理 24 小时前的旧签名，避免长时间运行无界增长
    for (const [key, at] of settled) {
      if (Date.now() - at > 24 * 60 * 60 * 1000) settled.delete(key);
    }

    await sendReport(
      instanceId,
      startedAt,
      evidence,
      settlement.endedAt,
      settlement,
      stopped ? 'stopped' : undefined,
      scheduleMark,
    );
  };

  async function sendReport(
    instanceId: string,
    startedAt: number | undefined,
    evidence: TaskEvidence[],
    endedAt: number,
    { settings, weixinId }: ReturnType<typeof deliverySnapshot>,
    status?: 'progress' | 'stopped',
    scheduleMark?: ReturnType<typeof consumeScheduleTrigger>,
    progress?: Patrol,
  ) {
    const latest = useAppStore.getState();
    const { configs, delivery: initial } = settings;
    const event = status === 'progress' ? null : status === 'stopped' ? 'sendWhenStopped'
      : evidence.some((task) => task.seenFailed) ? 'sendWhenError' : 'sendWhenComplete';
    if (!initial.enable || (event && !initial[event])) return;
    // 渠道编辑会替换配置对象。只有事件发生时启用且至今未变、且未被其他账户锁定的渠道可以接收报告。
    const eligibleRecipients = (
      { delivery, configs: current }: ExternalNotificationSettings,
      lockedSecrets: ReturnType<typeof useAppStore.getState>['lockedSecrets'],
    ) => {
      if (!delivery.enable || (event && !delivery[event])) return null;
      const recipients = configs.filter((config) => {
        if (config.enabled === false) return false;
        const storeIdx = current.indexOf(config);
        return storeIdx >= 0 && !isChannelLocked(lockedSecrets, config.id, storeIdx);
      });
      return recipients.length || (weixinId && weixinId === automaticWeixin()?.id) ? recipients : null;
    };
    if (!eligibleRecipients(latest.externalNotification, latest.lockedSecrets)) return;
    const instance = latest.instances.find((item) => item.id === instanceId);
    const generation = runGeneration.get(instanceId);
    let fishing = null;
    if (startedAt !== undefined && initial.includeFishingStats !== false &&
        latest.externalNotification.delivery.includeFishingStats !== false) {
      if (progress) {
        const taskId = latest.findMaaTaskIdBySelectedTaskId(instanceId, progress.taskId);
        // 已知编号时允许匹配早于 running 回调开始的场次，报告用时仍从该任务开始计算。
        fishing = taskId
          ? await loadFishingAggregate(startedAt, endedAt, progress.spec.scope, {
            taskId, runStartedAt: runStartedAt.get(instanceId) ?? startedAt, restored: progress.restored,
          })
          : await loadFishingAggregate(startedAt, endedAt, progress.spec.scope);
      } else {
        fishing = await loadFishingAggregate(startedAt, endedAt);
      }
    }
    const current = useAppStore.getState();
    if (cancelled || generation !== runGeneration.get(instanceId)) return;
    if (progress && patrols.get(instanceId) !== progress) return;
    const { delivery } = current.externalNotification;
    const recipients = eligibleRecipients(current.externalNotification, current.lockedSecrets);
    if (!recipients) return;
    const report = buildNotificationReport({
      status,
      progressMode: progress?.spec.mode,
      kind: 'run_result',
      completeness: 'unknown',
      instanceName: instance?.name,
      source: scheduleMark ? {
        kind: 'schedule',
        policyName: scheduleMark.policyName,
        slotLabel: scheduleMark.slotLabel,
      } : undefined,
      time: { startedAt, endedAt, approximate: true },
      tasks: evidence,
      fishing: delivery.includeFishingStats === false ? undefined : fishing ?? undefined,
    }, notificationSecrets(configs));
    const { title, content } = renderPlain(report, delivery);
    await dispatchExternalNotification(recipients, title, content, 'run', { report, delivery, weixinId });
  }

  // The queue can contain several tasks. Start the interval only when the
  // backend marks a supported fishing patrol task as running.
  const INTERVAL_NOTIFY_SPECS = [
    {
      taskName: 'fishing_coastal',
      toggleKey: 'CoastalFishing_IntervalNotify',
      minutesKey: 'CoastalFishing_IntervalMinutes',
      scope: 'coastal_progress' as const,
      mode: 'coastal' as const,
      warnMessage: '[notifier] 海岸巡逻进度通知生成失败',
    },
    {
      taskName: 'fishing_inland_lake',
      toggleKey: 'InlandLakeFishing_IntervalNotify',
      minutesKey: 'InlandLakeFishing_IntervalMinutes',
      scope: 'inland_lake_progress' as const,
      mode: 'inland_lake' as const,
      warnMessage: '[notifier] 鱼塘自动钓鱼进度通知生成失败',
    },
  ] as const;

  type ProgressSpec = (typeof INTERVAL_NOTIFY_SPECS)[number];
  interface Patrol {
    taskId: string;
    spec: ProgressSpec;
    startedAt: number;
    restored: boolean;
    minutes?: number;
    handle?: ReturnType<typeof setInterval>;
  }
  // 任务决定统计起点，投递设置只决定是否计时以及何时发送。
  const patrols = new Map<string, Patrol>();
  const stopProgress = (id: string) => {
    const patrol = patrols.get(id);
    if (patrol?.handle !== undefined) clearInterval(patrol.handle);
    patrols.delete(id);
  };
  const syncProgress = (previousInstances: ReturnType<typeof useAppStore.getState>['instances'] = []) => {
    const { instances, instanceTaskRunStatus, externalNotification, lockedSecrets } =
      useAppStore.getState();
    const enabled = canAutoSend(externalNotification);
    const hasRunnableChannel =
      automaticWeixin() !== null ||
      externalNotification.configs.some(
        (config, index) =>
          config.enabled !== false && !isChannelLocked(lockedSecrets, config.id, index),
      );
    const active = new Set<string>();
    for (const { id, isRunning, selectedTasks } of instances) {
      if (!isRunning) continue;
      const task = selectedTasks.find((item) => instanceTaskRunStatus[id]?.[item.id] === 'running' &&
        INTERVAL_NOTIFY_SPECS.some((spec) => spec.taskName === item.taskName));
      if (!task) continue;
      const spec = INTERVAL_NOTIFY_SPECS.find((item) => item.taskName === task.taskName);
      if (!spec) continue;
      active.add(id);
      const toggle = task.optionValues[spec.toggleKey];
      const input = task.optionValues[spec.minutesKey];
      const value = input?.type === 'input' ? input.values.minutes ?? '30' : '30';
      const minutes = enabled && hasRunnableChannel && toggle?.type === 'switch' && toggle.value && /^[1-9][0-9]{0,3}$/.test(value)
        ? Number(value) : undefined;
      const previous = patrols.get(id);
      const sameTask = previous?.taskId === task.id && previous.spec === spec;
      if (sameTask && previous.minutes === minutes) continue;
      stopProgress(id);
      const patrol: Patrol = {
        taskId: task.id, spec, minutes,
        startedAt: sameTask ? previous.startedAt : Date.now(),
        // 恢复后端状态时，实例与任务同时进入运行态，前端未观察到任务起点。
        restored: sameTask ? previous.restored : !previousInstances.some((item) => item.id === id && item.isRunning),
      };
      patrols.set(id, patrol);
      if (!minutes) continue;
      let sending = false;
      patrol.handle = setInterval(async () => {
        if (sending || patrols.get(id) !== patrol) return;
        sending = true;
        try {
          await sendReport(id, patrol.startedAt, [], Date.now(), deliverySnapshot(), 'progress', undefined, patrol);
        } catch {
          log.warn(spec.warnMessage);
        } finally {
          sending = false;
        }
      }, minutes * 60_000);
    }
    for (const id of patrols.keys()) {
      if (!active.has(id)) stopProgress(id);
    }
  };
  const unsubscribeWeixin = subscribeWeixin(syncProgress);
  const unsubscribeProgress = useAppStore.subscribe((state, previous) => {
    if (state.instances !== previous.instances ||
        state.instanceTaskRunStatus !== previous.instanceTaskRunStatus ||
        state.externalNotification !== previous.externalNotification ||
        state.lockedSecrets !== previous.lockedSecrets) syncProgress(previous.instances);
  });
  syncProgress();

  /** 停止事件入口：还有回调没归属时先挂起，等回放或超时后再结算。 */
  const maybeSettle = (instanceId: string, settlement: Settlement) => {
    if (cancelled) return;
    stoppedAwaitingSettle.set(instanceId, settlement);
    // 只要还有任何一条回调没能归属，就先等一个宽限期：短任务可能只到了部分结果，
    // 立即结算会把「成功 + 未到齐的失败」误报成全部成功。
    if (countPendingCallbacks() > 0) {
      if (!settleTimers.has(instanceId)) {
        settleTimers.set(
          instanceId,
          setTimeout(() => {
            void trySettle(instanceId);
          }, PENDING_REPLAY_GRACE_MS),
        );
      }
      return;
    }
    void trySettle(instanceId);
  };

  /** 映射更新后整组回放缓存；回放完再统一结算，避免逐条结算用不完整结果发报告。 */
  const replayPending = () => {
    pruneExpiredPending();
    if (pendingCallbacks.size === 0) return;
    const touched = new Set<string>();
    for (const [taskId, events] of Array.from(pendingCallbacks.entries())) {
      const target = resolveCallbackTarget(taskId);
      if (!target) continue;
      const instanceId = target.instanceId;
      const running = useAppStore
        .getState()
        .instances.find((item) => item.id === instanceId)?.isRunning;
      // 只有"已停止且已结算过"的实例才丢弃迟到回调；
      // 已停止但还在等待结算（或还没进入结算）的必须收下，否则短任务会漏报。
      if (
        !running &&
        !stoppedAwaitingSettle.has(instanceId) &&
        finishedSettlements.has(instanceId)
      ) {
        pendingCallbacks.delete(taskId);
        continue;
      }
      pendingCallbacks.delete(taskId);
      for (const event of events) {
        recordCallback(event.message, event.details);
      }
      touched.add(instanceId);
    }
    for (const instanceId of touched) {
      const settlement = stoppedAwaitingSettle.get(instanceId);
      if (settlement) maybeSettle(instanceId, settlement);
    }
  };

  void maaService
    .onCallback((message, details) => {
      applyCallback(message, details);
    })
    .then((stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    });

  const unsubscribeMapping = useAppStore.subscribe(
    (state) => state.maaTaskIdMapping,
    () => replayPending(),
  );

  const unsubscribe = useAppStore.subscribe(
    (state) => state.instances,
    (instances, previous) => {
      // 记录运行开始时刻（开始时间以状态翻转为准，回调到达时兜底补记）；
      // 新一轮开始时清掉上一轮可能残留的手动停止标记与结算记录。
      for (const instance of instances) {
        if (!instance.isRunning) continue;
        if (previous.find((item) => item.id === instance.id)?.isRunning) continue;
        const instanceId = instance.id;
        clearManualStopRequested(instanceId);
        finishedSettlements.delete(instanceId);
        // 新一轮开始：上一轮若还挂在等待结算（宽限计时器 + 残留结果）必须整体作废。
        // 否则旧计时器发现实例"正在运行"会直接返回，残留结果会并入新一轮的汇总。
        if (results.has(instanceId) || settleTimers.has(instanceId)) {
          log.info(`[notifier] 实例 ${instanceId} 在上一轮未结算时重新启动，丢弃上一轮残留`);
        }
        clearSettleTimer(instanceId);
        stoppedAwaitingSettle.delete(instanceId);
        results.delete(instanceId);
        runStartedAt.delete(instanceId);
        // 待回放里属于本实例的回调来自上一轮，回放到新一轮会串轮，直接丢弃。
        const mapping = useAppStore.getState().maaTaskIdMapping[instanceId];
        if (mapping) {
          for (const taskId of Object.keys(mapping)) {
            pendingCallbacks.delete(Number(taskId));
          }
        }
        runGeneration.set(instanceId, (runGeneration.get(instanceId) ?? 0) + 1);
        runStartedAt.set(instanceId, Date.now());
      }

      for (const instance of previous) {
        if (!instance.isRunning) continue;
        if (instances.find((item) => item.id === instance.id)?.isRunning) continue;
        const instanceId = instance.id;
        // 记录停止时刻，避免等待回调或读取渔获时跨过午夜。
        const settlement = { endedAt: Date.now(), ...deliverySnapshot() };
        // 结算必须等同一任务内的同步更新全部落地后再读状态：停止链路
        // （taskStopService.cleanupTaskState、Toolbar 启动失败分支）会先置
        // isRunning=false、再置 instanceTaskStatus，两次 set 同步连续发生。
        queueMicrotask(() => {
          if (cancelled) return;
          if (
            useAppStore.getState().instances.find((item) => item.id === instanceId)?.isRunning
          )
            return;
          maybeSettle(instanceId, settlement);
        });
      }
    },
  );

  return () => {
    cancelled = true;
    unsubscribeProgress();
    unsubscribeWeixin();
    for (const id of patrols.keys()) stopProgress(id);
    unlisten?.();
    unsubscribeMapping();
    unsubscribe();
    for (const timer of settleTimers.values()) clearTimeout(timer);
    settleTimers.clear();
  };
}

/** 外部通知的 React 入口：仅桌面端启用，逻辑全部在 createRunResultNotifier 里。 */
export function useRunResultNotifier(): void {
  useEffect(() => {
    if (!isTauri()) return;
    return createRunResultNotifier();
  }, []);
}
