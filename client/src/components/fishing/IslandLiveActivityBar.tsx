import { useId, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { Fish, Sparkles } from 'lucide-react';
import clsx from 'clsx';

import type { IslandLiveActivityView } from '@/utils/fishingIslandTelemetry';

export type ResolvedGlassTheme = 'dark' | 'light' | 'aurora';

export interface IslandRareToastInfo {
  name: string;
  rarity: 'gold' | 'purple' | 'normal';
  radiant: boolean;
  rev: number | null;
}

export function IslandDotOrb({
  headerRef,
  live,
  resolvedTheme,
  alpha,
  onMouseEnter,
  onMouseLeave,
  onPointerDown,
}: {
  headerRef: RefObject<HTMLDivElement | null>;
  live: IslandLiveActivityView;
  resolvedTheme: ResolvedGlassTheme;
  alpha: number;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  const baseGradId = useId();
  const sheenGradId = useId();
  const glowGradId = useId();
  const isLight = resolvedTheme === 'light';
  const progressRadius = 17.5;
  const circumference = 2 * Math.PI * progressRadius;
  const dashOffset = circumference * (1 - Math.max(0.08, Math.min(1, live.progressPct / 100)));

  const orbFillStart =
    resolvedTheme === 'light'
      ? `rgba(247, 250, 255, ${alpha.toFixed(2)})`
      : resolvedTheme === 'aurora'
        ? `rgba(28, 30, 68, ${alpha.toFixed(2)})`
        : `rgba(20, 29, 46, ${alpha.toFixed(2)})`;
  const orbFillEnd =
    resolvedTheme === 'light'
      ? `rgba(226, 236, 250, ${alpha.toFixed(2)})`
      : resolvedTheme === 'aurora'
        ? `rgba(12, 34, 54, ${alpha.toFixed(2)})`
        : `rgba(10, 16, 28, ${alpha.toFixed(2)})`;
  const orbStroke = live.danger
    ? 'rgba(251, 113, 133, 0.88)'
    : isLight
      ? 'rgba(255, 255, 255, 0.92)'
      : 'rgba(255, 255, 255, 0.28)';

  return (
    <div
      ref={headerRef}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onPointerDown={onPointerDown}
      title="悬停自动展示灵动岛 · 点击展开 · 按住拖动"
      className="pointer-events-auto relative flex h-[44px] w-[44px] shrink-0 cursor-pointer items-center justify-center"
    >
      <svg
        width="44"
        height="44"
        viewBox="0 0 44 44"
        className="block h-[44px] w-[44px]"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={baseGradId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor={orbFillStart} />
            <stop offset="100%" stopColor={orbFillEnd} />
          </linearGradient>
          <radialGradient id={sheenGradId} cx="32%" cy="24%" r="65%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity={isLight ? '0.62' : '0.26'} />
            <stop offset="55%" stopColor="#ffffff" stopOpacity="0.03" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
          </radialGradient>
          <radialGradient id={glowGradId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={live.accentHex} stopOpacity="0.34" />
            <stop offset="100%" stopColor={live.accentHex} stopOpacity="0" />
          </radialGradient>
        </defs>

        <circle cx="22" cy="22" r="21" fill={`url(#${baseGradId})`} />
        <circle cx="22" cy="22" r="21" fill={`url(#${sheenGradId})`} />
        <circle cx="22" cy="22" r="13" fill={`url(#${glowGradId})`} />
        <circle cx="22" cy="22" r="20.75" fill="none" stroke={orbStroke} strokeWidth="1.2" />
        <circle
          cx="22"
          cy="22"
          r={progressRadius}
          fill="none"
          stroke={isLight ? 'rgba(15,23,42,0.12)' : 'rgba(255,255,255,0.14)'}
          strokeWidth="2"
        />
        <circle
          cx="22"
          cy="22"
          r={progressRadius}
          fill="none"
          stroke={live.accentHex}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 22 22)"
          className="transition-[stroke-dashoffset,stroke] duration-300"
        />
      </svg>

      <div
        className={clsx(
          'pointer-events-none absolute inset-0 flex items-center justify-center',
          live.danger && 'animate-pulse',
        )}
        style={{ color: live.accentHex }}
      >
        <Fish className="h-[15px] w-[15px]" strokeWidth={2.2} />
      </div>
    </div>
  );
}

export function IslandRareCatchToast({
  headerRef,
  toastInfo,
  isLight,
  onPointerDown,
}: {
  headerRef: RefObject<HTMLDivElement | null>;
  toastInfo: IslandRareToastInfo;
  isLight: boolean;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      ref={headerRef}
      onPointerDown={onPointerDown}
      className="flex h-full w-full cursor-pointer items-center justify-between gap-2 text-[12px] font-bold"
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <Sparkles
          className={clsx(
            'h-3.5 w-3.5 shrink-0',
            toastInfo.radiant
              ? 'text-fuchsia-400'
              : toastInfo.rarity === 'gold'
                ? 'text-amber-400'
                : 'text-purple-400',
          )}
        />
        <span className="truncate">
          钓获{' '}
          {toastInfo.radiant && (
            <span className="mr-1 rounded bg-fuchsia-500/25 px-1 py-0.5 text-[9.5px] text-fuchsia-200">
              焕彩
            </span>
          )}
          <span
            className={
              toastInfo.radiant
                ? isLight
                  ? 'text-fuchsia-700'
                  : 'text-fuchsia-200'
                : toastInfo.rarity === 'gold'
                  ? isLight
                    ? 'text-amber-600'
                    : 'text-amber-300'
                  : isLight
                    ? 'text-purple-600'
                    : 'text-purple-300'
            }
          >
            {toastInfo.name}
          </span>
        </span>
      </div>
      {toastInfo.rev !== null && (
        <span
          className={clsx(
            'shrink-0 text-[11px] tabular-nums',
            isLight ? 'text-amber-700' : 'text-amber-300',
          )}
        >
          +≈{toastInfo.rev.toLocaleString('zh-CN')}
        </span>
      )}
    </div>
  );
}

export function IslandLiveActivityBar({
  live,
  isLight,
}: {
  live: IslandLiveActivityView;
  isLight: boolean;
}) {
  return (
    <div
      className={clsx(
        'relative flex items-center justify-between gap-2 overflow-hidden rounded-[13px] border px-2.5 py-1.5 transition-colors',
        live.danger
          ? 'border-rose-400/60 bg-rose-500/18'
          : isLight
            ? 'border-slate-400/25 bg-white/55'
            : 'border-white/12 bg-white/[0.06]',
      )}
    >
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-[1px] text-[10px] font-bold"
          style={{
            backgroundColor: `${live.accentHex}24`,
            borderColor: `${live.accentHex}55`,
            color: isLight && !live.danger ? '#0f172a' : live.accentHex,
          }}
        >
          <span
            className={clsx('h-1.5 w-1.5 rounded-full', live.active && 'animate-pulse')}
            style={{ backgroundColor: live.accentHex }}
          />
          {live.badge}
        </span>
        <span
          className={clsx(
            'truncate text-[10.5px] font-medium tabular-nums',
            isLight ? 'text-slate-700' : 'text-slate-200/90',
          )}
        >
          {live.detail}
        </span>
      </div>

      <span
        className={clsx(
          'shrink-0 text-[10px] font-semibold tabular-nums',
          isLight ? 'text-slate-500' : 'text-slate-400',
        )}
      >
        {live.meta}
      </span>

      {live.progressPct > 0 && (
        <div
          className="pointer-events-none absolute bottom-0 left-0 h-[2px] transition-[width] duration-300"
          style={{
            width: `${live.progressPct}%`,
            backgroundColor: live.accentHex,
          }}
        />
      )}
    </div>
  );
}
