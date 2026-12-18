import { create } from 'zustand';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { EXPLORATION_INSTANCE_ID as instanceId, explorationFeatures } from '@/types/exploration';
import { normalizeAgentConfigs, type SelectedTask } from '@/types/interface';
import {
  connectPreferredController,
  getLinuxDiscoveryNeeds,
  requiresUnlockedWorkstation,
  resolvePreferredController,
} from '@/utils/controller';
import { computeResourcePaths } from '@/utils/resourcePath';
import { generateTaskPipelineOverride } from '@/utils/pipelineOverride';
import { findLockedRunBlocker } from '@/utils/lockedSecrets';
import { buildPiEnvVars } from '@/utils/piEnv';
import i18n, { getInterfaceLangKey } from '@/i18n';
import { isTauri } from '@/utils/paths';
import { loggers } from '@/utils/logger';
import { startGlobalCallbackListener, waitForCtrlResult, waitForResResult } from '@/components/connection/callbackCache';
import { maaService } from './maaService';
import { syncDisplayProfile } from './displayProfileService';
import { stopInstanceTasks } from './taskStopService';

type Status = 'off' | 'starting' | 'running' | 'waiting' | 'paused' | 'stopping' | 'error';
export const useExplorationStore = create<{
  enabled: boolean;
  status: Status;
  error: string;
}>(() => ({ enabled: false, status: 'off', error: '' }));

export function getExplorationStatusLabel(status: Status): string {
  return i18n.t(`residentAssist.status.${status}`);
}

export const explorationStatusLabels: Record<Status, string> = {
  off: '已关闭', starting: '启动中', running: '运行中', waiting: '等待游戏', paused: '日常期间暂停', stopping: '停止中', error: '启动或运行失败',
};

let queue: Promise<unknown> = Promise.resolve();
let dailyReservations = 0;
let created = false;
let active = false;
let pendingRun: string | undefined;
let appliedSettings = '';
let resourceKey = '';
let revision = 0;
// Portal ScreenCast 会弹授权框：只允许在用户显式启用或日常暂停后复用连接池时发起。
let portalConnectArmed = false;
// 更新安装前主动暂停辅助：写入持久化的开关不动，重启后 initializeExploration 会重新拉起。
let updateSuspended = false;

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

function dailyBusy() {
  return dailyReservations > 0 || useAppStore.getState().instances.some((instance) => instance.isRunning);
}

async function stop(destroy = false, cause?: 'failed' | 'explorationRestart') {
  if (!created) return;
  // Await the Python action's finally blocks (input release and overlay close)
  // before allowing a daily controller to acquire the window.
  const action = active
    ? (cause === 'explorationRestart' ? cause : 'stop')
    : (cause === 'failed' ? 'preparationFailed' : 'preparationCancelled');
  if (pendingRun && !await stopInstanceTasks(instanceId, pendingRun, action)) {
    throw new Error(i18n.t('residentAssist.error.stopTimeout'));
  }
  active = false;
  pendingRun = undefined;
  appliedSettings = '';
  // Controller 仍在连接池中：日常结束后重连不会再次弹出 Portal 授权框。
  if (!destroy) portalConnectArmed = true;
  if (destroy) {
    await maaService.destroyInstance(instanceId);
    created = false;
    resourceKey = '';
  }
}

class Superseded extends Error {}

