import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import { toast } from 'sonner';
import {
  ArrowLeft,
  Bug,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Download,
  Fish,
  MoreHorizontal,
  RefreshCw,
  Search,
  Shell,
  Trash2,
  User,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { petitServerDayKey } from '@/stores/accountStateStore';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useOptionalShell } from '@/components/shell/ShellContext';
import { MobileNavTrigger } from '@/components/shell/MobileNavTrigger';
import { MobileSheet } from '@/components/shell/MobileSheet';
import { useExplorationStore } from '@/services/explorationService';
import { apiGet, apiPost } from '@/utils/backendApi';
import { isTauri } from '@/utils/paths';
import { calculateCatchRatePct } from '@/utils/fishingStats';
import { matchesPinyinText } from '@/utils/pinyinSearch';
import {
  calcCatchesPerHour,
  FishingReportPanel,
  formatDateTime,
  formatDuration,
  MODE_META,
  RadiantBadge,
  type FishingMode,
  type FishingStatsResponse,
} from './FishingReportPanel';
import {
  countFishMapByRarity,
  getFishRarity,
  raritySortRank,
  type FishRarity,
} from '@/utils/fishRarity';
import {
  buildFishingStatsApiPath,
  buildFishingStatsExportFilename,
  formatFishingAccountOption,
  resolveClearAccountTarget,
  resolvePreferredAccountKey,
  sortFishingAccounts,
  type FishingClearTarget,
} from '@/utils/fishingAccounts';
import {
  calcWeightedUnitPrice,
  estimateFishingProfit,
  formatDough,
  formatUnitDough,
  loadFishingProfitSettings,
  lookupFishPriceInfo,
  saveFishingProfitSettings,
  type FishingProfitSettings,
} from '@/utils/fishingProfit';
import { ConfirmDialog } from './ConfirmDialog';
import { FishingProfitCard } from './FishingProfitCard';
import { HarvestOverviewPanel } from './HarvestOverviewPanel';
import { HarvestReportPanel } from './HarvestReportPanel';
import { Segmented } from './ui/FeaturePage';
import {
  buildHarvestStatsApiPath,
  buildHarvestStatsExportFilename,
  HARVEST_KIND_META,
  mergeStatsAccounts,
  type HarvestKind,
  type HarvestStatsResponse,
  type StatsReportKind,
} from '@/utils/harvestStats';

const MODE_ORDER: readonly FishingMode[] = ['coastal', 'bazaar_bridge', 'inland_lake', 'spot', 'assist'];
type SpeciesRarityFilter = 'all' | 'rare' | 'gold' | 'purple' | 'radiant';

function companionDays(firstIso?: string | null, activeDaysCount = 0): number {
  if (!firstIso) return activeDaysCount;
  const start = new Date(firstIso);
  if (Number.isNaN(start.getTime())) return activeDaysCount;
  const diffDays = Math.floor((Date.now() - start.getTime()) / (24 * 3600 * 1000)) + 1;
  return Math.max(1, activeDaysCount, diffDays);
}

