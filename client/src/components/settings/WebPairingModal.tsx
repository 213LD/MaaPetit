import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check,
  Clock3,
  EyeOff,
  Link2,
  LoaderCircle,
  QrCode,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import { DialogFrame } from '@/components/ui/DialogFrame';
import { SelectDropdown, type SelectDropdownOption } from '@/components/ui/SelectDropdown';
import { Tooltip } from '@/components/ui/Tooltip';
import {
  buildCopyablePairingUrl,
  buildPairingUrl,
  type PairingAddressMode,
  type PairingModalState,
  type QrPanelState,
} from '@/utils/pairingUrl';

export interface PairingAddressOption {
  value: string;
  label: string;
  description?: string;
}

export interface WebPairingModalProps {
  modalState: PairingModalState;
  addressMode: PairingAddressMode;
  addressOptions: readonly PairingAddressOption[];
  selectedIp?: string;
  onSelectIp: (ip: string) => void;
  expires?: Date;
  localExpired?: boolean;
  qrPanel: QrPanelState;
  onToggleQr: () => void;
  onRegenerate: () => void;
  onClose: () => void;
  formatDeviceName: (agent: string) => string;
  renderCopyButton: (opts: {
    key: string;
    value: string;
    labelKey: 'copyCode' | 'copyLink';
    variant?: 'default' | 'primary';
    icon?: ReactNode;
    className?: string;
  }) => ReactNode;
}

export function renderInlineAddressNode(label: string, description?: string) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2 font-mono text-[13px] tabular-nums">
      <span className="truncate">{label}</span>
      {description && (
        <span className="shrink-0 border-l border-border pl-2 font-sans text-xs font-normal text-text-secondary">
          {description}
        </span>
      )}
    </span>
  );
}

