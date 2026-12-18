import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import { BookOpen, Check, Pin, RotateCcw, Target } from 'lucide-react';
import { useHandbookProgress } from '@/hooks/useHandbookProgress';
import { CreatureAlbum } from './handbook/CreatureAlbum';
import { albumKindLabel, albumKinds, compareAlbumSlots } from '@/utils/creatureAlbum';
import { AlbumControls } from './handbook/AlbumControls';
import { useIsMobile } from '@/hooks/useIsMobile';
import { handbookCreatureDescription, handbookName, isVietnameseLanguage } from '@/utils/handbook';
import {
  creatureAreaFilters,
  creatureAreas,
  creatureById,
  creatureInArea,
  creatureKinds,
  creatures,
  creatureSets,
  creatureStarseaScopes,
  createDefaultCreatureFilters,
  filterCreatures,
  getHabitatsForKind,
  type CreatureAreaFilter,
  type CreatureFilters,
  type CreatureMatchMode,
  type CreatureSortMode,
} from '@/utils/handbookCreatures';
import { getIsletCreatureIds, isletById, islets, isletsForCreature } from '@/utils/handbookStarsea';
import {
  buildPlanFromFilters,
  summarizeCreaturePool,
  type FarmingPlan,
} from '@/utils/creaturePlanner';
import { DialogFrame } from './ui/DialogFrame';
import { CreaturePlannerPanel } from './handbook/CreaturePlannerPanel';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import {
  HandbookChoice,
  HandbookHero,
  HandbookLayoutToggle,
  HandbookLink,
  HandbookModal,
  HandbookProgressPill,
  HandbookSearch,
  HandbookSection,
  handbookControl,
  type HandbookLayout,
} from './handbook/HandbookUI';

const IDS = new Set(creatureById.keys());
const PAGE_SIZE = 36;
const MAX_COMPARE_PLANS = 3;

function creatureThumbClass(rank: number) {
  if (rank === 3) {
    return 'bg-[#fff8e6] border-[#f3d796] dark:bg-[rgba(245,177,74,0.14)] dark:border-[rgba(245,177,74,0.38)]';
  }
  if (rank === 2) {
    return 'bg-[#f5effe] border-[#decdf9] dark:bg-[rgba(168,122,255,0.15)] dark:border-[rgba(168,122,255,0.38)]';
  }
  return 'bg-[#edf5ff] border-[#c5ddfc] dark:bg-[rgba(96,165,250,0.16)] dark:border-[rgba(96,165,250,0.36)]';
}

function creatureRankTagClass(rank: number) {
  if (rank === 3) {
    return 'bg-[#fff8e6] text-[#925c0b] dark:bg-[rgba(245,177,74,0.14)] dark:text-[#f7ca7c] font-semibold';
  }
  if (rank === 2) {
    return 'bg-[#f5effe] text-[#6d31c8] dark:bg-[rgba(168,122,255,0.15)] dark:text-[#d1b5ff] font-semibold';
  }
  return 'bg-[#edf5ff] text-[#2563eb] dark:bg-[rgba(96,165,250,0.16)] dark:text-[#93c5fd] font-semibold';
}
/** Creature catalog sources are published in Chinese; unknown ones are shown as-is. */
const HIGHLIGHT_LABELS: Readonly<Record<'zh-TW' | 'en' | 'ja' | 'ko' | 'vi', Readonly<Record<string, string>>>> = {
  'zh-TW': {
    可能有毒: '可能有毒',
    有毒: '有毒',
    有毒刺: '有毒刺',
    毒刺: '毒刺',
    毒性: '毒性',
  },
  en: {
    可能有毒: 'Possibly venomous',
    有毒: 'Venomous',
    有毒刺: 'Venomous spines',
    毒刺: 'Venomous spine',
    毒性: 'Toxic',
  },
  ja: {
    可能有毒: '毒がある可能性',
    有毒: '有毒',
    有毒刺: '毒針あり',
    毒刺: '毒針',
    毒性: '毒性あり',
  },
  ko: {
    可能有毒: '독이 있을 수 있음',
    有毒: '유독',
    有毒刺: '독가시 있음',
    毒刺: '독가시',
    毒性: '독성',
  },
  vi: {
    可能有毒: 'Có thể có độc',
    有毒: 'Có độc',
    有毒刺: 'Có gai độc',
    毒刺: 'Gai độc',
    毒性: 'Có độc tính',
  },
};

function localizeHighlight(tag: string, language: string): string {
  const lower = language.toLowerCase();
  if (lower === 'zh-cn') return tag;
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') return HIGHLIGHT_LABELS['zh-TW'][tag] ?? tag;
  if (lower.startsWith('zh')) return tag;
  if (isVietnameseLanguage(language)) return HIGHLIGHT_LABELS.vi[tag] ?? tag;
  if (lower.startsWith('ja')) return HIGHLIGHT_LABELS.ja[tag] ?? tag;
  if (lower.startsWith('ko')) return HIGHLIGHT_LABELS.ko[tag] ?? tag;
  return HIGHLIGHT_LABELS.en[tag] ?? tag;
}

const SOURCE_LABEL_KEYS: Record<string, string> = {
  钓鱼: 'sourceFishing', 捕虫: 'sourceBugCatching', 赶海: 'sourceClamming',
  海岸区域捕获: 'sourceCoastalCatch', 河域钓取: 'sourceRiverFishing', 海域钓取: 'sourceSeaFishing',
};