export function TaskStatsPage({ onClose }: { onClose: () => void }) {
  const shell = useOptionalShell();
  const isDesktopShell = Boolean(shell);
  const tauriRuntime = isTauri();
  const todayKey = petitServerDayKey();
  const anyTaskRunning = useAppStore((state) => state.instances.some((inst) => inst.isRunning));
  const assistRunning = useExplorationStore((state) => state.enabled && state.status === 'running');
  const liveActive = anyTaskRunning || assistRunning;

  const [activeTab, setActiveTab] = useState<'daily' | 'overview'>('daily');
  const [reportKind, setReportKind] = useState<StatsReportKind>('fish');
  const [monthKey, setMonthKey] = useState<string>(() => todayKey.slice(0, 7));
  const [selectedDay, setSelectedDay] = useState<string>(todayKey);
  const [pendingClearTarget, setPendingClearTarget] = useState<
    (FishingClearTarget & { reportKind: StatsReportKind }) | null
  >(null);
  const [data, setData] = useState<FishingStatsResponse | null>(null);
  const [harvestData, setHarvestData] = useState<HarvestStatsResponse | null>(null);
  const [selectedAccountKey, setSelectedAccountKey] = useState<string | null>(null);
  const selectedAccountKeyRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const [harvestError, setHarvestError] = useState('');
  const [speciesQuery, setSpeciesQuery] = useState('');
  const [speciesSort, setSpeciesSort] = useState<'count' | 'rarity' | 'recent'>('count');
  const [speciesRarityFilter, setSpeciesRarityFilter] = useState<SpeciesRarityFilter>('all');
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  useEffect(() => {
    if (!isMobile && mobileMoreOpen) {
      setMobileMoreOpen(false);
    }
  }, [isMobile, mobileMoreOpen]);

  const [profitSettings, setProfitSettings] = useState<FishingProfitSettings>(() =>
    loadFishingProfitSettings(),
  );
  const handleChangeProfitSettings = useCallback((next: FishingProfitSettings) => {
    setProfitSettings(next);
    saveFishingProfitSettings(next);
  }, []);

  const fetchStatsByKey = useCallback(async (accountKey: string | null) => {
    return isTauri()
      ? await invoke<FishingStatsResponse>('get_fishing_stats', { accountKey })
      : await apiGet<FishingStatsResponse>(buildFishingStatsApiPath('/fishing-stats', accountKey));
  }, []);

  const fetchHarvestStatsByKey = useCallback(async (accountKey: string | null) => {
    return isTauri()
      ? await invoke<HarvestStatsResponse>('get_harvest_stats', { accountKey })
      : await apiGet<HarvestStatsResponse>(buildHarvestStatsApiPath('/harvest-stats', accountKey));
  }, []);

  const foregroundLoadSeqRef = useRef(0);

  const loadStats = useCallback(
    async (silent = false, targetAccountKey?: string | null) => {
      const seq = ++requestSeqRef.current;
      const fgSeq = silent ? foregroundLoadSeqRef.current : ++foregroundLoadSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const requestedKey =
          targetAccountKey !== undefined ? targetAccountKey : selectedAccountKeyRef.current;
        const [fishSettled, harvestSettled] = await Promise.allSettled([
          fetchStatsByKey(requestedKey),
          fetchHarvestStatsByKey(requestedKey),
        ]);
        if (seq !== requestSeqRef.current) return;

        let fishRes = fishSettled.status === 'fulfilled' ? fishSettled.value : null;
        let harvestRes = harvestSettled.status === 'fulfilled' ? harvestSettled.value : null;

        const mergedAccounts = mergeStatsAccounts(fishRes?.accounts, harvestRes?.accounts);
        const preferredKey = resolvePreferredAccountKey(
          mergedAccounts,
          requestedKey,
          fishRes?.selected_key ?? harvestRes?.selected_key,
        );

        const refetchFish = fishRes !== null && preferredKey !== fishRes.selected_key;
        const refetchHarvest = harvestRes !== null && preferredKey !== harvestRes.selected_key;
        if (refetchFish || refetchHarvest) {
          const [fishRetry, harvestRetry] = await Promise.allSettled([
            refetchFish ? fetchStatsByKey(preferredKey) : Promise.resolve(fishRes),
            refetchHarvest ? fetchHarvestStatsByKey(preferredKey) : Promise.resolve(harvestRes),
          ]);
          if (seq !== requestSeqRef.current) return;
          if (fishRetry.status === 'fulfilled' && fishRetry.value) fishRes = fishRetry.value;
          if (harvestRetry.status === 'fulfilled' && harvestRetry.value) harvestRes = harvestRetry.value;
        }

        const resolvedKey = fishRes?.selected_key ?? harvestRes?.selected_key ?? preferredKey;
        selectedAccountKeyRef.current = resolvedKey;
        setSelectedAccountKey(resolvedKey);

        if (fishRes) {
          setData(fishRes);
          setError('');
        } else if (fishSettled.status === 'rejected') {
          setError(String(fishSettled.reason));
        }
        if (harvestRes) {
          setHarvestData(harvestRes);
          setHarvestError('');
        } else if (harvestSettled.status === 'rejected') {
          setHarvestError(String(harvestSettled.reason));
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(String(err));
      } finally {
        if (seq === requestSeqRef.current || (!silent && fgSeq === foregroundLoadSeqRef.current)) {
          setLoading(false);
        }
      }
    },
    [fetchHarvestStatsByKey, fetchStatsByKey],
  );

  const handleAccountChange = useCallback(
    (nextKey: string) => {
      setPendingClearTarget(null);
      selectedAccountKeyRef.current = nextKey;
      setSelectedAccountKey(nextKey);
      void loadStats(false, nextKey);
    },
    [loadStats],
  );

  const handleClear = useCallback(
    async (target: FishingClearTarget, targetReportKind: StatsReportKind = 'fish') => {
      const seq = ++requestSeqRef.current;
      setClearing(true);
      try {
        if (targetReportKind === 'fish') {
          const res = isTauri()
            ? await invoke<FishingStatsResponse>('clear_fishing_stats', {
                accountKey: target.key,
              })
            : await apiPost<FishingStatsResponse>(
                buildFishingStatsApiPath('/fishing-stats/clear', target.key),
                {},
              );
          if (seq === requestSeqRef.current) {
            selectedAccountKeyRef.current = res.selected_key;
            setSelectedAccountKey(res.selected_key);
            setData(res);
            setError('');
          }
          toast.success(
            target.label && target.isScoped
              ? `已清空「${target.label}」的本地钓鱼统计`
              : '已清空本地钓鱼统计',
          );
        } else {
          const res = isTauri()
            ? await invoke<HarvestStatsResponse>('clear_harvest_stats', {
                accountKey: target.key,
                kind: targetReportKind,
              })
            : await apiPost<HarvestStatsResponse>(
                buildHarvestStatsApiPath('/harvest-stats/clear', target.key, targetReportKind),
                {},
              );
          if (seq === requestSeqRef.current) {
            setHarvestData(res);
            setHarvestError('');
          }
          const kindLabel = HARVEST_KIND_META[targetReportKind].clearLabel;
          toast.success(
            target.label && target.isScoped
              ? `已清空「${target.label}」的本地${kindLabel}`
              : `已清空本地${kindLabel}`,
          );
        }
      } catch (err) {
        toast.error(`清空失败：${String(err)}`);
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
        setClearing(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadStats();
    if (!isTauri()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    for (const evt of ['fishing-stats-changed', 'harvest-stats-changed']) {
      void listen(evt, () => {
        if (!disposed) void loadStats(true);
      }).then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      });
    }
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [loadStats]);

  // 钓鱼任务或常驻辅助运行中时每 5 秒轻量刷新一次，实时展示最新渔获
  useEffect(() => {
    if (!liveActive) return;
    const timer = window.setInterval(() => {
      void loadStats(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [liveActive, loadStats]);

  const totals = data?.stats?.totals;
  const totalCatches = totals?.total_catches ?? 0;
  const totalCasts = totals?.total_casts ?? 0;
  const totalGold = totals?.total_gold_catches ?? 0;
  const totalRadiant = totals?.total_radiant_catches ?? 0;
  const totalNew = totals?.total_new_catches ?? 0;
  const totalDuration = totals?.total_duration_secs ?? 0;
  const totalSessions = totals?.total_sessions ?? 0;
  const activeDays = totals?.active_days ?? 0;
  const bestCph = totals?.best_catches_per_hour ?? 0;
  const avgCph = calcCatchesPerHour(totalCatches, totalDuration);
  const catchRate = calculateCatchRatePct(totalCatches, totalCasts);
  const goldRate = totalCatches > 0 ? Math.round((totalGold / totalCatches) * 100) : 0;
  const daysWithUser = companionDays(totals?.first_recorded_at, activeDays);

  const allSpeciesRows = useMemo(() => {
    return Object.entries(totals?.fish ?? {}).map(([name, info]) => ({
      name,
      count: info.count ?? 0,
      radiantCount: info.radiant_count ?? 0,
      lastCaughtAt: info.last_caught_at ?? null,
      rarity: getFishRarity(name, info.rarity) as FishRarity,
    }));
  }, [totals?.fish]);

  const raritySummary = useMemo(() => {
    let goldCount = 0;
    let purpleCount = 0;
    let goldSpecies = 0;
    let purpleSpecies = 0;
    for (const item of allSpeciesRows) {
      if (item.rarity === 'gold') {
        goldCount += item.count;
        goldSpecies += 1;
      } else if (item.rarity === 'purple') {
        purpleCount += item.count;
        purpleSpecies += 1;
      }
    }
    return {
      goldCount: Math.max(goldCount, totals?.total_gold_rarity_catches ?? 0),
      purpleCount: Math.max(purpleCount, totals?.total_purple_catches ?? 0),
      goldSpecies,
      purpleSpecies,
    };
  }, [allSpeciesRows, totals?.total_gold_rarity_catches, totals?.total_purple_catches]);

  const speciesRows = useMemo(() => {
    const query = speciesQuery.trim().toLowerCase();
    const filtered = allSpeciesRows.filter((item) => {
      if (speciesRarityFilter === 'rare' && item.rarity === 'normal') return false;
      if (speciesRarityFilter === 'gold' && item.rarity !== 'gold') return false;
      if (speciesRarityFilter === 'purple' && item.rarity !== 'purple') return false;
      if (speciesRarityFilter === 'radiant' && item.radiantCount <= 0) return false;
      if (query && !matchesPinyinText(item.name, query)) return false;
      return true;
    });
    return filtered.sort((a, b) => {
      if (speciesSort === 'rarity') {
        const ra = raritySortRank(a.rarity);
        const rb = raritySortRank(b.rarity);
        if (ra !== rb) return ra - rb;
      } else if (speciesSort === 'recent') {
        const ta = a.lastCaughtAt ?? '';
        const tb = b.lastCaughtAt ?? '';
        if (tb !== ta) return tb.localeCompare(ta);
      }
      return b.count - a.count || a.name.localeCompare(b.name, 'zh-CN');
    });
  }, [allSpeciesRows, speciesQuery, speciesRarityFilter, speciesSort]);

  const namedTotal = useMemo(
    () => Object.values(totals?.fish ?? {}).reduce((sum, item) => sum + (item.count ?? 0), 0),
    [totals?.fish],
  );

  const overviewProfitEstimate = useMemo(() => {
    const fishMap: Record<string, number> = {};
    const rarityMap: Record<string, string> = {};
    const radiantMap: Record<string, number> = {};
    for (const [name, info] of Object.entries(totals?.fish ?? {})) {
      if ((info.count ?? 0) > 0) fishMap[name] = info.count;
      if (info.rarity) rarityMap[name] = info.rarity;
      if ((info.radiant_count ?? 0) > 0) radiantMap[name] = info.radiant_count!;
    }
    return estimateFishingProfit(
      {
        fish: fishMap,
        fishRarity: rarityMap,
        radiantFish: radiantMap,
        unidentifiedCatches: totals?.total_unidentified_catches ?? 0,
        durationSecs: totalDuration,
      },
      profitSettings,
    );
  }, [profitSettings, totalDuration, totals?.fish, totals?.total_unidentified_catches]);

  const modeRarityTotals = useMemo(() => {
    const acc: Record<string, { gold: number; purple: number }> = {};
    for (const dayDoc of Object.values(data?.stats?.days ?? {})) {
      for (const session of dayDoc.sessions ?? []) {
        const mode = String(session.mode || 'spot');
        const bucket = acc[mode] ?? { gold: 0, purple: 0 };
        const rc = countFishMapByRarity(session.fish, session.fish_rarity ?? dayDoc.fish_rarity);
        bucket.gold += Math.max(rc.gold, session.gold_rarity_catches ?? 0);
        bucket.purple += Math.max(rc.purple, session.purple_catches ?? 0);
        acc[mode] = bucket;
      }
    }
    return acc;
  }, [data?.stats?.days]);

  const modeRows = useMemo(() => {
    const map = totals?.by_mode ?? {};
    return MODE_ORDER.filter((mode) => mode !== 'spot' || map.spot?.sessions || modeRarityTotals.spot).map((mode) => {
      const rec = map[mode] ?? {
        sessions: 0,
        completed: 0,
        casts: 0,
        catches: 0,
        gold_catches: 0,
        purple_catches: 0,
        gold_rarity_catches: 0,
        new_catches: 0,
        unidentified_catches: 0,
        eats: 0,
        escaped: 0,
        timeouts: 0,
        duration_secs: 0,
        last_run_at: null,
      };
      const rareCounts = modeRarityTotals[mode] ?? { gold: 0, purple: 0 };
      return {
        mode,
        meta: MODE_META[mode],
        record: rec,
        goldQuality: Math.max(rareCounts.gold, rec.gold_rarity_catches ?? 0),
        purpleQuality: Math.max(rareCounts.purple, rec.purple_catches ?? 0),
        cph: calcCatchesPerHour(rec.catches, rec.duration_secs),
        goldRate: rec.catches > 0 ? Math.round((rec.gold_catches / rec.catches) * 100) : 0,
      };
    });
  }, [modeRarityTotals, totals?.by_mode]);

  const sortedAccounts = useMemo(
    () => sortFishingAccounts(mergeStatsAccounts(data?.accounts, harvestData?.accounts)),
    [data?.accounts, harvestData?.accounts],
  );
  const activeAccountKey =
    selectedAccountKey ?? data?.selected_key ?? harvestData?.selected_key ?? 'default';
  const activeAccount = useMemo(
    () => sortedAccounts.find((acc) => acc.key === activeAccountKey) ?? null,
    [activeAccountKey, sortedAccounts],
  );

  const activeHarvestKind: HarvestKind | null = reportKind === 'fish' ? null : reportKind;
  const shoreLedger = harvestData?.stats?.kinds?.shore;
  const insectLedger = harvestData?.stats?.kinds?.insect;
  const activeHarvestLedger = activeHarvestKind
    ? harvestData?.stats?.kinds?.[activeHarvestKind]
    : undefined;

  const availableDayKeys = useMemo(() => {
    if (reportKind === 'fish') {
      return Object.keys(data?.stats?.days ?? {}).sort();
    }
    return Object.keys(activeHarvestLedger?.days ?? {}).sort();
  }, [activeHarvestLedger?.days, data?.stats?.days, reportKind]);

  const latestRecordedDay = availableDayKeys[availableDayKeys.length - 1];
  const hasAnyStats = availableDayKeys.length > 0 || totalCatches > 0 || totalSessions > 0;

  const clearTarget = useMemo(() => {
    if (reportKind === 'fish') {
      return resolveClearAccountTarget(data, activeAccountKey);
    }
    return resolveClearAccountTarget(harvestData, activeAccountKey);
  }, [activeAccountKey, data, harvestData, reportKind]);

  const reportBadges = useMemo(() => {
    if (activeTab === 'daily') {
      return {
        fish: data?.stats?.days?.[selectedDay]?.summary?.catches ?? 0,
        shore: shoreLedger?.days?.[selectedDay]?.summary?.catches ?? 0,
        insect: insectLedger?.days?.[selectedDay]?.summary?.catches ?? 0,
      };
    }
    return {
      fish: data?.stats?.totals?.total_catches ?? 0,
      shore: shoreLedger?.totals?.total_catches ?? 0,
      insect: insectLedger?.totals?.total_catches ?? 0,
    };
  }, [activeTab, data?.stats, insectLedger, selectedDay, shoreLedger]);

  const shiftMonth = (base: string, delta: number) => {
    const [y, m] = base.split('-').map(Number);
    const d = new Date(Date.UTC(y, (m || 1) - 1 + delta, 1));
    return d.toISOString().slice(0, 7);
  };
  const formatMonth = (base: string) => {
    const [y, m] = base.split('-').map(Number);
    return `${y} 年 ${m} 月`;
  };
  const handleExportJson = () => {
    if (!clearTarget) return;
    const payload =
      reportKind === 'fish'
        ? data?.stats
        : activeHarvestLedger
          ? {
              schema_version: harvestData?.stats?.schema_version ?? 1,
              scope: `harvest_stats:${reportKind}`,
              account_key: harvestData?.stats?.account_key ?? clearTarget.key,
              updated_at: harvestData?.stats?.updated_at ?? null,
              kind: reportKind,
              ...activeHarvestLedger,
            }
          : null;
    if (!payload) return;
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download =
      reportKind === 'fish'
        ? buildFishingStatsExportFilename(clearTarget.key, todayKey)
        : buildHarvestStatsExportFilename(reportKind, clearTarget.key, todayKey);
    a.click();
    URL.revokeObjectURL(url);
  };
  const openClearDialog = () => {
    if (!clearTarget) return;
    setPendingClearTarget({ ...clearTarget, reportKind });
  };
  const goToFlows = () => {
    if (shell) shell.navigateRootPage('main');
    else onClose();
  };
  const goToAssist = () => {
    if (shell) shell.navigateRootPage('assist');
  };

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-bg-canvas text-text-primary">
      {/* Chapter 8 Unified 56px Page Header (Mobile: compact 52px header + subbar for account/date controls) */}
      <header className="mp-page-header">
        <div className="mp-page-header-left">
          <MobileNavTrigger />
          {!isDesktopShell && (
            <button
              type="button"
              onClick={onClose}
              aria-label="返回主界面"
              className="rounded-lg p-1.5 hover:bg-bg-hover"
            >
              <ArrowLeft className="h-5 w-5 text-text-secondary" />
            </button>
          )}
          <div role="tablist" aria-label="统计视图" className="mp-rail min-w-0">
            <div className="mp-rail-scroll">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'daily'}
                onClick={() => setActiveTab('daily')}
                className={clsx('mp-rail-tab', activeTab === 'daily' && 'active')}
              >
                日报
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'overview'}
                onClick={() => setActiveTab('overview')}
                className={clsx('mp-rail-tab', activeTab === 'overview' && 'active')}
              >
                总览
              </button>
            </div>
          </div>

          {!isMobile && (sortedAccounts.length > 1 ? (
            <SelectDropdown
              ariaLabel="切换统计账号"
              value={activeAccountKey}
              onChange={handleAccountChange}
              align="start"
              minMenuWidth={200}
              className="min-w-[168px] max-w-[260px]"
              triggerClassName="!h-8 !rounded-[8px] !border-border-strong !bg-bg-elevated !px-2.5 !text-xs !font-semibold !text-text-primary"
              triggerLeading={<User className="h-3.5 w-3.5 shrink-0 text-accent" />}
              options={sortedAccounts.map((acc) => ({
                value: acc.key,
                label: formatFishingAccountOption(acc),
              }))}
            />
          ) : (
            activeAccount?.uid && (
              <span className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-border bg-bg-elevated px-2.5 text-xs font-medium text-text-secondary tabular-nums">
                <User className="h-3.5 w-3.5 text-accent" />
                <span>{activeAccount.label}</span>
              </span>
            )
          ))}

          {!isMobile && liveActive && (
            <span className="mp-pill mp-pill-accent shrink-0">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" />
              实时同步中
            </span>
          )}
        </div>

        <div className="mp-page-header-right">
          {isMobile ? (
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void loadStats()}
                disabled={loading}
                aria-label={t('redesign.mobile.refreshStats', '刷新统计')}
                title={t('redesign.mobile.refreshStats', '刷新统计')}
                className="w-9 h-9 rounded-[8px] border border-border-strong bg-bg-elevated text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex items-center justify-center shrink-0 shadow-[var(--mp-shadow-ctrl)] transition-colors disabled:opacity-50"
              >
                <RefreshCw className={clsx('w-4 h-4', loading && 'animate-spin')} />
              </button>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(true)}
                aria-label={t('redesign.mobile.moreActions', '更多操作')}
                title={t('redesign.mobile.moreActions', '更多操作')}
                className="w-9 h-9 rounded-[8px] border border-border-strong bg-bg-elevated text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex items-center justify-center shrink-0 shadow-[var(--mp-shadow-ctrl)] transition-colors"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <>
              {activeTab === 'daily' && (
                <>
                  <div className="inline-flex h-8 items-center gap-1 rounded-[8px] border border-border bg-bg-elevated px-1 shadow-[var(--mp-shadow-ctrl)]">
                    <button
                      type="button"
                      onClick={() => setMonthKey((prev) => shiftMonth(prev, -1))}
                      aria-label="上个月"
                      className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <span className="inline-flex items-center gap-1.5 px-1.5 text-[13px] font-semibold tabular-nums text-text-primary whitespace-nowrap">
                      <Calendar className="h-3.5 w-3.5 text-text-muted" />
                      <span>{formatMonth(monthKey)}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setMonthKey((prev) => shiftMonth(prev, 1))}
                      aria-label="下个月"
                      className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setMonthKey(todayKey.slice(0, 7));
                      setSelectedDay(todayKey);
                    }}
                    className="mp-btn mp-btn-sm"
                  >
                    今天
                  </button>
                  {latestRecordedDay && latestRecordedDay !== selectedDay && (
                    <button
                      type="button"
                      onClick={() => {
                        setMonthKey(latestRecordedDay.slice(0, 7));
                        setSelectedDay(latestRecordedDay);
                      }}
                      className="mp-btn mp-btn-sm hidden xl:inline-flex"
                    >
                      最近记录
                    </button>
                  )}
                  <span className="w-px h-4 bg-border-strong mx-0.5" aria-hidden="true" />
                  <button
                    type="button"
                    onClick={handleExportJson}
                    disabled={loading || !availableDayKeys.length || !clearTarget}
                    title={`导出本地${reportKind === 'fish' ? '钓鱼' : HARVEST_KIND_META[reportKind].shortLabel}统计 JSON`}
                    className="mp-btn mp-btn-sm"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>导出</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => void loadStats()}
                disabled={loading}
                className="mp-btn mp-btn-sm"
              >
                <RefreshCw className={clsx('h-3.5 w-3.5', loading && 'animate-spin')} />
                <span>刷新</span>
              </button>
              <button
                type="button"
                onClick={openClearDialog}
                disabled={clearing || loading || !availableDayKeys.length || !clearTarget}
                className="mp-btn mp-btn-sm mp-btn-ghost text-error"
              >
                清空统计
              </button>
            </>
          )}
        </div>
      </header>

      {/* 报告类型切换条：渔获报告 / 赶海报告 / 捕虫报告 */}
      <div className="shrink-0 border-b border-border bg-bg-elevated/60 px-3 py-2 md:px-6 flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="报告分类"
          className="inline-flex items-center gap-1 rounded-[9px] border border-border bg-bg-canvas p-0.5 shadow-[var(--mp-shadow-ctrl)]"
        >
          {(
            [
              { id: 'fish', label: '渔获报告', icon: Fish, count: reportBadges.fish },
              { id: 'shore', label: '赶海报告', icon: Shell, count: reportBadges.shore },
              { id: 'insect', label: '捕虫报告', icon: Bug, count: reportBadges.insect },
            ] as const
          ).map(({ id, label, icon: Icon, count }) => {
            const active = reportKind === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setReportKind(id)}
                className={clsx(
                  'inline-flex h-7 items-center gap-1.5 rounded-[7px] px-2.5 text-xs font-medium transition-colors whitespace-nowrap',
                  active
                    ? 'bg-bg-elevated text-text-primary font-semibold shadow-sm border border-border'
                    : 'text-text-secondary hover:text-text-primary border border-transparent',
                )}
              >
                <Icon className={clsx('h-3.5 w-3.5 shrink-0', active ? 'text-accent' : 'text-text-muted')} />
                <span>{label}</span>
                {count > 0 && (
                  <span
                    className={clsx(
                      'rounded-full px-1.5 py-0.2 text-[10px] tabular-nums',
                      active
                        ? 'bg-[var(--mp-accent-soft)] text-accent font-semibold'
                        : 'bg-bg-hover text-text-muted',
                    )}
                  >
                    {count.toLocaleString('zh-CN')}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {!isMobile && reportKind !== 'fish' && (
          <span className="text-xs text-text-muted">
            常驻被动监测左侧获得提示与焕彩对白，手动与辅助捕捉均会自动入账
          </span>
        )}
      </div>

      {/* Mobile Subbar: Account selector + Live badge + Month stepper */}
      {isMobile && (sortedAccounts.length > 1 || activeAccount?.uid || liveActive || activeTab === 'daily') && (
        <div className="shrink-0 px-3 py-2 border-b border-border bg-bg-canvas flex flex-wrap items-center justify-between gap-2">
          {(sortedAccounts.length > 1 || activeAccount?.uid || liveActive) && (
            <div className="flex items-center gap-2 min-w-0">
              {sortedAccounts.length > 1 ? (
                <SelectDropdown
                  ariaLabel="切换统计账号"
                  value={activeAccountKey}
                  onChange={handleAccountChange}
                  align="start"
                  minMenuWidth={180}
                  className="max-w-[180px] min-w-[128px]"
                  triggerClassName="!h-8 !rounded-[8px] !border-border-strong !bg-bg-elevated !px-2 !text-xs !font-semibold !text-text-primary"
                  triggerLeading={<User className="h-3.5 w-3.5 shrink-0 text-accent" />}
                  options={sortedAccounts.map((acc) => ({
                    value: acc.key,
                    label: formatFishingAccountOption(acc),
                  }))}
                />
              ) : (
                activeAccount?.uid && (
                  <span className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-border bg-bg-elevated px-2 text-xs font-medium text-text-secondary tabular-nums truncate max-w-[150px]">
                    <User className="h-3.5 w-3.5 text-accent shrink-0" />
                    <span className="truncate">{activeAccount.label}</span>
                  </span>
                )
              )}
              {liveActive && (
                <span className="mp-pill mp-pill-accent shrink-0">
                  <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                  实时
                </span>
              )}
            </div>
          )}

          {activeTab === 'daily' && (
            <div
              className={clsx(
                'flex items-center gap-1.5 shrink-0',
                !(sortedAccounts.length > 1 || activeAccount?.uid || liveActive) && 'w-full justify-between',
              )}
            >
              <div className="inline-flex h-8 items-center gap-0.5 rounded-[8px] border border-border bg-bg-elevated px-1 shadow-[var(--mp-shadow-ctrl)]">
                <button
                  type="button"
                  onClick={() => setMonthKey((prev) => shiftMonth(prev, -1))}
                  aria-label="上个月"
                  className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="inline-flex items-center gap-1 px-1 text-xs font-semibold tabular-nums text-text-primary whitespace-nowrap">
                  <span>{formatMonth(monthKey)}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setMonthKey((prev) => shiftMonth(prev, 1))}
                  aria-label="下个月"
                  className="w-6 h-6 rounded-[4px] inline-flex items-center justify-center text-text-secondary hover:bg-bg-hover"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setMonthKey(todayKey.slice(0, 7));
                  setSelectedDay(todayKey);
                }}
                className="mp-btn mp-btn-sm !px-2"
              >
                今天
              </button>
              {latestRecordedDay && latestRecordedDay !== selectedDay && (
                <button
                  type="button"
                  onClick={() => {
                    setMonthKey(latestRecordedDay.slice(0, 7));
                    setSelectedDay(latestRecordedDay);
                  }}
                  className="mp-btn mp-btn-sm !px-2"
                >
                  最近记录
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Mobile Overflow Sheet */}
      {isMobile && mobileMoreOpen && (
        <MobileSheet
          open
          onClose={() => setMobileMoreOpen(false)}
          title={t('redesign.mobile.statsActions', '统计操作')}
        >
          <div className="divide-y divide-border py-1">
            {activeTab === 'daily' && (
              <button
                type="button"
                disabled={loading || !availableDayKeys.length || !clearTarget}
                onClick={() => {
                  setMobileMoreOpen(false);
                  handleExportJson();
                }}
                className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 text-left"
              >
                <Download className="w-4 h-4 text-text-secondary shrink-0" />
                <span>
                  导出本地{reportKind === 'fish' ? '钓鱼' : HARVEST_KIND_META[reportKind].shortLabel}统计 JSON
                </span>
              </button>
            )}
            <button
              type="button"
              disabled={clearing || loading || !availableDayKeys.length || !clearTarget}
              onClick={() => {
                setMobileMoreOpen(false);
                openClearDialog();
              }}
              className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-error hover:bg-error/10 disabled:opacity-45 text-left"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              <span>清空统计</span>
            </button>
          </div>
        </MobileSheet>
      )}

      {/* 主滚动区域 */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3 md:px-6 md:py-5 flex flex-col">
        {activeTab === 'daily' ? (
          reportKind === 'fish' ? (
            <FishingReportPanel
              key={activeAccountKey}
              data={data}
              expectedAccountKey={activeAccountKey}
              loading={loading}
              error={error}
              onRefresh={() => void loadStats()}
              onClear={(target) => handleClear(target, 'fish')}
              clearing={clearing}
              monthKey={monthKey}
              onMonthKeyChange={setMonthKey}
              selectedDay={selectedDay}
              onSelectedDayChange={setSelectedDay}
              hideToolbar
              onNavigateFlows={goToFlows}
              onNavigateAssist={goToAssist}
              canOpenAssist={tauriRuntime}
              profitSettings={profitSettings}
              onChangeProfitSettings={handleChangeProfitSettings}
            />
          ) : (
            <HarvestReportPanel
              key={`${reportKind}:${activeAccountKey}`}
              kind={reportKind}
              ledger={activeHarvestLedger}
              loading={loading}
              error={harvestError}
              monthKey={monthKey}
              selectedDay={selectedDay}
              onSelectedDayChange={setSelectedDay}
              onNavigateAssist={goToAssist}
              canOpenAssist={tauriRuntime}
              profitSettings={profitSettings}
              onChangeProfitSettings={handleChangeProfitSettings}
            />
          )
        ) : reportKind !== 'fish' ? (
          <HarvestOverviewPanel
            kind={reportKind}
            ledger={activeHarvestLedger}
            loading={loading}
            hasData={Boolean(harvestData)}
            availableDaysCount={availableDayKeys.length}
            speciesQuery={speciesQuery}
            onSpeciesQueryChange={setSpeciesQuery}
            speciesRarityFilter={speciesRarityFilter}
            onSpeciesRarityFilterChange={setSpeciesRarityFilter}
            speciesSort={speciesSort}
            onSpeciesSortChange={setSpeciesSort}
            profitSettings={profitSettings}
            onChangeProfitSettings={handleChangeProfitSettings}
            canOpenAssist={tauriRuntime}
            onNavigateAssist={goToAssist}
          />
        ) : (
          <div className="w-full flex flex-col gap-4 shrink-0 lg:flex-1 lg:min-h-0">
            {/* 4 张核心 KPI 白卡（去多余图标，#107 焕彩为 0 常驻） */}
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 shrink-0">
              <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
                <span className="text-xs font-medium text-text-muted">累计渔获</span>
                <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
                  <span>{totalCatches.toLocaleString('zh-CN')}</span>
                  <span className="text-[13px] font-medium text-text-secondary">条</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted tabular-nums">
                  <span className="font-semibold text-[#b45309] dark:text-amber-300">
                    金色 {raritySummary.goldCount.toLocaleString('zh-CN')}
                  </span>
                  <span>·</span>
                  <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
                    紫色 {raritySummary.purpleCount.toLocaleString('zh-CN')}
                  </span>
                  <span>·</span>
                  <span className="font-semibold text-[#c026d3] dark:text-fuchsia-300">
                    焕彩 {totalRadiant.toLocaleString('zh-CN')}
                  </span>
                  {totalGold > 0 && (
                    <>
                      <span>·</span>
                      <span>
                        金边 {totalGold.toLocaleString('zh-CN')}（{goldRate}%）
                      </span>
                    </>
                  )}
                  {totalNew > 0 && (
                    <>
                      <span>·</span>
                      <span>新图鉴 {totalNew}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
                <span className="text-xs font-medium text-text-muted">累计垂钓时长与效率</span>
                <div className="text-lg sm:text-2xl font-bold leading-6 sm:leading-7 tabular-nums text-text-primary">
                  {formatDuration(totalDuration)}
                </div>
                <div className="text-xs text-text-muted tabular-nums">
                  {avgCph > 0
                    ? `平均 ${avgCph} 条/时 · 单轮最佳 ${bestCph > 0 ? `${bestCph} 条/时` : '—'}`
                    : '平均 0 条/时 · 单轮最佳 0 条/时'}
                </div>
              </div>

              <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
                <span className="text-xs font-medium text-text-muted">相伴与垂钓场次</span>
                <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
                  <span>{totalSessions.toLocaleString('zh-CN')}</span>
                  <span className="text-[13px] font-medium text-text-secondary">次垂钓</span>
                </div>
                <div className="text-xs text-text-muted tabular-nums">
                  {activeDays > 0
                    ? `已记录 ${daysWithUser} 天（活跃 ${activeDays} 天）· 收竿率 ${catchRate}%`
                    : '已记录 0 天（活跃 0 天）· 收竿率 0%'}
                </div>
              </div>

              <div className="mp-card p-3 sm:p-4 flex flex-col gap-2">
                <span className="text-xs font-medium text-text-muted">已识别鱼种收藏</span>
                <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
                  <span>{Object.keys(totals?.fish ?? {}).length}</span>
                  <span className="text-[13px] font-medium text-text-secondary">种</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted tabular-nums">
                  <span className="font-semibold text-[#b45309] dark:text-amber-300">
                    金色 {raritySummary.goldSpecies} 种
                  </span>
                  <span>·</span>
                  <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
                    紫色 {raritySummary.purpleSpecies} 种
                  </span>
                  <span>·</span>
                  <span>已识别 {namedTotal.toLocaleString('zh-CN')} 条</span>
                </div>
              </div>
            </div>

            {!loading && !hasAnyStats ? (
              <section className="flex-1 min-h-56 rounded-[8px] border border-dashed border-border-strong bg-bg-elevated flex flex-col items-center justify-center text-center gap-3 p-8">
                <h2 className="text-base font-bold text-text-primary">暂无钓鱼统计记录</h2>
                <p className="text-[13px] leading-5 text-text-muted max-w-[440px]">
                  开始运行鱼塘钓鱼、海岸巡逻、街市绕桥或常驻自动提竿后，这里会自动累计每日战报、紫金与焕彩产出、以及全周期鱼种排行。
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button type="button" onClick={goToFlows} className="mp-btn mp-btn-sm mp-btn-primary">
                    前往自动流配置钓鱼任务
                  </button>
                  {tauriRuntime && (
                    <button type="button" onClick={goToAssist} className="mp-btn mp-btn-sm">
                      打开常驻辅助
                    </button>
                  )}
                </div>
              </section>
            ) : (
              <>
                {/* 累计收益估算白卡 */}
                <FishingProfitCard
                  title="累计渔获收益估算"
                  estimate={overviewProfitEstimate}
                  settings={profitSettings}
                  onChangeSettings={handleChangeProfitSettings}
                  emptyHint="暂无可估价的已识别鱼种，开启鱼名识别后将自动估算累计直卖与时鱼汤收益。"
                />

                {/* 全周期鱼种排行榜白卡（4 列 .mp-table，符合 stats-01-overview.html） */}
                <section className="mp-card flex flex-col shrink-0">
                  <div className="mp-card-head flex-wrap">
                    <h2 className="mp-card-title">全周期鱼种排行榜</h2>
                    <div className="flex flex-wrap items-center gap-2 min-w-0 w-full sm:w-auto">
                      <div className="relative w-full sm:w-44">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                        <input
                          type="text"
                          value={speciesQuery}
                          onChange={(e) => setSpeciesQuery(e.target.value)}
                          placeholder="搜索鱼种名称或拼音"
                          className="w-full h-8 rounded-[8px] border border-border-strong bg-bg-elevated pl-8 pr-2.5 text-xs text-text-primary outline-none focus:border-accent"
                        />
                      </div>
                      <Segmented
                        label="品质筛选"
                        value={speciesRarityFilter}
                        onChange={setSpeciesRarityFilter}
                        options={
                          [
                            ['all', '全部'],
                            ['rare', '紫·金'],
                            ['gold', '金色'],
                            ['purple', '紫色'],
                            ['radiant', '焕彩'],
                          ] as const
                        }
                      />
                      <Segmented
                        label="鱼种排序"
                        value={speciesSort}
                        onChange={setSpeciesSort}
                        options={
                          [
                            ['count', '按数量'],
                            ['rarity', '按品质'],
                            ['recent', '按最近'],
                          ] as const
                        }
                      />
                    </div>
                  </div>

                  {loading && !data ? (
                    <div className="py-10 text-center text-sm text-text-muted">正在读取统计数据…</div>
                  ) : speciesRows.length === 0 ? (
                    <div className="p-8 text-center text-xs text-text-muted">
                      {speciesQuery || speciesRarityFilter !== 'all'
                        ? '当前搜索或品质筛选条件下暂无匹配的鱼种记录。'
                        : '暂无鱼种统计记录。'}
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="mp-table table-fixed w-full min-w-[600px]">
                        <colgroup>
                          <col className="w-[34%]" />
                          <col className="w-[18%]" />
                          <col className="w-[24%]" />
                          <col className="w-[24%]" />
                        </colgroup>
                        <thead>
                          <tr>
                            <th className="!pl-4">鱼种名称</th>
                            <th>稀有度</th>
                            <th className="r">累计数量 / 占比</th>
                            <th className="r !pr-4">最近钓获</th>
                          </tr>
                        </thead>
                        <tbody>
                          {speciesRows.map((row) => {
                            const sharePct =
                              namedTotal > 0 ? Math.round((row.count / namedTotal) * 1000) / 10 : 0;
                            const priceInfo = lookupFishPriceInfo(row.name, row.rarity);
                            const unitWeighted = priceInfo
                              ? calcWeightedUnitPrice(priceInfo.sellPrices, profitSettings.starWeights)
                              : null;
                            const rowPriceTitle = priceInfo && unitWeighted !== null
                              ? `${row.name} · 加权单价约 ${formatUnitDough(unitWeighted)} 碎钱（1★${priceInfo.sellPrices[0]} / 2★${priceInfo.sellPrices[1]} / 3★${priceInfo.sellPrices[2]}）· 累计约 ${formatDough(unitWeighted * row.count)} 碎钱`
                              : undefined;
                            return (
                              <tr key={row.name} title={rowPriceTitle}>
                                <td className="!pl-4">
                                  <span className="inline-flex items-center gap-2 font-medium text-text-primary">
                                    <span>{row.name}</span>
                                    <RadiantBadge count={row.radiantCount} />
                                  </span>
                                </td>
                                <td>
                                  <span
                                    className={clsx(
                                      'mp-pill',
                                      row.rarity === 'gold'
                                        ? 'mp-pill-gold'
                                        : row.rarity === 'purple'
                                          ? 'mp-pill-purple'
                                          : 'mp-pill-neutral',
                                    )}
                                  >
                                    {row.rarity === 'gold'
                                      ? '金色'
                                      : row.rarity === 'purple'
                                        ? '紫色'
                                        : '普通'}
                                  </span>
                                </td>
                                <td className="r tabular-nums">
                                  <span className="font-semibold text-text-primary">
                                    {row.count.toLocaleString('zh-CN')}
                                  </span>
                                  <span className="inline-block w-12 text-xs text-text-muted ml-2">
                                    {sharePct}%
                                  </span>
                                </td>
                                <td className="r !pr-4 font-mono text-xs text-text-muted tabular-nums">
                                  {formatDateTime(row.lastCaughtAt)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                {/* 分模式效率对比 */}
                <section className="mp-card shrink-0">
                  <div className="mp-card-head flex-wrap">
                    <h2 className="mp-card-title">各钓鱼模式统计对比</h2>
                    {totals?.first_recorded_at && (
                      <span className="text-xs text-text-muted tabular-nums">
                        首次记录：{formatDateTime(totals.first_recorded_at)}
                      </span>
                    )}
                  </div>

                  <div className="divide-y divide-border">
                    {modeRows.map(
                      ({ mode, meta, record, goldQuality, purpleQuality, cph, goldRate: modeGoldRate }) => (
                        <div
                          key={mode}
                          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="mp-pill mp-pill-accent">{meta.shortLabel}</span>
                              <span className="font-medium text-text-primary">{meta.label}</span>
                              <span className="mp-pill mp-pill-neutral">{record.sessions} 次</span>
                            </div>
                            <p className="mt-1 text-xs text-text-muted">{meta.desc}</p>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-text-secondary">
                            <span>
                              钓获{' '}
                              <strong className="font-semibold text-text-primary">
                                {record.catches.toLocaleString('zh-CN')}
                              </strong>{' '}
                              条
                            </span>
                            {goldQuality > 0 && (
                              <span className="font-semibold text-[#b45309] dark:text-amber-300">
                                金色 {goldQuality.toLocaleString('zh-CN')}
                              </span>
                            )}
                            {purpleQuality > 0 && (
                              <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
                                紫色 {purpleQuality.toLocaleString('zh-CN')}
                              </span>
                            )}
                            {(record.radiant_catches ?? 0) > 0 && (
                              <span className="font-semibold text-[#c026d3] dark:text-fuchsia-300">
                                焕彩 {record.radiant_catches!.toLocaleString('zh-CN')}
                              </span>
                            )}
                            {record.gold_catches > 0 && (
                              <span>
                                金边 {record.gold_catches}（{modeGoldRate}%）
                              </span>
                            )}
                            {cph > 0 && <span>{cph} 条/时</span>}
                            <span>耗时 {formatDuration(record.duration_secs)}</span>
                            <span className="text-text-muted">
                              最近：{formatDateTime(record.last_run_at)}
                            </span>
                          </div>
                        </div>
                      ),
                    )}
                  </div>
                </section>
              </>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={pendingClearTarget !== null}
        title={
          pendingClearTarget?.reportKind && pendingClearTarget.reportKind !== 'fish'
            ? `清空本地${HARVEST_KIND_META[pendingClearTarget.reportKind].clearLabel}`
            : '清空本地钓鱼统计'
        }
        message={
          pendingClearTarget?.reportKind && pendingClearTarget.reportKind !== 'fish'
            ? pendingClearTarget.isScoped && pendingClearTarget.label
              ? `确定要清空「${pendingClearTarget.label}」的本地${HARVEST_KIND_META[pendingClearTarget.reportKind].clearLabel}记录吗？不会影响其他分类或其他账号的记录，此操作无法撤销，建议先点击「导出」备份。`
              : `确定要清空所有本地${HARVEST_KIND_META[pendingClearTarget.reportKind].clearLabel}记录吗？不会影响其他分类的记录，此操作无法撤销，建议先点击「导出」备份。`
            : pendingClearTarget?.isScoped && pendingClearTarget.label
              ? `确定要清空「${pendingClearTarget.label}」的本地钓鱼统计记录吗？不会影响其他账号的记录，此操作无法撤销，建议先点击「导出」备份。`
              : '确定要清空所有本地钓鱼统计记录吗？此操作无法撤销，建议先点击「导出」备份。'
        }
        confirmText="确认清空"
        cancelText="取消"
        destructive
        onConfirm={() => {
          const target = pendingClearTarget;
          setPendingClearTarget(null);
          if (target) {
            void handleClear(target, target.reportKind);
          }
        }}
        onCancel={() => setPendingClearTarget(null)}
      />
    </div>
  );
}