async function reconcile() {
  const desired = useExplorationStore.getState();
  // 用户关掉辅助优先于「更新暂停」：暂停期间关开关也要真的 stop(true) 并落到 off。
  if (!desired.enabled) {
    await stop(true);
    useExplorationStore.setState({ status: 'off' });
    return;
  }
  if (updateSuspended) {
    await stop();
    useExplorationStore.setState({ status: 'paused' });
    return;
  }
  if (dailyBusy()) {
    await stop();
    useExplorationStore.setState({ status: 'paused' });
    return;
  }
  const backend = await maaService.getAllStates();
  if (!backend) {
    useExplorationStore.setState({ status: 'waiting', error: '' });
    return;
  }
  if (Object.entries(backend.instances).some(([id, state]) => id !== instanceId && state.isRunning)) {
    await stop();
    useExplorationStore.setState({ status: 'paused' });
    return;
  }
  const state = useAppStore.getState();
  const activeInstance = state.instances.find((item) => item.id === state.activeInstanceId);
  const preferredName = state.activeInstanceId
    ? state.selectedController[state.activeInstanceId]
    : undefined;
  // 切换控制器/GameScope 实例/Portal 时必须重连，不能只比较辅助开关。
  // 防睡眠只作用于任务队列，不能因切换该选项重启常驻辅助。
  const { TaskKeepAwake: _keepAwake, ...assistOptions } = state.globalOptionValues;
  const signature = JSON.stringify([
    state.explorationSettings,
    assistOptions,
    preferredName || activeInstance?.controllerName || '',
    activeInstance?.savedDevice ?? null,
  ]);
  if (active && !backend.instances[instanceId]?.isRunning) {
    const result = backend.instances[instanceId]?.taskRunState;
    if (result?.overallStatus === 'Succeeded' || result?.statuses[instanceId] === 'succeeded') {
      revision++;
      // The game window can close while the user still wants assistance on
      // the next launch. Keep the preference enabled and wait for reconnection.
      useExplorationStore.setState({ status: 'stopping', error: '' });
      await stop(true);
      useExplorationStore.setState({ status: 'paused' });
      return;
    }
    throw new Error(i18n.t('residentAssist.error.ended'));
  }
  if (active && signature === appliedSettings) {
    if (useExplorationStore.getState().status !== 'running') useExplorationStore.setState({ status: 'running' });
    return;
  }
  if (active) await stop(false, 'explorationRestart');
  const currentRevision = revision;
  const check = () => {
    if (!useExplorationStore.getState().enabled || dailyBusy() || revision !== currentRevision) throw new Superseded();
  };
  check();
  if (!Object.values(state.explorationSettings).some(Boolean)) throw new Error(i18n.t('residentAssist.error.noFeatureEnabled'));
  const pi = state.projectInterface;
  const controller = resolvePreferredController(
    pi?.controller ?? [],
    preferredName || activeInstance?.controllerName,
  );
  const resource = pi?.resource[0];
  if (!pi || !controller || !resource) throw new Error(i18n.t('residentAssist.error.missingEnv'));
  const linuxNeeds = controller.type === 'Linux' ? getLinuxDiscoveryNeeds(controller) : null;
  if (linuxNeeds?.isPortal && !portalConnectArmed) {
    useExplorationStore.setState({ status: 'waiting', error: '' });
    return;
  }
  if (!state.maaInitialized) await maaService.init();
  check();
  // This runs every second while waiting, so nothing visible or costly happens before a window exists.
  const connection = await connectPreferredController(
    controller,
    activeInstance?.savedDevice,
    { mode: state.hdrCaptureMode, brightness: state.hdrBrightness },
    { quiet: true },
  );
  if (!connection) {
    await stop(true);
    useExplorationStore.setState({ status: 'waiting', error: '' });
    return;
  }
  // 用户显式启用的这一次 Portal 发现已完成；后续由连接池复用，避免重复授权。
  if (linuxNeeds?.isPortal) portalConnectArmed = false;
  check();
  useExplorationStore.setState({ status: 'starting', error: '' });
  if (requiresUnlockedWorkstation(controller.type) && await maaService.isWorkstationLocked()) {
    throw new Error(i18n.t('residentAssist.error.workstationLocked'));
  }
  await startGlobalCallbackListener();
  if (!created) {
    await maaService.createInstance(instanceId);
    created = true;
  }
  check();
  pendingRun = await maaService.beginManual(instanceId);
  const ctrlId = await maaService.connectController(instanceId, connection.config, pendingRun);
  state.registerCtrlIdName(instanceId, ctrlId, connection.deviceName, connection.targetType);
  if (await waitForCtrlResult(ctrlId) !== 'succeeded') throw new Error(i18n.t('residentAssist.error.connectFailed'));
  await syncDisplayProfile(instanceId);
  check();
  const paths = computeResourcePaths(resource, controller, state.basePath);
  const nextResourceKey = JSON.stringify(paths);
  if (resourceKey !== nextResourceKey) {
    const ids = await maaService.loadResource(instanceId, paths, pendingRun);
    const results = await Promise.all(ids.map((id) => waitForResResult(id, 60000)));
    if (!ids.length || results.some((result) => result !== 'succeeded')) throw new Error(i18n.t('residentAssist.error.resourceFailed'));
    resourceKey = nextResourceKey;
  }
  check();
  const assistTaskLabel = i18n.t('residentAssist.taskName');
  const task: SelectedTask = {
    id: instanceId, taskName: 'exploration', enabled: true, expanded: false,
    optionValues: Object.fromEntries(explorationFeatures.map(({ key }) => [key, { type: 'switch', value: state.explorationSettings[key] }])),
  };
  const runtimeInterface = { ...pi, task: [...pi.task, {
    name: 'exploration', label: assistTaskLabel, entry: 'MaaPetit_Exploration', option: explorationFeatures.map(({ key }) => key),
  }] };
  const envs = buildPiEnvVars({
    projectInterface: pi, controllerName: controller.name, resourceName: resource.name,
    language: state.language, maaVersion: state.maaVersion,
    translations: state.interfaceTranslations[getInterfaceLangKey(state.language)],
  });
  const lockedBlocker = findLockedRunBlocker(
    { id: instanceId },
    [task],
    [],
    state.lockedSecrets,
    runtimeInterface,
  );
  if (lockedBlocker) {
    throw new Error(i18n.t('config.lockedRunBlocked', { label: lockedBlocker.label }));
  }
  state.registerEntryTaskName('MaaPetit_Exploration', assistTaskLabel);
  const ids = await maaService.startTasks(instanceId, [{
    entry: 'MaaPetit_Exploration', task_name: 'exploration', selected_task_id: instanceId,
    pipeline_override: generateTaskPipelineOverride(task, runtimeInterface, controller.name, resource.name, state.globalOptionValues),
  }], normalizeAgentConfigs(pi.agent), state.basePath, state.tcpCompatMode, envs, { name: controller.name, type: controller.type }, undefined, pendingRun);
  ids.forEach((id) => state.registerTaskIdName(id, assistTaskLabel));
  active = true;
  appliedSettings = signature;
  // A toggle or daily reservation can arrive while the Agent is starting.
  check();
  useExplorationStore.setState({ status: 'running' });
}

