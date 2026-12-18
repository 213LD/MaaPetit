import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  CircleDot,
  Fish,
  GitCompareArrows,
  Layers,
  Lock,
  TrendingUp,
  Unlock,
} from 'lucide-react';
import clsx from 'clsx';

import type { FishingStatsResponse } from '@/components/FishingReportPanel';
import { IslandComparisonDrawer } from '@/components/fishing/IslandComparisonDrawer';
import {
  IslandDotOrb,
  IslandLiveActivityBar,
  IslandRareCatchToast,
  type IslandRareToastInfo,
  type ResolvedGlassTheme,
} from '@/components/fishing/IslandLiveActivityBar';
import { IslandSpeciesDrawer } from '@/components/fishing/IslandSpeciesDrawer';
import { IslandTrendChart } from '@/components/fishing/IslandTrendChart';
import { NumberRoller } from '@/components/fishing/NumberRoller';
import type { DebugTelemetryState } from '@/utils/debugOverlayModel';
import { formatAppVersionTag } from '@/utils/fishingComparison';
import {
  buildIslandLiveActivity,
  isSameIslandLiveActivity,
  type IslandLiveActivityView,
} from '@/utils/fishingIslandTelemetry';
import type {
  FishingOverlayDataScope,
  FishingOverlayViewModel,
} from '@/utils/fishingOverlayStats';
import type { FishingIslandCollapseMode, FishingIslandTheme } from '@/types/config';
import { isTauri } from '@/utils/paths';

export type IslandVisualState = 'dot' | 'pill' | 'expanded' | 'toast';
export type IslandDrawerTab = 'realtime' | 'sessions' | 'versions';

export interface FishingDynamicIslandProps {
  rootRef: RefObject<HTMLDivElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  fitTransformStyle?: CSSProperties;
  vm: FishingOverlayViewModel;
  stats: FishingStatsResponse | null;
  dataScope: FishingOverlayDataScope;
  onDataScopeChange: (next: FishingOverlayDataScope) => void;
  visible?: boolean;
  hasStats?: boolean;
  position: string;
  opacity: number;
  fishingActive: boolean;
  preview: boolean;
  clickThroughLocked: boolean;
  islandTheme: FishingIslandTheme;
  appTheme?: string | null;
  collapseMode: FishingIslandCollapseMode;
  autoCollapseSec: number;
  autoExpandOnFishing: boolean;
  rareCatchToast: boolean;
  onToggleLock: () => void;
  onStartDrag: () => Promise<void> | void;
  onFocusGame: () => void;
  onVisualStateChange?: (next: IslandVisualState) => void;
  onDrawerTabChange?: (next: IslandDrawerTab) => void;
}

