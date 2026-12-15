import { useTranslation } from 'react-i18next';
import { ExternalLink, RotateCw, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { isTauri, loggers } from '@/utils';
import { useAppStore } from '@/stores/appStore.ts';
import { useShallow } from 'zustand/react/shallow';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { SwitchButton } from '@/components/FormControls.tsx';
import { CopyValue, WebDevices } from './WebDevices';
import { Tooltip } from '@/components/ui/Tooltip';
import { HelpTip } from '@/components/ui/HelpTip';
import { SelectDropdown } from '@/components/ui/SelectDropdown';

export interface WebServerInfo {
  running: boolean;
  port: number | null;
  allowLanAccess: boolean;
  lanAddresses: { ip: string; name: string }[];
}

// 只保留用户明确选过的地址，重新进入设置页时仍有效。
let preferredIp: string | undefined;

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
  const [portInput, setPortInput] = useState(String(configuredPort));
  const [info, setInfo] = useState<WebServerInfo | null>(null);
  const [selectedIp, setSelectedIp] = useState(preferredIp);

  useEffect(() => {
    setPortInput(String(configuredPort));
  }, [configuredPort]);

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
        setInfo(next);
      } catch (err) {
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

  const options = getAddressOptions(info);
  const selected = options.find(({ value }) => value === selectedIp) ?? options[0];
  const listeningAddress = selected?.label;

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
    const parsed = parseInt(portInput, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
      setPortInput(String(configuredPort));
      return;
    }
    if (parsed !== configuredPort) {
      setConfiguredPort(parsed);
      if (isTauri()) setShowRestartPrompt(true);
    }
  }, [portInput, configuredPort, setConfiguredPort]);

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

  return (
    <section id="section-webserver" className="@container space-y-5">
      {!compact && <h2 className="text-base font-bold text-text-primary">{t('webserver.title')}</h2>}
      <div className="mp-card">
        <div className="mp-set-row">
          <div className="flex flex-wrap items-center gap-2">
            <div className="mp-set-row-label">
              {t('webserver.enabled')}
              <HelpTip alwaysVisible content={t('webserver.enabledHint')} />
            </div>
            {info && <span className={info.running ? 'mp-pill mp-pill-ok' : 'mp-pill mp-pill-neutral'}>
              {t(info.running ? 'webserver.running' : 'webserver.notListening')}
            </span>}
          </div>
          <SwitchButton ariaLabel={t('webserver.enabled')} value={webServerEnabled} onChange={value => changeAccess('server', value)} />
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-label">
            {t('webserver.port')}
            <HelpTip alwaysVisible content={t('webserver.portHint')} />
          </div>
          <input
            type="number"
            min={1}
            max={65535}
            value={portInput}
            aria-label={t('webserver.port')}
            onChange={e => setPortInput(e.target.value)}
            onBlur={handlePortBlur}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            className="mp-input !h-8 w-24 no-spinner font-mono text-center tabular-nums"
          />
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-label">
            {t('webserver.allowLanAccess')}
            <Tooltip content={t('webserver.allowLanAccessHint')}>
              <button type="button" aria-label={t('webserver.allowLanAccessHint')}
                className="inline-flex cursor-help items-center justify-center rounded p-1 text-warning focus-visible:ring-2 focus-visible:ring-accent">
                <TriangleAlert size={16} aria-hidden />
              </button>
            </Tooltip>
          </div>
          <SwitchButton ariaLabel={t('webserver.allowLanAccess')} value={allowLanAccess} onChange={value => changeAccess('lan', value)} />
        </div>
        {showRestartPrompt && (
          <div className="flex flex-wrap items-center justify-between gap-2 bg-accent/5 px-4 py-2 text-[13px]">
            <span className="inline-flex items-center gap-2 text-text-secondary">
              <RotateCw size={15} aria-hidden />{t('webserver.restartMessage')}
            </span>
            <div className="ml-auto flex items-center gap-1">
              <button type="button" onClick={() => setShowRestartPrompt(false)} className="mp-btn mp-btn-sm mp-btn-ghost">
                {t('webserver.restartLater')}
              </button>
              <button type="button" onClick={handleRestart} className="mp-btn mp-btn-sm text-accent">
                {t('webserver.restartNow')}
              </button>
            </div>
          </div>
        )}
      </div>
      {listeningAddress && (
        <WebDevices desktop>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="mp-set-row-label">
              {t('webserver.address')}
              <HelpTip alwaysVisible content={t('webserver.addressHint')} />
            </div>
            <div className="flex min-w-0 grow flex-wrap items-center gap-2 @lg:justify-end">
              {options.length > 1 ? (
                <SelectDropdown
                  ariaLabel={t('webserver.address')}
                  value={selected.value}
                  options={options}
                  className="w-64 max-w-full"
                  triggerClassName="!h-8 text-[13px] font-mono"
                  minMenuWidth={260}
                  onChange={ip => { preferredIp = ip; setSelectedIp(ip); }}
                />
              ) : (
                <code className="select-all break-all font-mono text-[13px] text-text-primary">{listeningAddress}</code>
              )}
              <div className="flex items-center gap-2">
                <CopyValue key={listeningAddress} value={listeningAddress} />
                <button type="button" onClick={handleOpenWebServer} className="mp-btn mp-btn-sm">
                  <ExternalLink size={15} aria-hidden />{t('webserver.open')}
                </button>
              </div>
            </div>
          </div>
        </WebDevices>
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
