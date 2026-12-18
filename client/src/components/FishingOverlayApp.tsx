import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ChevronDown, ChevronUp, Fish, GripHorizontal, Lock, Sparkles, Unlock } from 'lucide-react';

import type { FishingStatsResponse } from '@/components/FishingReportPanel';
import {
  FishingDynamicIsland,
  type IslandDrawerTab,
  type IslandVisualState,
} from '@/components/fishing/FishingDynamicIsland';
import { resolveLanguagePreference, type LanguagePreference } from '@/i18n';
import { useOverlayWindowSync } from '@/hooks/useOverlayWindowSync';
import type {
  FishingIslandCollapseMode,
  FishingIslandTheme,
  FishingOverlayUiMode,
} from '@/types/config';
import { resolvePreferredAccountKey } from '@/utils/fishingAccounts';
import { localizedCreatureName } from '@/utils/handbookCreatures';
import {
  applyIncomingOverlayConfig,
  initializeOverlayConfigSubscription,
} from '@/utils/fishingOverlayProtocol';
import {
  buildFishingOverlayViewModel,
  buildFishingOverlayViewModelForScope,
  type FishingOverlayDataScope,
  type OverlaySpeciesItem,
} from '@/utils/fishingOverlayStats';
import { isTauri } from '@/utils/paths';

interface OverlayBackendConfig {
  enabled: boolean;
  visible: boolean;
  position: string;
  customX?: number | null;
  customY?: number | null;
  collapsed: boolean;
  clickThroughLocked: boolean;
  opacity: number;
  headerHeight?: number;
  fishingActive: boolean;
  preview?: boolean;
  language?: string | null;
  uiMode?: FishingOverlayUiMode;
  islandTheme?: FishingIslandTheme;
  islandCollapseMode?: FishingIslandCollapseMode;
  islandAutoCollapseSec?: number;
  islandAutoExpandOnFishing?: boolean;
  islandRareCatchToast?: boolean;
  appTheme?: string | null;
  configSeq?: number;
}

const DEFAULT_CONFIG: OverlayBackendConfig = {
  enabled: true,
  visible: false,
  position: 'top-center',
  collapsed: false,
  clickThroughLocked: false,
  opacity: 0.84,
  headerHeight: 36,
  fishingActive: false,
  preview: false,
  uiMode: 'dynamic-island',
  islandTheme: 'dark',
  islandCollapseMode: 'never',
  islandAutoCollapseSec: 15,
  islandAutoExpandOnFishing: false,
  islandRareCatchToast: true,
  configSeq: 0,
};

function formatNumber(n: number): string {
  return n.toLocaleString('zh-CN');
}

function formatOneDecimal(n: number): string {
  return Number.isFinite(n) ? n.toFixed(1) : '0.0';
}

