import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Check, Copy, LogOut, Monitor, MonitorSmartphone, Plus, Smartphone } from 'lucide-react';
import clsx from 'clsx';
import { command } from '@/services/hostClient';
import { apiDelete, apiGet } from '@/utils/backendApi';
import {
  applyQrRenderResult,
  beginPairingModalSession,
  buildPairingUrl,
  CLOSED_PAIRING_MODAL,
  CLOSED_QR_PANEL,
  closePairingModal,
  closeQrPanel,
  completePairingModalIssue,
  failPairingModalIssue,
  reconcilePairingModalSnapshot,
  reconcileQrPanel,
  resolvePairingAddressMode,
  toggleQrPanel,
  type PairingModalState,
  type QrPanelState,
  type WebServerInfo,
} from '@/utils/pairingUrl';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Tooltip } from '@/components/ui/Tooltip';
import { WebPairingModal, type PairingAddressOption } from './WebPairingModal';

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

type Mode =
  | {
      desktop: true;
      serverInfo: WebServerInfo | null;
      infoFailed?: boolean;
      addressOptions: readonly PairingAddressOption[];
      selectedIp?: string;
      onSelectIp: (ip: string) => void;
      onDeviceCountChange?: (count: number | undefined) => void;
    }
  | {
      desktop: false;
      serverInfo?: never;
      infoFailed?: never;
      addressOptions?: never;
      selectedIp?: never;
      onSelectIp?: never;
      onDeviceCountChange?: never;
    };

export function CopyValue({
  value,
  labelKey = 'copy',
  icon,
  variant = 'default',
  className,
}: {
  value: string;
  labelKey?: 'copy' | 'copyLink' | 'copyCode';
  icon?: ReactNode;
  variant?: 'default' | 'primary';
  className?: string;
}) {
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
    <button
      type="button"
      onClick={copy}
      className={clsx(
        'mp-btn',
        variant === 'primary' ? 'mp-btn-primary' : 'mp-btn-sm',
        className,
      )}
      aria-live="polite"
    >
      {feedback === 'copied' ? (
        <Check
          size={15}
          className={clsx('shrink-0', variant === 'primary' ? 'text-current' : 'text-success')}
          aria-hidden
        />
      ) : (
        icon ?? <Copy size={15} className="shrink-0" aria-hidden />
      )}
      {labelKey === 'copy' ? (
        <span className="inline-grid">
          <span aria-hidden className="invisible col-start-1 row-start-1">{t('webserver.copied')}</span>
          <span className="col-start-1 row-start-1">{t(`webserver.${feedback ?? labelKey}`)}</span>
        </span>
      ) : (
        <span className="min-w-0">{t(`webserver.${feedback ?? labelKey}`)}</span>
      )}
    </button>
  );
}

export function formatDeviceName(agent: string) {
  const browser = /Edg(?:A|iOS)?\//.test(agent) ? 'Edge'
    : /Firefox|FxiOS/.test(agent) ? 'Firefox'
    : /Chrome|CriOS/.test(agent) ? 'Chrome'
    : /Safari/.test(agent) ? 'Safari' : null;
  const platform = agent.match(/iPhone|iPad|Android|Windows|Macintosh/)?.[0] ?? agent.match(/Linux/)?.[0];
  if (!browser || !platform) return agent;
  return `${browser} (${platform === 'Macintosh' ? 'macOS' : platform})`;
}

