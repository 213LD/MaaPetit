import { create } from 'zustand';
import { toast } from 'sonner';
import i18n, { getInterfaceLangKey } from '@/i18n';
import { useAppStore } from '@/stores/appStore';
import { isControllerAllowed } from '@/stores/helpers';
import {
  normalizeAgentConfigs,
  type ControllerItem,
  type FocusTemplate,
  type ProjectInterface,
  type SelectedTask,
} from '@/types/interface';
import {
  connectPreferredController,
  getDesktopWindowFilters,
  requiresUnlockedWorkstation,
  resolvePreferredController,
} from '@/utils/controller';
import { computeResourcePaths } from '@/utils/resourcePath';
import { generateTaskPipelineOverride } from '@/utils/pipelineOverride';
import { buildPiEnvVars } from '@/utils/piEnv';
import { isTauri, isWindowsOS } from '@/utils/paths';
import {
  startGlobalCallbackListener,
  TaskResultWaitAbortedError,
  TaskResultWaitTimeoutError,
  waitForCtrlResult,
  waitForResResult,
  waitForTaskResult,
} from '@/components/connection/callbackCache';
import { maaService, type MaaCallbackDetails } from '@/services/maaService';
import { dailyWindowReserved, reserveDailyWindow } from '@/services/explorationService';
import { syncDisplayProfile } from '@/services/displayProfileService';
import { stopInstanceTasks, type RunCleanup } from '@/services/taskStopService';

export const STAR_VISIT_INSTANCE_ID = 'maapetit-star-visit';
export const STAR_VISIT_TASK_NAME = 'star_visit';
export const STAR_VISIT_ENTRY = 'MaaPetit_StarVisit';

/**
 * Python `visit_by_star_code` waits up to 90s for arrival after opening the panel
 * and pasting. Keep the outer wait slightly higher so Python's own timeout message
 * surfaces first while still bounding hung runs.
 */
const STAR_VISIT_TASK_TIMEOUT_MS = 135_000;

export type StarVisitPhase =
  | 'idle'
  | 'connecting'
  | 'submitting'
  | 'waiting_response'
  | 'stopping';

export type StarVisitUnavailableReason =
  | 'desktop_only'
  | 'platform_unsupported'
  | 'missing_resources'
  | 'other_task_running'
  | 'visit_in_progress';

export type StarVisitAvailability =
  | { available: true }
  | { available: false; reason: StarVisitUnavailableReason };

export interface StarVisitState {
  phase: StarVisitPhase;
  targetCode: string | null;
  targetLabel: string | null;
  statusMessage: string;
  lastError: string;
}

const INITIAL_STATE: StarVisitState = {
  phase: 'idle',
  targetCode: null,
  targetLabel: null,
  statusMessage: '',
  lastError: '',
};

export const useStarVisitStore = create<StarVisitState>(() => ({ ...INITIAL_STATE }));

let pending: Promise<boolean> | null = null;
let cancellation: AbortController | null = null;

/**
 * Match `src/maapetit/agent/star_visit.py::normalize_code` strictly:
 * NFKC-normalize, trim, require exact 8 ASCII alphanumeric chars with at least one letter.
 * Never silently truncate longer strings or accept all-digit UIDs.
 */
export function normalizeVisitStarCode(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.normalize('NFKC').trim();
  if (!/^[A-Za-z0-9]{8}$/.test(trimmed) || /^\d+$/.test(trimmed)) return '';
  return trimmed.toUpperCase();
}

/** Resolve a controller compatible with the `star_visit` task definition. */
export function resolveStarVisitController(
  projectInterface: ProjectInterface | null | undefined,
  preferredName?: string,
): ControllerItem | undefined {
  if (!projectInterface) return undefined;
  const taskDef = projectInterface.task.find((task) => task.name === STAR_VISIT_TASK_NAME);
  if (!taskDef) return undefined;
  const compatible = projectInterface.controller.filter((ctrl) =>
    isControllerAllowed(taskDef, ctrl.name, 'allow'),
  );
  if (compatible.length === 0) return undefined;
  return resolvePreferredController(compatible, preferredName) ?? compatible[0];
}

export interface StarVisitAvailabilityInput {
  isDesktopRuntime: boolean;
  backendOS: string | null;
  projectInterface: ProjectInterface | null;
  preferredControllerName?: string;
  hasRunningInstance: boolean;
  visitPhase: StarVisitPhase;
}

