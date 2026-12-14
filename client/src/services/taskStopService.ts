import { normalizeAgentConfigs } from '@/types/interface';
import { flushFileLogs, loggers } from '@/utils/logger';
import { isTauri } from '@/utils/paths';
import { useAppStore } from '@/stores/appStore';

import { maaService } from './maaService';

const log = loggers.task;

const STOP_TIMEOUT_MS = 8000;
const STOP_AFTER_AGENT_TIMEOUT_MS = 3000;
const STOP_REPOST_INTERVAL_MS = 800;
const STOP_POLL_INTERVAL_MS = 100;

const stopPromises = new Map<string, Promise<boolean>>();

/**
 * 用户主动停止的标记：停止是异步链路（等后端确认、关闭 agent），期间后端状态刷新
 * 可能先于 cleanupTaskState 把 isRunning 置 false，此时 instanceTaskStatus 仍是旧值。
 * 运行结果通知在结算时消费该标记，据此明确区分「自然结束」与「手动停止」，
 * 不再依赖状态字段的更新时序。
 */
const manualStopRequests = new Set<string>();

export function consumeManualStopRequested(instanceId: string): boolean {
  return manualStopRequests.delete(instanceId);
}

export function clearManualStopRequested(instanceId: string): void {
  manualStopRequests.delete(instanceId);
}

function isInstanceNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.includes('Instance not found');
}

async function isStoppedOrMissing(instanceId: string): Promise<boolean> {
  try {
    return !(await maaService.isRunning(instanceId));
  } catch (error) {
    if (isInstanceNotFoundError(error)) return true;
    throw error;
  }
}

async function waitForTaskStop(instanceId: string, token: string, timeoutMs = STOP_TIMEOUT_MS) {
  const start = Date.now();
  let lastPost = start;

  while (Date.now() - start < timeoutMs) {
    try {
      const running = await maaService.isRunning(instanceId);
      if (!running) {
        return true;
      }
    } catch (error) {
      if (isInstanceNotFoundError(error)) {
        return true;
      }
      log.warn(`[task-stop#${instanceId}] 查询运行状态失败，继续等待:`, error);
    }

    if (Date.now() - lastPost >= STOP_REPOST_INTERVAL_MS) {
      lastPost = Date.now();
      try {
        if (await maaService.stopTask(instanceId, token) !== token) return 'superseded';
      } catch (error) {
        if (isInstanceNotFoundError(error)) {
          return true;
        }
        log.warn(`[task-stop#${instanceId}] 重发停止请求失败:`, error);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_INTERVAL_MS));
  }

  return false;
}

function cleanupTaskState(instanceId: string) {
  const state = useAppStore.getState();
  state.updateInstance(instanceId, { isRunning: false });
  state.setInstanceTaskStatus(instanceId, null);
  state.setInstanceCurrentTaskId(instanceId, null);
  state.clearScheduleExecution(instanceId);
}

export async function stopInstanceTasks(instanceId: string): Promise<boolean> {
  const existing = stopPromises.get(instanceId);
  if (existing) {
    return existing;
  }

  const stopPromise = (async () => {
    log.info(`[task-stop#${instanceId}] 停止任务`);
    manualStopRequests.add(instanceId);
    let succeeded = false;

    try {
      let token: string | null = null;
      try {
        token = await maaService.stopTask(instanceId);
      } catch (error) {
        if (isInstanceNotFoundError(error)) {
          log.info(`[task-stop#${instanceId}] 实例不存在，跳过首次 stop 错误`);
        } else {
          let stillRunning = true;
          try {
            stillRunning = await maaService.isRunning(instanceId);
          } catch (checkError) {
            if (isInstanceNotFoundError(checkError)) {
              stillRunning = false;
            } else {
              log.warn(`[task-stop#${instanceId}] 首次 stop 失败后探活异常，按仍在运行处理:`, checkError);
              stillRunning = true;
            }
          }
          if (stillRunning) {
            throw error;
          }
          log.info(`[task-stop#${instanceId}] Tasker 已停止，跳过首次 stop 错误`);
        }
      }

      // 没有令牌时只确认一次状态，不轮询、重发或断开 Agent，以免误停新队列。
      if (!token) {
        if (!(await isStoppedOrMissing(instanceId))) return false;
        cleanupTaskState(instanceId);
        succeeded = true;
        return true;
      }

      const agentConfigs = normalizeAgentConfigs(useAppStore.getState().projectInterface?.agent);
      const hasAgents = !!(agentConfigs && agentConfigs.length > 0);
      let agentStopped = false;

      let stopped = await waitForTaskStop(instanceId, token);
      if (stopped === 'superseded') return false;
      if (!stopped && hasAgents) {
        // Agent 进程异常退出/卡死时，Tasker 可能仍在等待旧 Agent IPC 超时；
        // 先断开 AgentClient 以解除阻塞，再做一次短轮询确认任务真正停止。
        log.warn(`[task-stop#${instanceId}] 等待任务停止超时，尝试断开 Agent 后继续等待`);
        agentStopped = true;
        try {
          if (!await maaService.stopAgent(instanceId, token)) return false;
        } catch (error) {
          log.warn(`[task-stop#${instanceId}] 超时兜底断开 Agent 失败:`, error);
        }
        try {
          if (await maaService.stopTask(instanceId, token) !== token) return false;
        } catch (error) {
          if (!isInstanceNotFoundError(error)) {
            log.warn(`[task-stop#${instanceId}] 断开 Agent 后重发停止请求失败:`, error);
          }
        }
        stopped = await waitForTaskStop(instanceId, token, STOP_AFTER_AGENT_TIMEOUT_MS);
        if (stopped === 'superseded') return false;
      }

      if (!stopped) {
        log.warn(`[task-stop#${instanceId}] 等待任务停止超时，保留运行状态`);
        return false;
      }

      if (hasAgents && !agentStopped) {
        try {
          if (!await maaService.stopAgent(instanceId, token)) return false;
        } catch (error) {
          log.warn('停止 Agent 失败，重新确认运行状态:', error);
          if (!(await isStoppedOrMissing(instanceId))) return false;
        }
      }

      cleanupTaskState(instanceId);
      succeeded = true;
      return true;
    } finally {
      if (!succeeded) {
        manualStopRequests.delete(instanceId);
      }
      stopPromises.delete(instanceId);
    }
  })();

  stopPromises.set(instanceId, stopPromise);
  return stopPromise;
}

export async function stopInstanceTasksAndExitApp(instanceId: string): Promise<boolean> {
  const stopped = await stopInstanceTasks(instanceId);
  if (!stopped) {
    return false;
  }

  if (!isTauri()) {
    return true;
  }

  await flushFileLogs(1500);
  const { exit } = await import('@tauri-apps/plugin-process');
  await exit(0);
  return true;
}
