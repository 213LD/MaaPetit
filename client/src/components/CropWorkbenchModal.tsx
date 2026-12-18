import { useAppStore } from '@/stores/appStore';
import { useModalFocusTrap } from './ui/Modal';
import { DialogFrame } from './ui/DialogFrame';
import { CropHandbookDetail } from './handbook/CropHandbookDetail';
import { HandbookBack, HandbookChoice, HandbookLayoutToggle, HandbookProgressPill, HandbookSearch,
  WorkbenchNavigationBack, handbookControl, handbookSelected, type HandbookLayout, type ProgressFilter } from './handbook/HandbookUI';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import { cropDetails } from '@/utils/handbookCrops';
import { isVietnameseLanguage, localizedItemName, matchesHandbookQuery, matchesProgress, readKnownProgress } from '@/utils/handbook';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useSaveWorkbenchProgress } from '@/hooks/useSaveWorkbenchProgress';
import { AlbumControls } from './handbook/AlbumControls';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import {
  AlertTriangle,
  ArrowUpRight,
  Award,
  Check,
  Clock,
  Coins,
  FlaskConical,
  Flower2,
  Grid3X3,
  Info,
  Minus,
  Plus,
  Sparkles,
  Sprout,
  Store,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { cropMarketWindowInfo } from '@/stores/accountStateStore';
import {
  EXTRA_FERTILIZER_COMBOS,
  EXTRA_FERTILIZER_MATERIALS,
  EXTRA_FERTILIZER_TYPES,
  EXTRA_PLANTING_LEVELS,
  resolveExtraCropLocale,
} from '@/utils/cropPlantingLocales';
import {
  CROP_CATALOG,
  CROP_MARKET_CONSTANTS,
  FERTILIZER_MATERIALS,
  FERTILIZER_TYPES,
  MAX_FERTILIZER_INPUT_ITEMS,
  MUTANT_COLOR_TAGS,
  PLANTING_LEVELS,
  RADIANT_PITY_TABLE,
  evaluateCropMarketPlan,
  evaluateFertilizerBlend,
  evaluateRadiantProbabilities,
  getColorTagDisplay,
  getColorTagInfo,
  getFertilizerTiersForLevel,
  localizeCropPlantName,
  recommendFertilizerCombos,
  type FertilizerId,
  type FertilizerInputItem,
  type MaterialRank,
  type MutantColorTag,
} from '@/utils/cropPlanting';
import type { FlowerColorId, FlowerFamilyId } from '@/utils/flowerHybrid';
import { getFlowerDisplayName } from '@/utils/flowerLabels';

const CROP_OWNED_KEY = 'maapetit-crop-owned-v1';
const CROP_META_KEY = 'maapetit-crop-meta-v1';

export type CropWorkbenchTab = 'handbook' | 'radiant' | 'fertilizer' | 'market' | 'progress';
type FormationId = 'giant' | 'alien' | 'king' | 'radiant';

export interface CropWorkbenchModalProps {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  backBanner?: ReactNode;
  initialTab?: CropWorkbenchTab;
  initialCropSeedId?: number | null;
  jumpSeq?: number;
  onJumpToRecipe?: (id: string) => void;
  onJumpToFlower?: (family: FlowerFamilyId, color: FlowerColorId) => void;
}

interface StoredCropMeta {
  plantingLevel: number;
  pityCount: number;
}

const KNOWN_FRUIT_IDS = new Set(CROP_CATALOG.flatMap((crop) => crop.fruits.map((fruit) => fruit.id)));
const CROP_BY_SEED = new Map(CROP_CATALOG.map((crop) => [crop.seedId, crop]));

function loadOwnedFruits(): Set<number> {
  return readKnownProgress(CROP_OWNED_KEY, KNOWN_FRUIT_IDS);
}

function loadCropMeta(): StoredCropMeta {
  try {
    const raw = localStorage.getItem(CROP_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredCropMeta>;
      return {
        plantingLevel: Math.max(1, Math.min(12, typeof parsed?.plantingLevel === 'number' ? Math.trunc(parsed.plantingLevel) : 6)),
        pityCount: Math.max(0, Math.min(4, typeof parsed?.pityCount === 'number' ? Math.trunc(parsed.pityCount) : 0)),
      };
    }
  } catch {
    // 忽略损坏缓存
  }
  return { plantingLevel: 6, pityCount: 0 };
}

function formatDuration(minutes: number, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (minutes <= 0) return t('cropWorkbench.durationZero');
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0 && m > 0) return t('cropWorkbench.durationHoursMinutes', { h, m });
  if (h > 0) return t('cropWorkbench.durationHours', { h });
  return t('cropWorkbench.durationMinutes', { m });
}