export function getStarVisitAvailability(
  input: StarVisitAvailabilityInput,
): StarVisitAvailability {
  if (!input.isDesktopRuntime) {
    return { available: false, reason: 'desktop_only' };
  }
  if (input.backendOS && !isWindowsOS(input.backendOS)) {
    return { available: false, reason: 'platform_unsupported' };
  }
  if (!input.projectInterface) {
    return { available: false, reason: 'missing_resources' };
  }
  const controller = resolveStarVisitController(
    input.projectInterface,
    input.preferredControllerName,
  );
  if (!controller || !input.projectInterface.resource[0]) {
    return { available: false, reason: 'platform_unsupported' };
  }
  if (input.visitPhase !== 'idle') {
    return { available: false, reason: 'visit_in_progress' };
  }
  if (input.hasRunningInstance) {
    return { available: false, reason: 'other_task_running' };
  }
  return { available: true };
}

export function getStarVisitUnavailableHintKey(reason: StarVisitUnavailableReason): string {
  switch (reason) {
    case 'desktop_only':
      return 'aggregator.starVisit.unavailableDesktopOnly';
    case 'platform_unsupported':
      return 'aggregator.starVisit.unavailablePlatform';
    case 'missing_resources':
      return 'aggregator.starVisit.unavailableResources';
    case 'other_task_running':
      return 'aggregator.starVisit.unavailableTaskRunning';
    case 'visit_in_progress':
      return 'aggregator.starVisit.unavailableBusy';
  }
}

export function starVisitBusy(): boolean {
  return pending !== null || useStarVisitStore.getState().phase !== 'idle';
}

export function clearStarVisitError(): void {
  if (useStarVisitStore.getState().lastError) {
    useStarVisitStore.setState({ lastError: '' });
  }
}

export function stopStarVisit(): void {
  if (!pending && useStarVisitStore.getState().phase === 'idle') return;
  useStarVisitStore.setState({
    phase: 'stopping',
    statusMessage: i18n.t('aggregator.starVisit.statusStopping'),
  });
  cancellation?.abort();
}

export function extractStarVisitFocusText(
  message: string,
  details: MaaCallbackDetails & Record<string, unknown>,
): string {
  const focus = details.focus as Record<string, FocusTemplate> | undefined;
  const entry = focus?.[message];
  if (!entry) return '';
  if (typeof entry === 'string') return entry.trim();
  return typeof entry.content === 'string' ? entry.content.trim() : '';
}

export type StarVisitLogKind = 'waiting_response' | 'success' | 'progress' | 'failure';

function isWaitingResponseLog(text: string): boolean {
  return text.includes('请求已发出') || text.includes('等待对方回应');
}

function isSuccessLog(text: string): boolean {
  return text.includes('已识别到达动画') || text.includes('已连续识别到回家入口');
}

function isTransientProgressLog(text: string): boolean {
  return (
    text.includes('任务暂停')
    || text.includes('任务继续')
    || text.includes('正在切回游戏继续运行')
  );
}

/**
 * Distinguish non-error progress/success focus logs from actual failure/timeout
 * messages so progress notices are never surfaced as error alerts.
 */
export function classifyStarVisitFocusLog(text: string): StarVisitLogKind {
  if (isWaitingResponseLog(text)) return 'waiting_response';
  if (isSuccessLog(text)) return 'success';
  if (isTransientProgressLog(text)) return 'progress';
  return 'failure';
}

export function startOneClickStarVisit(
  rawStarCode: string,
  targetLabel?: string,
): Promise<boolean> {
  if (pending) {
    toast.info(i18n.t('aggregator.starVisit.unavailableBusy'));
    return Promise.resolve(false);
  }
  const code = normalizeVisitStarCode(rawStarCode);
  if (!code) {
    const message = i18n.t('aggregator.starVisit.invalidCode');
    useStarVisitStore.setState({ lastError: message });
    toast.error(message);
    return Promise.resolve(false);
  }

  const label = targetLabel?.trim() || code;
  const abort = new AbortController();
  cancellation = abort;
  useStarVisitStore.setState({
    phase: 'connecting',
    targetCode: code,
    targetLabel: label,
    statusMessage: i18n.t('aggregator.starVisit.statusConnecting'),
    lastError: '',
  });

  const promise = runOneClickStarVisit(code, label, abort.signal).finally(() => {
    pending = null;
    cancellation = null;
    useStarVisitStore.setState((prev) => ({
      phase: 'idle',
      targetCode: null,
      targetLabel: null,
      statusMessage: '',
      lastError: prev.lastError,
    }));
  });
  pending = promise;
  return promise;
}

