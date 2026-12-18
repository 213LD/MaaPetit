import { useEffect, useMemo, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useShallow } from 'zustand/react/shallow';

import { useAppStore } from '@/stores/appStore';
import type { TaskRunStatus } from '@/stores/types';
import type { FishingOverlayShowMode } from '@/types/config';
import type { Instance, ProjectInterface, SelectedTask } from '@/types/interface';
import { createOverlaySyncQueue, type OverlaySyncQueue } from '@/utils/fishingOverlayProtocol';
import { isTauri, isWindowsOS } from '@/utils/paths';
import { loggers } from '@/utils/logger';

const FISHING_TASK_ENTRIES = new Set([
  'MaaPetit_InlandLakeFishing',
  'MaaPetit_CoastalFishing',
  'MaaPetit_BazaarBridgeFishing',
]);

function isFishingTask(
  task: Pick<SelectedTask, 'taskName' | 'customName'>,
  taskEntriesByName: ReadonlyMap<string, string>,
): boolean {
  const entry = taskEntriesByName.get(task.taskName) ?? '';
  return (
    FISHING_TASK_ENTRIES.has(entry) ||
    /fishing/i.test(task.taskName) ||
    /钓鱼/.test(task.customName ?? '')
  );
}

/**
 * 判断当前是否处于自动钓鱼挂机流程中。
 *
 * 不把「常驻辅助 → 自动提竿」算作钓鱼挂机：常驻辅助开关在退出钓鱼甚至关闭游戏后仍保持开启，
 * 若计入会导致「仅钓鱼挂机时显示」无法自动隐藏、且悬浮窗抬头一直停在「挂机中」。
 */
export function isFishingOverlayActive(params: {
  instances: ReadonlyArray<Pick<Instance, 'id' | 'isRunning' | 'selectedTasks'>>;
  instanceTaskRunStatus?: Readonly<Record<string, Readonly<Record<string, TaskRunStatus>> | undefined>>;
  projectInterface: Pick<ProjectInterface, 'task'> | null | undefined;
}): boolean {
  const { instances, instanceTaskRunStatus, projectInterface } = params;

  const taskEntriesByName = new Map<string, string>();
  for (const def of projectInterface?.task ?? []) {
    taskEntriesByName.set(def.name, def.entry);
  }

  for (const inst of instances) {
    if (!inst.isRunning) continue;

    const statuses = instanceTaskRunStatus?.[inst.id];
    if (statuses && Object.keys(statuses).length > 0) {
      const runningTasks = inst.selectedTasks.filter((task) => statuses[task.id] === 'running');
      if (runningTasks.length > 0) {
        if (runningTasks.some((task) => isFishingTask(task, taskEntriesByName))) {
          return true;
        }
        continue;
      }

      const nextPendingTask = inst.selectedTasks.find((task) => statuses[task.id] === 'pending');
      if (nextPendingTask && isFishingTask(nextPendingTask, taskEntriesByName)) {
        return true;
      }
      continue;
    }

    // 首次点击开始后后端状态尚未回推前，以队列首个启用任务为准
    const firstEnabledTask = inst.selectedTasks.find((task) => task.enabled);
    if (firstEnabledTask && isFishingTask(firstEnabledTask, taskEntriesByName)) {
      return true;
    }
  }

  return false;
}

export function shouldShowFishingOverlay(
  enabled: boolean,
  showMode: FishingOverlayShowMode,
  fishingActive: boolean,
  preview = false,
): boolean {
  return enabled && (preview || showMode === 'always' || fishingActive);
}

interface FishingOverlaySyncPayload {
  enabled: boolean;
  visible: boolean;
  placementMode: string;
  position: string;
  customX: number | null;
  customY: number | null;
  desktopCustomX: number | null;
  desktopCustomY: number | null;
  collapsed: boolean;
  antiCapture: boolean;
  clickThroughLocked: boolean;
  opacity: number;
  headerHeight: number;
  fishingActive: boolean;
  preview: boolean;
  previewResetNonce: number;
  language: string;
  uiMode: string;
  islandTheme: string;
  islandCollapseMode: string;
  islandAutoCollapseSec: number;
  islandAutoExpandOnFishing: boolean;
  islandRareCatchToast: boolean;
  appTheme: string;
}

/**
 * 在 Windows 桌面端主窗口中同步钓鱼数据悬浮窗的开关、显示时机、交互状态与自由拖动位置回写。
 * - 关闭状态零任务订阅、零事件监听、零 IPC 开销；
 * - 通过串行合并队列 + 后端分配 `syncSession` + 单调 `syncSeq` 发送同步命令，
 *   避免快速切换预览/开关时乱序覆写以及前端重载后序号归零。
 */