export function CropWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  backBanner,
  initialTab = 'radiant',
  initialCropSeedId,
  jumpSeq,
  onJumpToFlower,
  onJumpToRecipe,
}: CropWorkbenchModalProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'zh-CN';
  const isZh = lang.toLowerCase().startsWith('zh');
  const isVi = isVietnameseLanguage(lang);
  const extraCropLocale = resolveExtraCropLocale(lang);
  const pickLoc = <T,>(zh: T, en: T, vi: T): T => (isVi ? vi : isZh ? zh : en);
  const fertName = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    extraCropLocale ? EXTRA_FERTILIZER_TYPES[extraCropLocale][ft.id].name : pickLoc(ft.zhName, ft.enName, ft.viName);
  const fertCond = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    extraCropLocale ? EXTRA_FERTILIZER_TYPES[extraCropLocale][ft.id].condSummary : pickLoc(ft.condSummaryZh, ft.condSummaryEn, ft.condSummaryVi);
  const fertEffect = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    extraCropLocale ? EXTRA_FERTILIZER_TYPES[extraCropLocale][ft.id].effect : pickLoc(ft.effectZh, ft.effectEn, ft.effectVi);
  const fertPitfall = (ft: (typeof FERTILIZER_TYPES)[number]) =>
    extraCropLocale ? EXTRA_FERTILIZER_TYPES[extraCropLocale][ft.id].pitfall : pickLoc(ft.pitfallZh, ft.pitfallEn, ft.pitfallVi);
  const matName = (mat: (typeof FERTILIZER_MATERIALS)[number]) =>
    extraCropLocale ? (EXTRA_FERTILIZER_MATERIALS[extraCropLocale][mat.id]?.name ?? mat.enName) : pickLoc(mat.zhName, mat.enName, mat.viName);
  const matExamples = (mat: (typeof FERTILIZER_MATERIALS)[number]) =>
    extraCropLocale ? (EXTRA_FERTILIZER_MATERIALS[extraCropLocale][mat.id]?.examples ?? mat.examplesEn) : pickLoc(mat.examplesZh, mat.examplesEn, mat.examplesVi);
  const comboTitle = (combo: (typeof recommendedCombos)[number]) =>
    extraCropLocale ? (EXTRA_FERTILIZER_COMBOS[extraCropLocale][combo.id]?.title ?? combo.titleEn) : pickLoc(combo.titleZh, combo.titleEn, combo.titleVi);
  const comboNote = (combo: (typeof recommendedCombos)[number]) =>
    extraCropLocale ? (EXTRA_FERTILIZER_COMBOS[extraCropLocale][combo.id]?.note ?? combo.noteEn) : pickLoc(combo.noteZh, combo.noteEn, combo.noteVi);
  const levelReqs = (lv: (typeof PLANTING_LEVELS)[number]) =>
    extraCropLocale ? (EXTRA_PLANTING_LEVELS[extraCropLocale][lv.level]?.requirements ?? lv.enRequirements) : pickLoc(lv.requirements, lv.enRequirements, lv.viRequirements);
  const levelUnlocks = (lv: (typeof PLANTING_LEVELS)[number]) =>
    extraCropLocale ? (EXTRA_PLANTING_LEVELS[extraCropLocale][lv.level]?.unlocks ?? lv.enUnlocks) : pickLoc(lv.unlocks, lv.enUnlocks, lv.viUnlocks);
  const cropName = (crop: { seedId: number; name: string }) => localizedItemName(crop.name, cropDetails[crop.seedId]?.enName, lang);
  const isPage = variant === 'page';

  const dialog = useRef<HTMLDivElement>(null);
  const [detailSeed, setDetailSeed] = useState(initialCropSeedId ?? null);
  const [query, setQuery] = useState('');
  const [layout, setLayout] = useState<HandbookLayout>('grid');
  const [progressFilter, setProgressFilter] = useState<ProgressFilter>('all');
  const detailCrop = detailSeed == null ? undefined : CROP_BY_SEED.get(detailSeed);
  useModalFocusTrap({
    active: open && !isPage,
    containerRef: dialog,
    onEscape: detailCrop ? () => setDetailSeed(null) : navigationBack ?? onClose,
  });
  const [tab, setTab] = useState<CropWorkbenchTab>(initialTab);
  const [now, setNow] = useState(() => Date.now());

  // 持久化状态：种植等级、梦幻果王保底计数、153 种果实图鉴
  const [ownedFruits, setOwnedFruits] = useState<Set<number>>(() => readKnownProgress(CROP_OWNED_KEY, KNOWN_FRUIT_IDS));
  const [meta, setMeta] = useState<StoredCropMeta>(() => loadCropMeta());
  const applyStoredMeta = useCallback((next: StoredCropMeta) => setMeta(next), []);
  const plantingLevel = meta.plantingLevel;
  const pityCount = meta.pityCount;

  // Tab 1：作物阵型与焕彩果王诱变
  const [selectedSeedId, setSelectedSeedId] = useState<number>(CROP_CATALOG[1]?.seedId ?? 30213);
  const [formationId, setFormationId] = useState<FormationId>('radiant');
  const [selectedMutantIdx, setSelectedMutantIdx] = useState<number>(0);
  const [surroundingTags, setSurroundingTags] = useState<Record<MutantColorTag, number>>({
    变异红: 0,
    变异黄: 0,
    变异绿: 0,
    变异青: 0,
    变异蓝: 0,
    变异紫: 0,
  });

  // Tab 2：肥料桶 N-P-K 配肥计算器
  const [targetFertilizer, setTargetFertilizer] = useState<FertilizerId>('SUPERIOR');
  const [targetBags, setTargetBags] = useState<number>(20);
  const [blendInputs, setBlendInputs] = useState<FertilizerInputItem[]>([
    { materialId: 'withered', rank: 0, count: 2 },
    { materialId: 'crop_fruit', rank: 0, count: 14 },
  ]);

  // Tab 3：格连菜市行情与出货收益
  const marketCrops = useMemo(() => CROP_CATALOG.filter((c) => c.inCropMarket), []);
  const [marketSeedId, setMarketSeedId] = useState<number>(marketCrops[1]?.seedId ?? 30213);
  const [marketQty, setMarketQty] = useState<number>(60);
  const [isCurrentPeriod, setIsCurrentPeriod] = useState<boolean>(true);
  const [ownPricePct, setOwnPricePct] = useState<number>(135);
  const [friendPricePct, setFriendPricePct] = useState<number>(240);
  const [dailyUsed, setDailyUsed] = useState<number>(0);
  const [useKingUnit, setUseKingUnit] = useState<boolean>(false);

  const lastAppliedJumpSeqRef = useRef<number>(0);
  const initializedModalRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    if (isPage && jumpSeq !== undefined) {
      if (jumpSeq === 0 || jumpSeq === lastAppliedJumpSeqRef.current) return;
      lastAppliedJumpSeqRef.current = jumpSeq;
    } else if (!isPage) {
      if (initializedModalRef.current) return;
      initializedModalRef.current = true;
    }
    setDetailSeed(initialCropSeedId ?? null);
    setTab(initialCropSeedId && CROP_BY_SEED.has(initialCropSeedId) ? 'handbook' : initialTab);
  }, [open, isPage, jumpSeq, initialTab, initialCropSeedId]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, [open]);

  const saveFailed = useSaveWorkbenchProgress(CROP_OWNED_KEY, ownedFruits, open, undefined, {
    load: loadOwnedFruits,
    apply: setOwnedFruits,
  });
  const metaSaveFailed = useSaveWorkbenchProgress(CROP_META_KEY, meta, open, JSON.stringify, {
    load: loadCropMeta,
    apply: applyStoredMeta,
  });

  const selectedCrop = useMemo(
    () => CROP_CATALOG.find((c) => c.seedId === selectedSeedId) ?? CROP_CATALOG[0],
    [selectedSeedId],
  );
  const selectedMutant = selectedCrop.mutants[selectedMutantIdx] ?? selectedCrop.mutants[0];

  const radiantEval = useMemo(
    () => evaluateRadiantProbabilities(selectedCrop, pityCount, surroundingTags),
    [selectedCrop, pityCount, surroundingTags],
  );

  const fertilizerTiers = useMemo(
    () => getFertilizerTiersForLevel(plantingLevel),
    [plantingLevel],
  );
  const effectiveTargetBags = useMemo(() => {
    const maxBags = fertilizerTiers[fertilizerTiers.length - 1]?.bags ?? 15;
    return Math.min(targetBags, maxBags);
  }, [fertilizerTiers, targetBags]);

  const blendEval = useMemo(
    () => evaluateFertilizerBlend(plantingLevel, blendInputs),
    [plantingLevel, blendInputs],
  );
  const recommendedCombos = useMemo(
    () => recommendFertilizerCombos(plantingLevel, targetFertilizer, effectiveTargetBags),
    [plantingLevel, targetFertilizer, effectiveTargetBags],
  );

  const marketCrop = useMemo(
    () => marketCrops.find((c) => c.seedId === marketSeedId) ?? marketCrops[0],
    [marketCrops, marketSeedId],
  );
  const server = useAppStore((state) => state.gameServer);
  const marketWindow = useMemo(() => cropMarketWindowInfo(now, server), [now, server]);
  const marketPlan = useMemo(
    () =>
      evaluateCropMarketPlan({
        crop: marketCrop,
        quantity: marketQty,
        isCurrentPeriod,
        ownPricePct,
        friendPricePct,
        dailyUsedSoFar: dailyUsed,
        useKingUnit,
      }),
    [marketCrop, marketQty, isCurrentPeriod, ownPricePct, friendPricePct, dailyUsed, useKingUnit],
  );

  // 图鉴进度统计
  const totalFruitsCount = useMemo(
    () => CROP_CATALOG.reduce((s, c) => s + c.fruits.length, 0),
    [],
  );
  const totalRadiantCount = useMemo(
    () => CROP_CATALOG.reduce((s, c) => s + c.mutants.length, 0),
    [],
  );
  const ownedRadiantCount = useMemo(
    () =>
      CROP_CATALOG.reduce(
        (s, c) => s + c.mutants.filter((m) => ownedFruits.has(m.fruitId)).length,
        0,
      ),
    [ownedFruits],
  );
  const ownedPct = Math.round((ownedFruits.size / Math.max(1, totalFruitsCount)) * 100);

  const applyOptimalSurroundingForMutant = (idx: number) => {
    const m = selectedCrop.mutants[idx];
    if (!m) return;
    setSelectedMutantIdx(idx);
    const next: Record<MutantColorTag, number> = {
      变异红: 0,
      变异黄: 0,
      变异绿: 0,
      变异青: 0,
      变异蓝: 0,
      变异紫: 0,
    };
    const primaryTag = m.colorTags[0];
    if (primaryTag) {
      next[primaryTag] = m.tagThreshold;
    }
    setSurroundingTags(next);
  };

  const updateBlendMaterial = (materialId: string, rank: MaterialRank, delta: number) => {
    setBlendInputs((prev) => {
      const currentTotal = prev.reduce((sum, it) => sum + Math.max(0, it.count), 0);
      const allowedDelta =
        delta > 0 ? Math.min(delta, Math.max(0, MAX_FERTILIZER_INPUT_ITEMS - currentTotal)) : delta;
      if (allowedDelta === 0) return prev;
      const idx = prev.findIndex((it) => it.materialId === materialId && it.rank === rank);
      if (idx === -1) {
        if (allowedDelta <= 0) return prev;
        return [...prev, { materialId, rank, count: allowedDelta }];
      }
      const nextCount = Math.max(0, prev[idx].count + allowedDelta);
      if (nextCount === 0) {
        return prev.filter((_, i) => i !== idx);
      }
      const copy = [...prev];
      copy[idx] = { ...copy[idx], count: nextCount };
      return copy;
    });
  };

  const toggleOwnedFruit = (fruitId: number) => {
    setOwnedFruits((prev) => {
      const next = new Set(prev);
      if (next.has(fruitId)) next.delete(fruitId);
      else next.add(fruitId);
      return next;
    });
  };

  const toggleWholeCropOwned = (seedId: number, markAll: boolean) => {
    const crop = CROP_CATALOG.find((c) => c.seedId === seedId);
    if (!crop) return;
    setOwnedFruits((prev) => {
      const next = new Set(prev);
      for (const f of crop.fruits) {
        if (markAll) next.add(f.id);
        else next.delete(f.id);
      }
      return next;
    });
  };

  const visibleCrops = CROP_CATALOG.filter((crop) => {
    const detail = cropDetails[crop.seedId];
    return matchesHandbookQuery(query, crop.name, detail?.enName, detail?.twName) &&
      matchesProgress(progressFilter, detail?.fruits.normal !== undefined && ownedFruits.has(detail.fruits.normal));
  });

  if (!open) return null;

  const rankLabels = [
    t('cropWorkbench.rankNormal'),
    t('cropWorkbench.rankGood'),
    t('cropWorkbench.rankPurple'),
    t('cropWorkbench.rankGold'),
  ];

  const cropTabs = [
    { id: 'handbook', label: t('handbook.crops'), icon: Sprout },
    { id: 'radiant', label: t('cropWorkbench.tabRadiant'), icon: Sparkles },
    { id: 'fertilizer', label: t('cropWorkbench.tabFertilizer'), icon: FlaskConical },
    { id: 'market', label: t('cropWorkbench.tabMarket'), icon: Store },
    {
      id: 'progress',
      label: t('cropWorkbench.tabProgress'),
      badge: `${ownedFruits.size}/${totalFruitsCount}`,
      icon: Award,
    },
  ] as const;

  const workbenchContent = (
    <>
      {(saveFailed || metaSaveFailed) && (
        <p role="alert" className="shrink-0 border-b border-warning/30 bg-warning/10 px-6 py-2 text-sm text-text-primary">
          {t('common.workbenchSaveFailed')}
        </p>
      )}
      {isPage ? (
        <>
          <header className="mp-page-header">
            <div className="mp-page-header-left">
              {backBanner && <span className="hidden md:inline-flex shrink-0">{backBanner}</span>}
              <div role="tablist" aria-label={t('cropWorkbench.title')} className="mp-rail min-w-0">
                <div className="mp-rail-scroll">
                  {cropTabs.map((item) => {
                    const active = tab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          setDetailSeed(null);
                          setTab(item.id);
                        }}
                        className={clsx('mp-rail-tab', active && 'is-active')}
                      >
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
            <div className="mp-page-header-right">
              <HandbookProgressPill
                label={t('handbook.fruitIndexPill', '果实图鉴')}
                current={ownedFruits.size}
                total={totalFruitsCount}
              />
              <AlbumControls />
            </div>
          </header>
          {backBanner && (
            <div className="md:hidden shrink-0 h-[34px] px-3 border-b border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] flex items-center">
              {backBanner}
            </div>
          )}
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border bg-bg-secondary px-6 py-4">
          <div className="flex items-center gap-3.5 min-w-0">
            {navigationBack && <WorkbenchNavigationBack onBack={navigationBack} />}
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-accent/15 text-accent shrink-0 border border-accent/25">
              <Sprout className="h-6 w-6" />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-bold tracking-tight text-text-primary">
                {t('cropWorkbench.title')}
              </h2>
              <p className="mt-0.5 text-xs text-text-secondary truncate">
                {t('cropWorkbench.subtitle')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <div className="flex flex-wrap items-center gap-1 rounded-xl border border-border/80 bg-bg-tertiary/70 p-1">
              {cropTabs.map((item) => {
                const Icon = item.icon;
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => { setDetailSeed(null); setTab(item.id); }}
                    className={clsx(
                      'inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs sm:text-sm font-semibold transition-all',
                      active
                        ? clsx(handbookSelected, 'shadow-xs')
                        : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                    )}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{item.label}</span>
                    {'badge' in item && (
                      <span
                        className={clsx(
                          'rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums',
                          active
                            ? 'bg-accent/10 text-text-primary'
                            : 'bg-bg-primary text-text-secondary',
                        )}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-transparent p-2 text-text-secondary hover:border-border hover:bg-bg-hover hover:text-text-primary transition-colors"
              aria-label={t('cropWorkbench.closeAria')}
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
      )}

      {/* 主体内容区 */}
      <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
        {!isPage && detailCrop ? <div key={detailCrop.seedId}>
          <HandbookBack onBack={() => setDetailSeed(null)} />
          <CropHandbookDetail crop={detailCrop} owned={ownedFruits} onToggle={toggleOwnedFruit} onRecipe={onJumpToRecipe}
            onRadiant={() => {
              setSelectedSeedId(detailCrop.seedId);
              setSelectedMutantIdx(0);
              setDetailSeed(null);
              setTab('radiant');
            }} />
        </div> : <>
          {tab === 'handbook' && (
            <div className="space-y-3">
              <div className="rounded-[10px] border border-border bg-bg-elevated px-3.5 py-3 shadow-[var(--mp-card-shadow)] flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
                  <HandbookSearch
                    value={query}
                    onChange={setQuery}
                    placeholder={isZh ? (extraCropLocale === 'zh-TW' ? '搜尋作物名稱或拼音' : '搜索作物名称或拼音') : t('handbook.search')}
                  />
                  <HandbookChoice
                    value={progressFilter}
                    onChange={setProgressFilter}
                    label={t('handbook.progress')}
                    options={[
                      { id: 'all', label: `${t('handbook.labels.all')} ${CROP_CATALOG.length}` },
                      {
                        id: 'missing',
                        label: `${t('handbook.labels.missing')} ${CROP_CATALOG.filter((c) => {
                          const fid = cropDetails[c.seedId]?.fruits.normal;
                          return fid === undefined || !ownedFruits.has(fid);
                        }).length}`,
                      },
                      {
                        id: 'owned',
                        label: `${t('handbook.labels.owned')} ${CROP_CATALOG.filter((c) => {
                          const fid = cropDetails[c.seedId]?.fruits.normal;
                          return fid !== undefined && ownedFruits.has(fid);
                        }).length}`,
                      },
                    ]}
                  />
                </div>
                <HandbookLayoutToggle value={layout} onChange={setLayout} />
              </div>

              {visibleCrops.length ? (
                layout === 'list' ? (
                  <div className="@container w-full" data-crop-list-stage="true">
                    <div className="hidden @[940px]:grid @[940px]:grid-cols-[262px_minmax(0,1fr)_120px_110px_40px] @[1120px]:grid-cols-[292px_minmax(0,1fr)_136px_124px_40px] @[1400px]:grid-cols-[332px_minmax(0,1fr)_150px_140px_44px] items-center gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5 px-3.5 @[1120px]:px-4 @[1400px]:px-5 pt-0.5 pb-1.5 text-[11px] font-semibold text-text-muted">
                      <span>{t('handbook.crops')}</span>
                      <span>{t('cropWorkbench.listColCycle')}</span>
                      <span className="text-right">{t('cropWorkbench.listColBasePrice')}</span>
                      <span className="text-right">{t('cropWorkbench.listColKingPrice')}</span>
                      <span className="text-center">{t('handbook.labels.owned')}</span>
                    </div>
                    <div className="flex flex-col gap-3.5 @[940px]:gap-2 pt-2 pr-2 @[940px]:pt-0 @[940px]:pr-0">
                      {visibleCrops.map((crop) => {
                        const detail = cropDetails[crop.seedId];
                        const fruitId = detail?.fruits.normal;
                        const planted = fruitId !== undefined && ownedFruits.has(fruitId);
                        const name = localizedItemName(crop.name, detail?.enName, i18n.language || 'zh-CN');
                        const cycleText = isZh
                          ? `${crop.stages} 天熟 · ${crop.rounds} 茬`
                          : crop.singleDay
                            ? t('cropWorkbench.singleDayCrop')
                            : t('cropWorkbench.multiDayCrop', { rounds: crop.rounds });
                        const formsOwned = crop.fruits.filter((f) => ownedFruits.has(f.id)).length;
                        const checkBtnClass = clsx(
                          'w-[26px] h-[26px] rounded-full inline-flex items-center justify-center shrink-0 transition-colors cursor-pointer',
                          planted
                            ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
                            : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
                        );

                        return (
                          <article
                            key={crop.seedId}
                            data-crop-list-row={crop.seedId}
                            className="relative min-w-0 rounded-[10px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors py-3.5 px-4 @[940px]:py-2.5 @[940px]:px-3.5 @[1120px]:px-4 @[1400px]:px-5 flex flex-col gap-3 @[940px]:grid @[940px]:grid-cols-[262px_minmax(0,1fr)_120px_110px_40px] @[1120px]:grid-cols-[292px_minmax(0,1fr)_136px_124px_40px] @[1400px]:grid-cols-[332px_minmax(0,1fr)_150px_140px_44px] @[940px]:items-center @[940px]:gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5"
                          >
                            {fruitId !== undefined && (
                              <button
                                type="button"
                                aria-pressed={planted}
                                aria-label={`${t('handbook.markPlanted')} · ${name}`}
                                title={`${t('handbook.markPlanted')} · ${name}`}
                                onClick={() => toggleOwnedFruit(fruitId)}
                                className={clsx(checkBtnClass, 'absolute -top-[7px] -right-[7px] z-10 @[940px]:hidden')}
                              >
                                <Check size={14} strokeWidth={2.6} />
                              </button>
                            )}
                            <div className="flex items-start gap-4 @[940px]:gap-3 min-w-0">
                              <div className="w-[72px] h-[72px] rounded-[10px] p-1 @[940px]:w-[50px] @[940px]:h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] @[940px]:rounded-[9px] @[940px]:p-[3px] shrink-0 bg-bg-panel border border-border/70 inline-flex items-center justify-center overflow-hidden">
                                <HandbookItemIcon name={crop.name} size={64} className="!w-full !h-full" />
                              </div>
                              <div className="flex-1 min-w-0 pt-[1px] flex flex-col gap-[5px]">
                                <button
                                  type="button"
                                  onClick={() => setDetailSeed(crop.seedId)}
                                  className="text-[16px] @[940px]:text-[15px] font-bold leading-[22px] @[940px]:leading-5 text-text-primary pr-3.5 @[940px]:pr-0 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                                >
                                  {name}
                                </button>
                                <div className="flex flex-wrap items-center gap-1">
                                  <span className={clsx(
                                    'inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px] font-semibold',
                                    crop.singleDay ? 'bg-success/15 text-success' : 'bg-bg-panel text-text-secondary',
                                  )}>
                                    {crop.singleDay ? t('cropWorkbench.tag1Day') : t('cropWorkbench.tagMulti')}
                                  </span>
                                  <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary tabular-nums">
                                    {formsOwned}/{crop.fruits.length}
                                  </span>
                                </div>
                              </div>
                            </div>

                            <div className="hidden @[940px]:flex items-center flex-wrap gap-1.5 min-w-0">
                              <span className="inline-flex items-center h-6 px-2 rounded-[4px] border border-border bg-bg-canvas text-[11.5px] font-medium text-text-primary whitespace-nowrap">
                                {cycleText}
                              </span>
                            </div>

                            <div className="hidden @[940px]:block text-right text-[12.5px] font-semibold text-text-primary tabular-nums whitespace-nowrap">
                              {t('handbook.coinsAmount', { price: crop.basePrice })}
                            </div>

                            <div className="hidden @[940px]:block text-right text-[12px] font-medium text-text-secondary tabular-nums whitespace-nowrap">
                              {t('handbook.coinsAmount', { price: crop.kingPrice })}
                            </div>

                            <div className="hidden @[940px]:flex items-center justify-end relative z-10">
                              {fruitId !== undefined && (
                                <button
                                  type="button"
                                  aria-pressed={planted}
                                  aria-label={`${t('handbook.markPlanted')} · ${name}`}
                                  title={`${t('handbook.markPlanted')} · ${name}`}
                                  onClick={() => toggleOwnedFruit(fruitId)}
                                  className={checkBtnClass}
                                >
                                  <Check size={14} strokeWidth={2.6} />
                                </button>
                              )}
                            </div>

                            <div
                              data-crop-l2-footer={crop.seedId}
                              className="mt-auto pt-[9px] border-t border-border/60 flex @[940px]:hidden items-center justify-between gap-2 text-[11.5px] leading-4 text-text-muted tabular-nums"
                            >
                              <span className="truncate">{cycleText}</span>
                              <span className="inline-flex items-baseline gap-2 shrink-0 whitespace-nowrap">
                                <span className="inline-flex items-baseline gap-1">
                                  <span>{t('cropWorkbench.listColBasePrice')}</span>
                                  <strong className="text-[12.5px] font-semibold text-text-primary">{crop.basePrice}</strong>
                                </span>
                                <span className="inline-flex items-baseline gap-1">
                                  <span>{t('cropWorkbench.listColKingPrice')}</span>
                                  <strong className="text-[12.5px] font-semibold text-text-primary">{crop.kingPrice}</strong>
                                </span>
                              </span>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2 items-stretch" data-crop-grid="true">
                    {visibleCrops.map((crop) => {
                      const detail = cropDetails[crop.seedId];
                      const fruitId = detail?.fruits.normal;
                      const planted = fruitId !== undefined && ownedFruits.has(fruitId);
                      const name = localizedItemName(crop.name, detail?.enName, i18n.language || 'zh-CN');
                      const cycleText = isZh
                        ? `${crop.stages} 天熟 · ${crop.rounds} 茬`
                        : crop.singleDay
                          ? t('cropWorkbench.singleDayCrop')
                          : t('cropWorkbench.multiDayCrop', { rounds: crop.rounds });
                      const formsOwned = crop.fruits.filter((f) => ownedFruits.has(f.id)).length;

                      return (
                        <article
                          key={crop.seedId}
                          data-crop-card={crop.seedId}
                          className="relative @container min-w-0 rounded-[10px] border border-border bg-bg-elevated py-3.5 px-[clamp(14px,5cqi,18px)] shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors flex flex-col gap-3"
                        >
                          {fruitId !== undefined && (
                            <button
                              type="button"
                              aria-pressed={planted}
                              aria-label={`${t('handbook.markPlanted')} · ${name}`}
                              title={`${t('handbook.markPlanted')} · ${name}`}
                              onClick={() => toggleOwnedFruit(fruitId)}
                              className={clsx(
                                'absolute -top-[7px] -right-[7px] z-10 w-[26px] h-[26px] rounded-full inline-flex items-center justify-center transition-colors cursor-pointer',
                                planted
                                  ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
                                  : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
                              )}
                            >
                              <Check size={14} strokeWidth={2.6} />
                            </button>
                          )}

                          <div className="flex items-start gap-[clamp(16px,5.5cqi,20px)] min-w-0">
                            <div className="w-[72px] h-[72px] rounded-[10px] p-1 bg-bg-panel border border-border/70 shrink-0 inline-flex items-center justify-center overflow-hidden">
                              <HandbookItemIcon name={crop.name} size={64} />
                            </div>
                            <div className="flex-1 min-w-0 min-h-[72px] pt-[1px] flex flex-col gap-[5px]">
                              <button
                                type="button"
                                onClick={() => setDetailSeed(crop.seedId)}
                                className="text-[16px] font-bold leading-[22px] text-text-primary pr-3.5 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                              >
                                {name}
                              </button>
                              <div className="flex items-center gap-1 whitespace-nowrap overflow-hidden">
                                <span
                                  className={clsx(
                                    'inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px] font-semibold shrink-0',
                                    crop.singleDay ? 'bg-success/15 text-success' : 'bg-bg-panel text-text-secondary',
                                  )}
                                >
                                  {crop.singleDay ? t('cropWorkbench.tag1Day') : t('cropWorkbench.tagMulti')}
                                </span>
                                <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary shrink-0">
                                  {cycleText}
                                </span>
                              </div>
                              <div className="flex items-center gap-1 min-h-[18px]">
                                <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-[var(--mp-accent-soft)] text-accent text-[11px] leading-[15px] font-semibold tabular-nums">
                                  {formsOwned}/{crop.fruits.length}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="mt-auto pt-[9px] border-t border-border/60 flex items-center justify-between gap-2 text-[11.5px] leading-4 text-text-muted tabular-nums whitespace-nowrap">
                            <span className="inline-flex items-baseline gap-1">
                              <span>{t('cropWorkbench.listColBasePrice')}</span>
                              <strong className="text-[12.5px] font-semibold text-text-primary">
                                {t('handbook.coinsAmount', { price: crop.basePrice })}
                              </strong>
                            </span>
                            <span className="inline-flex items-baseline gap-1">
                              <span>{t('cropWorkbench.listColKingPrice')}</span>
                              <strong className="text-[12.5px] font-semibold text-text-primary">{crop.kingPrice}</strong>
                            </span>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )
              ) : (
                <p className="text-sm text-text-secondary">{t('handbook.noResults')}</p>
              )}
            </div>
          )}

          {/* ── Tab 1: 农作物阵型 & 68 种焕彩果王诱变 ── */}
          {tab === 'radiant' && (
            <div className="space-y-5">
              {/* 17 种作物选择器 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-text-primary">
                    {t('cropWorkbench.selectCropTitle')}
                  </span>
                  <button type="button" className={handbookControl} onClick={() => setDetailSeed(selectedCrop.seedId)}>
                    <span className="inline-flex items-center gap-2"><HandbookItemIcon name={selectedCrop.name} size={24} />{t('handbook.viewDetails')}</span>
                  </button>
                  <span className="text-xs text-text-secondary">
                    {t('cropWorkbench.cropSummaryMeta', {
                      name: cropName(selectedCrop),
                      cycle: selectedCrop.singleDay
                        ? t('cropWorkbench.singleDayCrop')
                        : t('cropWorkbench.multiDayCrop', { rounds: selectedCrop.rounds }),
                      base: selectedCrop.basePrice,
                      king: selectedCrop.kingPrice,
                      material: selectedCrop.materialPrice,
                    })}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {CROP_CATALOG.map((crop) => {
                    const active = crop.seedId === selectedCrop.seedId;
                    const rOwned = crop.mutants.filter((m) => ownedFruits.has(m.fruitId)).length;
                    return (
                      <button
                        key={crop.seedId}
                        type="button"
                        onClick={() => {
                          setSelectedSeedId(crop.seedId);
                          setSelectedMutantIdx(0);
                        }}
                        className={clsx(
                          'inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all',
                          active
                            ? clsx(handbookSelected, 'shadow-xs')
                            : 'border-border bg-bg-secondary text-text-primary hover:border-accent/45 hover:bg-bg-hover',
                        )}
                      >
                        <HandbookItemIcon name={crop.name} size={24} />
                        <span>{cropName(crop)}</span>
                        <span
                          className={clsx(
                            'rounded px-1 py-0.5 text-[10px] font-medium',
                            active
                              ? 'bg-accent/10 text-text-primary'
                              : crop.singleDay
                                ? 'bg-success/15 text-text-primary'
                                : 'bg-bg-tertiary text-text-secondary',
                          )}
                        >
                          {crop.singleDay ? t('cropWorkbench.tag1Day') : t('cropWorkbench.tagMulti')}
                        </span>
                        {rOwned > 0 && (
                          <span className="text-[10px] font-mono text-text-secondary">
                            {rOwned}/4
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                {/* 左侧：4 种焕彩果王诱变计算 + 保底计数 + 经典阵型图解 */}
                <div className="lg:col-span-7 space-y-4">
                  {/* 保底计数器 */}
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-semibold text-text-primary">
                          {t('cropWorkbench.pityTitle')}
                        </h3>
                        <p className="mt-0.5 text-xs text-text-secondary">
                          {t('cropWorkbench.pityDesc')}
                        </p>
                      </div>
                      <span className="rounded-xl bg-accent/15 px-3 py-1 text-sm font-bold text-text-primary tabular-nums">
                        {t('cropWorkbench.nextRadiantChance', {
                          pct: Math.round(radiantEval.radiantTriggerProb * 100),
                        })}
                      </span>
                    </div>
                    <div className="grid grid-cols-5 gap-1.5">
                      {RADIANT_PITY_TABLE.map((row) => {
                        const active = pityCount === row.commonCount;
                        return (
                          <button
                            key={row.commonCount}
                            type="button"
                            onClick={() =>
                              setMeta((prev) => ({ ...prev, pityCount: row.commonCount }))
                            }
                            className={clsx(
                              'rounded-xl border px-2 py-2 text-center transition-all',
                              active
                                ? clsx(handbookSelected, 'shadow-xs')
                                : 'border-border bg-bg-secondary text-text-secondary hover:border-accent/45 hover:text-text-primary',
                            )}
                          >
                            <div className="text-[11px] font-medium">
                              {t('cropWorkbench.pityStreak', { count: row.commonCount })}
                            </div>
                            <div className="mt-0.5 text-sm font-bold tabular-nums">
                              {row.radiantPct}%
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 4 种焕彩果王诱变卡片 */}
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-text-primary">
                        {t('cropWorkbench.radiantVariantsTitle', { name: cropName(selectedCrop) })}
                      </h3>
                      <span className="text-xs text-text-secondary">
                        {t('cropWorkbench.clickVariantHint')}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {radiantEval.entries.map((entry, idx) => {
                        const isSelected = idx === selectedMutantIdx;
                        const isOwned = ownedFruits.has(entry.mutant.fruitId);
                        return (
                          <div
                            key={entry.mutant.fruitId}
                            onClick={() => setSelectedMutantIdx(idx)}
                            className={clsx(
                              'cursor-pointer rounded-xl border p-3.5 space-y-2.5 transition-all',
                              isSelected
                                ? 'border-accent bg-accent/10 ring-1 ring-accent/35'
                                : 'border-border bg-bg-secondary/75 hover:border-accent/45',
                            )}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-sm font-bold text-text-primary">
                                    {localizedItemName(entry.mutant.name, undefined, i18n.language || 'zh-CN')}
                                  </span>
                                  {entry.mutant.isMaterial && (
                                    <span className="rounded bg-warning/20 px-1.5 py-0.5 text-[10px] font-bold text-text-primary">
                                      {t('cropWorkbench.rareMaterialTag')}
                                    </span>
                                  )}
                                  {isOwned && <Check className="h-3.5 w-3.5 text-success" />}
                                </div>
                                <p className="mt-0.5 text-xs text-text-secondary tabular-nums">
                                  {t('cropWorkbench.sellPriceLabel', { price: entry.mutant.price })}
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  applyOptimalSurroundingForMutant(idx);
                                }}
                                className="shrink-0 rounded-lg border border-accent/40 bg-accent/12 px-2 py-1 text-[11px] font-semibold text-text-primary hover:bg-accent/20"
                              >
                                {t('cropWorkbench.simulateInduce')}
                              </button>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 text-xs">
                              <span className="text-text-secondary">
                                {t('cropWorkbench.needAround', {
                                  count: entry.mutant.tagThreshold,
                                })}
                              </span>
                              {entry.mutant.colorTags.map((tag) => {
                                const info = getColorTagInfo(tag);
                                return (
                                  <span
                                    key={tag}
                                    className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-[11px] font-semibold text-text-primary"
                                  >
                                    <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ backgroundColor: info.bg }} />
                                    {getColorTagDisplay(tag)}
                                  </span>
                                );
                              })}
                              <span
                                className={clsx(
                                  'ml-auto rounded px-1.5 py-0.5 text-[11px] font-semibold tabular-nums',
                                  entry.boosted
                                    ? 'bg-success/15 text-text-primary'
                                    : 'bg-bg-tertiary text-text-secondary',
                                )}
                              >
                                {entry.matchedCount}/{entry.mutant.tagThreshold}{' '}
                                {entry.boosted
                                  ? t('cropWorkbench.boostActive')
                                  : t('cropWorkbench.boostInactive')}
                              </span>
                            </div>

                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-[11px] tabular-nums">
                                <span className="text-text-secondary">
                                  {t('cropWorkbench.radiantShareLabel')}
                                </span>
                                <span className="font-mono font-bold text-text-primary">
                                  {(entry.shareWhenRadiant * 100).toFixed(1)}%
                                  <span className="ml-1.5 font-normal text-text-secondary">
                                    ({t('cropWorkbench.overallShort')}{' '}
                                    {(entry.overallProb * 100).toFixed(1)}%)
                                  </span>
                                </span>
                              </div>
                              <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                                <div
                                  className={clsx(
                                    'h-full rounded-full transition-all',
                                    entry.boosted ? 'bg-success' : 'bg-accent',
                                  )}
                                  style={{ width: `${Math.min(100, entry.shareWhenRadiant * 100)}%` }}
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* 九宫格周围 1 格颜色植株手动模拟器 */}
                    <div className="rounded-xl border border-border/75 bg-bg-secondary/65 p-3 space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-text-primary">
                          {t('cropWorkbench.surroundingSimTitle')}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setSurroundingTags({
                              变异红: 0,
                              变异黄: 0,
                              变异绿: 0,
                              变异青: 0,
                              变异蓝: 0,
                              变异紫: 0,
                            })
                          }
                          className="text-text-secondary hover:underline"
                        >
                          {t('cropWorkbench.resetZero')}
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                        {MUTANT_COLOR_TAGS.map((tagInfo) => {
                          const cnt = surroundingTags[tagInfo.tag] ?? 0;
                          return (
                            <div
                              key={tagInfo.tag}
                              className="flex items-center justify-between gap-1.5 rounded-lg border border-border bg-bg-primary px-2 py-1.5"
                            >
                              <span
                                className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-[11px] font-semibold text-text-primary"
                              >
                                <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ backgroundColor: tagInfo.bg }} />
                                {getColorTagDisplay(tagInfo.tag)}
                              </span>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSurroundingTags((prev) => ({
                                      ...prev,
                                      [tagInfo.tag]: Math.max(0, (prev[tagInfo.tag] ?? 0) - 1),
                                    }))
                                  }
                                  className="rounded border border-border bg-bg-secondary p-0.5 text-text-secondary hover:text-text-primary"
                                >
                                  <Minus className="h-3 w-3" />
                                </button>
                                <span className="w-5 text-center font-mono text-xs font-bold tabular-nums">
                                  {cnt}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSurroundingTags((prev) => ({
                                      ...prev,
                                      [tagInfo.tag]: Math.min(8, (prev[tagInfo.tag] ?? 0) + 1),
                                    }))
                                  }
                                  className="rounded border border-border bg-bg-secondary p-0.5 text-text-secondary hover:text-text-primary"
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 右侧：诱变植株速查（可跳转花朵杂交） + 4 种标准种植阵型图解 */}
                <div className="lg:col-span-5 space-y-4">
                  {/* 目标焕彩所需颜色标签的真实植株列表 + 一键跳转花朵杂交工作台 */}
                  {selectedMutant && (
                    <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3.5">
                      <div className="flex items-center gap-2">
                        <Flower2 className="h-4.5 w-4.5 text-accent" />
                        <h3 className="text-sm font-semibold text-text-primary">
                          {t('cropWorkbench.inducePlantsTitle', { name: localizedItemName(selectedMutant.name, undefined, lang) })}
                        </h3>
                      </div>

                      {selectedMutant.colorTags.map((tag) => {
                        const info = getColorTagInfo(tag);
                        return (
                          <div
                            key={tag}
                            className="rounded-xl border border-border/80 bg-bg-secondary/75 p-3 space-y-2.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary px-2.5 py-0.5 text-xs font-semibold text-text-primary"
                              >
                                <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ backgroundColor: info.bg }} />
                                {getColorTagDisplay(tag)}
                              </span>
                              <span className="text-[11px] text-text-secondary">
                                {t('cropWorkbench.needCountAroundKing', {
                                  count: selectedMutant.tagThreshold,
                                })}
                              </span>
                            </div>

                            {info.flowerLinks.length > 0 && (
                              <div className="space-y-1.5">
                                <p className="text-[11px] font-semibold text-text-secondary">
                                  {t('cropWorkbench.tagFlowersJumpHint')}
                                </p>
                                <div className="flex flex-wrap gap-1.5">
                                  {info.flowerLinks.map((link) => (
                                    <button
                                      key={`${link.family}-${link.color}`}
                                      type="button"
                                      onClick={() => onJumpToFlower?.(link.family, link.color)}
                                      className="inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent/10 px-2 py-1 text-xs font-medium text-text-primary hover:bg-accent/20 transition-colors"
                                    >
                                      <span>{getFlowerDisplayName(link.family, link.color)}</span>
                                      <ArrowUpRight className="h-3 w-3" />
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}

                            {info.treesAndBushes.length > 0 && (
                              <p className="text-xs text-text-secondary leading-relaxed">
                                <span className="font-semibold text-text-primary">
                                  {t('cropWorkbench.tagTreesLabel')}：
                                </span>
                                {info.treesAndBushes.slice(0, 6).map((item) => localizeCropPlantName(item, lang)).join(isZh ? '、' : ', ')}
                              </p>
                            )}

                            {info.crops.length > 0 && (
                              <p className="text-xs text-text-secondary leading-relaxed">
                                <span className="font-semibold text-text-primary">
                                  {t('cropWorkbench.tagCropsLabel')}：
                                </span>
                                {info.crops.slice(0, 6).map((item) => localizeCropPlantName(item, lang)).join(isZh ? '、' : ', ')}
                              </p>
                            )}

                            {info.treesAndBushes.length === 0 && info.crops.length === 0 && (
                              <p className="text-xs text-text-primary">
                                {t('cropWorkbench.flowersOnlyTagWarning')}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* 4 种农作物标准摆法示意图 */}
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                    <div className="flex items-center gap-2">
                      <Grid3X3 className="h-4 w-4 text-accent" />
                      <h3 className="text-sm font-semibold text-text-primary">
                        {t('cropWorkbench.formationsTitle')}
                      </h3>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      {(
                        [
                          { id: 'giant', label: t('cropWorkbench.formGiant') },
                          { id: 'alien', label: t('cropWorkbench.formAlien') },
                          { id: 'king', label: t('cropWorkbench.formKing') },
                          { id: 'radiant', label: t('cropWorkbench.formRadiant') },
                        ] as const
                      ).map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setFormationId(f.id)}
                          className={clsx(
                            'rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors',
                            formationId === f.id
                              ? handbookSelected
                              : 'border-border bg-bg-secondary text-text-secondary hover:text-text-primary',
                          )}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>

                    {/* 示意图网格 */}
                    {(() => {
                      const primaryTag = selectedMutant?.colorTags[0] ?? '变异红';
                      const tagMeta = getColorTagInfo(primaryTag);
                      const cells =
                        formationId === 'giant'
                          ? [
                              'A', 'A', 'A',
                              'A', 'A*', 'A',
                              'A', 'A', 'A',
                            ]
                          : formationId === 'alien'
                            ? [
                                'B', 'A', 'B',
                                'A', 'B', 'A',
                                'B', 'A', 'B',
                              ]
                            : formationId === 'king'
                              ? [
                                  '丰硕', '奇异', '留空',
                                  '待冲', '待冲', '留空',
                                  '丰硕', '奇异', '留空',
                                ]
                              : [
                                  'C', 'C', 'C',
                                  'C', '王', '丰',
                                  'C', '奇', 'C',
                                ];

                      return (
                        <div className="space-y-2.5">
                          <div className="mx-auto grid max-w-[230px] grid-cols-3 gap-1.5">
                            {cells.map((label, i) => {
                              const isColor = label === 'C';
                              const isKing = label === '王' || label === '待冲' || label === 'A*';
                              const isAlt = label === 'B' || label === '奇异' || label === '奇';
                              const isEmpty = label === '留空';
                              return (
                                <div
                                  key={i}
                                  className={clsx(
                                    'aspect-square rounded-lg border flex items-center justify-center text-xs font-bold text-center px-1',
                                    isEmpty
                                      ? 'border-dashed border-border bg-bg-secondary/50 text-text-secondary'
                                      : isKing
                                        ? 'border-accent bg-accent/20 text-text-primary'
                                        : isAlt
                                          ? 'border-warning/45 bg-warning/15 text-text-primary'
                                          : !isColor
                                            ? 'border-success/40 bg-success/15 text-text-primary'
                                            : 'border-black/15',
                                  )}
                                  style={
                                    isColor
                                      ? { backgroundColor: tagMeta.bg }
                                      : undefined
                                  }
                                >
                                  {isColor
                                    ? <span className="rounded bg-bg-primary px-1 text-[11px] leading-tight text-text-primary">{getColorTagDisplay(primaryTag).replace(/^(?:变异|變異|Mutant\s+|変異|변이\s+|Đột biến\s+)/, '')}</span>
                                    : label === 'A' || label === 'A*'
                                      ? <span className="max-w-full line-clamp-2 break-words text-[10px] leading-tight" title={cropName(selectedCrop)}>{isZh ? selectedCrop.name.slice(0, 2) : cropName(selectedCrop)}</span>
                                      : label === 'B'
                                        ? t('cropWorkbench.otherCropShort')
                                        : label === '丰硕'
                                          ? t('cropWorkbench.cellGiant', '丰硕')
                                          : label === '奇异'
                                            ? t('cropWorkbench.cellAlien', '奇异')
                                            : label === '留空'
                                              ? t('cropWorkbench.cellEmpty', '留空')
                                              : label === '待冲'
                                                ? t('cropWorkbench.cellPending', '待冲')
                                                : label === '王'
                                                  ? t('cropWorkbench.cellKingShort', '王')
                                                  : label === '丰'
                                                    ? t('cropWorkbench.cellGiantShort', '丰')
                                                    : label === '奇'
                                                      ? t('cropWorkbench.cellAlienShort', '奇')
                                                      : label}
                                </div>
                              );
                            })}
                          </div>
                          <p className="text-xs text-text-secondary leading-relaxed">
                            {formationId === 'giant' && t('cropWorkbench.formGiantDesc')}
                            {formationId === 'alien' && t('cropWorkbench.formAlienDesc')}
                            {formationId === 'king' && t('cropWorkbench.formKingDesc')}
                            {formationId === 'radiant' &&
                              t('cropWorkbench.formRadiantDesc', {
                                count: selectedMutant?.tagThreshold ?? 2,
                                tag: getColorTagDisplay(primaryTag),
                              })}
                          </p>
                        </div>
                      );
                    })()}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 2: 肥料桶 N-P-K 配肥计算器 ── */}
          {tab === 'fertilizer' && (
            <div className="space-y-5">
              {/* 顶部控制条：种植等级 + 目标肥料 + 目标档位 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-text-primary">
                      {t('cropWorkbench.plantingLevelLabel')}
                    </span>
                    <SelectDropdown
                      ariaLabel={t('cropWorkbench.plantingLevelLabel')}
                      value={String(plantingLevel)}
                      onChange={(val) =>
                        setMeta((prev) => ({ ...prev, plantingLevel: Number(val) }))
                      }
                      align="start"
                      minMenuWidth={180}
                      className="min-w-[152px]"
                      triggerClassName="!h-8 !rounded-lg !border-border !bg-bg-secondary !px-2.5 !text-xs !font-semibold !text-text-primary"
                      options={PLANTING_LEVELS.map((lv) => ({
                        value: String(lv.level),
                        label: `Lv.${lv.level} (${t('cropWorkbench.maxBagsCap', { bags: lv.maxFertilizerBags })})`,
                      }))}
                    />
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-text-primary">
                      {t('cropWorkbench.targetFertLabel')}
                    </span>
                    {FERTILIZER_TYPES.map((ft) => (
                      <button
                        key={ft.id}
                        type="button"
                        onClick={() => setTargetFertilizer(ft.id)}
                        className={clsx(
                          'rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors',
                          targetFertilizer === ft.id
                            ? handbookSelected
                            : 'border-border bg-bg-secondary text-text-secondary hover:text-text-primary',
                        )}
                      >
                        {fertName(ft)}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-2 text-xs">
                  <span className="font-semibold text-text-secondary">
                    {t('cropWorkbench.targetTierLabel')}
                  </span>
                  <SelectDropdown
                    ariaLabel={t('cropWorkbench.targetTierLabel')}
                    value={String(effectiveTargetBags)}
                    onChange={(val) => setTargetBags(Number(val))}
                    align="end"
                    minMenuWidth={210}
                    className="min-w-[180px]"
                    triggerClassName="!h-8 !rounded-lg !border-border !bg-bg-secondary !px-2.5 !text-xs !font-semibold !text-text-primary tabular-nums"
                    options={fertilizerTiers
                      .filter((tr) => tr.bags >= 10)
                      .map((tr) => ({
                        value: String(tr.bags),
                        label: t('cropWorkbench.tierOption', {
                          bags: tr.bags,
                          score: tr.scoreBar,
                          time: formatDuration(tr.minutes, t),
                        }),
                      }))}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                {/* 左侧：N-P-K 实时仪表盘 + 自选背包原料 */}
                <div className="lg:col-span-7 space-y-4">
                  {/* 仪表盘 */}
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-4">
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <div className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5">
                        <p className="text-[11px] text-text-secondary">
                          {t('cropWorkbench.outputBagsLabel')}
                        </p>
                        <p className="mt-0.5 text-xl font-bold text-text-primary tabular-nums">
                          {t('cropWorkbench.bagsCount', { count: blendEval.outputBags })}
                        </p>
                      </div>
                      <div className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5">
                        <p className="text-[11px] text-text-secondary">
                          {t('cropWorkbench.fermentTimeLabel')}
                        </p>
                        <p className="mt-0.5 text-base font-bold text-text-primary tabular-nums">
                          {formatDuration(blendEval.fermentMinutes, t)}
                        </p>
                      </div>
                      <div className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5">
                        <p className="text-[11px] text-text-secondary">
                          {t('cropWorkbench.totalScoreLabel')}
                        </p>
                        <p className="mt-0.5 text-xl font-bold text-text-primary tabular-nums">
                          {blendEval.totalScore}
                        </p>
                      </div>
                      <div className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5">
                        <p className="text-[11px] text-text-secondary">
                          {t('cropWorkbench.overflowLabel')}
                        </p>
                        <p
                          className={clsx(
                            'mt-0.5 w-fit rounded px-1 text-xl font-bold tabular-nums text-text-primary',
                            blendEval.overflowScore > 0 ? 'bg-warning/15' : 'bg-success/15',
                          )}
                        >
                          {blendEval.overflowScore}
                        </p>
                      </div>
                    </div>

                    {/* N / P / K 进度条 */}
                    <div className="grid grid-cols-3 gap-2.5">
                      {[
                        {
                          key: 'N',
                          label: t('cropWorkbench.npkN'),
                          value: blendEval.totalN,
                          threshold: 8,
                          hit: blendEval.totalN >= 8,
                        },
                        {
                          key: 'P',
                          label: t('cropWorkbench.npkP'),
                          value: blendEval.totalP,
                          threshold: 6,
                          hit: blendEval.totalP >= 6,
                        },
                        {
                          key: 'K',
                          label: t('cropWorkbench.npkK'),
                          value: blendEval.totalK,
                          threshold: 2,
                          hit: blendEval.totalK >= 2,
                        },
                      ].map((bar) => (
                        <div
                          key={bar.key}
                          className={clsx(
                            'rounded-xl border px-3 py-2 space-y-1',
                            bar.hit
                              ? 'border-success/45 bg-success/10'
                              : 'border-border bg-bg-secondary/70',
                          )}
                        >
                          <div className="flex items-center justify-between text-xs tabular-nums">
                            <span className="font-semibold text-text-primary">{bar.label}</span>
                            <span
                              className={clsx(
                                'font-mono font-bold',
                                bar.hit ? 'text-text-primary' : 'text-text-secondary',
                              )}
                            >
                              {bar.value} / {bar.threshold}
                            </span>
                          </div>
                          <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                            <div
                              className={clsx(
                                'h-full rounded-full transition-all',
                                bar.hit ? 'bg-success' : 'bg-accent/70',
                              )}
                              style={{
                                width: `${Math.min(100, (bar.value / bar.threshold) * 100)}%`,
                              }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* 3 种肥料概率分布 */}
                    <div className="space-y-2">
                      {FERTILIZER_TYPES.map((ft) => {
                        const pct = blendEval.probabilities[ft.id] * 100;
                        const boosted = blendEval.triggeredBonus === ft.id;
                        return (
                          <div key={ft.id} className="flex items-center gap-2.5 text-xs">
                            <span className="w-36 shrink-0 font-semibold text-text-primary truncate">
                              {fertName(ft)}
                            </span>
                            <div className="h-3.5 flex-1 overflow-hidden rounded-md bg-bg-tertiary">
                              <div
                                className={clsx(
                                  'h-full rounded-md transition-all',
                                  boosted ? 'bg-success' : 'bg-accent',
                                )}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="w-16 shrink-0 text-right font-mono font-bold tabular-nums text-text-primary">
                              {pct.toFixed(1)}%
                            </span>
                            {boosted && (
                              <span className="shrink-0 rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-bold text-text-primary">
                                +20%
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {blendEval.exceedsItemLimit && (
                      <div className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-text-primary">
                        <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-danger" />
                        <span>
                          {t('cropWorkbench.inputLimitExceeded', {
                            count: blendEval.totalItems,
                            max: MAX_FERTILIZER_INPUT_ITEMS,
                          })}
                        </span>
                      </div>
                    )}

                    {blendEval.nextTier && blendEval.overflowScore > 0 && (
                      <div className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-text-primary">
                        <Info className="h-4 w-4 mt-0.5 shrink-0" />
                        <span>
                          {t('cropWorkbench.overflowTip', {
                            overflow: blendEval.overflowScore,
                            need: blendEval.pointsToNextTier,
                            nextBags: blendEval.nextTier.bags,
                          })}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* 自选投料列表 */}
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-text-primary">
                        {t('cropWorkbench.customInputTitle')}
                      </h3>
                      <div className="flex items-center gap-2">
                        <span
                          className={clsx(
                            'rounded-lg border px-2 py-1 text-xs font-mono font-semibold tabular-nums',
                            blendEval.exceedsItemLimit
                              ? 'border-danger/45 bg-danger/10 text-danger'
                              : blendEval.totalItems >= MAX_FERTILIZER_INPUT_ITEMS
                                ? 'border-warning/45 bg-warning/15 text-text-primary'
                                : 'border-border bg-bg-secondary text-text-secondary',
                          )}
                        >
                          {t('cropWorkbench.inputCountBadge', {
                            count: blendEval.totalItems,
                            max: MAX_FERTILIZER_INPUT_ITEMS,
                          })}
                        </span>
                        <button
                          type="button"
                          onClick={() => setBlendInputs([])}
                          className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs text-text-secondary hover:underline"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {t('cropWorkbench.clearAll')}
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2">
                      {FERTILIZER_MATERIALS.map((mat) => {
                        const rank0 =
                          blendInputs.find((i) => i.materialId === mat.id && i.rank === 0)?.count ??
                          0;
                        const rank1 =
                          blendInputs.find((i) => i.materialId === mat.id && i.rank === 1)?.count ??
                          0;
                        const hasAny = rank0 + rank1 > 0;
                        return (
                          <div
                            key={mat.id}
                            className={clsx(
                              'rounded-xl border px-3 py-2.5 flex flex-wrap items-center justify-between gap-2',
                              hasAny
                                ? 'border-accent/45 bg-accent/8'
                                : 'border-border/75 bg-bg-secondary/60',
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs font-semibold text-text-primary">
                                  {matName(mat)}
                                </span>
                                <span className="text-[11px] font-mono text-text-secondary">
                                  N:{mat.nByRank[0]} P:{mat.pByRank[0]} K:{mat.kByRank[0]} ·{' '}
                                  {t('cropWorkbench.scoreShort', { val: mat.scoreByRank[0] })}
                                </span>
                              </div>
                              <p className="text-[11px] text-text-secondary truncate">
                                {matExamples(mat)}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              {([0, 1] as const).map((rk) => {
                                const cnt = rk === 0 ? rank0 : rank1;
                                return (
                                  <div
                                    key={rk}
                                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-primary px-1.5 py-1 text-xs"
                                  >
                                    <span className="text-[10px] text-text-secondary">
                                      {rankLabels[rk]}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => updateBlendMaterial(mat.id, rk, -1)}
                                      className="rounded p-0.5 text-text-secondary hover:bg-bg-hover"
                                    >
                                      <Minus className="h-3 w-3" />
                                    </button>
                                    <span className="w-5 text-center font-mono font-bold tabular-nums">
                                      {cnt}
                                    </span>
                                    <button
                                      type="button"
                                      disabled={blendEval.totalItems >= MAX_FERTILIZER_INPUT_ITEMS}
                                      title={
                                        blendEval.totalItems >= MAX_FERTILIZER_INPUT_ITEMS
                                          ? t('cropWorkbench.inputLimitReached', {
                                              max: MAX_FERTILIZER_INPUT_ITEMS,
                                            })
                                          : undefined
                                      }
                                      onClick={() => updateBlendMaterial(mat.id, rk, 1)}
                                      className="rounded p-0.5 text-text-secondary hover:bg-bg-hover disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                                    >
                                      <Plus className="h-3 w-3" />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* 右侧：一键低成本凑档推荐 + 肥料避坑速查 */}
                <div className="lg:col-span-5 space-y-4">
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                    <div className="flex items-center gap-2">
                      <Wand2 className="h-4 w-4 text-accent" />
                      <h3 className="text-sm font-semibold text-text-primary">
                        {t('cropWorkbench.recommendedCombosTitle', { bags: effectiveTargetBags })}
                      </h3>
                    </div>
                    <p className="text-xs leading-relaxed text-text-secondary">
                      {t('cropWorkbench.recommendationSafetyNote')}
                    </p>

                    <div className="space-y-2.5">
                      {recommendedCombos.map((combo) => (
                        <div
                          key={combo.id}
                          className="rounded-xl border border-border bg-bg-secondary/75 p-3.5 space-y-2"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <h4 className="text-sm font-bold text-text-primary">
                                {comboTitle(combo)}
                              </h4>
                              <p className="mt-0.5 text-xs text-text-secondary leading-relaxed">
                                {comboNote(combo)}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => setBlendInputs(combo.items)}
                              className="shrink-0 rounded-lg border border-accent/45 bg-accent/12 px-2.5 py-1 text-xs font-semibold text-text-primary hover:bg-accent/20"
                            >
                              {t('cropWorkbench.applyCombo')}
                            </button>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {combo.items.map((it, i) => {
                              const mat = FERTILIZER_MATERIALS.find((m) => m.id === it.materialId);
                              return (
                                <span
                                  key={i}
                                  className="rounded-lg border border-border bg-bg-primary px-2 py-0.5 text-xs font-medium text-text-primary"
                                >
                                  {mat ? matName(mat) : it.materialId} (
                                  {rankLabels[it.rank]}) ×{it.count}
                                </span>
                              );
                            })}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-text-secondary tabular-nums">
                            <span>
                              N:{combo.evalResult.totalN} P:{combo.evalResult.totalP} K:
                              {combo.evalResult.totalK}
                            </span>
                            <span>·</span>
                            <span>
                              {t('cropWorkbench.comboItemsCount', {
                                count: combo.evalResult.totalItems,
                                max: MAX_FERTILIZER_INPUT_ITEMS,
                              })}
                            </span>
                            <span>·</span>
                            <span className="text-text-primary font-semibold">
                              {t('cropWorkbench.bagsCount', { count: combo.evalResult.outputBags })}
                            </span>
                            <span>·</span>
                            <span
                              className={clsx('rounded px-1 text-text-primary',
                                combo.evalResult.outputBags === effectiveTargetBags && combo.evalResult.overflowScore === 0
                                  ? 'bg-success/15 font-semibold'
                                  : 'bg-warning/15',
                              )}
                            >
                              {combo.evalResult.outputBags === effectiveTargetBags && combo.evalResult.overflowScore === 0
                                ? t('cropWorkbench.exactFertilizerTier')
                                : t('cropWorkbench.overflowShort', { val: combo.evalResult.overflowScore })}
                            </span>
                            {combo.evalResult.outputBags !== effectiveTargetBags && (
                              <span className="text-warning">
                                {t('cropWorkbench.fertilizerTierDiffers', { count: effectiveTargetBags })}
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* 3 种肥料规则与避坑 */}
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-2.5">
                    <h3 className="text-sm font-semibold text-text-primary">
                      {t('cropWorkbench.fertPitfallsTitle')}
                    </h3>
                    {FERTILIZER_TYPES.map((ft) => (
                      <div
                        key={ft.id}
                        className="rounded-xl border border-border/75 bg-bg-secondary/65 p-3 space-y-1 text-xs"
                      >
                        <div className="font-bold text-text-primary">
                          {fertName(ft)}
                        </div>
                        <p className="text-text-secondary">
                          {fertCond(ft)}
                        </p>
                        <p className="text-text-primary">{fertEffect(ft)}</p>
                        <p className="text-text-primary flex items-start gap-1">
                          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                          <span>{fertPitfall(ft)}</span>
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 3: 格连菜市行情与出货收益助手 ── */}
          {tab === 'market' && (
            <div className="space-y-5">
              {/* 顶部实时窗口倒计时与官方限额说明 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <Clock className="h-5 w-5 text-accent" />
                  <span className="text-sm font-bold text-text-primary">
                    {t('cropWorkbench.marketWindowLabel')}：{marketWindow.label}
                  </span>
                  <span className="rounded-lg bg-accent/12 px-2.5 py-1 text-xs font-semibold text-text-primary tabular-nums">
                    {t('cropWorkbench.marketNextReset', {
                      next: marketWindow.nextLabel,
                      countdown: marketWindow.countdown,
                    })}
                  </span>
                </div>
                <span className="text-xs text-text-secondary">
                  {t('cropWorkbench.marketLimitsRule', {
                    daily: CROP_MARKET_CONSTANTS.dailyTotalLimit,
                    own: CROP_MARKET_CONSTANTS.ownPerCropLimit,
                    friend: CROP_MARKET_CONSTANTS.friendPerCropLimit,
                  })}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                {/* 左侧：输入报价与库存 */}
                <div className="lg:col-span-6 rounded-2xl border border-border bg-bg-primary p-5 space-y-4">
                  <div className="space-y-2">
                    <span className="text-xs font-semibold text-text-secondary">
                      {t('cropWorkbench.marketSelectCrop')}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {marketCrops.map((crop) => (
                        <button
                          key={crop.seedId}
                          type="button"
                          onClick={() => setMarketSeedId(crop.seedId)}
                          className={clsx(
                            'rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors',
                            crop.seedId === marketCrop.seedId
                              ? handbookSelected
                              : 'border-border bg-bg-secondary text-text-primary hover:border-accent/45',
                          )}
                        >
                          {cropName(crop)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-text-secondary">
                        {t('cropWorkbench.marketInventoryQty')}
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={500}
                        value={marketQty}
                        onChange={(e) => setMarketQty(Math.max(0, Number(e.target.value) || 0))}
                        className="w-full rounded-xl border border-border bg-bg-secondary px-3 py-2 text-sm font-mono font-bold text-text-primary"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-text-secondary">
                        {t('cropWorkbench.marketDailyUsed')}
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={200}
                        value={dailyUsed}
                        onChange={(e) =>
                          setDailyUsed(Math.max(0, Math.min(200, Number(e.target.value) || 0)))
                        }
                        className="w-full rounded-xl border border-border bg-bg-secondary px-3 py-2 text-sm font-mono font-bold text-text-primary"
                      />
                    </div>
                  </div>

                  {/* 本星 & 好友/街市报价滑块 */}
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-text-primary">
                          {t('cropWorkbench.ownPriceLabel')}
                        </span>
                        <span className="font-mono font-bold text-text-primary tabular-nums">
                          {ownPricePct}% ({marketPlan.ownUnitPrice} {t('cropWorkbench.coinUnit')})
                        </span>
                      </div>
                      <input
                        type="range"
                        min={100}
                        max={300}
                        step={5}
                        value={ownPricePct}
                        onChange={(e) => setOwnPricePct(Number(e.target.value))}
                        className="w-full accent-[var(--color-accent)] cursor-pointer"
                      />
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-text-primary">
                          {t('cropWorkbench.friendPriceLabel')}
                        </span>
                        <span className="font-mono font-bold text-text-primary tabular-nums">
                          {friendPricePct}% ({marketPlan.friendUnitPrice}{' '}
                          {t('cropWorkbench.coinUnit')})
                        </span>
                      </div>
                      <input
                        type="range"
                        min={100}
                        max={300}
                        step={5}
                        value={friendPricePct}
                        onChange={(e) => setFriendPricePct(Number(e.target.value))}
                        className="w-full accent-[var(--color-accent)] cursor-pointer"
                      />
                    </div>
                  </div>

                  {/* 当期收获 & 果实形态开关 */}
                  <div className="flex flex-wrap items-center gap-4 pt-2 border-t border-border/60 text-xs">
                    <label className="inline-flex items-center gap-2 font-medium text-text-primary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isCurrentPeriod}
                        onChange={(e) => setIsCurrentPeriod(e.target.checked)}
                        className="h-3.5 w-3.5 rounded accent-[var(--color-accent)]"
                      />
                      <span>{t('cropWorkbench.isCurrentPeriodLabel')}</span>
                    </label>
                    <label className="inline-flex items-center gap-2 font-medium text-text-primary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={useKingUnit}
                        onChange={(e) => setUseKingUnit(e.target.checked)}
                        className="h-3.5 w-3.5 rounded accent-[var(--color-accent)]"
                      />
                      <span>{t('cropWorkbench.useKingPriceLabel')}</span>
                    </label>
                  </div>
                </div>

                {/* 右侧：收益方案与建议 */}
                <div className="lg:col-span-6 space-y-4">
                  <div
                    className={clsx(
                      'rounded-2xl border p-4 flex items-start gap-2.5 text-sm leading-relaxed',
                      marketPlan.adviceTone === 'success'
                        ? 'border-success/40 bg-success/10 text-text-primary'
                        : marketPlan.adviceTone === 'warning'
                          ? 'border-warning/40 bg-warning/10 text-text-primary'
                          : 'border-accent/40 bg-accent/10 text-text-primary',
                    )}
                  >
                    <Coins className="h-5 w-5 mt-0.5 shrink-0" />
                    <span className="font-medium">
                      {marketPlan.adviceLocalized(lang)}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-2xl border border-border bg-bg-primary p-4">
                      <p className="text-xs text-text-secondary">
                        {t('cropWorkbench.totalRevenueLabel')}
                      </p>
                      <p className="mt-1 text-2xl font-bold text-text-primary tabular-nums">
                        {marketPlan.totalRevenue.toLocaleString()}{' '}
                        <span className="text-xs font-medium text-text-secondary">
                          {t('cropWorkbench.coinUnit')}
                        </span>
                      </p>
                    </div>
                    <div className="rounded-2xl border border-border bg-bg-primary p-4">
                      <p className="text-xs text-text-secondary">
                        {t('cropWorkbench.friendGainLabel')}
                      </p>
                      <p className="mt-1 text-2xl font-bold text-text-primary tabular-nums">
                        +{marketPlan.friendExtraGain.toLocaleString()}
                      </p>
                    </div>
                    <div className="rounded-2xl border border-border bg-bg-primary p-4">
                      <p className="text-xs text-text-secondary">
                        {t('cropWorkbench.dispatchSplitLabel')}
                      </p>
                      <p className="mt-1 text-base font-bold text-text-primary tabular-nums">
                        {t('cropWorkbench.dispatchSplitVal', {
                          own: marketPlan.sellOwnCount,
                          friend: marketPlan.sellFriendCount,
                        })}
                      </p>
                    </div>
                    <div className="rounded-2xl border border-border bg-bg-primary p-4">
                      <p className="text-xs text-text-secondary">
                        {t('cropWorkbench.remainingStockLabel')}
                      </p>
                      <p className="mt-1 text-base font-bold text-text-primary tabular-nums">
                        {marketPlan.remainingCount}
                      </p>
                    </div>
                  </div>

                  {!isCurrentPeriod && marketPlan.nonCurrentLoss > 0 && (
                    <div className="rounded-xl border border-error/35 bg-error/10 p-3 text-xs text-text-primary flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                      <span>
                        {t('cropWorkbench.nonCurrentLossWarn', {
                          loss: marketPlan.nonCurrentLoss.toLocaleString(),
                        })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 4: 153 种作物图鉴 & 种植 1~12 级成长路线 ── */}
          {tab === 'progress' && (
            <div className="space-y-5">
              {/* 总图鉴横幅 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-base font-bold text-text-primary">
                      {t('cropWorkbench.codexTitle')}
                    </h3>
                    <p className="mt-0.5 text-xs text-text-secondary">
                      {t('cropWorkbench.codexSub', {
                        radiantOwned: ownedRadiantCount,
                        radiantTotal: totalRadiantCount,
                      })}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-lg font-bold text-text-primary tabular-nums">
                      {ownedFruits.size} / {totalFruitsCount} ({ownedPct}%)
                    </span>
                    <button
                      type="button"
                      onClick={() => setOwnedFruits(new Set())}
                      className="rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs font-medium text-text-secondary hover:underline"
                    >
                      {t('cropWorkbench.clearAll')}
                    </button>
                  </div>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-300"
                    style={{ width: `${ownedPct}%` }}
                  />
                </div>
              </div>

              {/* 种植 1~12 级路线 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-text-primary">
                    {t('cropWorkbench.levelRoadmapTitle')}
                  </h3>
                  <span className="text-xs text-text-secondary">
                    {t('cropWorkbench.currentLevelHint', { lv: plantingLevel })}
                  </span>
                </div>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
                  {PLANTING_LEVELS.map((lv) => {
                    const reached = plantingLevel >= lv.level;
                    const isCurrent = plantingLevel === lv.level;
                    return (
                      <button
                        key={lv.level}
                        type="button"
                        onClick={() => setMeta((prev) => ({ ...prev, plantingLevel: lv.level }))}
                        className={clsx(
                          'rounded-xl border p-3 text-left transition-all space-y-1.5',
                          isCurrent
                            ? 'border-accent bg-accent/12 ring-1 ring-accent/35'
                            : reached
                              ? 'border-success/35 bg-success/8'
                              : 'border-border bg-bg-secondary/65 hover:border-accent/40',
                        )}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-text-primary">
                            Lv.{lv.level}
                          </span>
                          <span className="text-[11px] font-mono text-text-secondary">
                            {t('cropWorkbench.maxBagsCap', { bags: lv.maxFertilizerBags })}
                          </span>
                        </div>
                        <p className="text-[11px] text-text-primary font-medium">
                          {t('cropWorkbench.reqPrefix')}：
                          {levelReqs(lv).join(' + ')}
                        </p>
                        <p className="text-[11px] text-text-secondary leading-relaxed">
                          {levelUnlocks(lv).join(' · ')}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 17 种作物 × 9 形态勾选 */}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-4">
                {CROP_CATALOG.map((crop) => {
                  const cnt = crop.fruits.filter((f) => ownedFruits.has(f.id)).length;
                  const allOwned = cnt === crop.fruits.length;
                  return (
                    <div
                      key={crop.seedId}
                      className="rounded-[10px] border border-border bg-bg-elevated py-3.5 px-4 shadow-[var(--mp-card-shadow)] space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <HandbookItemIcon name={crop.name} size={28} />
                          <span className="text-sm font-bold text-text-primary">{cropName(crop)}</span>
                          <span className="rounded-full bg-bg-tertiary px-2 py-0.5 text-xs font-mono text-text-secondary">
                            {cnt}/{crop.fruits.length}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => toggleWholeCropOwned(crop.seedId, !allOwned)}
                          className="text-xs font-semibold text-text-primary hover:underline"
                        >
                          {allOwned
                            ? t('cropWorkbench.unselectCrop')
                            : t('cropWorkbench.selectAllCrop')}
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {crop.fruits.map((f, idx) => {
                          const checked = ownedFruits.has(f.id);
                          const isRadiant = idx >= 5;
                          return (
                            <button
                              key={f.id}
                              type="button"
                              onClick={() => toggleOwnedFruit(f.id)}
                              className={clsx(
                                'inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs transition-all',
                                checked
                                  ? 'border-success/55 bg-success/12 text-text-primary font-semibold'
                                  : isRadiant
                                    ? 'border-accent/35 bg-accent/5 text-text-primary hover:border-accent/60'
                                    : 'border-border bg-bg-secondary text-text-secondary hover:text-text-primary',
                              )}
                            >
                              {checked && <Check className="h-3 w-3" />}
                              <HandbookItemIcon name={f.name} size={23} />
                              <span>{localizedItemName(f.name, undefined, lang)}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          </>}
      </div>
      {isPage && detailCrop && (
        <DialogFrame
          open
          onClose={() => setDetailSeed(null)}
          title={cropName(detailCrop)}
          width={760}
          closeLabel={t('common.close')}
        >
          <CropHandbookDetail
            crop={detailCrop}
            owned={ownedFruits}
            onToggle={toggleOwnedFruit}
            onRecipe={onJumpToRecipe}
            onRadiant={() => {
              setSelectedSeedId(detailCrop.seedId);
              setSelectedMutantIdx(0);
              setDetailSeed(null);
              setTab('radiant');
            }}
          />
        </DialogFrame>
      )}
    </>
  );

  if (isPage) {
    return (
      <div className="flex-1 min-h-0 flex flex-col bg-bg-canvas text-text-primary overflow-hidden">
        {workbenchContent}
      </div>
    );
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[130] flex items-center justify-center bg-black/60 backdrop-blur-[3px] p-4 sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={t('cropWorkbench.title')} tabIndex={-1} className="flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-2xl">
        {workbenchContent}
      </div>
    </div>,
    document.body,
  );
}