function SpeciesRow({ item }: { item: OverlaySpeciesItem }) {
  const { t, i18n } = useTranslation();
  const dotColor =
    item.rarity === 'gold'
      ? 'bg-amber-400'
      : item.rarity === 'purple'
        ? 'bg-purple-400'
        : 'bg-slate-400/80';

  const tierText =
    item.rarity === 'gold'
      ? 'text-amber-300'
      : item.rarity === 'purple'
        ? 'text-purple-300'
        : 'text-slate-300/80';

  const tierLabel =
    item.rarity === 'gold'
      ? t('fishingOverlay.tierGoldShort')
      : item.rarity === 'purple'
        ? t('fishingOverlay.tierPurpleShort')
        : t('fishingOverlay.tierNormalShort');

  const displayName = localizedCreatureName(item.name, i18n.language || 'zh-CN');

  return (
    <div className="flex items-center justify-between gap-2 py-[2px] text-[11px] leading-tight">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
        <span className="truncate text-slate-100 font-medium">{displayName}</span>
        {item.radiantCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-fuchsia-500/25 px-1 py-[1px] text-[9px] font-semibold text-fuchsia-200">
            <Sparkles className="h-2.5 w-2.5" />
            {t('fishingOverlay.radiantShort')}{item.radiantCount > 1 ? `×${item.radiantCount}` : ''}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0 tabular-nums">
        <span className={`w-3.5 text-center text-[10px] font-bold ${tierText}`}>{tierLabel}</span>
        <span className="w-8 text-right text-slate-200">×{item.count}</span>
        <span className="w-12 text-right font-medium text-amber-300/95">
          {item.estimatedRevenue !== null ? `≈${formatNumber(item.estimatedRevenue)}` : '—'}
        </span>
      </div>
    </div>
  );
}

export function FishingOverlayApp() {
  const { t, i18n } = useTranslation();
  const [config, setConfig] = useState<OverlayBackendConfig>(DEFAULT_CONFIG);
  const [stats, setStats] = useState<FishingStatsResponse | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [islandVisualState, setIslandVisualState] = useState<IslandVisualState>('pill');
  const [islandScope, setIslandScope] = useState<FishingOverlayDataScope>('session');
  const [islandDrawerTab, setIslandDrawerTab] = useState<IslandDrawerTab>('realtime');
  const rootRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const visibleRef = useRef(false);
  visibleRef.current = config.visible;

  useEffect(() => {
    if (!config.language) return;
    const resolved = resolveLanguagePreference(config.language as LanguagePreference);
    if (i18n.language !== resolved) {
      void i18n.changeLanguage(resolved);
    }
  }, [config.language, i18n]);
  const lastConfigSeqRef = useRef(-1);
  const statsReqSeqRef = useRef(0);

  const loadStats = useCallback(async () => {
    if (!isTauri() || !visibleRef.current) return;
    const reqSeq = ++statsReqSeqRef.current;
    try {
      let res = await invoke<FishingStatsResponse>('get_fishing_stats', { accountKey: null });
      if (reqSeq !== statsReqSeqRef.current || !visibleRef.current) return;
      const preferredKey = resolvePreferredAccountKey(
        res.accounts ?? [],
        null,
        res.selected_key,
        res.multi_account_enabled !== false,
      );
      if (preferredKey !== res.selected_key) {
        res = await invoke<FishingStatsResponse>('get_fishing_stats', { accountKey: preferredKey });
        if (reqSeq !== statsReqSeqRef.current || !visibleRef.current) return;
      }
      setStats(res);
      setNowTick(Date.now());
    } catch {
      // 悬浮窗读取失败时静默保持上一帧数据
    }
  }, []);

  // 先注册配置事件监听，再拉取初始配置快照；通过单调 configSeq 防止旧快照覆盖新事件
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    const applyConfig = (incoming: Partial<OverlayBackendConfig>) => {
      const incomingSeq =
        typeof incoming.configSeq === 'number' && Number.isFinite(incoming.configSeq)
          ? incoming.configSeq
          : null;
      if (incomingSeq !== null && incomingSeq < lastConfigSeqRef.current) {
        return;
      }
      const prevSeq = lastConfigSeqRef.current;
      if (incomingSeq !== null) {
        lastConfigSeqRef.current = incomingSeq;
      }
      setConfig((prev) => applyIncomingOverlayConfig(prev, prevSeq, incoming).nextConfig);
    };

    void initializeOverlayConfigSubscription<OverlayBackendConfig>(
      {
        subscribe: (onEvent) =>
          listen<OverlayBackendConfig>('fishing-overlay-config', (event) => {
            if (event.payload) {
              onEvent(event.payload);
            }
          }),
        fetchSnapshot: () => invoke<OverlayBackendConfig>('get_fishing_overlay_config'),
        onConfig: applyConfig,
      },
      () => disposed,
    ).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    void listen('fishing-stats-changed', () => {
      if (!disposed && visibleRef.current) {
        void loadStats();
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [loadStats]);

  // 挂机期间 2 秒轮询，空闲时 5 秒轮询；窗口隐藏时暂停轮询并使在途请求失效，重新显示时统一触发刷新
  useEffect(() => {
    if (!config.visible) {
      statsReqSeqRef.current += 1;
      return;
    }
    void loadStats();
    const intervalMs = config.fishingActive ? 2000 : 5000;
    const timer = window.setInterval(() => {
      void loadStats();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [config.visible, config.fishingActive, loadStats]);

  const vm = useMemo(
    () => buildFishingOverlayViewModel(stats, new Date(nowTick)),
    [stats, nowTick],
  );
  const islandVm = useMemo(
    () => buildFishingOverlayViewModelForScope(stats, islandScope, new Date(nowTick)),
    [stats, islandScope, nowTick],
  );

  const isDynamicIsland = config.uiMode === 'dynamic-island';

  // 监听内容自然尺寸、DPI/文本缩放与可用区域变化，同步原生窗口物理尺寸
  const { fitTransformStyle, requestResync } = useOverlayWindowSync({
    rootRef,
    headerRef,
    sizeCommand: 'fishing_overlay_set_size',
    layoutEvent: 'fishing-overlay-layout',
    fallbackHeaderHeight: isDynamicIsland ? 106 : 36,
    layoutKey: isDynamicIsland
      ? `island:${islandVisualState}:${islandScope}:${islandDrawerTab}:${islandVm.speciesCount}:${islandVm.hourlySlots.length}`
      : `classic:${config.collapsed ? 'c' : 'e'}:${vm.speciesCount}:${vm.hourlySlots.length}`,
  });

  const handleIslandVisualStateChange = useCallback((next: IslandVisualState) => {
    setIslandVisualState(next);
  }, []);

  const handleIslandDrawerTabChange = useCallback((next: IslandDrawerTab) => {
    setIslandDrawerTab(next);
  }, []);

  const startOverlayDrag = useCallback(async () => {
    draggingRef.current = true;
    try {
      await invoke('fishing_overlay_begin_drag');
      await getCurrentWindow().startDragging();
    } catch {
      // 忽略取消拖动异常
    } finally {
      draggingRef.current = false;
      await invoke('fishing_overlay_finish_drag').catch(() => {});
      requestResync({ resetCalibration: false });
    }
  }, [requestResync]);

  const handleIslandFocusGame = useCallback(() => {
    window.setTimeout(() => {
      void invoke('fishing_overlay_focus_game').catch(() => {});
    }, 30);
  }, []);

  const toggleCollapsed = useCallback(() => {
    setConfig((prev) => {
      const next = !prev.collapsed;
      void emit('fishing-overlay-collapsed-changed', { collapsed: next });
      return { ...prev, collapsed: next };
    });
    window.setTimeout(() => {
      void invoke('fishing_overlay_focus_game').catch(() => {});
    }, 30);
  }, []);

  const toggleClickThroughLock = useCallback(() => {
    setConfig((prev) => {
      const next = !prev.clickThroughLocked;
      void emit('fishing-overlay-lock-changed', { clickThroughLocked: next });
      return { ...prev, clickThroughLocked: next };
    });
    window.setTimeout(() => {
      void invoke('fishing_overlay_focus_game').catch(() => {});
    }, 30);
  }, []);

  const handleHeaderPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-no-drag="true"]')) return;

      const startX = e.clientX;
      const startY = e.clientY;
      let moved = false;

      const onMove = (moveEv: PointerEvent) => {
        if (moved) return;
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        if (dx * dx + dy * dy >= 16) {
          moved = true;
          cleanup();
          void startOverlayDrag();
        }
      };

      const onUp = () => {
        cleanup();
        if (!moved && !draggingRef.current) {
          toggleCollapsed();
        }
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [startOverlayDrag, toggleCollapsed],
  );

  const bgAlpha = Math.max(0.45, Math.min(0.95, config.opacity > 1 ? config.opacity / 100 : config.opacity));
  // 以主窗口实时下发的挂机态为准，避免旧账本异常退出残留的 status="running" 让抬头一直卡在「挂机中」
  const isLive = config.fishingActive;

  // 鱼种双栏（列优先，使左栏自然排布金/紫稀有鱼、右栏排布普通鱼）
  const maxShownSpecies = 16;
  const visibleSpecies = vm.species.slice(0, maxShownSpecies);
  const splitIdx = Math.ceil(visibleSpecies.length / 2);
  const leftSpecies = visibleSpecies.slice(0, splitIdx);
  const rightSpecies = visibleSpecies.slice(splitIdx);
  const hiddenSpeciesCount = Math.max(0, vm.species.length - visibleSpecies.length);

  // 稀有度比例
  const rarityTotal = Math.max(1, vm.rarityCounts.total);
  const goldPct = (vm.rarityCounts.gold / rarityTotal) * 100;
  const purplePct = (vm.rarityCounts.purple / rarityTotal) * 100;
  const normalPct = Math.max(0, 100 - goldPct - purplePct);

  const firstHourLabel = vm.hourlySlots[0]?.rangeLabel.slice(0, 5);

  if (isDynamicIsland) {
    return (
      <FishingDynamicIsland
        rootRef={rootRef}
        headerRef={headerRef}
        fitTransformStyle={fitTransformStyle}
        vm={islandVm}
        stats={stats}
        dataScope={islandScope}
        onDataScopeChange={setIslandScope}
        visible={config.visible}
        hasStats={stats !== null}
        position={config.position}
        opacity={config.opacity}
        fishingActive={config.fishingActive}
        preview={Boolean(config.preview)}
        clickThroughLocked={config.clickThroughLocked}
        islandTheme={config.islandTheme ?? 'dark'}
        appTheme={config.appTheme}
        collapseMode={config.islandCollapseMode ?? 'never'}
        autoCollapseSec={config.islandAutoCollapseSec ?? 15}
        autoExpandOnFishing={config.islandAutoExpandOnFishing === true}
        rareCatchToast={config.islandRareCatchToast !== false}
        onToggleLock={toggleClickThroughLock}
        onStartDrag={startOverlayDrag}
        onFocusGame={handleIslandFocusGame}
        onVisualStateChange={handleIslandVisualStateChange}
        onDrawerTabChange={handleIslandDrawerTabChange}
      />
    );
  }

  return (
    <div
      ref={rootRef}
      style={{
        backgroundColor: `rgba(14, 24, 34, ${bgAlpha.toFixed(2)})`,
        width: config.collapsed ? '420px' : '548px',
        ...fitTransformStyle,
      }}
      className="select-none rounded-xl border border-sky-200/20 text-slate-100 shadow-2xl backdrop-blur-md"
    >
      {/* 顶部抬头栏：单击展开/收起，按住拖动位置 */}
      <div
        ref={headerRef}
        onPointerDown={handleHeaderPointerDown}
        title={t('fishingOverlay.headerHint')}
        className="flex items-center justify-between gap-2 px-3 py-2 cursor-grab active:cursor-grabbing border-b border-white/10"
      >
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-emerald-400/15 text-emerald-300">
            <Fish className="h-3.5 w-3.5" />
          </div>
          <span className="text-[12px] font-bold tracking-wide text-white shrink-0">{t('fishingOverlay.title')}</span>
          {config.collapsed ? (
            <div className="flex items-center gap-1.5 text-[11px] tabular-nums text-slate-200 truncate">
              <span className="font-bold text-white">{vm.totalCatches} {t('fishingOverlay.unitFish')}</span>
              {vm.primaryModeCph > 0 && (
                <span className="text-emerald-300">{formatOneDecimal(vm.primaryModeCph)}{t('fishingOverlay.perHourShort')}</span>
              )}
              {(vm.rarityCounts.gold > 0 || vm.rarityCounts.purple > 0) && (
                <span className="text-slate-300">
                  {vm.rarityCounts.gold > 0 && (
                    <span className="text-amber-300 font-semibold mr-1">{t('fishingOverlay.tierGoldShort')}{vm.rarityCounts.gold}</span>
                  )}
                  {vm.rarityCounts.purple > 0 && (
                    <span className="text-purple-300 font-semibold">{t('fishingOverlay.tierPurpleShort')}{vm.rarityCounts.purple}</span>
                  )}
                </span>
              )}
              {vm.hasAnyPricedFish && (
                <span className="text-amber-300/95">≈{formatNumber(vm.estimatedRevenue)}</span>
              )}
            </div>
          ) : (
            <span className="text-[11px] text-slate-300/80 truncate">
              {vm.dayKey} · {t('fishingOverlay.sinceSixAm')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span className="inline-flex items-center gap-1 rounded-full bg-white/8 px-2 py-0.5 text-[10px] font-medium text-slate-200">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isLive
                  ? 'bg-emerald-400 animate-pulse'
                  : config.preview
                    ? 'bg-amber-400'
                    : 'bg-slate-400'
              }`}
            />
            {isLive ? t('fishingOverlay.statusLive') : config.preview ? t('fishingOverlay.statusPreview') : t('fishingOverlay.statusConnected')}
          </span>

          <button
            type="button"
            data-no-drag="true"
            onClick={toggleClickThroughLock}
            title={
              config.clickThroughLocked
                ? t('fishingOverlay.lockTooltipLocked')
                : t('fishingOverlay.lockTooltipSmart')
            }
            className={`flex h-5 w-5 items-center justify-center rounded transition-colors ${
              config.clickThroughLocked
                ? 'bg-amber-400/20 text-amber-300 hover:bg-amber-400/30'
                : 'text-slate-300/80 hover:bg-white/10 hover:text-white'
            }`}
          >
            {config.clickThroughLocked ? (
              <Lock className="h-3 w-3" />
            ) : (
              <Unlock className="h-3 w-3" />
            )}
          </button>

          <button
            type="button"
            data-no-drag="true"
            onClick={toggleCollapsed}
            title={config.collapsed ? t('fishingOverlay.expandTooltip') : t('fishingOverlay.collapseTooltip')}
            className="flex h-5 w-5 items-center justify-center rounded text-slate-300/80 hover:bg-white/10 hover:text-white transition-colors"
          >
            {config.collapsed ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
          </button>

          <GripHorizontal className="h-3.5 w-3.5 text-slate-400/70" />
        </div>
      </div>

      {/* 展开详情区 */}
      {!config.collapsed && (
        <div className="px-3.5 py-2.5 space-y-2.5">
          {/* 核心 5 项 KPI */}
          <div className="grid grid-cols-5 gap-2 items-end">
            <div>
              <div className="text-[10px] text-slate-400">{t('fishingOverlay.kpiCatches')}</div>
              <div className="text-[24px] font-bold leading-none text-white tabular-nums mt-0.5">
                {vm.totalCatches}
                <span className="text-[12px] font-medium text-slate-300 ml-0.5">{t('fishingOverlay.unitFish')}</span>
              </div>
              <div className="text-[10px] text-slate-400 mt-1 tabular-nums">{t('fishingOverlay.sessionsCount', { n: vm.sessionsCount })}</div>
            </div>

            <div>
              <div className="text-[10px] text-slate-400">{t('fishingOverlay.kpiCasts')}</div>
              <div className="text-[18px] font-bold leading-none text-slate-100 tabular-nums mt-1">
                {vm.totalCasts}
                <span className="text-[10px] font-normal text-slate-400 ml-0.5">{t('fishingOverlay.unitCast')}</span>
              </div>
              <div className="text-[10px] text-slate-400 mt-1 tabular-nums">
                {t('fishingOverlay.avgPerSession', { n: formatOneDecimal(vm.avgCastsPerSession) })}
              </div>
            </div>

            <div>
              <div className="text-[10px] text-slate-400">
                {t('fishingOverlay.kpiEfficiency', {
                  mode: t(
                    vm.primaryMode === 'coastal'
                      ? 'fishingOverlay.modeCoastal'
                      : vm.primaryMode === 'bazaar_bridge'
                        ? 'fishingOverlay.modeBazaar'
                        : vm.primaryMode === 'inland_lake'
                          ? 'fishingOverlay.modeInland'
                          : vm.primaryMode === 'spot'
                            ? 'fishingOverlay.modeSpot'
                            : 'fishingOverlay.modeAssist',
                  ),
                })}
              </div>
              <div className="text-[18px] font-bold leading-none text-emerald-300 tabular-nums mt-1">
                {vm.primaryModeCph > 0 ? formatOneDecimal(vm.primaryModeCph) : '—'}
                <span className="text-[10px] font-normal text-emerald-200/70 ml-0.5">{t('fishingOverlay.unitPerHour')}</span>
              </div>
              <div className="text-[10px] text-slate-400 mt-1 truncate tabular-nums">
                {t(
                  vm.primaryMode === 'coastal'
                    ? 'fishingOverlay.modeCoastal'
                    : vm.primaryMode === 'bazaar_bridge'
                      ? 'fishingOverlay.modeBazaar'
                      : vm.primaryMode === 'inland_lake'
                        ? 'fishingOverlay.modeInland'
                        : vm.primaryMode === 'spot'
                          ? 'fishingOverlay.modeSpot'
                          : 'fishingOverlay.modeAssist',
                )}{' '}
                {vm.primaryModeDurationLabel.replace(/分$/, t('fishingOverlay.minUnit', { n: '' })).replace(/秒$/, t('fishingOverlay.secUnit', { n: '' }))} · {vm.primaryModeCatches} {t('fishingOverlay.unitFish')}
              </div>
            </div>

            <div>
              <div className="text-[10px] text-slate-400">{t('fishingOverlay.kpiCatchRate')}</div>
              <div className="text-[18px] font-bold leading-none text-cyan-300 tabular-nums mt-1">
                {vm.totalCasts > 0 ? `${formatOneDecimal(vm.catchRatePct)}%` : '—'}
              </div>
              <div className="text-[10px] text-slate-400 mt-1 tabular-nums">
                {t('fishingOverlay.escapedTimeouts', { escaped: vm.escaped, timeouts: vm.timeouts })}
              </div>
            </div>

            <div>
              <div className="text-[10px] text-slate-400">{t('fishingOverlay.kpiRevenue')}</div>
              <div className="text-[18px] font-bold leading-none text-amber-300 tabular-nums mt-1">
                {vm.hasAnyPricedFish ? formatNumber(vm.estimatedRevenue) : '—'}
                <span className="text-[10px] font-normal text-amber-200/75 ml-0.5">{t('fishingOverlay.currency')}</span>
              </div>
              <div className="text-[10px] text-slate-400 mt-1 tabular-nums">
                {vm.hasAnyPricedFish ? t('fishingOverlay.avgPerFish', { n: formatOneDecimal(vm.avgRevenuePerFish) }) : t('fishingOverlay.pendingStats')}
              </div>
            </div>
          </div>

          {/* 上一小时实际 vs 本小时预估 */}
          {(vm.prevHour || vm.curHour) && (
            <div className="grid grid-cols-2 gap-3 border-t border-white/10 pt-2">
              <div>
                <div className="flex items-center gap-1.5 text-[10px]">
                  <span className="font-semibold text-emerald-300">{t('fishingOverlay.actualBadge')}</span>
                  <span className="text-slate-400">
                    {t('fishingOverlay.prevHourLabel', { range: vm.prevHour ? vm.prevHour.rangeLabel : t('fishingOverlay.noRecord') })}
                  </span>
                </div>
                {vm.prevHour ? (
                  <>
                    <div className="text-[16px] font-bold text-emerald-300 leading-tight mt-0.5 tabular-nums">
                      {vm.prevHour.cph > 0 ? formatOneDecimal(vm.prevHour.cph) : '—'}
                      <span className="text-[10px] font-normal text-slate-300 ml-0.5">{t('fishingOverlay.unitPerHour')}</span>
                    </div>
                    <div className="text-[10px] text-slate-400 tabular-nums">
                      {t('fishingOverlay.prevHourMeta', { catches: vm.prevHour.catches, mins: vm.prevHour.activeMins })}
                    </div>
                  </>
                ) : (
                  <div className="text-[11px] text-slate-500 mt-1">{t('fishingOverlay.prevHourEmpty')}</div>
                )}
              </div>

              <div>
                <div className="flex items-center gap-1.5 text-[10px]">
                  <span className="font-semibold text-amber-300">{t('fishingOverlay.estimateBadge')}</span>
                  <span className="text-slate-400">
                    {t('fishingOverlay.curHourLabel', { range: vm.curHour ? vm.curHour.rangeLabel : t('fishingOverlay.noRecord') })}
                  </span>
                </div>
                {vm.curHour ? (
                  <>
                    <div className="text-[16px] font-bold text-amber-300 leading-tight mt-0.5 tabular-nums">
                      {vm.curHour.cph > 0 ? formatOneDecimal(vm.curHour.cph) : '—'}
                      <span className="text-[10px] font-normal text-slate-300 ml-0.5">{t('fishingOverlay.unitPerHour')}</span>
                    </div>
                    <div className="text-[10px] text-slate-400 tabular-nums">
                      {t('fishingOverlay.curHourMeta', { catches: vm.curHour.catches, mins: vm.curHour.elapsedMins })}
                    </div>
                  </>
                ) : (
                  <div className="text-[11px] text-slate-500 mt-1">{t('fishingOverlay.curHourEmpty')}</div>
                )}
              </div>
            </div>
          )}

          {/* 6点后每小时实际 */}
          {vm.hourlySlots.length > 0 && (
            <div className="border-t border-white/10 pt-2">
              <div className="flex items-center justify-between text-[10px] text-slate-400 mb-1.5">
                <span>{t('fishingOverlay.hourlyTitle')}</span>
                <span>
                  {firstHourLabel ? t('fishingOverlay.hourlySince', { hour: firstHourLabel }) : ''}
                  {t('fishingOverlay.hourlyHours', { n: vm.hourlySlots.length })}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {vm.hourlySlots.slice(-6).map((slot) => (
                  <div
                    key={slot.hourKey}
                    className={`flex items-center gap-2 rounded-md border px-2 py-1 text-[11px] tabular-nums ${
                      slot.isCurrent
                        ? 'border-amber-400/35 bg-amber-400/10'
                        : 'border-white/10 bg-white/5'
                    }`}
                  >
                    <span className="text-slate-400">{slot.label}</span>
                    <span className="font-semibold text-white">{slot.catches} {t('fishingOverlay.unitFish')}</span>
                    <span className={slot.isCurrent ? 'font-bold text-amber-300' : 'font-bold text-rose-300'}>
                      {slot.cph > 0 ? formatOneDecimal(slot.cph) : '—'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 稀有度分布条 */}
          <div className="border-t border-white/10 pt-2">
            <div className="flex items-center gap-2.5">
              <span className="text-[10px] text-slate-400 shrink-0">{t('fishingOverlay.rarityLabel')}</span>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-white/10 flex">
                {vm.rarityCounts.total > 0 && (
                  <>
                    {goldPct > 0 && (
                      <div style={{ width: `${Math.max(goldPct, 1.5)}%` }} className="bg-amber-400 h-full" />
                    )}
                    {purplePct > 0 && (
                      <div style={{ width: `${Math.max(purplePct, 1.5)}%` }} className="bg-purple-400 h-full" />
                    )}
                    {normalPct > 0 && (
                      <div style={{ width: `${normalPct}%` }} className="bg-slate-400/55 h-full" />
                    )}
                  </>
                )}
              </div>
            </div>
            <div className="flex items-center gap-3 mt-1 text-[11px] tabular-nums pl-11">
              <span>
                {t('fishingOverlay.goldLabel')} <strong className="text-amber-300">{vm.rarityCounts.gold}</strong> {t('fishingOverlay.unitFish')}
              </span>
              <span>
                {t('fishingOverlay.purpleLabel')} <strong className="text-purple-300">{vm.rarityCounts.purple}</strong> {t('fishingOverlay.unitFish')}
              </span>
              {vm.rarityCounts.radiant > 0 && (
                <span>
                  {t('fishingOverlay.radiantLabel')} <strong className="text-fuchsia-300">{vm.rarityCounts.radiant}</strong> {t('fishingOverlay.unitFish')}
                </span>
              )}
              <span>
                {t('fishingOverlay.normalLabel')} <strong className="text-slate-200">{vm.rarityCounts.normal}</strong> {t('fishingOverlay.unitFish')}
              </span>
            </div>
          </div>

          {/* 今日鱼种双栏明细 */}
          <div className="border-t border-white/10 pt-2">
            <div className="flex items-center justify-between text-[10px] text-slate-400 mb-1.5">
              <span>
                {t('fishingOverlay.todaySpecies', { species: vm.speciesCount, catches: vm.totalCatches })}
              </span>
              <span>{t('fishingOverlay.revenueFormula')}</span>
            </div>

            {visibleSpecies.length > 0 ? (
              <div className="grid grid-cols-2 gap-x-4">
                <div>
                  {leftSpecies.map((item) => (
                    <SpeciesRow key={item.name} item={item} />
                  ))}
                </div>
                <div>
                  {rightSpecies.map((item) => (
                    <SpeciesRow key={item.name} item={item} />
                  ))}
                </div>
              </div>
            ) : (
              <div className="py-2 text-center text-[11px] text-slate-400">
                {t('fishingOverlay.emptyToday')}
              </div>
            )}

            {hiddenSpeciesCount > 0 && (
              <div className="text-right text-[10px] text-slate-400 mt-1">
                {t('fishingOverlay.moreSpeciesHint', { n: hiddenSpeciesCount })}
              </div>
            )}
          </div>

          {/* 最新上鱼底栏 */}
          {vm.lastCatch && (
            <div className="flex items-center justify-between gap-2 border-t border-white/10 pt-2 text-[11px] tabular-nums">
              <div className="flex items-center gap-2 min-w-0">
                <span className="rounded bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300 shrink-0">
                  {t('fishingOverlay.latestBadge')}
                </span>
                <span className="text-slate-400 shrink-0">{vm.lastCatch.timeLabel}</span>
                <span
                  className={`truncate font-semibold ${
                    vm.lastCatch.rarity === 'gold'
                      ? 'text-amber-300'
                      : vm.lastCatch.rarity === 'purple'
                        ? 'text-purple-300'
                        : 'text-slate-100'
                  }`}
                >
                  {localizedCreatureName(vm.lastCatch.name, i18n.language || 'zh-CN')}
                </span>
                {vm.lastCatch.radiant && (
                  <span className="rounded bg-fuchsia-500/25 px-1 py-0.5 text-[9px] font-semibold text-fuchsia-200 shrink-0">
                    {t('fishingOverlay.radiantShort')}
                  </span>
                )}
                {vm.lastCatch.castNo > 0 && (
                  <span className="text-slate-400 shrink-0">{t('fishingOverlay.castNo', { n: vm.lastCatch.castNo })}</span>
                )}
              </div>
              {config.clickThroughLocked && (
                <span className="text-[10px] text-amber-300/80 shrink-0">{t('fishingOverlay.lockedAltHint')}</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
