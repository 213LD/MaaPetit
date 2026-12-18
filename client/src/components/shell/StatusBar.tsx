import { useEffect, useMemo, useRef, useState, Suspense, lazy } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertTriangle, ArrowDownToLine, ChevronDown, ChevronUp, Loader2, Monitor, Moon, Sun } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { resolveThemeMode } from '@/themes';
import { useAppStore } from '@/stores/appStore';
import { GAME_SERVERS, parseGameServer } from '@/types/config';
import { dailyResetDuration, PETIT_DAILY_RESET_HOUR, SERVER_UTC_HOURS } from '@/stores/accountStateStore';
import { useExplorationStore } from '@/services/explorationService';
import { applyUpdateAndRestart } from '@/services/silentUpdater';
import {
  handleUpdateIndicatorAction,
  updateIndicatorState,
} from '@/components/TopBarUpdateIndicator';
import { isWin32Instance } from '@/utils/idleRelease';
import { isTauri } from '@/utils/paths';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useShell } from './ShellContext';
import { SelectDropdown } from '../ui/SelectDropdown';
import { Tooltip } from '../ui/Tooltip';
import { WindowPinControl } from './WindowPinControl';
import { MinimapToolbarButtons } from '../MinimapToolbarButtons';
import { IntegrityBadge } from './IntegrityNotice';

const LazyUpdatePanel = lazy(async () => {
  const module = await import('@/components/UpdatePanel');
  return { default: module.UpdatePanel };
});

