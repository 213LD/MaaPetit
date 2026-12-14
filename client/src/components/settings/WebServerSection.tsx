import { useTranslation } from 'react-i18next';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { isTauri, loggers } from '@/utils';
import { useAppStore } from '@/stores/appStore.ts';
import { useShallow } from 'zustand/react/shallow';
import { SwitchButton } from '@/components/FormControls.tsx';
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
  const listeningAddress = isTauri() ? selected?.label : window.location.origin;

  const handleLanAccessToggle = useCallback(
    (v: boolean) => {
      setAllowLanAccess(v);
      if (isTauri()) setShowRestartPrompt(true);
    },
    [setAllowLanAccess],
  );

  const handleWebServerToggle = useCallback(
    (v: boolean) => {
      setWebServerEnabled(v);
      if (isTauri()) setShowRestartPrompt(true);
    },
    [setWebServerEnabled],
  );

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

  const [copiedAddress, setCopiedAddress] = useState<string>();
  const copiedAddr = !!listeningAddress && copiedAddress === listeningAddress;

  useEffect(() => {
    if (!copiedAddress) return;
    const timer = window.setTimeout(() => setCopiedAddress(undefined), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedAddress]);

  const handleOpenWebServer = useCallback(async () => {
    if (!listeningAddress) return;
    if (isTauri()) {
      const { openUrl } = await import('@tauri-apps/plugin-opener');
      await openUrl(listeningAddress);
    } else {
      window.open(listeningAddress, '_blank');
    }
  }, [listeningAddress]);

  const handleCopyAddress = useCallback(() => {
    if (!listeningAddress) return;
    void navigator.clipboard.writeText(listeningAddress).then(() => {
      setCopiedAddress(listeningAddress);
    });
  }, [listeningAddress]);

  return (
    <section id="section-webserver" className="space-y-4">
      {!compact && (
        <h2 className="text-base font-bold text-text-primary">{t('webserver.title')}</h2>
      )}

      <div className="mp-card">
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="flex items-center gap-2">
              <div className="mp-set-row-label">
                <span>{t('webserver.enabled')}</span>
                <HelpTip
                  alwaysVisible
                  content={t('webserver.enabledHint')}
                />
              </div>
              {listeningAddress && <span className="mp-pill mp-pill-ok">{t('webserver.running')}</span>}
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton value={webServerEnabled} onChange={handleWebServerToggle} />
          </div>
        </div>

        <div className="mp-set-row !items-start !gap-2">
          <div className="mp-set-row-left pt-1.5">
            <div className="mp-set-row-label">
              <span>{t('webserver.address')}</span>
              <HelpTip
                alwaysVisible
                content={t('webserver.addressHint')}
              />
            </div>
          </div>
          <div className="flex min-w-0 max-w-[calc(100%-128px)] flex-col items-end gap-2">
            {options.length > 1 ? (
              <SelectDropdown
                ariaLabel={t('webserver.address')}
                value={selected.value}
                options={options}
                className="w-[260px] max-w-full"
                triggerClassName="!h-8 !px-1.5 text-xs font-mono"
                minMenuWidth={280}
                onChange={(ip) => {
                  preferredIp = ip;
                  setSelectedIp(ip);
                }}
              />
            ) : (
              <span
                title={listeningAddress}
                className="min-h-8 max-w-full break-all rounded-[8px] border border-border bg-bg-canvas px-2 py-1.5 font-mono text-xs leading-[18px] text-text-primary"
              >
                {listeningAddress ?? t('webserver.notListening')}
              </span>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                disabled={!listeningAddress}
                onClick={handleCopyAddress}
                className="mp-btn mp-btn-sm disabled:opacity-45"
              >
                {copiedAddr ? (
                  <Check className="w-3.5 h-3.5 text-success" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                <span>{copiedAddr ? t('webserver.copied') : t('webserver.copy')}</span>
              </button>
              <button
                type="button"
                disabled={!listeningAddress}
                onClick={handleOpenWebServer}
                className="mp-btn mp-btn-sm disabled:opacity-45"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>{t('webserver.open')}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('webserver.port')}</span>
              <HelpTip
                alwaysVisible
                content={t('webserver.portHint')}
              />
            </div>
          </div>
          <div className="mp-set-row-right">
            <input
              type="number"
              min={1}
              max={65535}
              value={portInput}
              aria-label={t('webserver.port')}
              onChange={(e) => setPortInput(e.target.value)}
              onBlur={handlePortBlur}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
              className="mp-input !h-8 w-24 no-spinner font-mono text-center tabular-nums"
            />
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('webserver.allowLanAccess', '允许局域网访问')}</span>
              <HelpTip
                alwaysVisible
                content={t('webserver.allowLanAccessHint')}
              />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton value={allowLanAccess} onChange={handleLanAccessToggle} />
          </div>
        </div>
      </div>

      {showRestartPrompt && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-accent/30 bg-accent/6 px-4 py-3 text-[13px]">
          <span className="text-text-primary">{t('webserver.restartMessage')}</span>
          <div className="flex items-center gap-2 shrink-0">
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
              className="mp-btn mp-btn-sm mp-btn-primary"
            >
              {t('webserver.restartNow')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
