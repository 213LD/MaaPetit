import { useAccountStateStore } from '@/stores/accountStateStore';
import { useIntegrityStore } from '@/stores/integrityStore';
import { IntegrityBanner } from '@/components/shell/IntegrityNotice';
import { useFishingOverlaySync } from '@/hooks/useFishingOverlaySync';
import { useWindowPinSync } from '@/hooks/useWindowPinSync';
import {
  initializeExploration,
  monitorExploration,
  setExplorationEnabled,
  useExplorationStore,
} from '@/services/explorationService';
import { refreshBackendStates } from '@/services/taskRuntimeSync';
import { monitorIdleRelease } from '@/services/idleReleaseService';
import { explorationFeatures } from '@/types/exploration';
import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import {
  useAppStore,
  flushPendingConfig,
  flushSaveConfig,
  hasPendingConfigSave,
} from '@/stores/appStore';
import { ShellProvider } from '@/components/shell/ShellContext';
import { DesktopAppShell } from '@/components/shell/DesktopAppShell';
import { DesktopMainWorkspace } from '@/components/shell/DesktopMainWorkspace';
import type { BadPathType } from '@/components';
import {
  autoLoadInterface,
  loadConfig,
  needsConfigRefresh,
  refreshConfiguration,
  configChange,
  type ConfigEvent,
  resolveI18nText,
  maaService,
} from '@/services';
import type { ConfigRecoveryNotice } from '@/services';
import { clearIconDataUrlCache, loadIconAsDataUrl } from '@/services/contentResolver';
import * as wsService from '@/services/wsService';
import {
  peekUpdateCompleteInfo,
  getLastSeenAppVersion,
  setLastSeenAppVersion,
  resolveUpdateCompletion,
  getPendingUpdateInfo,
  clearPendingUpdateInfo,
  isDebugVersion,
} from '@/services/updateService';
import {
  checkForSilentUpdate,
  MANDATORY_AUTO_UPDATE_INTERVAL_MINUTES,
  scheduleAutoUpdateChecks,
  tryAutoInstallUpdate,
} from '@/services/silentUpdater';
import { initTelemetry, isTelemetryBlockedByBuild } from '@/services/telemetryService';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { taskStartService } from '@/services/taskStartService';
import { sendQqStats, type QqStatsKind } from '@/utils/qqStatsReport';
import { useShallow } from 'zustand/react/shallow';
import { bindGlobalHotkeys, isGlobalHotkeyActive } from '@/services/globalHotkeys';
import { logClientDiagnosticContext, loggers } from '@/utils/logger';
import { collectRuntimeDiagnosticContext } from '@/utils/diagnosticContext';
import { getApiBase } from '@/utils/backendApi';
import { getAllLogsFromBackend, type LogEntryDto } from '@/utils/logStdout';
import { cleanupExpiredLogs, cleanupOrphanCache, trimLogBudgets } from '@/utils/logRetention';
import { useMaaCallbackLogger, useMaaAgentLogger } from '@/utils/useMaaCallbackLogger';
import { subscribeBackendEvent } from '@/utils/backendEvent';
import i18n, { getInterfaceLangKey } from '@/i18n';
import { applyTheme, resolveThemeMode, registerCustomAccent, clearCustomAccents } from '@/themes';
import { isWeixinLab, restoreWeixinSession } from '@/utils/weixinSession';
import { Toaster, toast } from 'sonner';
import { loadWebUIAppearance, loadWebUILayout } from '@/services/appearanceStorage';
import {
  STARTUP_FREE_NOTICE_LOG_ID,
  clearPersistedRuntimeLogs,
  flushPersistedRuntimeLogs,
  loadPersistedRuntimeLogs,
  mergeRuntimeLogs,
  persistRuntimeLogs,
} from '@/utils/runtimeLogPersistence';
import {
  isTauri,
  isValidWindowSize,
  setWindowTitle,
  setWindowSize,
  setWindowPosition,
  getWindowSize,
  getWindowPosition,
  focusWindow,
  showWindow,
} from '@/utils/windowUtils';
import { resolveRestoredWindowBounds } from '@/utils/windowBounds';
import { loadLastPage } from '@/utils/pageMemory';
import { LoadingScreen } from './components/app';
import { useAggregatorItemSubscriptionNotifier } from '@/components/app/subscriptionNotifications/useAggregatorItemSubscriptionNotifier';
import { useAggregatorVegetablePriceSubscriptionNotifier } from '@/components/app/subscriptionNotifications/useAggregatorVegetablePriceSubscriptionNotifier';
import { DebugOverlaySyncBridge } from '@/components/DebugOverlaySyncBridge';
import { RadiantCatchAurora } from '@/components/RadiantCatchAurora';

/** Keep in step with SETUP_VERSION in FirstRunSetup, which stays lazily loaded. */
const SETUP_VERSION = 1;
import { startGlobalCallbackListener } from './components/connection/callbackCache';
import { defaultConfig, defaultWindowSize, isValidMxuConfig } from '@/types/config';

const log = loggers.app;

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

type LoadingState = 'loading' | 'success' | 'error';

// 页面过渡动画时长（ms）
const PAGE_TRANSITION_DURATION = 120;

const LazySettingsPage = lazy(async () => {
  const module = await import('@/components/SettingsPage');
  return { default: module.SettingsPage };
});

const LazyTaskStatsPage = lazy(async () => {
  const module = await import('@/components/TaskStatsPage');
  return { default: module.TaskStatsPage };
});
const LazyAggregatorPage = lazy(() => import('@/components/AggregatorPage'));

const LazyAutoWelcomeDialog = lazy(async () => {
  const module = await import('@/components/WelcomeDialog');
  return { default: module.AutoWelcomeDialog };
});

const LazyInstallConfirmModal = lazy(async () => {
  const module = await import('@/components/InstallConfirmModal');
  return { default: module.InstallConfirmModal };
});

const LazyVCRedistModal = lazy(async () => {
  const module = await import('@/components/VCRedistModal');
  return { default: module.VCRedistModal };
});

const LazyFirstRunSetup = lazy(async () => {
  const module = await import('@/components/FirstRunSetup');
  return { default: module.FirstRunSetup };
});

const LazyOnboardingOverlay = lazy(async () => {
  const module = await import('@/components/OnboardingOverlay');
  return { default: module.OnboardingOverlay };
});

const LazyBadPathModal = lazy(async () => {
  const module = await import('@/components/BadPathModal');
  return { default: module.BadPathModal };
});

const LazyVersionWarningModal = lazy(async () => {
  const module = await import('./components/app/VersionWarningModal');
  return { default: module.VersionWarningModal };
});

