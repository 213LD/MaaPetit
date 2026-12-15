import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import { Pin, RotateCcw, Target } from 'lucide-react';
import { useHandbookProgress } from '@/hooks/useHandbookProgress';
import { useIsMobile } from '@/hooks/useIsMobile';
import { handbookName } from '@/utils/handbook';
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
  HandbookCard,
  HandbookChoice,
  HandbookHero,
  HandbookLayoutToggle,
  HandbookLink,
  HandbookMark,
  HandbookModal,
  HandbookProgressPill,
  HandbookSearch,
  HandbookSection,
  handbookControl,
  handbookGrid,
  type HandbookLayout,
} from './handbook/HandbookUI';

const IDS = new Set(creatureById.keys());
const PAGE_SIZE = 36;
const MAX_COMPARE_PLANS = 3;
/** Creature catalog sources are published in Chinese; unknown ones are shown as-is. */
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
  const [layout, setLayout] = useState<HandbookLayout>('grid');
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
    (filters.sortBy ?? 'default') !== 'default';

  const maxPage = Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1);
  const shownPage = Math.min(page, maxPage);
  const set = creature?.set ? creatureSets.get(creature.set) : undefined;
  const members = set ? creatures.filter((item) => item.set === set.id) : [];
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
        caption={`${creature.names.en} · ${creature.names['zh-TW']}`}
      >
        <p className="text-sm">
          {label(creature.kind)} · {'★'.repeat(creature.rank)}
          {creature.size?.length ? ` · ${creature.size.map((size) => size.toFixed(2)).join('–')} cm` : ''}
          {creature.price != null ? ` · ${t('handbook.price', { price: creature.price })}` : ''}
        </p>
        <p className="text-sm text-text-secondary">
          {creature.description && handbookName(creature.description, language)}
        </p>
        {creature.highlights.length > 0 && (
          <p className="rounded-[8px] border border-accent/35 bg-[var(--mp-accent-soft)] p-2 text-sm text-text-primary">
            {creature.highlights.join(' · ')}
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
              <div className="space-y-2.5">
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
                        options={(['all', ...creatureKinds] as const).map((kind) => ({
                          id: kind,
                          label: label(kind),
                        }))}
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
                    <HandbookLayoutToggle value={layout} onChange={setLayout} />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!isPage && (
                    <HandbookChoice
                      value={filters.kind}
                      onChange={(value) => change('kind', value)}
                      label={t('handbook.category')}
                      options={(['all', ...creatureKinds] as const).map((kind) => ({
                        id: kind,
                        label: label(kind),
                      }))}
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
                  <p className="text-text-muted">{t('handbook.sharedPlanets')}</p>
                </div>
              </div>

              {visible.length ? (
                layout === 'list' ? (
                  <div className="space-y-2">
                    {visible.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE).map((item) => (
                      <HandbookCard
                        key={item.id}
                        name={handbookName(item.names, language)}
                        icon={item.names['zh-CN']}
                        layout="list"
                        badge={
                          item.where === 'hexia'
                            ? label('onlyHexia')
                            : item.where === 'tafa'
                              ? label('onlyTafa')
                              : item.rank === 3
                                ? label('rare')
                                : label(item.kind)
                        }
                        subtitle={[
                          label(item.habitat),
                          item.price !== null && t('handbook.coinsAmount', { price: item.price }),
                          item.seasons.map(label).join(' · ') || label('yearRound'),
                          item.time !== 'all' && label(item.time),
                          item.weather !== 'all' && label(item.weather),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                        onOpen={() => setId(item.id)}
                        mark={{
                          checked: owned.has(item.id),
                          label: `${t('handbook.markOwned')} · ${handbookName(item.names, language)}`,
                          onToggle: () => toggle(item.id),
                        }}
                      />
                    ))}
                  </div>
                ) : (
                  <div className={handbookGrid}>
                    {visible.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE).map((item) => {
                      const displayName = handbookName(item.names, language);
                      const kindTone =
                        item.kind === 'fish' ? 'accent' : item.kind === 'shore' ? 'warn' : 'ok';
                      const rankTone =
                        item.rank === 3 ? 'gold' : item.rank === 2 ? 'purple' : 'neutral';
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

                      return (
                        <article key={item.id} className="mp-dex-card">
                          <div className="mp-dex-card-top">
                            <div className="mp-dex-thumb">
                              <HandbookItemIcon name={item.names['zh-CN']} size={40} />
                            </div>
                            <div className="mp-dex-card-info">
                              <button
                                type="button"
                                onClick={() => setId(item.id)}
                                className="mp-dex-card-title text-left after:absolute after:inset-0 after:rounded-[8px]"
                              >
                                {displayName}
                              </button>
                              <div className="mp-dex-card-meta">
                                <span className={clsx('mp-pill', kindTone)}>{label(item.kind)}</span>
                                <span className={clsx('mp-pill', rankTone)}>{rankText}</span>
                              </div>
                              {item.price !== null && (
                                <div className="mp-dex-card-meta">
                                  <span className="font-semibold text-text-primary">
                                    {t('handbook.coinsAmount', { price: item.price })}
                                  </span>
                                </div>
                              )}
                            </div>
                            <div className="relative z-10">
                              <HandbookMark
                                checked={owned.has(item.id)}
                                label={`${t('handbook.markOwned')} · ${displayName}`}
                                onToggle={() => toggle(item.id)}
                              />
                            </div>
                          </div>
                          <div className="mp-dex-card-foot">
                            <span className="truncate">{locText}</span>
                            <span
                              className={clsx('mp-pill shrink-0', isRestricted ? 'warn' : 'neutral')}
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

              {maxPage > 0 && (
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
