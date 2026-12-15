import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Check, Clock3, Copy, KeyRound, LoaderCircle, LogOut, Monitor, MonitorSmartphone, RefreshCw, Smartphone } from 'lucide-react';
import { command } from '@/services/hostClient';
import { apiDelete, apiGet } from '@/utils/backendApi';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/Tooltip';

interface Device {
  id: string;
  device: string;
  current: boolean;
  pairedAt: number;
}

interface SessionSnapshot {
  devices: Device[];
  pairingSecondsLeft: number | null;
}

type Pairing = { state: 'idle' } | { state: 'issuing' } | { state: 'issued'; code: string };
type Mode = { desktop: true; children: ReactNode } | { desktop: false; children?: never };

export function CopyValue({ value }: { value: string }) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState<'copied' | 'copyError'>();
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('copied');
    } catch {
      setFeedback('copyError');
    }
  }
  return (
    <button type="button" onClick={copy} className="mp-btn mp-btn-sm" aria-live="polite">
      {feedback === 'copied' ? <Check size={15} className="text-success" /> : <Copy size={15} />}
      <span className="inline-grid">
        <span aria-hidden className="invisible col-start-1 row-start-1">{t('webserver.copied')}</span>
        <span className="col-start-1 row-start-1">{t(`webserver.${feedback ?? 'copy'}`)}</span>
      </span>
    </button>
  );
}

function deviceName(agent: string) {
  const browser = /Edg(?:A|iOS)?\//.test(agent) ? 'Edge'
    : /Firefox|FxiOS/.test(agent) ? 'Firefox'
    : /Chrome|CriOS/.test(agent) ? 'Chrome'
    : /Safari/.test(agent) ? 'Safari' : null;
  const platform = agent.match(/iPhone|iPad|Android|Windows|Macintosh/)?.[0] ?? agent.match(/Linux/)?.[0];
  if (!browser || !platform) return agent;
  return `${browser} (${platform === 'Macintosh' ? 'macOS' : platform})`;
}