async function runOneClickStarVisit(
  code: string,
  targetLabel: string,
  signal: AbortSignal,
): Promise<boolean> {
  let releaseExploration: (() => void) | undefined;
  let releaseWindowHold: (() => Promise<void>) | undefined;
  let unlistenCallback: (() => void) | undefined;
  let created = false;
  let runId: string | undefined;
  let cleanup: RunCleanup = 'preparationFailed';
  let submittedTaskId: number | null = null;
  let lastFailureMessage = '';

  const checkAborted = () => {
    if (signal.aborted) {
      throw new TaskResultWaitAbortedError();
    }
  };

  try {
    const state = useAppStore.getState();
    const activeInstance = state.instances.find((item) => item.id === state.activeInstanceId);
    const preferredName = state.activeInstanceId
      ? state.selectedController[state.activeInstanceId]
      : undefined;

    const availability = getStarVisitAvailability({
      isDesktopRuntime: isTauri(),
      backendOS: state.backendOS,
      projectInterface: state.projectInterface,
      preferredControllerName: preferredName || activeInstance?.controllerName,
      hasRunningInstance: state.instances.some((inst) => inst.isRunning),
      visitPhase: 'idle',
    });
    if (!availability.available) {
      throw new Error(i18n.t(getStarVisitUnavailableHintKey(availability.reason)));
    }
    if (dailyWindowReserved()) {
      throw new Error(i18n.t('aggregator.starVisit.unavailableTaskRunning'));
    }

    const pi = state.projectInterface!;
    const controller = resolveStarVisitController(
      pi,
      preferredName || activeInstance?.controllerName,
    );
    const resource = pi.resource[0];
    if (!controller || !resource) {
      throw new Error(i18n.t('aggregator.starVisit.unavailablePlatform'));
    }

    if (requiresUnlockedWorkstation(controller.type) && await maaService.isWorkstationLocked()) {
      throw new Error(i18n.t('taskList.autoConnect.workstationLocked'));
    }

    checkAborted();
    releaseExploration = await reserveDailyWindow();
    checkAborted();

    const backend = await maaService.getAllStates();
    if (!backend) {
      throw new Error(i18n.t('aggregator.starVisit.backendUnavailable'));
    }
    if (Object.values(backend.instances).some((inst) => inst.isRunning)) {
      throw new Error(i18n.t('aggregator.starVisit.unavailableTaskRunning'));
    }

    if (!state.maaInitialized) {
      await maaService.init();
    }
    await startGlobalCallbackListener();
    checkAborted();

    await maaService.createInstance(STAR_VISIT_INSTANCE_ID);
    created = true;
    releaseWindowHold = await maaService.holdWindow(STAR_VISIT_INSTANCE_ID).catch(() => undefined);
    checkAborted();

    const connection = await connectPreferredController(controller, activeInstance?.savedDevice, {
      mode: state.hdrCaptureMode,
      brightness: state.hdrBrightness,
    });
    if (!connection) {
      const filters = getDesktopWindowFilters(controller);
      const hintKey = await maaService
        .diagnoseWin32WindowSearch(filters.classRegex, filters.titleRegex)
        .catch(() => '');
      const message =
        hintKey && hintKey !== 'controller.noWindowsHint'
          ? i18n.t(hintKey)
          : i18n.t('aggregator.starVisit.gameNotConnected');
      throw new Error(message);
    }
    checkAborted();

    runId = await maaService.beginManual(STAR_VISIT_INSTANCE_ID);
    const ctrlId = await maaService.connectController(STAR_VISIT_INSTANCE_ID, connection.config, runId);
    state.registerCtrlIdName(
      STAR_VISIT_INSTANCE_ID,
      ctrlId,
      connection.deviceName,
      connection.targetType,
    );
    if (await waitForCtrlResult(ctrlId) !== 'succeeded') {
      throw new Error(i18n.t('aggregator.starVisit.connectFailed'));
    }
    await syncDisplayProfile(STAR_VISIT_INSTANCE_ID);
    checkAborted();

    const resourcePaths = computeResourcePaths(resource, controller, state.basePath);
    const resIds = await maaService.loadResource(STAR_VISIT_INSTANCE_ID, resourcePaths, runId);
    const loaded = await Promise.all(resIds.map((id) => waitForResResult(id, 60_000)));
    if (!resIds.length || loaded.some((res) => res !== 'succeeded')) {
      throw new Error(i18n.t('aggregator.starVisit.resourceFailed'));
    }
    checkAborted();

    // Capture live progress & rejection messages emitted by `visit_by_star_code(runtime, star_code)`.
    unlistenCallback = await maaService.onCallback((message, details, sourceInstanceId) => {
      const matchesInstance =
        sourceInstanceId === STAR_VISIT_INSTANCE_ID
        || (submittedTaskId !== null && details.task_id === submittedTaskId);
      if (!matchesInstance) return;
      const focusText = extractStarVisitFocusText(
        message,
        details as MaaCallbackDetails & Record<string, unknown>,
      );
      if (!focusText) return;
      const logKind = classifyStarVisitFocusLog(focusText);
      if (logKind === 'failure') {
        lastFailureMessage = focusText;
      }
      if (signal.aborted) return;
      if (logKind === 'waiting_response') {
        useStarVisitStore.setState({
          phase: 'waiting_response',
          statusMessage: focusText,
        });
      } else {
        useStarVisitStore.setState({ statusMessage: focusText });
      }
    });

    const tempTask: SelectedTask = {
      id: STAR_VISIT_INSTANCE_ID,
      taskName: STAR_VISIT_TASK_NAME,
      enabled: true,
      expanded: false,
      optionValues: {
        StarVisit_Code: {
          type: 'input',
          values: { star_code: code },
        },
      },
    };
    const pipelineOverride = generateTaskPipelineOverride(
      tempTask,
      pi,
      controller.name,
      resource.name,
      state.globalOptionValues,
    );
    const envs = buildPiEnvVars({
      projectInterface: pi,
      controllerName: controller.name,
      resourceName: resource.name,
      language: state.language,
      maaVersion: state.maaVersion,
      translations: state.interfaceTranslations[getInterfaceLangKey(state.language)],
    });

    const taskLabel = i18n.t('aggregator.starVisit.taskName');
    useStarVisitStore.setState({
      phase: 'submitting',
      statusMessage: i18n.t('aggregator.starVisit.statusSubmitting'),
    });

    const ids = await maaService.startTasks(
      STAR_VISIT_INSTANCE_ID,
      [
        {
          entry: STAR_VISIT_ENTRY,
          task_name: STAR_VISIT_TASK_NAME,
          selected_task_id: STAR_VISIT_INSTANCE_ID,
          pipeline_override: pipelineOverride,
        },
      ],
      normalizeAgentConfigs(pi.agent),
      state.basePath,
      state.tcpCompatMode,
      envs,
      { name: controller.name, type: controller.type },
      [code],
      runId,
    );
    cleanup = 'stop';
    ids.forEach((id) => state.registerTaskIdName(id, taskLabel));
    if (ids.length !== 1) {
      throw new Error(i18n.t('aggregator.starVisit.submitFailed'));
    }
    submittedTaskId = ids[0];

    const outcome = await waitForTaskResult(submittedTaskId, {
      signal,
      timeoutMs: STAR_VISIT_TASK_TIMEOUT_MS,
    });
    cleanup = 'collect';
    checkAborted();

    if (outcome !== 'succeeded') {
      throw new Error(lastFailureMessage || i18n.t('aggregator.starVisit.failedFallback'));
    }

    toast.success(i18n.t('aggregator.starVisit.succeeded', { target: targetLabel }));
    return true;
  } catch (error) {
    if (signal.aborted || error instanceof TaskResultWaitAbortedError) {
      toast.info(i18n.t('aggregator.starVisit.cancelled'));
      return false;
    }
    const message =
      error instanceof TaskResultWaitTimeoutError
        ? lastFailureMessage || i18n.t('aggregator.starVisit.timeout')
        : String(error instanceof Error ? error.message : error);
    useStarVisitStore.setState({ lastError: message });
    toast.error(message);
    return false;
  } finally {
    try {
      unlistenCallback?.();
    } catch {
      // ignore unlisten failure
    }
    try {
      if (runId) {
        await stopInstanceTasks(STAR_VISIT_INSTANCE_ID, runId,
        cleanup === 'preparationFailed' && signal.aborted ? 'preparationCancelled' : cleanup);
      }
    } catch {
      // ignore cleanup error
    }
    try {
      await releaseWindowHold?.();
    } catch {
      // ignore release failure
    }
    try {
      if (created) {
        await maaService.destroyInstance(STAR_VISIT_INSTANCE_ID);
      }
    } catch {
      // ignore destroy error
    }
    releaseExploration?.();
  }
}
