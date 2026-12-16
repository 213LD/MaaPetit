import { memo, useId, useMemo, useState } from 'react';
import { Fish, TrendingUp } from 'lucide-react';
import clsx from 'clsx';

import type { OverlayHourSlot } from '@/utils/fishingOverlayStats';

interface ChartSeriesVisibility {
  actual: boolean;
  est: boolean;
  catches: boolean;
  fails: boolean;
}

export interface IslandTrendChartProps {
  slots: OverlayHourSlot[];
  isLight: boolean;
  onInteract: () => void;
}

function safeNonNegative(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatOneDecimal(n: number): string {
  return Number.isFinite(n) ? n.toFixed(1) : '0.0';
}

function buildSmoothPath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const mx = ((p0.x + p1.x) / 2).toFixed(1);
    d += ` C ${mx} ${p0.y.toFixed(1)}, ${mx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

export const IslandTrendChart = memo(function IslandTrendChart({
  slots,
  isLight,
  onInteract,
}: IslandTrendChartProps) {
  const gradientId = useId();
  const [visible, setVisible] = useState<ChartSeriesVisibility>({
    actual: true,
    est: true,
    catches: true,
    fails: true,
  });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const points = useMemo(() => slots.slice(-10), [slots]);

  const W = 416;
  const H = 120;
  const padL = 28;
  const padR = 26;
  const padT = 16;
  const padB = 18;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const { maxRate, maxCount, coords } = useMemo(() => {
    const ratePeak = points.reduce(
      (m, s) => Math.max(m, safeNonNegative(s.cph), safeNonNegative(s.estimatedCph)),
      10,
    );
    const countPeak = points.reduce(
      (m, s) => Math.max(m, safeNonNegative(s.catches), safeNonNegative(s.failures)),
      6,
    );
    const mRate = Math.max(10, Math.ceil((ratePeak * 1.15) / 10) * 10);
    const mCount = Math.max(5, Math.ceil((countPeak * 1.18) / 5) * 5);
    const stepX = points.length > 1 ? plotW / (points.length - 1) : 0;
    const list = points.map((pt, idx) => {
      const x = points.length === 1 ? padL + plotW / 2 : padL + idx * stepX;
      return {
        x,
        yActual: padT + plotH - (Math.min(safeNonNegative(pt.cph), mRate) / mRate) * plotH,
        yEst: padT + plotH - (Math.min(safeNonNegative(pt.estimatedCph), mRate) / mRate) * plotH,
        yCatches: padT + plotH - (Math.min(safeNonNegative(pt.catches), mCount) / mCount) * plotH,
        yFails: padT + plotH - (Math.min(safeNonNegative(pt.failures), mCount) / mCount) * plotH,
      };
    });
    return { maxRate: mRate, maxCount: mCount, coords: list };
  }, [points, plotW, plotH]);

  const actualPath = useMemo(
    () => buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.yActual }))),
    [coords],
  );
  const estPath = useMemo(
    () => buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.yEst }))),
    [coords],
  );
  const catchesPath = useMemo(
    () => buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.yCatches }))),
    [coords],
  );
  const failsPath = useMemo(
    () => buildSmoothPath(coords.map((c) => ({ x: c.x, y: c.yFails }))),
    [coords],
  );

  const areaPath = useMemo(() => {
    if (coords.length < 2 || !actualPath) return '';
    const base = padT + plotH;
    return `${actualPath} L ${coords[coords.length - 1].x.toFixed(1)} ${base} L ${coords[0].x.toFixed(1)} ${base} Z`;
  }, [coords, actualPath, plotH]);

  const toggleSeries = (key: keyof ChartSeriesVisibility) => {
    onInteract();
    setVisible((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const gridStroke = isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(255, 255, 255, 0.1)';
  const labelFill = isLight ? '#64748b' : 'rgba(203, 213, 225, 0.72)';
  const hovered = hoverIdx !== null ? points[hoverIdx] : null;
  const hitWidth = points.length > 1 ? plotW / (points.length - 1) : plotW;
  const tooltipOnLeft = hoverIdx !== null && points.length > 1 && hoverIdx >= points.length / 2;

  return (
    <div
      className={clsx(
        'rounded-[15px] border px-2.5 pt-2 pb-1.5',
        isLight
          ? 'border-slate-400/25 bg-white/55'
          : 'border-white/12 bg-white/[0.055]',
      )}
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <div
          className={clsx(
            'inline-flex items-center gap-1 text-[10.5px] font-semibold',
            isLight ? 'text-slate-700' : 'text-slate-200/90',
          )}
        >
          <TrendingUp className="h-3 w-3 text-sky-400" />
          <span>时段实时走势</span>
        </div>
        <div className="flex items-center gap-1">
          {(
            [
              { key: 'actual', label: '实际效率', color: '#34d399' },
              { key: 'est', label: '预估效率', color: '#38bdf8' },
              { key: 'catches', label: '钓鱼数', color: '#fbbf24' },
              { key: 'fails', label: '失败数', color: '#fb7185' },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              data-no-drag="true"
              onClick={(e) => {
                e.stopPropagation();
                toggleSeries(item.key);
              }}
              className={clsx(
                'inline-flex items-center gap-1 rounded-full border px-1.5 py-[1px] text-[9.5px] font-semibold transition-opacity',
                isLight
                  ? 'border-slate-300/70 text-slate-700 hover:bg-white/70'
                  : 'border-white/12 text-slate-200 hover:bg-white/10',
                !visible[item.key] && 'opacity-35 line-through',
              )}
            >
              <span
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{ backgroundColor: item.color }}
              />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      </div>

      {points.length === 0 ? (
        <div
          className={clsx(
            'flex h-[96px] flex-col items-center justify-center gap-1 text-[11px]',
            isLight ? 'text-slate-500' : 'text-slate-400',
          )}
        >
          <Fish className="h-4 w-4 opacity-50" />
          <span>开始挂机钓鱼后，自动绘制逐小时效率与渔获走势曲线</span>
        </div>
      ) : (
        <div
          className="relative h-[120px] w-full"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="h-full w-full overflow-visible"
            role="img"
            aria-label="钓鱼实时折线图"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#34d399" stopOpacity="0.28" />
                <stop offset="100%" stopColor="#34d399" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {/* 双轴单位微标 */}
            <text x={padL - 5} y={9} textAnchor="end" fill={labelFill} fontSize="8">
              条/时
            </text>
            <text x={W - padR + 5} y={9} textAnchor="start" fill={labelFill} fontSize="8">
              条/次
            </text>

            {[0, 0.5, 1].map((ratio) => {
              const y = padT + plotH * (1 - ratio);
              return (
                <g key={ratio}>
                  <line
                    x1={padL}
                    x2={W - padR}
                    y1={y}
                    y2={y}
                    stroke={gridStroke}
                    strokeDasharray={ratio === 0 ? undefined : '3 3'}
                    strokeWidth="1"
                  />
                  <text
                    x={padL - 5}
                    y={y + 3}
                    textAnchor="end"
                    fill={labelFill}
                    fontSize="8.5"
                    className="tabular-nums"
                  >
                    {Math.round(maxRate * ratio)}
                  </text>
                  <text
                    x={W - padR + 5}
                    y={y + 3}
                    textAnchor="start"
                    fill={labelFill}
                    fontSize="8.5"
                    className="tabular-nums"
                  >
                    {Math.round(maxCount * ratio)}
                  </text>
                </g>
              );
            })}

            {visible.actual && areaPath && <path d={areaPath} fill={`url(#${gradientId})`} />}
            {visible.actual && actualPath && (
              <path
                d={actualPath}
                fill="none"
                stroke="#34d399"
                strokeWidth="2.1"
                strokeLinecap="round"
              />
            )}
            {visible.est && estPath && (
              <path
                d={estPath}
                fill="none"
                stroke="#38bdf8"
                strokeWidth="1.7"
                strokeDasharray="4 3"
                strokeLinecap="round"
              />
            )}
            {visible.catches && catchesPath && (
              <path
                d={catchesPath}
                fill="none"
                stroke="#fbbf24"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
            )}
            {visible.fails && failsPath && (
              <path
                d={failsPath}
                fill="none"
                stroke="#fb7185"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            )}

            {coords.map((c, idx) => (
              <g key={points[idx].hourKey}>
                {points.length === 1 && visible.actual && (
                  <circle cx={c.x} cy={c.yActual} r="6.5" fill="#34d399" fillOpacity="0.2" />
                )}
                {visible.actual && (
                  <circle
                    cx={c.x}
                    cy={c.yActual}
                    r={hoverIdx === idx || points.length === 1 ? 3.5 : 2.3}
                    fill="#34d399"
                  />
                )}
                {visible.est && (
                  <circle
                    cx={c.x}
                    cy={c.yEst}
                    r={hoverIdx === idx || points.length === 1 ? 3.2 : 2}
                    fill="#38bdf8"
                  />
                )}
                {visible.catches && (
                  <circle
                    cx={c.x}
                    cy={c.yCatches}
                    r={hoverIdx === idx || points.length === 1 ? 3.2 : 2}
                    fill="#fbbf24"
                  />
                )}
                {visible.fails && points[idx].failures > 0 && (
                  <circle
                    cx={c.x}
                    cy={c.yFails}
                    r={hoverIdx === idx || points.length === 1 ? 3.2 : 2.1}
                    fill="#fb7185"
                  />
                )}
              </g>
            ))}

            {hoverIdx !== null && coords[hoverIdx] && (
              <line
                x1={coords[hoverIdx].x}
                x2={coords[hoverIdx].x}
                y1={padT}
                y2={padT + plotH}
                stroke="rgba(56, 189, 248, 0.58)"
                strokeDasharray="2 2"
                strokeWidth="1.1"
              />
            )}

            {points.map((pt, idx) => {
              const rawLeft = coords[idx].x - hitWidth / 2;
              const rawRight = coords[idx].x + hitWidth / 2;
              const clippedLeft = Math.max(padL, rawLeft);
              const clippedRight = Math.min(W - padR, rawRight);
              const clippedWidth = Math.max(1, clippedRight - clippedLeft);
              return (
                <g key={`x-${pt.hourKey}`}>
                  <text
                    x={coords[idx].x}
                    y={H - 3}
                    textAnchor="middle"
                    fill={pt.isCurrent ? '#38bdf8' : labelFill}
                    fontWeight={pt.isCurrent ? '700' : '500'}
                    fontSize="8.5"
                    className="tabular-nums"
                  >
                    {pt.hourKey}时
                  </text>
                  <rect
                    x={clippedLeft}
                    y={padT}
                    width={clippedWidth}
                    height={plotH}
                    fill="transparent"
                    className="cursor-crosshair"
                    onMouseEnter={() => {
                      onInteract();
                      setHoverIdx(idx);
                    }}
                  />
                </g>
              );
            })}
          </svg>

          {hovered && (
            <div
              className={clsx(
                'pointer-events-none absolute top-1 z-10 rounded-[10px] border border-white/15 bg-slate-950/92 px-2 py-1 text-[9.5px] leading-[1.45] text-slate-100 tabular-nums',
                tooltipOnLeft ? 'left-1' : 'right-1',
              )}
            >
              <div className="font-bold text-slate-200">{hovered.rangeLabel}</div>
              <div>
                <span className="text-emerald-300">● 实际</span> {formatOneDecimal(hovered.cph)}/时 ·{' '}
                <span className="text-sky-300">预估</span> {formatOneDecimal(hovered.estimatedCph)}/时
              </div>
              <div>
                <span className="text-amber-300">● 钓鱼</span> {hovered.catches}条 ·{' '}
                <span className="text-rose-300">失败</span> {hovered.failures}次
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