export function WebDevices(props: Mode) {
  const { desktop } = props;
  const { t, i18n } = useTranslation();
  const [devices, setDevices] = useState<Device[]>();
  const [modalState, setModalState] = useState<PairingModalState>(CLOSED_PAIRING_MODAL);
  const [expires, setExpires] = useState<Date>();
  const [localExpired, setLocalExpired] = useState(false);
  const [pollTrigger, setPollTrigger] = useState(0);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [revoking, setRevoking] = useState<string>();
  const [pending, setPending] = useState<{ id: string; title: string }>();
  const [qrPanel, setQrPanel] = useState<QrPanelState>(CLOSED_QR_PANEL);

  const modalSeqRef = useRef(0);
  const localExpiryTriggeredSeqRef = useRef(-1);
  const issueChainRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      modalSeqRef.current += 1;
    };
  }, []);

  const onDeviceCountChange = desktop ? props.onDeviceCountChange : undefined;
  useEffect(() => {
    onDeviceCountChange?.(devices?.length);
  }, [devices?.length, onDeviceCountChange]);

  const addressMode = useMemo(() => {
    if (!desktop) return { kind: 'stopped' } as const;
    return resolvePairingAddressMode({
      info: props.serverInfo,
      selectedIp: props.selectedIp,
      infoFailed: Boolean(props.infoFailed),
      sessionsFailed: failed,
    });
  }, [desktop, desktop ? props.serverInfo : null, desktop ? props.selectedIp : undefined, desktop ? props.infoFailed : false, failed]);

  const isModalIssued = modalState.phase === 'issued';
  const pairingCode = modalState.phase === 'issued' ? modalState.code : null;
  const pairingUrl =
    pairingCode && addressMode.kind === 'lan'
      ? buildPairingUrl(addressMode.lanTarget.address, pairingCode)
      : null;
  const canShowQr = desktop && isModalIssued && !localExpired && addressMode.kind === 'lan' && Boolean(pairingUrl);

  const handleCloseModal = useCallback(() => {
    const seq = ++modalSeqRef.current;
    setQrPanel(closeQrPanel());
    setExpires(undefined);
    setLocalExpired(false);
    setModalState(closePairingModal(seq));
  }, []);

  // Immediately hide/pause the code and trigger at most one immediate final snapshot per issued session.
  useEffect(() => {
    if (!desktop || !isModalIssued || !expires || localExpired) {
      return;
    }
    const seq = modalState.seq;
    const triggerExpiry = () => {
      setLocalExpired(true);
      setQrPanel(closeQrPanel());
      if (localExpiryTriggeredSeqRef.current !== seq) {
        localExpiryTriggeredSeqRef.current = seq;
        setPollTrigger((n) => n + 1);
      }
    };
    const remainingMs = expires.getTime() - Date.now();
    if (remainingMs <= 0) {
      triggerExpiry();
      return;
    }
    const timer = window.setTimeout(triggerExpiry, remainingMs);
    return () => window.clearTimeout(timer);
  }, [desktop, isModalIssued, modalState.seq, expires, localExpired]);

  // Auto-close modal and wipe memory if the Web server stops while open.
  useEffect(() => {
    if (desktop && modalState.phase !== 'closed' && addressMode.kind === 'stopped') {
      handleCloseModal();
    }
  }, [desktop, modalState.phase, addressMode.kind, handleCloseModal]);

  // Poll sessions (2s while pairing modal has an active issued code, 15s otherwise).
  useEffect(() => {
    if (revoking || modalState.phase === 'issuing') return;
    let active = true;
    let loading = false;
    let timer: number;
    async function refresh() {
      window.clearTimeout(timer);
      if (document.hidden || loading) return;
      loading = true;
      const pollSeq = modalSeqRef.current;
      try {
        const snapshot = desktop
          ? await invoke<SessionSnapshot>('web_sessions')
          : { devices: await apiGet<Device[]>('/sessions'), pairingSecondsLeft: null };
        if (!active) return;
        setDevices(snapshot.devices);
        setFailed(false);
        if (desktop && pollSeq === modalSeqRef.current && isModalIssued) {
          if (snapshot.pairingSecondsLeft !== null) {
            if (snapshot.pairingSecondsLeft > 0) {
              setExpires(new Date(Date.now() + snapshot.pairingSecondsLeft * 1000));
              setLocalExpired(false);
            } else {
              // Sub-second left: pause code display without resetting `expires` or spinning polls.
              setLocalExpired(true);
              setQrPanel(closeQrPanel());
            }
          } else {
            setExpires(undefined);
            setLocalExpired(false);
            setQrPanel(closeQrPanel());
          }
          setModalState((prev) => {
            if (prev.seq !== pollSeq) return prev;
            return reconcilePairingModalSnapshot(prev, snapshot);
          });
        }
      } catch {
        if (active) setFailed(true);
      } finally {
        loading = false;
        if (active) timer = window.setTimeout(refresh, isModalIssued ? 2000 : 15000);
      }
    }
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [desktop, isModalIssued, modalState.phase, revoking, pollTrigger]);

  // Clear QR whenever code changes or modal leaves issued phase.
  useEffect(() => {
    setQrPanel(closeQrPanel());
  }, [pairingCode]);

  // Reconcile QR state on NIC switch, polling failure, or hidden window.
  useEffect(() => {
    setQrPanel((prev) => reconcileQrPanel(prev, { pairingUrl, canShow: canShowQr, hidden: document.hidden }));
  }, [pairingUrl, canShowQr]);

  // Render offline SVG QR via Rust IPC only when explicitly expanded.
  useEffect(() => {
    if (!desktop || !qrPanel.open || !pairingUrl || !canShowQr) return;
    const hideWhenHidden = () => {
      if (document.hidden) setQrPanel(closeQrPanel());
    };
    document.addEventListener('visibilitychange', hideWhenHidden);
    let cancelled = false;
    const targetUrl = pairingUrl;
    void invoke<string>('render_pairing_qr', { url: targetUrl })
      .then((image) => {
        if (!cancelled) setQrPanel((prev) => applyQrRenderResult(prev, targetUrl, { ok: true, image }));
      })
      .catch(() => {
        if (!cancelled) setQrPanel((prev) => applyQrRenderResult(prev, targetUrl, { ok: false }));
      });
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', hideWhenHidden);
    };
  }, [desktop, qrPanel.open, pairingUrl, canShowQr]);

  // Serialized, sequence-guarded pairing session startup (fresh baseline -> issue code).
  const startPairingSession = useCallback(() => {
    if (!desktop || revoking) return;
    const seq = ++modalSeqRef.current;
    setQrPanel(closeQrPanel());
    setExpires(undefined);
    setLocalExpired(false);
    setActionError(false);
    setModalState(beginPairingModalSession(seq));

    issueChainRef.current = issueChainRef.current
      .catch(() => undefined)
      .then(async () => {
        if (!mountedRef.current || seq !== modalSeqRef.current) return;
        try {
          const baselineSnapshot = await invoke<SessionSnapshot>('web_sessions');
          if (!mountedRef.current || seq !== modalSeqRef.current) return;
          setDevices(baselineSnapshot.devices);
          setFailed(false);

          const code = await invoke<string>('pair_web');
          if (!mountedRef.current || seq !== modalSeqRef.current) return;

          setExpires(new Date(Date.now() + 600_000));
          setModalState((prev) =>
            completePairingModalIssue(
              prev,
              seq,
              code,
              baselineSnapshot.devices.map((d) => d.id),
            ),
          );
        } catch {
          if (!mountedRef.current || seq !== modalSeqRef.current) return;
          setModalState((prev) => failPairingModalIssue(prev, seq));
        }
      });
  }, [desktop, revoking]);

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
      setDevices((rows) => rows?.filter((row) => id !== 'all' && row.id !== id));
    } catch {
      setActionError(true);
    } finally {
      setRevoking(undefined);
    }
  }

  const date = new Intl.DateTimeFormat(i18n.language, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const deviceListBody = (
    <>
      {(failed || actionError) && (
        <p className="mb-2 text-sm text-red-700 dark:text-error" role="alert">
          {t('webserver.deviceError')}
        </p>
      )}
      {!desktop && failed && !devices?.some((row) => row.current) && (
        <button
          type="button"
          className="mp-btn mp-btn-sm mt-2"
          disabled={!!revoking}
          onClick={() => setPending({ id: 'current', title: t('webserver.logout') })}
        >
          {t('webserver.logout')}
        </button>
      )}
      {!failed && !devices?.length && (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-6 text-center">
          <div className="inline-flex items-center gap-2 text-sm font-medium text-text-secondary">
            <MonitorSmartphone size={20} strokeWidth={1.6} aria-hidden />
            <span>{t(devices ? 'webserver.empty' : 'common.loading')}</span>
          </div>
          {desktop && devices && (
            <p className="text-xs leading-5 text-text-muted">
              {t(props.serverInfo?.allowLanAccess ? 'webserver.emptyHint' : 'webserver.emptyHintLocal')}
            </p>
          )}
        </div>
      )}
      {devices && devices.length > 0 && (
        <div className="divide-y divide-border">
          {devices.map((row) => {
            const pairedAt = new Date(row.pairedAt * 1000);
            const action = t(row.current ? 'webserver.logout' : 'webserver.revoke');
            const Icon = /Android|iPhone|iPad|Mobile/.test(row.device) ? Smartphone : Monitor;
            return (
              <div key={row.id} className="flex items-center gap-3 py-2.5 first:pt-1 last:pb-1">
                <Icon size={19} className="shrink-0 text-text-secondary" aria-hidden />
                <div className="min-w-0 flex-1">
                  <Tooltip content={row.device}>
                    <span tabIndex={0} className="block truncate text-sm font-medium text-text-primary">
                      {formatDeviceName(row.device)}
                    </span>
                  </Tooltip>
                  <time
                    className="block text-xs tabular-nums text-text-secondary"
                    dateTime={pairedAt.toISOString()}
                  >
                    {t('webserver.pairedAt', { time: date.format(pairedAt) })}
                  </time>
                </div>
                <button
                  type="button"
                  className="mp-btn mp-btn-sm"
                  disabled={!!revoking}
                  onClick={() => setPending({ id: row.current ? 'current' : row.id, title: action })}
                >
                  {action}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );

  return (
    <div className="space-y-3">
      {desktop ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-bold text-text-primary">{t('webserver.devices')}</h3>
            {!!devices?.length && (
              <span className="mp-pill mp-pill-neutral tabular-nums">{devices.length}</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {devices && devices.length > 1 && (
              <button
                type="button"
                className="mp-btn mp-btn-ghost mp-btn-sm"
                disabled={!!revoking}
                onClick={() => setPending({ id: 'all', title: t('webserver.revokeAll') })}
              >
                <LogOut size={14} aria-hidden />
                {t('webserver.revokeAll')}
              </button>
            )}
            <button
              type="button"
              className="mp-btn mp-btn-primary"
              disabled={!!revoking}
              onClick={startPairingSession}
            >
              <Plus size={16} aria-hidden />
              {t('webserver.pairNewDevice')}
            </button>
          </div>
        </div>
      ) : null}

      <div className="mp-card px-4 py-3">
        {!desktop && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="mp-set-row-label">
              {t('webserver.devices')}
              {!!devices?.length && (
                <span className="mp-pill mp-pill-neutral tabular-nums">{devices.length}</span>
              )}
            </h3>
            {devices && devices.length > 1 && (
              <button
                type="button"
                className="mp-btn mp-btn-ghost mp-btn-sm"
                disabled={!!revoking}
                onClick={() => setPending({ id: 'all', title: t('webserver.revokeAll') })}
              >
                <LogOut size={14} aria-hidden />
                {t('webserver.revokeAll')}
              </button>
            )}
          </div>
        )}
        {deviceListBody}
      </div>

      {desktop && (
        <WebPairingModal
          modalState={modalState}
          addressMode={addressMode}
          addressOptions={props.addressOptions}
          selectedIp={props.selectedIp}
          onSelectIp={props.onSelectIp}
          expires={expires}
          localExpired={localExpired}
          qrPanel={qrPanel}
          onToggleQr={() => setQrPanel((prev) => toggleQrPanel(prev, pairingUrl, canShowQr))}
          onRegenerate={startPairingSession}
          onClose={handleCloseModal}
          formatDeviceName={formatDeviceName}
          renderCopyButton={({ key, value, labelKey, variant, icon, className }) => (
            <CopyValue
              key={key}
              value={value}
              labelKey={labelKey}
              variant={variant}
              icon={icon}
              className={className}
            />
          )}
        />
      )}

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
          onConfirm={() => {
            setPending(undefined);
            void revoke(pending.id);
          }}
        />
      )}
    </div>
  );
}
