import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { Sparkles, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  buildQualityDonutSegments,
  buildStarEstimateDonutSegments,
  type DonutSegment,
  type FishingDonutMode,
} from '@/utils/fishingDashboard';
import { normalizeStarWeights, type StarWeights } from '@/utils/fishingProfit';

export interface FishingQualityDonutCardProps {
  gold: number;
  purple: number;
  normal: number;
  radiant: number;
  totalCatches: number;
  starWeights: StarWeights;
  className?: string;
}

const RADIUS = 54;
const STROKE = 14;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function FishingQualityDonutCard({
  gold,
  purple,
  normal,
  radiant,
  totalCatches,
  starWeights,
  className,
}: FishingQualityDonutCardProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'zh-CN';
  const num = (val: number) => val.toLocaleString(lang);
  const T = (key: string, vars?: Record<string, unknown>) => t(`stats.fishing.dashboard.donut.${key}`, vars);

  const [mode, setMode] = useState<FishingDonutMode>('quality');
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const segments = useMemo<DonutSegment[]>(() => {
    if (mode === 'quality') {
      return buildQualityDonutSegments(gold, purple, normal);
    }
    return buildStarEstimateDonutSegments(totalCatches, starWeights);
  }, [gold, mode, normal, purple, starWeights, totalCatches]);

  const segmentTotal = useMemo(
    () => segments.reduce((sum, seg) => sum + seg.count, 0),
    [segments],
  );

  const labelForSegment = (id: string): string => {
    if (id === 'gold') return T('qualityGold');
    if (id === 'purple') return T('qualityPurple');
    if (id === 'normal') return T('qualityNormal');
    if (id === 'star3') return T('star3');
    if (id === 'star2') return T('star2');
    return T('star1');
  };

  const starCountForSegment = (id: string): number => {
    if (id === 'gold' || id === 'star3') return 3;
    if (id === 'purple' || id === 'star2') return 2;
    return 1;
  };

  const hoveredSeg = segments.find((seg) => seg.id === hoveredId) ?? null;

  const arcSlices = useMemo(() => {
    if (segmentTotal <= 0) return [];
    const nonZero = segments.filter((seg) => seg.count > 0);
    const gapPx = nonZero.length > 1 ? 4 : 0;
    let offset = 0;
    return nonZero.map((seg) => {
      const fraction = seg.count / segmentTotal;
      const rawLength = fraction * CIRCUMFERENCE;
      const dashLength = Math.max(2, rawLength - gapPx);
      const slice = {
        ...seg,
        dashArray: `${dashLength} ${Math.max(0, CIRCUMFERENCE - dashLength)}`,
        dashOffset: -offset,
      };
      offset += rawLength;
      return slice;
    });
  }, [segmentTotal, segments]);

  const normalizedWeights = normalizeStarWeights(starWeights);
  const w1 = Math.round(normalizedWeights.p1 * 100);
  const w2 = Math.round(normalizedWeights.p2 * 100);
  const w3 = Math.max(0, 100 - w1 - w2);

  return (
    <section className={clsx('mp-card mp-fish-card flex flex-col shrink-0', className)}>
      <div className="mp-card-head flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="mp-card-title truncate">{T('title')}</h2>
          {radiant > 0 && (
            <span className="mp-pill mp-pill-radiant">
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              <span>{t('stats.fishing.panel.cards.radiant', { n: num(radiant) })}</span>
            </span>
          )}
        </div>
        <div role="group" aria-label={T('modeLabel')} className="mp-segmented shrink-0">
          <button
            type="button"
            aria-pressed={mode === 'quality'}
            onClick={() => {
              setMode('quality');
              setHoveredId(null);
            }}
            className={clsx('mp-seg-item', mode === 'quality' && 'active')}
          >
            {T('modeQuality')}
          </button>
          <button
            type="button"
            aria-pressed={mode === 'star'}
            onClick={() => {
              setMode('star');
              setHoveredId(null);
            }}
            className={clsx('mp-seg-item', mode === 'star' && 'active')}
          >
            {T('modeStar')}
          </button>
        </div>
      </div>

      <div className="p-4 flex-1 flex flex-col justify-between gap-4">
        <div className="flex flex-col sm:flex-row items-center gap-5">
          {/* Interactive SVG Donut */}
          <div
            className="relative flex h-[148px] w-[148px] shrink-0 items-center justify-center"
            onMouseLeave={() => setHoveredId(null)}
          >
            <svg viewBox="0 0 144 144" className="h-full w-full -rotate-90 overflow-visible">
              {/* Soft track ring */}
              <circle
                cx="72"
                cy="72"
                r={RADIUS}
                fill="none"
                strokeWidth={STROKE}
                className="stroke-bg-panel"
              />
              {arcSlices.map((slice) => {
                const isHovered = hoveredId === slice.id;
                const isDimmed = hoveredId !== null && !isHovered;
                return (
                  <circle
                    key={slice.id}
                    cx="72"
                    cy="72"
                    r={RADIUS}
                    fill="none"
                    stroke={slice.color}
                    strokeWidth={isHovered ? STROKE + 3.5 : STROKE}
                    strokeDasharray={slice.dashArray}
                    strokeDashoffset={slice.dashOffset}
                    strokeLinecap="round"
                    opacity={isDimmed ? 0.38 : 1}
                    className="cursor-pointer transition-[stroke-width,opacity] duration-150 ease-out"
                    onMouseEnter={() => setHoveredId(slice.id)}
                  >
                    <title>
                      {`${labelForSegment(slice.id)}: ${num(slice.count)} (${slice.pct}%)`}
                    </title>
                  </circle>
                );
              })}
            </svg>

            {/* Center interactive readout */}
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-4 text-center">
              {hoveredSeg ? (
                <>
                  <span className="text-[11px] font-semibold text-text-secondary truncate max-w-[92px]">
                    {labelForSegment(hoveredSeg.id)}
                  </span>
                  <span className="text-xl font-bold leading-6 tabular-nums text-text-primary">
                    {hoveredSeg.pct}%
                  </span>
                  <span className="text-[11px] tabular-nums text-text-muted">
                    {t('stats.fishing.panel.units.fishCount', { n: num(hoveredSeg.count) })}
                  </span>
                </>
              ) : (
                <>
                  <span className="text-[11px] font-medium text-text-muted">
                    {mode === 'quality' ? T('centerQuality') : T('centerStar')}
                  </span>
                  <span className="text-2xl font-bold leading-7 tabular-nums text-text-primary">
                    {num(segmentTotal)}
                  </span>
                  <span className="text-[11px] text-text-muted">
                    {t('stats.fishing.panel.units.fish')}
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Interactive Legend Rows */}
          <div className="flex-1 w-full min-w-0 space-y-2.5">
            {segments.map((seg) => {
              const isHovered = hoveredId === seg.id;
              const stars = starCountForSegment(seg.id);
              return (
                <div
                  key={seg.id}
                  onMouseEnter={() => setHoveredId(seg.id)}
                  onMouseLeave={() => setHoveredId(null)}
                  className={clsx(
                    'rounded-xl border px-3 py-2 transition-[border-color,background-color] duration-150 cursor-default',
                    isHovered
                      ? 'border-accent/45 bg-[var(--mp-accent-soft)]'
                      : 'border-border bg-bg-canvas/75 hover:border-border-strong',
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                    <span className="inline-flex items-center gap-1.5 min-w-0 font-semibold text-text-primary">
                      <span
                        className="h-2.5 w-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: seg.color }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{labelForSegment(seg.id)}</span>
                      <span
                        className="inline-flex items-center gap-[1px] shrink-0 opacity-85"
                        style={{ color: seg.color }}
                        aria-hidden="true"
                      >
                        {Array.from({ length: stars }).map((_, idx) => (
                          <Star key={idx} className="h-2.5 w-2.5 fill-current" strokeWidth={1.6} />
                        ))}
                      </span>
                    </span>
                    <span className="inline-flex items-baseline gap-1.5 shrink-0">
                      <strong className="font-bold text-text-primary">{num(seg.count)}</strong>
                      <span className="w-11 text-right text-text-muted">{seg.pct}%</span>
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-bg-panel" aria-hidden="true">
                    <div
                      className="h-full rounded-full transition-[width] duration-200 ease-out"
                      style={{
                        width: seg.count > 0 ? `${Math.max(4, seg.pct)}%` : '0%',
                        backgroundColor: seg.color,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer note explaining star-weight estimation or rare share */}
        <div className="pt-2.5 border-t border-border flex flex-wrap items-center justify-between gap-2 text-[11px] text-text-muted tabular-nums">
          {mode === 'star' ? (
            <span>{T('starFootnote', { p1: w1, p2: w2, p3: w3 })}</span>
          ) : (
            <span>
              {T('rareSummary', {
                rare: num(gold + purple),
                pct: segmentTotal > 0 ? Math.round(((gold + purple) / segmentTotal) * 1000) / 10 : 0,
              })}
            </span>
          )}
          <span className="text-text-muted/80">{T('hoverHint')}</span>
        </div>
      </div>
    </section>
  );
}
