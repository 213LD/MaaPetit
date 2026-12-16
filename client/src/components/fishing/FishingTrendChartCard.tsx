import { useId, useMemo, useState } from 'react';
import clsx from 'clsx';
import { BarChart3, Clock3, TrendingUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  computeNiceAxisMax,
  formatAxisTick,
  type FishingChartMetric,
  type FishingChartStyle,
  type HourlyChartPoint,
  type TrendChartPoint,
} from '@/utils/fishingDashboard';
import { formatDuration } from '@/utils/fishingStats';

export interface FishingTrendChartProps {
  mode: 'trend' | 'hourly';
  trendPoints: TrendChartPoint[];
  hourlyPoints: HourlyChartPoint[];
  metric: FishingChartMetric;
  onMetricChange: (next: FishingChartMetric) => void;
  selectedDay?: string;
  onSelectDay?: (day: string) => void;
  hourlyMetric: 'catches' | 'rate';
  onHourlyMetricChange: (next: 'catches' | 'rate') => void;
}

const CHART_W = 560;
const CHART_H = 188;
const PAD_L = 34;
const PAD_R = 14;
const PAD_T = 18;
const PAD_B = 26;
const PLOT_W = CHART_W - PAD_L - PAD_R;
const PLOT_H = CHART_H - PAD_T - PAD_B;