export function WebDevices({ desktop, children }: Mode) {
  const { t, i18n } = useTranslation();
  const [devices, setDevices] = useState<Device[]>();
  const [pairing, setPairing] = useState<Pairing>({ state: 'idle' });
  const [expires, setExpires] = useState<Date>();
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [revoking, setRevoking] = useState<string>();
  const [pending, setPending] = useState<{ id: string; title: string }>();
  const issued = pairing.state === 'issued';

  useEffect(() => {
    if (revoking || pairing.state === 'issuing') return;
    let active = true;
    let loading = false;
    let timer: number;
    async function refresh() {
      window.clearTimeout(timer);
      if (document.hidden || loading) return;
      loading = true;
      try {
        const snapshot = desktop
          ? await invoke<SessionSnapshot>('web_sessions')
          : { devices: await apiGet<Device[]>('/sessions'), pairingSecondsLeft: null };
        if (!active) return;
        setDevices(snapshot.devices);
        if (issued) {
          if (snapshot.pairingSecondsLeft == null) setPairing({ state: 'idle' });
          else setExpires(new Date(Date.now() + snapshot.pairingSecondsLeft * 1000));
        }
        setFailed(false);
      } catch {
        if (active) setFailed(true);
      } finally {
        loading = false;
        if (active) timer = window.setTimeout(refresh, issued ? 2000 : 15000);
      }
    }
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [desktop, pairing.state, issued, revoking]);

  async function issue() {
    setPairing({ state: 'issuing' });
    setExpires(undefined);
    setActionError(false);
    try {
      setPairing({ state: 'issued', code: await invoke<string>('pair_web') });
    } catch {
      setPairing({ state: 'idle' });
      setActionError(true);
    }
  }

  async function revoke(id: string) {
    setRevoking(id);
    setActionError(false);
    try {
      if (id === 'current') {
        await apiDelete('/session');
        window.location.reload();
        return;
      }
      await command('revoke_session', '/sessions/revoke', { id });
      if (!desktop && id === 'all') {
        window.location.reload();
      }
      setDevices(rows => rows?.filter(row => id !== 'all' && row.id !== id));
    } catch {
      setActionError(true);
    } finally {
      setRevoking(undefined);
    }
  }

  const time = new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const date = new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const PairIcon = issued ? RefreshCw : KeyRound;
  return (
    <div className="space-y-3">
      {desktop && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-bold text-text-primary">{t('webserver.pairing')}</h3>
          <button type="button" className="mp-btn mp-btn-primary" onClick={issue} disabled={pairing.state === 'issuing'}>
            {pairing.state === 'issuing' ? <LoaderCircle size={16} className="animate-spin" /> : <PairIcon size={16} />}
            {t(issued ? 'webserver.regenerate' : 'webserver.pair')}
          </button>
        </div>
      )}
      <div className="mp-card">
        {children && <div className="px-4 py-3">{children}</div>}
        {pairing.state === 'issued' && (
          <div className="flex flex-wrap items-center justify-between gap-3 bg-accent/5 px-4 py-3">
            <div className="min-w-0 flex-1 space-y-1">
              <span className="flex flex-wrap items-center gap-2 text-xs font-medium text-accent">
                {t('webserver.code')}
                {expires && <span className="inline-flex items-center gap-1 text-text-secondary">
                  <Clock3 size={13} />{t('webserver.expires', { time: time.format(expires) })}
                </span>}
              </span>
              <code className="block select-all break-all font-mono text-sm text-text-primary">{pairing.code}</code>
            </div>
            <CopyValue key={pairing.code} value={pairing.code} />
          </div>
        )}
        <div className={desktop ? 'border-t border-border px-4 py-3' : 'px-4 py-3'}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="mp-set-row-label">
              {t('webserver.devices')}
              {!!devices?.length && <span className="mp-pill mp-pill-neutral">{devices.length}</span>}
            </h3>
            {devices && devices.length > 1 && (
              <button type="button" className="mp-btn mp-btn-ghost mp-btn-sm" disabled={!!revoking} onClick={() => setPending({ id: 'all', title: t('webserver.revokeAll') })}>
                <LogOut size={14} />{t('webserver.revokeAll')}
              </button>
            )}
          </div>
          {(failed || actionError) && <p className="mt-2 text-sm text-error" role="alert">{t('webserver.deviceError')}</p>}
          {!desktop && failed && !devices?.some(row => row.current) && (
            <button type="button" className="mp-btn mp-btn-sm mt-2" disabled={!!revoking} onClick={() => setPending({ id: 'current', title: t('webserver.logout') })}>
              {t('webserver.logout')}
            </button>
          )}
          {!failed && !devices?.length && (
            <div className="flex items-center justify-center gap-2 py-5 text-sm text-text-secondary">
              <MonitorSmartphone size={20} strokeWidth={1.6} aria-hidden />
              {t(devices ? 'webserver.empty' : 'common.loading')}
            </div>
          )}
          {devices?.map(row => {
            const pairedAt = new Date(row.pairedAt * 1000);
            const action = t(row.current ? 'webserver.logout' : 'webserver.revoke');
            const Icon = /Android|iPhone|iPad|Mobile/.test(row.device) ? Smartphone : Monitor;
            return (
              <div key={row.id} className="flex items-center gap-3 py-2">
                <Icon size={19} className="shrink-0 text-text-secondary" aria-hidden />
                <div className="min-w-0 flex-1">
                  <Tooltip content={row.device}>
                    <span tabIndex={0} className="block truncate text-sm font-medium">{deviceName(row.device)}</span>
                  </Tooltip>
                  <time className="text-xs text-text-secondary" dateTime={pairedAt.toISOString()}>
                    {t('webserver.pairedAt', { time: date.format(pairedAt) })}
                  </time>
                </div>
                <button type="button" className="mp-btn mp-btn-sm" disabled={!!revoking} onClick={() => setPending({ id: row.current ? 'current' : row.id, title: action })}>
                  {action}
                </button>
              </div>
            );
          })}
        </div>
      </div>
      {pending && (
        <ConfirmDialog
          open
          title={pending.title}
          message={t('webserver.forgetHint')}
          confirmText={pending.title}
          cancelText={t('common.cancel')}
          destructive
          confirmOnEnter={false}
          onCancel={() => setPending(undefined)}
          onConfirm={() => { setPending(undefined); void revoke(pending.id); }}
        />
      )}
    </div>
  );
}