const FILTER_OPTIONS = {
  progress: ['all', 'missing', 'owned'],
  season: ['any', 'spring', 'summer', 'autumn', 'winter'],
  time: ['any', 'day', 'night'],
  weather: ['any', 'clear', 'rain', 'snow'],
  rank: ['any', '1', '2', '3'],
} as const;

const MATCH_MODE_OPTIONS: readonly CreatureMatchMode[] = ['pool', 'exclusive'];
const SORT_OPTIONS: readonly CreatureSortMode[] = ['default', 'missingFirst', 'rankDesc', 'priceDesc'];

const SELECT_CLASS =
  'h-8 rounded-[8px] border border-border bg-bg-elevated px-2.5 text-xs text-text-primary hover:border-border-strong transition-colors';

type WorkbenchMode = 'browse' | 'planner';

interface Props {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  backBanner?: ReactNode;
  initialCreatureId?: string | null;
  jumpSeq?: number;
  onJumpToStarsea?: (isletId: string, highlightCreatureId?: string) => void;
}

export function CreatureWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  backBanner,
  initialCreatureId,
  jumpSeq,
  onJumpToStarsea,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const isPage = variant === 'page';
  const isMobile = useIsMobile();
  const modeInHeader = isPage && !isMobile;
  const modeGroup = useRef<HTMLDivElement>(null);
  const pendingFocusIndex = useRef(-1);
  // The breakpoint moves this group between parents. Capture focus before React detaches it.
  const attachModeGroup = useCallback((group: HTMLDivElement | null) => {
    modeGroup.current = group;
    if (!group) return;
    return () => {
      const children = group.children;
      pendingFocusIndex.current =
        children && typeof document !== 'undefined'
          ? Array.from(children).findIndex((button) => button === document.activeElement)
          : -1;
      modeGroup.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    const idx = pendingFocusIndex.current;
    pendingFocusIndex.current = -1;
    if (idx < 0) return;
    const button = modeGroup.current?.children?.[idx];
    if (button && typeof (button as { focus?: unknown }).focus === 'function') {
      (button as HTMLElement).focus();
    }
  });
  const [mode, setMode] = useState<WorkbenchMode>('browse');
  const [id, setId] = useState(initialCreatureId);
  const [layout, setLayout] = useState<HandbookLayout | 'album'>('grid');
  const inAlbum = layout === 'album';
  const [page, setPage] = useState(0);
  const [selectedIsletId, setSelectedIsletId] = useState<string>('any');
  const [plannerArea, setPlannerArea] = useState<CreatureAreaFilter>('all');
  const [targetIds, setTargetIds] = useState<string[]>([]);
  const [pinnedPlans, setPinnedPlans] = useState<FarmingPlan[]>([]);
  const { owned, toggle, mark, saveFailed } = useHandbookProgress(
    'maapetit-creature-owned-v1',
    IDS,
    open,
  );

  const [filters, setFilters] = useState<CreatureFilters>(() => {
    const target = initialCreatureId ? creatureById.get(initialCreatureId) : undefined;
    const area = target ? creatureAreas.find((a) => creatureInArea(target, a)) : undefined;
    return createDefaultCreatureFilters(area ?? 'all');
  });

  const lastAppliedJumpSeqRef = useRef<number>(0);
  const initializedModalRef = useRef(false);

  // Sync deep-link target when reopening or jumping across modules
  useEffect(() => {
    if (!open) return;
    if (isPage && jumpSeq !== undefined) {
      if (jumpSeq === 0 || jumpSeq === lastAppliedJumpSeqRef.current) return;
      lastAppliedJumpSeqRef.current = jumpSeq;
    } else if (!isPage) {
      if (initializedModalRef.current) return;
      initializedModalRef.current = true;
    }
    if (initialCreatureId === undefined) return;
    setId(initialCreatureId);
    if (initialCreatureId) {
      const target = creatureById.get(initialCreatureId);
      const area = target ? creatureAreas.find((a) => creatureInArea(target, a)) : undefined;
      if (area) {
        setFilters((prev) => ({
          ...prev,
          area: prev.area === 'all' ? 'all' : area,
        }));
      }
    }
  }, [open, isPage, jumpSeq, initialCreatureId]);

  const creature = id ? creatureById.get(id) : undefined;
  const label = (value: string) => t(`handbook.labels.${value}`, { defaultValue: value });

  const kinds = inAlbum ? albumKinds : creatureKinds;
  const kindOptions = (['all', ...kinds] as const).map((kind) => ({
    id: kind,
    label: inAlbum && kind !== 'all' ? t(albumKindLabel[kind]) : label(kind),
  }));
  const habitatOptions = useMemo(() => getHabitatsForKind(filters.kind), [filters.kind]);
  const isletAllowedIds = useMemo(() => {
    if (filters.area !== 'starsea' || selectedIsletId === 'any') return undefined;
    const islet = isletById.get(selectedIsletId);
    return islet ? new Set(getIsletCreatureIds(islet)) : undefined;
  }, [filters.area, selectedIsletId]);

  const sortedIslets = useMemo(
    () =>
      [...islets].sort((a, b) =>
        handbookName(a.names, language).localeCompare(handbookName(b.names, language), language),
      ),
    [language],
  );

  const visible = useMemo(
    () => filterCreatures(filters, owned, isletAllowedIds),
    [filters, owned, isletAllowedIds],
  );
  const poolSummary = useMemo(() => summarizeCreaturePool(visible, owned), [visible, owned]);

  const counts = useMemo(
    () =>
      creatureAreaFilters.map((area) => ({
        area,
        count: filterCreatures(
          {
            ...filters,
            area,
            starseaScope: area === 'starsea' ? filters.starseaScope : 'any',
          },
          owned,
          area === 'starsea' ? isletAllowedIds : undefined,
        ).length,
      })),
    [filters, owned, isletAllowedIds],
  );

  const currentScenarioPlan = useMemo(
    () =>
      buildPlanFromFilters(filters, owned, {
        isletId: filters.area === 'starsea' && selectedIsletId !== 'any' ? selectedIsletId : undefined,
        targetIds,
      }),
    [filters, owned, selectedIsletId, targetIds],
  );
  const currentScenarioPinned = useMemo(
    () => pinnedPlans.some((plan) => plan.id === currentScenarioPlan.id),
    [pinnedPlans, currentScenarioPlan.id],
  );

  const hasNonDefaultFilters =
    filters.area !== 'all' ||
    filters.kind !== 'all' ||
    filters.query.trim().length > 0 ||
    filters.progress !== 'all' ||
    filters.season !== 'any' ||
    filters.time !== 'any' ||
    filters.weather !== 'any' ||
    filters.rank !== 'any' ||
    (filters.habitat ?? 'any') !== 'any' ||
    (filters.starseaScope ?? 'any') !== 'any' ||
    selectedIsletId !== 'any' ||
    (filters.matchMode ?? 'pool') !== 'pool' ||
    (!inAlbum && (filters.sortBy ?? 'default') !== 'default');

  const maxPage = Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1);
  const shownPage = Math.min(page, maxPage);
  const set = creature?.set ? creatureSets.get(creature.set) : undefined;
  const members = set ? creatures.filter((item) => item.set === set.id) : [];
  if (inAlbum) members.sort(compareAlbumSlots);
  const collected = members.filter((item) => owned.has(item.id)).length;
  const encounterIslets = creature ? isletsForCreature(creature.id) : [];
  const isCreatureTargeted = creature ? targetIds.includes(creature.id) : false;

  function change<K extends keyof CreatureFilters>(key: K, value: CreatureFilters[K]) {
    setFilters((previous) => {
      const next: CreatureFilters = { ...previous, [key]: value };
      if (key === 'kind') {
        const allowedHabitats = getHabitatsForKind(value as CreatureFilters['kind']);
        if (next.habitat && next.habitat !== 'any' && !allowedHabitats.includes(next.habitat)) {
          next.habitat = 'any';
        }
      }
      if (key === 'area' && value !== 'starsea') {
        next.starseaScope = 'any';
        setSelectedIsletId('any');
      }
      if (key === 'starseaScope' && value !== 'any') {
        setSelectedIsletId('any');
      }
      return next;
    });
    setPage(0);
  }

  function resetAllFilters() {
    setFilters(createDefaultCreatureFilters('all'));
    setSelectedIsletId('any');
    setPage(0);
  }

  function toggleTarget(creatureId: string) {
    setTargetIds((previous) =>
      previous.includes(creatureId)
        ? previous.filter((entry) => entry !== creatureId)
        : [...previous, creatureId],
    );
  }

  function openPlannerForCreature(creatureId: string) {
    setTargetIds((previous) => (previous.includes(creatureId) ? previous : [...previous, creatureId]));
    setId(null);
    setMode('planner');
  }

  function togglePinPlan(plan: FarmingPlan) {
    setPinnedPlans((previous) => {
      if (previous.some((entry) => entry.id === plan.id)) {
        return previous.filter((entry) => entry.id !== plan.id);
      }
      if (previous.length >= MAX_COMPARE_PLANS) return previous;
      return [...previous, plan];
    });
  }

  const plannerBadgeCount = targetIds.length + pinnedPlans.length;
  const areaLabel = (area: CreatureAreaFilter) => (area === 'all' ? label('allAreas') : label(area));

  const detailContent = creature && (
    <div key={creature.id} className="space-y-4">
      <HandbookHero
        name={handbookName(creature.names, language)}
        icon={creature.names['zh-CN']}
        tone={creature.kind === 'fish' ? 'accent' : creature.kind === 'shore' ? 'warning' : 'success'}
        caption={language.toLowerCase().startsWith('zh') ? `${creature.names.en} · ${creature.names['zh-TW']}` : undefined}
      >
        <p className="text-sm">
          {label(creature.kind)} · {'★'.repeat(creature.rank)}
          {creature.size?.length ? ` · ${creature.size.map((size) => size.toFixed(2)).join('–')} cm` : ''}
          {creature.price != null ? ` · ${t('handbook.price', { price: creature.price })}` : ''}
        </p>
        <p className="text-sm text-text-secondary">
          {creature.description && handbookCreatureDescription(creature.id, creature.description, language)}
        </p>
        {creature.highlights.length > 0 && (
          <p className="rounded-[8px] border border-accent/35 bg-[var(--mp-accent-soft)] p-2 text-sm text-text-primary">
            {creature.highlights.map((h) => localizeHighlight(h, language)).join(' · ')}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => toggle(creature.id)}
            aria-pressed={owned.has(creature.id)}
            className="mp-btn mp-btn-sm"
          >
            {t(owned.has(creature.id) ? 'handbook.labels.owned' : 'handbook.markOwned')}
          </button>
          <button
            type="button"
            onClick={() => toggleTarget(creature.id)}
            aria-pressed={isCreatureTargeted}
            className={clsx(
              'mp-btn mp-btn-sm',
              isCreatureTargeted && 'border-accent! bg-[var(--mp-selected-bg)]! text-text-primary font-semibold',
            )}
          >
            <Target size={14} />
            <span>{t(isCreatureTargeted ? 'handbook.removeTarget' : 'handbook.addTarget')}</span>
          </button>
          <button
            type="button"
            onClick={() => openPlannerForCreature(creature.id)}
            className="mp-btn mp-btn-sm mp-btn-primary"
          >
            <span>{t('handbook.planForCreature')} →</span>
          </button>
        </div>
      </HandbookHero>

      <HandbookSection title={t('handbook.conditions')}>
        <dl className="grid grid-cols-2 gap-2 md:grid-cols-5">
          {(
            [
              ['area', label(creature.where), false],
              ['habitat', label(creature.habitat), false],
              [
                'season',
                creature.seasons.map(label).join(' · ') || label('yearRound'),
                creature.seasons.length > 0,
              ],
              [
                'time',
                label(creature.time === 'all' ? 'allDay' : creature.time),
                creature.time !== 'all',
              ],
              [
                'weather',
                label(creature.weather === 'all' ? 'anyWeather' : creature.weather),
                creature.weather !== 'all',
              ],
            ] as const
          ).map(([field, value, limited]) => (
            <div
              key={field}
              className={clsx(
                'rounded-[8px] border p-2.5',
                limited
                  ? 'border-accent/45 bg-[var(--mp-accent-soft)]'
                  : 'border-border bg-bg-canvas',
              )}
            >
              <dt className="text-xs text-text-secondary">{label(field)}</dt>
              <dd className="mt-0.5 text-sm font-semibold text-text-primary">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm">{creature.sources.map((source) => label(SOURCE_LABEL_KEYS[source] ?? source)).join(' · ')}</p>
        <p className="text-xs text-text-secondary">{t('handbook.conditionsHint')}</p>
      </HandbookSection>

      {set && (
        <HandbookSection title={`${t('handbook.collection')} · ${handbookName(set.names, language)}`}>
          <p className="text-sm">
            {t('handbook.collectedCount', { count: collected, total: members.length })}
          </p>
          <progress
            className="h-2 w-full accent-accent"
            aria-label={t('handbook.collection')}
            value={collected}
            max={members.length}
          />
          <div className="flex flex-wrap gap-2">
            {members.map((item) => (
              <HandbookLink
                key={item.id}
                icon={item.names['zh-CN']}
                active={item.id === id}
                onClick={() => setId(item.id)}
              >
                {handbookName(item.names, language)} {owned.has(item.id) && '✓'}
              </HandbookLink>
            ))}
          </div>
        </HandbookSection>
      )}

      {encounterIslets.length > 0 && (
        <HandbookSection title={t('handbook.starsea')}>
          <div className="flex flex-wrap gap-2">
            {encounterIslets.map((islet) => (
              <HandbookLink
                key={islet.id}
                onClick={onJumpToStarsea && (() => onJumpToStarsea(islet.id, creature.id))}
              >
                {handbookName(islet.names, language)} ›
              </HandbookLink>
            ))}
          </div>
        </HandbookSection>
      )}
    </div>
  );

  const modeOptions: ReadonlyArray<{ id: WorkbenchMode; label: string }> = [
    { id: 'browse', label: t('handbook.creatureBrowseTab') },
    {
      id: 'planner',
      label:
        plannerBadgeCount > 0
          ? `${t('handbook.creaturePlannerTab')} (${plannerBadgeCount})`
          : t('handbook.creaturePlannerTab'),
    },
  ];

  const modeChoice = (
    <HandbookChoice
      ref={attachModeGroup}
      value={mode}
      onChange={setMode}
      label={t('handbook.creatures')}
      options={modeOptions}
    />
  );

  return (
    <HandbookModal
      open={open}
      onClose={onClose}
      variant={variant}
      backBanner={backBanner}
      navigationBack={navigationBack}
      onBack={!isPage && creature ? () => setId(null) : undefined}
      title={t('handbook.creatures')}
      saveFailed={saveFailed}
      headerLeft={
        isPage ? (
          <div className="mp-rail" role="tablist" aria-label={label('area')}>
            <div className="mp-rail-scroll">
              {counts.map(({ area, count }) => {
                const active = mode === 'browse' ? filters.area === area : plannerArea === area;
                return (
                  <button
                    key={area}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() =>
                      mode === 'browse' ? change('area', area) : setPlannerArea(area)
                    }
                    className={clsx('mp-rail-tab', active && 'is-active')}
                  >
                    <span>
                      {mode === 'browse' ? `${areaLabel(area)} (${count})` : areaLabel(area)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : undefined
      }
      headerExtra={
        isPage ? (
          <>
            <HandbookProgressPill
              label={t('handbook.creatureCollectionPill', '生物收集')}
              current={owned.size}
              total={creatures.length}
            />
            <AlbumControls />
            {modeInHeader && modeChoice}
          </>
        ) : undefined
      }
    >
      {!isPage && detailContent ? (
        detailContent
      ) : (
        <div className="flex-1 flex flex-col gap-4">
          {!modeInHeader && modeChoice}

          {mode === 'planner' ? (
            <CreaturePlannerPanel
              language={language}
              isPage={isPage}
              area={plannerArea}
              onAreaChange={setPlannerArea}
              owned={owned}
              targetIds={targetIds}
              pinnedPlans={pinnedPlans}
              onToggleTarget={toggleTarget}
              onClearTargets={() => setTargetIds([])}
              onToggleOwned={toggle}
              onOpenCreature={(creatureId) => setId(creatureId)}
              onTogglePinPlan={togglePinPlan}
              onClearPinnedPlans={() => setPinnedPlans([])}
              onJumpToStarsea={onJumpToStarsea}
            />
          ) : (
            <>
              <div className="rounded-[10px] border border-border bg-bg-elevated px-3.5 py-3 shadow-[var(--mp-card-shadow)] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {!isPage ? (
                    <HandbookChoice
                      value={filters.area}
                      onChange={(value) => change('area', value)}
                      label={label('area')}
                      options={counts.map(({ area, count }) => ({
                        id: area,
                        label: `${areaLabel(area)} (${count})`,
                      }))}
                    />
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
                      <HandbookSearch
                        value={filters.query}
                        onChange={(value) => change('query', value)}
                        placeholder={t('handbook.creatureSearchPlaceholder')}
                      />
                      <HandbookChoice
                        value={filters.kind}
                        onChange={(value) => change('kind', value)}
                        label={t('handbook.category')}
                        options={kindOptions}
                      />
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 justify-end">
                    {!isPage && (
                      <HandbookSearch
                        value={filters.query}
                        onChange={(value) => change('query', value)}
                      />
                    )}
                    {visible.length > 0 && (
                      <button
                        type="button"
                        disabled={!currentScenarioPinned && pinnedPlans.length >= MAX_COMPARE_PLANS}
                        title={
                          !currentScenarioPinned && pinnedPlans.length >= MAX_COMPARE_PLANS
                            ? t('handbook.compareLimitHint')
                            : undefined
                        }
                        onClick={() => togglePinPlan(currentScenarioPlan)}
                        className={clsx(
                          'mp-btn mp-btn-sm',
                          currentScenarioPinned &&
                            'border-accent! bg-[var(--mp-selected-bg)]! text-text-primary font-semibold',
                        )}
                      >
                        <Pin size={13} />
                        <span>
                          {t(
                            currentScenarioPinned
                              ? 'handbook.pinnedToCompare'
                              : 'handbook.pinCurrentScenario',
                          )}
                        </span>
                      </button>
                    )}
                    {visible.length > 0 && (
                      <button
                        type="button"
                        className="mp-btn mp-btn-sm"
                        onClick={() =>
                          mark(
                            visible.map((item) => item.id),
                            visible.some((item) => !owned.has(item.id)),
                          )
                        }
                      >
                        {t(
                          visible.every((item) => owned.has(item.id))
                            ? 'handbook.unmarkAll'
                            : 'handbook.markAll',
                        )}
                      </button>
                    )}
                    <HandbookLayoutToggle value={inAlbum ? null : layout} onChange={setLayout}>
                      <button
                        type="button"
                        aria-pressed={inAlbum}
                        onClick={() => setLayout('album')}
                        className={clsx('mp-segmented-item gap-1', inAlbum && 'is-active')}
                      >
                        <BookOpen size={14} />
                        {t('handbook.creatureAlbum')}
                      </button>
                    </HandbookLayoutToggle>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-border/60">
                  {!isPage && (
                    <HandbookChoice
                      value={filters.kind}
                      onChange={(value) => change('kind', value)}
                      label={t('handbook.category')}
                      options={kindOptions}
                    />
                  )}

                  <SelectDropdown
                    ariaLabel={label('habitat')}
                    value={filters.habitat ?? 'any'}
                    onChange={(val) => change('habitat', val)}
                    align="start"
                    minMenuWidth={150}
                    triggerClassName={SELECT_CLASS}
                    options={[
                      { value: 'any', label: `${label('habitat')}：${label('any')}` },
                      ...habitatOptions.map((habitat) => ({ value: habitat, label: label(habitat) })),
                    ]}
                  />

                  {filters.area === 'starsea' && (
                    <>
                      <SelectDropdown
                        ariaLabel={t('handbook.starseaRegionFilter')}
                        value={filters.starseaScope ?? 'any'}
                        onChange={(val) => change('starseaScope', val)}
                        align="start"
                        minMenuWidth={150}
                        triggerClassName={SELECT_CLASS}
                        options={creatureStarseaScopes.map((scope) => ({
                          value: scope,
                          label: scope === 'any'
                            ? `${t('handbook.starseaRegionFilter')}：${label(scope)}`
                            : label(scope),
                        }))}
                      />
                      <SelectDropdown
                        ariaLabel={t('handbook.starseaIsletFilter')}
                        value={selectedIsletId}
                        onChange={(val) => {
                          setSelectedIsletId(val);
                          if (val !== 'any') {
                            setFilters((previous) => ({ ...previous, starseaScope: 'any' }));
                          }
                          setPage(0);
                        }}
                        align="start"
                        minMenuWidth={160}
                        triggerClassName={SELECT_CLASS}
                        options={[
                          { value: 'any', label: t('handbook.allIslets') },
                          ...sortedIslets.map((islet) => ({
                            value: islet.id,
                            label: handbookName(islet.names, language),
                          })),
                        ]}
                      />
                    </>
                  )}

                  {(Object.keys(FILTER_OPTIONS) as (keyof typeof FILTER_OPTIONS)[]).map((key) => (
                    <SelectDropdown
                      key={key}
                      ariaLabel={key === 'progress' ? t('handbook.progress') : label(key)}
                      value={filters[key]}
                      onChange={(val) => change(key, val as CreatureFilters[typeof key])}
                      align="start"
                      minMenuWidth={132}
                      triggerClassName={SELECT_CLASS}
                      options={FILTER_OPTIONS[key].map((value) => ({
                        value,
                        label:
                          key === 'progress' && value === 'all'
                            ? `${t('handbook.progress')}：${label(value)}`
                            : value === 'any'
                              ? `${label(key)}：${label(value)}`
                              : label(value),
                      }))}
                    />
                  ))}

                  <SelectDropdown
                    ariaLabel={t('handbook.matchMode')}
                    value={filters.matchMode ?? 'pool'}
                    onChange={(val) => change('matchMode', val as CreatureMatchMode)}
                    align="start"
                    minMenuWidth={140}
                    triggerClassName={SELECT_CLASS}
                    options={MATCH_MODE_OPTIONS.map((value) => ({
                      value,
                      label: t(value === 'pool' ? 'handbook.matchPool' : 'handbook.matchExclusive'),
                    }))}
                  />

                  {!inAlbum && (
                    <SelectDropdown
                      ariaLabel={t('handbook.sortBy')}
                      value={filters.sortBy ?? 'default'}
                      onChange={(val) => change('sortBy', val as CreatureSortMode)}
                      align="start"
                      minMenuWidth={140}
                      triggerClassName={SELECT_CLASS}
                      options={SORT_OPTIONS.map((value) => ({
                        value,
                        label: t(
                          value === 'default'
                            ? 'handbook.sortDefault'
                            : value === 'missingFirst'
                              ? 'handbook.sortMissingFirst'
                              : value === 'rankDesc'
                                ? 'handbook.sortRankDesc'
                                : 'handbook.sortPriceDesc',
                        ),
                      }))}
                    />
                  )}

                  {hasNonDefaultFilters && (
                    <button
                      type="button"
                      onClick={resetAllFilters}
                      className="mp-btn mp-btn-sm"
                    >
                      <RotateCcw size={13} />
                      <span>{t('handbook.resetFilters')}</span>
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <p className="text-text-secondary tabular-nums">
                    {t('handbook.poolSummary', {
                      total: poolSummary.totalCount,
                      missing: poolSummary.missingCount,
                      rare: poolSummary.rareCount,
                      avgPrice: poolSummary.avgPrice,
                    })}
                  </p>
                  <p className="text-text-muted">{t(inAlbum ? 'handbook.creatureAlbumHint' : 'handbook.sharedPlanets')}</p>
                </div>
              </div>

              {visible.length ? (
                inAlbum ? (
                  <CreatureAlbum visible={visible} owned={owned} onOpen={setId} onToggle={toggle} />
                ) : layout === 'list' ? (
                  <div className="@container w-full" data-creature-list-stage="true">
                    <div className="hidden @[940px]:grid @[940px]:grid-cols-[262px_150px_minmax(0,1fr)_96px_38px] @[1120px]:grid-cols-[292px_172px_minmax(0,1fr)_110px_40px] @[1400px]:grid-cols-[332px_196px_minmax(0,1fr)_124px_44px] items-center gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5 px-3.5 @[1120px]:px-4 @[1400px]:px-5 pt-0.5 pb-1.5 text-[11px] font-semibold text-text-muted">
                      <span>{t('handbook.creatures')}</span>
                      <span>{label('habitat')}</span>
                      <span>{t('handbook.conditions')}</span>
                      <span className="text-right">{t('handbook.creatureColPrice')}</span>
                      <span className="text-center">{label('owned')}</span>
                    </div>
                    <div className="flex flex-col gap-3.5 @[940px]:gap-2 pt-2 pr-2 @[940px]:pt-0 @[940px]:pr-0">
                      {visible.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE).map((item) => {
                        const displayName = handbookName(item.names, language);
                        const rankText = label(item.rank === 3 ? 'gold' : item.rank === 2 ? 'purple' : 'common');
                        const whereText =
                          item.where === 'hexia'
                            ? t('handbook.whereShort.hexia')
                            : item.where === 'tafa'
                              ? t('handbook.whereShort.tafa')
                              : item.where.startsWith('starsea')
                                ? t('handbook.whereShort.starsea')
                                : t('handbook.whereShort.home');
                        const locText = item.habitat ? `${whereText} · ${label(item.habitat)}` : whereText;
                        const seasonPart =
                          item.seasons.length === 0 || item.seasons.length >= 4
                            ? label('yearRound')
                            : item.seasons.map(label).join(language.toLowerCase().startsWith('zh') ? '' : '/');
                        const timePart =
                          item.weather !== 'all'
                            ? label(item.weather)
                            : item.time !== 'all'
                              ? label(item.time)
                              : label('allDay');
                        const isSeasonRestricted = item.seasons.length === 1;
                        const isTimeRestricted = item.time !== 'all' || item.weather !== 'all';
                        const isRestricted = isSeasonRestricted || isTimeRestricted;
                        const isOwned = owned.has(item.id);
                        const checkBtnClass = clsx(
                          'w-[26px] h-[26px] rounded-full inline-flex items-center justify-center shrink-0 transition-colors cursor-pointer',
                          isOwned
                            ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
                            : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
                        );

                        return (
                          <article
                            key={item.id}
                            data-creature-list-row={item.id}
                            className="relative min-w-0 rounded-[10px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors py-3.5 px-4 @[940px]:py-2.5 @[940px]:px-3.5 @[1120px]:px-4 @[1400px]:px-5 flex flex-col gap-3 @[940px]:grid @[940px]:grid-cols-[262px_150px_minmax(0,1fr)_96px_38px] @[1120px]:grid-cols-[292px_172px_minmax(0,1fr)_110px_40px] @[1400px]:grid-cols-[332px_196px_minmax(0,1fr)_124px_44px] @[940px]:items-center @[940px]:gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5"
                          >
                            <button
                              type="button"
                              aria-pressed={isOwned}
                              aria-label={`${t('handbook.markOwned')} · ${displayName}`}
                              title={`${t('handbook.markOwned')} · ${displayName}`}
                              onClick={() => toggle(item.id)}
                              className={clsx(checkBtnClass, 'absolute -top-[7px] -right-[7px] z-10 @[940px]:hidden')}
                            >
                              <Check size={14} strokeWidth={2.6} />
                            </button>

                            <div className="flex items-start gap-4 @[940px]:gap-3 min-w-0">
                              <div className={clsx(
                                'w-[72px] h-[72px] rounded-[10px] p-1 @[940px]:w-[50px] @[940px]:h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] @[940px]:rounded-[9px] @[940px]:p-[3px] shrink-0 border inline-flex items-center justify-center overflow-hidden',
                                creatureThumbClass(item.rank),
                              )}>
                                <HandbookItemIcon name={item.names['zh-CN']} size={64} className="!w-full !h-full" />
                              </div>
                              <div className="flex-1 min-w-0 pt-[1px] flex flex-col gap-[5px]">
                                <button
                                  type="button"
                                  onClick={() => setId(item.id)}
                                  className="text-[16px] @[940px]:text-[15px] font-bold leading-[22px] @[940px]:leading-5 text-text-primary pr-3.5 @[940px]:pr-0 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                                >
                                  {displayName}
                                </button>
                                <div className="flex flex-wrap items-center gap-1">
                                  <span className={clsx('inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px]', creatureRankTagClass(item.rank))}>
                                    {rankText}
                                  </span>
                                  <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary">
                                    {label(item.kind)}
                                  </span>
                                </div>
                                <div
                                  data-creature-l2-loc={item.id}
                                  className="flex @[940px]:hidden items-center min-h-[18px] text-[11.5px] text-text-secondary"
                                >
                                  <span className="truncate">{locText}</span>
                                </div>
                              </div>
                            </div>

                            <div className="hidden @[940px]:block text-[12px] text-text-secondary truncate">
                              {locText}
                            </div>

                            <div className="hidden @[940px]:flex items-center flex-wrap gap-1.5 min-w-0">
                              <span
                                data-creature-l1-season={item.id}
                                className={clsx(
                                  'inline-flex items-center h-6 px-2 rounded-[4px] text-[11.5px] whitespace-nowrap',
                                  isSeasonRestricted
                                    ? 'bg-[#fef3c7] text-[#92400e] dark:bg-[rgba(251,191,36,0.14)] dark:text-[#fcd34d] font-semibold'
                                    : 'border border-border bg-bg-canvas font-medium text-text-primary',
                                )}
                              >
                                {seasonPart}
                              </span>
                              <span
                                data-creature-l1-time={item.id}
                                className={clsx(
                                  'inline-flex items-center h-6 px-2 rounded-[4px] text-[11.5px] whitespace-nowrap',
                                  isTimeRestricted
                                    ? 'bg-[#fef3c7] text-[#92400e] dark:bg-[rgba(251,191,36,0.14)] dark:text-[#fcd34d] font-semibold'
                                    : 'bg-bg-panel text-text-secondary font-medium',
                                )}
                              >
                                {timePart}
                              </span>
                            </div>

                            <div className="hidden @[940px]:block text-right text-[12.5px] font-semibold text-text-primary tabular-nums whitespace-nowrap">
                              {item.price !== null ? t('handbook.coinsAmount', { price: item.price }) : '—'}
                            </div>

                            <div className="hidden @[940px]:flex items-center justify-end relative z-10">
                              <button
                                type="button"
                                aria-pressed={isOwned}
                                aria-label={`${t('handbook.markOwned')} · ${displayName}`}
                                title={`${t('handbook.markOwned')} · ${displayName}`}
                                onClick={() => toggle(item.id)}
                                className={checkBtnClass}
                              >
                                <Check size={14} strokeWidth={2.6} />
                              </button>
                            </div>

                            <div className="mt-auto pt-[9px] border-t border-border/60 flex @[940px]:hidden items-center justify-between gap-2 text-[11.5px] leading-4 text-text-muted tabular-nums">
                              <span className="text-[12.5px] font-semibold text-text-primary">
                                {item.price !== null ? t('handbook.coinsAmount', { price: item.price }) : '—'}
                              </span>
                              <span className={clsx(
                                'inline-flex items-center h-6 px-2 rounded-[4px] text-[11.5px] shrink-0',
                                isRestricted
                                  ? 'bg-[#fef3c7] text-[#92400e] dark:bg-[rgba(251,191,36,0.14)] dark:text-[#fcd34d] font-semibold'
                                  : 'bg-bg-panel text-text-secondary font-medium',
                              )}>
                                {seasonPart} · {timePart}
                              </span>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2 items-stretch" data-creature-grid="true">
                    {visible.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE).map((item) => {
                      const displayName = handbookName(item.names, language);
                      const rankText =
                        label(item.rank === 3 ? 'gold' : item.rank === 2 ? 'purple' : 'common');
                      const whereText =
                        item.where === 'hexia'
                          ? t('handbook.whereShort.hexia')
                          : item.where === 'tafa'
                            ? t('handbook.whereShort.tafa')
                            : item.where.startsWith('starsea')
                              ? t('handbook.whereShort.starsea')
                              : t('handbook.whereShort.home');
                      const locText = item.habitat
                        ? `${whereText} · ${label(item.habitat)}`
                        : whereText;
                      const seasonPart =
                        item.seasons.length === 0 || item.seasons.length >= 4
                          ? label('yearRound')
                          : item.seasons.map(label).join(language.toLowerCase().startsWith('zh') ? '' : '/');
                      const timePart =
                        item.weather !== 'all'
                          ? label(item.weather)
                          : item.time !== 'all'
                            ? label(item.time)
                            : label('allDay');
                      const isRestricted =
                        item.time !== 'all' || item.weather !== 'all' || item.seasons.length === 1;
                      const footPillText = `${seasonPart} · ${timePart}`;
                      const isOwned = owned.has(item.id);

                      return (
                        <article
                          key={item.id}
                          data-creature-card={item.id}
                          className="relative @container min-w-0 rounded-[10px] border border-border bg-bg-elevated py-3.5 px-[clamp(14px,5cqi,18px)] shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors flex flex-col gap-3"
                        >
                          <button
                            type="button"
                            aria-pressed={isOwned}
                            aria-label={`${t('handbook.markOwned')} · ${displayName}`}
                            title={`${t('handbook.markOwned')} · ${displayName}`}
                            onClick={() => toggle(item.id)}
                            className={clsx(
                              'absolute -top-[7px] -right-[7px] z-10 w-[26px] h-[26px] rounded-full inline-flex items-center justify-center transition-colors cursor-pointer',
                              isOwned
                                ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
                                : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
                            )}
                          >
                            <Check size={14} strokeWidth={2.6} />
                          </button>

                          <div className="flex items-start gap-[clamp(16px,5.5cqi,20px)] min-w-0">
                            <div className={clsx(
                              'w-[72px] h-[72px] rounded-[10px] p-1 border shrink-0 inline-flex items-center justify-center overflow-hidden',
                              creatureThumbClass(item.rank),
                            )}>
                              <HandbookItemIcon name={item.names['zh-CN']} size={64} />
                            </div>
                            <div className="flex-1 min-w-0 min-h-[72px] pt-[1px] flex flex-col gap-[5px]">
                              <button
                                type="button"
                                onClick={() => setId(item.id)}
                                className="text-[16px] font-bold leading-[22px] text-text-primary pr-3.5 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                              >
                                {displayName}
                              </button>
                              <div className="flex items-center gap-1 whitespace-nowrap overflow-hidden">
                                <span className={clsx('inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px] shrink-0', creatureRankTagClass(item.rank))}>
                                  {rankText}
                                </span>
                                <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary shrink-0">
                                  {label(item.kind)}
                                </span>
                              </div>
                              <div className="flex items-center min-h-[18px] text-[11.5px] text-text-secondary">
                                <span className="truncate">{locText}</span>
                              </div>
                            </div>
                          </div>

                          <div className="mt-auto pt-[9px] border-t border-border/60 flex items-center justify-between gap-2 text-[11.5px] leading-4 text-text-muted tabular-nums">
                            <span className="text-[12.5px] font-semibold text-text-primary whitespace-nowrap">
                              {item.price !== null ? t('handbook.coinsAmount', { price: item.price }) : '—'}
                            </span>
                            <span
                              className={clsx(
                                'inline-flex items-center h-6 px-2 rounded-[4px] text-[11.5px] shrink-0 whitespace-nowrap',
                                isRestricted
                                  ? 'bg-[#fef3c7] text-[#92400e] dark:bg-[rgba(251,191,36,0.14)] dark:text-[#fcd34d] font-semibold'
                                  : 'bg-bg-panel text-text-secondary font-medium',
                              )}
                            >
                              {footPillText}
                            </span>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )
              ) : (
                <div className="flex-1 min-h-[200px] flex items-center justify-center rounded-[8px] border border-dashed border-border bg-bg-elevated text-sm text-text-secondary">
                  {t('handbook.noResults')}
                </div>
              )}

              {!inAlbum && maxPage > 0 && (
                <nav
                  aria-label={t('handbook.pagination')}
                  className="mt-auto pt-3 border-t border-border flex flex-wrap items-center justify-center gap-3 text-sm"
                >
                  <button
                    className={clsx(handbookControl, 'disabled:opacity-40')}
                    type="button"
                    disabled={shownPage === 0}
                    onClick={() => setPage(shownPage - 1)}
                  >
                    {t('handbook.previous')}
                  </button>
                  <span aria-live="polite" className="tabular-nums text-xs text-text-secondary">
                    {shownPage + 1} / {maxPage + 1}
                  </span>
                  <button
                    className={clsx(handbookControl, 'disabled:opacity-40')}
                    type="button"
                    disabled={shownPage >= maxPage}
                    onClick={() => setPage(shownPage + 1)}
                  >
                    {t('handbook.next')}
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      )}

      {isPage && detailContent && creature && (
        <DialogFrame
          open
          onClose={() => setId(null)}
          title={handbookName(creature.names, language)}
          width={760}
          closeLabel={t('common.close')}
        >
          {detailContent}
        </DialogFrame>
      )}
    </HandbookModal>
  );
}
