import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { command, query, watchJournal } from '@/services/hostClient';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import { toast } from 'sonner';
import {
  ArrowLeft,
  Bug,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Download,
  Fish,
  Gauge,
  MoreHorizontal,
  RefreshCw,
  Search,
  Shell,
  Sparkles,
  Trash2,
  User,
  UserX,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { petitServerDayKey } from '@/stores/accountStateStore';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useOptionalShell } from '@/components/shell/ShellContext';
import { MobileSheet } from '@/components/shell/MobileSheet';
import { useExplorationStore } from '@/services/explorationService';
import { isTauri } from '@/utils/paths';
import { calculateCatchRatePct } from '@/utils/fishingStats';
import { matchesPinyinText } from '@/utils/pinyinSearch';
import { matchesHandbookQuery } from '@/utils/handbook';
import { findFishCreatureId, localizedCreatureName } from '@/utils/handbookCreatures';
import { aggregateHourlyFromDays, buildHourlySeries } from '@/utils/fishingDashboard';
import { FishAvatar } from './fishing/FishAvatar';
import { FishingEmptyIllustration, RarityStarPill } from './fishing/FishingCuteDecor';
import { FishingQualityDonutCard } from './fishing/FishingQualityDonutCard';
import { FishingTrendChart } from './fishing/FishingTrendChartCard';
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
  getSelectedFishingAccountKey,
  localizeFishingAccountLabel,
  rememberSelectedFishingAccountKey,
  resolveClearAccountTarget,
  resolvePreferredAccountKey,
  resolveRemovableUidTarget,
  sortFishingAccounts,
  type FishingClearTarget,
  type RemovableUidTarget,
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
  mergeStatsAccounts,
  type HarvestKind,
  type HarvestStatsResponse,
  type StatsReportKind,
} from '@/utils/harvestStats';

const MODE_ORDER: readonly FishingMode[] = ['coastal', 'bazaar_bridge', 'inland_lake', 'spot', 'assist'];
type SpeciesRarityFilter = 'all' | 'rare' | 'gold' | 'purple' | 'radiant';

const CreatureWorkbenchModal = lazy(async () => {
  const module = await import('./CreatureWorkbenchModal');
  return { default: module.CreatureWorkbenchModal };
});