export function StatusBar() {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const {
    connectAnchorRef,
    connectPopoverOpen,
    toggleConnectPopover,
    navigateRootPage,
    sidebarCollapsed,
  } = useShell();
  const updateLinkRef = useRef<HTMLButtonElement>(null);
  const [showStatusUpdatePanel, setShowStatusUpdatePanel] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const {
    activeInstanceId,
    instances,
    instanceConnectionStatus,
    releaseWindowWhenIdle,
    projectInterface,
    selectedController,
    hotkeys,
    updateInfo,
    downloadStatus,
    installStatus,
    downloadProgress,
    theme,
    setTheme,
    gameServer,
    setGameServer,
  } = useAppStore(
    useShallow((state) => ({
      activeInstanceId: state.activeInstanceId,
      instances: state.instances,
      instanceConnectionStatus: state.instanceConnectionStatus,
      releaseWindowWhenIdle: state.releaseWindowWhenIdle,
      projectInterface: state.projectInterface,
      selectedController: state.selectedController,
      hotkeys: state.hotkeys,
      updateInfo: state.updateInfo,
      downloadStatus: state.downloadStatus,
      installStatus: state.installStatus,
      downloadProgress: state.downloadProgress,
      theme: state.theme,
      setTheme: state.setTheme,
      gameServer: state.gameServer,
      setGameServer: state.setGameServer,
    })),
  );

  const { enabled: assistEnabled, status: assistStatus } = useExplorationStore();

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const activeInstance = useMemo(
    () => instances.find((i) => i.id === activeInstanceId),
    [instances, activeInstanceId],
  );
  const connectionStatus = activeInstanceId ? instanceConnectionStatus[activeInstanceId] : undefined;
  // 优先级：已连接 > 连接中 > 空闲 > 未连接。
  // 常驻辅助用自己的连接，它在运行时游戏窗口其实是连着的，启动时也算连接中；
  // 开着「空闲时断开游戏窗口」时没连接是正常的，开始任务时会自动连接，显示为空闲。
  const connectionState: 'connected' | 'connecting' | 'idle' | 'disconnected' =
    connectionStatus === 'Connected' || assistStatus === 'running'
      ? 'connected'
      : connectionStatus === 'Connecting' || assistStatus === 'starting'
        ? 'connecting'
        : releaseWindowWhenIdle &&
            isWin32Instance(
              projectInterface,
              activeInstanceId ? selectedController[activeInstanceId] : undefined,
            )
          ? 'idle'
          : 'disconnected';

  const deviceLabel = useMemo(() => {
    const saved = activeInstance?.savedDevice;
    return (
      saved?.windowName ||
      saved?.adbDeviceName ||
      saved?.playcoverAddress ||
      (saved?.gamescopeDisplayNo !== undefined ? `gamescope-${saved.gamescopeDisplayNo}` : '')
    );
  }, [activeInstance]);

  const rawDialogueHotkey = hotkeys?.toggleDialogue || 'F9';
  const dialogueHotkey =
    rawDialogueHotkey === 'MouseX1'
      ? t('mouseKey.x1')
      : rawDialogueHotkey === 'MouseX2'
        ? t('mouseKey.x2')
        : rawDialogueHotkey === 'MouseMiddle'
          ? t('mouseKey.middle')
          : rawDialogueHotkey;

  const duration = dailyResetDuration(now, gameServer);
  const resetCountdown = duration.hours === 0
    ? t('redesign.status.resetMinutes', duration)
    : duration.minutes === 0
      ? t('redesign.status.resetHours', duration)
      : t('redesign.status.resetHoursMinutes', duration);
  const serverOptions = GAME_SERVERS.map((server) => {
    const key = server === 'cn' ? 'cn' : `gameta_${server}`;
    const name = t(`settings.aggregatorSource.short.${key}`);
    const hours = SERVER_UTC_HOURS[server];
    const offset = `UTC${hours > 0 ? '+' : ''}${hours}`;
    return {
      value: server,
      label: `${name} (${offset})`,
      renderLabel: (
        <span className="flex items-baseline justify-between gap-3">
          <span>{name}</span>
          <span className="text-xs font-normal tabular-nums text-text-secondary">{offset}</span>
        </span>
      ),
    };
  });
  const selectedServer = serverOptions.find((option) => option.value === gameServer);
  const tauriRuntime = isTauri();
  const isDark = resolveThemeMode(theme) === 'dark';
  const ThemeIcon = theme === 'system' ? Monitor : theme === 'light' ? Sun : Moon;

  // Reuse upstream #166 silent updater state machine
  const updateState = tauriRuntime
    ? updateIndicatorState(downloadStatus, installStatus, updateInfo)
    : 'hidden';
  const updatePercent = Math.max(0, Math.min(100, Math.round(downloadProgress?.progress ?? 0)));
  const updateLabel =
    updateState !== 'hidden'
      ? t(`silentUpdate.${updateState}`, {
          version: updateInfo?.versionName ?? '',
          percent: updatePercent,
        })
      : '';

  const withDevice = (label: string) => (isMobile && deviceLabel ? `${label} · ${deviceLabel}` : label);
  const connectionPill = {
    connected: {
      className: clsx('mp-conn-pill-ok', connectPopoverOpen && 'open'),
      dotClassName: 'bg-success',
      label: withDevice(t('controller.connected')),
    },
    connecting: {
      className: 'mp-conn-pill-connecting',
      dotClassName: 'bg-accent animate-pulse',
      label: t('controller.connecting'),
    },
    idle: {
      className: 'mp-conn-pill-idle',
      dotClassName: 'bg-text-muted',
      label: withDevice(t('controller.idleStandby')),
    },
    disconnected: {
      className: 'mp-conn-pill-warn',
      dotClassName: 'bg-warning',
      label: t('controller.disconnected'),
    },
  }[connectionState];
  const connectionTitle = connectionState === 'idle' ? t('controller.idleStandbyHint') : undefined;

  const handleUpdateClick = () => {
    if (updateState === 'hidden') return;
    handleUpdateIndicatorAction(
      updateState,
      () => setShowStatusUpdatePanel((prev) => !prev),
      () => {
        setShowStatusUpdatePanel(false);
        void applyUpdateAndRestart();
      },
    );
  };

  if (isMobile) {
    return (
      <footer className="min-h-10 shrink-0 bg-bg-chrome border-t border-border-chrome px-3 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] flex items-center gap-2 text-xs text-text-secondary select-none">
        <button
          id="connection-panel"
          ref={connectAnchorRef}
          type="button"
          data-connect-trigger="true"
          onClick={(e) => toggleConnectPopover(e.currentTarget)}
          aria-expanded={connectPopoverOpen}
          className={clsx(
            'mp-conn-pill min-w-0 mr-auto !h-7',
            connectionPill.className,
          )}
          title={connectionTitle}
        >
          <span
            className={clsx('w-[7px] h-[7px] rounded-full shrink-0', connectionPill.dotClassName)}
          />
          <span className="truncate">{connectionPill.label}</span>
          {connectPopoverOpen ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
          ) : (
            <ChevronUp className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
          )}
        </button>

        {/* The removed mobile drawer used to be the only daily-reset readout below 768px, so the
            narrow status bar carries it now. It keeps its full width and the pill truncates first. */}
        <span className="tabular-nums whitespace-nowrap text-text-muted shrink-0">
          {t('redesign.status.dailyReset', { time: resetCountdown })}
        </span>

        <div className="flex items-center gap-1.5 shrink-0">
          <IntegrityBadge compact />
          <button
            type="button"
            onClick={() => setTheme(isDark ? 'light' : 'dark')}
            aria-label={isDark ? t('settings.themeLight', '浅色模式') : t('settings.themeDark', '深色模式')}
            title={isDark ? t('settings.themeLight', '浅色模式') : t('settings.themeDark', '深色模式')}
            className="w-7 h-7 rounded-[6px] border border-border-strong bg-bg-elevated inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors shrink-0"
          >
            {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
        </div>
      </footer>
    );
  }

  return (
    <footer className="h-8 shrink-0 bg-bg-chrome border-t border-border-chrome flex items-stretch text-xs text-text-secondary select-none">
      {/* Left block flush-aligned with DesktopSidebar seam; follows the rail width when collapsed */}
      <div
        className={clsx(
          'mp-nav-rail mp-nav-seam shrink-0 border-r border-border-chrome flex items-center min-w-0 overflow-hidden',
          sidebarCollapsed
            ? 'w-[var(--mp-sidebar-collapsed-width)]'
            : 'w-[var(--mp-sidebar-width)]',
        )}
      >
        <Tooltip
          content={deviceLabel || (sidebarCollapsed ? connectionPill.label : undefined)}
          className={connectPopoverOpen ? 'hidden' : undefined}
        >
          <button
            id="connection-panel"
            ref={connectAnchorRef}
            type="button"
            data-connect-trigger="true"
            onClick={(e) => toggleConnectPopover(e.currentTarget)}
            aria-expanded={connectPopoverOpen}
            aria-label={deviceLabel ? `${connectionPill.label}, ${deviceLabel}` : connectionPill.label}
            className="mp-nav-conn flex w-full h-full items-center text-text-secondary hover:text-text-primary hover:bg-bg-hover"
          >
            <span
              className={clsx('w-[7px] h-[7px] rounded-full shrink-0', connectionPill.dotClassName)}
            />
            <span className="mp-nav-fade mp-nav-fade-conn inline-flex flex-1 items-center justify-between gap-1 min-w-0">
              <span className="min-w-0 truncate">{connectionPill.label}</span>
              {connectPopoverOpen ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
              ) : (
                <ChevronUp className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
              )}
            </span>
          </button>
        </Tooltip>
      </div>

      {/* Right main status bar zone */}
      <div className="flex-1 min-w-0 px-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 min-w-0">
          {tauriRuntime && (
            <button
              type="button"
              onClick={() => navigateRootPage('assist')}
              className="inline-flex min-w-0 items-center gap-2 h-6 px-2 -ml-2 rounded-[4px] text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors whitespace-nowrap font-medium"
            >
              <span className="truncate">{t('residentAssist.title', '常驻辅助')}</span>
              <span className={assistEnabled ? 'text-success' : 'text-text-muted'}>
                {assistEnabled ? t('redesign.status.on') : t('redesign.status.off')}
              </span>
              <kbd className="mp-kbd mp-status-key">{dialogueHotkey}</kbd>
            </button>
          )}
          {tauriRuntime && <MinimapToolbarButtons placement="status" />}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <IntegrityBadge />
          {tauriRuntime && updateState !== 'hidden' && (
            <>
              <button
                ref={updateLinkRef}
                type="button"
                data-testid="statusbar-update"
                data-update-state={updateState}
                disabled={updateState === 'applying'}
                onClick={handleUpdateClick}
                className={clsx(
                  'inline-flex items-center gap-1.5 h-6 px-3 rounded-full border text-xs font-semibold transition-colors whitespace-nowrap tabular-nums disabled:opacity-60',
                  showStatusUpdatePanel
                    ? 'bg-accent border-accent text-on-accent'
                    : updateState === 'failed'
                      ? 'border-error/35 bg-error/10 text-error'
                      : updateState === 'attention'
                        ? 'border-warning/35 bg-warning/10 text-warning'
                        : updateState === 'ready'
                          ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent hover:brightness-95'
                          : 'border-border-strong bg-bg-elevated text-text-secondary font-medium',
                )}
              >
                {updateState === 'attention' || updateState === 'failed' ? (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                ) : updateState === 'downloading' || updateState === 'applying' ? (
                  <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" aria-hidden="true" />
                ) : (
                  <ArrowDownToLine className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{updateLabel}</span>
              </button>
              <span className="w-px h-3 bg-border-strong shrink-0" aria-hidden="true" />
            </>
          )}

          <SelectDropdown
            value={gameServer ?? ''}
            options={serverOptions}
            ariaLabel={t('redesign.status.gameServer')}
            minMenuWidth={208}
            triggerClassName="px-1.5 tabular-nums whitespace-nowrap"
            compactTrigger={{
              content: (
                <>
                  {gameServer
                    ? t('redesign.status.dailyReset', { time: resetCountdown })
                    : t('redesign.status.gameServer')}
                  <ChevronUp aria-hidden="true" className="size-3 opacity-75" />
                </>
              ),
              tooltip: (
                <span className="flex flex-col gap-0.5">
                  {selectedServer && <span className="font-medium">{selectedServer.label}</span>}
                  <span>{t('redesign.status.resetSchedule', {
                    time: `${String(PETIT_DAILY_RESET_HOUR).padStart(2, '0')}:00`,
                  })}</span>
                </span>
              ),
            }}
            onChange={(value) => {
              const server = parseGameServer(value);
              if (server) setGameServer(server);
            }}
          />

          <span className="w-px h-3 bg-border-strong shrink-0" aria-hidden="true" />

          {tauriRuntime && <WindowPinControl />}

          <SelectDropdown
            value={theme}
            ariaLabel={t('settings.theme')}
            minMenuWidth={152}
            compactTrigger={{
              content: <ThemeIcon className="size-3.5" aria-hidden="true" />,
              tooltip: t('settings.theme'),
            }}
            options={[
              { value: 'system', label: t('settings.themeSystem'), leading: <Monitor className="size-4" /> },
              { value: 'light', label: t('settings.themeLight'), leading: <Sun className="size-4" /> },
              { value: 'dark', label: t('settings.themeDark'), leading: <Moon className="size-4" /> },
            ]}
            onChange={(mode) => {
              if (mode === 'system' || mode === 'light' || mode === 'dark') setTheme(mode);
            }}
          />
        </div>
      </div>

      {showStatusUpdatePanel && (
        <Suspense fallback={null}>
          <LazyUpdatePanel
            onClose={() => setShowStatusUpdatePanel(false)}
            anchorRef={updateLinkRef}
          />
        </Suspense>
      )}
    </footer>
  );
}
