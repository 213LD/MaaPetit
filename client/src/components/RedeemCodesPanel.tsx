import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Gift,
  Loader2,
  RefreshCw,
  RotateCcw,
  Ticket,
  User,
} from 'lucide-react';
import {
  formatRedeemAccountOption,
  parseCustomCodesInput,
  sortRedeemCodesForDisplay,
  summarizeRedeemCodes,
  useRedeemCodesStore,
  type RedeemCodeItem,
} from '@/stores/redeemCodesStore';
import { isTauri } from '@/utils/paths';
import { useShallow } from 'zustand/react/shallow';

type FilterTab = 'all' | 'available' | 'redeemed' | 'expired';

function formatShortTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export interface RedeemCodesPanelProps {
  customCodesText?: string;
  disabled?: boolean;
  compact?: boolean;
}

export function RedeemCodesPanel({
  customCodesText = '',
  disabled = false,
  compact = false,
}: RedeemCodesPanelProps) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<FilterTab>('all');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const {
    data,
    selectedAccountKey,
    loading,
    refreshing,
    mutatingCode,
    error,
    initialized,
    fetchState,
    selectAccount,
    toggleCodeStatus,
  } = useRedeemCodesStore(
    useShallow((state) => ({
      data: state.data,
      selectedAccountKey: state.selectedAccountKey,
      loading: state.loading,
      refreshing: state.refreshing,
      mutatingCode: state.mutatingCode,
      error: state.error,
      initialized: state.initialized,
      fetchState: state.fetchState,
      selectAccount: state.selectAccount,
      toggleCodeStatus: state.toggleCodeStatus,
    })),
  );

  useEffect(() => {
    if (!initialized) {
      void fetchState();
    }
  }, [initialized, fetchState]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen('redeem-codes-changed', () => {
      if (!disposed) {
        void fetchState({ silent: true });
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [fetchState]);

  const summary = useMemo(() => summarizeRedeemCodes(data), [data]);
  const sortedCodes = useMemo(
    () => (data ? sortRedeemCodesForDisplay(data.codes) : []),
    [data],
  );

  const filteredCodes = useMemo(() => {
    if (filter === 'all') return sortedCodes;
    if (filter === 'available') return sortedCodes.filter((c) => c.status === 'available');
    if (filter === 'redeemed') {
      return sortedCodes.filter((c) => c.status === 'redeemed' || c.status === 'invalid');
    }
    return sortedCodes.filter((c) => c.status === 'expired');
  }, [sortedCodes, filter]);

  const customTypedCodes = useMemo(() => parseCustomCodesInput(customCodesText), [customCodesText]);
  const recordedCodeSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of data?.codes ?? []) {
      if (item.status === 'redeemed' || item.status === 'invalid') {
        set.add(item.code);
      }
    }
    for (const item of data?.custom_redeemed ?? []) {
      set.add(item.code);
    }
    return set;
  }, [data]);

  const handleCopy = useCallback(
    async (code: string) => {
      try {
        await navigator.clipboard.writeText(code);
        setCopiedCode(code);
        window.setTimeout(() => {
          setCopiedCode((curr) => (curr === code ? null : curr));
        }, 1500);
        toast.success(t('redeemCodes.copied', { code }));
      } catch {
        toast.error(t('redeemCodes.copyFailed'));
      }
    },
    [t],
  );

  const handleToggle = useCallback(
    async (code: string, nextRedeemed: boolean) => {
      try {
        await toggleCodeStatus(code, nextRedeemed);
      } catch (err) {
        toast.error(t('redeemCodes.updateFailed', { error: String(err) }));
      }
    },
    [toggleCodeStatus, t],
  );

  const accounts = data?.accounts ?? [];
  const activeKey = selectedAccountKey ?? data?.selected_key ?? 'default';
  const currentAccount = accounts.find((acc) => acc.key === activeKey);
  const catalog = data?.catalog;

  const sourceLabel = catalog
    ? catalog.source === 'remote'
      ? t('redeemCodes.sourceRemote')
      : catalog.source === 'cache'
        ? t('redeemCodes.sourceCache')
        : t('redeemCodes.sourceBuiltin')
    : '';

  const renderStatusPill = (item: RedeemCodeItem) => {
    const tooltipParts: string[] = [];
    if (item.record_message) tooltipParts.push(item.record_message);
    if (item.redeemed_at) {
      tooltipParts.push(t('redeemCodes.recordedAt', { time: formatShortTime(item.redeemed_at) }));
    }
    const title = tooltipParts.join(' · ') || undefined;

    if (item.status === 'available') {
      return (
        <span className="mp-pill mp-pill-accent shrink-0" title={title}>
          {t('redeemCodes.statusAvailable')}
        </span>
      );
    }
    if (item.status === 'redeemed') {
      return (
        <span className="mp-pill mp-pill-ok shrink-0" title={title}>
          {t('redeemCodes.statusRedeemed')}
        </span>
      );
    }
    if (item.status === 'invalid') {
      return (
        <span className="mp-pill mp-pill-neutral shrink-0" title={title}>
          {t('redeemCodes.statusInvalid')}
        </span>
      );
    }
    return (
      <span className="mp-pill mp-pill-neutral opacity-75 shrink-0" title={title}>
        {t('redeemCodes.statusExpired')}
      </span>
    );
  };

  return (
    <div className={clsx('mp-card overflow-hidden', compact ? 'mt-3' : '')}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Ticket className="h-4 w-4 shrink-0 text-accent" />
          <h3 className="text-[13px] font-semibold text-text-primary truncate">
            {t('redeemCodes.panelTitle')}
          </h3>
          {data && (
            <div className="flex items-center gap-1.5 shrink-0">
              {summary.available > 0 ? (
                <span className="mp-pill mp-pill-accent">
                  {t('redeemCodes.pendingBadge', { count: summary.available })}
                </span>
              ) : summary.activeTotal > 0 ? (
                <span className="mp-pill mp-pill-ok">{t('redeemCodes.allDoneBadge')}</span>
              ) : null}
              <span className="text-xs text-text-muted tabular-nums">
                {t('redeemCodes.progressCount', {
                  done: summary.redeemed + summary.invalid,
                  total: summary.activeTotal,
                })}
              </span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {accounts.length > 0 && (
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2 py-1 text-xs">
              <User className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
              {accounts.length > 1 ? (
                <SelectDropdown
                  ariaLabel={t('redeemCodes.accountSelectorLabel')}
                  value={activeKey}
                  onChange={(val) => void selectAccount(val)}
                  align="end"
                  minMenuWidth={180}
                  className="max-w-[200px] min-w-[120px]"
                  triggerClassName="!h-6 !border-0 !bg-transparent !px-1 !py-0 !text-xs !font-medium !text-text-primary !shadow-none"
                  options={accounts.map((acc) => ({
                    value: acc.key,
                    label: formatRedeemAccountOption(
                      acc,
                      t('redeemCodes.defaultAccount'),
                      t('redeemCodes.activeTag'),
                    ),
                  }))}
                />
              ) : (
                <span className="text-xs font-medium text-text-primary">
                  {currentAccount
                    ? formatRedeemAccountOption(
                        currentAccount,
                        t('redeemCodes.defaultAccount'),
                        t('redeemCodes.activeTag'),
                      )
                    : t('redeemCodes.defaultAccount')}
                </span>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => void fetchState({ forceRefresh: true })}
            disabled={refreshing || loading}
            className={clsx(
              'inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-secondary transition-colors',
              'hover:bg-bg-hover hover:text-text-primary disabled:opacity-50 disabled:cursor-not-allowed',
            )}
            title={t('redeemCodes.refreshTooltip')}
          >
            <RefreshCw className={clsx('h-3.5 w-3.5', (refreshing || loading) && 'animate-spin')} />
            <span>{t('redeemCodes.refresh')}</span>
          </button>
        </div>
      </div>

      {/* Meta + Multi-account note + Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-bg-panel/45 px-4 py-2 text-[11px] text-text-muted">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
          {catalog && (
            <span>
              {t('redeemCodes.sourceMeta', {
                source: sourceLabel,
                author: catalog.author ? ` · ${t('redeemCodes.maintainedBy', { author: catalog.author })}` : '',
                time: catalog.fetched_at ? ` · ${formatShortTime(catalog.fetched_at)}` : '',
              })}
            </span>
          )}
          <span className="text-text-tertiary">{t('redeemCodes.multiAccountHint')}</span>
        </div>

        {data && data.codes.length > 0 && (
          <div className="flex items-center gap-1 shrink-0">
            {(
              [
                ['all', t('redeemCodes.filterAll', { count: summary.total })],
                ['available', t('redeemCodes.filterAvailable', { count: summary.available })],
                [
                  'redeemed',
                  t('redeemCodes.filterRedeemed', { count: summary.redeemed + summary.invalid }),
                ],
                ...(summary.expired > 0
                  ? ([['expired', t('redeemCodes.filterExpired', { count: summary.expired })]] as const)
                  : []),
              ] as const
            ).map(([tab, label]) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={clsx(
                  'rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors',
                  filter === tab
                    ? 'bg-accent/15 text-accent'
                    : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Fallback / Error warning */}
      {(error || catalog?.error) && (
        <div className="flex items-center gap-2 border-b border-warning/25 bg-warning/10 px-4 py-2 text-xs text-warning">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {error
              ? t('redeemCodes.loadFailed', { error })
              : t('redeemCodes.fallbackNotice', { reason: catalog?.error ?? '' })}
          </span>
        </div>
      )}

      {/* Body */}
      <div className="divide-y divide-border/70">
        {loading && !data ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-text-muted">
            <Loader2 className="h-4 w-4 animate-spin text-accent" />
            <span>{t('redeemCodes.loading')}</span>
          </div>
        ) : filteredCodes.length === 0 ? (
          <div className="py-6 text-center text-xs text-text-muted">
            {t('redeemCodes.emptyFilter')}
          </div>
        ) : (
          filteredCodes.map((item) => {
            const isDone = item.status === 'redeemed' || item.status === 'invalid';
            const isBusy = mutatingCode === item.code;
            const rewardText = item.reward || item.all_rewards;
            return (
              <div
                key={item.code}
                className={clsx(
                  'flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-bg-hover/40',
                  (isDone || item.status === 'expired') && 'opacity-75',
                )}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[13px] font-semibold tracking-wide text-text-primary select-all">
                      {item.code}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopy(item.code)}
                      className="inline-flex items-center rounded p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary transition-colors"
                      title={t('redeemCodes.copyCode')}
                      aria-label={t('redeemCodes.copyCode')}
                    >
                      {copiedCode === item.code ? (
                        <Check className="h-3.5 w-3.5 text-success" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                    {renderStatusPill(item)}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-secondary">
                    {rewardText && (
                      <span
                        className="inline-flex items-center gap-1 min-w-0"
                        title={item.all_rewards || item.reward}
                      >
                        <Gift className="h-3 w-3 shrink-0 text-accent/80" />
                        <span className="truncate">{rewardText}</span>
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1 text-[11px] text-text-muted tabular-nums">
                      <Clock className="h-3 w-3 shrink-0" />
                      {item.expires_at
                        ? t('redeemCodes.expiresAt', { time: item.expires_at })
                        : t('redeemCodes.permanent')}
                    </span>
                  </div>
                </div>

                <div className="flex items-center shrink-0">
                  <button
                    type="button"
                    disabled={disabled || isBusy}
                    onClick={() => void handleToggle(item.code, !isDone)}
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-45 disabled:cursor-not-allowed',
                      isDone
                        ? 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                        : 'border-border bg-bg-primary text-text-secondary hover:border-accent/40 hover:bg-accent/10 hover:text-accent',
                    )}
                    title={
                      isDone
                        ? t('redeemCodes.markUnredeemedTooltip')
                        : t('redeemCodes.markRedeemedTooltip')
                    }
                  >
                    {isBusy ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : isDone ? (
                      <RotateCcw className="h-3 w-3" />
                    ) : (
                      <CheckCircle2 className="h-3 w-3" />
                    )}
                    <span>
                      {isDone ? t('redeemCodes.markUnredeemed') : t('redeemCodes.markRedeemed')}
                    </span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Custom codes typed in option or recorded for this account */}
      {(customTypedCodes.length > 0 || (data?.custom_redeemed?.length ?? 0) > 0) && (
        <div className="border-t border-border bg-bg-panel/35 px-4 py-2.5 space-y-2">
          {customTypedCodes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-text-muted">{t('redeemCodes.customInputStatus')}</span>
              {customTypedCodes.map((code) => {
                const alreadyDone = recordedCodeSet.has(code);
                return (
                  <span
                    key={code}
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px]',
                      alreadyDone
                        ? 'border-border bg-bg-secondary text-text-muted line-through'
                        : 'border-accent/35 bg-accent/10 text-accent',
                    )}
                  >
                    {code}
                    <span className="font-sans no-underline text-[10px]">
                      {alreadyDone
                        ? t('redeemCodes.statusRedeemed')
                        : t('redeemCodes.statusAvailable')}
                    </span>
                  </span>
                );
              })}
            </div>
          )}

          {(data?.custom_redeemed?.length ?? 0) > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-text-muted">{t('redeemCodes.otherRecordedTitle')}</span>
              {data!.custom_redeemed.map((rec) => (
                <span
                  key={rec.code}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-bg-primary px-2 py-0.5 font-mono text-[11px] text-text-secondary"
                  title={rec.record_message || undefined}
                >
                  <span>{rec.code}</span>
                  <button
                    type="button"
                    disabled={disabled || mutatingCode === rec.code}
                    onClick={() => void handleToggle(rec.code, false)}
                    className="text-text-muted hover:text-error transition-colors disabled:opacity-40"
                    title={t('redeemCodes.markUnredeemedTooltip')}
                    aria-label={t('redeemCodes.markUnredeemed')}
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