/** 将带有 `{{value}}` 的整句译文拆成前后两段，便于在数字处插入加粗等元素。 */
function splitAroundValue(text: string): [string, string] {
  const marker = '\u0000';
  const idx = text.indexOf(marker);
  return idx < 0 ? [text, ''] : [text.slice(0, idx), text.slice(idx + marker.length)];
}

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
  const multiAccountStats = useAppStore((state) => state.multiAccountStats ?? true);
  const multiAccountStatsRef = useRef(multiAccountStats);
  multiAccountStatsRef.current = multiAccountStats;
  const assistRunning = useExplorationStore((state) => state.enabled && state.status === 'running');
  const liveActive = anyTaskRunning || assistRunning;

  const [activeTab, setActiveTab] = useState<'daily' | 'overview'>('daily');
  const [reportKind, setReportKind] = useState<StatsReportKind>('fish');
  const [monthKey, setMonthKey] = useState<string>(() => todayKey.slice(0, 7));
  const [selectedDay, setSelectedDay] = useState<string>(todayKey);
  const [pendingClearTarget, setPendingClearTarget] = useState<
    (FishingClearTarget & { reportKind: StatsReportKind }) | null
  >(null);
  const [pendingRemoveUidTarget, setPendingRemoveUidTarget] = useState<RemovableUidTarget | null>(null);
  const [data, setData] = useState<FishingStatsResponse | null>(null);
  const [harvestData, setHarvestData] = useState<HarvestStatsResponse | null>(null);
  const [selectedAccountKey, setSelectedAccountKey] = useState<string | null>(null);
  const selectedAccountKeyRef = useRef<string | null>(null);
  const prevMultiAccountStatsRef = useRef(multiAccountStats);
  const requestSeqRef = useRef(0);

  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [removingUid, setRemovingUid] = useState(false);
  const [error, setError] = useState('');
  const [harvestError, setHarvestError] = useState('');
  const [speciesQuery, setSpeciesQuery] = useState('');
  const [speciesSort, setSpeciesSort] = useState<'count' | 'rarity' | 'recent'>('count');
  const [speciesRarityFilter, setSpeciesRarityFilter] = useState<SpeciesRarityFilter>('all');
  const [overviewHourlyMetric, setOverviewHourlyMetric] = useState<'catches' | 'rate'>('catches');
  const [previewCreatureId, setPreviewCreatureId] = useState<string | null>(null);
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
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
    return query<FishingStatsResponse>('get_fishing_stats', buildFishingStatsApiPath('/fishing-stats', accountKey), { accountKey });
  }, []);

  const fetchHarvestStatsByKey = useCallback(async (accountKey: string | null) => {
    return query<HarvestStatsResponse>('get_harvest_stats', buildHarvestStatsApiPath('/harvest-stats', accountKey), { accountKey });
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
        const effectiveMultiAccount = multiAccountStatsRef.current;
        const preferredKey = resolvePreferredAccountKey(
          mergedAccounts,
          requestedKey,
          fishRes?.selected_key ?? harvestRes?.selected_key,
          effectiveMultiAccount,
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
      setPendingRemoveUidTarget(null);
      selectedAccountKeyRef.current = nextKey;
      setSelectedAccountKey(nextKey);
      // 只记录用户显式选择，加载时自动解析的账号不作为 Bot 的持久回退。
      rememberSelectedFishingAccountKey(nextKey);
      void loadStats(false, nextKey);
    },
    [loadStats],
  );

  const handleRemoveUid = useCallback(
    async (target: RemovableUidTarget) => {
      const seq = ++requestSeqRef.current;
      setRemovingUid(true);
      try {
        const res = await command<{
          fishing: FishingStatsResponse;
          harvest: HarvestStatsResponse;
        }>('delete_stats_account', '/stats-accounts/delete', {
          accountKey: target.key,
        });
        if (seq === requestSeqRef.current) {
          const merged = mergeStatsAccounts(res.fishing?.accounts, res.harvest?.accounts);
          if (getSelectedFishingAccountKey() === target.key) {
            rememberSelectedFishingAccountKey(null);
          }
          const effectiveMulti = multiAccountStatsRef.current;
          const nextKey = resolvePreferredAccountKey(
            merged,
            null,
            res.fishing?.selected_key ?? res.harvest?.selected_key,
            effectiveMulti,
          );
          selectedAccountKeyRef.current = nextKey;
          setSelectedAccountKey(nextKey);
          setData(res.fishing);
          setHarvestData(res.harvest);
          setError('');
          setHarvestError('');
          if (
            (res.fishing && res.fishing.selected_key !== nextKey) ||
            (res.harvest && res.harvest.selected_key !== nextKey)
          ) {
            void loadStats(true, nextKey);
          }
        }
        toast.success(t('stats.page.toast.removedUid', { label: target.label }));
      } catch (err) {
        toast.error(t('stats.page.toast.removeUidFailed', { error: String(err) }));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
        setRemovingUid(false);
      }
    },
    [loadStats, t],
  );

  const handleClear = useCallback(
    async (target: FishingClearTarget, targetReportKind: StatsReportKind = 'fish') => {
      const seq = ++requestSeqRef.current;
      setClearing(true);
      try {
        if (targetReportKind === 'fish') {
          const res = await command<FishingStatsResponse>(
            'clear_fishing_stats',
            buildFishingStatsApiPath('/fishing-stats/clear', target.key),
            { accountKey: target.key },
          );
          if (seq === requestSeqRef.current) {
            selectedAccountKeyRef.current = res.selected_key;
            setSelectedAccountKey(res.selected_key);
            setData(res);
            setError('');
          }
          toast.success(
            target.label && target.isScoped
              ? t('stats.page.toast.clearedScoped.fish', { label: target.label })
              : t('stats.page.toast.cleared.fish'),
          );
        } else {
          const res = await command<HarvestStatsResponse>(
            'clear_harvest_stats',
            buildHarvestStatsApiPath('/harvest-stats/clear', target.key, targetReportKind),
            { accountKey: target.key, kind: targetReportKind },
          );
          if (seq === requestSeqRef.current) {
            setHarvestData(res);
            setHarvestError('');
          }
          toast.success(
            target.label && target.isScoped
              ? t(`stats.page.toast.clearedScoped.${targetReportKind}`, { label: target.label })
              : t(`stats.page.toast.cleared.${targetReportKind}`),
          );
        }
      } catch (err) {
        toast.error(t('stats.page.toast.clearFailed', { error: String(err) }));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
        setClearing(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void loadStats();
    const refresh = () => void loadStats(true);
    const fishing = watchJournal('fishing-stats-changed', refresh);
    const harvest = watchJournal('harvest-stats-changed', refresh);
    return () => { fishing(); harvest(); };
  }, [loadStats]);

  useEffect(() => {
    if (prevMultiAccountStatsRef.current === multiAccountStats) return;
    prevMultiAccountStatsRef.current = multiAccountStats;
    const targetKey = multiAccountStats ? null : 'default';
    if (targetKey === null) rememberSelectedFishingAccountKey(null);
    selectedAccountKeyRef.current = targetKey;
    setSelectedAccountKey(targetKey);
    void loadStats(false, targetKey);
  }, [loadStats, multiAccountStats]);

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
      if (
        query &&
        !matchesPinyinText(item.name, query) &&
        !matchesHandbookQuery(query, localizedCreatureName(item.name, lang))
      ) {
        return false;
      }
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
  }, [allSpeciesRows, lang, speciesQuery, speciesRarityFilter, speciesSort]);

  const namedTotal = useMemo(
    () => Object.values(totals?.fish ?? {}).reduce((sum, item) => sum + (item.count ?? 0), 0),
    [totals?.fish],
  );

  const overviewNormalQuality = Math.max(
    0,
    totalCatches - raritySummary.goldCount - raritySummary.purpleCount,
  );

  const overviewHourlyPoints = useMemo(
    () => buildHourlySeries(aggregateHourlyFromDays(data?.stats?.days)),
    [data?.stats?.days],
  );

  const overviewMaxSpeciesCount = useMemo(
    () => speciesRows.reduce((mx, row) => Math.max(mx, row.count), 1),
    [speciesRows],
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

  const removeUidTarget = useMemo(
    () => resolveRemovableUidTarget(data, harvestData, activeAccountKey),
    [activeAccountKey, data, harvestData],
  );

  // 主应用内的统计页直接以 useAppStore 中的开关为准，避免切换后在异步落盘窗口内被旧磁盘快照卡回单账号模式。
  const effectiveMultiAccount = multiAccountStats;
  const hasMobileSubbarLeading =
    sortedAccounts.length > 1 || Boolean(activeAccount?.uid) || !effectiveMultiAccount || liveActive;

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
    return t('stats.page.header.month', { year: y, month: m });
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

  const caughtParts = splitAroundValue(t('stats.page.modes.caught', { value: '\u0000' }));
  const pendingClearKind = pendingClearTarget?.reportKind ?? 'fish';

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-bg-canvas text-text-primary">
      {/* Chapter 8 Unified 56px Page Header (Mobile: compact 52px header + subbar for account/date controls) */}
      <header className="mp-page-header">
        <div className="mp-page-header-left">
          {!isDesktopShell && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('stats.page.header.back')}
              className="rounded-lg p-1.5 hover:bg-bg-hover"
            >
              <ArrowLeft className="h-5 w-5 text-text-secondary" />
            </button>
          )}
          <div role="tablist" aria-label={t('stats.page.tabs.label')} className="mp-rail min-w-0">
            <div className="mp-rail-scroll">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'daily'}
                onClick={() => setActiveTab('daily')}
                className={clsx('mp-rail-tab', activeTab === 'daily' && 'active')}
              >
                {t('stats.page.tabs.daily')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'overview'}
                onClick={() => setActiveTab('overview')}
                className={clsx('mp-rail-tab', activeTab === 'overview' && 'active')}
              >
                {t('stats.page.tabs.overview')}
              </button>
            </div>
          </div>

          {!isMobile && (sortedAccounts.length > 1 ? (
            <SelectDropdown
              ariaLabel={t('stats.page.header.switchAccount')}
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
                <span>{localizeFishingAccountLabel(activeAccount.key, activeAccount.label)}</span>
              </span>
            )
          ))}

          {!isMobile && removeUidTarget && (
            <button
              type="button"
              onClick={() => setPendingRemoveUidTarget(removeUidTarget)}
              disabled={removingUid || clearing || loading}
              title={t('stats.page.header.removeUidHint')}
              aria-label={t('stats.page.header.removeUid')}
              className="mp-btn mp-btn-sm mp-btn-ghost mp-header-action text-error shrink-0"
            >
              <UserX className="h-3.5 w-3.5" />
              <span className="mp-header-action-label">{t('stats.page.header.removeUid')}</span>
            </button>
          )}

          {!isMobile && !effectiveMultiAccount && (
            <span className="mp-pill mp-pill-neutral shrink-0">
              {t('stats.page.header.singleAccountMode')}
            </span>
          )}

          {!isMobile && liveActive && (
            <span className="mp-pill mp-pill-accent shrink-0">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" />
              {t('stats.page.header.liveSyncing')}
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
                className="mp-icon-btn"
              >
                <RefreshCw className={clsx('w-4 h-4', loading && 'animate-spin')} />
              </button>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(true)}
                aria-label={t('redesign.mobile.moreActions', '更多操作')}
                title={t('redesign.mobile.moreActions', '更多操作')}
                className="mp-icon-btn"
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
                      aria-label={t('stats.page.header.prevMonth')}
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
                      aria-label={t('stats.page.header.nextMonth')}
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
                    {t('stats.page.header.today')}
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
                      {t('stats.page.header.latestRecord')}
                    </button>
                  )}
                  <span className="w-px h-4 bg-border-strong mx-0.5" aria-hidden="true" />
                  <button
                    type="button"
                    onClick={handleExportJson}
                    disabled={loading || !availableDayKeys.length || !clearTarget}
                    title={t(`stats.page.export.${reportKind}`)}
                    className="mp-btn mp-btn-sm mp-header-action"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span className="mp-header-action-label">
                      {t('stats.page.header.export')}
                    </span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => void loadStats()}
                disabled={loading}
                title={t('stats.page.header.refresh')}
                className="mp-btn mp-btn-sm mp-header-action"
              >
                <RefreshCw className={clsx('h-3.5 w-3.5', loading && 'animate-spin')} />
                <span className="mp-header-action-label">{t('stats.page.header.refresh')}</span>
              </button>
              <button
                type="button"
                onClick={openClearDialog}
                disabled={clearing || loading || !availableDayKeys.length || !clearTarget}
                className="mp-btn mp-btn-sm mp-btn-ghost text-error"
              >
                {t('stats.page.header.clearStats')}
              </button>
            </>
          )}
        </div>
      </header>

      {/* 报告类型切换条：渔获报告 / 赶海报告 / 捕虫报告 */}
      <div className="shrink-0 border-b border-border bg-bg-elevated/60 px-3 py-2 md:px-6 flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label={t('stats.page.reportKinds.label')}
          className="inline-flex max-w-full items-center gap-1 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden rounded-[9px] border border-border bg-bg-canvas p-0.5 shadow-[var(--mp-shadow-ctrl)]"
        >
          {(
            [
              { id: 'fish', label: t('stats.page.reportKinds.fish'), icon: Fish, count: reportBadges.fish },
              { id: 'shore', label: t('stats.page.reportKinds.shore'), icon: Shell, count: reportBadges.shore },
              { id: 'insect', label: t('stats.page.reportKinds.insect'), icon: Bug, count: reportBadges.insect },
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
                    {count.toLocaleString(lang)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {!isMobile && reportKind !== 'fish' && (
          <span className="text-xs text-text-muted">
            {t('stats.page.reportKinds.harvestHint')}
          </span>
        )}
      </div>

      {/* Mobile Subbar: Account selector + Live badge + Month stepper */}
      {isMobile && (hasMobileSubbarLeading || activeTab === 'daily') && (
        <div className="shrink-0 px-3 py-2 border-b border-border bg-bg-canvas flex flex-wrap items-center justify-between gap-2">
          {hasMobileSubbarLeading && (
            <div className="flex items-center gap-2 min-w-0">
              {sortedAccounts.length > 1 ? (
                <SelectDropdown
                  ariaLabel={t('stats.page.header.switchAccount')}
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
                    <span className="truncate">{localizeFishingAccountLabel(activeAccount.key, activeAccount.label)}</span>
                  </span>
                )
              )}
              {!effectiveMultiAccount && (
                <span className="mp-pill mp-pill-neutral shrink-0">
                  {t('stats.page.header.singleAccountMode')}
                </span>
              )}
              {liveActive && (
                <span className="mp-pill mp-pill-accent shrink-0">
                  <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                  {t('stats.page.header.live')}
                </span>
              )}
            </div>
          )}

          {activeTab === 'daily' && (
            <div
              className={clsx(
                'flex items-center gap-1.5 shrink-0',
                !hasMobileSubbarLeading && 'w-full justify-between',
              )}
            >
              <div className="inline-flex h-8 items-center gap-0.5 rounded-[8px] border border-border bg-bg-elevated px-1 shadow-[var(--mp-shadow-ctrl)]">
                <button
                  type="button"
                  onClick={() => setMonthKey((prev) => shiftMonth(prev, -1))}
                  aria-label={t('stats.page.header.prevMonth')}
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
                  aria-label={t('stats.page.header.nextMonth')}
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
                {t('stats.page.header.today')}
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
                  {t('stats.page.header.latestRecord')}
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
                <span>{t(`stats.page.export.${reportKind}`)}</span>
              </button>
            )}
            {removeUidTarget && (
              <button
                type="button"
                disabled={removingUid || clearing || loading}
                onClick={() => {
                  setMobileMoreOpen(false);
                  setPendingRemoveUidTarget(removeUidTarget);
                }}
                className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-error hover:bg-error/10 disabled:opacity-45 text-left"
              >
                <UserX className="w-4 h-4 shrink-0" />
                <span>{t('stats.page.header.removeUid')}</span>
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
              <span>{t('stats.page.header.clearStats')}</span>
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
            {/* 4 张核心 KPI 白卡（柔和星布谷地风格 + 轻图标徽章） */}
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 shrink-0">
              <div className="mp-card mp-fish-card mp-fish-kpi p-3.5 sm:p-4 flex flex-col justify-between gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-text-secondary">{t('stats.page.kpi.catches.title')}</span>
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-sky-500/12 text-sky-600 dark:bg-sky-400/15 dark:text-sky-300">
                    <Fish className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </div>
                <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
                  <span>{totalCatches.toLocaleString(lang)}</span>
                  <span className="text-[13px] font-medium text-text-secondary">{t('stats.page.kpi.catches.unit')}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted tabular-nums">
                  <span className="font-semibold text-[#b45309] dark:text-amber-300">
                    {t('stats.page.rarity.goldCount', { value: raritySummary.goldCount.toLocaleString(lang) })}
                  </span>
                  <span>·</span>
                  <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
                    {t('stats.page.rarity.purpleCount', { value: raritySummary.purpleCount.toLocaleString(lang) })}
                  </span>
                  <span>·</span>
                  <span className="font-semibold text-[#c026d3] dark:text-fuchsia-300">
                    {t('stats.page.rarity.radiantCount', { value: totalRadiant.toLocaleString(lang) })}
                  </span>
                  {totalGold > 0 && (
                    <>
                      <span>·</span>
                      <span>
                        {t('stats.page.rarity.goldEdgeCount', { value: totalGold.toLocaleString(lang), rate: goldRate })}
                      </span>
                    </>
                  )}
                  {totalNew > 0 && (
                    <>
                      <span>·</span>
                      <span>{t('stats.page.kpi.catches.newEntries', { value: totalNew })}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="mp-card mp-fish-card mp-fish-kpi p-3.5 sm:p-4 flex flex-col justify-between gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-text-secondary">{t('stats.page.kpi.duration.title')}</span>
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-teal-500/12 text-teal-600 dark:bg-teal-400/15 dark:text-teal-300">
                    <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </div>
                <div className="text-lg sm:text-2xl font-bold leading-6 sm:leading-7 tabular-nums text-text-primary">
                  {formatDuration(totalDuration)}
                </div>
                <div className="text-xs text-text-muted tabular-nums">
                  {avgCph > 0
                    ? bestCph > 0
                      ? t('stats.page.kpi.duration.efficiency', { avg: avgCph, best: bestCph })
                      : t('stats.page.kpi.duration.efficiencyNoBest', { avg: avgCph })
                    : t('stats.page.kpi.duration.efficiency', { avg: 0, best: 0 })}
                </div>
              </div>

              <div className="mp-card mp-fish-card mp-fish-kpi p-3.5 sm:p-4 flex flex-col justify-between gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-text-secondary">{t('stats.page.kpi.sessions.title')}</span>
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-purple-500/12 text-purple-600 dark:bg-purple-400/15 dark:text-purple-300">
                    <Gauge className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </div>
                <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
                  <span>{totalSessions.toLocaleString(lang)}</span>
                  <span className="text-[13px] font-medium text-text-secondary">{t('stats.page.kpi.sessions.unit')}</span>
                </div>
                <div className="text-xs text-text-muted tabular-nums">
                  {activeDays > 0
                    ? t('stats.page.kpi.sessions.detail', { days: daysWithUser, active: activeDays, rate: catchRate })
                    : t('stats.page.kpi.sessions.detail', { days: 0, active: 0, rate: 0 })}
                </div>
              </div>

              <div className="mp-card mp-fish-card mp-fish-kpi p-3.5 sm:p-4 flex flex-col justify-between gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-text-secondary">{t('stats.page.kpi.species.title')}</span>
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-amber-500/14 text-amber-600 dark:bg-amber-400/16 dark:text-amber-300">
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </div>
                <div className="text-xl sm:text-2xl font-bold leading-7 tabular-nums text-text-primary flex items-baseline gap-1">
                  <span>{Object.keys(totals?.fish ?? {}).length}</span>
                  <span className="text-[13px] font-medium text-text-secondary">{t('stats.page.kpi.species.unit')}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted tabular-nums">
                  <span className="font-semibold text-[#b45309] dark:text-amber-300">
                    {t('stats.page.kpi.species.gold', { value: raritySummary.goldSpecies })}
                  </span>
                  <span>·</span>
                  <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
                    {t('stats.page.kpi.species.purple', { value: raritySummary.purpleSpecies })}
                  </span>
                  <span>·</span>
                  <span>{t('stats.page.kpi.species.identified', { value: namedTotal.toLocaleString(lang) })}</span>
                </div>
              </div>
            </div>

            {!loading && !hasAnyStats ? (
              <section className="mp-card mp-fish-card mp-fish-empty flex-1 min-h-72 flex flex-col items-center justify-center text-center gap-3.5 p-8">
                <FishingEmptyIllustration />
                <div className="space-y-1.5 max-w-[460px]">
                  <h2 className="text-base font-bold text-text-primary text-balance">{t('stats.page.empty.title')}</h2>
                  <p className="text-xs font-medium text-accent">{t('stats.fishing.dashboard.empty.cuteSubtitle')}</p>
                  <p className="text-[13px] leading-5 text-text-muted text-pretty">
                    {t('stats.page.empty.desc')}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button type="button" onClick={goToFlows} className="mp-btn mp-btn-sm mp-btn-primary">
                    {t('stats.page.empty.goFlows')}
                  </button>
                  {tauriRuntime && (
                    <button type="button" onClick={goToAssist} className="mp-btn mp-btn-sm">
                      {t('stats.page.empty.openAssist')}
                    </button>
                  )}
                </div>
              </section>
            ) : (
              <>
                {/* 历史可视化图表行：全周期时段效率图 + 品质与星级占比环形图 */}
                <div className="grid grid-cols-1 gap-4 xl:grid-cols-12 shrink-0">
                  <section className="mp-card mp-fish-card xl:col-span-7 flex flex-col min-w-0">
                    <div className="mp-card-head flex-wrap">
                      <div className="flex items-center gap-2 min-w-0">
                        <h2 className="mp-card-title truncate">
                          {t('stats.fishing.dashboard.chart.hourlyTitle')}
                        </h2>
                        <span className="hidden sm:inline text-xs text-text-muted shrink-0">
                          {t('stats.fishing.dashboard.chart.hintHourly')}
                        </span>
                      </div>
                    </div>
                    <FishingTrendChart
                      mode="hourly"
                      trendPoints={[]}
                      hourlyPoints={overviewHourlyPoints}
                      metric="catches"
                      onMetricChange={() => {}}
                      hourlyMetric={overviewHourlyMetric}
                      onHourlyMetricChange={setOverviewHourlyMetric}
                    />
                  </section>

                  <FishingQualityDonutCard
                    className="xl:col-span-5"
                    gold={raritySummary.goldCount}
                    purple={raritySummary.purpleCount}
                    normal={overviewNormalQuality}
                    radiant={totalRadiant}
                    totalCatches={totalCatches}
                    starWeights={profitSettings.starWeights}
                  />
                </div>

                {/* 累计收益估算白卡 */}
                <FishingProfitCard
                  title={t('stats.page.profit.title')}
                  estimate={overviewProfitEstimate}
                  settings={profitSettings}
                  onChangeSettings={handleChangeProfitSettings}
                  emptyHint={t('stats.page.profit.emptyHint')}
                />

                {/* 全周期鱼种排行榜白卡（配鱼类游戏素材图标 + 品质星级徽章 + 分布进度条） */}
                <section className="mp-card mp-fish-card flex flex-col shrink-0">
                  <div className="mp-card-head flex-wrap">
                    <h2 className="mp-card-title">{t('stats.page.ranking.title')}</h2>
                    <div className="flex flex-wrap items-center gap-2 min-w-0 w-full sm:w-auto">
                      <div className="relative w-full sm:w-44">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                        <input
                          type="text"
                          value={speciesQuery}
                          onChange={(e) => setSpeciesQuery(e.target.value)}
                          placeholder={t('stats.page.ranking.searchPlaceholder')}
                          className="w-full h-8 rounded-xl border border-border-strong bg-bg-elevated pl-8 pr-2.5 text-xs text-text-primary outline-none focus:border-accent"
                        />
                      </div>
                      <Segmented
                        label={t('stats.page.ranking.rarityFilter')}
                        value={speciesRarityFilter}
                        onChange={setSpeciesRarityFilter}
                        options={
                          [
                            ['all', t('stats.page.ranking.filterAll')],
                            ['rare', t('stats.page.ranking.filterRare')],
                            ['gold', t('stats.page.rarity.gold')],
                            ['purple', t('stats.page.rarity.purple')],
                            ['radiant', t('stats.page.ranking.filterRadiant')],
                          ] as const
                        }
                      />
                      <Segmented
                        label={t('stats.page.ranking.sortLabel')}
                        value={speciesSort}
                        onChange={setSpeciesSort}
                        options={
                          [
                            ['count', t('stats.page.ranking.sortCount')],
                            ['rarity', t('stats.page.ranking.sortRarity')],
                            ['recent', t('stats.page.ranking.sortRecent')],
                          ] as const
                        }
                      />
                    </div>
                  </div>

                  {loading && !data ? (
                    <div className="py-10 text-center text-sm text-text-muted">{t('stats.page.ranking.loading')}</div>
                  ) : speciesRows.length === 0 ? (
                    <div className="p-8 text-center text-xs text-text-muted">
                      {speciesQuery || speciesRarityFilter !== 'all'
                        ? t('stats.page.ranking.noMatch')
                        : t('stats.page.ranking.noData')}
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
                            <th className="!pl-4">{t('stats.page.ranking.colName')}</th>
                            <th>{t('stats.page.ranking.colRarity')}</th>
                            <th className="r">{t('stats.page.ranking.colCount')}</th>
                            <th className="r !pr-4">{t('stats.page.ranking.colLastCaught')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {speciesRows.map((row) => {
                            const sharePct =
                              namedTotal > 0 ? Math.round((row.count / namedTotal) * 1000) / 10 : 0;
                            const barPct = Math.max(
                              5,
                              Math.round((row.count / Math.max(1, overviewMaxSpeciesCount)) * 100),
                            );
                            const priceInfo = lookupFishPriceInfo(row.name, row.rarity);
                            const unitWeighted = priceInfo
                              ? calcWeightedUnitPrice(priceInfo.sellPrices, profitSettings.starWeights)
                              : null;
                            const displayName = localizedCreatureName(row.name, lang);
                            const creatureId = findFishCreatureId(row.name);
                            const rowPriceTitle = priceInfo && unitWeighted !== null
                              ? t('stats.page.ranking.priceTitle', {
                                  name: displayName,
                                  unit: formatUnitDough(unitWeighted),
                                  p1: priceInfo.sellPrices[0],
                                  p2: priceInfo.sellPrices[1],
                                  p3: priceInfo.sellPrices[2],
                                  total: formatDough(unitWeighted * row.count),
                                })
                              : undefined;
                            const barTone =
                              row.rarity === 'gold'
                                ? 'bg-amber-400'
                                : row.rarity === 'purple'
                                  ? 'bg-purple-400'
                                  : 'bg-sky-400';
                            return (
                              <tr key={row.name} title={rowPriceTitle}>
                                <td className="!pl-4">
                                  {creatureId ? (
                                    <button
                                      type="button"
                                      onClick={() => setPreviewCreatureId(creatureId)}
                                      className="inline-flex items-center gap-2.5 font-medium text-text-primary hover:text-accent text-left transition-colors"
                                    >
                                      <FishAvatar name={row.name} rarity={row.rarity} size={28} />
                                      <span className="truncate">{displayName}</span>
                                      <RadiantBadge count={row.radiantCount} />
                                    </button>
                                  ) : (
                                    <span className="inline-flex items-center gap-2.5 font-medium text-text-primary">
                                      <FishAvatar name={row.name} rarity={row.rarity} size={28} />
                                      <span className="truncate">{displayName}</span>
                                      <RadiantBadge count={row.radiantCount} />
                                    </span>
                                  )}
                                </td>
                                <td>
                                  <RarityStarPill rarity={row.rarity} />
                                </td>
                                <td className="r tabular-nums">
                                  <div className="flex flex-col items-end gap-1">
                                    <div>
                                      <span className="font-semibold text-text-primary">
                                        {row.count.toLocaleString(lang)}
                                      </span>
                                      <span className="inline-block w-12 text-xs text-text-muted ml-2">
                                        {sharePct}%
                                      </span>
                                    </div>
                                    <div
                                      className="h-1 w-24 overflow-hidden rounded-full bg-bg-panel"
                                      aria-hidden="true"
                                    >
                                      <div
                                        className={clsx('h-full rounded-full', barTone)}
                                        style={{ width: `${barPct}%` }}
                                      />
                                    </div>
                                  </div>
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
                <section className="mp-card mp-fish-card shrink-0">
                  <div className="mp-card-head flex-wrap">
                    <h2 className="mp-card-title">{t('stats.page.modes.title')}</h2>
                    {totals?.first_recorded_at && (
                      <span className="text-xs text-text-muted tabular-nums">
                        {t('stats.page.modes.firstRecorded', { time: formatDateTime(totals.first_recorded_at) })}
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
                              <span className="mp-pill mp-pill-neutral">{t('stats.page.modes.sessions', { value: record.sessions })}</span>
                            </div>
                            <p className="mt-1 text-xs text-text-muted">{meta.desc}</p>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-text-secondary">
                            <span>
                              {caughtParts[0]}
                              <strong className="font-semibold text-text-primary">
                                {record.catches.toLocaleString(lang)}
                              </strong>
                              {caughtParts[1]}
                            </span>
                            {goldQuality > 0 && (
                              <span className="font-semibold text-[#b45309] dark:text-amber-300">
                                {t('stats.page.rarity.goldCount', { value: goldQuality.toLocaleString(lang) })}
                              </span>
                            )}
                            {purpleQuality > 0 && (
                              <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
                                {t('stats.page.rarity.purpleCount', { value: purpleQuality.toLocaleString(lang) })}
                              </span>
                            )}
                            {(record.radiant_catches ?? 0) > 0 && (
                              <span className="font-semibold text-[#c026d3] dark:text-fuchsia-300">
                                {t('stats.page.rarity.radiantCount', { value: record.radiant_catches!.toLocaleString(lang) })}
                              </span>
                            )}
                            {record.gold_catches > 0 && (
                              <span>
                                {t('stats.page.rarity.goldEdgeCount', { value: record.gold_catches, rate: modeGoldRate })}
                              </span>
                            )}
                            {cph > 0 && <span>{t('stats.page.modes.perHour', { value: cph })}</span>}
                            <span>{t('stats.page.modes.duration', { value: formatDuration(record.duration_secs) })}</span>
                            <span className="text-text-muted">
                              {t('stats.page.modes.lastRun', { time: formatDateTime(record.last_run_at) })}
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

      {previewCreatureId && (
        <Suspense fallback={null}>
          <CreatureWorkbenchModal
            key={previewCreatureId}
            open
            variant="modal"
            initialCreatureId={previewCreatureId}
            onClose={() => setPreviewCreatureId(null)}
          />
        </Suspense>
      )}

      <ConfirmDialog
        open={pendingClearTarget !== null}
        title={t(`stats.page.clear.title.${pendingClearKind}`)}
        message={
          pendingClearTarget?.isScoped && pendingClearTarget.label
            ? t(`stats.page.clear.message.${pendingClearKind}Scoped`, { label: pendingClearTarget.label })
            : t(`stats.page.clear.message.${pendingClearKind}All`)
        }
        confirmText={t('stats.page.clear.confirm')}
        cancelText={t('stats.page.clear.cancel')}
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

      <ConfirmDialog
        open={pendingRemoveUidTarget !== null}
        title={t('stats.page.removeUid.title')}
        message={t('stats.page.removeUid.message', {
          label: pendingRemoveUidTarget?.label ?? '',
        })}
        confirmText={t('stats.page.removeUid.confirm')}
        cancelText={t('stats.page.removeUid.cancel')}
        destructive
        onConfirm={() => {
          const target = pendingRemoveUidTarget;
          setPendingRemoveUidTarget(null);
          if (target) {
            void handleRemoveUid(target);
          }
        }}
        onCancel={() => setPendingRemoveUidTarget(null)}
      />
    </div>
  );
}