async function reconcileSafely() {
  try {
    await reconcile();
  } catch (error) {
    if (error instanceof Superseded) {
      try {
        await stop(!useExplorationStore.getState().enabled);
        useExplorationStore.setState({ status: useExplorationStore.getState().enabled ? 'paused' : 'off' });
        return;
      } catch (stopError) { error = stopError; }
    }
    useExplorationStore.setState({ enabled: false });
    try { await stop(true, 'failed'); } catch (cleanupError) { loggers.task.error('辅助功能停止失败:', cleanupError); }
    const message = String(error instanceof Error ? error.message : error);
    useExplorationStore.setState({ status: 'error', error: message });
    useAppStore.getState().addLog(instanceId, { type: 'error', message });
    loggers.task.error('辅助功能:', message);
    toast.error(message, { id: 'exploration-error' });
  }
}

export function setExplorationEnabled(enabled: boolean) {
  revision++;
  if (enabled) portalConnectArmed = true;
  useAppStore.getState().setExplorationEnabledPreference(enabled);
  useExplorationStore.setState({ enabled, error: '', status: enabled ? 'starting' : 'stopping' });
  void serialize(reconcileSafely);
}

/** Hydrate the persisted preference after the project config is loaded. */
export function initializeExploration(enabled: boolean) {
  revision++;
  // 持久化偏好恢复不算显式启用：Portal 需等待用户再次开启，避免启动即弹授权框。
  useExplorationStore.setState({ enabled, error: '', status: enabled ? 'starting' : 'off' });
  if (enabled) void serialize(reconcileSafely);
}

export function explorationOwnsWindow() {
  return pendingRun !== undefined;
}

/** 常驻辅助开关是否打开（含 starting / waiting：尚未占用窗口，但轮询随时会拉起任务）。 */
export function explorationEnabled() {
  return useExplorationStore.getState().enabled;
}

/**
 * 暂停常驻辅助，给更新安装让出窗口。持久化的开关保持原样，
 * 重启后由 initializeExploration 自动恢复，用户设置不会丢。
 */
export async function suspendExplorationForUpdate(): Promise<boolean> {
  if (!useExplorationStore.getState().enabled) {
    return false;
  }
  revision++;
  updateSuspended = true;
  try {
    await serialize(async () => {
      await stop();
      if (useExplorationStore.getState().enabled) useExplorationStore.setState({ status: 'paused' });
    });
  } catch (error) {
    updateSuspended = false;
    throw error;
  }
  return true;
}

/** 安装没有走到重启（失败、外部安装器接管）时，把辅助交还回去。 */
export function resumeExplorationAfterUpdate() {
  if (!updateSuspended) {
    return;
  }
  updateSuspended = false;
  revision++;
  void serialize(reconcileSafely);
}

/** Reserve the window before prerequisites, connection changes, or task submission. */
export function dailyWindowReserved() {
  return dailyReservations > 0;
}

/** Run other window work (e.g. idle release) in the same queue as reservations, so it never overlaps a task start. */
export function queueWindowWork<T>(work: () => Promise<T>): Promise<T> {
  return serialize(work);
}

export async function reserveDailyWindow(): Promise<() => void> {
  dailyReservations++;
  revision++;
  try {
    await serialize(async () => {
      await stop();
      if (useExplorationStore.getState().enabled) useExplorationStore.setState({ status: 'paused' });
    });
  } catch (error) {
    dailyReservations--;
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    dailyReservations--;
    // The backend owns task completion. The monitor resumes after it is idle.
  };
}

export function monitorExploration(): () => void {
  if (!isTauri()) return () => {};
  let pending = false;
  const timer = window.setInterval(() => {
    if (pending || updateSuspended || !useExplorationStore.getState().enabled) return;
    pending = true;
    void serialize(reconcileSafely).finally(() => { pending = false; });
  }, 1000);
  return () => window.clearInterval(timer);
}