function buildSmoothPath(coords: { x: number; y: number }[]): string {
  if (coords.length === 0) return '';
  if (coords.length === 1) return `M ${coords[0].x} ${coords[0].y}`;
  let d = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
  for (let i = 0; i < coords.length - 1; i += 1) {
    const p0 = coords[i];
    const p1 = coords[i + 1];
    const midX = ((p0.x + p1.x) / 2).toFixed(1);
    d += ` C ${midX} ${p0.y.toFixed(1)}, ${midX} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

/**
 * Interactive Bar & Line SVG chart for fishing trends and hourly efficiency.
 * Supports smooth hover tooltips without external heavy chart libraries.
 */
export function FishingTrendChart({
  mode,
  trendPoints,
  hourlyPoints,
  metric,
  onMetricChange,
  selectedDay,
  onSelectDay,
  hourlyMetric,
  onHourlyMetricChange,
}: FishingTrendChartProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'zh-CN';
  const num = (val: number) => val.toLocaleString(lang);
  const TPanel = (key: string, vars?: Record<string, unknown>) => t(`stats.fishing.panel.${key}`, vars);
  const TDash = (key: string, vars?: Record<string, unknown>) => t(`stats.fishing.dashboard.chart.${key}`, vars);

  const chartUid = useId();
  const areaGradientId = `${chartUid}-area`;
  const barGradientId = `${chartUid}-bar`;
  const [chartStyle, setChartStyle] = useState<FishingChartStyle>('bar');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const series = useMemo(() => {
    if (mode === 'hourly') {
      return hourlyPoints.map((pt) => ({
        key: pt.hour,
        label: `${pt.hour}:00–${pt.nextHour}:00`,
        shortLabel: pt.hour,
        value: hourlyMetric === 'rate' ? pt.cph : pt.catches,
        catches: pt.catches,
        cph: pt.cph,
        activeSecs: pt.activeSecs,
        gold: 0,
        purple: 0,
        durationMins: Math.round(pt.activeSecs / 60),
      }));
    }
    return trendPoints.map((pt) => ({
      key: pt.key,
      label: pt.label,
      shortLabel: pt.shortLabel,
      value: pt.value,
      catches: pt.catches,
      cph: pt.cph,
      activeSecs: pt.durationMins * 60,
      gold: pt.gold,
      purple: pt.purple,
      durationMins: pt.durationMins,
    }));
  }, [hourlyMetric, hourlyPoints, mode, trendPoints]);

  const allowDecimalAxis = (mode === 'trend' && metric === 'rate') || (mode === 'hourly' && hourlyMetric === 'rate');
  const maxValue = useMemo(() => {
    const rawMax = series.reduce((mx, pt) => Math.max(mx, pt.value), 0);
    return computeNiceAxisMax(rawMax, allowDecimalAxis);
  }, [allowDecimalAxis, series]);

  const activeItems = useMemo(() => series.filter((pt) => pt.value > 0), [series]);
  const summary = useMemo(() => {
    if (!activeItems.length) return null;
    const sum = activeItems.reduce((acc, item) => acc + item.value, 0);
    const peak = activeItems.reduce((best, item) => (item.value > best.value ? item : best), activeItems[0]);
    return {
      avg: Math.round((sum / activeItems.length) * 10) / 10,
      peak,
    };
  }, [activeItems]);

  const selectedIndex = useMemo(() => {
    if (mode === 'trend' && selectedDay) {
      const idx = series.findIndex((pt) => pt.key === selectedDay);
      if (idx >= 0) return idx;
    }
    return null;
  }, [mode, selectedDay, series]);

  const focusIndex = hoverIdx ?? selectedIndex ?? (summary ? series.findIndex((pt) => pt.key === summary.peak.key) : null);
  const focusPoint = focusIndex !== null && focusIndex >= 0 ? series[focusIndex] : null;

  const isRareTone = mode === 'trend' && metric === 'rare';
  const isHourlyRate = mode === 'hourly' && hourlyMetric === 'rate';
  const strokeColor = isRareTone
    ? '#a855f7'
    : isHourlyRate
      ? '#14b8a6'
      : 'var(--color-accent)';

  const coords = useMemo(() => {
    const count = Math.max(1, series.length);
    const step = PLOT_W / count;
    return series.map((pt, idx) => {
      const x = PAD_L + step * idx + step / 2;
      const ratio = maxValue > 0 ? Math.min(1, pt.value / maxValue) : 0;
      const y = PAD_T + PLOT_H - ratio * PLOT_H;
      return { x, y, step, ratio };
    });
  }, [maxValue, series]);

  const linePath = useMemo(() => buildSmoothPath(coords), [coords]);
  const areaPath = useMemo(() => {
    if (!coords.length) return '';
    const baseline = PAD_T + PLOT_H;
    const first = coords[0];
    const last = coords[coords.length - 1];
    return `${linePath} L ${last.x.toFixed(1)} ${baseline} L ${first.x.toFixed(1)} ${baseline} Z`;
  }, [coords, linePath]);

  const formatMetricValue = (pt: (typeof series)[number]) => {
    if (mode === 'hourly') {
      return hourlyMetric === 'rate'
        ? TPanel('units.perHour', { n: pt.cph })
        : TPanel('units.fishCount', { n: num(pt.catches) });
    }
    if (metric === 'catches') return TPanel('units.fishCount', { n: num(pt.value) });
    if (metric === 'rare') {
      return `${TPanel('units.fishCount', { n: num(pt.value) })}${pt.value > 0 ? TPanel('trend.rareDetail', { gold: pt.gold, purple: pt.purple }) : ''}`;
    }
    if (metric === 'duration') return TPanel('trend.minutes', { n: num(pt.value) });
    return TPanel('units.perHour', { n: pt.value });
  };

  const gridLevels = [0, 0.5, 1];
  const hasWideXLabels = mode === 'trend' && Boolean(trendPoints[0]?.spansMultipleMonths);
  const xTickStep = hasWideXLabels
    ? series.length > 20
      ? 6
      : series.length > 12
        ? 4
        : series.length > 7
          ? 2
          : 1
    : series.length > 20
      ? 4
      : series.length > 12
        ? 3
        : series.length > 7
          ? 2
          : 1;

  return (
    <div className="p-4 flex flex-col gap-3 flex-1 justify-between">
      {/* Metric / Style Control Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {mode === 'trend' ? (
          <div role="group" aria-label={TPanel('trend.metricLabel')} className="mp-segmented flex-wrap">
            {(
              [
                ['catches', TPanel('trend.metrics.catches')],
                ['rare', TPanel('trend.metrics.rare')],
                ['duration', TPanel('trend.metrics.duration')],
                ['rate', TPanel('trend.metrics.rate')],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={metric === key}
                onClick={() => onMetricChange(key)}
                className={clsx('mp-seg-item', metric === key && 'active')}
              >
                {label}
              </button>
            ))}
          </div>
        ) : (
          <div role="group" aria-label={TDash('hourlyMetricLabel')} className="mp-segmented">
            <button
              type="button"
              aria-pressed={hourlyMetric === 'catches'}
              onClick={() => onHourlyMetricChange('catches')}
              className={clsx('mp-seg-item', hourlyMetric === 'catches' && 'active')}
            >
              {TDash('hourlyCatches')}
            </button>
            <button
              type="button"
              aria-pressed={hourlyMetric === 'rate'}
              onClick={() => onHourlyMetricChange('rate')}
              className={clsx('mp-seg-item', hourlyMetric === 'rate' && 'active')}
            >
              {TDash('hourlyRate')}
            </button>
          </div>
        )}

        {/* Bar / Line Style Switcher */}
        <div role="group" aria-label={TDash('styleLabel')} className="mp-segmented shrink-0">
          <button
            type="button"
            aria-pressed={chartStyle === 'bar'}
            onClick={() => setChartStyle('bar')}
            title={TDash('styleBar')}
            className={clsx('mp-seg-item inline-flex items-center gap-1', chartStyle === 'bar' && 'active')}
          >
            <BarChart3 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{TDash('styleBar')}</span>
          </button>
          <button
            type="button"
            aria-pressed={chartStyle === 'line'}
            onClick={() => setChartStyle('line')}
            title={TDash('styleLine')}
            className={clsx('mp-seg-item inline-flex items-center gap-1', chartStyle === 'line' && 'active')}
          >
            <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{TDash('styleLine')}</span>
          </button>
        </div>
      </div>

      {/* Live Hover / Focused Readout Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-canvas/75 px-3 py-2 text-xs tabular-nums">
        {focusPoint ? (
          <>
            <span className="inline-flex items-center gap-1.5 font-semibold text-text-primary">
              {mode === 'hourly' && <Clock3 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />}
              <span>{mode === 'trend' ? focusPoint.label.slice(5) : focusPoint.label}</span>
            </span>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-text-secondary">
              <strong className="font-bold text-text-primary">{formatMetricValue(focusPoint)}</strong>
              {mode === 'hourly' && focusPoint.activeSecs > 0 && (
                <span>
                  {TPanel('sessions.elapsed', { duration: formatDuration(focusPoint.activeSecs) })}
                </span>
              )}
              {mode === 'hourly' && focusPoint.cph > 0 && hourlyMetric === 'catches' && (
                <span className="text-accent font-medium">
                  {TPanel('units.perHour', { n: focusPoint.cph })}
                </span>
              )}
              {mode === 'trend' && focusPoint.cph > 0 && metric !== 'rate' && (
                <span className="text-accent font-medium">
                  {TPanel('units.perHour', { n: focusPoint.cph })}
                </span>
              )}
            </div>
          </>
        ) : (
          <span className="text-text-muted">{TDash('noChartData')}</span>
        )}
      </div>

      {/* Interactive SVG Canvas */}
      <div
        className="relative w-full select-none"
        onMouseLeave={() => setHoverIdx(null)}
      >
        <svg
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          className="h-48 w-full overflow-visible"
          role="img"
          aria-label={mode === 'hourly' ? TDash('hourlyAria') : TDash('trendAria')}
        >
          <defs>
            <linearGradient id={areaGradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.28" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
            </linearGradient>
            <linearGradient id={barGradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.95" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.52" />
            </linearGradient>
          </defs>

          {/* Horizontal Gridlines & Y Labels */}
          {gridLevels.map((lv) => {
            const y = PAD_T + PLOT_H * (1 - lv);
            const tickLabel = formatAxisTick(maxValue * lv);
            return (
              <g key={lv}>
                <line
                  x1={PAD_L}
                  x2={CHART_W - PAD_R}
                  y1={y}
                  y2={y}
                  className={lv === 0 ? 'stroke-border-strong' : 'stroke-border'}
                  strokeDasharray={lv === 0 ? undefined : '3 3'}
                  strokeWidth="1"
                />
                <text
                  x={PAD_L - 6}
                  y={y + 3.5}
                  textAnchor="end"
                  className="fill-text-muted text-[10px] tabular-nums"
                >
                  {tickLabel}
                </text>
              </g>
            );
          })}

          {/* Hover Vertical Guide Line */}
          {hoverIdx !== null && coords[hoverIdx] && (
            <line
              x1={coords[hoverIdx].x}
              x2={coords[hoverIdx].x}
              y1={PAD_T}
              y2={PAD_T + PLOT_H}
              stroke={strokeColor}
              strokeOpacity="0.35"
              strokeDasharray="3 3"
              strokeWidth="1.2"
            />
          )}

          {/* Chart Series: Bar OR Line+Area */}
          {chartStyle === 'bar' ? (
            <g>
              {series.map((pt, idx) => {
                const c = coords[idx];
                const barWidth = Math.max(4, Math.min(20, c.step * 0.62));
                const barHeight = pt.value > 0 ? Math.max(4, PAD_T + PLOT_H - c.y) : 2;
                const barY = PAD_T + PLOT_H - barHeight;
                const isSelected = mode === 'trend' && pt.key === selectedDay;
                const isHovered = hoverIdx === idx;
                return (
                  <rect
                    key={pt.key}
                    x={c.x - barWidth / 2}
                    y={barY}
                    width={barWidth}
                    height={barHeight}
                    rx={Math.min(5, barWidth / 2)}
                    fill={
                      pt.value > 0
                        ? isSelected || isHovered
                          ? strokeColor
                          : `url(#${barGradientId})`
                        : 'var(--color-border)'
                    }
                    opacity={
                      pt.value <= 0
                        ? 0.45
                        : hoverIdx !== null && !isHovered && !isSelected
                          ? 0.58
                          : 1
                    }
                    className="transition-[opacity] duration-150"
                  />
                );
              })}
            </g>
          ) : (
            <g>
              {areaPath && (
                <path d={areaPath} fill={`url(#${areaGradientId})`} />
              )}
              {linePath && (
                <path
                  d={linePath}
                  fill="none"
                  stroke={strokeColor}
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {series.map((pt, idx) => {
                const c = coords[idx];
                const isSelected = mode === 'trend' && pt.key === selectedDay;
                const isHovered = hoverIdx === idx;
                if (pt.value <= 0 && !isHovered && !isSelected) return null;
                return (
                  <g key={pt.key}>
                    {(isHovered || isSelected) && (
                      <circle
                        cx={c.x}
                        cy={c.y}
                        r="7"
                        fill={strokeColor}
                        fillOpacity="0.2"
                      />
                    )}
                    <circle
                      cx={c.x}
                      cy={c.y}
                      r={isHovered || isSelected ? 4.2 : 2.8}
                      fill={isHovered || isSelected ? strokeColor : 'var(--color-bg-elevated)'}
                      stroke={strokeColor}
                      strokeWidth="2"
                    />
                  </g>
                );
              })}
            </g>
          )}

          {/* X-Axis Labels */}
          {series.map((pt, idx) => {
            const show = idx === 0 || idx === series.length - 1 || idx % xTickStep === 0;
            if (!show) return null;
            return (
              <text
                key={`lbl-${pt.key}`}
                x={coords[idx].x}
                y={CHART_H - 6}
                textAnchor="middle"
                className={clsx(
                  'text-[10px] tabular-nums',
                  mode === 'trend' && pt.key === selectedDay
                    ? 'fill-accent font-semibold'
                    : 'fill-text-muted',
                )}
              >
                {pt.shortLabel}
              </text>
            );
          })}

          {/* Full-column Hit Targets for effortless hover & click */}
          {series.map((pt, idx) => {
            const c = coords[idx];
            return (
              <rect
                key={`hit-${pt.key}`}
                x={c.x - c.step / 2}
                y={PAD_T}
                width={c.step}
                height={PLOT_H}
                fill="transparent"
                className={mode === 'trend' && onSelectDay ? 'cursor-pointer' : 'cursor-default'}
                onMouseEnter={() => setHoverIdx(idx)}
                onClick={() => {
                  if (mode === 'trend' && onSelectDay) onSelectDay(pt.key);
                }}
              >
                <title>{TPanel('trend.barTitle', { day: pt.label, value: num(pt.value) })}</title>
              </rect>
            );
          })}
        </svg>
      </div>

      {/* Footer Summary */}
      {summary ? (
        <div className="pt-2.5 border-t border-border flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary tabular-nums">
          <span>
            {mode === 'hourly' ? TDash('hourlyAvg') : TPanel('trend.avg')}{' '}
            <strong className="font-semibold text-text-primary">{summary.avg}</strong>
          </span>
          <span>
            {TPanel('trend.peak')}{' '}
            <strong className="font-semibold text-text-primary">{summary.peak.value}</strong>
            {TPanel('trend.peakDay', {
              day: mode === 'trend' ? summary.peak.label.slice(5) : summary.peak.label,
            })}
          </span>
        </div>
      ) : (
        <div className="pt-2.5 border-t border-border text-xs text-text-muted">
          {TDash('emptyHint')}
        </div>
      )}
    </div>
  );
}