export function WebPairingModal({
  modalState,
  addressMode,
  addressOptions,
  selectedIp,
  onSelectIp,
  expires,
  localExpired = false,
  qrPanel,
  onToggleQr,
  onRegenerate,
  onClose,
  formatDeviceName,
  renderCopyButton,
}: WebPairingModalProps) {
  const { t, i18n } = useTranslation();
  const doneButtonRef = useRef<HTMLButtonElement>(null);
  const retryButtonRef = useRef<HTMLButtonElement>(null);

  const open = modalState.phase !== 'closed';
  const isIssuing = modalState.phase === 'issuing';
  const isIssued = modalState.phase === 'issued';
  const pairingCode = isIssued ? modalState.code : null;

  useEffect(() => {
    if (modalState.phase === 'success') {
      doneButtonRef.current?.focus();
    } else if (modalState.phase === 'expired' || modalState.phase === 'error') {
      retryButtonRef.current?.focus();
    }
  }, [modalState.phase]);

  const timeFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    [i18n.language],
  );

  // Build SelectDropdown options with inline NIC badge (omit duplicate `description` in menu).
  const dropdownOptions = useMemo<SelectDropdownOption[]>(
    () =>
      addressOptions.map((opt) => ({
        value: opt.value,
        label: opt.description ? `${opt.label} (${opt.description})` : opt.label,
        renderLabel: renderInlineAddressNode(opt.label, opt.description),
      })),
    [addressOptions],
  );

  const selectedOption =
    addressOptions.find((opt) => opt.value === selectedIp) ?? addressOptions[0];

  const pairingUrl =
    pairingCode && addressMode.kind === 'lan'
      ? buildPairingUrl(addressMode.lanTarget.address, pairingCode)
      : null;

  const copyAddress =
    addressMode.kind === 'lan' || addressMode.kind === 'localOnly' || addressMode.kind === 'lanNoNic'
      ? addressMode.copyAddress
      : null;

  const copyPairingUrl =
    pairingCode && copyAddress ? buildCopyablePairingUrl(copyAddress, pairingCode) : null;

  const headerMeta =
    isIssued && expires && !localExpired ? (
      <span className="inline-flex items-center gap-1 text-xs font-normal tabular-nums text-text-secondary">
        <Clock3 size={13} aria-hidden />
        {t('webserver.expires', { time: timeFormatter.format(expires) })}
      </span>
    ) : undefined;

  const regenerateDisabled = isIssuing || (isIssued && localExpired && addressMode.kind !== 'pollError');

  const headerActions =
    modalState.phase !== 'success' ? (
      <Tooltip content={t('webserver.regenerate')}>
        <button
          type="button"
          onClick={onRegenerate}
          disabled={regenerateDisabled}
          aria-label={t('webserver.regenerate')}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <RefreshCw size={15} className={isIssuing ? 'animate-spin' : undefined} aria-hidden />
        </button>
      </Tooltip>
    ) : undefined;

  const actionButtonClass =
    'min-w-0 w-full !h-auto min-h-9 px-3 py-1.5 !whitespace-normal text-center leading-snug text-[13px]';

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      title={t('webserver.pairNewDevice')}
      headerMeta={headerMeta}
      headerActions={headerActions}
      width={520}
      closeLabel={t('common.close')}
      bodyClassName="space-y-4"
      testId="web-pairing-modal"
    >
      {modalState.phase === 'issuing' && (
        <div className="flex flex-col items-center justify-center gap-3 py-8 text-sm text-text-secondary">
          <LoaderCircle size={24} className="animate-spin text-accent" aria-hidden />
          <span>{t('common.loading')}</span>
        </div>
      )}

      {modalState.phase === 'error' && (
        <div className="flex flex-col items-center justify-center gap-3 py-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-error/10 text-error">
            <TriangleAlert size={22} aria-hidden />
          </div>
          <div className="space-y-1">
            <p className="text-base font-semibold text-text-primary">{t('webserver.pairIssueErrorTitle')}</p>
            <p className="text-xs text-text-secondary">{t('webserver.deviceError')}</p>
          </div>
          <button
            ref={retryButtonRef}
            type="button"
            onClick={onRegenerate}
            className="mp-btn mp-btn-primary mt-2 min-w-[120px]"
          >
            {t('webserver.retry')}
          </button>
        </div>
      )}

      {modalState.phase === 'expired' && (
        <div className="flex flex-col items-center justify-center gap-3 py-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--mp-warn-btn-bg)] text-warning">
            <Clock3 size={22} aria-hidden />
          </div>
          <div className="space-y-1">
            <p className="text-base font-semibold text-text-primary">{t('webserver.pairExpiredTitle')}</p>
            <p className="text-xs text-text-secondary">{t('webserver.pairExpiredHint')}</p>
          </div>
          <button
            ref={retryButtonRef}
            type="button"
            onClick={onRegenerate}
            className="mp-btn mp-btn-primary mt-2 min-w-[120px]"
          >
            <RefreshCw size={15} aria-hidden />
            {t('webserver.regenerate')}
          </button>
        </div>
      )}

      {modalState.phase === 'success' && (
        <div className="flex flex-col items-center justify-center gap-3 py-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-success/12 text-success">
            <Check size={26} strokeWidth={2.5} aria-hidden />
          </div>
          <div className="space-y-1 max-w-full">
            <p className="text-base font-semibold text-text-primary">{t('webserver.pairSuccessTitle')}</p>
            <p className="text-[13px] text-text-secondary break-words [overflow-wrap:anywhere]">
              {t('webserver.pairSuccessDesc', { device: formatDeviceName(modalState.device.device) })}
            </p>
          </div>
          <button
            ref={doneButtonRef}
            type="button"
            onClick={onClose}
            className="mp-btn mp-btn-primary mt-2 min-w-[120px]"
          >
            {t('common.done')}
          </button>
        </div>
      )}

      {modalState.phase === 'issued' && localExpired && (
        <div className="flex flex-col items-center justify-center gap-3 py-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--mp-accent-soft)] text-accent">
            <LoaderCircle size={22} className="animate-spin" aria-hidden />
          </div>
          <div className="space-y-1">
            <p className="text-base font-semibold text-text-primary">{t('webserver.pairCheckingTitle')}</p>
            <p className="text-xs text-text-secondary">
              {t(addressMode.kind === 'pollError' ? 'webserver.pairStatusError' : 'webserver.pairCheckingHint')}
            </p>
          </div>
          {addressMode.kind === 'pollError' && (
            <button
              type="button"
              onClick={onRegenerate}
              className="mp-btn mp-btn-primary mt-2 min-w-[120px]"
            >
              <RefreshCw size={15} aria-hidden />
              {t('webserver.regenerate')}
            </button>
          )}
        </div>
      )}

      {modalState.phase === 'issued' && !localExpired && (
        <>
          {addressMode.kind === 'pollError' && (
            <div
              role="alert"
              className="rounded-lg bg-error/10 p-3 text-xs leading-5 text-red-700 dark:text-error"
            >
              {t('webserver.pairStatusError')}
            </div>
          )}

          {/* Row 1: Connection address (synced with outer footer) */}
          {addressMode.kind !== 'pollError' && (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <span className="shrink-0 text-[13px] font-medium text-text-secondary">
                {t('webserver.connectionAddress')}
              </span>
              {addressMode.kind === 'localOnly' || addressMode.kind === 'lanNoNic' ? (
                <div className="inline-flex h-8 max-w-full items-center gap-2 rounded-lg bg-bg-tertiary px-3">
                  {renderInlineAddressNode(addressMode.copyAddress, t('webserver.localOnlyTag'))}
                </div>
              ) : dropdownOptions.length > 1 && selectedOption ? (
                <SelectDropdown
                  ariaLabel={t('webserver.connectionAddress')}
                  value={selectedOption.value}
                  options={dropdownOptions}
                  className="max-w-full"
                  triggerClassName="!h-8 rounded-lg border border-border bg-bg-elevated px-3 text-[13px]"
                  minMenuWidth={280}
                  onChange={onSelectIp}
                />
              ) : selectedOption ? (
                <div className="inline-flex h-8 max-w-full items-center gap-2 rounded-lg bg-bg-tertiary px-3">
                  {renderInlineAddressNode(selectedOption.label, selectedOption.description)}
                </div>
              ) : null}
            </div>
          )}

          {/* Row 2: One-time pairing code (inline left label + right 12px mono chip) */}
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 sm:flex-nowrap">
            <span className="shrink-0 text-[13px] font-medium text-text-secondary">
              {t('webserver.code')}
            </span>
            <code className="min-w-0 select-all break-all rounded-lg bg-bg-tertiary px-3 py-2 font-mono text-xs leading-snug text-text-primary">
              {modalState.code}
            </code>
          </div>

          {/* Row 3: Action buttons */}
          {addressMode.kind === 'lan' && pairingUrl ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <button
                type="button"
                onClick={onToggleQr}
                aria-expanded={qrPanel.open}
                className={
                  qrPanel.open
                    ? `mp-btn ${actionButtonClass} !border-[var(--mp-selected-border)] !bg-[var(--mp-selected-bg)] !text-accent-hover dark:!text-text-primary font-semibold`
                    : `mp-btn mp-btn-primary ${actionButtonClass}`
                }
              >
                {qrPanel.open ? <EyeOff size={15} className="shrink-0" aria-hidden /> : <QrCode size={15} className="shrink-0" aria-hidden />}
                <span>{t(qrPanel.open ? 'webserver.hideQr' : 'webserver.showQrButton')}</span>
              </button>
              {copyPairingUrl && (
                <Tooltip content={t('webserver.copyLinkHint')}>
                  <span className="inline-flex min-w-0">
                    {renderCopyButton({
                      key: copyPairingUrl,
                      value: copyPairingUrl,
                      labelKey: 'copyLink',
                      icon: <Link2 size={15} className="shrink-0" aria-hidden />,
                      className: actionButtonClass,
                    })}
                  </span>
                </Tooltip>
              )}
              {renderCopyButton({
                key: modalState.code,
                value: modalState.code,
                labelKey: 'copyCode',
                className: actionButtonClass,
              })}
            </div>
          ) : (
            <div className={copyPairingUrl ? 'grid grid-cols-1 gap-2 sm:grid-cols-2' : 'grid grid-cols-1 gap-2'}>
              {copyPairingUrl && (
                <Tooltip content={t('webserver.copyLinkHint')}>
                  <span className="inline-flex min-w-0">
                    {renderCopyButton({
                      key: copyPairingUrl,
                      value: copyPairingUrl,
                      labelKey: 'copyLink',
                      variant: 'primary',
                      icon: <Link2 size={15} className="shrink-0" aria-hidden />,
                      className: actionButtonClass,
                    })}
                  </span>
                </Tooltip>
              )}
              {renderCopyButton({
                key: modalState.code,
                value: modalState.code,
                labelKey: 'copyCode',
                variant: copyPairingUrl ? 'default' : 'primary',
                className: actionButtonClass,
              })}
            </div>
          )}

          {/* Optional expanded offline QR area */}
          {addressMode.kind === 'lan' && qrPanel.open && pairingUrl && (
            <div className="flex flex-col items-center gap-4 rounded-xl bg-[var(--mp-accent-soft)] p-4 sm:flex-row">
              <div className="flex h-[148px] w-[148px] shrink-0 items-center justify-center rounded-lg border border-black/8 bg-white p-2 dark:border-border-strong">
                {qrPanel.status === 'ready' && qrPanel.url === pairingUrl && qrPanel.image ? (
                  <img
                    src={qrPanel.image}
                    alt={t('webserver.qrAlt')}
                    className="h-full w-full object-contain"
                  />
                ) : qrPanel.status === 'error' && qrPanel.url === pairingUrl ? (
                  <span className="text-center text-xs text-red-700" role="alert">
                    {t('webserver.qrError')}
                  </span>
                ) : (
                  <LoaderCircle size={20} className="animate-spin text-slate-500" aria-hidden />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-2 text-center sm:text-left">
                <div className="text-sm font-semibold text-text-primary">{t('webserver.qrTitle')}</div>
                <p className="text-xs leading-5 text-text-secondary">{t('webserver.qrCameraHint')}</p>
              </div>
            </div>
          )}

          {/* Contextual mode hints */}
          {addressMode.kind === 'localOnly' && (
            <div className="rounded-xl bg-[var(--mp-accent-soft)] px-4 py-3 text-xs leading-5 text-text-secondary">
              {t('webserver.localOnlyPairingHint')}
            </div>
          )}
          {addressMode.kind === 'lanNoNic' && (
            <div className="rounded-xl bg-[var(--mp-accent-soft)] px-4 py-3 text-xs leading-5 text-text-secondary">
              {t('webserver.lanNoNicHint')}
            </div>
          )}
          {addressMode.kind === 'lanUnsupportedNic' && (
            <div className="rounded-xl bg-[var(--mp-warn-btn-bg)] px-4 py-3 text-xs leading-5 text-[var(--mp-warn-btn-text)]">
              {t('webserver.lanUnsupportedNicHint')}
            </div>
          )}

          {/* Privacy warning footer */}
          <div className="-mx-5 -mb-4 flex items-center gap-2 border-t border-border bg-bg-panel/60 px-5 py-3 text-xs leading-5 text-[var(--mp-warn-btn-text)]">
            <TriangleAlert size={14} className="shrink-0 text-warning" aria-hidden />
            <span>
              {t(
                addressMode.kind === 'localOnly'
                  ? 'webserver.modalLocalPrivacyWarning'
                  : 'webserver.modalPrivacyWarning',
              )}
            </span>
          </div>
        </>
      )}
    </DialogFrame>
  );
}
