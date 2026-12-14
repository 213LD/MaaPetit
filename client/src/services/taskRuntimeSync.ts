import { useAppStore } from '@/stores/appStore';
import { maaService } from '@/services/maaService';

// 事件刷新、配置同步和启动失败后的恢复共用序号，避免旧快照覆盖新队列。
let sequence = 0;
// 有运行状态刷新在途时，只保护在该请求之后启动的实例，其他实例仍可接收完成状态。
let runningSyncExclusions: Set<string> | undefined;
const pendingRecovery = new Map<string, boolean>();
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelay = 1000;

function clearRetry() {
  if (retryTimer !== undefined) clearTimeout(retryTimer);
  retryTimer = undefined;
  retryDelay = 1000;
}

// 新一轮启动不能被上轮尚未返回的空闲快照撤销。
export function beginTaskStart(instanceId: string) {
  if (runningSyncExclusions) runningSyncExclusions.add(instanceId);
  else sequence++;
  pendingRecovery.delete(instanceId);
  if (!pendingRecovery.size) clearRetry();
}

function scheduleRecovery() {
  if (!pendingRecovery.size || retryTimer !== undefined) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void refreshBackendStates(true);
  }, retryDelay);
  retryDelay = Math.min(15000, retryDelay * 2);
}

export async function refreshBackendStates(syncRunning: boolean): Promise<boolean> {
  if (syncRunning) runningSyncExclusions = new Set();
  const seq = ++sequence;
  let snapshot = await maaService.getAllStates();
  // 启动时界面会先标记为运行中。短暂断线后重试一次，但不能抢占更新的刷新。
  if (!snapshot && syncRunning && seq === sequence) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (seq !== sequence) return false;
    snapshot = await maaService.getAllStates();
  }
  if (seq !== sequence) return false;
  if (!snapshot) {
    scheduleRecovery();
    return false;
  }
  clearRetry();
  const state = useAppStore.getState();
  const exclusions = runningSyncExclusions;
  runningSyncExclusions = undefined;
  state.restoreBackendStates(snapshot, {
    skipRunningState: !exclusions,
    ...(exclusions?.size ? { skipRunningFor: exclusions } : {}),
  });
  // 使用最新成功快照结算所有待恢复项，即使原请求已被事件刷新取代。
  for (const [id, cancelled] of pendingRecovery) {
    pendingRecovery.delete(id);
    const backend = snapshot.instances[id];
    if (backend?.isRunning) continue;
    if (!backend) state.updateInstance(id, { isRunning: false });
    state.setInstanceCurrentTaskId(id, null);
    state.clearScheduleExecution(id);
    if (!cancelled) state.setInstanceTaskStatus(id, 'Failed');
  }
  return true;
}

/** 暂时失联时保留状态并退避重试，不把后端不可达误判为任务已停止。 */
export async function reconcileStartError(instanceId: string, cancelled: boolean): Promise<void> {
  pendingRecovery.set(instanceId, cancelled);
  await refreshBackendStates(true);
}

/** 只有整批成功时才保证与请求顺序一一对应。部分成功时必须使用后端映射。 */
export async function registerSubmittedTaskNames(
  instanceId: string,
  ids: number[],
  names: ReadonlyMap<string, string>,
): Promise<void> {
  const { registerTaskIdName } = useAppStore.getState();
  if (ids.length === names.size) {
    const ordered = [...names.values()];
    ids.forEach((id, index) => registerTaskIdName(id, ordered[index]));
    return;
  }
  const snapshot = await maaService.getAllStates();
  const mappings = snapshot?.instances[instanceId]?.taskRunState.mappings;
  if (!mappings) return; // 不猜名称，回调记录器可在状态同步后从映射解析。
  for (const id of ids) {
    const name = names.get(mappings[id]);
    if (name) registerTaskIdName(id, name);
  }
}
