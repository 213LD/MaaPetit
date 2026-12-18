import { memo, useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Crown,
  GitCompareArrows,
  Layers,
  Minus,
} from 'lucide-react';
import clsx from 'clsx';

import type { FishingMode, FishingStatsResponse } from '@/utils/fishingStats';
import {
  buildSessionPairComparison,
  buildVersionComparison,
  computeWeightedAverageCph,
  extractComparableSessions,
  formatAppVersionTag,
  LEGACY_VERSION_KEY,
  type ComparableFishingSession,
  type SessionComparisonMetric,
} from '@/utils/fishingComparison';

export type IslandCompareMode = 'sessions' | 'versions';

export interface IslandComparisonDrawerProps {
  stats: FishingStatsResponse | null;
  mode: IslandCompareMode;
  isLight: boolean;
  onInteract: () => void;
}

const MODE_OPTIONS: ReadonlyArray<{ key: 'all' | FishingMode; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'coastal', label: '海岸' },
  { key: 'bazaar_bridge', label: '街市' },
  { key: 'inland_lake', label: '鱼塘' },
  { key: 'assist', label: '常驻' },
];

const MODE_LABELS: Record<FishingMode, string> = {
  coastal: '海岸',
  bazaar_bridge: '街市',
  inland_lake: '鱼塘',
  spot: '定点',
  assist: '常驻',
};

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('zh-CN');
}

function formatOne(n: number): string {
  return Number.isFinite(n) ? n.toFixed(1) : '0.0';
}

