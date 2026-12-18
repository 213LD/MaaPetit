import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  AlertTriangle,
  CheckCircle2,
  Play,
  RefreshCw,
  RotateCcw,
  ScanLine,
  Square,
} from 'lucide-react';
import {
  applyAlbumChoices,
  type AlbumReview,
  cancelPendingAlbumOverwrite,
  confirmPendingAlbumOverwrite,
  retryAlbum,
  setAlbumOverwrite,
  startAlbum,
  stopAlbum,
  toggleAlbumSection,
  toggleCreatureTab,
  useAlbum,
} from '@/services/albumService';
import {
  ALBUM_SECTIONS,
  CREATURE_TABS,
  readCreatureCounts,
  resolveAlbumItemId,
  type AlbumSectionKey,
} from '@/utils/albumProgress';
import { clearCorrections, correctionCount } from '@/utils/albumCorrections';
import { DialogFrame } from '../ui/DialogFrame';

export function AlbumControls() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [memoryError, setMemoryError] = useState(false);
  const saved = open ? correctionCount() : 0;
  const overwriteConfirmRef = useRef<HTMLDivElement>(null);
  const {
    busy,
    retrying,
    stopping,
    speed,
    overwrite,
    sections,
    creatureTabs,
    skipUnchanged,
    lines,
    lastPlan,
    pendingPlan,
    review,
  } = useAlbum();
  const counts = open && sections.includes('creature') ? readCreatureCounts() : null;
  const choices = [t('album.safe'), t('album.normal'), t('album.fast'), t('album.turbo')];
  const sectionLabels: Record<AlbumSectionKey, string> = {
    creature: t('album.sectionCreature'),
    plant: t('album.sectionPlant'),
    dishes: t('album.sectionDishes'),
  };

  useEffect(() => {
    if (!open) setMemoryError(false);
  }, [open]);

  useEffect(() => {
    if (open && pendingPlan) {
      overwriteConfirmRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [open, pendingPlan]);

  const summaryPlan = pendingPlan ?? lastPlan;
  const allUnmatched = summaryPlan ? summaryPlan.summaries.flatMap((s) => s.unmatched) : [];
  const missingCount = summaryPlan ? summaryPlan.totalMissing : 0;
  const summaryIsWarning = Boolean(
    pendingPlan || (summaryPlan && summaryPlan.totalMatched === 0 && missingCount > 0),
  );
  const controlsLocked = busy || !!pendingPlan;

  const triggerLabel = busy
    ? retrying
      ? t('album.retrying')
      : t('album.running')
    : pendingPlan
      ? t('album.pendingTrigger')
      : t('album.trigger');

  return (
    <>
      <button
        type="button"
        data-testid="album-sync-trigger"
        className={clsx(
          'mp-btn mp-btn-sm shrink-0 whitespace-nowrap',
          busy && 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent',
          !busy && pendingPlan && 'border-warning/60 bg-warning/10 text-warning font-semibold',
        )}
        title={t('album.tip')}
        aria-label={triggerLabel}
        onClick={() => setOpen(true)}
      >
        {busy ? (
          <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
        ) : pendingPlan ? (
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-warning" />
        ) : (
          <ScanLine className="w-3.5 h-3.5 shrink-0 text-accent" />
        )}
        <span className="hidden sm:inline">{triggerLabel}</span>
      </button>

      <DialogFrame
        open={open}
        onClose={() => setOpen(false)}
        title={t('album.title')}
        description={t('album.instructions')}
        width={520}
        closeLabel={t('album.close')}
        testId="album-sync-dialog"
        footer={
          <div className="flex flex-wrap items-center justify-between gap-2 w-full">
            <button
              type="button"
              className="mp-btn mp-btn-sm"
              disabled={controlsLocked}
              title={t('album.retryTip')}
              onClick={() => void retryAlbum()}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{t('album.retry')}</span>
            </button>
            <div className="flex items-center gap-2 ml-auto">
              {busy && !retrying ? (
                <button
                  type="button"
                  className="mp-btn mp-btn-sm border-error/40 text-error hover:bg-error/10"
                  disabled={stopping}
                  onClick={stopAlbum}
                >
                  <Square className="w-3.5 h-3.5" />
                  <span>{stopping ? t('album.stopping') : t('album.stop')}</span>
                </button>
              ) : retrying ? (
                <button type="button" className="mp-btn mp-btn-sm" disabled>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>{t('album.retrying')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="album-sync-start"
                  className="mp-btn mp-btn-sm mp-btn-primary"
                  disabled={!sections.length || !!pendingPlan}
                  onClick={() => void startAlbum()}
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{t('album.start')}</span>
                </button>
              )}
              <button type="button" className="mp-btn mp-btn-sm" onClick={() => setOpen(false)}>
                {t('album.close')}
              </button>
            </div>
          </div>
        }
      >
        <div className="space-y-4 text-xs text-text-primary">
          <div className="space-y-1.5">
            <div className="font-medium text-text-secondary">{t('album.scopeLabel')}</div>
            <div className="flex flex-wrap gap-2">
              {ALBUM_SECTIONS.map(({ key }) => {
                const selected = sections.includes(key);
                const onlyOne = selected && sections.length <= 1;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={selected}
                    disabled={controlsLocked || onlyOne}
                    title={onlyOne ? t('album.keepOneSection') : undefined}
                    onClick={() => toggleAlbumSection(key)}
                    className={clsx(
                      'mp-btn mp-btn-sm transition-colors',
                      selected
                        ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent font-semibold'
                        : 'text-text-secondary',
                    )}
                  >
                    {sectionLabels[key]}
                  </button>
                );
              })}
            </div>
            {counts && (
              <div className="rounded-[8px] border border-border bg-bg-canvas p-3 space-y-2">
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                  {CREATURE_TABS.map((tab) => (
                    <label key={tab} className="flex items-center gap-1.5 select-none">
                      <input
                        type="checkbox"
                        className="accent-accent"
                        checked={creatureTabs.includes(tab)}
                        disabled={controlsLocked || (creatureTabs.includes(tab) && creatureTabs.length === 1)}
                        onChange={() => toggleCreatureTab(tab)}
                      />
                      {t(`album.${tab}`)}
                      <span className="text-text-muted tabular-nums">
                        {counts[tab].owned}/{counts[tab].total}
                      </span>
                    </label>
                  ))}
                </div>
                <label className="flex items-center gap-1.5 select-none">
                  <input
                    type="checkbox"
                    className="accent-accent"
                    checked={!overwrite && skipUnchanged}
                    disabled={controlsLocked || overwrite}
                    onChange={(event) => useAlbum.setState({ skipUnchanged: event.target.checked })}
                  />
                  {t('album.skipUnchanged')}
                </label>
                <p className="text-text-muted leading-relaxed">{t('album.skipHint')}</p>
                {overwrite && creatureTabs.length < CREATURE_TABS.length && (
                  <p className="text-warning">{t('album.partialHint')}</p>
                )}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="font-medium text-text-secondary">{t('album.speed')}</div>
            <div className="grid grid-cols-4 gap-1.5">
              {choices.map((label, index) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={speed === index}
                  disabled={busy}
                  onClick={() => useAlbum.setState({ speed: index })}
                  className={clsx(
                    'mp-btn mp-btn-sm justify-center',
                    speed === index
                      ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent font-semibold'
                      : 'text-text-secondary',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-[8px] border border-border bg-bg-canvas p-3 space-y-1.5">
            <label className="flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={overwrite}
                disabled={controlsLocked}
                onChange={(event) => setAlbumOverwrite(event.target.checked)}
                className="mt-0.5 accent-accent"
              />
              <span className="font-medium text-text-primary">{t('album.replace')}</span>
            </label>
            <p className="text-text-muted leading-relaxed pl-5">{t('album.warning')}</p>
          </div>

          {saved > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-text-secondary">
              <span>{t('album.memoryCount', { count: saved })}</span>
              <button type="button" className="mp-btn mp-btn-sm" disabled={busy || !!pendingPlan}
                onClick={() => {
                  try {
                    clearCorrections();
                    setMemoryError(false);
                    useAlbum.setState({ review: null, lines: [...lines, t('album.memoryCleared')] });
                  } catch {
                    setMemoryError(true);
                  }
                }}>
                {t('album.clearMemory')}
              </button>
              {memoryError && <span role="alert">{t('album.memoryFailed')}</span>}
            </div>
          )}

          {review && !busy && !pendingPlan && <AlbumReviewPanel review={review} />}

          {pendingPlan && (
            <div
              ref={overwriteConfirmRef}
              role="alert"
              data-testid="album-overwrite-confirm"
              className="rounded-[8px] border border-warning/50 bg-warning/10 p-3 space-y-2.5"
            >
              <div className="flex items-start gap-2 text-warning font-semibold">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{t('album.confirm', { removed: pendingPlan.totalRemoved })}</span>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  className="mp-btn mp-btn-sm"
                  onClick={cancelPendingAlbumOverwrite}
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  data-testid="album-overwrite-confirm-btn"
                  className="mp-btn mp-btn-sm border-amber-600/40 bg-amber-600 text-white font-semibold hover:bg-amber-700 dark:border-amber-400/50 dark:bg-amber-400 dark:text-slate-950 dark:hover:bg-amber-300"
                  onClick={confirmPendingAlbumOverwrite}
                >
                  {t('album.confirmOverwrite')}
                </button>
              </div>
            </div>
          )}

          {summaryPlan && summaryPlan.summaries.length > 0 && (
            <div
              data-testid="album-sync-summary"
              className="rounded-[8px] border border-border bg-bg-canvas p-3 space-y-2"
            >
              <div className="flex items-center gap-1.5 font-medium text-text-primary">
                {summaryIsWarning ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-warning shrink-0" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                )}
                <span>{pendingPlan ? t('album.pendingSummaryTitle') : t('album.summaryTitle')}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {summaryPlan.summaries.map((item) => (
                  <span
                    key={item.tab}
                    className={clsx(
                      'mp-pill tabular-nums',
                      item.matched === item.expected ? 'mp-pill-accent' : 'mp-pill-warn',
                    )}
                  >
                    {t(`album.${item.tab}`)} {item.matched}/{item.expected}
                  </span>
                ))}
              </div>
              {missingCount > 0 && (
                <div className="text-text-muted space-y-1 pt-1 border-t border-dashed border-border">
                  <div className="font-medium text-warning">
                    {allUnmatched.length > 0
                      ? t('album.unmatchedHint', { count: missingCount })
                      : t('album.blankUnmatchedHint', { count: missingCount })}
                  </div>
                  {allUnmatched.length > 0 && (
                    <p className="break-words leading-relaxed">
                      {allUnmatched.slice(0, 20).join('、')}
                      {allUnmatched.length > 20
                        ? ` ……（${t('album.unmatchedMore', { count: allUnmatched.length - 20 })}）`
                        : ''}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <div className="font-medium text-text-secondary">{t('album.logs')}</div>
            <span className="sr-only" aria-live="polite">
              {lines[lines.length - 1] ?? ''}
            </span>
            <pre className="max-h-32 overflow-auto rounded-[8px] border border-border bg-bg-canvas p-2.5 font-mono text-[11px] leading-5 text-text-secondary whitespace-pre-wrap break-words">
              {lines.length ? [...lines].reverse().join('\n') : t('album.idle')}
            </pre>
          </div>
        </div>
      </DialogFrame>
    </>
  );
}

function AlbumReviewPanel({ review }: { review: AlbumReview }) {
  const { t } = useTranslation();
  const [remember, setRemember] = useState(false);
  const [choices, setChoices] = useState(new Map<number, string>());
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setRemember(false);
    setChoices(new Map());
    panel.current?.scrollIntoView?.({ block: 'nearest' });
  }, [review]);

  return (
    <div ref={panel} className="rounded-[8px] border border-warning/50 bg-bg-canvas p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">{t('album.reviewTitle', { count: review.rows.length })}</span>
        <button
          type="button"
          className="mp-btn mp-btn-sm mp-btn-primary"
          disabled={!choices.size}
          onClick={() => applyAlbumChoices(review, choices, remember)}
        >
          {t('album.reviewApply', { count: choices.size })}
        </button>
      </div>
      <p className="text-text-muted leading-relaxed">{t(review.report.status === 'failed' ? 'album.reviewFailedHint' : 'album.reviewHint')}</p>
      {!review.overwrite && review.report.status === 'succeeded' && (
        <label className="flex items-start gap-2 cursor-pointer select-none">
          <input type="checkbox" className="mt-0.5 accent-accent" checked={remember}
            onChange={(event) => setRemember(event.target.checked)} />
          {t('album.rememberChoices')}
        </label>
      )}
      <div className="max-h-52 overflow-y-auto divide-y divide-border">
        {review.rows.map(({ tab, raw, index, candidates }, i) => (
          <fieldset key={`${tab}:${index}`} className="min-w-0 py-2">
            <legend className="text-text-secondary break-all">{t(`album.${tab}`)} · {raw}</legend>
            <div className="flex flex-wrap gap-2">
              {candidates.map((name) => {
                const selected = choices.get(i) === name;
                const nameKey = resolveAlbumItemId(tab, name) ?? name;
                const taken = [...choices].some(
                  ([j, value]) =>
                    j !== i &&
                    review.rows[j]?.tab === tab &&
                    (resolveAlbumItemId(tab, value) ?? value) === nameKey,
                );
                return (
                  <label key={name} className={clsx('mp-btn mp-btn-sm', taken ? 'opacity-50' : 'cursor-pointer')}>
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={selected}
                      disabled={taken}
                      onChange={() => {
                        const next = new Map(choices);
                        if (selected) next.delete(i);
                        else next.set(i, name);
                        setChoices(next);
                      }}
                    />
                    {name}
                  </label>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
    </div>
  );
}
