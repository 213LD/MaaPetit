import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  CheckSquare,
  Square,
  ChevronsUpDown,
  ChevronsDownUp,
  Plus,
  Play,
  StopCircle,
  Loader2,
} from 'lucide-react';
import { flushSaveConfigAsync, useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import {
  isBackgroundModeEnabled,
  isControllerAllowed,
  isResourceAllowed,
  isTaskBackgroundAllowed,
  isTaskCompatible,
} from '@/stores/helpers';
import { maaService } from '@/services/maaService';
import { configRevision } from '@/services/configService';
import { beginTaskStart, registerSubmittedTaskNames } from '@/services/taskRuntimeSync';
import { syncDisplayProfile } from '@/services/displayProfileService';
import { buildTaskOptionSummary } from '@/services/telemetryService';
import { collectPasswordPlaintextsFromRunnableTasks } from '@/utils/passwordOptionValues';
import { findLockedRunBlocker } from '@/utils/lockedSecrets';
import clsx from 'clsx';
import {
  loggers,
  generateTaskPipelineOverride,
  computeResourcePaths,
  requiresUnlockedWorkstation,
} from '@/utils';
import {
  isResourceDirty,
  verifyAndFinalizeResourceLoad,
} from '@/utils/resourceLoadGuard';
import { getMxuSpecialTask } from '@/types/specialTasks';
import {
  isPretaskName,
  getPretaskItem,
  buildPretaskArgs,
  buildPretaskDef,
  resolveCompatTaskDef,
} from '@/types/pretasks';
import type { TaskConfig, ControllerConfig } from '@/types/maa';
import { useIsMobile } from '@/hooks/useIsMobile';
import { normalizeAgentConfigs } from '@/types/interface';
import {
  buildDesktopWindowControllerConfig,
  discoverLinuxControllerConfig,
  getDesktopWindowFilters,
  findMatchingAdbDevice,
  isDesktopWindowControllerType,
} from '@/utils/controller';
import { SchedulePanel, ScheduleQuickPopover } from './SchedulePanel';
import type { Instance, TaskItem, PretaskItem } from '@/types/interface';
import { resolveI18nText } from '@/services/contentResolver';
import { getInterfaceLangKey } from '@/i18n';
import { PermissionModal } from './toolbar/PermissionModal';
import { PreflightDialog } from './PreflightDialog';
import { preflightIssues, type PreflightIssue } from '@/utils/preflight';
import { ScheduleButton } from './toolbar/ScheduleButton';
import { MinimapToolbarButtons } from './MinimapToolbarButtons';
import {
  startGlobalCallbackListener,
  waitForResResult,
} from '@/components/connection/callbackCache';


import { stopInstanceTasks } from '@/services/taskStopService';
import { runRemoteStartFlow } from '@/services/remoteStartFlow';
import {
  taskStartService,
  type TaskStartOptions,
  type TaskStartOutcome,
  type TaskStartRequestOutcome,
  type AutoConnectPhase,
} from '@/services/taskStartService';
import { reserveDailyWindow } from '@/services/explorationService';
import { starVisitBusy, stopStarVisit, useStarVisitStore } from '@/services/starVisitService';
import { isTaskSelectedForRun, filterTasksForRun } from '@/utils/taskRunFilter';
import { isTaskAvailable } from '@/utils/developerTasks';
import { isTauri } from '@/utils/paths';
import { onStateChanged } from '@/services/wsService';
import { buildPiEnvVars } from '@/utils/piEnv';
import {
  formatCheckboxCountViolation,
  validateInstanceCheckboxCounts,
} from '@/utils/checkboxOptionValidation';
import {
  formatInputOptionViolation,
  validateInstanceInputOptions,
} from '@/utils/inputOptionValidation';

const log = loggers.task;
const PRE_ACTION_CANCELLED_ERROR = 'MXU_PRE_ACTION_CANCELLED';

interface ToolbarProps {
  showAddPanel: boolean;
  onToggleAddPanel: () => void;
  className?: string;
  /** Optional portal destination for rendering the bar while keeping one persistent host mounted. */
  portalTarget?: HTMLElement | null;
  /** When true and portalTarget is null, hides the bar while keeping services, hotkeys and modals live. */
  headless?: boolean;
  /** Desktop redesigned layout hides collapse-all (options live in the right detail pane). */
  hideCollapseAll?: boolean;
  /** Desktop Artideck 64px page-header action cluster (Schedule + Start/Stop only). */
  desktopHeaderMode?: boolean;
}

/**
 * 启动任务的三种结果：成功提交、失败、被用户取消（前置动作取消等）。
 * 定时触发依赖它区分「真失败」与「用户中断」——后者不应发送失败通知。
 */
type StartOutcome = TaskStartOutcome;

/** Compute the earliest upcoming HH:MM trigger across enabled schedule policies using local weekday & time. */
export function computeNextScheduleLabel(
  policies: Array<{ enabled: boolean; weekdays: number[]; times?: string[] }> | undefined,
  now: Date = new Date(),
): string | null {
  if (!policies || policies.length === 0) return null;
  let bestTimeMs = Number.POSITIVE_INFINITY;
  let bestLabel: string | null = null;
  const nowMs = now.getTime();

  for (const policy of policies) {
    if (!policy.enabled || !policy.weekdays?.length || !policy.times?.length) continue;
    for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
      const candidateDay = (now.getDay() + dayOffset) % 7;
      if (!policy.weekdays.includes(candidateDay)) continue;
      for (const rawTime of policy.times) {
        const match = /^(\d{1,2}):(\d{2})$/.exec(rawTime.trim());
        if (!match) continue;
        const hours = Number(match[1]);
        const minutes = Number(match[2]);
        if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) continue;
        const candidate = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + dayOffset,
          hours,
          minutes,
          0,
          0,
        );
        const ms = candidate.getTime();
        if (ms > nowMs && ms < bestTimeMs) {
          bestTimeMs = ms;
          bestLabel = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
        }
      }
    }
  }

  return bestLabel;
}