function formatCompactDur(secs: number): string {
  const safe = Math.max(0, Math.round(secs));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}分`;
  return `${safe}秒`;
}

function DeltaPill({
  value,
  unit = '%',
  invert = false,
  isLight,
}: {
  value: number | null;
  unit?: '%' | 'pt';
  invert?: boolean;
  isLight: boolean;
}) {
  if (value === null || !Number.isFinite(value)) {
    return (
      <span
        className={clsx(
          'inline-flex items-center rounded-full px-1.5 py-[0.5px] text-[9px] font-semibold tabular-nums',
          isLight ? 'bg-slate-200/80 text-slate-500' : 'bg-white/10 text-slate-400',
        )}
      >
        —
      </span>
    );
  }
  const nearZero = Math.abs(value) < 0.05;
  const positiveGood = invert ? value < 0 : value > 0;
  const sign = value > 0 ? '+' : '';
  const suffix = unit === 'pt' ? 'pp' : '%';
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-0.5 rounded-full px-1.5 py-[0.5px] text-[9px] font-bold tabular-nums',
        nearZero
          ? isLight
            ? 'bg-slate-200/80 text-slate-600'
            : 'bg-white/10 text-slate-300'
          : positiveGood
            ? isLight
              ? 'bg-emerald-500/15 text-emerald-700'
              : 'bg-emerald-400/20 text-emerald-300'
            : isLight
              ? 'bg-rose-500/15 text-rose-700'
              : 'bg-rose-400/20 text-rose-300',
      )}
    >
      {nearZero ? (
        <Minus className="h-2.5 w-2.5" />
      ) : value > 0 ? (
        <ArrowUpRight className="h-2.5 w-2.5" />
      ) : (
        <ArrowDownRight className="h-2.5 w-2.5" />
      )}
      {sign}
      {formatOne(value)}
      {suffix}
    </span>
  );
}

function formatMetricValue(metric: SessionComparisonMetric, val: number): string {
  switch (metric.key) {
    case 'cph':
      return val > 0 ? `${formatOne(val)}/时` : '—';
    case 'catchRatePct':
    case 'failRatePct':
      return `${formatOne(val)}%`;
    case 'revenuePerHour':
      return val > 0 ? `≈${formatNumber(val)}` : '—';
    case 'catches':
      return `${Math.round(val)}条`;
    case 'durationMins':
      return `${formatOne(val)}分`;
  }
}

function metricLabel(key: SessionComparisonMetric['key']): string {
  switch (key) {
    case 'cph':
      return '效率';
    case 'catchRatePct':
      return '上鱼率';
    case 'failRatePct':
      return '失败率';
    case 'revenuePerHour':
      return '时均收益';
    case 'catches':
      return '上鱼数';
    case 'durationMins':
      return '耗时';
  }
}

export const IslandComparisonDrawer = memo(function IslandComparisonDrawer({
  stats,
  mode,
  isLight,
  onInteract,
}: IslandComparisonDrawerProps) {
  const [modeFilter, setModeFilter] = useState<'all' | FishingMode>('all');
  const [selectedBId, setSelectedBId] = useState<string | null>(null);

  const allSessions = useMemo(
    () => extractComparableSessions(stats, { modeFilter }),
    [stats, modeFilter],
  );

  const recentBars = useMemo(() => allSessions.slice(0, 8).reverse(), [allSessions]);
  const avgCph = useMemo(() => computeWeightedAverageCph(allSessions), [allSessions]);
  const versionRows = useMemo(() => buildVersionComparison(allSessions), [allSessions]);

  const sessionA: ComparableFishingSession | null = allSessions[0] ?? null;
  const bestOther = useMemo(() => {
    if (allSessions.length < 2) return null;
    let best: ComparableFishingSession | null = null;
    for (let i = 1; i < allSessions.length; i += 1) {
      const cand = allSessions[i];
      if (!best || cand.cph > best.cph) best = cand;
    }
    return best;
  }, [allSessions]);

  const sessionB: ComparableFishingSession | null = useMemo(() => {
    if (allSessions.length < 2) return null;
    if (selectedBId) {
      const found = allSessions.find((s) => s.id === selectedBId && s.id !== sessionA?.id);
      if (found) return found;
    }
    return allSessions[1] ?? null;
  }, [allSessions, selectedBId, sessionA?.id]);

  const pair = useMemo(
    () => (sessionA && sessionB ? buildSessionPairComparison(sessionA, sessionB) : null),
    [sessionA, sessionB],
  );

  const maxBarCph = useMemo(() => {
    const peak = recentBars.reduce((m, s) => Math.max(m, s.cph), avgCph);
    return Math.max(10, Math.ceil((peak * 1.15) / 10) * 10);
  }, [recentBars, avgCph]);

  const maxVerCph = useMemo(() => {
    const peak = versionRows.reduce((m, r) => Math.max(m, r.avgCph), 10);
    return Math.max(10, peak);
  }, [versionRows]);

  const cardBg = isLight
    ? 'border-slate-400/25 bg-white/55'
    : 'border-white/12 bg-white/[0.055]';

  return (
    <div className="space-y-2">
      {/* 顶部模式过滤条（确保海岸 vs 海岸 / 鱼塘 vs 鱼塘同口径对比） */}
      <div className="flex items-center justify-between gap-2">
        <div
          className={clsx(
            'inline-flex items-center gap-1 text-[10.5px] font-semibold',
            isLight ? 'text-slate-700' : 'text-slate-200/90',
          )}
        >
          {mode === 'sessions' ? (
            <>
              <GitCompareArrows className="h-3 w-3 text-sky-400" />
              <span>单次场次对比</span>
              <span className="opacity-65 tabular-nums">({allSessions.length}场)</span>
            </>
          ) : (
            <>
              <Layers className="h-3 w-3 text-violet-400" />
              <span>版本效能对比</span>
              <span className="opacity-65 tabular-nums">({versionRows.length}个版本)</span>
            </>
          )}
        </div>

        <div className="flex items-center gap-0.5" data-no-drag="true">
          {MODE_OPTIONS.map((opt) => (
            <button
              key={opt.key}
              type="button"
              data-no-drag="true"
              onClick={(e) => {
                e.stopPropagation();
                onInteract();
                setModeFilter(opt.key);
              }}
              className={clsx(
                'rounded-full border px-1.5 py-[1px] text-[9.5px] font-bold transition-colors',
                modeFilter === opt.key
                  ? isLight
                    ? 'border-sky-500/45 bg-sky-500/15 text-sky-700'
                    : 'border-sky-400/50 bg-sky-400/20 text-sky-200'
                  : isLight
                    ? 'border-transparent text-slate-500 hover:bg-slate-900/6'
                    : 'border-transparent text-slate-400 hover:bg-white/10',
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {mode === 'sessions' ? (
        allSessions.length === 0 ? (
          <div
            className={clsx(
              'rounded-[15px] border px-3 py-8 text-center text-[11px]',
              cardBg,
              isLight ? 'text-slate-500' : 'text-slate-400',
            )}
          >
            暂无可对比的单次钓鱼记录，完成挂机钓鱼后自动生成场次对比
          </div>
        ) : (
          <>
            {/* 上半区：近期最多 8 场效率柱状对比图（含均效虚线 + 点击切换对比对象 B） */}
            <div className={clsx('rounded-[15px] border px-2.5 py-2 space-y-1.5', cardBg)}>
              <div className="flex items-center justify-between gap-2 text-[9.5px]">
                <span className={isLight ? 'text-slate-600' : 'text-slate-300'}>
                  近期场次效率 (条/时) · 点击柱子设为对比项 B
                </span>
                {avgCph > 0 && (
                  <span
                    className={clsx(
                      'font-bold tabular-nums',
                      isLight ? 'text-amber-700' : 'text-amber-300',
                    )}
                  >
                    均效 {formatOne(avgCph)}/时
                  </span>
                )}
              </div>

              <div className="relative h-[90px] pt-3">
                <div className="grid h-full items-end gap-1.5" style={{ gridTemplateColumns: `repeat(${recentBars.length}, minmax(0, 1fr))` }}>
                  {recentBars.map((s) => {
                    const isA = s.id === sessionA?.id;
                    const isB = s.id === sessionB?.id;
                    const pct = (s.cph / maxBarCph) * 100;
                    const aboveAvg = avgCph > 0 && s.cph >= avgCph;

                    return (
                      <button
                        key={s.id}
                        type="button"
                        data-no-drag="true"
                        onClick={(e) => {
                          e.stopPropagation();
                          onInteract();
                          if (!isA) setSelectedBId(s.id);
                        }}
                        title={`${s.compactLabel} · ${MODE_LABELS[s.mode]} · ${s.catches}条 · ${s.cph > 0 ? `${formatOne(s.cph)}条/时` : '不足30秒'}${s.appVersion ? ` · v${s.appVersion}` : ''}`}
                        className="group flex h-full flex-col items-center justify-end gap-0.5"
                      >
                        <span
                          className={clsx(
                            'inline-flex items-center gap-0.5 text-[8.5px] font-bold leading-none tabular-nums',
                            isA
                              ? isLight
                                ? 'text-sky-700'
                                : 'text-sky-300'
                              : isB
                                ? isLight
                                  ? 'text-violet-700'
                                  : 'text-violet-300'
                                : isLight
                                  ? 'text-slate-600'
                                  : 'text-slate-300',
                          )}
                        >
                          {s.isBestCph && <Crown className="pointer-events-none h-2.5 w-2.5 text-amber-400 drop-shadow" />}
                          {s.cph > 0 ? Math.round(s.cph) : '—'}
                        </span>

                        <div className="relative flex h-[54px] shrink-0 w-full items-end justify-center">
                          <div
                            style={{ height: `${pct}%` }}
                            className={clsx(
                              'w-full max-w-[30px] rounded-t-[6px] transition-all duration-200',
                              isA
                                ? 'bg-gradient-to-t from-sky-500 to-cyan-300 ring-1 ring-sky-300'
                                : isB
                                  ? 'bg-gradient-to-t from-violet-500 to-fuchsia-400 ring-1 ring-violet-300'
                                  : aboveAvg
                                    ? 'bg-emerald-400/75 group-hover:bg-emerald-400'
                                    : isLight
                                      ? 'bg-slate-400/60 group-hover:bg-slate-500/75'
                                      : 'bg-slate-400/45 group-hover:bg-slate-300/65',
                            )}
                          />
                          {avgCph > 0 && (
                            <div
                              className="pointer-events-none absolute -inset-x-[3px] border-t border-dashed border-amber-400/70"
                              style={{ bottom: `${(avgCph / maxBarCph) * 100}%` }}
                            />
                          )}
                        </div>

                        <span
                          className={clsx(
                            'w-full truncate text-center text-[8px] font-semibold leading-none tabular-nums',
                            isA
                              ? isLight
                                ? 'text-sky-700 font-bold'
                                : 'text-sky-300 font-bold'
                              : isB
                                ? isLight
                                  ? 'text-violet-700 font-bold'
                                  : 'text-violet-300 font-bold'
                                : isLight
                                  ? 'text-slate-500'
                                  : 'text-slate-400',
                          )}
                        >
                          {isA ? 'A本次' : isB ? 'B对比' : s.timeShort}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* 下半区：A vs B 强对比双条面板 */}
            {pair ? (
              <div className={clsx('rounded-[15px] border px-2.5 py-2 space-y-2', cardBg)}>
                <div className="flex items-center justify-between gap-1.5 text-[9.5px]">
                  <div className="flex items-center gap-1 min-w-0">
                    <span className="rounded bg-sky-500/20 px-1 py-[0.5px] font-bold text-sky-400 shrink-0">
                      A
                    </span>
                    <span className="truncate font-semibold tabular-nums">
                      {pair.sessionA.compactLabel}
                    </span>
                    {pair.sessionA.appVersion && (
                      <span
                        className={clsx(
                          'rounded px-1 py-[0.5px] text-[8.5px] font-semibold shrink-0',
                          isLight ? 'bg-sky-500/12 text-sky-700' : 'bg-sky-400/18 text-sky-200',
                        )}
                      >
                        {formatAppVersionTag(pair.sessionA.appVersion)}
                      </span>
                    )}
                    <span className="opacity-50 font-bold">vs</span>
                    <span className="rounded bg-violet-500/20 px-1 py-[0.5px] font-bold text-violet-400 shrink-0">
                      B
                    </span>
                    <span className="truncate font-semibold tabular-nums">
                      {pair.sessionB.compactLabel}
                    </span>
                    {pair.sessionB.appVersion && (
                      <span
                        className={clsx(
                          'rounded px-1 py-[0.5px] text-[8.5px] font-semibold shrink-0',
                          isLight
                            ? 'bg-violet-500/12 text-violet-700'
                            : 'bg-violet-400/18 text-violet-200',
                        )}
                      >
                        {formatAppVersionTag(pair.sessionB.appVersion)}
                      </span>
                    )}
                  </div>

                  {bestOther && bestOther.id !== sessionB?.id && (
                    <button
                      type="button"
                      data-no-drag="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        onInteract();
                        setSelectedBId(bestOther.id);
                      }}
                      className={clsx(
                        'shrink-0 rounded-full border px-1.5 py-[0.5px] text-[8.5px] font-bold transition-colors',
                        isLight
                          ? 'border-amber-500/45 bg-amber-400/15 text-amber-700 hover:bg-amber-400/25'
                          : 'border-amber-400/45 bg-amber-400/18 text-amber-300 hover:bg-amber-400/28',
                      )}
                    >
                      对比最佳
                    </button>
                  )}
                </div>

                <div className="space-y-1.5">
                  {pair.metrics.slice(0, 4).map((m) => (
                    <div key={m.key} className="grid grid-cols-[44px_1fr_52px] items-center gap-2 text-[9.5px]">
                      <span className={clsx('font-semibold', isLight ? 'text-slate-600' : 'text-slate-300')}>
                        {metricLabel(m.key)}
                      </span>

                      <div className="space-y-[3px]">
                        <div className="flex items-center gap-1.5">
                          <div className="h-[5px] flex-1 overflow-hidden rounded-full bg-slate-500/20">
                            <div
                              style={{ width: `${m.barPctA}%` }}
                              className="h-full rounded-full bg-gradient-to-r from-sky-400 to-cyan-300"
                            />
                          </div>
                          <span
                            className={clsx(
                              'w-[54px] text-right font-bold tabular-nums',
                              m.better === 'a'
                                ? isLight
                                  ? 'text-sky-700'
                                  : 'text-sky-300'
                                : isLight
                                  ? 'text-slate-700'
                                  : 'text-slate-200',
                            )}
                          >
                            {formatMetricValue(m, m.valueA)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <div className="h-[5px] flex-1 overflow-hidden rounded-full bg-slate-500/20">
                            <div
                              style={{ width: `${m.barPctB}%` }}
                              className="h-full rounded-full bg-gradient-to-r from-violet-400 to-fuchsia-400"
                            />
                          </div>
                          <span
                            className={clsx(
                              'w-[54px] text-right font-semibold tabular-nums',
                              m.better === 'b'
                                ? isLight
                                  ? 'text-violet-700'
                                  : 'text-violet-300'
                                : isLight
                                  ? 'text-slate-500'
                                  : 'text-slate-400',
                            )}
                          >
                            {formatMetricValue(m, m.valueB)}
                          </span>
                        </div>
                      </div>

                      <div className="flex justify-end">
                        <DeltaPill
                          value={
                            m.key === 'catchRatePct' || m.key === 'failRatePct'
                              ? m.delta
                              : m.deltaPct
                          }
                          unit={
                            m.key === 'catchRatePct' || m.key === 'failRatePct' ? 'pt' : '%'
                          }
                          invert={m.lowerIsBetter}
                          isLight={isLight}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div
                className={clsx(
                  'rounded-[15px] border px-3 py-3 text-center text-[10.5px]',
                  cardBg,
                  isLight ? 'text-slate-500' : 'text-slate-400',
                )}
              >
                当前仅 1 场记录，完成第 2 场自动钓鱼后即可进行 A vs B 强对比
              </div>
            )}
          </>
        )
      ) : versionRows.length === 0 ? (
        <div
          className={clsx(
            'rounded-[15px] border px-3 py-8 text-center text-[11px]',
            cardBg,
            isLight ? 'text-slate-500' : 'text-slate-400',
          )}
        >
          暂无可按版本统计的钓鱼记录
        </div>
      ) : (
        /* 版本对比视图：严格限高滚动，清晰展示各版本平均效率 + 环比增幅 + 失败率变化 */
        <div className={clsx('rounded-[15px] border p-2 space-y-2', cardBg)}>
          {versionRows.length >= 2 && (
            <div
              className={clsx(
                'flex items-center justify-between gap-2 rounded-[10px] border px-2 py-1 text-[9.5px]',
                isLight
                  ? 'border-sky-400/30 bg-sky-500/10 text-slate-700'
                  : 'border-sky-400/25 bg-sky-400/12 text-slate-200',
              )}
            >
              <span className="truncate font-semibold">
                {versionRows[0].appVersion ? formatAppVersionTag(versionRows[0].appVersion) : '历史版本'}{' '}
                对比{' '}
                {versionRows[1].appVersion ? formatAppVersionTag(versionRows[1].appVersion) : '历史未标记'}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <span className="opacity-70">效率</span>
                <DeltaPill value={versionRows[0].deltaCphPctVsPrev} isLight={isLight} />
                <span className="opacity-70 ml-0.5">失败率</span>
                <DeltaPill
                  value={versionRows[0].deltaFailRatePtsVsPrev}
                  unit="pt"
                  invert
                  isLight={isLight}
                />
              </div>
            </div>
          )}

          <div
            data-no-drag="true"
            onWheel={onInteract}
            className="max-h-[222px] space-y-1.5 overflow-y-auto pr-0.5"
          >
            {versionRows.map((row, idx) => {
              const barWidth =
                row.avgCph > 0 ? Math.max(10, Math.round((row.avgCph / maxVerCph) * 100)) : 4;
              const label =
                row.versionKey === LEGACY_VERSION_KEY
                  ? '历史未标记版本'
                  : formatAppVersionTag(row.appVersion);
              return (
                <div
                  key={row.versionKey}
                  className={clsx(
                    'rounded-[11px] border px-2.5 py-1.5 space-y-1',
                    idx === 0
                      ? isLight
                        ? 'border-sky-400/45 bg-sky-500/8'
                        : 'border-sky-400/35 bg-sky-400/10'
                      : isLight
                        ? 'border-slate-300/60 bg-white/60'
                        : 'border-white/10 bg-white/[0.04]',
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={clsx(
                          'truncate font-bold',
                          idx === 0
                            ? isLight
                              ? 'text-sky-700'
                              : 'text-sky-200'
                            : isLight
                              ? 'text-slate-800'
                              : 'text-slate-100',
                        )}
                      >
                        {label}
                      </span>
                      {row.isBestCph && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-400/20 px-1.5 py-[0.5px] text-[8.5px] font-bold text-amber-400">
                          <Crown className="h-2.5 w-2.5" />
                          最高效
                        </span>
                      )}
                      <span className="shrink-0 text-[9px] opacity-65 tabular-nums">
                        {row.sessionCount}场 · {row.totalCatches}条 · {formatCompactDur(row.totalDurationSecs)}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                      <span
                        className={clsx(
                          'text-[11px] font-extrabold',
                          isLight ? 'text-emerald-700' : 'text-emerald-300',
                        )}
                      >
                        {row.avgCph > 0 ? `${formatOne(row.avgCph)}/时` : '—'}
                      </span>
                      {row.deltaCphPctVsPrev !== null && (
                        <DeltaPill value={row.deltaCphPctVsPrev} isLight={isLight} />
                      )}
                    </div>
                  </div>

                  {/* 直观效率对比进度条 */}
                  <div className="h-[6px] w-full overflow-hidden rounded-full bg-slate-500/20">
                    <div
                      style={{ width: `${barWidth}%` }}
                      className={clsx(
                        'h-full rounded-full transition-[width] duration-300',
                        row.isBestCph
                          ? 'bg-gradient-to-r from-amber-400 via-emerald-400 to-cyan-300'
                          : idx === 0
                            ? 'bg-gradient-to-r from-sky-400 to-emerald-400'
                            : 'bg-gradient-to-r from-violet-400/80 to-sky-400/75',
                      )}
                    />
                  </div>

                  <div
                    className={clsx(
                      'flex flex-wrap items-center justify-between gap-2 text-[9px] tabular-nums',
                      isLight ? 'text-slate-600' : 'text-slate-300/80',
                    )}
                  >
                    <span>
                      上鱼率 <strong>{formatOne(row.catchRatePct)}%</strong>
                      {row.deltaCatchRatePtsVsPrev !== null && (
                        <span
                          className={clsx(
                            'ml-1 font-bold',
                            row.deltaCatchRatePtsVsPrev >= 0 ? 'text-emerald-400' : 'text-rose-400',
                          )}
                        >
                          ({row.deltaCatchRatePtsVsPrev > 0 ? '+' : ''}
                          {formatOne(row.deltaCatchRatePtsVsPrev)}pp)
                        </span>
                      )}
                    </span>
                    <span>
                      失败率 <strong>{formatOne(row.failRatePct)}%</strong>
                      {row.deltaFailRatePtsVsPrev !== null && (
                        <span
                          className={clsx(
                            'ml-1 font-bold',
                            row.deltaFailRatePtsVsPrev <= 0 ? 'text-emerald-400' : 'text-rose-400',
                          )}
                        >
                          ({row.deltaFailRatePtsVsPrev > 0 ? '+' : ''}
                          {formatOne(row.deltaFailRatePtsVsPrev)}pp)
                        </span>
                      )}
                    </span>
                    <span>
                      时均{' '}
                      <strong className={isLight ? 'text-amber-700' : 'text-amber-300'}>
                        {row.avgRevenuePerHour > 0 ? `≈${formatNumber(row.avgRevenuePerHour)}` : '—'}
                      </strong>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {versionRows.length === 1 && (
            <div
              className={clsx(
                'text-center text-[9.5px]',
                isLight ? 'text-slate-500' : 'text-slate-400',
              )}
            >
              升级至新版本并钓鱼后，将自动展示跨版本效率与失败率对比
            </div>
          )}
        </div>
      )}
    </div>
  );
});