function resolveGlassTheme(
  islandTheme: FishingIslandTheme,
  appTheme?: string | null,
): ResolvedGlassTheme {
  if (islandTheme === 'light' || islandTheme === 'dark' || islandTheme === 'aurora') {
    return islandTheme;
  }
  if (appTheme === 'light') return 'light';
  if (appTheme === 'dark') return 'dark';
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

function formatNumber(n: number): string {
  return n.toLocaleString('zh-CN');
}

function formatOneDecimal(n: number): string {
  return Number.isFinite(n) ? n.toFixed(1) : '0.0';
}

export function FishingDynamicIsland({
  rootRef,
  headerRef,
  fitTransformStyle,
  vm,
  stats,
  dataScope,
  onDataScopeChange,
  visible = true,
  hasStats = true,
  position,
  opacity,
  fishingActive,
  preview,
  clickThroughLocked,
  islandTheme,
  appTheme,
  collapseMode,
  autoCollapseSec,
  autoExpandOnFishing,
  rareCatchToast,
  onToggleLock,
  onStartDrag,
  onFocusGame,
  onVisualStateChange,
  onDrawerTabChange,
}: FishingDynamicIslandProps) {
  const telemetryRef = useRef<DebugTelemetryState | null>(null);
  const [live, setLive] = useState<IslandLiveActivityView>(() =>
    buildIslandLiveActivity(null, vm, fishingActive, preview),
  );
  // 默认呈现展开的标准灵动岛胶囊形态（不缩点、不默认点开具体折线图）
  const [visualState, setVisualState] = useState<IslandVisualState>(() =>
    collapseMode === 'hover-only' ? 'dot' : 'pill',
  );
  const [drawerTab, setDrawerTab] = useState<IslandDrawerTab>('realtime');
  const [toastInfo, setToastInfo] = useState<IslandRareToastInfo | null>(null);

  const vmRef = useRef(vm);
  vmRef.current = vm;
  const fishingActiveRef = useRef(fishingActive);
  fishingActiveRef.current = fishingActive;
  const previewRef = useRef(preview);
  previewRef.current = preview;

  const hoveredRef = useRef(false);
  const draggingRef = useRef(false);
  const lastActivityMsRef = useRef<number>(Date.now());
  const prevFishingActiveRef = useRef<boolean>(fishingActive);
  const statsInitializedRef = useRef<boolean>(false);
  const prevCatchSigRef = useRef<string>('');
  const leaveTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);

  const markActivity = useCallback(() => {
    lastActivityMsRef.current = Date.now();
  }, []);

  const syncLiveFromTelemetry = useCallback((nextTelemetry: DebugTelemetryState | null) => {
    telemetryRef.current = nextTelemetry;
    const computed = buildIslandLiveActivity(
      nextTelemetry,
      vmRef.current,
      fishingActiveRef.current,
      previewRef.current,
    );
    setLive((prev) => (isSameIslandLiveActivity(prev, computed) ? prev : computed));
  }, []);

  // `vm` / `fishingActive` / `preview` 变更时刷新派生过程条（已做浅比较去重）
  useEffect(() => {
    const computed = buildIslandLiveActivity(telemetryRef.current, vm, fishingActive, preview);
    setLive((prev) => (isSameIslandLiveActivity(prev, computed) ? prev : computed));
  }, [vm, fishingActive, preview]);

  // 在 effect 中同步视觉形态与抽屉页签到父组件，避免在 setState updater 内同步调用父级 setState
  useEffect(() => {
    onVisualStateChange?.(visualState);
  }, [visualState, onVisualStateChange]);

  useEffect(() => {
    onDrawerTabChange?.(drawerTab);
  }, [drawerTab, onDrawerTabChange]);

  // 订阅与调试浮窗同源的实时遥测事件（高频帧经浅比较去重，且折线图/鱼种抽屉已 memo 隔离）
  useEffect(() => {
    if (!isTauri() || !visible) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void invoke<{ latestState?: DebugTelemetryState | null }>('get_debug_overlay_snapshot')
      .then((snap) => {
        if (!disposed && snap?.latestState) {
          syncLiveFromTelemetry(snap.latestState);
        }
      })
      .catch(() => {});

    void listen<DebugTelemetryState>('debug-overlay-telemetry', (event) => {
      if (!disposed && event.payload) {
        syncLiveFromTelemetry(event.payload);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [visible, syncLiveFromTelemetry]);

  // 收缩模式变化时同步形态
  useEffect(() => {
    if (collapseMode === 'never' && (visualState === 'dot' || visualState === 'toast')) {
      setVisualState('pill');
    } else if (collapseMode === 'hover-only' && visualState === 'pill' && !hoveredRef.current) {
      setVisualState('dot');
    }
    markActivity();
  }, [collapseMode, visualState, markActivity]);

  // 若用户在设置中勾选了「启动自动钓鱼时自动展开全图」，挂机开始时自动展开
  useEffect(() => {
    const wasActive = prevFishingActiveRef.current;
    prevFishingActiveRef.current = fishingActive;
    if (!wasActive && fishingActive && autoExpandOnFishing) {
      markActivity();
      setVisualState('expanded');
    }
  }, [fishingActive, autoExpandOnFishing, markActivity]);

  // 长时间无操作自动收缩为灵动点（仅窗口可见且处于胶囊/展开态时运行定时器，避免隐藏或点态空转）
  useEffect(() => {
    if (!visible || collapseMode !== 'auto-dot' || visualState === 'dot' || visualState === 'toast') {
      return;
    }
    const timeoutMs = Math.max(5, autoCollapseSec) * 1000;
    const timer = window.setInterval(() => {
      if (hoveredRef.current || draggingRef.current) {
        lastActivityMsRef.current = Date.now();
        return;
      }
      if (Date.now() - lastActivityMsRef.current >= timeoutMs) {
        setVisualState('dot');
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [visible, collapseMode, autoCollapseSec, visualState]);

  // 收缩为点时，若钓获金/紫/焕彩稀有鱼，短暂弹出 2.8s 灵动提醒后自动收回
  useEffect(() => {
    if (!hasStats) return;
    const lc = vm.lastCatch;
    const sig = lc ? `${lc.timeLabel}|${lc.name}|${lc.castNo}|${vm.totalCatches}` : '';
    if (!statsInitializedRef.current) {
      statsInitializedRef.current = true;
      prevCatchSigRef.current = sig;
      return;
    }
    if (!sig || sig === prevCatchSigRef.current) return;
    prevCatchSigRef.current = sig;

    if (
      rareCatchToast &&
      visualState === 'dot' &&
      lc &&
      (lc.rarity === 'gold' || lc.rarity === 'purple' || lc.radiant)
    ) {
      const matched = vm.species.find((s) => s.name === lc.name);
      const unitRev =
        matched && matched.estimatedRevenue !== null && matched.count > 0
          ? Math.round(matched.estimatedRevenue / matched.count)
          : null;
      setToastInfo({
        name: lc.name,
        rarity: lc.rarity,
        radiant: lc.radiant,
        rev: unitRev,
      });
      setVisualState('toast');
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => {
        setToastInfo(null);
        setVisualState((cur) => (cur === 'toast' ? 'dot' : cur));
      }, 2800);
    }
  }, [hasStats, vm.lastCatch, vm.totalCatches, vm.species, rareCatchToast, visualState]);

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      pointerCleanupRef.current?.();
      pointerCleanupRef.current = null;
    };
  }, []);

  const resolvedTheme = resolveGlassTheme(islandTheme, appTheme);
  const isLight = resolvedTheme === 'light';
  const alpha = Math.max(0.45, Math.min(0.95, opacity > 1 ? opacity / 100 : opacity));

  // 注意：透明 WebView2 窗口上严禁在根元素使用外阴影（outer box-shadow）或根 backdrop-filter，
  // 否则外阴影会溢入圆角外的矩形透明区域形成黑色暗底与色差。全部高光仅用 inset 内阴影实现！
  const shellSurfaceStyle: CSSProperties = useMemo(() => {
    if (resolvedTheme === 'light') {
      return {
        background: `linear-gradient(155deg, rgba(247, 250, 255, ${alpha.toFixed(2)}), rgba(235, 243, 253, ${(alpha * 0.96).toFixed(2)}))`,
        borderColor: live.danger ? 'rgba(244, 63, 94, 0.78)' : 'rgba(255, 255, 255, 0.86)',
        boxShadow:
          'inset 0 1px 0 rgba(255, 255, 255, 0.95), inset 0 -1px 0 rgba(148, 163, 184, 0.24)',
      };
    }
    if (resolvedTheme === 'aurora') {
      return {
        background: `linear-gradient(145deg, rgba(20, 26, 54, ${alpha.toFixed(2)}), rgba(26, 20, 56, ${(alpha * 0.96).toFixed(2)}), rgba(12, 36, 54, ${alpha.toFixed(2)}))`,
        borderColor: live.danger ? 'rgba(251, 113, 133, 0.78)' : 'rgba(165, 180, 252, 0.34)',
        boxShadow:
          'inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -1px 0 rgba(2, 6, 23, 0.35)',
      };
    }
    return {
      background: `linear-gradient(155deg, rgba(16, 24, 40, ${alpha.toFixed(2)}), rgba(11, 18, 31, ${(alpha * 0.97).toFixed(2)}))`,
      borderColor: live.danger ? 'rgba(251, 113, 133, 0.78)' : 'rgba(255, 255, 255, 0.22)',
      boxShadow:
        'inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -1px 0 rgba(2, 6, 23, 0.42)',
    };
  }, [resolvedTheme, alpha, live.danger]);

  const handleMouseEnter = useCallback(() => {
    hoveredRef.current = true;
    markActivity();
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    if (
      visualState === 'dot' &&
      (collapseMode === 'auto-dot' || collapseMode === 'hover-only')
    ) {
      setVisualState('pill');
    }
  }, [visualState, collapseMode, markActivity]);

  const handleMouseLeave = useCallback(() => {
    hoveredRef.current = false;
    markActivity();
    if (collapseMode === 'hover-only' && visualState === 'pill') {
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = window.setTimeout(() => {
        if (!hoveredRef.current && !draggingRef.current) {
          setVisualState((cur) => (cur === 'pill' ? 'dot' : cur));
        }
      }, 650);
    }
  }, [collapseMode, visualState, markActivity]);

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-no-drag="true"]')) {
        markActivity();
        return;
      }

      pointerCleanupRef.current?.();

      const startX = e.clientX;
      const startY = e.clientY;
      let moved = false;

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (pointerCleanupRef.current === cleanup) {
          pointerCleanupRef.current = null;
        }
      };

      const onMove = (moveEv: PointerEvent) => {
        if (moved) return;
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        if (dx * dx + dy * dy >= 16) {
          moved = true;
          cleanup();
          draggingRef.current = true;
          markActivity();
          void Promise.resolve(onStartDrag()).finally(() => {
            draggingRef.current = false;
            markActivity();
          });
        }
      };

      const onUp = () => {
        cleanup();
        if (!moved && !draggingRef.current) {
          markActivity();
          if (visualState === 'dot' || visualState === 'toast') {
            setVisualState('pill');
          } else if (visualState === 'pill') {
            setVisualState('expanded');
          } else {
            setVisualState('pill');
          }
          onFocusGame();
        }
      };

      pointerCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [visualState, markActivity, onStartDrag, onFocusGame],
  );

  const actualEfficiency =
    dataScope === 'session'
      ? vm.primaryModeCph
      : (vm.prevHour?.cph ?? vm.primaryModeCph);
  const estEfficiency = vm.curHour?.cph ?? vm.primaryModeCph;
  const activeSession = vm.activeSession ?? null;
  const versionBadgeText = dataScope === 'session' && activeSession?.appVersion
    ? formatAppVersionTag(activeSession.appVersion)
    : '';
  const deltaVsAvg = dataScope === 'session' ? (activeSession?.deltaVsAvgPct ?? null) : null;

  // 缩点态（dot）使用 160×44px 透明包装以避开 Windows 最小窗口宽度（SM_CXMINTRACK）强行拉伸，
  // 并根据停靠方位精准左/中/右对齐 44×44px 正圆灵动点。
  const isDot = visualState === 'dot';
  const isToast = visualState === 'toast' && Boolean(toastInfo);
  const isExpanded = visualState === 'expanded';
  const dotAlignClass =
    position === 'top-left' || position === 'bottom-left'
      ? 'justify-start'
      : position === 'top-right' || position === 'bottom-right'
        ? 'justify-end'
        : 'justify-center';

  // 始终复用同一个 rootRef DOM 节点，且不在 rootRef 上做 CSS width 过渡动画：
  // 确保切换状态首帧 getBoundingClientRect() 即为准确终态宽度，杜绝右侧截断！
  const rootBoxStyle: CSSProperties = isDot
    ? {
        width: '160px',
        height: '44px',
        background: 'transparent',
        ...fitTransformStyle,
      }
    : isToast
      ? {
          width: '296px',
          height: '42px',
          ...shellSurfaceStyle,
          borderColor: toastInfo?.radiant
            ? 'rgba(232, 121, 249, 0.78)'
            : toastInfo?.rarity === 'gold'
              ? 'rgba(251, 191, 36, 0.78)'
              : 'rgba(192, 132, 252, 0.78)',
          ...fitTransformStyle,
        }
      : {
          // 胶囊态与展开态统一使用 484px 宽，既给 4 项大数字+按钮充足空间防截断，又让向下展开零水平抖动
          width: '484px',
          ...shellSurfaceStyle,
          ...fitTransformStyle,
        };

  return (
    <div
      ref={rootRef}
      onMouseEnter={isDot ? undefined : handleMouseEnter}
      onMouseLeave={isDot ? undefined : handleMouseLeave}
      style={rootBoxStyle}
      className={clsx(
        'relative select-none',
        isDot && clsx('flex items-center pointer-events-none', dotAlignClass),
        isToast &&
          clsx(
            'flex items-center overflow-hidden rounded-full border px-3.5',
            isLight ? 'text-slate-900' : 'text-white',
          ),
        !isDot &&
          !isToast &&
          clsx(
            'overflow-hidden rounded-[26px] border',
            isLight ? 'text-slate-900' : 'text-slate-100',
          ),
      )}
    >
      {isDot && (
        <IslandDotOrb
          headerRef={headerRef}
          live={live}
          resolvedTheme={resolvedTheme}
          alpha={alpha}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onPointerDown={handlePointerDown}
        />
      )}

      {isToast && toastInfo && (
        <IslandRareCatchToast
          headerRef={headerRef}
          toastInfo={toastInfo}
          isLight={isLight}
          onPointerDown={handlePointerDown}
        />
      )}

      {!isDot && !isToast && (
        <>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 right-[12%] left-[12%] h-[1px]"
            style={{
              background:
                'linear-gradient(90deg, transparent, rgba(255,255,255,0.62), transparent)',
            }}
          />

          <div
            ref={headerRef}
            onPointerDown={handlePointerDown}
            title="轻点展开/收起折线图与对比面板 · 按住拖动位置"
            className="cursor-grab active:cursor-grabbing px-3.5 pt-2 pb-2.5 space-y-1.5"
          >
            {/* 顶部微条：本次 / 今日 维度切换 + 场次耗时 + App 版本 + 较均效对比徽章 */}
            <div className="flex items-center justify-between gap-2">
              <div
                className={clsx(
                  'inline-flex items-center rounded-full border p-[1.5px]',
                  isLight
                    ? 'border-slate-300/80 bg-slate-900/[0.05]'
                    : 'border-white/14 bg-white/[0.06]',
                )}
                data-no-drag="true"
              >
                {(
                  [
                    { key: 'session', label: '本次' },
                    { key: 'today', label: '今日' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    data-no-drag="true"
                    onClick={(e) => {
                      e.stopPropagation();
                      markActivity();
                      onDataScopeChange(item.key);
                      onFocusGame();
                    }}
                    className={clsx(
                      'rounded-full px-2 py-[1px] text-[9.5px] font-bold leading-tight transition-colors',
                      dataScope === item.key
                        ? isLight
                          ? 'bg-sky-500 text-white'
                          : 'bg-sky-400/90 text-slate-950'
                        : isLight
                          ? 'text-slate-600 hover:text-slate-900'
                          : 'text-slate-300 hover:text-white',
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5 min-w-0 text-[9.5px] tabular-nums">
                {dataScope === 'session' ? (
                  activeSession ? (
                    <span
                      className={clsx(
                        'truncate font-medium',
                        isLight ? 'text-slate-600' : 'text-slate-300/85',
                      )}
                    >
                      {activeSession.modeLabel} · {activeSession.startedAtLabel} ·{' '}
                      {activeSession.durationLabel}
                    </span>
                  ) : (
                    <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
                      本次自动化待开始
                    </span>
                  )
                ) : (
                  <span
                    className={clsx(
                      'truncate font-medium',
                      isLight ? 'text-slate-600' : 'text-slate-300/85',
                    )}
                  >
                    今日累计 · {vm.sessionsCount}场
                  </span>
                )}

                {versionBadgeText && (
                  <span
                    className={clsx(
                      'shrink-0 rounded-full border px-1.5 py-[0.5px] text-[8.5px] font-bold',
                      isLight
                        ? 'border-indigo-400/40 bg-indigo-500/12 text-indigo-700'
                        : 'border-indigo-300/35 bg-indigo-400/18 text-indigo-200',
                    )}
                  >
                    {versionBadgeText}
                  </span>
                )}

                {deltaVsAvg !== null && (
                  <span
                    title="本次效率较历史均值涨跌幅"
                    className={clsx(
                      'inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-[0.5px] text-[8.5px] font-bold',
                      deltaVsAvg >= 0
                        ? isLight
                          ? 'bg-emerald-500/16 text-emerald-700'
                          : 'bg-emerald-400/20 text-emerald-300'
                        : isLight
                          ? 'bg-rose-500/16 text-rose-700'
                          : 'bg-rose-400/20 text-rose-300',
                    )}
                  >
                    {deltaVsAvg >= 0 ? (
                      <ArrowUpRight className="h-2.5 w-2.5" />
                    ) : (
                      <ArrowDownRight className="h-2.5 w-2.5" />
                    )}
                    较均{deltaVsAvg > 0 ? '+' : ''}
                    {formatOneDecimal(deltaVsAvg)}%
                  </span>
                )}
              </div>
            </div>

            {/* 上层：图标 + 4 核心滚动数字 KPI + 快捷控制 */}
            <div className="grid grid-cols-[auto_repeat(4,minmax(0,1fr))_auto] items-center gap-2">
              <div
                className={clsx(
                  'relative flex h-8 w-8 shrink-0 items-center justify-center rounded-[11px] border',
                  isLight
                    ? 'border-sky-400/40 bg-sky-500/12 text-sky-600'
                    : 'border-sky-300/30 bg-sky-400/15 text-sky-300',
                )}
              >
                <Fish className="h-4 w-4" />
                <span
                  className={clsx(
                    'absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-1',
                    isLight ? 'ring-white/90' : 'ring-white/30',
                    (fishingActive || live.active) && 'animate-pulse',
                  )}
                  style={{ backgroundColor: live.accentHex }}
                />
              </div>

              <div className="min-w-0">
                <div
                  className={clsx(
                    'text-[9.5px] leading-tight',
                    isLight ? 'text-slate-500' : 'text-slate-400',
                  )}
                >
                  已钓鱼数
                </div>
                <div className="mt-0.5 flex items-baseline gap-0.5 text-[14px] font-extrabold leading-none">
                  <NumberRoller value={formatNumber(vm.totalCatches)} />
                  <span className="text-[9.5px] font-semibold opacity-70">条</span>
                </div>
              </div>

              <div className="min-w-0">
                <div
                  className={clsx(
                    'text-[9.5px] leading-tight',
                    isLight ? 'text-slate-500' : 'text-slate-400',
                  )}
                >
                  实际效率
                </div>
                <div
                  className={clsx(
                    'mt-0.5 flex items-baseline gap-0.5 text-[14px] font-extrabold leading-none',
                    isLight ? 'text-emerald-600' : 'text-emerald-300',
                  )}
                >
                  <NumberRoller
                    value={actualEfficiency > 0 ? formatOneDecimal(actualEfficiency) : '—'}
                  />
                  <span className="text-[9px] font-semibold opacity-75">/时</span>
                </div>
              </div>

              <div className="min-w-0">
                <div
                  className={clsx(
                    'text-[9.5px] leading-tight',
                    isLight ? 'text-slate-500' : 'text-slate-400',
                  )}
                >
                  预估效率
                </div>
                <div
                  className={clsx(
                    'mt-0.5 flex items-baseline gap-0.5 text-[14px] font-extrabold leading-none',
                    isLight ? 'text-sky-600' : 'text-sky-300',
                  )}
                >
                  <NumberRoller
                    value={estEfficiency > 0 ? formatOneDecimal(estEfficiency) : '—'}
                  />
                  <span className="text-[9px] font-semibold opacity-75">/时</span>
                </div>
              </div>

              <div className="min-w-0">
                <div
                  className={clsx(
                    'text-[9.5px] leading-tight',
                    isLight ? 'text-slate-500' : 'text-slate-400',
                  )}
                >
                  预计收益
                </div>
                <div
                  className={clsx(
                    'mt-0.5 flex items-baseline text-[13.5px] font-extrabold leading-none',
                    isLight ? 'text-amber-600' : 'text-amber-300',
                  )}
                >
                  {vm.hasAnyPricedFish ? (
                    <>
                      <span className="mr-0.5 text-[10px] opacity-80">≈</span>
                      <NumberRoller value={formatNumber(vm.estimatedRevenue)} />
                    </>
                  ) : (
                    '—'
                  )}
                </div>
              </div>

              <div className="flex items-center gap-0.5 shrink-0" data-no-drag="true">
                <button
                  type="button"
                  data-no-drag="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    markActivity();
                    onToggleLock();
                  }}
                  title={
                    clickThroughLocked
                      ? '已锁定全窗穿透（按住 Alt 悬停可解锁）'
                      : '点击锁定全窗穿透'
                  }
                  className={clsx(
                    'flex h-6 w-6 items-center justify-center rounded-lg transition-colors',
                    clickThroughLocked
                      ? 'bg-amber-400/20 text-amber-300'
                      : isLight
                        ? 'text-slate-500 hover:bg-slate-900/8 hover:text-slate-900'
                        : 'text-slate-400 hover:bg-white/10 hover:text-white',
                  )}
                >
                  {clickThroughLocked ? (
                    <Lock className="h-3 w-3" />
                  ) : (
                    <Unlock className="h-3 w-3" />
                  )}
                </button>

                {collapseMode !== 'never' && (
                  <button
                    type="button"
                    data-no-drag="true"
                    onClick={(e) => {
                      e.stopPropagation();
                      setVisualState('dot');
                      onFocusGame();
                    }}
                    title="立即收缩为灵动点"
                    className={clsx(
                      'flex h-6 w-6 items-center justify-center rounded-lg transition-colors',
                      isLight
                        ? 'text-slate-500 hover:bg-slate-900/8 hover:text-slate-900'
                        : 'text-slate-400 hover:bg-white/10 hover:text-white',
                    )}
                  >
                    <CircleDot className="h-3 w-3" />
                  </button>
                )}

                <button
                  type="button"
                  data-no-drag="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    markActivity();
                    setVisualState(isExpanded ? 'pill' : 'expanded');
                    onFocusGame();
                  }}
                  title={isExpanded ? '收起为灵动胶囊' : '向下展开折线图与鱼种'}
                  className={clsx(
                    'flex h-6 w-6 items-center justify-center rounded-lg transition-colors',
                    isLight
                      ? 'text-slate-600 hover:bg-slate-900/8 hover:text-slate-900'
                      : 'text-slate-300 hover:bg-white/10 hover:text-white',
                  )}
                >
                  {isExpanded ? (
                    <ChevronUp className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            <IslandLiveActivityBar live={live} isLight={isLight} />
          </div>

          {isExpanded && (
            <div
              className={clsx(
                'border-t px-3.5 pt-2 pb-3 space-y-2',
                isLight ? 'border-slate-900/10' : 'border-white/10',
              )}
            >
              {/* 抽屉视图切换：实时趋势 | 场次对比 | 版本对比 */}
              <div
                className={clsx(
                  'grid grid-cols-3 gap-1 rounded-[12px] border p-0.5',
                  isLight
                    ? 'border-slate-300/75 bg-slate-900/[0.04]'
                    : 'border-white/12 bg-white/[0.04]',
                )}
                data-no-drag="true"
              >
                {(
                  [
                    { key: 'realtime', label: '实时趋势', icon: TrendingUp },
                    { key: 'sessions', label: '场次对比', icon: GitCompareArrows },
                    { key: 'versions', label: '版本对比', icon: Layers },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon;
                  const active = drawerTab === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      data-no-drag="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        markActivity();
                        setDrawerTab(tab.key);
                        onFocusGame();
                      }}
                      className={clsx(
                        'inline-flex items-center justify-center gap-1 rounded-[9px] py-1 text-[10px] font-bold transition-colors',
                        active
                          ? isLight
                            ? 'bg-white text-sky-700 shadow-xs'
                            : 'bg-white/14 text-white'
                          : isLight
                            ? 'text-slate-600 hover:bg-white/50 hover:text-slate-900'
                            : 'text-slate-400 hover:bg-white/[0.07] hover:text-slate-200',
                      )}
                    >
                      <Icon className="h-3 w-3" />
                      <span>{tab.label}</span>
                    </button>
                  );
                })}
              </div>

              {drawerTab === 'realtime' ? (
                <>
                  <IslandTrendChart
                    slots={vm.hourlySlots}
                    isLight={isLight}
                    onInteract={markActivity}
                  />
                  <IslandSpeciesDrawer
                    vm={vm}
                    isLight={isLight}
                    clickThroughLocked={clickThroughLocked}
                    scopeLabel={dataScope === 'session' ? '本次' : '今日'}
                    onInteract={markActivity}
                  />
                </>
              ) : (
                <IslandComparisonDrawer
                  stats={stats}
                  mode={drawerTab}
                  isLight={isLight}
                  onInteract={markActivity}
                />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