export function Toolbar({
  showAddPanel,
  onToggleAddPanel,
  className,
  portalTarget,
  headless = false,
  hideCollapseAll = false,
  desktopHeaderMode = false,
}: ToolbarProps) {
  const { t } = useTranslation();
  const {
    instance,
    otherInstanceRunning,
    selectAllTasks,
    collapseAllTasks,
    updateInstance,
    projectInterface,
    basePath,
    instanceConnectionStatus,
    instanceResourceLoaded,
    setInstanceTaskStatus,
    setInstanceConnectionStatus,
    setInstanceResourceLoaded,
    selectedController,
    selectedResource,
    // 定时执行状态
    scheduleExecutions,
    clearScheduleExecution,
    // 回调 ID 映射
    registerCtrlIdName,
    registerResIdName,
    registerResBatch,
    registerEntryTaskName,
    // 日志
    addLog,
    // 添加任务面板
    setShowAddTaskPanel,
    // 国际化
    interfaceTranslations,
    language,
    // 调试设置
    tcpCompatMode,
    devMode,
    // MaaFramework 版本
    maaVersion,
    globalOptionValues,
  } = useAppStore(
    useShallow((state) => ({
      // 直接派生当前实例（而非渲染时调用 getActiveInstance），保证实例切换或内容变化时重新渲染
      instance: state.instances.find((i) => i.id === state.activeInstanceId) || null,
      // 单流运行互斥（第八章规格 #6）：任一其他自动流运行中时，空闲流禁用「开始任务」
      otherInstanceRunning: state.instances.some(
        (i) => i.id !== state.activeInstanceId && i.isRunning,
      ),
      selectAllTasks: state.selectAllTasks,
      collapseAllTasks: state.collapseAllTasks,
      updateInstance: state.updateInstance,
      projectInterface: state.projectInterface,
      basePath: state.basePath,
      instanceConnectionStatus: state.instanceConnectionStatus,
      instanceResourceLoaded: state.instanceResourceLoaded,
      setInstanceTaskStatus: state.setInstanceTaskStatus,
      setInstanceConnectionStatus: state.setInstanceConnectionStatus,
      setInstanceResourceLoaded: state.setInstanceResourceLoaded,
      selectedController: state.selectedController,
      selectedResource: state.selectedResource,
      scheduleExecutions: state.scheduleExecutions,
      clearScheduleExecution: state.clearScheduleExecution,
      registerCtrlIdName: state.registerCtrlIdName,
      registerResIdName: state.registerResIdName,
      registerResBatch: state.registerResBatch,
      registerEntryTaskName: state.registerEntryTaskName,
      addLog: state.addLog,
      setShowAddTaskPanel: state.setShowAddTaskPanel,
      interfaceTranslations: state.interfaceTranslations,
      language: state.language,
      tcpCompatMode: state.tcpCompatMode,
      devMode: state.devMode,
      maaVersion: state.maaVersion,
      globalOptionValues: state.globalOptionValues,
    })),
  );

  const isStarVisitRunning = useStarVisitStore((s) => s.phase !== 'idle');

  const [isStarting, setIsStarting] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [showSchedulePanel, setShowSchedulePanel] = useState(false);
  const [showSchedulePopover, setShowSchedulePopover] = useState(false);
  const isMobile = useIsMobile();
  const prevIsMobileRef = useRef(isMobile);
  const closeSchedulePopover = useCallback(() => {
    setShowSchedulePopover(false);
  }, []);

  useEffect(() => {
    if (prevIsMobileRef.current === isMobile) return;
    prevIsMobileRef.current = isMobile;
    setShowSchedulePopover(false);
  }, [isMobile]);
  const scheduleAnchorRef = useRef<HTMLDivElement>(null);
  const [editingSchedulePolicyId, setEditingSchedulePolicyId] = useState<string | 'new' | null>(null);

  // 自动连接状态
  const [autoConnectPhase, setAutoConnectPhase] = useState<AutoConnectPhase>('idle');
  const [autoConnectError, setAutoConnectError] = useState<string | null>(null);

  // 权限提示弹窗状态
  const [showPermissionModal, setShowPermissionModal] = useState(false);
  const [preflight, setPreflight] = useState<PreflightIssue[] | null>(null);
  const [isRestartingAsAdmin, setIsRestartingAsAdmin] = useState(false);
  const [preActionControlledInstanceId, setPreActionControlledInstanceId] = useState<string | null>(
    null,
  );
  const preActionControlledInstanceIdRef = useRef<string | null>(null);
  const preActionStopRequestedRef = useRef(false);
  const lastStartCancelledRef = useRef(false);
  const startingRef = useRef(false);

  const tasks = (instance?.selectedTasks || []).filter((task) =>
    isTaskAvailable(projectInterface?.task.find((def) => def.name === task.taskName), devMode),
  );
  const anyExpanded = tasks.some((t) => t.expanded);

  // 获取当前语言的翻译
  const langKey = getInterfaceLangKey(language);
  const translations = interfaceTranslations[langKey];

  const instanceId = instance?.id || '';
  const isPreActionControlledInstance =
    Boolean(instanceId) && preActionControlledInstanceId === instanceId;
  const isStartStopRunning = Boolean(instance?.isRunning) || isPreActionControlledInstance;

  // 检查是否有保存的设备和资源配置（用于权限检查等）
  const currentControllerName =
    selectedController[instanceId] ||
    instance?.controllerName ||
    projectInterface?.controller[0]?.name;
  const currentResourceName =
    selectedResource[instanceId] || instance?.resourceName || projectInterface?.resource[0]?.name;
  const currentController = projectInterface?.controller.find(
    (c) => c.name === currentControllerName,
  );

  // 全选状态仅考虑兼容当前控制器/资源及运行模式的任务
  const isBackgroundMode = isBackgroundModeEnabled(globalOptionValues, projectInterface);
  const allEnabled = useMemo(() => {
    if (tasks.length === 0) return false;
    const compatibleTasks = tasks.filter((t) => {
      const taskDef = projectInterface?.task.find((td) => td.name === t.taskName);
      return (
        isTaskCompatible(taskDef, currentControllerName, currentResourceName) &&
        isTaskBackgroundAllowed(t.taskName, isBackgroundMode)
      );
    });
    return compatibleTasks.length > 0 && compatibleTasks.every((t) => t.enabled);
  }, [tasks, projectInterface, currentControllerName, currentResourceName, isBackgroundMode]);

  // 只要有启用的任务就可以运行（连接和资源加载会在 startTasksForInstance 中自动处理）
  const canRun = tasks.some(isTaskSelectedForRun);

  const handleSelectAll = () => {
    if (!instance) return;
    selectAllTasks(instance.id, !allEnabled);
  };

  const handleCollapseAll = () => {
    if (!instance) return;
    collapseAllTasks(instance.id, !anyExpanded);
  };

  /**
   * 初始化 MaaFramework
   */
  const ensureMaaInitialized = async () => {
    try {
      await maaService.getVersion();
      return true;
    } catch {
      await maaService.init();
      return true;
    }
  };

  const beginPreActionControl = useCallback(async (targetInstanceId: string) => {
    preActionControlledInstanceIdRef.current = targetInstanceId;
    preActionStopRequestedRef.current = false;
    setPreActionControlledInstanceId(targetInstanceId);
  }, []);

  const endPreActionControl = useCallback(async (targetInstanceId: string) => {
    if (preActionControlledInstanceIdRef.current === targetInstanceId) {
      preActionControlledInstanceIdRef.current = null;
      preActionStopRequestedRef.current = false;
      setPreActionControlledInstanceId((current) =>
        current === targetInstanceId ? null : current,
      );
    }
  }, []);

  const throwIfPreActionStopped = useCallback((targetInstanceId: string) => {
    if (
      preActionControlledInstanceIdRef.current === targetInstanceId &&
      preActionStopRequestedRef.current
    ) {
      throw new Error(PRE_ACTION_CANCELLED_ERROR);
    }
  }, []);

  const waitWithStopCheck = useCallback(
    async (totalMs: number, targetInstanceId: string) => {
      const intervalMs = 100;
      let elapsed = 0;
      while (elapsed < totalMs) {
        throwIfPreActionStopped(targetInstanceId);
        const sleepMs = Math.min(intervalMs, totalMs - elapsed);
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
        elapsed += sleepMs;
      }
      throwIfPreActionStopped(targetInstanceId);
    },
    [throwIfPreActionStopped],
  );

  /**
   * 统一任务启动入口 - 供手动启动、定时启动、快捷键启动等场景复用
   * @param targetInstance 目标实例
   * @param options 启动选项
   * @returns 是否成功启动
   */
  const startTasksForInstance = useCallback(
    async (targetInstance: Instance, options?: TaskStartOptions): Promise<StartOutcome> => {
      const { onPhaseChange, startFromTaskId, singleTaskId } = options || {};
      const targetId = targetInstance.id;
      const targetTasks = targetInstance.selectedTasks || [];
      lastStartCancelledRef.current = false;

      const failStart = (reason: string): StartOutcome => {
        const message = `${t('taskList.autoConnect.startFailed')}: ${reason}`;
        log.warn(`实例 ${targetInstance.name}: ${message}`);
        addLog(targetId, { type: 'error', message });
        onPhaseChange?.('idle');
        return 'failed';
      };


      // UID is confirmed inside the game task before consulting period state.
      const candidates = filterTasksForRun(targetTasks, { startFromTaskId, singleTaskId });
      const currentDevMode = useAppStore.getState().devMode;
      const tasksToRun = candidates.filter(
        (task) => isTaskAvailable(projectInterface?.task.find((def) => def.name === task.taskName), currentDevMode),
      );
      if (tasksToRun.length === 0) {
        if (singleTaskId || startFromTaskId) return failStart(t('taskList.autoConnect.taskNotFound'));
        return failStart(t('dashboard.noEnabledTasks'));
      }

      // 检查是否正在运行（含单自动流互斥：任一其他自动流正在运行或执行前置动作时禁止并发启动）
      if (targetInstance.isRunning || preActionControlledInstanceIdRef.current === targetId) {
        return failStart(t('taskList.autoConnect.alreadyRunning'));
      }
      const otherBusy =
        useAppStore.getState().instances.some((item) => item.id !== targetId && item.isRunning) ||
        starVisitBusy() ||
        (preActionControlledInstanceIdRef.current !== null &&
          preActionControlledInstanceIdRef.current !== targetId);
      if (otherBusy) {
        return failStart(t('taskList.autoConnect.alreadyRunning'));
      }

      // 获取控制器和资源配置
      const controllerName = selectedController[targetId] || projectInterface?.controller[0]?.name;
      const resourceName = selectedResource[targetId] || projectInterface?.resource[0]?.name;

      // 过滤掉不兼容当前控制器/资源或当前运行模式的任务
      const backgroundMode = isBackgroundModeEnabled(
        useAppStore.getState().globalOptionValues,
        projectInterface,
      );
      const compatibleTasks = tasksToRun.filter((t) => {
        const taskDef = resolveCompatTaskDef(projectInterface, t.taskName);
        return (
          isTaskCompatible(taskDef, controllerName, resourceName) &&
          isTaskBackgroundAllowed(t.taskName, backgroundMode)
        );
      });

      // 如果有任务因不兼容被跳过，记录警告
      const compatibleTaskIds = new Set(compatibleTasks.map((t) => t.id));
      const skippedTasks = tasksToRun.filter((t) => !compatibleTaskIds.has(t.id));
      if (skippedTasks.length > 0) {
        log.warn(
          `实例 ${targetInstance.name}: ${t('taskList.tasksSkippedDueToIncompatibility', { count: skippedTasks.length })}`,
        );
        // 向用户显示跳过任务的警告
        addLog(targetId, {
          type: 'warning',
          message: t('taskList.tasksSkippedDueToIncompatibility', { count: skippedTasks.length }),
        });
        skippedTasks.forEach((task) => {
          const taskDef = resolveCompatTaskDef(projectInterface, task.taskName);
          const taskLabel = taskDef?.label
            ? resolveI18nText(taskDef.label, translations)
            : task.taskName;

          // 检查是控制器不兼容、资源不兼容还是后台模式不支持
          const isControllerIncompatible = !isControllerAllowed(taskDef, controllerName, 'allow');

          const isResourceIncompatible = !isResourceAllowed(taskDef, resourceName, 'allow');

          const isBackgroundIncompatible = !isTaskBackgroundAllowed(task.taskName, backgroundMode);

          if (isControllerIncompatible) {
            log.warn(`  - ${t('taskList.taskSkippedController', { taskName: taskLabel })}`);
          }
          if (isResourceIncompatible) {
            log.warn(`  - ${t('taskList.taskSkippedResource', { taskName: taskLabel })}`);
          }
          if (isBackgroundIncompatible) {
            const msg = t('taskRuntime.foregroundSkippedLog', { taskName: taskLabel });
            log.warn(`  - ${msg}`);
            addLog(targetId, { type: 'warning', message: msg });
          }
        });
      }

      // 如果所有启用的任务都被过滤掉了，则无法启动
      if (compatibleTasks.length === 0) {
        return failStart(t('taskList.noCompatibleTasks'));
      }

      const checkboxViolations = validateInstanceCheckboxCounts(
        compatibleTasks,
        projectInterface,
        controllerName,
        resourceName,
        useAppStore.getState().globalOptionValues,
      );
      if (checkboxViolations.length > 0) {
        for (const violation of checkboxViolations) {
          const message = formatCheckboxCountViolation(
            violation,
            compatibleTasks,
            projectInterface,
            translations,
            t,
          );
          log.warn(`实例 ${targetInstance.name}: ${message}`);
          addLog(targetId, { type: 'error', message });
        }
        return 'failed';
      }

      const lockedBlocker = findLockedRunBlocker(
        targetInstance,
        compatibleTasks,
        targetInstance.preActions ?? [],
        useAppStore.getState().lockedSecrets,
        projectInterface,
      );
      if (lockedBlocker) {
        return failStart(t('config.lockedRunBlocked', { label: lockedBlocker.label }));
      }

      const inputViolations = validateInstanceInputOptions(
        compatibleTasks,
        projectInterface,
        controllerName,
        resourceName,
        useAppStore.getState().globalOptionValues,
      );
      if (inputViolations.length > 0) {
        for (const violation of inputViolations) {
          const message = formatInputOptionViolation(
            violation,
            compatibleTasks,
            projectInterface,
            translations,
            t,
          );
          log.warn(`实例 ${targetInstance.name}: ${message}`);
          addLog(targetId, { type: 'error', message });
        }
        return 'failed';
      }

      const controller = projectInterface?.controller.find((c) => c.name === controllerName);
      const resource = projectInterface?.resource.find((r) => r.name === resourceName);
      const savedDevice = targetInstance.savedDevice;

      // 检查是否有保存的设备配置
      const hasSavedDevice = Boolean(
        savedDevice &&
        (savedDevice.adbDeviceName ||
          savedDevice.windowName ||
          savedDevice.wlrSocketPath ||
          savedDevice.playcoverAddress),
      );
      if (!controller) {
        return failStart(t('errors.controllerNotFound'));
      }

      // Portal permissions, custom controllers and MXU-only entries still need
      // interactive discovery or client-defined overrides.
      const useSavedPlan =
        (controller.type === 'Win32' ||
          (controller.type === 'Linux' && controller.linux?.pipewire_source === 'Gamescope')) &&
        compatibleTasks.every(task =>
          !getMxuSpecialTask(task.taskName) &&
          (!isPretaskName(task.taskName) || task.taskName === '__MXU_PRETASK__start_game'),
        );

      // 只有依赖 Windows 交互式桌面的实际控制器才受锁屏限制。
      // ADB、Linux 和 PlayCover 均可在锁屏时运行。
      if (
        !useSavedPlan && requiresUnlockedWorkstation(controller.type) &&
        (await maaService.isWorkstationLocked())
      ) {
        return failStart(t('taskList.autoConnect.workstationLocked'));
      }

      const canUseSavedDevice = hasSavedDevice && savedDevice;

      let isTargetConnected = instanceConnectionStatus[targetId] === 'Connected';
      const isTargetResourceLoaded = instanceResourceLoaded[targetId] || false;

      // 判断是否可以运行：已连接+资源已加载、有保存设备+资源、或有控制器+资源（自动搜索）
      const canStartTask =
        (isTargetConnected && isTargetResourceLoaded) ||
        (hasSavedDevice && resource) ||
        (controller && resource);

      if (!canStartTask) {
        return failStart(t('taskList.autoConnect.needConfig'));
      }

      // 若后端存在未确认释放的部分资源，在任何前置任务/前置程序启动前立即拦截
      if (isResourceDirty(targetId)) {
        return failStart(t('taskList.autoConnect.resourceFailed'));
      }

      let releaseExploration: (() => void) | undefined;
      let releaseWindowHold: (() => Promise<void>) | undefined;
      let markedConnecting = false;
      let runId: string | undefined;
      let endRenewal: (() => void) | undefined;
      let preparation: 'preparationFailed' | 'preparationCancelled' | 'submitted' = 'preparationFailed';

      const connectInteractive = async (runId: string): Promise<StartOutcome | undefined> => {
        let needsReconnect = false;
        let shouldDelayAfterAdbConnected = false;

        // v2.7.0: 连接 Controller 前执行 pretask（如游戏设置），先于前置程序运行，
        // 确保诸如注册表写入等操作在应用被前置程序启动之前完成。
        // pretask 以伪任务形式存在于任务列表中，此处从已启用的兼容任务中筛出。
        const enabledPretasks = compatibleTasks
          .filter((task) => isPretaskName(task.taskName))
          .map((task) => ({ task, item: getPretaskItem(projectInterface, task.taskName) }))
          .filter((p): p is { task: (typeof compatibleTasks)[0]; item: PretaskItem } => !!p.item);

        if (enabledPretasks.length > 0) {
          let requiredPretask = false;
          try {
            for (const { task, item } of enabledPretasks) {
              requiredPretask = item.required === true;
              const args = buildPretaskArgs(
                item,
                task.optionValues ?? {},
                projectInterface,
                controllerName,
                resourceName,
              );
              const displayName =
                resolveI18nText(item.label, translations) || item.name || item.exec;

              log.info(`实例 ${targetInstance.name}: 执行预任务:`, item.exec, args);
              addLog(targetId, {
                type: 'info',
                message: t('action.pretaskStarting', { name: displayName }),
              });

              throwIfPreActionStopped(targetId);
              const exitCode = await maaService.runPretask(
                targetId, runId, item.exec, args, basePath, item.cancel_on_stop,
              );
              throwIfPreActionStopped(targetId);

              if (exitCode !== 0) {
                log.warn(`实例 ${targetInstance.name}: 预任务退出码非零:`, exitCode);
                addLog(targetId, {
                  type: 'warning',
                  message: t('action.pretaskExitCode', { code: exitCode }),
                });
                if (requiredPretask) {
                  throw new Error(`${displayName}: ${t('action.pretaskExitCode', { code: exitCode })}`);
                }
              } else {
                addLog(targetId, {
                  type: 'success',
                  message: t('action.pretaskCompleted', { name: displayName }),
                });
              }
              if (item.entry) needsReconnect = true;
            }
          } catch (err) {
            if ((err instanceof Error ? err.message : String(err)) === PRE_ACTION_CANCELLED_ERROR) {
              // 取消由外层统一处理，finally 会清理前置控制状态
              throw err;
            }
            log.error(`实例 ${targetInstance.name}: 预任务执行失败:`, err);
            addLog(targetId, {
              type: 'error',
              message: t('action.pretaskFailed', { error: String(err) }),
            });
            if (requiredPretask) throw err;
          }
        }

        // 收集所有启用且有程序路径的前置程序，按列表顺序执行
        const allPreActions = (targetInstance.preActions ?? []).filter(
          (a) => a.enabled && a.program.trim(),
        );

        if (allPreActions.length > 0) {
          await flushSaveConfigAsync();

          try {
            for (const preAction of allPreActions) {
              const programPath = isTauri() ? preAction.program.trim() : 'registered:' + preAction.id;
              const processName = programPath.split(/[/\\]/).pop() || programPath;

              // 检查是否应跳过已运行的前置程序
              if (preAction.skipIfRunning) {
                if (await maaService.isProcessRunning(programPath)) {
                  log.info(`实例 ${targetInstance.name}: 前置程序已在运行，跳过执行:`, processName);
                  addLog(targetId, {
                    type: 'info',
                    message: t('action.preActionSkipped', { name: processName }),
                  });
                  continue;
                }
              }

              log.info(`实例 ${targetInstance.name}: 执行前置动作:`, programPath);
              addLog(targetId, {
                type: 'info',
                message: t('action.preActionStartingNamed', { name: processName }),
              });

              throwIfPreActionStopped(targetId);
              const exitCode = await maaService.runAction(
                targetId,
                runId,
                programPath,
                preAction.args,
                basePath,
                preAction.waitForExit ?? true,
                preAction.useCmd ?? false,
              );
              throwIfPreActionStopped(targetId);

              if (exitCode !== 0) {
                log.warn(`实例 ${targetInstance.name}: 前置动作退出码非零:`, exitCode);
                addLog(targetId, {
                  type: 'warning',
                  message: t('action.preActionExitCode', { code: exitCode }),
                });
              } else {
                addLog(targetId, {
                  type: 'success',
                  message: t('action.preActionCompletedNamed', { name: processName }),
                });
              }
            }

            // 所有前置程序执行完毕后，等待设备/窗口就绪再连接
            const shouldWaitAfterPreActions = !!controller;
            if (shouldWaitAfterPreActions && controller) {
              const controllerType = controller.type;
              const isWindowType = isDesktopWindowControllerType(controllerType);
              log.info(`实例 ${targetInstance.name}: 等待${isWindowType ? '窗口' : '设备'}就绪...`);
              if (isWindowType) {
                addLog(targetId, {
                  type: 'info',
                  message: savedDevice?.windowName
                    ? t('action.waitingForWindowNamed', { name: savedDevice.windowName })
                    : t('action.waitingForAnyWindow'),
                });
              } else {
                addLog(targetId, {
                  type: 'info',
                  message: savedDevice?.adbDeviceName
                    ? t('action.waitingForDeviceNamed', { name: savedDevice.adbDeviceName })
                    : t('action.waitingForAnyDevice'),
                });
              }
              let deviceFound = false;
              let attempts = 0;
              const maxAttempts = 300;

              while (!deviceFound && attempts < maxAttempts) {
                throwIfPreActionStopped(targetId);
                try {
                  if (controllerType === 'Adb') {
                    const devices = await maaService.findAdbDevices();
                    if (savedDevice?.adbDeviceName) {
                      deviceFound = !!findMatchingAdbDevice(devices, savedDevice);
                    } else {
                      deviceFound = devices.length > 0;
                    }
                  } else if (isDesktopWindowControllerType(controllerType)) {
                    const { classRegex, titleRegex } = getDesktopWindowFilters(controller);
                    const windows = await maaService.findWin32Windows(classRegex, titleRegex);
                    if (savedDevice?.windowName) {
                      deviceFound = windows.some((w) => w.window_name === savedDevice.windowName);
                    } else {
                      deviceFound = windows.length > 0;
                    }
                  } else if (controllerType === 'WlRoots') {
                    const sockets = await maaService.findWlrootsSockets();
                    if (savedDevice?.wlrSocketPath) {
                      deviceFound = sockets.includes(savedDevice.wlrSocketPath);
                    } else {
                      deviceFound = sockets.length > 0;
                    }
                  } else {
                    deviceFound = true;
                  }
                } catch (searchErr) {
                  log.warn(
                    `实例 ${targetInstance.name}: ${isWindowType ? '窗口' : '设备'}搜索出错:`,
                    searchErr,
                  );
                }

                if (!deviceFound) {
                  attempts++;
                  await waitWithStopCheck(1000, targetId);
                }
              }

              if (deviceFound) {
                log.info(`实例 ${targetInstance.name}: ${isWindowType ? '窗口' : '设备'}已就绪`);
                addLog(targetId, {
                  type: 'success',
                  message: isWindowType ? t('action.windowReady') : t('action.deviceReady'),
                });
                if (
                  !savedDevice?.windowName &&
                  !savedDevice?.adbDeviceName &&
                  !savedDevice?.wlrSocketPath &&
                  !savedDevice?.playcoverAddress
                ) {
                  try {
                    if (controllerType === 'Adb') {
                      const devices = await maaService.findAdbDevices();
                      if (devices.length > 0) {
                        addLog(targetId, {
                          type: 'info',
                          message: t('taskList.autoConnect.autoSelectedDevice', {
                            name: devices[0].name || devices[0].address,
                          }),
                        });
                      }
                    } else if (isDesktopWindowControllerType(controllerType)) {
                      const { classRegex, titleRegex } = getDesktopWindowFilters(controller);
                      const windows = await maaService.findWin32Windows(classRegex, titleRegex);
                      if (windows.length > 0) {
                        addLog(targetId, {
                          type: 'info',
                          message: t('taskList.autoConnect.autoSelectedWindow', {
                            name: windows[0].window_name || windows[0].class_name,
                          }),
                        });
                      }
                    } else if (controllerType === 'WlRoots') {
                      const sockets = await maaService.findWlrootsSockets();
                      if (sockets.length > 0) {
                        addLog(targetId, {
                          type: 'info',
                          message: t('taskList.autoConnect.autoSelectedDevice', {
                            name: sockets[0],
                          }),
                        });
                      }
                    }
                  } catch {
                    // 忽略二次搜索错误
                  }
                }

                needsReconnect = true;
                // 设备/窗口已就绪，先等待稳定再连接
                const settleSec = useAppStore.getState().preActionConnectDelaySec ?? 5;
                if (settleSec > 0) {
                  log.info(
                    `实例 ${targetInstance.name}: ${isWindowType ? '窗口' : '设备'}已就绪，等待 ${settleSec} 秒稳定后连接...`,
                  );
                  await waitWithStopCheck(settleSec * 1000, targetId);
                }
                // 连接成功后再等待，避免”连接前固定等待”导致时序不稳定
                shouldDelayAfterAdbConnected = true;
              } else {
                log.warn(`实例 ${targetInstance.name}: 等待${isWindowType ? '窗口' : '设备'}超时`);
                addLog(targetId, {
                  type: 'warning',
                  message: isWindowType
                    ? t('action.windowWaitTimeout')
                    : t('action.deviceWaitTimeout'),
                });
              }
            }
          } catch (err) {
            if ((err instanceof Error ? err.message : String(err)) === PRE_ACTION_CANCELLED_ERROR) {
              throw err;
            }
            log.error(`实例 ${targetInstance.name}: 前置动作执行失败:`, err);
            addLog(targetId, {
              type: 'error',
              message: t('action.preActionFailed', { error: String(err) }),
            });
          }
        }

        // 前置程序重启了应用，旧连接已失效，重置连接状态以强制重新连接
        if (needsReconnect && isTargetConnected) {
          log.info(`实例 ${targetInstance.name}: 前置程序已重启应用，重置连接状态以重新连接`);
          setInstanceConnectionStatus(targetId, 'Disconnected');
        }

        // 查询后端真实连接状态，纠正前端可能过时的缓存
        if (isTargetConnected && !needsReconnect) {
          const backendState = await maaService.getInstanceState(targetId);
          if (!backendState || backendState.connectionStatus !== 'Connected') {
            log.warn(
              `实例 ${targetInstance.name}: 后端${backendState ? '连接已断开' : '实例不存在'}，但前端缓存为已连接，强制重新连接`,
            );
            setInstanceConnectionStatus(targetId, 'Disconnected');
            isTargetConnected = false;
          }
        }

        // 如果未连接（或需要重连），尝试自动连接
        if (!isTargetConnected || needsReconnect) {
          const controllerType = controller?.type;

          await ensureMaaInitialized();
          await maaService.createInstance(targetId).catch((err) => {
            log.warn('创建实例失败（可能已存在）:', err);
          });
          setInstanceConnectionStatus(targetId, 'Connecting');
          markedConnecting = true;

          let config: ControllerConfig | null = null;
          let deviceName = '';
          let targetType: 'device' | 'window' = 'device';

          if (canUseSavedDevice && savedDevice && controllerType) {
            // 有保存的设备配置，地址优先匹配，兼容旧配置按名称匹配
            log.info(`实例 ${targetInstance.name}: 自动连接已保存的设备...`);
            onPhaseChange?.('searching');

            if (controllerType === 'Adb' && savedDevice.adbDeviceName) {
              const devices = await maaService.findAdbDevices();
              const matchedDevice = findMatchingAdbDevice(devices, savedDevice);
              if (!matchedDevice) {
                return failStart(
                  t('taskList.autoConnect.deviceNotFound', { name: savedDevice.adbDeviceName }),
                );
              }
              config = {
                type: 'Adb',
                adb_path: matchedDevice.adb_path,
                address: matchedDevice.address,
                screencap_methods: matchedDevice.screencap_methods,
                input_methods: matchedDevice.input_methods,
                config: matchedDevice.config,
                display_short_side: controller.display_short_side,
              };
              deviceName = matchedDevice.name || matchedDevice.address;
              targetType = 'device';
            } else if (isDesktopWindowControllerType(controllerType) && savedDevice.windowName) {
              const { classRegex, titleRegex } = getDesktopWindowFilters(controller);
              const windows = await maaService.findWin32Windows(classRegex, titleRegex);
              const matchedWindow =
                windows.find((w) => w.window_name === savedDevice.windowName) ??
                (windows.length === 1 ? windows[0] : undefined);
              if (!matchedWindow) {
                return failStart(
                  t('taskList.autoConnect.windowNotFound', { name: savedDevice.windowName }),
                );
              }
              const { hdrCaptureMode, hdrBrightness } = useAppStore.getState();
              config = buildDesktopWindowControllerConfig(controller, matchedWindow.handle, {
                mode: hdrCaptureMode,
                brightness: hdrBrightness,
              });
              deviceName = matchedWindow.window_name || matchedWindow.class_name;
              targetType = 'window';
            } else if (controllerType === 'WlRoots' && savedDevice.wlrSocketPath) {
              const sockets = await maaService.findWlrootsSockets();
              if (!sockets.includes(savedDevice.wlrSocketPath)) {
                return failStart(
                  t('taskList.autoConnect.deviceNotFound', { name: savedDevice.wlrSocketPath }),
                );
              }
              config = {
                type: 'WlRoots',
                wlr_socket_path: savedDevice.wlrSocketPath,
                use_win32_vk_code: controller.wlroots?.use_win32_vk_code ?? false,
              };
              deviceName = savedDevice.wlrSocketPath;
              targetType = 'device';
            } else if (controllerType === 'PlayCover' && savedDevice.playcoverAddress) {
              config = {
                type: 'PlayCover',
                address: savedDevice.playcoverAddress,
                display_short_side: controller.display_short_side,
              };
              deviceName = savedDevice.playcoverAddress;
              targetType = 'device';
            } else if (controllerType === 'Linux') {
              const found = await discoverLinuxControllerConfig(controller, savedDevice, {
                portal: t('controller.portal'),
                linux: t('controller.linux'),
              });
              if (!found) {
                return failStart(t('taskList.autoConnect.noDeviceFound'));
              }
              config = found.config;
              deviceName = found.deviceName;
              targetType = 'device';
            }
          } else if (controllerType) {
            // 没有保存的设备配置，自动搜索并连接第一个结果
            log.info(`实例 ${targetInstance.name}: 自动搜索设备并连接...`);
            onPhaseChange?.('searching');

            if (controllerType === 'Adb') {
              const devices = await maaService.findAdbDevices();
              if (devices.length === 0) {
                return failStart(t('taskList.autoConnect.noDeviceFound'));
              }
              const firstDevice = devices[0];
              log.info(`实例 ${targetInstance.name}: 自动选择设备: ${firstDevice.name}`);
              // 没有保存过设备，给出首次自动匹配提示
              addLog(targetId, {
                type: 'info',
                message: t('taskList.autoConnect.autoSelectedDevice', {
                  name: firstDevice.name || firstDevice.address,
                }),
              });
              config = {
                type: 'Adb',
                adb_path: firstDevice.adb_path,
                address: firstDevice.address,
                screencap_methods: firstDevice.screencap_methods,
                input_methods: firstDevice.input_methods,
                config: firstDevice.config,
                display_short_side: controller.display_short_side,
              };
              deviceName = firstDevice.name || firstDevice.address;
              targetType = 'device';
            } else if (isDesktopWindowControllerType(controllerType)) {
              const { classRegex, titleRegex } = getDesktopWindowFilters(controller);
              const windows = await maaService.findWin32Windows(classRegex, titleRegex);
              if (windows.length === 0) {
                return failStart(t('taskList.autoConnect.noWindowFound'));
              }
              const firstWindow = windows[0];
              log.info(`实例 ${targetInstance.name}: 自动选择窗口: ${firstWindow.window_name}`);
              // 没有保存过设备，给出首次自动匹配提示
              addLog(targetId, {
                type: 'info',
                message: t('taskList.autoConnect.autoSelectedWindow', {
                  name: firstWindow.window_name || firstWindow.class_name,
                }),
              });
              const { hdrCaptureMode, hdrBrightness } = useAppStore.getState();
              config = buildDesktopWindowControllerConfig(controller, firstWindow.handle, {
                mode: hdrCaptureMode,
                brightness: hdrBrightness,
              });
              deviceName = firstWindow.window_name || firstWindow.class_name;
              targetType = 'window';
            } else if (controllerType === 'WlRoots') {
              const sockets = await maaService.findWlrootsSockets();
              if (sockets.length === 0) {
                return failStart(t('taskList.autoConnect.noDeviceFound'));
              }
              const firstSocket = sockets[0];
              log.info(`实例 ${targetInstance.name}: 自动选择 WlRoots socket: ${firstSocket}`);
              addLog(targetId, {
                type: 'info',
                message: t('taskList.autoConnect.autoSelectedDevice', {
                  name: firstSocket,
                }),
              });
              config = {
                type: 'WlRoots',
                wlr_socket_path: firstSocket,
                use_win32_vk_code: controller.wlroots?.use_win32_vk_code ?? false,
              };
              deviceName = firstSocket;
              targetType = 'device';
            } else if (controllerType === 'PlayCover') {
              // PlayCover 没有搜索功能，无法自动连接
              return failStart(t('taskList.autoConnect.needConfig'));
            } else if (controllerType === 'Linux') {
              const found = await discoverLinuxControllerConfig(controller, undefined, {
                portal: t('controller.portal'),
                linux: t('controller.linux'),
              });
              if (!found) {
                return failStart(t('taskList.autoConnect.noDeviceFound'));
              }
              config = found.config;
              deviceName = found.deviceName;
              targetType = 'device';
              log.info(`实例 ${targetInstance.name}: 自动选择 Linux 设备: ${found.deviceName}`);
              addLog(targetId, {
                type: 'info',
                message: t('taskList.autoConnect.autoSelectedDevice', {
                  name: found.deviceName,
                }),
              });
            }
          }

          if (!config) {
            return failStart(t('taskList.autoConnect.needConfig'));
          }

          onPhaseChange?.('connecting');

          const maxRetries = 3;
          let connectResult = false;

          for (let retry = 0; retry < maxRetries && !connectResult; retry++) {
            if (retry > 0) {
              throwIfPreActionStopped(targetId);
              log.info(`实例 ${targetInstance.name}: 连接失败，第 ${retry} 次重试...`);
              addLog(targetId, {
                type: 'info',
                message: t('taskList.autoConnect.retryConnect', { attempt: retry }),
              });
              await waitWithStopCheck(2000, targetId);
            }

            // 提前注册回调收集器，await 完成后再发起连接，避免竞态
            const collectedCallbacks: Array<{ message: string; details: { ctrl_id?: number } }> =
              [];
            const unsubscribe = await maaService.onCallback((message, details) => {
              if (
                message === 'Controller.Action.Succeeded' ||
                message === 'Controller.Action.Failed'
              ) {
                collectedCallbacks.push({ message, details });
              }
            });

            let ctrlId: number;
            try {
              ctrlId = await maaService.connectController(targetId, config, runId);
            } catch (err) {
              unsubscribe();
              throw err;
            }

            // 注册 ctrl_id 与设备名/类型的映射
            registerCtrlIdName(targetId, ctrlId, deviceName, targetType);

            // 等待连接完成（同时监听 maa-callback 和 state-changed 两条路径）
            connectResult = await new Promise<boolean>((resolve) => {
              let resolved = false;

              const handleSuccess = () => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timeout);
                unsubscribe();
                unlistenCb?.();
                unlistenState?.();
                setInstanceConnectionStatus(targetId, 'Connected');
                void syncDisplayProfile(targetId);
                resolve(true);
              };

              const handleFailure = () => {
                if (resolved) return;
                resolved = true;
                clearTimeout(timeout);
                unsubscribe();
                unlistenCb?.();
                unlistenState?.();
                resolve(false);
              };

              const timeout = setTimeout(() => {
                if (!resolved) {
                  log.warn(`实例 ${targetInstance.name}: 连接超时`);
                  handleFailure();
                }
              }, 30000);

              // 路径 1：继续监听新的 maa-callback（Controller.Action.Succeeded/Failed）
              let unlistenCb: (() => void) | undefined;
              // 路径 2：监听 state-changed（兜底：后端已广播 connected 但 Action.Succeeded 可能因竞态丢失）
              // Tauri 桌面端走 app.emit() → listen()，WebSocket 端走 wsService
              let unlistenState: (() => void) | undefined;

              // 检查已收集的回调（注册监听器在 connectController 之前已完成）
              const match = collectedCallbacks.find((cb) => cb.details.ctrl_id === ctrlId);
              if (match) {
                if (match.message === 'Controller.Action.Succeeded') {
                  handleSuccess();
                } else {
                  handleFailure();
                }
                return;
              }

              maaService
                .onCallback((message, details) => {
                  if (resolved) return;
                  if (details.ctrl_id !== ctrlId) return;
                  if (message === 'Controller.Action.Succeeded') {
                    handleSuccess();
                  } else if (message === 'Controller.Action.Failed') {
                    handleFailure();
                  }
                })
                .then((cb) => {
                  if (!resolved) {
                    unlistenCb = cb;
                  } else {
                    cb();
                  }
                })
                .catch((err) => {
                  log.error(`实例 ${targetInstance.name}: 注册 maa-callback 监听失败:`, err);
                  handleFailure();
                });
              const handleStateChanged = (instanceId: string, kind: string) => {
                if (resolved) return;
                if (instanceId === targetId && kind === 'connected') {
                  log.info(`实例 ${targetInstance.name}: 通过 state-changed 兜底判定连接成功`);
                  handleSuccess();
                }
              };

              if (isTauri()) {
                import('@tauri-apps/api/event')
                  .then(({ listen }) =>
                    listen<{ instance_id: string; kind: string }>('state-changed', (event) =>
                      handleStateChanged(event.payload.instance_id, event.payload.kind),
                    ),
                  )
                  .then((dispose) => {
                    if (resolved) dispose();
                    else unlistenState = dispose;
                  })
                  .catch((err) => {
                    log.warn('注册 state-changed 监听失败:', err);
                  });
              } else {
                unlistenState = onStateChanged(handleStateChanged);
              }
            });
          }

          if (!connectResult) {
            return failStart(t('taskList.autoConnect.connectFailed'));
          }

          if (shouldDelayAfterAdbConnected) {
            const delaySec = useAppStore.getState().preActionConnectDelaySec ?? 5;
            if (delaySec > 0) {
              log.info(`实例 ${targetInstance.name}: 连接成功，等待 ${delaySec} 秒后继续...`);
              addLog(targetId, {
                type: 'info',
                message: t('action.preActionConnectDelay', { seconds: delaySec }),
              });
              await waitWithStopCheck(delaySec * 1000, targetId);
            }
          }
        }
        return undefined;
      };

      try {
        releaseExploration = await reserveDailyWindow();
        runId = await maaService.beginManual(targetId);
        endRenewal = maaService.keepPreparationAlive(targetId, runId);
        updateInstance(targetId, {
          activeRunId: runId, activeRunStartedAt: Date.now(), isRunning: true, runFrameSize: undefined,
        });
        await beginPreActionControl(targetId);
        // 在后端登记占用，桌面端空闲断开会跳过正在开始任务的实例（包括 WebUI 发起的）
        releaseWindowHold = await maaService.holdWindow(targetId).catch((err) => {
          log.warn(`实例 ${targetInstance.name}: 登记窗口占用失败:`, err);
          return undefined;
        });
        if (useSavedPlan) {
          await ensureMaaInitialized();
          await flushSaveConfigAsync();
          throwIfPreActionStopped(targetId);
          onPhaseChange?.('searching');
          setInstanceConnectionStatus(targetId, 'Connecting');
          markedConnecting = true;
          await maaService.prepareSaved(targetId, runId, configRevision(), compatibleTasks.map(task => task.id));
          throwIfPreActionStopped(targetId);
          setInstanceConnectionStatus(targetId, 'Connected');
        } else {
          const failure = await connectInteractive(runId);
          if (failure) return failure;
        }

        // 查询后端真实状态，纠正前端可能过时的缓存
        const backendState = await maaService.getInstanceState(targetId);
        if (backendState && !backendState.resourceLoaded && instanceResourceLoaded[targetId]) {
          log.warn(
            `实例 ${targetInstance.name}: 后端资源未加载，但前端缓存为已加载，重置缓存并强制重载`,
          );
          setInstanceResourceLoaded(targetId, false);
        }
        const isResourceReallyLoaded = backendState
          ? backendState.resourceLoaded
          : (instanceResourceLoaded[targetId] ?? false);

        // 若后端存在上次部分加载失败且未确认释放的资源，禁止直接启动任务
        if (isResourceDirty(targetId)) {
          return failStart(t('taskList.autoConnect.resourceFailed'));
        }

        // 如果资源未加载，尝试自动加载
        if (!isResourceReallyLoaded && resource) {
          log.info(`实例 ${targetInstance.name}: 加载资源...`);
          onPhaseChange?.('loading_resource');

          // 计算完整的资源路径（包括 controller.attach_resource_path）
          const resourcePaths = computeResourcePaths(resource, controller, basePath);

          const resIds = await maaService.loadResource(targetId, resourcePaths, runId);

          // 注册 res_id 与资源名的映射
          const resDisplayName = resolveI18nText(resource.label, translations) || resource.name;
          registerResBatch(resIds);
          resIds.forEach((resId) => {
            registerResIdName(resId, resDisplayName);
          });

          // 与手动切包共用同一成功条件（路径非空、返回 ID 数与路径数相等、所有回调成功）与清理流程
          const loadOutcome = await verifyAndFinalizeResourceLoad({
            instanceId: targetId,
            requestedPathCount: resourcePaths.length,
            resIds,
            waitForResult: (resId) => waitForResResult(resId, 60000),
            destroyResource: (id) => maaService.destroyResource(id, runId),
          });
          setInstanceResourceLoaded(targetId, loadOutcome.ok);

          if (!loadOutcome.ok) {
            return failStart(t('taskList.autoConnect.resourceFailed'));
          }
        }

        onPhaseChange?.('idle');

        // 构建可运行任务列表（排除无法找到定义的任务）
        // 提交失败的任务不会返回 ID，只有整批成功时才能按下标匹配。
        interface RunnableTask {
          taskName: string;
          selectedTask: (typeof compatibleTasks)[0];
          taskDef: NonNullable<ReturnType<typeof getMxuSpecialTask>>['taskDef'] | TaskItem;
          specialTask: ReturnType<typeof getMxuSpecialTask>;
        }
        const runnableTasks: RunnableTask[] = [];
        const orderedTasks = [
          ...compatibleTasks.filter((task) => getPretaskItem(projectInterface, task.taskName)?.entry),
          ...compatibleTasks.filter((task) => !getPretaskItem(projectInterface, task.taskName)?.entry),
        ];
        for (const selectedTask of orderedTasks) {
          const pretask = getPretaskItem(projectInterface, selectedTask.taskName);
          // A launch prerequisite continues with its game pipeline after connecting.
          if (isPretaskName(selectedTask.taskName) && !pretask?.entry) continue;
          const specialTask = getMxuSpecialTask(selectedTask.taskName);
          const taskDef =
            specialTask?.taskDef ||
            (pretask ? buildPretaskDef(pretask) : undefined) ||
            projectInterface?.task.find((t) => t.name === selectedTask.taskName);
          if (!taskDef) {
            log.warn(`跳过任务 ${selectedTask.taskName}: 未找到任务定义`);
            continue;
          }
          runnableTasks.push({
            taskName: selectedTask.taskName,
            selectedTask,
            taskDef,
            specialTask,
          });
        }

        if (runnableTasks.length === 0) {
          return failStart(t('taskList.autoConnect.noRunnableTasks'));
        }

        log.info(`实例 ${targetInstance.name}: 开始执行任务, 数量: ${runnableTasks.length}`);

        // 每个自动流开始时识别一次画面比例并写入设置；下面的 pipeline override
        // 会读取更新后的设置，Agent 侧只读取不再反复回写配置。
        let runFrameSize: string | undefined;
        await syncDisplayProfile(targetId, (size) => { runFrameSize = size; });
        if (useSavedPlan) await flushSaveConfigAsync();

        const taskNames = new Map<string, string>();
        const taskConfigs: TaskConfig[] = runnableTasks.map(
          ({ selectedTask, taskDef, specialTask }) => {
            const taskDisplayName =
              selectedTask.customName ||
              (specialTask && taskDef.label
                ? t(taskDef.label)
                : resolveI18nText(taskDef.label, translations)) ||
              selectedTask.taskName;
            taskNames.set(selectedTask.id, taskDisplayName);
            registerEntryTaskName(taskDef.entry, taskDisplayName);

            return {
              entry: taskDef.entry,
              pipeline_override: useSavedPlan ? '[]' : generateTaskPipelineOverride(
                selectedTask,
                projectInterface,
                currentControllerName,
                currentResourceName,
                useAppStore.getState().globalOptionValues,
              ),
              selected_task_id: selectedTask.id,
              task_name: taskDef.name,
              options: buildTaskOptionSummary(
                selectedTask,
                taskDef.option,
                specialTask?.optionDefs ?? projectInterface?.option,
              ),
            };
          },
        );

        // 准备 Agent 配置（支持单个或多个 Agent）
        const agentConfigs = normalizeAgentConfigs(projectInterface?.agent);

        // PI v2.5.0: 构建 Agent 子进程环境变量
        const piEnvs = agentConfigs?.length
          ? buildPiEnvVars({
              projectInterface,
              controllerName,
              resourceName,
              translations,
              language,
              maaVersion,
            })
          : undefined;

        beginTaskStart(targetId);
        updateInstance(targetId, { isRunning: true, runFrameSize });
        setInstanceTaskStatus(targetId, 'Running');
        setShowAddTaskPanel(false);

        // 任务可能在 startTasks 返回前就瞬时结束，先启动全局回调缓存再提交。
        await startGlobalCallbackListener();

        const startedTaskIds = await maaService.startTasks(
          targetId,
          taskConfigs,
          agentConfigs,
          basePath,
          tcpCompatMode,
          piEnvs,
          {
            name: currentControllerName,
            type: projectInterface?.controller.find((c) => c.name === currentControllerName)?.type,
          },
          collectPasswordPlaintextsFromRunnableTasks(
            runnableTasks,
            useAppStore.getState().globalOptionValues,
            projectInterface?.option ?? {},
          ),
          runId,
          useSavedPlan ? configRevision() : undefined,
        );
        preparation = 'submitted';

        await registerSubmittedTaskNames(targetId, startedTaskIds, taskNames);

        log.info(`实例 ${targetInstance.name}: 任务已提交, task_ids:`, startedTaskIds);

        // 开始任务时折叠所有任务
        collapseAllTasks(targetId, false);

        return 'started';
      } catch (err) {
        log.error(`实例 ${targetInstance.name}: 任务启动异常:`, err);

        const errMsg = err instanceof Error ? err.message : String(err);
        const cancelled =
          errMsg === PRE_ACTION_CANCELLED_ERROR || errMsg.includes(PRE_ACTION_CANCELLED_ERROR);
        if (cancelled && preparation !== 'submitted') preparation = 'preparationCancelled';
        if (!cancelled) {
          const localizedErrMsg = errMsg
            .replace(
              ' [[hint:spawn_file_not_found]]',
              ` ${t('taskList.autoConnect.agentSpawnHintFileNotFound')}`,
            )
            .replace(
              ' [[hint:spawn_app_control]]',
              ` ${t('taskList.autoConnect.agentSpawnHintAppControl')}`,
            );
          addLog(targetId, {
            type: 'error',
            message: `${t('taskList.autoConnect.startFailed')}: ${localizedErrMsg}`,
          });

        }
        const failedAgentConfigs = normalizeAgentConfigs(projectInterface?.agent);
        if (failedAgentConfigs && failedAgentConfigs.length > 0) {
          if (!cancelled) {
            for (let i = 0; i < failedAgentConfigs.length; i++) {
              const agentCfg = failedAgentConfigs[i];
              const args = agentCfg.child_args?.join(' ') ?? '';
              const cmd = args ? `${agentCfg.child_exec} ${args}` : agentCfg.child_exec;
              addLog(targetId, {
                type: 'warning',
                message: t('taskList.autoConnect.agentStartParams', {
                  index: i + 1,
                  cmd,
                  cwd: basePath,
                }),
              });
            }
          }
        }

        if (runId && useAppStore.getState().instances.find(i => i.id === targetId)?.activeRunId === runId) {
          setInstanceTaskStatus(targetId, cancelled ? null : 'Failed');
          useAppStore.getState().setInstanceCurrentTaskId(targetId, null);
          clearScheduleExecution(targetId);
        }
        if (cancelled) {
          lastStartCancelledRef.current = true;
          setIsStopping(false);
        }

        return cancelled ? 'cancelled' : 'failed';
      } finally {
        endRenewal?.();
        if (runId) {
          await endPreActionControl(targetId);
          if (preparation !== 'submitted') {
            await maaService.stopTask(targetId, runId, preparation).catch(error => log.warn('取消准备失败', error));
          }
        }
        releaseExploration?.();
        void releaseWindowHold?.().catch((err) => {
          log.warn(`实例 ${targetInstance.name}: 释放窗口占用失败:`, err);
        });
        // 自动连接没有成功（失败、取消或出错）时撤回「正在连接」
        if (
          markedConnecting &&
          useAppStore.getState().instanceConnectionStatus[targetId] === 'Connecting'
        ) {
          setInstanceConnectionStatus(targetId, 'Disconnected');
        }
      }
    },
    [
      projectInterface,
      basePath,
      selectedController,
      selectedResource,
      instanceConnectionStatus,
      instanceResourceLoaded,
      setInstanceConnectionStatus,
      setInstanceResourceLoaded,
      updateInstance,
      setInstanceTaskStatus,
      clearScheduleExecution,
      setShowAddTaskPanel,
      addLog,
      t,
      beginPreActionControl,
      endPreActionControl,
      throwIfPreActionStopped,
      waitWithStopCheck,
    ],
  );

  // 快捷键始终读取最新的手动启动处理器。
  const hotkeyStartRef = useRef<typeof startTasksForInstance>(startTasksForInstance);
  hotkeyStartRef.current = startTasksForInstance;

  useEffect(() => {
    taskStartService.setHandler((instance, options) => startTasksForInstance(instance, options));
    return () => taskStartService.setHandler(null);
  }, [startTasksForInstance]);

  // 远程启动与手动「开始」按钮共用 preflight 和权限检查，但不弹出对话框。
  useEffect(() => {
    taskStartService.setRequestHandler(async (targetInstance, options): Promise<TaskStartRequestOutcome> => {
      if (startingRef.current) return { status: 'failed', reason: 'busy' };
      startingRef.current = true;
      try {
        return await runRemoteStartFlow({
          requestId: options?.requestId,
          preflight: async () => {
            try {
              return await preflightIssues(targetInstance);
            } catch (err) {
              log.error('命令启动前置检查异常:', err);
              throw err;
            }
          },
          permissionRequired: async () => {
            const controllerName =
              targetInstance.controllerName || projectInterface?.controller[0]?.name;
            const controller = projectInterface?.controller.find((c) => c.name === controllerName);
            return (
              Boolean(controller?.permission_required) &&
              !(await maaService.isElevated().catch(() => false))
            );
          },
          claim: async (requestId) =>
            await invoke<boolean>('qq_start_claim', { requestId }).catch(() => false),
          start: async () => {
            setIsStarting(true);
            setAutoConnectError(null);
            try {
              return await startTasksForInstance(targetInstance, {
                onPhaseChange: setAutoConnectPhase,
              });
            } catch (err) {
              log.error('命令启动任务异常:', err);
              setAutoConnectError(err instanceof Error ? err.message : String(err));
              setAutoConnectPhase('idle');
              return 'failed';
            } finally {
              setIsStarting(false);
            }
          },
        });
      } finally {
        startingRef.current = false;
      }
    });
    return () => taskStartService.setRequestHandler(null);
  }, [projectInterface, startTasksForInstance]);

  const addLogRef = useRef(addLog);
  addLogRef.current = addLog;

  const tRef = useRef(t);
  tRef.current = t;

  /**
   * 检查当前控制器是否需要管理员权限
   * @returns 如果需要权限且当前不是管理员返回 true
   */
  const checkPermissionRequired = async (): Promise<boolean> => {
    // 检查当前控制器是否设置了 permission_required
    if (!currentController?.permission_required) {
      return false;
    }

    // 检查当前进程是否已经是管理员
    const isElevated = await maaService.isElevated();
    if (isElevated) {
      log.info('当前已是管理员权限');
      return false;
    }

    log.info('控制器需要管理员权限，但当前不是管理员');
    return true;
  };

  /**
   * 处理以管理员身份重启
   */
  const handleRestartAsAdmin = async () => {
    setIsRestartingAsAdmin(true);
    try {
      await maaService.restartAsAdmin();
      // 成功的话进程会退出，不会执行到这里
    } catch (err) {
      log.error('以管理员身份重启失败:', err);
      setIsRestartingAsAdmin(false);
    }
  };

  /**
   * 停止任务的统一流程：复用公共 stop helper，保持各入口行为一致
   * handleStartStop 和 handleStopTasks 共用此逻辑以保持行为一致。
   */
  const performStop = async (targetInstanceId: string): Promise<boolean> => {
    if (isStopping) return false;
    setIsStopping(true);
    try {
      if (preActionControlledInstanceIdRef.current === targetInstanceId) {
        preActionStopRequestedRef.current = true;
      }
      return await stopInstanceTasks(targetInstanceId);
    } finally {
      setIsStopping(false);
    }
  };

  const handleStartStop = async (skipPreflight = false) => {
    if (!instance) return;

    if (isStartStopRunning) {
      // 停止任务
      try {
        await performStop(instance.id);
      } catch (err) {
        log.error('停止任务失败:', err);
      }
    } else {
      // 启动任务
      if (!canRun) {
        log.warn('无法运行任务：没有启用的任务');
        return;
      }

      // isStarting 是 state，disabled 要等重新渲染才生效，挡不住同一 tick 内的连点
      if (startingRef.current) return;
      startingRef.current = true;

      try {
        // 手动启动时先做一次运行前检查；定时和快捷键启动不弹窗
        if (!skipPreflight) {
          const issues = await preflightIssues(instance);
          if (issues.length) {
            setPreflight(issues);
            return;
          }
        }

        // 检查是否需要管理员权限
        const needsElevation = await checkPermissionRequired();
        if (needsElevation) {
          setShowPermissionModal(true);
          return;
        }

        setIsStarting(true);
        setAutoConnectError(null);

        try {
          // 调用统一入口启动任务，传入进度回调以更新 UI 状态
          const outcome = await startTasksForInstance(instance, {
            onPhaseChange: setAutoConnectPhase,
          });

          if (outcome === 'failed') {
            throw new Error(t('taskList.autoConnect.startFailed'));
          }
        } catch (err) {
          log.error('任务启动异常:', err);
          setAutoConnectError(err instanceof Error ? err.message : String(err));
          setAutoConnectPhase('idle');
        } finally {
          setIsStarting(false);
        }
      } catch (err) {
        log.error('启动前检查异常:', err);
      } finally {
        startingRef.current = false;
      }
    }
  };

  const hotkeyStartingRef = useRef(false);

  // 监听来自 App 的全局快捷键事件：F10 开始任务，F11 结束任务
  useEffect(() => {
    const handleStartTasks = async (evt: Event) => {
      const detail = (evt as CustomEvent | undefined)?.detail as
        | { source?: string; combo?: string; onSettled?: (started: boolean) => void }
        | undefined;
      const isHotkey = detail?.source === 'hotkey' || detail?.source === 'global-hotkey';
      let settled = false;
      const notifySettled = (started: boolean) => {
        if (settled) return;
        settled = true;
        detail?.onSettled?.(started);
      };

      if (hotkeyStartingRef.current) {
        notifySettled(false);
        return;
      }
      const currentInstance = useAppStore.getState().getActiveInstance();
      if (!currentInstance) {
        notifySettled(false);
        return;
      }

      const combo = detail?.combo || '';
      const currentAddLog = addLogRef.current;
      const currentT = tRef.current;
      if (isHotkey) {
        currentAddLog(currentInstance.id, {
          type: 'info',
          message: currentT('logs.messages.hotkeyDetected', {
            combo,
            action: currentT('logs.messages.hotkeyActionStart'),
          }),
        });
      }

      // 直接使用从 store 获取的最新 instance 和最新启动闭包，避免闭包捕获旧状态
      hotkeyStartingRef.current = true;
      try {
        const outcome = await hotkeyStartRef.current(currentInstance, {
          onPhaseChange: setAutoConnectPhase,
        });
        if (isHotkey && outcome === 'started') {
          currentAddLog(currentInstance.id, {
            type: 'success',
            message: currentT('logs.messages.hotkeyStartSuccess'),
          });
        }
        notifySettled(outcome === 'started');
      } finally {
        hotkeyStartingRef.current = false;
        notifySettled(false);
      }
    };

    const handleStopTasks = async (evt: Event) => {
      const storeState = useAppStore.getState();
      const runningInstance =
        storeState.instances.find((i) => i.isRunning) ||
        (preActionControlledInstanceIdRef.current
          ? storeState.instances.find((i) => i.id === preActionControlledInstanceIdRef.current)
          : undefined);
      if (!runningInstance) {
        if (starVisitBusy()) {
          stopStarVisit();
        }
        return;
      }
      if (isStopping) return;

      const detail = (evt as CustomEvent | undefined)?.detail as
        | { source?: string; combo?: string }
        | undefined;
      const combo = detail?.combo || '';
      const currentAddLog = addLogRef.current;
      const currentT = tRef.current;
      currentAddLog(runningInstance.id, {
        type: 'info',
        message: currentT('logs.messages.hotkeyDetected', {
          combo,
          action: currentT('logs.messages.hotkeyActionStop'),
        }),
      });

      try {
        const stopped = await performStop(runningInstance.id);

        if (stopped) {
          currentAddLog(runningInstance.id, {
            type: 'success',
            message: currentT('logs.messages.hotkeyStopSuccess'),
          });
        } else {
          currentAddLog(runningInstance.id, {
            type: 'warning',
            message: currentT('logs.messages.hotkeyStopPending'),
          });
        }
      } catch (err) {
        log.error('停止任务失败:', err);
        currentAddLog(runningInstance.id, {
          type: 'error',
          message: currentT('logs.messages.hotkeyStopFailed'),
        });
      }
    };

    document.addEventListener('mxu-start-tasks', handleStartTasks);
    document.addEventListener('mxu-stop-tasks', handleStopTasks);

    return () => {
      document.removeEventListener('mxu-start-tasks', handleStartTasks);
      document.removeEventListener('mxu-stop-tasks', handleStopTasks);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance?.id, instance?.isRunning, isStopping]);

  // canRun 只检查是否有启用的任务；运行中时按钮用于停止，不应禁用
  const otherInstanceBusy =
    otherInstanceRunning ||
    isStarVisitRunning ||
    (preActionControlledInstanceId !== null && preActionControlledInstanceId !== instance?.id);
  const isDisabled =
    (tasks.length === 0 || !canRun || otherInstanceBusy) && !isStartStopRunning;

  // 获取启动按钮的文本
  const getStartButtonText = () => {
    if (isStarting) {
      switch (autoConnectPhase) {
        case 'searching':
          return t('taskList.autoConnect.searching');
        case 'connecting':
          return t('taskList.autoConnect.connecting');
        case 'loading_resource':
          return t('taskList.autoConnect.loadingResource');
        default:
          return t('taskList.startingTasks');
      }
    }
    return t('taskList.startTasks');
  };

  // 获取按钮的 title 提示
  const getButtonTitle = () => {
    if (autoConnectError) {
      return autoConnectError;
    }
    if (otherInstanceBusy && !isStartStopRunning) {
      return t('taskList.autoConnect.alreadyRunning');
    }
    return undefined;
  };

  const enabledPolicies = instance?.schedulePolicies?.filter((p) => p.enabled) || [];
  const [scheduleClockTick, setScheduleClockTick] = useState(0);
  useEffect(() => {
    if (enabledPolicies.length === 0) return;
    const timer = window.setInterval(() => setScheduleClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [enabledPolicies.length]);
  const nextScheduleLabel = useMemo(
    () => computeNextScheduleLabel(enabledPolicies, new Date()),
    [enabledPolicies, scheduleClockTick],
  );

  const startStopLabel = isStopping
    ? t('taskList.stoppingTasks')
    : isStartStopRunning
      ? t('taskList.stopTasks')
      : isStarting
        ? getStartButtonText()
        : t('taskList.startTasks');

  const startStopButton = (
    <button
      type="button"
      data-role="start-stop-button"
      onClick={() => void handleStartStop()}
      disabled={isDisabled || isStopping || (isStarting && !isStartStopRunning)}
      className={clsx(
        desktopHeaderMode
          ? clsx(
              'mp-btn mp-btn-sm whitespace-nowrap shrink-0',
              !isMobile && 'mp-header-action',
              isMobile && 'max-w-[116px] overflow-hidden',
            )
          : 'flex items-center gap-1.5 px-3.5 h-9 rounded-[8px] text-sm font-semibold whitespace-nowrap shrink-0 transition-all',
        isStopping
          ? '!bg-warning !text-white !border-transparent'
          : isStartStopRunning
            ? 'mp-btn-danger'
            : isStarting
              ? '!bg-success !text-white !border-transparent'
              : isDisabled
                ? desktopHeaderMode
                  ? 'opacity-50 cursor-not-allowed'
                  : 'bg-bg-active text-text-tertiary cursor-not-allowed'
                : 'mp-btn-primary',
      )}
      title={getButtonTitle() ?? startStopLabel}
    >
      {isStopping ? (
        <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
      ) : isStartStopRunning ? (
        <StopCircle className="w-3.5 h-3.5 shrink-0" />
      ) : isStarting ? (
        <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
      ) : (
        <Play className="w-3.5 h-3.5 shrink-0" />
      )}
      <span
        className={clsx(
          desktopHeaderMode && !isMobile && 'mp-header-action-label',
          desktopHeaderMode && isMobile && 'truncate min-w-0',
        )}
      >
        {startStopLabel}
      </span>
    </button>
  );

  const barContent = desktopHeaderMode ? (
    <div className={clsx('inline-flex items-center gap-1.5 md:gap-2 shrink-0', className)}>
      {isMobile && <MinimapToolbarButtons placement="header" />}
      {!isMobile ? (
        <div ref={scheduleAnchorRef} className="relative">
          <ScheduleButton
            desktopHeaderMode
            compactIconOnly
            nextScheduleLabel={nextScheduleLabel}
            enabledCount={enabledPolicies.length}
            scheduleExecution={instance ? scheduleExecutions[instance.id] : null}
            showPanel={showSchedulePopover || showSchedulePanel}
            onToggle={() => setShowSchedulePopover((v) => !v)}
          />
          {showSchedulePopover && instance && (
            <ScheduleQuickPopover
              instanceId={instance.id}
              anchorRef={scheduleAnchorRef}
              onClose={closeSchedulePopover}
              onEditPolicy={(policyId) => {
                closeSchedulePopover();
                setEditingSchedulePolicyId(policyId);
                setShowSchedulePanel(true);
              }}
              onAddPolicy={() => {
                closeSchedulePopover();
                setEditingSchedulePolicyId('new');
                setShowSchedulePanel(true);
              }}
            />
          )}
        </div>
      ) : (
        <ScheduleButton
          desktopHeaderMode
          compactIconOnly
          nextScheduleLabel={nextScheduleLabel}
          enabledCount={enabledPolicies.length}
          scheduleExecution={instance ? scheduleExecutions[instance.id] : null}
          showPanel={showSchedulePopover || showSchedulePanel}
          onToggle={() => setShowSchedulePopover((v) => !v)}
        />
      )}
      {startStopButton}
    </div>
  ) : (
    <div
      className={clsx(
        '@container flex items-center justify-between gap-2 px-3 py-2 bg-bg-elevated border-t border-border',
        className,
      )}
    >
      {/* 左侧工具按钮 */}
      <div className="flex items-center gap-1 min-w-0 shrink-0">
        {/* 全选/取消全选 */}
        <button
          onClick={handleSelectAll}
          disabled={tasks.length === 0}
          className={clsx(
            'flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors',
            tasks.length === 0
              ? 'text-text-muted cursor-not-allowed'
              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
          )}
          title={allEnabled ? t('taskList.deselectAll') : t('taskList.selectAll')}
        >
          {allEnabled ? <CheckSquare className="w-4 h-4 shrink-0" /> : <Square className="w-4 h-4 shrink-0" />}
          <span className="hidden @[360px]:inline">
            {allEnabled ? t('taskList.deselectAll') : t('taskList.selectAll')}
          </span>
        </button>

        {/* 展开/折叠 */}
        {!hideCollapseAll && (
          <button
            onClick={handleCollapseAll}
            disabled={tasks.length === 0}
            className={clsx(
              'flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors',
              tasks.length === 0
                ? 'text-text-muted cursor-not-allowed'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
            )}
            title={anyExpanded ? t('taskList.collapseAll') : t('taskList.expandAll')}
          >
            {anyExpanded ? (
              <ChevronsDownUp className="w-4 h-4 shrink-0" />
            ) : (
              <ChevronsUpDown className="w-4 h-4 shrink-0" />
            )}
            <span className="hidden @[400px]:inline">
              {anyExpanded ? t('taskList.collapseAll') : t('taskList.expandAll')}
            </span>
          </button>
        )}

        {/* 添加任务 */}
        <button
          id="add-task-button"
          onClick={onToggleAddPanel}
          className={clsx(
            'flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-sm whitespace-nowrap shrink-0 transition-colors',
            showAddPanel
              ? 'bg-accent/10 text-accent'
              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
          )}
          title={t('taskList.addTask')}
        >
          <Plus className="w-4 h-4 shrink-0" />
          <span className="hidden @[360px]:inline">{t('taskList.addTask')}</span>
        </button>
      </div>

      {/* 右侧执行按钮组 */}
      <div className="flex items-center gap-1.5 relative shrink-0">
        <MinimapToolbarButtons />
        {/* 定时执行按钮和状态气泡 */}
        <ScheduleButton
          enabledCount={enabledPolicies.length}
          scheduleExecution={instance ? scheduleExecutions[instance.id] : null}
          showPanel={showSchedulePanel}
          onToggle={() => setShowSchedulePanel(!showSchedulePanel)}
        />

        {/* 开始/停止按钮 */}
        {startStopButton}
      </div>
    </div>
  );

  const modals = (
    <>
      {/* Mobile schedule quick sheet opened from compact mobile header ScheduleButton */}
      {desktopHeaderMode && isMobile && showSchedulePopover && instance && (
        <ScheduleQuickPopover
          instanceId={instance.id}
          onClose={closeSchedulePopover}
          onEditPolicy={(policyId) => {
            closeSchedulePopover();
            setEditingSchedulePolicyId(policyId);
            setShowSchedulePanel(true);
          }}
          onAddPolicy={() => {
            closeSchedulePopover();
            setEditingSchedulePolicyId('new');
            setShowSchedulePanel(true);
          }}
        />
      )}

      {/* 定时执行面板 */}
      {showSchedulePanel && instance && (
        <SchedulePanel
          instanceId={instance.id}
          editingPolicyId={editingSchedulePolicyId}
          onClose={() => {
            setShowSchedulePanel(false);
            setEditingSchedulePolicyId(null);
          }}
        />
      )}

      {/* 运行前检查 */}
      {preflight && (
        <PreflightDialog
          issues={preflight}
          onCancel={() => setPreflight(null)}
          onContinue={() => {
            for (const issue of preflight) {
              if (issue.once) useAppStore.getState().acknowledgePreflight(issue.id);
            }
            setPreflight(null);
            void handleStartStop(true);
          }}
        />
      )}

      {/* 权限提示弹窗 */}
      <PermissionModal
        isOpen={showPermissionModal}
        isRestarting={isRestartingAsAdmin}
        onCancel={() => setShowPermissionModal(false)}
        onRestart={handleRestartAsAdmin}
      />
    </>
  );

  return (
    <>
      {portalTarget ? createPortal(barContent, portalTarget) : headless ? null : barContent}
      {modals}
    </>
  );
}
