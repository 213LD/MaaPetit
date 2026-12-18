import { command } from '@/services/hostClient';
import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';

import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { maaService } from '@/services/maaService';
import { getCurrentLogFileName, loggers } from '@/utils/logger';
import {
  formatStorageBytes,
  type StorageUsageReport,
  type CacheCleanupResult,
  type CleanupStats,
} from '@/utils/logRetention';
import { useExplorationStore } from '@/services/explorationService';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { isTauri, getDebugDir, getConfigDir, openDirectory } from '@/utils/paths';
import { useExportLogs } from '@/utils/useExportLogs';
import { SwitchButton } from '@/components/FormControls';
import { HelpTip } from '@/components/ui/HelpTip';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { ExportLogsModal } from './ExportLogsModal';
import { TaskVideoSettings } from './TaskVideoSettings';
import type { DebugOverlayPosition } from '@/types/config';

const RETENTION_DAY_OPTIONS = [7, 14, 30, 90] as const;
const DEBUG_OVERLAY_POSITIONS: readonly DebugOverlayPosition[] = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
];

export function DebugSection() {
  const { t } = useTranslation();
  const {
    projectInterface,
    dataPath,
    devMode,
    setDevMode,
    debugOverlay,
    setDebugOverlay,
    saveDraw,
    setSaveDraw,
    tcpCompatMode,
    setTcpCompatMode,
    backendOS,
    backendArch,
    instances,
    logRetentionDays,
    setLogRetentionDays,
    downloadStatus,
    installStatus,
    downloadSavePath,
  } = useAppStore(
    useShallow((state) => ({
      projectInterface: state.projectInterface,
      dataPath: state.dataPath,
      devMode: state.devMode,
      setDevMode: state.setDevMode,
      debugOverlay: state.debugOverlay,
      setDebugOverlay: state.setDebugOverlay,
      saveDraw: state.saveDraw,
      setSaveDraw: state.setSaveDraw,
      tcpCompatMode: state.tcpCompatMode,
      setTcpCompatMode: state.setTcpCompatMode,
      backendOS: state.backendOS,
      backendArch: state.backendArch,
      instances: state.instances,
      logRetentionDays: state.logRetentionDays,
      setLogRetentionDays: state.setLogRetentionDays,
      downloadStatus: state.downloadStatus,
      installStatus: state.installStatus,
      downloadSavePath: state.downloadSavePath,
    })),
  );
  const explorationActive = useExplorationStore(
    (state) => state.enabled && (state.status === 'starting' || state.status === 'running' || state.status === 'stopping'),
  );
  const [confirmClearLogs, setConfirmClearLogs] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [confirmClearRuntime, setConfirmClearRuntime] = useState(false);
  const [clearingRuntime, setClearingRuntime] = useState(false);
  const [pendingRetentionDays, setPendingRetentionDays] = useState<number | null>(null);
  const [storageUsage, setStorageUsage] = useState<StorageUsageReport | null>(null);
  const [loadingStorage, setLoadingStorage] = useState(false);

  const logsInUse = instances.some((instance) => instance.isRunning) || explorationActive;
  const cacheInUse = downloadStatus === 'downloading' || installStatus === 'installing';

  const refreshStorageUsage = useCallback(async () => {
    setLoadingStorage(true);
    try {
      const report = await command<StorageUsageReport>('get_storage_usage', '/storage/usage', {
        pendingUpdatePath: downloadSavePath || null,
      });
      setStorageUsage(report);
    } catch (error) {
      loggers.ui.warn('查询本地存储占用失败:', error);
    } finally {
      setLoadingStorage(false);
    }
  }, [downloadSavePath]);

  useEffect(() => {
    void refreshStorageUsage();
  }, [refreshStorageUsage]);

  const handleClearLogFiles = async () => {
    if (clearingLogs || logsInUse) return;
    setConfirmClearLogs(false);
    setClearingLogs(true);
    try {
      await command<number>('clear_log_files', '/storage/logs', {
        excludeFileName: getCurrentLogFileName(),
        confirmed: true,
      });
      toast.success(t('debug.clearLogFilesDone'));
      void refreshStorageUsage();
    } catch (error) {
      loggers.ui.error('清理日志文件失败:', error);
      toast.error(t('debug.clearLogFilesFailed'));
    } finally {
      setClearingLogs(false);
    }
  };

  const handleClearCache = async () => {
    if (clearingCache || cacheInUse) return;
    setConfirmClearCache(false);
    setClearingCache(true);
    try {
      const result = await command<CacheCleanupResult>('cleanup_cache_artifacts', '/storage/cleanup', {
        pendingUpdatePath: downloadSavePath || null,
        forceManual: true, confirmed: true,
      });
      const freedText = formatStorageBytes(result.freedBytes);
      if (result.freedBytes > 0 && result.webviewCleanupScheduled) {
        toast.success(t('debug.clearCacheDoneScheduled', { size: freedText }));
      } else if (result.freedBytes > 0) {
        toast.success(t('debug.clearCacheDone', { size: freedText }));
      } else if (result.webviewCleanupScheduled) {
        toast.success(t('debug.clearCacheDoneScheduledOnly'));
      } else {
        toast.info(t('debug.clearCacheNothing'));
      }
      void refreshStorageUsage();
    } catch (error) {
      loggers.ui.error('清理本地缓存失败:', error);
      toast.error(t('debug.clearCacheFailed'));
    } finally {
      setClearingCache(false);
    }
  };

  const handleClearUnusedRuntime = async () => {
    if (clearingRuntime) return;
    setConfirmClearRuntime(false);
    setClearingRuntime(true);
    try {
      const stats = await invoke<CleanupStats>('clear_unused_webview2_runtime', {
        confirmed: true,
      });
      toast.success(
        t('debug.clearWebviewRuntimeDone', { size: formatStorageBytes(stats.freedBytes) }),
      );
      void refreshStorageUsage();
    } catch (error) {
      loggers.ui.error('删除未使用的 WebView2 运行时失败:', error);
      toast.error(t('debug.clearWebviewRuntimeFailed'));
    } finally {
      setClearingRuntime(false);
    }
  };

  const [mxuVersion, setMxuVersion] = useState<string | null>(null);
  const [maafwVersion, setMaafwVersion] = useState<string | null>(null);
  const [exeDir, setExeDir] = useState<string | null>(null);
  const [cwd, setCwd] = useState<string | null>(null);
  const [webview2Dir, setWebview2Dir] = useState<{ path: string; system: boolean } | null>(null);
  const [systemInfo, setSystemInfo] = useState<{
    os: string;
    osVersion: string;
    arch: string;
    tauriVersion: string;
  } | null>(null);

  const { exportModal, handleExportLogs, closeExportModal, openExportedFile } = useExportLogs();
  const version = projectInterface?.version || '0.1.0';

  useEffect(() => {
    const loadVersions = async () => {
      if (isTauri()) {
        try {
          const { getVersion } = await import('@tauri-apps/api/app');
          setMxuVersion(await getVersion());
        } catch {
          setMxuVersion(__MXU_VERSION__ || null);
        }
      } else {
        setMxuVersion(__MXU_VERSION__ || null);
      }

      try {
        setMaafwVersion(await maaService.getVersion());
      } catch {
        setMaafwVersion(null);
      }

      if (isTauri()) {
        try {
          const [exeDirResult, cwdResult, sysInfo, webview2DirResult] = await Promise.all([
            invoke<string>('get_exe_dir'),
            invoke<string>('get_cwd'),
            invoke<{ os: string; os_version: string; arch: string; tauri_version: string }>(
              'get_system_info',
            ),
            invoke<{ path: string; system: boolean }>('get_webview2_dir'),
          ]);
          setExeDir(exeDirResult);
          setCwd(cwdResult);
          setWebview2Dir(webview2DirResult);
          setSystemInfo({
            os: sysInfo.os,
            osVersion: sysInfo.os_version,
            arch: sysInfo.arch,
            tauriVersion: sysInfo.tauri_version,
          });
        } catch {
          setExeDir(null);
          setCwd(null);
          setSystemInfo(null);
        }
      } else if (backendOS) {
        setSystemInfo({
          os: backendOS,
          osVersion: '',
          arch: backendArch || '',
          tauriVersion: '',
        });
      }
    };

    void loadVersions();
  }, [backendArch, backendOS]);

  const handleOpenConfigDir = async () => {
    if (!isTauri() || !dataPath) return;
    try {
      const configPath = await getConfigDir();
      await openDirectory(configPath);
    } catch (err) {
      loggers.ui.error('打开配置目录失败:', err);
    }
  };

  const handleOpenLogDir = async () => {
    if (!isTauri() || !dataPath) return;
    try {
      const logPath = await getDebugDir();
      await openDirectory(logPath);
    } catch (err) {
      loggers.ui.error('打开日志目录失败:', err);
    }
  };

  const tauriRuntime = isTauri();

  return (
    <section id="section-debug" className="space-y-4">
      <h2 className="text-base font-bold text-text-primary">{t('debug.title')}</h2>

      {/* 版本、系统与路径信息 */}
      <div className="mp-card">
        <div className="mp-card-head">
          <h3 className="mp-card-title">{t('debug.versions')}</h3>
          {tauriRuntime && (
            <div className="flex items-center gap-2">
              <button type="button" onClick={handleOpenConfigDir} className="mp-btn mp-btn-sm">
                {t('debug.openConfigDir')}
              </button>
              <button type="button" onClick={handleOpenLogDir} className="mp-btn mp-btn-sm">
                {t('debug.openLogDir')}
              </button>
            </div>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 text-xs">
          <div className="px-4 py-2 border-b sm:border-r border-border flex items-center justify-between gap-3 min-w-0">
            <span className="text-text-muted shrink-0">
              {t('debug.appVersion', { name: projectInterface?.name || 'MaaPetit' })}
            </span>
            <span className="font-mono text-text-primary truncate">{version}</span>
          </div>
          <div className="px-4 py-2 border-b border-border flex items-center justify-between gap-3 min-w-0">
            <span className="text-text-muted shrink-0">{t('debug.maafwVersion')}</span>
            <span className="font-mono text-text-primary truncate">{maafwVersion || '—'}</span>
          </div>
          <div className="px-4 py-2 border-b sm:border-r border-border flex items-center justify-between gap-3 min-w-0">
            <span className="text-text-muted shrink-0">{t('debug.mxuVersion')}</span>
            <span className="font-mono text-text-primary truncate">{mxuVersion || '—'}</span>
          </div>
          <div className="px-4 py-2 border-b border-border flex items-center justify-between gap-3 min-w-0">
            <span className="text-text-muted shrink-0">{t('debug.tauriVersion')}</span>
            <span className="font-mono text-text-primary truncate">
              {systemInfo?.tauriVersion || '—'}
            </span>
          </div>
          <div className="px-4 py-2 border-b sm:border-r border-border flex items-center justify-between gap-3 min-w-0">
            <span className="text-text-muted shrink-0">{t('debug.runtimeEnv')}</span>
            <span className="text-text-primary truncate">
              {tauriRuntime ? t('debug.envTauri') : t('debug.envBrowser')}
            </span>
          </div>
          <div className="px-4 py-2 border-b border-border flex items-center justify-between gap-3 min-w-0">
            <span className="text-text-muted shrink-0">{t('debug.systemInfo')}</span>
            <span className="font-mono text-text-primary truncate">
              {systemInfo
                ? `${systemInfo.osVersion || systemInfo.os} ${systemInfo.arch}`.trim()
                : '—'}
            </span>
          </div>
          {tauriRuntime && (
            <>
              <div className="px-4 py-2 border-b sm:border-r border-border flex items-center justify-between gap-3 min-w-0">
                <span className="text-text-muted shrink-0">{t('debug.cwdLabel')}</span>
                <span className="font-mono text-text-primary truncate" title={cwd || ''}>
                  {cwd || '—'}
                </span>
              </div>
              <div className="px-4 py-2 border-b border-border flex items-center justify-between gap-3 min-w-0">
                <span className="text-text-muted shrink-0">{t('debug.exeDirLabel')}</span>
                <span className="font-mono text-text-primary truncate" title={exeDir || ''}>
                  {exeDir || '—'}
                </span>
              </div>
              <div className="px-4 py-2 sm:col-span-2 flex items-center justify-between gap-3 min-w-0">
                <span className="text-text-muted shrink-0">{t('debug.webview2DirLabel')}</span>
                <span className="font-mono text-text-primary truncate">
                  {webview2Dir
                    ? webview2Dir.system
                      ? t('debug.webview2System')
                      : webview2Dir.path
                    : '—'}
                </span>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 本地存储与日志导出 */}
      <div className="mp-card">
        <div className="mp-card-head">
          <h3 className="mp-card-title">{t('debug.storageUsageTitle')}</h3>
            <button
              type="button"
              onClick={() => void refreshStorageUsage()}
              disabled={loadingStorage}
              className="mp-btn mp-btn-sm"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingStorage ? 'animate-spin' : ''}`} />
              <span>{t('debug.storageUsageRefresh')}</span>
            </button>

        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="flex flex-wrap items-center gap-2">
              <div className="mp-set-row-label">
                <span>{t('debug.storageLogs')}</span>
                <HelpTip
                  alwaysVisible
                  content={
                    storageUsage && (storageUsage.visionBytes > 0 || storageUsage.onErrorBytes > 0)
                      ? `${t('debug.storageLogsBreakdown', {
                          vision: formatStorageBytes(storageUsage.visionBytes),
                          onError: formatStorageBytes(storageUsage.onErrorBytes),
                        })}；${t('debug.exportLogsHint')}`
                      : t('debug.exportLogsHint')
                  }
                />
              </div>
                <span className="mp-pill mp-pill-neutral font-mono tabular-nums">
                  {storageUsage ? formatStorageBytes(storageUsage.logsBytes) : '—'}
                </span>

            </div>
          </div>
          <div className="mp-set-row-right">
            <button
              type="button"
              onClick={handleExportLogs}
              disabled={(exportModal.show && exportModal.status === 'exporting')}
              title={t('debug.exportLogs')}
              className="mp-btn mp-btn-sm disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {t('debug.exportLogs')}
            </button>
              <button
                type="button"
                onClick={() => setConfirmClearLogs(true)}
                disabled={clearingLogs || logsInUse}
                title={logsInUse ? t('debug.clearLogFilesBusy') : t('debug.clearLogFiles')}
                className="mp-btn mp-btn-sm mp-btn-ghost text-error hover:text-error disabled:opacity-45"
              >
                {t('debug.clearLogFiles')}
              </button>

          </div>
        </div>

          <>
            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="mp-set-row-label">
                    <span>{t('debug.storageCache')}</span>
                    <HelpTip
                      alwaysVisible
                      content={
                        storageUsage?.webviewCleanupScheduled
                          ? t('debug.storageCacheScheduled')
                          : t('debug.cleanupHint')
                      }
                    />
                  </div>
                  <span className="mp-pill mp-pill-neutral font-mono tabular-nums">
                    {storageUsage ? formatStorageBytes(storageUsage.cacheBytes) : '—'}
                  </span>
                </div>
              </div>
              <div className="mp-set-row-right">
                <button
                  type="button"
                  onClick={() => setConfirmClearCache(true)}
                  disabled={clearingCache || cacheInUse}
                  title={cacheInUse ? t('debug.clearCacheBusy') : t('debug.clearCache')}
                  className="mp-btn mp-btn-sm disabled:opacity-45"
                >
                  {t('debug.clearCache')}
                </button>
              </div>
            </div>

            {tauriRuntime && storageUsage && storageUsage.webviewRuntimeBytes > 0 && (
              <div className="mp-set-row">
                <div className="mp-set-row-left">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="mp-set-row-label">
                      <span>{t('debug.storageWebviewRuntime')}</span>
                      <HelpTip
                        alwaysVisible
                        content={
                          storageUsage.webviewRuntimeInUse
                            ? t('debug.storageWebviewRuntimeInUse')
                            : t('debug.storageWebviewRuntimeUnused')
                        }
                      />
                    </div>
                    <span className="mp-pill mp-pill-neutral font-mono tabular-nums">
                      {formatStorageBytes(storageUsage.webviewRuntimeBytes)} ·{' '}
                      {storageUsage.webviewRuntimeInUse
                        ? t('debug.storageWebviewRuntimeInUse')
                        : t('debug.storageWebviewRuntimeUnused')}
                    </span>
                  </div>
                </div>
                {!storageUsage.webviewRuntimeInUse && (
                  <div className="mp-set-row-right">
                    <button
                      type="button"
                      onClick={() => setConfirmClearRuntime(true)}
                      disabled={clearingRuntime}
                      className="mp-btn mp-btn-sm disabled:opacity-45"
                    >
                      {t('debug.clearWebviewRuntime')}
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="mp-set-row-label">
                  <span>{t('debug.logRetention')}</span>
                  <HelpTip alwaysVisible content={t('debug.logRetentionHint')} />
                </div>
              </div>
              <div className="mp-set-row-right">
                <SelectDropdown
                  value={String(logRetentionDays)}
                  ariaLabel={t('debug.logRetention')}
                  className="min-w-[140px]"
                  triggerClassName="!h-8 text-xs"
                  minMenuWidth={160}
                  onChange={(val) => {
                    const days = Number(val);
                    if (days === 0) setLogRetentionDays(0);
                    else setPendingRetentionDays(days);
                  }}
                  options={[
                    { value: '0', label: t('debug.keepAllLogs') },
                    ...RETENTION_DAY_OPTIONS.map((days) => ({
                      value: String(days),
                      label: t('debug.keepLogDays', { days }),
                    })),
                  ]}
                />
              </div>
            </div>
          </>

      </div>

      {/* 开发者调试开关 */}
      <div className="mp-card">
        {/* 独立调试信息悬浮窗（桌面端专属；仅 Windows 支持） */}
        {isTauri() && backendOS === 'windows' && (
          <>
            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="mp-set-row-label">
                  <span>{t('debug.debugOverlayTitle')}</span>
                  <HelpTip alwaysVisible content={t('debug.debugOverlayHint')} />
                </div>
              </div>
              <div className="mp-set-row-right">
                <SwitchButton
                  value={debugOverlay.enabled}
                  onChange={(v) => setDebugOverlay({ enabled: v })}
                />
              </div>
            </div>

            {debugOverlay.enabled && (
              <div className="px-4 py-4 border-t border-border bg-bg-canvas space-y-4 text-xs">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-text-primary">
                      {t('settings.overlayAntiCapture')}
                    </span>
                    <HelpTip alwaysVisible content={t('settings.overlayAntiCaptureHint')} />
                  </div>
                  <SwitchButton
                    ariaLabel={t('settings.overlayAntiCapture')}
                    value={debugOverlay.antiCapture}
                    onChange={(v) => setDebugOverlay({ antiCapture: v })}
                  />
                </div>

                {/* 显示时机 */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="font-semibold text-text-primary">
                    {t('debug.debugOverlayShowMode')}
                  </span>
                  <div className="mp-segmented">
                    {(['always', 'whenRunning'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setDebugOverlay({ showMode: mode })}
                        className={`mp-segmented-item ${
                          debugOverlay.showMode === mode ? 'is-active' : ''
                        }`}
                      >
                        {mode === 'always'
                          ? t('debug.debugOverlayShowAlways')
                          : t('debug.debugOverlayShowWhenRunning')}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 停靠位置 */}
                <div className="pt-3 border-t border-border space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-text-primary">
                      {t('debug.debugOverlayPosition')}
                    </span>
                    {debugOverlay.position === 'custom' && (
                      <button
                        type="button"
                        onClick={() =>
                          setDebugOverlay({
                            position: 'top-left',
                            customX: undefined,
                            customY: undefined,
                          })
                        }
                        className="mp-btn mp-btn-sm mp-btn-ghost inline-flex items-center gap-1"
                      >
                        <RotateCcw className="w-3 h-3" />
                        {t('debug.debugOverlayResetPos')}
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {DEBUG_OVERLAY_POSITIONS.map((pos) => (
                      <button
                        key={pos}
                        type="button"
                        onClick={() =>
                          setDebugOverlay({
                            position: pos,
                            customX: undefined,
                            customY: undefined,
                          })
                        }
                        className={`px-2.5 py-1.5 text-xs font-medium rounded-[8px] border text-center transition-colors ${
                          debugOverlay.position === pos
                            ? 'bg-[var(--mp-selected-bg)] border-accent text-accent font-semibold'
                            : 'bg-bg-elevated border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                        }`}
                      >
                        {t(`debug.debugOverlayPos.${pos}`)}
                      </button>
                    ))}
                  </div>
                  {debugOverlay.position === 'custom' && (
                    <p className="text-[11px] text-text-muted">
                      {t('debug.debugOverlayCustomPos', {
                        x: debugOverlay.customX ?? 0,
                        y: debugOverlay.customY ?? 0,
                      })}
                    </p>
                  )}
                </div>

                {/* 背景不透明度 */}
                <div className="pt-3 border-t border-border flex items-center justify-between gap-3">
                  <span className="font-semibold text-text-primary">
                    {t('debug.debugOverlayOpacity')}
                  </span>
                  <div className="flex items-center gap-2 w-44">
                    <input
                      type="range"
                      min={35}
                      max={100}
                      step={1}
                      value={debugOverlay.opacity}
                      onChange={(e) => setDebugOverlay({ opacity: Number(e.target.value) })}
                      className="flex-1 accent-accent"
                    />
                    <span className="font-mono text-text-primary w-9 text-right">
                      {debugOverlay.opacity}%
                    </span>
                  </div>
                </div>

                {/* 显示 detail 详细调试日志 */}
                <div className="pt-3 border-t border-border flex items-center justify-between gap-3">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-text-primary">
                      {t('debug.debugOverlayShowDetail')}
                    </span>
                    <HelpTip alwaysVisible content={t('debug.debugOverlayShowDetailHint')} />
                  </div>
                  <SwitchButton
                    value={debugOverlay.showDetailLogs}
                    onChange={(v) => setDebugOverlay({ showDetailLogs: v })}
                  />
                </div>

                {/* 锁定鼠标穿透 */}
                <div className="pt-3 border-t border-border flex items-center justify-between gap-3">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-text-primary">
                      {t('debug.debugOverlayLock')}
                    </span>
                    <HelpTip alwaysVisible content={t('debug.debugOverlayLockHint')} />
                  </div>
                  <SwitchButton
                    value={debugOverlay.clickThroughLocked}
                    onChange={(v) => setDebugOverlay({ clickThroughLocked: v })}
                  />
                </div>
              </div>
            )}
          </>
        )}

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('debug.devMode')}</span>
              <HelpTip alwaysVisible content={t('debug.devModeHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton value={devMode} onChange={(v) => setDevMode(v)} />
          </div>
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('debug.saveDraw')}</span>
              <HelpTip alwaysVisible content={t('debug.saveDrawHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton value={saveDraw} onChange={(v) => setSaveDraw(v)} />
          </div>
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('debug.tcpCompatMode')}</span>
              <HelpTip alwaysVisible content={t('debug.tcpCompatModeHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton value={tcpCompatMode} onChange={(v) => setTcpCompatMode(v)} />
          </div>
        </div>
        <TaskVideoSettings devMode={devMode} />
      </div>

      <ConfirmDialog
        open={pendingRetentionDays !== null}
        title={t('debug.logRetention')}
        message={t('debug.logRetentionConfirm', { days: pendingRetentionDays })}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={() => {
          if (pendingRetentionDays !== null) setLogRetentionDays(pendingRetentionDays);
          setPendingRetentionDays(null);
        }}
        onCancel={() => setPendingRetentionDays(null)}
      />
      <ConfirmDialog
        open={confirmClearLogs}
        title={t('debug.clearLogFiles')}
        message={t('debug.clearLogFilesConfirm')}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        confirmDisabled={clearingLogs || logsInUse}
        onConfirm={handleClearLogFiles}
        onCancel={() => setConfirmClearLogs(false)}
      />
      <ConfirmDialog
        open={confirmClearCache}
        title={t('debug.clearCache')}
        message={t('debug.clearCacheConfirm')}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        confirmDisabled={clearingCache || cacheInUse}
        onConfirm={handleClearCache}
        onCancel={() => setConfirmClearCache(false)}
      />
      <ConfirmDialog
        open={confirmClearRuntime}
        title={t('debug.clearWebviewRuntime')}
        message={t('debug.clearWebviewRuntimeConfirm')}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        confirmDisabled={clearingRuntime}
        onConfirm={handleClearUnusedRuntime}
        onCancel={() => setConfirmClearRuntime(false)}
      />
      <ExportLogsModal
        show={exportModal.show}
        status={exportModal.status === 'idle' ? 'exporting' : exportModal.status}
        zipPath={exportModal.zipPath}
        error={exportModal.error}
        onClose={closeExportModal}
        onOpen={openExportedFile}
      />
    </section>
  );
}