export function useFishingOverlaySync(ready: boolean) {
  const {
    fishingOverlay,
    fishingOverlayPreview,
    fishingOverlayPreviewResetNonce,
    setFishingOverlay,
    language,
    theme,
    backendOS,
  } = useAppStore(
    useShallow((state) => ({
      fishingOverlay: state.fishingOverlay,
      fishingOverlayPreview: state.fishingOverlayPreview,
      fishingOverlayPreviewResetNonce: state.fishingOverlayPreviewResetNonce,
      setFishingOverlay: state.setFishingOverlay,
      language: state.language,
      theme: state.theme,
      backendOS: state.backendOS,
    })),
  );

  const isWindowsTauri = isTauri() && ready && isWindowsOS(backendOS);
  const trackActive = isWindowsTauri && fishingOverlay.enabled;

  const activeTaskState = useAppStore(
    useShallow((state) =>
      trackActive
        ? {
            instances: state.instances,
            instanceTaskRunStatus: state.instanceTaskRunStatus,
            projectInterface: state.projectInterface,
          }
        : null,
    ),
  );

  const hasActivatedRef = useRef(false);
  const syncQueueRef = useRef<OverlaySyncQueue<FishingOverlaySyncPayload> | null>(null);

  useEffect(() => {
    const queue = createOverlaySyncQueue<FishingOverlaySyncPayload>({
      initSession: () => invoke<number>('begin_fishing_overlay_sync_session'),
      send: async (payload) => {
        await invoke('sync_fishing_overlay', { options: payload });
      },
      onError: (err) => {
        loggers.app.warn('同步钓鱼数据悬浮窗失败:', err);
      },
    });
    syncQueueRef.current = queue;
    return () => {
      queue.dispose();
      if (syncQueueRef.current === queue) {
        syncQueueRef.current = null;
      }
    };
  }, []);

  const fishingActive = useMemo(() => {
    if (!trackActive || !activeTaskState) return false;
    return isFishingOverlayActive({
      instances: activeTaskState.instances,
      instanceTaskRunStatus: activeTaskState.instanceTaskRunStatus,
      projectInterface: activeTaskState.projectInterface,
    });
  }, [trackActive, activeTaskState]);

  // 监听悬浮窗内的交互回写（仅在 Windows 桌面端且悬浮窗开启时挂载，关闭时零订阅开销）
  useEffect(() => {
    if (!trackActive) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void listen<{
      placementMode?: string;
      position?: string;
      customX?: number;
      customY?: number;
    }>('fishing-overlay-position-changed', (event) => {
      if (disposed || !event.payload) return;
      const { placementMode, customX, customY } = event.payload;
      if (typeof customX === 'number' && typeof customY === 'number') {
        if (placementMode === 'desktop') {
          setFishingOverlay({
            position: 'custom',
            desktopCustomX: Math.round(customX),
            desktopCustomY: Math.round(customY),
          });
        } else {
          setFishingOverlay({
            position: 'custom',
            customX: Math.round(customX),
            customY: Math.round(customY),
          });
        }
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    void listen<{ collapsed?: boolean }>('fishing-overlay-collapsed-changed', (event) => {
      if (disposed || typeof event.payload?.collapsed !== 'boolean') return;
      setFishingOverlay({ collapsed: event.payload.collapsed });
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    void listen<{ clickThroughLocked?: boolean }>('fishing-overlay-lock-changed', (event) => {
      if (disposed || typeof event.payload?.clickThroughLocked !== 'boolean') return;
      setFishingOverlay({ clickThroughLocked: event.payload.clickThroughLocked });
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [trackActive, setFishingOverlay]);

  // 同步最新配置与显示态到 Rust 悬浮窗控制器（串行合并队列 + 关闭后复位激活态）
  useEffect(() => {
    if (!isWindowsTauri) return;
    if (!fishingOverlay.enabled && !hasActivatedRef.current) return;

    const preview = fishingOverlay.enabled && fishingOverlayPreview;
    const visible = shouldShowFishingOverlay(
      fishingOverlay.enabled,
      fishingOverlay.showMode,
      fishingActive,
      preview,
    );

    syncQueueRef.current?.enqueue({
      enabled: fishingOverlay.enabled,
      visible,
      placementMode: fishingOverlay.placementMode,
      position: fishingOverlay.position,
      customX: fishingOverlay.customX ?? null,
      customY: fishingOverlay.customY ?? null,
      desktopCustomX: fishingOverlay.desktopCustomX ?? null,
      desktopCustomY: fishingOverlay.desktopCustomY ?? null,
      collapsed: fishingOverlay.collapsed,
      antiCapture: fishingOverlay.antiCapture,
      clickThroughLocked: fishingOverlay.clickThroughLocked,
      opacity: fishingOverlay.opacity / 100,
      headerHeight: 36,
      fishingActive,
      preview,
      previewResetNonce: fishingOverlayPreviewResetNonce,
      language,
      uiMode: fishingOverlay.uiMode,
      islandTheme: fishingOverlay.islandTheme,
      islandCollapseMode: fishingOverlay.islandCollapseMode,
      islandAutoCollapseSec: fishingOverlay.islandAutoCollapseSec,
      islandAutoExpandOnFishing: fishingOverlay.islandAutoExpandOnFishing,
      islandRareCatchToast: fishingOverlay.islandRareCatchToast,
      appTheme: theme,
    });

    hasActivatedRef.current = fishingOverlay.enabled;
  }, [
    isWindowsTauri,
    fishingOverlay,
    fishingOverlayPreview,
    fishingOverlayPreviewResetNonce,
    fishingActive,
    language,
    theme,
  ]);
}
