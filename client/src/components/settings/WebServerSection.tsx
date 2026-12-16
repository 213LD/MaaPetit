import { useTranslation } from 'react-i18next';
import { ExternalLink, RotateCw, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { isTauri, loggers } from '@/utils';
import { useAppStore } from '@/stores/appStore.ts';
import { useShallow } from 'zustand/react/shallow';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { SwitchButton } from '@/components/FormControls.tsx';
import { CopyValue, WebDevices } from './WebDevices';
import { renderInlineAddressNode } from './WebPairingModal';
import { Tooltip } from '@/components/ui/Tooltip';
import { HelpTip } from '@/components/ui/HelpTip';
import { SelectDropdown, type SelectDropdownOption } from '@/components/ui/SelectDropdown';
import type { WebServerInfo } from '@/utils/pairingUrl';

export type { WebServerInfo };

// 与后端 `maapetit-web` 的 `MAX_PORT_ATTEMPTS` 对齐，端口顺延仅可能向上递增 1..9。
const MAX_PORT_FALLBACK_ATTEMPTS = 10;

// 只保留用户明确选过的地址、最近一次运行态快照与本次会话主动修改端口状态，重新进入设置页时不闪烁、不误报。
let preferredIp: string | undefined;
let lastKnownInfo: WebServerInfo | null = null;
let portEditedInSession = false;

export function getEffectivePortDisplay(
  info: WebServerInfo | null,
  configuredPort: number,
  portEditedByUser: boolean,
): { port: number; fallbackFrom: number | null } {
  if (!portEditedByUser && info?.running && info.port !== null) {
    if (info.port === configuredPort) {
      return { port: info.port, fallbackFrom: null };
    }
    if (info.port > configuredPort && info.port < configuredPort + MAX_PORT_FALLBACK_ATTEMPTS) {
      return { port: info.port, fallbackFrom: configuredPort };
    }
  }
  return { port: configuredPort, fallbackFrom: null };
}

export function resolvePortInputCommit(opts: {
  rawInput: string;
  configuredPort: number;
  info: WebServerInfo | null;
  portEditedByUser: boolean;
}): {
  action: 'reset' | 'noop' | 'commit';
  nextInput: string;
  nextConfiguredPort?: number;
  nextPortEdited?: boolean;
  needsRestart?: boolean;
} {
  const { rawInput, configuredPort, info, portEditedByUser } = opts;
  const { port: displayedPort } = getEffectivePortDisplay(info, configuredPort, portEditedByUser);
  const parsed = parseInt(rawInput, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
    return { action: 'reset', nextInput: String(displayedPort) };
  }
  if (parsed === displayedPort) {
    return { action: 'noop', nextInput: String(displayedPort) };
  }
  const matchesRunningPort = Boolean(info?.running && info.port !== null && parsed === info.port);
  return {
    action: 'commit',
    nextInput: String(parsed),
    nextConfiguredPort: parsed,
    nextPortEdited: !matchesRunningPort,
    needsRestart: !matchesRunningPort,
  };
}

export function getAddressOptions(info: WebServerInfo | null) {
  if (!info?.running || !info.port) return [];
  const addresses = info.allowLanAccess && info.lanAddresses.length
    ? info.lanAddresses
    : [{ ip: '127.0.0.1', name: '' }];
  return addresses.map(({ ip, name }) => ({
    value: ip,
    label: `http://${ip}:${info.port}`,
    description: name,
  }));
}

export function WebServerSection({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const {
    allowLanAccess,
    setAllowLanAccess,
    webServerEnabled,
    setWebServerEnabled,
    webServerPort: configuredPort,
    setWebServerPort: setConfiguredPort,
  } = useAppStore(
    useShallow((state) => ({
      allowLanAccess: state.allowLanAccess,
      setAllowLanAccess: state.setAllowLanAccess,
      webServerEnabled: state.webServerEnabled,
      setWebServerEnabled: state.setWebServerEnabled,
      webServerPort: state.webServerPort,
      setWebServerPort: state.setWebServerPort,
    })),
  );
  const [showRestartPrompt, setShowRestartPrompt] = useState(false);
  const [portEditedByUser, setPortEditedByUser] = useState(() => portEditedInSession);
  const [info, setInfo] = useState<WebServerInfo | null>(() => lastKnownInfo);
  const [infoFailed, setInfoFailed] = useState(false);
  const [selectedIp, setSelectedIp] = useState(preferredIp);
  const [deviceCount, setDeviceCount] = useState<number | undefined>();

  const { port: displayedPort, fallbackFrom } = getEffectivePortDisplay(info, configuredPort, portEditedByUser);
  const [portInput, setPortInput] = useState(String(displayedPort));

  useEffect(() => {
    setPortInput(String(displayedPort));
  }, [displayedPort]);

  // Dismiss restart banner automatically if the user reverts settings back to the running state.
  useEffect(() => {
    if (!showRestartPrompt || !info) return;
    const portMatchesRunning =
      info.port === configuredPort || (!portEditedByUser && fallbackFrom !== null);
    const matchesRunning = info.running
      ? webServerEnabled && allowLanAccess === info.allowLanAccess && portMatchesRunning
      : !webServerEnabled;
    if (matchesRunning) {
      setShowRestartPrompt(false);
    }
  }, [showRestartPrompt, info, webServerEnabled, allowLanAccess, configuredPort, portEditedByUser, fallbackFrom]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let loading = false;
    let timer: number | undefined;
    const refresh = async () => {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const next = await invoke<WebServerInfo>('get_web_server_info');
        if (disposed) return;
        if (preferredIp && !next.lanAddresses.some(({ ip }) => ip === preferredIp)) {
          preferredIp = undefined;
          setSelectedIp(undefined);
        }
        lastKnownInfo = next;
        setInfo(next);
        setInfoFailed(false);
      } catch (err) {
        if (!disposed) setInfoFailed(true);
        loggers.ui.error('获取 Web 服务状态失败:', err);
      } finally {
        loading = false;
      }
    };
    const updateVisibility = () => {
      window.clearInterval(timer);
      if (!document.hidden) {
        void refresh();
        timer = window.setInterval(refresh, 10_000);
      }
    };
    updateVisibility();
    document.addEventListener('visibilitychange', updateVisibility);
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', updateVisibility);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const options = useMemo(() => getAddressOptions(info), [info]);
  const selected = options.find(({ value }) => value === selectedIp) ?? options[0];
  const listeningAddress = selected?.label;

  // Map inline NIC badge onto SelectDropdown options without altering `getAddressOptions`'s return shape.
  const dropdownOptions = useMemo<SelectDropdownOption[]>(
    () =>
      options.map((opt) => ({
        value: opt.value,
        label: opt.description ? `${opt.label} (${opt.description})` : opt.label,
        renderLabel: renderInlineAddressNode(opt.label, opt.description),
      })),
    [options],
  );

  const handleSelectIp = useCallback((ip: string) => {
    preferredIp = ip;
    setSelectedIp(ip);
  }, []);

  const [pendingLan, setPendingLan] = useState<'lan' | 'server' | null>(null);

  function changeAccess(target: 'lan' | 'server', enabled: boolean) {
    if (enabled && (target === 'lan' || allowLanAccess)) {
      setPendingLan(target);
      return;
    }
    applyAccess(target, enabled);
  }

  function applyAccess(target: 'lan' | 'server', enabled: boolean) {
    if (target === 'lan') setAllowLanAccess(enabled);
    else setWebServerEnabled(enabled);
    setPendingLan(null);
    setShowRestartPrompt(true);
  }

  const handlePortBlur = useCallback(() => {
    const result = resolvePortInputCommit({
      rawInput: portInput,
      configuredPort,
      info,
      portEditedByUser,
    });
    setPortInput(result.nextInput);
    if (result.action === 'commit') {
      if (result.nextConfiguredPort !== undefined && result.nextConfiguredPort !== configuredPort) {
        setConfiguredPort(result.nextConfiguredPort);
      }
      const nextEdited = Boolean(result.nextPortEdited);
      portEditedInSession = nextEdited;
      setPortEditedByUser(nextEdited);
      if (isTauri() && result.needsRestart) {
        setShowRestartPrompt(true);
      }
    }
  }, [portInput, configuredPort, info, portEditedByUser, setConfiguredPort]);

  const handleRestart = useCallback(async () => {
    try {
      const { restartApp } = await import('@/services/updateService.ts');
      await restartApp();
    } catch (err) {
      loggers.ui.error('重启失败:', err);
    }
  }, []);

  const handleOpenWebServer = async () => {
    if (!listeningAddress) return;
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(listeningAddress);
  };

  if (!isTauri()) {
    return <section id="section-webserver"><WebDevices desktop={false} /></section>;
  }

  const openButton = (
    <button type="button" onClick={handleOpenWebServer} className="mp-btn mp-btn-sm">
      <ExternalLink size={15} aria-hidden />
      {t('webserver.open')}
    </button>
  );

  return (
    <section id="section-webserver" className="@container space-y-5">
      {!compact && <h2 className="text-base font-bold text-text-primary">{t('webserver.title')}</h2>}
      <div className="mp-card overflow-hidden">
        {/* Row 1: Enable server */}
        <div className="mp-set-row">
          <div className="flex flex-wrap items-center gap-2">
            <div className="mp-set-row-label">
              {t('webserver.enabled')}
              <HelpTip alwaysVisible content={t('webserver.enabledHint')} />
            </div>
            {infoFailed ? (
              <span className="mp-pill mp-pill-neutral text-red-700 dark:text-error">
                {t('webserver.unavailable')}
              </span>
            ) : info && (
              <span className={info.running ? 'mp-pill mp-pill-ok' : 'mp-pill mp-pill-neutral'}>
                {t(info.running ? 'webserver.running' : 'webserver.notListening')}
              </span>
            )}
          </div>
          <SwitchButton
            ariaLabel={t('webserver.enabled')}
            value={webServerEnabled}
            onChange={(value) => changeAccess('server', value)}
          />
        </div>

        {/* Row 2: Allow LAN access */}
        <div className="mp-set-row">
          <div className="mp-set-row-label">
            {t('webserver.allowLanAccess')}
            <Tooltip content={t('webserver.allowLanAccessHint')}>
              <button
                type="button"
                aria-label={t('webserver.allowLanAccessHint')}
                className="inline-flex cursor-help items-center justify-center rounded p-1 text-warning focus-visible:ring-2 focus-visible:ring-accent"
              >
                <TriangleAlert size={16} aria-hidden />
              </button>
            </Tooltip>
          </div>
          <SwitchButton
            ariaLabel={t('webserver.allowLanAccess')}
            value={allowLanAccess}
            onChange={(value) => changeAccess('lan', value)}
          />
        </div>

        {/* Row 3: Listening port */}
        <div className="mp-set-row">
          <div className="flex flex-wrap items-center gap-2">
            <div className="mp-set-row-label">
              {t('webserver.port')}
              <HelpTip alwaysVisible content={t('webserver.portHint')} />
            </div>
            {fallbackFrom !== null && (
              <Tooltip content={t('webserver.portFallbackHint', { configured: fallbackFrom, actual: displayedPort })}>
                <span className="mp-pill mp-pill-neutral tabular-nums text-[var(--mp-warn-btn-text)] bg-[var(--mp-warn-btn-bg)]">
                  {t('webserver.portFallbackBadge', { configured: fallbackFrom })}
                </span>
              </Tooltip>
            )}
          </div>
          <input
            type="number"
            min={1}
            max={65535}
            value={portInput}
            aria-label={t('webserver.port')}
            onChange={(e) => setPortInput(e.target.value)}
            onBlur={handlePortBlur}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            className="mp-input !h-8 w-24 no-spinner font-mono text-center tabular-nums"
          />
        </div>

        {/* Soft live-status footer (only when running or reporting status fetch failure) */}
        {infoFailed ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-error/10 px-4 py-3 text-xs text-red-700 dark:text-error"
          >
            {t('webserver.statusUnavailable')}
          </div>
        ) : listeningAddress && selected && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-bg-tertiary/70 px-4 py-3 dark:bg-bg-tertiary/40">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
              <div className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-text-secondary">
                {t('webserver.address')}
                <HelpTip alwaysVisible content={t('webserver.addressHint')} />
              </div>
              {dropdownOptions.length > 1 ? (
                <SelectDropdown
                  ariaLabel={t('webserver.address')}
                  value={selected.value}
                  options={dropdownOptions}
                  className="max-w-full"
                  triggerClassName="!h-8 rounded-lg border border-border bg-bg-elevated/90 px-3 text-[13px]"
                  minMenuWidth={280}
                  onChange={handleSelectIp}
                />
              ) : (
                <div className="inline-flex h-8 max-w-full items-center rounded-lg border border-border bg-bg-elevated/90 px-3">
                  {renderInlineAddressNode(
                    listeningAddress,
                    selected.description || (!info?.allowLanAccess ? t('webserver.localOnlyTag') : undefined),
                  )}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <CopyValue key={listeningAddress} value={listeningAddress} />
              {deviceCount === 0 ? (
                <Tooltip content={t('webserver.openUnpairedHint')}>
                  <span className="inline-flex">{openButton}</span>
                </Tooltip>
              ) : (
                openButton
              )}
            </div>
          </div>
        )}

        {/* Restart prompt pinned to the very bottom of the Web Server card (Scheme A: mp-btn-warn) */}
        {showRestartPrompt && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-[var(--mp-warn-btn-bg)]/70 px-4 py-3 text-[13px]">
            <span className="inline-flex items-center gap-2 text-[var(--mp-warn-btn-text)]">
              <RotateCw size={15} className="shrink-0 text-warning" aria-hidden />
              {t('webserver.restartMessage')}
            </span>
            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowRestartPrompt(false)}
                className="mp-btn mp-btn-sm mp-btn-ghost"
              >
                {t('webserver.restartLater')}
              </button>
              <button
                type="button"
                onClick={handleRestart}
                className="mp-btn mp-btn-sm mp-btn-warn"
              >
                {t('webserver.restartNow')}
              </button>
            </div>
          </div>
        )}
      </div>

      {listeningAddress ? (
        <WebDevices
          desktop
          serverInfo={info}
          infoFailed={infoFailed}
          addressOptions={options}
          selectedIp={selected?.value}
          onSelectIp={handleSelectIp}
          onDeviceCountChange={setDeviceCount}
        />
      ) : (
        <div className="space-y-3">
          <h3 className="text-base font-bold text-text-primary">{t('webserver.devices')}</h3>
          <div className="mp-card px-4 py-6 text-center text-sm text-text-secondary">
            {t(
              infoFailed
                ? 'webserver.statusUnavailable'
                : info === null
                  ? 'common.loading'
                  : 'webserver.devicesStoppedHint',
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={pendingLan !== null}
        title={t('webserver.lanWarningTitle')}
        message={t('webserver.lanWarning')}
        confirmText={t('webserver.enableLanHttp')}
        cancelText={t('common.cancel')}
        destructive
        confirmOnEnter={false}
        onCancel={() => setPendingLan(null)}
        onConfirm={() => pendingLan && applyAccess(pendingLan, true)}
      />
    </section>
  );
}
