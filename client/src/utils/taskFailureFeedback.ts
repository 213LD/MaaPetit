import { STARTUP_FREE_NOTICE_LOG_ID } from './runtimeLogPersistence';
import type { AppState, LogEntry } from '@/stores/types';

const archiveRadius = 25;

type FailureState = Pick<AppState, 'instanceLogs' | 'maaTaskIdMapping'>;

export type FailureSource = { log: LogEntry } | { selectedTaskId: string; taskName: string };

export interface FailureFeedback {
  taskName: string;
  taskId?: number;
  startedAt?: Date;
  failedAt?: Date;
  logs: LogEntry[];
}

// 任务回调可能早于映射刷新。优先用回调来源，旧版回调仅按唯一映射归属。
export function taskCallbackOwner(
  mapping: AppState['maaTaskIdMapping'],
  taskId: number | undefined,
  sourceInstanceId?: string,
): string | undefined {
  if (taskId === undefined || !Number.isSafeInteger(taskId) || taskId <= 0) return;
  if (sourceInstanceId) return sourceInstanceId;
  const owners = Object.keys(mapping).filter((id) => mapping[id][taskId]);
  return owners.length === 1 ? owners[0] : undefined;
}

// 详情只能通过本轮框架映射反查，不按显示名、任务顺序或最近错误猜测。
export function selectTaskFailure(
  state: FailureState,
  instanceId: string,
  source: FailureSource,
): FailureFeedback {
  const entries = state.instanceLogs[instanceId] ?? [];
  const mapping = state.maaTaskIdMapping[instanceId] ?? {};
  let end: number;
  let taskName: string;
  if ('log' in source) {
    end = entries.findIndex((item) => item.id === source.log.id);
    taskName = source.log.taskEvent?.name ?? '';
  } else {
    taskName = source.taskName;
    const ids = Object.keys(mapping).filter((id) => mapping[Number(id)] === source.selectedTaskId);
    if (ids.length !== 1) {
      return { taskName, logs: [] };
    }
    end = entries.length - 1;
    const taskId = Number(ids[0]);
    while (end >= 0 && entries[end].taskEvent?.taskId !== taskId) end--;
    const sourceId = entries[end]?.taskEvent?.sourceInstanceId;
    if (taskCallbackOwner(state.maaTaskIdMapping, taskId, sourceId) !== instanceId) {
      return { taskName, logs: [] };
    }
  }

  const failed = entries[end];
  const event = failed?.taskEvent;
  if (event?.kind !== 'failed') return { taskName, logs: [] };

  const result: FailureFeedback = {
    taskName, taskId: event.taskId, failedAt: failed.timestamp, logs: [failed],
  };
  if (!Number.isSafeInteger(event.taskId)) return result;

  // 同一页签的相邻开始和失败事件必须配对。日志被截断或任务交错时只附失败本身。
  let start = end - 1;
  while (start >= 0 && !entries[start].taskEvent) start--;
  const boundary = entries[start]?.taskEvent;
  if (boundary?.kind !== 'started' || boundary.taskId !== event.taskId) return result;
  result.startedAt = entries[start].timestamp;

  // 只取点击时已出现的上下文。异步消息必须在本次开始之后到达，且不能来自其他任务。
  const seen = new Set([entries[start].id]);
  const before: LogEntry[] = [];
  const after: LogEntry[] = [];
  for (let i = start + 1; i < entries.length && after.length < archiveRadius; i++) {
    const item = entries[i];
    if (i !== end && item.taskEvent) break;
    const origin = item.feedbackOrigin;
    const asyncLog = item.type === 'agent' || item.type === 'focus';
    const receivedHere = origin && seen.has(origin.afterId) &&
      (origin.taskId === undefined || origin.taskId === event.taskId);
    seen.add(item.id);
    if (i === end || item.id === STARTUP_FREE_NOTICE_LOG_ID || (asyncLog && !receivedHere)) continue;
    (i < end ? before : after).push(item);
  }
  result.logs = [...before.slice(-archiveRadius), failed, ...after];
  return result;
}