function App() {
  const logRetentionDays = useAppStore((state) => state.logRetentionDays);
  const anyInstanceRunning = useAppStore((state) => state.instances.some((instance) => instance.isRunning));
  const explorationEnabled = useExplorationStore((state) => state.enabled);
  const anyAutomationActive = anyInstanceRunning || explorationEnabled;
  const wasAutomationActiveRef = useRef(false);
  useEffect(() => {
    const refresh = () => void useAccountStateStore.getState().refresh().catch(() => {});
    refresh();
    const timer = window.setInterval(refresh, 10000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, []);
  useEffect(() => monitorExploration(), []);
  useEffect(() => monitorIdleRelease(), []);
  const [loadingState, setLoadingState] = useState<LoadingState>('loading');
  useEffect(() => {
    if (isTauri() || loadingState !== 'success') return;
    wsService.connect();
    return wsService.disconnect;
  }, [loadingState]);
  useEffect(() => {
    if (loadingState !== 'success') return;
    const stop = useIntegrityStore.getState().initListener();
    void useIntegrityStore.getState().refresh();
    return stop;
  }, [loadingState]);
  useFishingOverlaySync(loadingState === 'success');
  useWindowPinSync(loadingState === 'success');
  useEffect(() => {
    if (loadingState !== 'success' || !isTauri()) return;
    const runLogMaintenance = async () => {
      await cleanupExpiredLogs();
      await trimLogBudgets();
    };
    void runLogMaintenance();
    const timer = window.setInterval(() => { void runLogMaintenance(); }, 20 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [loadingState, logRetentionDays]);
  useEffect(() => {
    const wasActive = wasAutomationActiveRef.current;
    wasAutomationActiveRef.current = anyAutomationActive;
    if (wasActive && !anyAutomationActive && loadingState === 'success' && isTauri()) {
      void trimLogBudgets();
    }
  }, [anyAutomationActive, loadingState]);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [versionWarning, setVersionWarning] = useState<{ current: string; minimum: string } | null>(
    null,
  );
  const [showVCRedistModal, setShowVCRedistModal] = useState(false);
  const [showBadPathModal, setShowBadPathModal] = useState(false);
  const [badPathType, setBadPathType] = useState<BadPathType>('root');
  const [backgroundImageDataUrl, setBackgroundImageDataUrl] = useState<string | undefined>(
    undefined,
  );
  const blobUrlRef = useRef<string | undefined>(undefined);

  // 页面过渡状态
  const [isSettingsExiting, setIsSettingsExiting] = useState(false);

  const { t } = useTranslation();

  // 启用 MAA 回调日志监听
  useMaaCallbackLogger();
  useAggregatorItemSubscriptionNotifier();
  useAggregatorVegetablePriceSubscriptionNotifier();
  useMaaAgentLogger();

  useEffect(() => {
    void startGlobalCallbackListener().catch(() => {});
  }, []);

  // QQ 统计指令：用内置的钓鱼小结格式生成并回发
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<{ kind?: QqStatsKind; requestId?: string }>('qq-stats-request', (event) => {
      const kind = event.payload?.kind;
      const requestId = event.payload?.requestId;
      if (!kind || !requestId) return;
      void sendQqStats(kind, requestId).catch((err) => log.error('统计指令处理失败', err));
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // QQ 指令：切换到指定自动流，并走和点击「开始任务」一样的启动流程
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<{ instanceId?: string; requestId?: string }>('qq-command-start', (event) => {
      const id = event.payload?.instanceId;
      const requestId = event.payload?.requestId;
      if (!id || !requestId) return;
      void (async () => {
        const state = useAppStore.getState();
        const target = state.instances.find((inst) => inst.id === id);
        if (!target) {
          await invoke('qq_start_result', {
            requestId,
            status: 'failed',
            reason: 'missing',
          }).catch(() => {});
          return;
        }
        // 执行前复核请求仍有效：未过期、开关打开、绑定未换、实例仍存在。
        const allowed = await invoke<boolean>('qq_start_check', { requestId }).catch(() => false);
        if (!allowed) {
          log.warn('QQ 启动请求已过期或失效，已取消执行');
          return;
        }
        state.setActiveInstance(id);
        state.setCurrentPage('main');
        const stillAllowed = await invoke<boolean>('qq_start_check', { requestId }).catch(() => false);
        if (!stillAllowed) {
          log.warn('QQ 启动请求在切换界面前后失效，已取消执行');
          return;
        }
        try {
          const outcome = await taskStartService.startWithPreflight(target, { requestId });
          log.info(`QQ 指令启动 ${target.name}: ${outcome.status}`);
          try {
            await invoke('qq_start_result', {
              requestId,
              status: outcome.status,
              reason: outcome.status === 'failed' ? outcome.reason : undefined,
            });
          } catch (receiptError) {
            log.warn(`QQ 指令启动回执发送失败 ${target.name}`, receiptError);
          }
        } catch (err) {
          log.error(`QQ 指令启动 ${target.name} 失败`, err);
          try {
            await invoke('qq_start_result', {
              requestId,
              status: 'failed',
              reason: 'start',
            });
          } catch (receiptError) {
            log.warn(`QQ 指令失败回执发送失败 ${target.name}`, receiptError);
          }
        }
      })();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const {
    setProjectInterface,
    setInterfaceTranslations,
    setBasePath,
    setDataPath,
    setBackendOS,
    setConfigPersistenceReady,
    basePath,
    importConfig,
    setLockedSecretStatus,
    createInstance,
    theme,
    interfaceMotionEnabled,
    currentPage,
    setCurrentPage,
    projectInterface,
    interfaceTranslations,
    language,
    sidePanelExpanded: _sidePanelExpanded,
    setWindowSize: setWindowSizeStore,
    setWindowPosition: setWindowPositionStore,
    setUpdateInfo,
    restoreBackendStates,
    setDownloadStatus,
    setDownloadSavePath,
    setJustUpdatedInfo,
    setShowInstallConfirmModal,
    showInstallConfirmModal,
    installStatus,
    showAddTaskPanel,
    setShowAddTaskPanel,
    rightPanelWidth: _rightPanelWidth,
    rightPanelCollapsed: _rightPanelCollapsed,
    setRightPanelWidth: _setRightPanelWidth,
    setRightPanelCollapsed: _setRightPanelCollapsed,
    onboardingCompleted,
    setupVersion,
    backgroundImage,
    backgroundOpacity,
  } = useAppStore(
    useShallow((state) => ({
      setProjectInterface: state.setProjectInterface,
      setInterfaceTranslations: state.setInterfaceTranslations,
      setBasePath: state.setBasePath,
      setDataPath: state.setDataPath,
      setBackendOS: state.setBackendOS,
      setConfigPersistenceReady: state.setConfigPersistenceReady,
      basePath: state.basePath,
      importConfig: state.importConfig,
      setLockedSecretStatus: state.setLockedSecretStatus,
      createInstance: state.createInstance,
      theme: state.theme,
      interfaceMotionEnabled: state.interfaceMotionEnabled,
      currentPage: state.currentPage,
      setCurrentPage: state.setCurrentPage,
      projectInterface: state.projectInterface,
      interfaceTranslations: state.interfaceTranslations,
      language: state.language,
      sidePanelExpanded: state.sidePanelExpanded,
      setWindowSize: state.setWindowSize,
      setWindowPosition: state.setWindowPosition,
      setUpdateInfo: state.setUpdateInfo,
      restoreBackendStates: state.restoreBackendStates,
      setDownloadStatus: state.setDownloadStatus,
      setDownloadSavePath: state.setDownloadSavePath,
      setJustUpdatedInfo: state.setJustUpdatedInfo,
      setShowInstallConfirmModal: state.setShowInstallConfirmModal,
      showInstallConfirmModal: state.showInstallConfirmModal,
      installStatus: state.installStatus,
      showAddTaskPanel: state.showAddTaskPanel,
      setShowAddTaskPanel: state.setShowAddTaskPanel,
      rightPanelWidth: state.rightPanelWidth,
      rightPanelCollapsed: state.rightPanelCollapsed,
      setRightPanelWidth: state.setRightPanelWidth,
      setRightPanelCollapsed: state.setRightPanelCollapsed,
      onboardingCompleted: state.onboardingCompleted,
      setupVersion: state.setupVersion,
      backgroundImage: state.backgroundImage,
      backgroundOpacity: state.backgroundOpacity,
    })),
  );

  // 转换背景图片为 Blob URL
  useEffect(() => {
    if (!backgroundImage) {
      // 无背景图：清理旧 blob URL
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = undefined;
      }
      setBackgroundImageDataUrl(undefined);
      return;
    }

    let cancelled = false;

    const loadBackgroundImage = async () => {
      try {
        let fileData: Uint8Array;
        let ext: string;

        if (isTauri()) {
          const { readFile } = await import('@tauri-apps/plugin-fs');
          fileData = /^[a-f0-9]{64}\.\w+$/i.test(backgroundImage)
            ? new Uint8Array(await invoke<ArrayBuffer>('read_background', { name: backgroundImage }))
            : await readFile(backgroundImage);
          ext = backgroundImage.split('.').pop()?.toLowerCase() || 'png';
        } else {
          const suffix = /^[a-f0-9]{64}\.\w+$/i.test(backgroundImage) ? `?name=${backgroundImage}` : '';
          const resp = await fetch(`${getApiBase()}/background-image${suffix}`);
          if (!resp.ok) {
            setBackgroundImageDataUrl(undefined);
            return;
          }
          const buffer = await resp.arrayBuffer();
          fileData = new Uint8Array(buffer);
          const ct = resp.headers.get('content-type') || 'image/png';
          ext = ct.split('/').pop()?.split(';')[0] || 'png';
        }

        if (cancelled) return;

        const mimeMap: Record<string, string> = {
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          webp: 'image/webp',
          gif: 'image/gif',
        };
        const mimeType = mimeMap[ext] || 'image/png';

        const arrayBuffer = new ArrayBuffer(fileData.byteLength);
        new Uint8Array(arrayBuffer).set(fileData);
        const blob = new Blob([arrayBuffer], { type: mimeType });
        const blobUrl = URL.createObjectURL(blob);

        if (blobUrlRef.current) {
          URL.revokeObjectURL(blobUrlRef.current);
        }
        blobUrlRef.current = blobUrl;
        setBackgroundImageDataUrl(blobUrl);
      } catch (err) {
        if (!cancelled) {
          log.warn('Failed to load background image:', err);
          setBackgroundImageDataUrl(undefined);
        }
      }
    };

    loadBackgroundImage();

    return () => {
      cancelled = true;
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = undefined;
      }
    };
  }, [backgroundImage]);

  // 带退出动画的设置页面关闭
  const closeSettingsWithAnimation = useCallback(() => {
    setIsSettingsExiting(true);
    setTimeout(() => {
      setCurrentPage('main');
      setIsSettingsExiting(false);
    }, PAGE_TRANSITION_DURATION);
  }, [setCurrentPage]);

  const initialized = useRef(false);
  // 启动阶段（LoadingScreen）与主界面是两棵不同的树，Toaster 会随切换重挂；
  // 加载期间弹出的 toast 会随之丢失，因此先记录，等主界面挂载后再提示。
  const pendingLockedBannerRef = useRef(0);
  const pendingRecoveryRef = useRef<ConfigRecoveryNotice | null>(null);
  const [updateStartupReady, setUpdateStartupReady] = useState(false);

  useEffect(() => {
    if (loadingState !== 'success') return;
    const lockedCount = pendingLockedBannerRef.current;
    if (lockedCount > 0) {
      pendingLockedBannerRef.current = 0;
      toast.warning(
        i18n.t('config.lockedSecretsBanner', { count: lockedCount }),
        isTauri()
          ? {
              duration: 10000,
              action: {
                label: i18n.t('config.resetLockedSecretsButton'),
                onClick: () => {
                  useAppStore.getState().setSettingsTargetSection('notification');
                  useAppStore.getState().setCurrentPage('settings');
                },
              },
            }
          : undefined,
      );
    }
    const recovery = pendingRecoveryRef.current;
    if (recovery) {
      pendingRecoveryRef.current = null;
      if (recovery.kind === 'restored') {
        toast.warning(
          i18n.t('config.recoveredFromBackup', { time: recovery.backupTime ?? '' }),
        );
      } else {
        toast.error(i18n.t('config.recoveryFailed'));
      }
    }
  }, [loadingState]);
  useEffect(() => {
    if (
      !updateStartupReady
      || loadingState !== 'success'
      || !isTauri()
      || import.meta.env.DEV
      || isDebugVersion(projectInterface?.version)
    ) {
      return;
    }

    return scheduleAutoUpdateChecks(
      () => checkForSilentUpdate(),
      MANDATORY_AUTO_UPDATE_INTERVAL_MINUTES,
    );
  }, [
    updateStartupReady,
    loadingState,
    projectInterface?.version,
  ]);

  // 监听任务 / 常驻辅助空闲与更新下载完成，空闲后自动安装并重启
  useEffect(() => {
    if (!isTauri() || import.meta.env.DEV || isDebugVersion(projectInterface?.version)) {
      return;
    }
    const unsubApp = useAppStore.subscribe((state, prev) => {
      const wasRunning = prev.instances.some((i) => i.isRunning);
      const nowRunning = state.instances.some((i) => i.isRunning);
      const downloadJustCompleted =
        prev.downloadStatus !== 'completed' && state.downloadStatus === 'completed';
      if ((wasRunning && !nowRunning) || downloadJustCompleted) {
        void tryAutoInstallUpdate();
      }
    });
    const unsubExploration = useExplorationStore.subscribe((state, prev) => {
      const wasBusy = prev.status === 'running' || prev.status === 'starting' || prev.status === 'stopping';
      const nowBusy = state.status === 'running' || state.status === 'starting' || state.status === 'stopping';
      if (wasBusy && !nowBusy) {
        void tryAutoInstallUpdate();
      }
    });
    // 兜底覆盖钓鱼/窗口保留等非 Store 繁忙态释放后的自动安装
    const idlePoll = window.setInterval(() => {
      const state = useAppStore.getState();
      if (state.downloadStatus === 'completed' && state.installStatus === 'idle') {
        void tryAutoInstallUpdate();
      }
    }, 3000);
    return () => {
      unsubApp();
      unsubExploration();
      window.clearInterval(idlePoll);
    };
  }, [projectInterface?.version]);

  // 设置窗口标题（根据 ProjectInterface V2 协议）
  useEffect(() => {
    if (!projectInterface) return;

    const langKey = getInterfaceLangKey(language);
    const translations = interfaceTranslations[langKey];

    // 优先使用 title 字段（支持国际化），否则使用 name + version
    // 注意：协议规定 title 默认为 name + version，不是 label + version
    let title: string;
    if (projectInterface.title) {
      title = resolveI18nText(projectInterface.title, translations);
    } else {
      const version = projectInterface.version;
      title = version ? `${projectInterface.name} ${version}` : projectInterface.name;
    }

    setWindowTitle(title);

    // 同时更新托盘 tooltip（只显示项目名称）
    if (isTauri()) {
      invoke('update_tray_tooltip', { tooltip: projectInterface.name }).catch((err) => {
        log.warn('设置托盘 tooltip 失败:', err);
      });
    }
  }, [projectInterface, language, interfaceTranslations]);

  // 同步托盘右键菜单文案到当前语言
  useEffect(() => {
    if (!isTauri()) return;
    invoke('update_tray_menu', {
      show: t('tray.showWindow'),
      start: t('tray.startTasks'),
      stop: t('tray.stopTasks'),
      restore: t('windowPin.disableClickThrough'),
      quit: t('tray.quit'),
    }).catch((err) => {
      log.warn('更新托盘菜单语言失败:', err);
    });
  }, [language, t]);

  // 设置窗口图标（根据 ProjectInterface V2 协议）
  useEffect(() => {
    if (!projectInterface?.icon) return;

    const langKey = getInterfaceLangKey(language);
    const translations = interfaceTranslations[langKey];

    // icon 字段支持国际化
    const iconPath = resolveI18nText(projectInterface.icon, translations);
    if (!iconPath) return;

    if (isTauri()) {
      // Tauri 环境：设置窗口图标和托盘图标
      const fullIconPath = `${basePath}/${iconPath}`;

      const setIcon = async () => {
        try {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          const currentWindow = getCurrentWindow();
          await currentWindow.setIcon(fullIconPath);
          log.info('窗口图标已设置:', fullIconPath);
        } catch (err) {
          log.warn('设置窗口图标失败:', err);
        }

        try {
          await invoke('update_tray_icon', { iconPath: fullIconPath });
        } catch (err) {
          log.warn('设置托盘图标失败:', err);
        }
      };

      setIcon();
    } else {
      // 浏览器环境：更新 <link rel="icon"> favicon
      loadIconAsDataUrl(projectInterface.icon, basePath, translations).then((url) => {
        if (!url) return;
        let link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
        if (!link) {
          link = document.createElement('link');
          link.rel = 'icon';
          document.head.appendChild(link);
        }
        link.href = url;
      });
    }
  }, [projectInterface, language, interfaceTranslations, basePath]);

  // 加载 interface.json 和配置文件
  const loadInterface = async () => {
    // 加载期间先禁止自动持久化，避免空状态误写回配置文件
    setConfigPersistenceReady(false);
    setLoadingState('loading');
    setErrorMessage('');

    try {
      log.info('加载 interface.json...');
      const result = await autoLoadInterface();
      setProjectInterface(result.interface);
      // 资源目录可能被换掉：先失效图标 data URL 缓存，避免复用旧资源包的图标
      clearIconDataUrlCache();
      setBasePath(result.basePath);
      setDataPath(result.dataPath);
      // 缓存后端真实 OS/架构，供控制器过滤、更新资产匹配、useCmd 开关等消费
      if (result.backendOS) setBackendOS(result.backendOS, result.backendArch ?? '');

      // 设置翻译
      for (const [lang, trans] of Object.entries(result.translations)) {
        setInterfaceTranslations(lang, trans);
      }

      // 加载用户配置（mxu-{项目名}.json）- 从数据目录加载
      const projectName = result.interface.name;
      const loaded = await loadConfig(result.dataPath, projectName);
      let config = loaded.config;

      // loadConfig 已保证返回结构有效，这里再兜一层，避免任何路径把非法值传到下游
      if (!isValidMxuConfig(config)) {
        log.error('配置结构异常，回退到默认配置');
        config = defaultConfig;
      }

      setLockedSecretStatus({
        lockedSecrets: loaded.lockedSecrets,
        storeError: loaded.storeError,
      });

      let recovery: ConfigRecoveryNotice | null = null;
      if (isTauri()) {
        try {
          recovery = await invoke<ConfigRecoveryNotice | null>(
            'take_config_recovery_notice',
          );
        } catch (err) {
          log.debug('获取后端配置自愈通知失败:', err);
        }
      }
      if (recovery) {
        pendingRecoveryRef.current = recovery;
      }

      pendingLockedBannerRef.current = loaded.lockedSecrets.length;

      // 应用配置（含空实例但存在锁定项/外部通知/全局选项的场景）
      const shouldImport =
        config.instances.length > 0 ||
        (config.recentlyClosed?.length ?? 0) > 0 ||
        loaded.lockedSecrets.length > 0 ||
        (config.settings.externalNotification?.configs?.length ?? 0) > 0 ||
        Object.keys(config.globalOptionValues ?? {}).length > 0;
      const migratedFlows = shouldImport ? importConfig(config) : [];

      // 初始化匿名遥测（仅当 interface 声明了 telemetry.sentry.dsn 且非调试 / 开发版本）
      // 即便用户当前关闭，也传入配置以便后端缓存，用户在设置中开启时无需重启
      const sentryCfg = result.interface.telemetry?.sentry;
      if (sentryCfg?.dsn && !isTelemetryBlockedByBuild(result.interface)) {
        const mxuVersion = typeof __MXU_VERSION__ !== 'undefined' ? __MXU_VERSION__ : '0.0.0';
        const appName = result.interface.name;
        const appVersion = result.interface.version ?? '0.0.0';
        const channel = config.settings.mirrorChyan?.channel ?? 'production';
        void initTelemetry({
          dsn: sentryCfg.dsn,
          enabled: config.settings.helpImproveSoftware ?? true,
          routeTelemetryEnabled: false,
          release: `MXU@${mxuVersion}+${appName}@${appVersion}`,
          environment: sentryCfg.environment ?? channel,
          tracing: sentryCfg.tracing ?? true,
          tracesSampleRate: sentryCfg.traces_sample_rate ?? 1.0,
          nodeTraceSampleRate: sentryCfg.node_trace_sample_rate ?? 1.0,
          failureAttachmentsSampleRate: sentryCfg.failure_attachments_sample_rate ?? 1.0,
          failureUploadEndpoint: sentryCfg.failure_upload_endpoint ?? '',
          appName,
          appVersion,
          mxuVersion,
        });
      }

      // 应用保存的窗口大小和位置（按目标显示器 workArea 钳制尺寸与坐标，避免越界或被任务栏遮挡）
      if (isTauri()) {
        try {
          const { getCurrentWindow, availableMonitors, primaryMonitor } = await import(
            '@tauri-apps/api/window'
          );
          const currentWindow = getCurrentWindow();
          const [monitors, primary, frameInset] = await Promise.all([
            availableMonitors(),
            primaryMonitor().catch(() => null),
            Promise.all([currentWindow.outerSize(), currentWindow.innerSize()])
              .then(([outer, inner]) => ({
                width: Math.max(0, outer.width - inner.width),
                height: Math.max(0, outer.height - inner.height),
              }))
              .catch(() => ({ width: 0, height: 0 })),
          ]);
          const bounds = resolveRestoredWindowBounds({
            savedSize: config.settings.windowSize,
            savedPosition: config.settings.windowPosition,
            defaultSize: defaultWindowSize,
            monitors,
            primaryMonitor: primary,
            frameInset,
          });

          if (
            config.settings.windowSize &&
            !isValidWindowSize(config.settings.windowSize.width, config.settings.windowSize.height)
          ) {
            log.warn('保存的窗口大小无效，已回退默认值:', config.settings.windowSize);
          }

          await setWindowSize(bounds.size.width, bounds.size.height, { allowBelowMin: true });
          if (bounds.sizeAdjusted) {
            setWindowSizeStore(bounds.size);
          }

          if (bounds.position) {
            await setWindowPosition(bounds.position.x, bounds.position.y);
            if (bounds.centered) {
              setWindowPositionStore(undefined);
            } else if (bounds.positionAdjusted) {
              setWindowPositionStore(bounds.position);
            }
          } else {
            await getCurrentWindow().center();
            setWindowPositionStore(undefined);
          }
        } catch (err) {
          log.warn('恢复窗口大小或位置失败，回退默认尺寸并居中显示:', err);
          const fallbackSize =
            config.settings.windowSize &&
            isValidWindowSize(config.settings.windowSize.width, config.settings.windowSize.height)
              ? config.settings.windowSize
              : defaultWindowSize;
          if (fallbackSize === defaultWindowSize && config.settings.windowSize) {
            setWindowSizeStore(defaultWindowSize);
          }
          await setWindowSize(fallbackSize.width, fallbackSize.height);
          try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            await getCurrentWindow().center();
            setWindowPositionStore(undefined);
          } catch {
            // 浏览器环境忽略
          }
        }
      } else if (config.settings.windowSize) {
        const { width, height } = config.settings.windowSize;
        if (!isValidWindowSize(width, height)) {
          log.warn('保存的窗口大小无效，已回退默认值:', { width, height });
          setWindowSizeStore(defaultWindowSize);
        }
      }

      // 主题已应用、窗口已定位，检查是否为自启动；自启动时默认保持隐藏
      let isAutoStart = false;
      if (isTauri()) {
        try {
          isAutoStart = await invoke<boolean>('is_autostart');
          if (isAutoStart) {
            useAppStore.getState().setIsAutoStartMode(true);
          }
        } catch (err) {
          log.warn('检查开机自启动状态失败:', err);
        }
      }

      if (!isAutoStart) {
        showWindow();
      } else if (isTauri()) {
        try {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          await getCurrentWindow().hide();
          log.info('自启动模式：启动时保持主窗口隐藏');
        } catch (err) {
          log.warn('自启动时隐藏主窗口失败:', err);
        }
      }

      // 从后端恢复 MAA 运行时状态（连接状态、资源加载状态、设备缓存等）
      try {
        const backendStates = await maaService.getAllStates();
        if (backendStates) {
          restoreBackendStates(backendStates);
          log.info('已恢复后端状态:', Object.keys(backendStates.instances).length, '个实例');
        }
      } catch (err) {
        log.warn('恢复后端状态失败:', err);
      }

      // 从后端恢复运行日志（跨页面刷新持久化）
      try {
        const backendLogs: Record<string, LogEntryDto[]> = await getAllLogsFromBackend().catch((error) => {
          log.warn('读取运行日志缓冲区失败:', error);
          return {};
        });
        const store = useAppStore.getState();
        const restoredBackendLogs: Record<string, import('@/stores/types').LogEntry[]> = {};
        for (const [instanceId, entries] of Object.entries(backendLogs || {})) {
          restoredBackendLogs[instanceId] = entries.map((e) => ({
            id: e.id,
            timestamp: new Date(e.timestamp),
            type: e.type as import('@/stores/types').LogType,
            message: e.message,
            html: e.html,
          }));
        }

        // A browser reload attaches to an existing host. Only a desktop launch
        // may clear the shared buffer, which other clients can still be reading.
        if (store.autoClearLogsOnLaunch && isTauri()) {
          for (const instanceId of new Set([
            ...Object.keys(backendLogs || {}), ...Object.keys(store.instanceLogs),
          ])) {
            store.clearLogs(instanceId);
          }
          clearPersistedRuntimeLogs();
          log.info('已清空前端日志展示');
        } else {
          if (store.autoClearLogsOnLaunch) clearPersistedRuntimeLogs();
          const restoredPersistentLogs = store.autoClearLogsOnLaunch
            ? {}
            : loadPersistedRuntimeLogs(store.maxLogsPerInstance);
          const mergedLogs = mergeRuntimeLogs(
            store.maxLogsPerInstance,
            store.instanceLogs,
            restoredBackendLogs,
            restoredPersistentLogs,
          );
          if (Object.keys(mergedLogs).length > 0) {
            useAppStore.setState({
              instanceLogs: mergedLogs,
            });
            persistRuntimeLogs(mergedLogs, store.maxLogsPerInstance);
            log.info('Restored runtime logs', Object.keys(mergedLogs).length, 'instances');
          }
        }
      } catch (err) {
        log.warn('恢复运行日志失败:', err);
      }

      // 每次启动在运行日志首行展示免费开源防骗声明（按固定 ID 去重，避免跨会话堆积）
      {
        const latestStore = useAppStore.getState();
        const instanceIds = latestStore.instances.map((item) => item.id);
        if (instanceIds.length > 0) {
          const noticeMessage = i18n.t('logs.freeOpenSourceNotice');
          const noticeTimestamp = new Date();
          const rawLimit = Number.isFinite(latestStore.maxLogsPerInstance)
            ? latestStore.maxLogsPerInstance
            : 500;
          const limit = Math.min(10000, Math.max(100, Math.floor(rawLimit)));
          const nextLogs = { ...latestStore.instanceLogs };
          for (const instanceId of instanceIds) {
            const existing = (nextLogs[instanceId] || []).filter(
              (entry) => entry.id !== STARTUP_FREE_NOTICE_LOG_ID,
            );
            nextLogs[instanceId] = [
              ...existing,
              {
                id: STARTUP_FREE_NOTICE_LOG_ID,
                timestamp: noticeTimestamp,
                type: 'warning' as const,
                message: noticeMessage,
              },
            ].slice(-limit);
          }
          useAppStore.setState({ instanceLogs: nextLogs });
        }
      }

      // 检查 MaaFramework 版本兼容性
      try {
        await maaService.init();
        const versionCheck = await maaService.checkVersion();
        if (!versionCheck.is_compatible) {
          log.warn(
            'MaaFramework 版本过低:',
            versionCheck.current,
            '< 最低要求:',
            versionCheck.minimum,
          );
          setVersionWarning({
            current: versionCheck.current,
            minimum: versionCheck.minimum,
          });
        }
      } catch (err) {
        log.warn('版本检查失败:', err);
        if (isTauri()) {
          try {
            const failure = await invoke<{ message: string; recovery: string } | null>(
              'get_maa_library_failure',
            );
            // The VC++ installer has its own existing dialog. Other causes get
            // a concise notice and a recovery action appropriate to that cause.
            if (failure && failure.recovery !== 'install_vcredist') {
              toast.error(failure.message, {
                id: 'maafw-load-failure',
                duration: Infinity,
                action: failure.recovery === 'download_full_package'
                  ? {
                    label: t('framework.downloadFullPackage', '下载完整包'),
                    onClick: () => {
                      void import('@tauri-apps/plugin-opener')
                        .then(({ openUrl }) => openUrl('https://github.com/architect9331/MaaPetit/releases'))
                        .catch((error) => log.warn('打开下载页面失败:', error));
                    },
                  }
                  : {
                    label: t('common.retry', '重试'),
                    onClick: () => {
                      void maaService.init()
                        .then(() => toast.success(t('framework.loaded', '框架加载成功')))
                        .catch((error) => toast.error(String(error)));
                    },
                  },
              });
            }
          } catch (error) {
            log.warn('读取框架加载诊断失败:', error);
          }
        }
      }

      if (isTauri() && !isWeixinLab() && !await restoreWeixinSession()) {
        toast.error('微信绑定恢复失败，请在通知设置中重试。');
      }
      log.info('加载完成, 项目:', result.interface.name);
      setLoadingState('success');
      // 浏览器 Web 端刷新后恢复当前标签页页面；必须等 interface / 配置加载完成，
      // 避免初始化或报错阶段被 settings / statistics 页面绕过 LoadingScreen。
      if (!isTauri()) {
        const lastPage = loadLastPage();
        if (lastPage) setCurrentPage(lastPage);
      }
      // 完成配置加载后，允许后续状态变更自动保存
      setConfigPersistenceReady(true);
      if (migratedFlows.length > 0) {
        if (isTauri()) flushSaveConfig();
        toast.warning(t('config.spotFishingRetired', { names: migratedFlows.join(', ') }), {
          duration: 12000,
        });
      }
      // 白名单环境与客户端配置摘要：写入会话日志，导出时再由 Rust 写入清单。
      void collectRuntimeDiagnosticContext()
        .then((snapshot) => logClientDiagnosticContext(snapshot))
        .catch((err) => log.warn('采集排障环境快照失败:', err));
      if (isTauri()) {
        initializeExploration(useAppStore.getState().explorationEnabled);
      }

      // 检查是否缺少 VC++ 运行库
      checkVCRedistMissing();

      // 预设初始化：新用户由首次引导（FirstRunSetup）第 2 步自主选择要创建的预设实例；
      // 老用户升级且尚未完成预设初始化时，自动为每个预设创建一个 tab
      setTimeout(() => {
        const storeState = useAppStore.getState();
        const currentInstances = storeState.instances;
        const pi = storeState.projectInterface;
        const presets = pi?.preset;
        const waitingForFirstRunWizard =
          storeState.setupVersion < SETUP_VERSION &&
          !storeState.onboardingCompleted &&
          currentInstances.length === 0;

        if (waitingForFirstRunWizard) {
          return;
        }

        if (presets && presets.length > 0 && !storeState.presetInitialized) {
          // 有预设且尚未完成预设初始化 → 为每个预设创建一个 tab 并应用
          const langKey = getInterfaceLangKey(storeState.language);
          let firstInstanceId: string | null = null;
          for (const preset of presets) {
            const label = storeState.resolveI18nText(preset.label, langKey) || preset.name;
            const instanceId = storeState.createInstance(label, true, { blank: true });
            storeState.applyPreset(instanceId, preset.name);
            if (!firstInstanceId) firstInstanceId = instanceId;
          }
          // 创建完成后选中第一个预设 tab
          if (firstInstanceId) storeState.setActiveInstance(firstInstanceId);
          storeState.setPresetInitialized(true);
        } else if (currentInstances.length === 0) {
          // 无预设或已初始化且无实例 → 创建默认实例
          createInstance(t('instance.defaultName'));
        }
      }, 0);

      // The native host owns launch and scheduling. Reloads only restore selection.
      if (isTauri()) {
        const target = await invoke<string | null>('get_start_instance');
        const store = useAppStore.getState();
        if (target && store.instances.some(item => item.id === target)) {
          store.setActiveInstance(target);
        }
      }

      // Interactive startup alone consumes update notes. Unattended startup preserves them.
      const autoStart = useAppStore.getState().isAutoStartMode;
      const currentVersionNow = result.interface.version || '';
      if (!autoStart && currentVersionNow && !isDebugVersion(currentVersionNow)) {
        const pending = peekUpdateCompleteInfo();
        const lastSeen = getLastSeenAppVersion();
        let changelog = '';
        if (isTauri() && (!pending?.releaseNote || lastSeen !== currentVersionNow)) {
          try {
            changelog = await invoke<string>('read_local_file', { filename: 'CHANGELOG.md' });
          } catch {
            /* notes are optional */
          }
        }
        const complete = resolveUpdateCompletion(currentVersionNow, lastSeen, pending, changelog, false);
        if (complete) {
          setJustUpdatedInfo(complete);
          setShowInstallConfirmModal(true);
          clearPendingUpdateInfo();
        } else if (currentVersionNow && !isDebugVersion(currentVersionNow)) {
          setLastSeenAppVersion(currentVersionNow);
        }
      }

      // 检查是否有待安装的更新（上次下载完成但未安装）
      // 调试版本跳过待安装更新检测
      let pendingUpdatePath: string | null = null;
      let hasPendingUpdate = false;
      if (!isDebugVersion(result.interface.version)) {
        const pendingUpdate = await getPendingUpdateInfo(result.interface.version);
        if (pendingUpdate) {
          pendingUpdatePath = pendingUpdate.downloadSavePath ?? null;
          hasPendingUpdate = true;
          if (isTauri()) {
            void cleanupOrphanCache(pendingUpdatePath);
          }
          log.info('检测到待安装更新:', pendingUpdate.versionName);
          // 恢复更新状态
          setUpdateInfo({
            hasUpdate: true,
            versionName: pendingUpdate.versionName,
            releaseNote: pendingUpdate.releaseNote,
            channel: pendingUpdate.channel,
            fileSize: pendingUpdate.fileSize,
            updateType: pendingUpdate.updateType,
            downloadSource: pendingUpdate.downloadSource,
            fullPackage: pendingUpdate.fullPackage,
          });
          setDownloadSavePath(pendingUpdate.downloadSavePath);
          useAppStore.getState().resetInstallState();
          setDownloadStatus('completed');
        }
      }

      if (isTauri()) {
        void cleanupOrphanCache(pendingUpdatePath);
      }

      // 启动时若已有下载好的待安装包，先自动安装并重启到新版本再执行任务；失败或外部安装程序时再继续启动任务。
      if (hasPendingUpdate && isTauri() && !import.meta.env.DEV) {
        const installed = await tryAutoInstallUpdate();
        if (installed && useAppStore.getState().installStatus === 'completed') {
          return;
        }
      }

      setUpdateStartupReady(true);
    } catch (err) {
      log.error('加载 interface.json 失败:', err);
      setErrorMessage(err instanceof Error ? err.message : t('taskRuntime.loadFailed'));
      setLoadingState('error');
      // 加载失败时保持禁用自动持久化，防止错误状态覆盖用户配置
      setConfigPersistenceReady(false);
      // 加载失败也要显示窗口（展示错误界面）
      showWindow();
    }
  };

  // 初始化
  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;

    // WebUI 模式从 localStorage 加载独立的外观 & 布局偏好
    if (!isTauri()) {
      const localAppearance = loadWebUIAppearance();
      if (localAppearance) {
        clearCustomAccents();
        localAppearance.customAccents?.forEach((a) => registerCustomAccent(a));
        useAppStore.setState({
          theme: localAppearance.theme,
          accentColor: localAppearance.accentColor,
          language: localAppearance.language,
          backgroundImage: localAppearance.backgroundImage,
          backgroundOpacity: localAppearance.backgroundOpacity,
          customAccents: localAppearance.customAccents || [],
        });
      }
      const localLayout = loadWebUILayout();
      if (localLayout) {
        useAppStore.setState({
          sidePanelExpanded: localLayout.sidePanelExpanded,
          rightPanelWidth: localLayout.rightPanelWidth,
          rightPanelCollapsed: localLayout.rightPanelCollapsed,
          addTaskPanelHeight: localLayout.addTaskPanelHeight,
          connectionPanelExpanded: localLayout.connectionPanelExpanded,
          showOptionPreview: localLayout.showOptionPreview,
          ...(localLayout.windowSize && { windowSize: localLayout.windowSize }),
          ...(localLayout.windowPosition && { windowPosition: localLayout.windowPosition }),
        });
      }
    }
    const { theme: initialTheme, accentColor: initialAccent } = useAppStore.getState();
    const mode = resolveThemeMode(initialTheme);
    applyTheme(mode, initialAccent);

    // 先检查程序路径，有问题就弹窗不继续加载
    const initApp = async () => {
      if (isTauri()) {
        try {
          const pathIssue = await invoke<string | null>('check_exe_path');
          if (pathIssue === 'patch_overlay') {
            log.warn('检测到目录残留增量更新包标记 changes.json（疑似手动覆盖解压增量包）');
            toast.warning(
              t(
                'badPath.patchOverlayToast',
                '检测到目录残留增量包文件（changes.json），请使用软件内自动更新或下载完整包覆盖，避免文件错乱。',
              ),
              { id: 'patch-overlay-warning', duration: 12000 },
            );
          } else if (pathIssue) {
            log.warn('检测到程序路径或运行目录问题:', pathIssue);
            setBadPathType(pathIssue as BadPathType);
            setShowBadPathModal(true);
            // 路径或运行目录有问题就不继续加载了，但仍需显示窗口以呈现错误界面
            showWindow();
            return;
          }
        } catch (err) {
          log.warn('检查程序路径失败:', err);
        }
      }

      // 路径没问题，继续加载 interface
      loadInterface();
    };

    initApp();
  }, []);

  // beforeunload：刷新或关闭前刷盘，仅保存防抖窗口内尚未落盘的日志与脏配置
  useEffect(() => {
    const handleBeforeUnload = () => {
      flushPersistedRuntimeLogs();
      if (isTauri()) {
        // Tauri 环境：仅在存在防抖窗口内尚未落盘的修改时取消防抖并立即保存
        if (hasPendingConfigSave()) {
          flushSaveConfig();
        }
      } else {
        // 浏览器环境：仅在存在未落盘防抖修改时才用 sendBeacon / keepalive 刷盘，
        // 避免单纯刷新或关闭网页用旧内存快照覆盖桌面端配置并触发全局广播
        const config = flushPendingConfig();
        if (!config) return;
        const payload = JSON.stringify(configChange(config));
        const url = `${getApiBase()}/config`;
        const blob = new Blob([payload], { type: 'application/json' });
        const sent = navigator.sendBeacon?.(url, blob) ?? false;
        if (!sent) {
          void fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true,
          }).catch(() => {
            // 页面即将关闭，此处无法可靠恢复，静默忽略即可
          });
        }
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // 监听 config-changed 事件（其他客户端修改配置后重新拉取）
  // Tauri 桌面端通过 Tauri 事件接收，浏览器 WebUI 通过 WebSocket 接收
  useEffect(() => {
    let request = 0;
    const handleConfigChanged = async (event?: ConfigEvent) => {
      if (!needsConfigRefresh(event)) return;
      const generation = ++request;
      if (hasPendingConfigSave()) {
        log.debug('本端存在防抖窗口内尚未落盘的修改，跳过在途旧配置快照');
        return;
      }
      log.info('收到 config-changed（来自其他客户端），重新拉取配置...');
      try {
        const applied = await refreshConfiguration((config, status) => {
          if (generation !== request || hasPendingConfigSave()) return false;
          useAppStore.getState().setLockedSecretStatus(status);
          useAppStore.getState().importConfig(config, { preserveLocalState: true });
          return true;
        });
        if (!applied) return;
        // importConfig 后立即从后端刷新真实运行时状态
        await refreshBackendStates(true);
      } catch (err) {
        log.warn('重新拉取配置失败:', err);
      }
    };

    const conflict = () => {
      toast.warning(t('transfer.conflict'));
      void handleConfigChanged();
    };
    window.addEventListener('config-conflict', conflict);
    const unsubscribe = subscribeBackendEvent<ConfigEvent>(
      'config-changed-external',
      (event) => void handleConfigChanged(event),
      () => wsService.onConfigChanged(handleConfigChanged),
      (err) => log.warn('注册 config-changed 监听失败:', err),
    );
    return () => {
      ++request;
      window.removeEventListener('config-conflict', conflict);
      unsubscribe();
    };
  }, [refreshBackendStates, t]);

  // 监听 state-changed 事件（后端状态变更后通知刷新，包含任务进度更新）
  // Tauri 桌面端通过 Tauri 事件接收，浏览器 WebUI 通过 WebSocket 接收
  // 后端是单一真相来源，所有 kind 统一触发 getAllStates + restoreBackendStates
  useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    // 追踪防抖窗口内是否收到过任务相关事件（需要同步 isRunning 的事件）
    let pendingTaskKind = false;

    const isTaskKind = (kind: string) =>
      kind === 'run-finished' ||
      kind === 'task-started' ||
      kind === 'preparing' ||
      kind === 'stopping' ||
      kind === 'task-progress' ||
      kind === 'tasks-completed';

    const handleStateChanged = (instanceId: string, kind: string) => {
      if (isTaskKind(kind)) pendingTaskKind = true;
      if (kind === 'tasks-completed') {
        useAppStore.getState().clearAllTaskRunOnce(instanceId);
        if (useAppStore.getState().instances.some((item) => item.id === instanceId)) {
          void focusWindow();
        }
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      const shouldSyncRunning = pendingTaskKind;
      debounceTimer = setTimeout(async () => {
        pendingTaskKind = false;
        try {
          // 任务相关事件需要同步 isRunning（跨端同步 + 任务自然完成）
          // 其他事件（connected/resource-loading）跳过，避免竞态覆盖
          // 前端已设置的 isRunning（start 流程中前端先于后端设置状态）
          const applied = await refreshBackendStates(shouldSyncRunning);
          if (applied) {
            log.debug('收到 state-changed，已刷新运行时状态, kind:', kind);
          }
        } catch (err) {
          log.warn('state-changed 后刷新状态失败:', err);
        }
      }, 300);
    };

    const unsubscribe = subscribeBackendEvent<{ instance_id: string; kind: string }>(
      'state-changed',
      (payload) => handleStateChanged(payload.instance_id, payload.kind),
      () => wsService.onStateChanged(handleStateChanged),
      (err) => log.warn('注册 state-changed 监听失败:', err),
    );

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
    };
  }, []);

  // 检查 VC++ 运行库缺失（在加载完成后检查）
  const checkVCRedistMissing = useCallback(async () => {
    if (!isTauri()) return;

    try {
      const missing = await invoke<boolean>('check_vcredist_missing');
      if (missing) {
        log.warn('检测到 VC++ 运行库缺失');
        setShowVCRedistModal(true);
      }
    } catch (err) {
      log.warn('检查 VC++ 运行库缺失失败:', err);
    }
  }, []);

  useEffect(() => {
    if (interfaceMotionEnabled) {
      delete document.documentElement.dataset.mpMotion;
    } else {
      document.documentElement.dataset.mpMotion = 'off';
    }
  }, [interfaceMotionEnabled]);

  // 主题变化时更新 DOM
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleSystemThemeChange = (e: MediaQueryListEvent) => {
      if (theme === 'system') {
        const mode = e.matches ? 'dark' : 'light';
        const { accentColor } = useAppStore.getState();
        applyTheme(mode, accentColor);
      }
    };
    mediaQuery.addEventListener('change', handleSystemThemeChange);
    return () => {
      mediaQuery.removeEventListener('change', handleSystemThemeChange);
    };
  }, [theme]);

  // 监听窗口大小和位置变化
  useEffect(() => {
    if (!isTauri()) return;

    let unlistenResize: (() => void) | null = null;
    let unlistenMove: (() => void) | null = null;
    let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
    let moveTimeout: ReturnType<typeof setTimeout> | null = null;

    const setupListener = async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const currentWindow = getCurrentWindow();

        unlistenResize = await currentWindow.onResized(async () => {
          if (resizeTimeout) {
            clearTimeout(resizeTimeout);
          }
          resizeTimeout = setTimeout(async () => {
            // 最大化时不保存大小
            const isMaximized = await currentWindow.isMaximized();
            if (isMaximized) return;

            const size = await getWindowSize();
            if (size && isValidWindowSize(size.width, size.height)) {
              setWindowSizeStore(size);
            }
          }, 500);
        });

        unlistenMove = await currentWindow.onMoved(async () => {
          if (moveTimeout) {
            clearTimeout(moveTimeout);
          }
          moveTimeout = setTimeout(async () => {
            // 最大化时不保存位置
            const isMaximized = await currentWindow.isMaximized();
            if (isMaximized) return;

            const position = await getWindowPosition();
            if (position) {
              setWindowPositionStore(position);
            }
          }, 500);
        });
      } catch (err) {
        log.warn('监听窗口大小/位置变化失败:', err);
      }
    };

    setupListener();

    return () => {
      if (unlistenResize) {
        unlistenResize();
      }
      if (unlistenMove) {
        unlistenMove();
      }
      if (resizeTimeout) {
        clearTimeout(resizeTimeout);
      }
      if (moveTimeout) {
        clearTimeout(moveTimeout);
      }
    };
  }, [setWindowSizeStore, setWindowPositionStore]);

  // 禁用浏览器默认右键菜单（让自定义菜单生效）
  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      // 允许输入框和文本区域的默认右键菜单
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) {
        return;
      }
      e.preventDefault();
    };

    document.addEventListener('contextmenu', handleContextMenu);
    return () => document.removeEventListener('contextmenu', handleContextMenu);
  }, []);

  // 屏蔽浏览器默认快捷键 & 应用内快捷键
  const devMode = useAppStore((state) => state.devMode);

  // 生成统一的快捷键组合字符串，例如：Ctrl+Shift+F10、Alt+Enter、F10
  function getKeyCombo(e: KeyboardEvent): string {
    const parts: string[] = [];
    if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');

    let key = e.key;
    // 过滤纯修饰键
    if (key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta') {
      return parts.join('+');
    }

    // 统一大小写：Function 键保持原样，其他转大写单字母
    if (/^f\d+$/i.test(key)) {
      key = key.toUpperCase();
    } else if (key.length === 1) {
      key = key.toUpperCase();
    }

    parts.push(key);
    return parts.join('+');
  }

  useEffect(() => {
    const shouldIgnoreHotkey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el) return false;
      // 输入场景不触发（避免在输入框/文本编辑时误触）
      const tag = el.tagName?.toLowerCase();
      if (tag === 'input') {
        const type = (el as HTMLInputElement).type?.toLowerCase() ?? '';
        return !NON_TEXT_INPUT_TYPES.has(type);
      }
      if (tag === 'textarea' || tag === 'select') return true;
      if (el.isContentEditable) return true;
      const role = el.getAttribute?.('role');
      if (role === 'textbox') return true;
      return false;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const isCtrlOrMeta = e.ctrlKey || e.metaKey;

      // F5 - 刷新（生产环境下，开发模式关闭时屏蔽）
      if (e.key === 'F5' && import.meta.env.PROD && !devMode) {
        e.preventDefault();
        return;
      }

      // Ctrl/Cmd 组合键
      if (isCtrlOrMeta) {
        // Ctrl+R 刷新（生产环境下，开发模式关闭时屏蔽）
        if (e.key.toLowerCase() === 'r' && import.meta.env.PROD && !devMode) {
          e.preventDefault();
          return;
        }

        const blockedKeys = [
          'f', // 搜索
          's', // 保存
          'u', // 查看源代码
          'p', // 打印
          'g', // 查找下一个
          'j', // 下载
          'h', // 历史记录
          'd', // 书签
          'n', // 新窗口
          't', // 新标签页
          'w', // 关闭标签页
        ];

        if (blockedKeys.includes(e.key.toLowerCase())) {
          e.preventDefault();
          return;
        }

        // Ctrl+Shift 组合键
        if (e.shiftKey) {
          const blockedShiftKeys = [
            'i', // 开发者工具
            't', // 恢复标签页
            'n', // 新隐私窗口
          ];
          if (blockedShiftKeys.includes(e.key.toLowerCase())) {
            e.preventDefault();
            return;
          }
        }
      }

      // 应用内快捷键：开始/结束任务（默认 F10/F11，可在设置中自定义，支持组合键）
      // 使用自定义事件通知 Toolbar 组件，以复用现有启动/停止逻辑
      if (e.repeat) return;
      if (shouldIgnoreHotkey(e)) return;
      const combo = getKeyCombo(e);
      if (!combo) {
        return;
      }

      const { hotkeys } = useAppStore.getState();
      // 桌面端仅跳过已成功注册的按键。远程 Web 保持原有的全局模式行为。
      if (hotkeys?.globalEnabled && (!isTauri() || isGlobalHotkeyActive(combo))) return;

      const startKey = hotkeys?.startTasks || 'F10';
      const stopKey = hotkeys?.stopTasks || 'F11';
      const toggleDialogueKey = hotkeys?.toggleDialogue || 'F9';

      if (combo === startKey) {
        e.preventDefault();
        document.dispatchEvent(
          new CustomEvent('mxu-start-tasks', { detail: { source: 'hotkey', combo } }),
        );
        return;
      }

      if (combo === stopKey) {
        e.preventDefault();
        document.dispatchEvent(
          new CustomEvent('mxu-stop-tasks', { detail: { source: 'hotkey', combo } }),
        );
        return;
      }

      if (combo === toggleDialogueKey && isTauri()) {
        e.preventDefault();
        const store = useAppStore.getState();
        const assistOn = useExplorationStore.getState().enabled;
        const next = !assistOn;
        if (next) {
          const hasAny = explorationFeatures.some(({ key }) => !!store.explorationSettings[key]);
          if (!hasAny) {
            for (const feature of explorationFeatures) {
              store.setExplorationFeature(feature.key, feature.defaultValue);
            }
          }
          setExplorationEnabled(true);
        } else {
          setExplorationEnabled(false);
        }
        toast.info(
          next
            ? t('residentAssist.toastEnabled', { hotkey: toggleDialogueKey })
            : t('residentAssist.toastPaused', { hotkey: toggleDialogueKey }),
          {
            id: 'dialogue-hotkey-toggle',
          },
        );
        return;
      }

      // F12 - 开发者工具（生产环境屏蔽）
      if (e.key === 'F12' && import.meta.env.PROD) {
        e.preventDefault();
        return;
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [devMode]);

  // 全局快捷键（窗口失焦时也生效；支持键盘及鼠标中键/侧键）
  const hotkeys = useAppStore((state) => state.hotkeys);
  const minimapEditHotkey = useAppStore((state) => state.minimapSettings.editHotkey);
  useEffect(() => {
    const { setGlobalHotkeyError } = useAppStore.getState();
    setGlobalHotkeyError(null);
    if (!isTauri()) return;
    const minimapKey = minimapEditHotkey?.trim();
    if (!hotkeys?.globalEnabled && !minimapKey) return;

    const startKey = hotkeys?.startTasks || 'F10';
    const stopKey = hotkeys?.stopTasks || 'F11';
    const toggleDialogueKey = hotkeys?.toggleDialogue || 'F9';

    const formatHotkeyLabel = (k: string) =>
      k === 'MouseX1'
        ? t('mouseKey.x1')
        : k === 'MouseX2'
          ? t('mouseKey.x2')
          : k === 'MouseMiddle'
            ? t('mouseKey.middle')
            : k;

    const GLOBAL_HOTKEY_THROTTLE_MS = 1000;
    const DIALOGUE_TOGGLE_THROTTLE_MS = 400;
    let lastStartTime = 0;
    let lastDialogueToggleTime = 0;

    const triggerAction = (action: 'start' | 'stop' | 'toggleDialogue' | 'minimapEdit') => {
      const capture = document.documentElement.dataset.maapetitKeyCapture;
      if (capture === 'active' || Number(capture) > Date.now()) return;
      const now = Date.now();
      if (action === 'minimapEdit') {
        void invoke<boolean>('get_minimap_edit_mode')
          .then((cur) => invoke('set_minimap_edit_mode', { editing: !cur }))
          .catch((err) => log.warn('切换小地图编辑态失败:', err));
      } else if (action === 'start') {
        if (now - lastStartTime < GLOBAL_HOTKEY_THROTTLE_MS) return;
        lastStartTime = now;
        document.dispatchEvent(
          new CustomEvent('mxu-start-tasks', {
            detail: { source: 'global-hotkey', combo: startKey },
          }),
        );
      } else if (action === 'stop') {
        document.dispatchEvent(
          new CustomEvent('mxu-stop-tasks', {
            detail: { source: 'global-hotkey', combo: stopKey },
          }),
        );
      } else if (action === 'toggleDialogue') {
        if (now - lastDialogueToggleTime < DIALOGUE_TOGGLE_THROTTLE_MS) return;
        lastDialogueToggleTime = now;
        const store = useAppStore.getState();
        const assistOn = useExplorationStore.getState().enabled;
        const next = !assistOn;
        const label = formatHotkeyLabel(toggleDialogueKey);
        if (next) {
          const hasAny = explorationFeatures.some(({ key }) => !!store.explorationSettings[key]);
          if (!hasAny) {
            for (const feature of explorationFeatures) {
              store.setExplorationFeature(feature.key, feature.defaultValue);
            }
          }
          setExplorationEnabled(true);
        } else {
          setExplorationEnabled(false);
        }
        toast.info(
          next
            ? t('residentAssist.toastEnabled', { hotkey: label })
            : t('residentAssist.toastPaused', { hotkey: label }),
          {
            id: 'dialogue-hotkey-toggle',
          },
        );
      }
    };

    const taskKeys = hotkeys?.globalEnabled
      ? { start: startKey, stop: stopKey, toggleDialogue: toggleDialogueKey }
      : {};
    return bindGlobalHotkeys(
      { ...taskKeys, minimapEdit: minimapKey },
      triggerAction,
      setGlobalHotkeyError,
    );
  }, [hotkeys?.globalEnabled, hotkeys?.startTasks, hotkeys?.stopTasks, hotkeys?.toggleDialogue, minimapEditHotkey]);

  // 同步悬浮小地图几何/外观/autoShow/语言到 Rust 权威态（解决独立 WebView2 存储隔离与重启几何丢失）
  const minimapSettings = useAppStore((state) => state.minimapSettings);
  const resolvedMinimapLang = i18n.resolvedLanguage || i18n.language || language;
  const minimapLangSyncedRef = useRef<string | undefined>(undefined);
  const minimapFromChildRef = useRef(false);
  useEffect(() => {
    if (!isTauri()) return;
    const langChanged = minimapLangSyncedRef.current !== resolvedMinimapLang;
    minimapLangSyncedRef.current = resolvedMinimapLang;
    const broadcast = !minimapFromChildRef.current || langChanged;
    minimapFromChildRef.current = false;
    void invoke('sync_minimap_settings', {
      settings: {
        autoShow: Boolean(minimapSettings.autoShow),
        x: minimapSettings.x ?? null,
        y: minimapSettings.y ?? null,
        width: minimapSettings.width,
        height: minimapSettings.height,
        opacity: minimapSettings.opacity,
        viewMode: minimapSettings.viewMode,
        zoom: minimapSettings.zoom,
        language: resolvedMinimapLang,
        windowMode: minimapSettings.windowMode ?? 'overlay',
        allowCapture: minimapSettings.allowCapture ?? false,
      },
      broadcast,
    }).catch(() => {});
  }, [
    minimapSettings.autoShow,
    minimapSettings.x,
    minimapSettings.y,
    minimapSettings.width,
    minimapSettings.height,
    minimapSettings.opacity,
    minimapSettings.viewMode,
    minimapSettings.zoom,
    minimapSettings.windowMode,
    minimapSettings.allowCapture,
    resolvedMinimapLang,
  ]);

  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    let unlistenPrefs: (() => void) | null = null;
    let unlistenNav: (() => void) | null = null;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const fn = await listen<Record<string, unknown>>('minimap:prefs-changed', (event) => {
        if (!alive || !event.payload || typeof event.payload !== 'object') return;
        const cur = useAppStore.getState().minimapSettings;
        const diff: Record<string, unknown> = {};
        for (const key of ['x', 'y', 'width', 'height', 'opacity', 'viewMode', 'zoom', 'windowMode', 'allowCapture'] as const) {
          const val = event.payload[key];
          if (val === undefined) continue;
          if (cur[key] !== val) diff[key] = val;
        }
        if (Object.keys(diff).length > 0) {
          minimapFromChildRef.current = true;
          useAppStore.getState().updateMinimapSettings(diff);
        }
      });
      if (alive) unlistenPrefs = fn;
      else fn();

      const fnNav = await listen<Record<string, unknown>>('minimap:navigate-requested', () => {
        if (!alive) return;
        void import('@/services/minimapNavService').then(({ startMinimapNavigation }) => {
          void startMinimapNavigation();
        });
      });
      if (alive) unlistenNav = fnNav;
      else fnNav();
    });
    return () => {
      alive = false;
      if (unlistenPrefs) unlistenPrefs();
      if (unlistenNav) unlistenNav();
    };
  }, []);

  // 监听托盘菜单事件（开始/停止任务）
  useEffect(() => {
    if (!isTauri()) return;

    let unlistenStart: (() => void) | null = null;
    let unlistenStop: (() => void) | null = null;
    let unlistenRestore: (() => void) | null = null;
    const setupTrayListeners = async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');

        unlistenRestore = await listen('tray-restore-clicks', () => {
          useAppStore.getState().setWindowPin({ clickThrough: false });
        });

        unlistenStart = await listen('tray-start-tasks', () => {
          log.info('收到托盘开始任务事件');
          document.dispatchEvent(
            new CustomEvent('mxu-start-tasks', { detail: { source: 'tray' } }),
          );
        });

        unlistenStop = await listen('tray-stop-tasks', () => {
          log.info('收到托盘停止任务事件');
          document.dispatchEvent(new CustomEvent('mxu-stop-tasks', { detail: { source: 'tray' } }));
        });

        log.info('托盘事件监听已注册');
      } catch (err) {
        log.warn('注册托盘事件监听失败:', err);
      }
    };

    setupTrayListeners();

    return () => {
      if (unlistenStart) unlistenStart();
      unlistenStop?.();
      unlistenRestore?.();
    };
  }, []);

  const toaster = (
    <Toaster
      theme={resolveThemeMode(theme)}
      position="bottom-center"
      toastOptions={{
        className: '!bg-bg-secondary !text-text-primary !border-border',
      }}
    />
  );

  // 计算显示标题（根据 ProjectInterface V2 协议）
  const getDisplayTitle = () => {
    if (!projectInterface) return { title: 'MXU', subtitle: 'MaaFramework 下一代通用 GUI' };

    const langKey = getInterfaceLangKey(language);
    const translations = interfaceTranslations[langKey];

    // 优先使用 title 字段（支持国际化），否则使用 name + version
    // 注意：协议规定 title 默认为 name + version，不是 label + version
    let title: string;
    if (projectInterface.title) {
      title = resolveI18nText(projectInterface.title, translations);
    } else {
      const version = projectInterface.version;
      title = version ? `${projectInterface.name} ${version}` : projectInterface.name;
    }

    // 副标题：使用 description（支持国际化）或默认
    const subtitle = projectInterface.description
      ? resolveI18nText(projectInterface.description, translations)
      : 'MaaFramework 下一代通用 GUI';

    return { title, subtitle };
  };

  // 加载中或错误状态（设置/统计页仍允许直达，与原分支行为等价）
  if (
    (loadingState !== 'success' || !projectInterface) &&
    currentPage !== 'settings' &&
    currentPage !== 'statistics'
  ) {
    const { title: displayTitle, subtitle: displaySubtitle } = getDisplayTitle();

    return (
      <LoadingScreen
        loadingState={loadingState}
        errorMessage={errorMessage}
        showBadPathModal={showBadPathModal}
        badPathType={badPathType}
        displayTitle={displayTitle}
        displaySubtitle={displaySubtitle}
        onRetry={loadInterface}
      />
    );
  }

  // 统一使用新版桌面壳层，不再切回旧版 UI。
  // 窗口下限由 tauri.conf.json 的 minWidth/minHeight(850×525) 与 windowUtils 的
  // MIN_WINDOW_WIDTH/HEIGHT(800×500) 约束；壳层内部没有横向滚动兜底，
  // 侧边栏靠 maapetit.css 的 959px / 1179px 断点收窄（180px → 164px）。
  // 已实测 850 / 1024 / 1280 三档无横向溢出。
  const globalModals = (
    <>
      {projectInterface?.welcome && setupVersion >= SETUP_VERSION && (
        <Suspense
          fallback={<div className="fixed inset-0 z-50 pointer-events-none" aria-hidden />}
        >
          <LazyAutoWelcomeDialog />
        </Suspense>
      )}

      {projectInterface && setupVersion < SETUP_VERSION && (
        <Suspense fallback={<div className="fixed inset-0 z-50 pointer-events-none" aria-hidden />}>
          <LazyFirstRunSetup />
        </Suspense>
      )}

      {projectInterface && setupVersion >= SETUP_VERSION && !onboardingCompleted && (
        <Suspense fallback={null}>
          <LazyOnboardingOverlay />
        </Suspense>
      )}

      {(showInstallConfirmModal || installStatus === 'installing') && (
        <Suspense fallback={null}>
          <LazyInstallConfirmModal />
        </Suspense>
      )}

      {showVCRedistModal && (
        <Suspense fallback={null}>
          <LazyVCRedistModal
            show={showVCRedistModal}
            onClose={() => setShowVCRedistModal(false)}
          />
        </Suspense>
      )}

      {showBadPathModal && (
        <Suspense fallback={null}>
          <LazyBadPathModal show={showBadPathModal} type={badPathType} />
        </Suspense>
      )}

      <RadiantCatchAurora />
      <DebugOverlaySyncBridge ready={loadingState === 'success'} />
    </>
  );

  const canShowIntegrityBanner =
    !showBadPathModal &&
    !showVCRedistModal &&
    setupVersion >= SETUP_VERSION &&
    onboardingCompleted &&
    !showInstallConfirmModal &&
    installStatus !== 'installing';

  const desktopTopBanner = (
    <>
      {versionWarning && (
        <Suspense fallback={null}>
          <LazyVersionWarningModal
            current={versionWarning.current}
            minimum={versionWarning.minimum}
            onClose={() => setVersionWarning(null)}
          />
        </Suspense>
      )}
      {canShowIntegrityBanner && <IntegrityBanner />}
    </>
  );

  return (
    <ShellProvider
      showAddTaskPanel={showAddTaskPanel}
      setShowAddTaskPanel={setShowAddTaskPanel}
    >
      <DesktopAppShell
        backgroundImageDataUrl={backgroundImageDataUrl}
        backgroundOpacity={backgroundOpacity}
        topBanner={desktopTopBanner}
        globalModals={globalModals}
        mainWorkspace={<DesktopMainWorkspace />}
        aggregatorView={<LazyAggregatorPage />}
        statisticsView={
          <div key="statistics-page" className="flex-1 min-h-0 flex flex-col">
            <LazyTaskStatsPage onClose={() => setCurrentPage('main')} />
          </div>
        }
        settingsView={
          <div
            key="settings-page"
            className={`flex-1 min-h-0 flex flex-col ${isSettingsExiting ? 'page-slide-right-exit' : ''}`}
          >
            <LazySettingsPage onClose={closeSettingsWithAnimation} />
          </div>
        }
        toaster={toaster}
      />
    </ShellProvider>
  );
}

export default App;
