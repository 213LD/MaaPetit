import { useModalFocusTrap } from './ui/Modal';
import { DialogFrame } from './ui/DialogFrame';
import { FlowerFormula, FlowerHandbookDetail } from './handbook/FlowerHandbookDetail';
import { FlowerBreedBoard } from './FlowerBreedBoard';
import { FlowerPlacementPanel, useFlowerScan } from './FlowerPlacementPanel';
import { FlowerBreedingChart } from './FlowerBreedingChart';
import { ColorChip } from './FlowerColorChip';
import { HandbookBack, HandbookChoice, HandbookLayoutToggle, HandbookProgressPill, HandbookSearch, HandbookSection,
  WorkbenchNavigationBack, handbookSelected, type HandbookLayout, type ProgressFilter } from './handbook/HandbookUI';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import { flowerIsletName, flowerPinyin, getFlowerDetails, localizeFlowerText } from '@/utils/handbookFlowers';
import { getColorName, getFamilyName, getFlowerCategoryLabel, getFlowerDisplayName } from '@/utils/flowerLabels';
import {
  FLOWER_INVENTORY_KEY,
  KNOWN_FLOWER_KEYS,
  MAX_FLOWER_STOCK,
  getInventoryLayoutInputs,
  getParentStockUpdate,
  readInventory,
  syncParentDraft,
  type FlowerInventory,
} from '@/utils/flowerBoard';
import {
  CUSTOM_GARDEN_MAX_SIZE,
  CUSTOM_GARDEN_MIN_SIZE,
  FLOWER_PLAN_KEY,
  MAX_MAX_FLOWER_COUNT,
  canEditFlowerLayout,
  customFlowerPlan,
  defaultFlowerTrial,
  flowerPlanSettings,
  getTargetPriority,
  loadFlowerPlan,
  selectedFlowerRecipes,
  switchFlowerFamily,
  type FlowerPlan,
} from '@/utils/flowerPlan';
import { matchesHandbookQuery, matchesProgress } from '@/utils/handbook';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useSaveWorkbenchProgress } from '@/hooks/useSaveWorkbenchProgress';
import { useFlowerSolver } from '@/hooks/useFlowerSolver';
import { AlbumControls } from './handbook/AlbumControls';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Ban,
  BarChart3,
  BookOpen,
  Check,
  Droplets,
  Eraser,
  Flower2,
  Grid3X3,
  Info,
  Maximize2,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Sprout,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import {
  COLOR_SWATCHES,
  FLOWER_CATEGORIES,
  FLOWER_FAMILIES,
  WATER_BONUS_INFO,
  buildBreedingTree,
  canToggleMultiRecipe,
  computeEffectiveBreedingRate,
  estimateYieldDistribution,
  evaluateGarden,
  flowerKey,
  getAllBaseFlowerKeys,
  getFamilyColorTiers,
  getFamilyRecipes,
  getFlowerIconName,
  getMultiRecipeByproductColors,
  getMultiRecipeTopology,
  getNextUnlockableRecipes,
  getWaterBonusPct,
  minimumFlowerParents,
  type BreedingTreeNode,
  type FlowerCategoryId,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
  type FlowerRecipe,
  type QuantityMode,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';

const OWNED_STORAGE_KEY = 'maapetit-flower-owned-v1';
const MAX_COUNT_STORAGE_KEY = 'maapetit-flower-max-count-v1';
const DEFAULT_MAX_FLOWER_COUNT = MAX_FLOWER_STOCK;
const MIN_MAX_FLOWER_COUNT = 4;
const CUSTOM_GARDEN_SIZE_OPTIONS = Array.from(
  { length: CUSTOM_GARDEN_MAX_SIZE - CUSTOM_GARDEN_MIN_SIZE + 1 },
  (_, idx) => CUSTOM_GARDEN_MIN_SIZE + idx,
);
const GARDEN_SIZE_PRESETS = [
  { rows: 5, cols: 5, label: '5×5' },
  { rows: 7, cols: 7, label: '7×7' },
  { rows: 9, cols: 9, label: '9×9' },
] as const;

type WorkbenchTab = 'recipes' | 'simulator' | 'board' | 'collection';

interface FlowerWorkbenchModalProps {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  backBanner?: ReactNode;
  initialTarget?: { family: FlowerFamilyId; color: FlowerColorId; openDetail?: boolean } | null;
  jumpSeq?: number;
  onJumpToNeighbor?: (id: string) => void;
  onJumpToStarsea?: (id: string) => void;
}

function loadMaxFlowerCount(): number {
  try {
    const raw = localStorage.getItem(MAX_COUNT_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) {
        return Math.max(MIN_MAX_FLOWER_COUNT, Math.min(MAX_MAX_FLOWER_COUNT, parsed));
      }
    }
  } catch {
    // 忽略损坏的本地存储
  }
  return DEFAULT_MAX_FLOWER_COUNT;
}

function QuantityNumberInput({
  value,
  min,
  max,
  onCommit,
  ariaLabel,
  className,
}: {
  value: number;
  min: number;
  max: number;
  onCommit: (next: number) => void;
  ariaLabel: string;
  className?: string;
}) {
  const [draft, setDraft] = useState(() => String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    const next = Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : value;
    setDraft(String(next));
    if (next !== value) {
      onCommit(next);
    }
  };

  return (
    <input
      type="number"
      min={min}
      max={max}
      step={1}
      value={draft}
      aria-label={ariaLabel}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          onCommit(parsed);
        }
      }}
      onBlur={() => commit(draft)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
      className={clsx(
        'w-14 rounded-md border border-border bg-bg-secondary px-1.5 py-0.5 text-right font-mono text-xs font-bold text-text-primary tabular-nums focus:border-accent focus:outline-none',
        className,
      )}
    />
  );
}

function loadOwnedSet(): Set<string> {
  try {
    const raw = localStorage.getItem(OWNED_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(
          parsed
            .filter((item): item is string => typeof item === 'string')
            .map((item) => (item === 'daisy:champagne' ? 'daisy:pastel_pink' : item))
            .filter((item) => KNOWN_FLOWER_KEYS.has(item)),
        );
      }
    }
  } catch {
    // 忽略损坏的本地存储
  }
  return new Set(getAllBaseFlowerKeys());
}

function qualityTone(quality: string) {
  if (quality === 'gold' || quality === 'purple') return quality;
  return quality === 'blue' ? 'accent' : 'neutral';
}

function qualityThumbClass(quality: string) {
  if (quality === 'gold') {
    return 'bg-[#fff8e6] border-[#f3d796] dark:bg-[rgba(245,177,74,0.14)] dark:border-[rgba(245,177,74,0.38)]';
  }
  if (quality === 'purple') {
    return 'bg-[#f5effe] border-[#decdf9] dark:bg-[rgba(168,122,255,0.15)] dark:border-[rgba(168,122,255,0.38)]';
  }
  if (quality === 'blue') {
    return 'bg-[#edf5ff] border-[#c5ddfc] dark:bg-[rgba(96,165,250,0.16)] dark:border-[rgba(96,165,250,0.36)]';
  }
  return 'bg-bg-panel border-border/70';
}

function qualityMetaTagClass(quality: string) {
  if (quality === 'gold') {
    return 'bg-[#fff8e6] text-[#925c0b] dark:bg-[rgba(245,177,74,0.14)] dark:text-[#f7ca7c] font-semibold';
  }
  if (quality === 'purple') {
    return 'bg-[#f5effe] text-[#6d31c8] dark:bg-[rgba(168,122,255,0.15)] dark:text-[#d1b5ff] font-semibold';
  }
  if (quality === 'blue') {
    return 'bg-[#edf5ff] text-[#2563eb] dark:bg-[rgba(96,165,250,0.16)] dark:text-[#93c5fd] font-semibold';
  }
  return 'bg-bg-panel text-text-secondary font-medium';
}

function flowerCheckBtnClass(isOwned: boolean) {
  return clsx(
    'w-[26px] h-[26px] rounded-full inline-flex items-center justify-center shrink-0 transition-colors cursor-pointer',
    isOwned
      ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
      : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
  );
}

interface FlowerRecipeItemProps {
  family: FlowerFamilyId;
  color: FlowerColorId;
  generation: number;
  name: string;
  quality: string;
  genText: string;
  price?: number;
  source?: string | null;
  recipe?: FlowerRecipe;
  isOwned: boolean;
  onOpen: () => void;
  onToggleOwned: () => void;
  onSimulate: (recipe: FlowerRecipe) => void;
}

function FlowerRecipeCard({
  family,
  color,
  generation,
  name,
  quality,
  genText,
  price,
  source,
  recipe,
  isOwned,
  onOpen,
  onToggleOwned,
  onSimulate,
}: FlowerRecipeItemProps) {
  const { t } = useTranslation();
  const fallbackSource =
    source ?? (generation ? t('handbook.pendingFormula') : t('flowerWorkbench.initialSource'));

  return (
    <article
      data-flower-card={color}
      className="relative @container min-w-0 rounded-[10px] border border-border bg-bg-elevated py-3.5 px-[clamp(14px,5cqi,18px)] shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors flex flex-col gap-3"
    >
      <button
        type="button"
        aria-pressed={isOwned}
        aria-label={`${t('handbook.markOwned')} · ${name}`}
        title={`${t('handbook.markOwned')} · ${name}`}
        onClick={onToggleOwned}
        className={clsx(flowerCheckBtnClass(isOwned), 'absolute -top-[7px] -right-[7px] z-10')}
      >
        <Check size={14} strokeWidth={2.6} />
      </button>

      <div className="flex items-start gap-[clamp(16px,5.5cqi,20px)] min-w-0">
        <div
          className={clsx(
            'w-[72px] h-[72px] rounded-[10px] p-1 border shrink-0 inline-flex items-center justify-center overflow-hidden',
            qualityThumbClass(quality),
          )}
        >
          <HandbookItemIcon name={getFlowerIconName(family, color)} size={64} />
        </div>
        <div className="flex-1 min-w-0 min-h-[72px] pt-[1px] flex flex-col gap-[5px]">
          <button
            type="button"
            onClick={onOpen}
            className="text-[16px] font-bold leading-[22px] text-text-primary pr-3.5 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
          >
            {name}
          </button>
          <div className="flex items-center gap-1 whitespace-nowrap overflow-hidden">
            <span
              className={clsx(
                'inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px] shrink-0',
                qualityMetaTagClass(quality),
              )}
            >
              {t(`handbook.labels.${quality}`)}
            </span>
            <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary shrink-0">
              {genText}
            </span>
          </div>
          <div className="flex items-center gap-1 min-h-[18px] text-[11.5px] text-text-muted tabular-nums">
            {price ? (
              <span className="font-semibold text-text-primary">
                {t('flowerWorkbench.priceCoins', { price })}
              </span>
            ) : (
              <span className="truncate">{fallbackSource}</span>
            )}
          </div>
        </div>
      </div>

      <div className="mt-auto pt-[9px] border-t border-border/60 flex items-center justify-between gap-2 text-[11.5px]">
        {recipe ? (
          <>
            <div className="flex items-center gap-1 min-w-0 overflow-hidden">
              <span className="inline-flex items-center gap-1 h-6 px-1.5 rounded-[4px] border border-border bg-bg-canvas text-text-primary min-w-0">
                <HandbookItemIcon name={getFlowerIconName(family, recipe.parentA)} size={15} />
                <span className="truncate">{getColorName(family, recipe.parentA)}</span>
              </span>
              <span className="text-text-muted shrink-0">+</span>
              <span className="inline-flex items-center gap-1 h-6 px-1.5 rounded-[4px] border border-border bg-bg-canvas text-text-primary min-w-0">
                <HandbookItemIcon name={getFlowerIconName(family, recipe.parentB)} size={15} />
                <span className="truncate">{getColorName(family, recipe.parentB)}</span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => onSimulate(recipe)}
              className="relative z-10 mp-btn mp-btn-sm !h-6 !px-2 text-[11.5px] shrink-0"
            >
              {t('flowerWorkbench.simulateRecipe')}
            </button>
          </>
        ) : (
          <>
            <span className="text-text-muted truncate">{fallbackSource}</span>
            {generation === 0 && (
              <span className="inline-flex items-center h-6 px-2 rounded-[4px] bg-bg-panel text-text-muted shrink-0">
                {t('flowerWorkbench.baseParent')}
              </span>
            )}
          </>
        )}
      </div>
    </article>
  );
}

function FlowerRecipeListRow({
  family,
  color,
  generation,
  name,
  quality,
  genText,
  price,
  source,
  recipe,
  isOwned,
  onOpen,
  onToggleOwned,
  onSimulate,
}: FlowerRecipeItemProps) {
  const { t } = useTranslation();
  const checkClass = flowerCheckBtnClass(isOwned);
  const fallbackSource =
    source ?? (generation ? t('handbook.pendingFormula') : t('flowerWorkbench.initialSource'));

  return (
    <article
      data-flower-list-row={color}
      className="relative min-w-0 rounded-[10px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors py-3.5 px-4 @[940px]:py-2.5 @[940px]:px-3.5 @[1120px]:px-4 @[1400px]:px-5 flex flex-col gap-3 @[940px]:grid @[940px]:grid-cols-[262px_minmax(0,1fr)_96px_88px_36px] @[1120px]:grid-cols-[292px_minmax(0,1fr)_110px_96px_38px] @[1400px]:grid-cols-[332px_minmax(0,1fr)_124px_108px_42px] @[940px]:items-center @[940px]:gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5"
    >
      <button
        type="button"
        aria-pressed={isOwned}
        aria-label={`${t('handbook.markOwned')} · ${name}`}
        title={`${t('handbook.markOwned')} · ${name}`}
        onClick={onToggleOwned}
        className={clsx(checkClass, 'absolute -top-[7px] -right-[7px] z-10 @[940px]:hidden')}
      >
        <Check size={14} strokeWidth={2.6} />
      </button>

      <div className="flex items-start gap-4 @[940px]:gap-3 min-w-0">
        <div
          className={clsx(
            'w-[72px] h-[72px] rounded-[10px] p-1 @[940px]:w-[50px] @[940px]:h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] @[940px]:rounded-[9px] @[940px]:p-[3px] shrink-0 border inline-flex items-center justify-center overflow-hidden',
            qualityThumbClass(quality),
          )}
        >
          <HandbookItemIcon name={getFlowerIconName(family, color)} size={64} className="!w-full !h-full" />
        </div>
        <div className="flex-1 min-w-0 pt-[1px] flex flex-col gap-[5px]">
          <button
            type="button"
            onClick={onOpen}
            className="text-[16px] @[940px]:text-[15px] font-bold leading-[22px] @[940px]:leading-5 text-text-primary pr-3.5 @[940px]:pr-0 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
          >
            {name}
          </button>
          <div className="flex flex-wrap items-center gap-1">
            <span
              className={clsx(
                'inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] text-[11px] leading-[15px]',
                qualityMetaTagClass(quality),
              )}
            >
              {t(`handbook.labels.${quality}`)}
            </span>
            <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary">
              {genText}
            </span>
          </div>
          {price ? (
            <div
              data-flower-l2-price={color}
              className="flex @[940px]:hidden items-center min-h-[18px] text-[11.5px] font-semibold text-text-primary tabular-nums"
            >
              {t('flowerWorkbench.priceCoins', { price })}
            </div>
          ) : null}
        </div>
      </div>

      <div className="hidden @[940px]:flex items-center flex-wrap gap-1.5 min-w-0">
        {recipe ? (
          <>
            <span className="inline-flex items-center gap-1 h-6 px-2 rounded-[4px] border border-border bg-bg-canvas text-[11.5px] font-medium text-text-primary whitespace-nowrap">
              <HandbookItemIcon name={getFlowerIconName(family, recipe.parentA)} size={15} />
              <span>{getFlowerDisplayName(family, recipe.parentA)}</span>
            </span>
            <span className="text-xs text-text-muted">+</span>
            <span className="inline-flex items-center gap-1 h-6 px-2 rounded-[4px] border border-border bg-bg-canvas text-[11.5px] font-medium text-text-primary whitespace-nowrap">
              <HandbookItemIcon name={getFlowerIconName(family, recipe.parentB)} size={15} />
              <span>{getFlowerDisplayName(family, recipe.parentB)}</span>
            </span>
          </>
        ) : (
          <span className="text-[11.5px] text-text-muted truncate">{fallbackSource}</span>
        )}
      </div>

      <div className="hidden @[940px]:block text-right text-[12.5px] font-semibold text-text-primary tabular-nums whitespace-nowrap">
        {price ? t('flowerWorkbench.priceCoins', { price }) : '—'}
      </div>

      <div className="hidden @[940px]:flex justify-end relative z-10">
        {recipe ? (
          <button
            type="button"
            onClick={() => onSimulate(recipe)}
            className="mp-btn mp-btn-sm !h-6 !px-2 text-[11.5px] shrink-0"
          >
            {t('flowerWorkbench.simulateRecipe')}
          </button>
        ) : generation === 0 ? (
          <span className="inline-flex items-center h-6 px-2 rounded-[4px] bg-bg-panel text-[11.5px] text-text-muted whitespace-nowrap">
            {t('flowerWorkbench.baseParent')}
          </span>
        ) : (
          <span className="text-[11.5px] text-text-muted">—</span>
        )}
      </div>

      <div className="hidden @[940px]:flex items-center justify-end relative z-10">
        <button
          type="button"
          aria-pressed={isOwned}
          aria-label={`${t('handbook.markOwned')} · ${name}`}
          title={`${t('handbook.markOwned')} · ${name}`}
          onClick={onToggleOwned}
          className={checkClass}
        >
          <Check size={14} strokeWidth={2.6} />
        </button>
      </div>

      <div
        data-flower-l2-footer={color}
        className="mt-auto pt-[9px] border-t border-border/60 flex @[940px]:hidden items-center justify-between gap-2 text-[11.5px]"
      >
        {recipe ? (
          <>
            <div className="flex items-center gap-1 min-w-0 overflow-hidden">
              <span className="inline-flex items-center gap-1 h-6 px-1.5 rounded-[4px] border border-border bg-bg-canvas text-text-primary min-w-0">
                <HandbookItemIcon name={getFlowerIconName(family, recipe.parentA)} size={15} />
                <span className="truncate">{getFlowerDisplayName(family, recipe.parentA)}</span>
              </span>
              <span className="text-text-muted shrink-0">+</span>
              <span className="inline-flex items-center gap-1 h-6 px-1.5 rounded-[4px] border border-border bg-bg-canvas text-text-primary min-w-0">
                <HandbookItemIcon name={getFlowerIconName(family, recipe.parentB)} size={15} />
                <span className="truncate">{getFlowerDisplayName(family, recipe.parentB)}</span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => onSimulate(recipe)}
              className="relative z-10 mp-btn mp-btn-sm !h-6 !px-2 text-[11.5px] shrink-0"
            >
              {t('flowerWorkbench.simulateRecipe')}
            </button>
          </>
        ) : (
          <>
            <span className="text-text-muted truncate">{fallbackSource}</span>
            {generation === 0 && (
              <span className="inline-flex items-center h-6 px-2 rounded-[4px] bg-bg-panel text-text-muted shrink-0">
                {t('flowerWorkbench.baseParent')}
              </span>
            )}
          </>
        )}
      </div>
    </article>
  );
}

function BreedingTreeView({
  node,
  owned,
  onSimulateRecipe,
  depth = 0,
}: {
  node: BreedingTreeNode;
  owned: ReadonlySet<string>;
  onSimulateRecipe: (recipe: FlowerRecipe) => void;
  depth?: number;
}) {
  const { t } = useTranslation();
  const isOwned = owned.has(flowerKey(node.family, node.color));
  return (
    <div className={clsx('space-y-2.5', depth > 0 && 'ml-4 pl-4 border-l-2 border-accent/25')}>
      <div className="flex flex-wrap items-center gap-2">
        <ColorChip
          family={node.family}
          color={node.color}
          size={depth === 0 ? 'md' : 'sm'}
          showFamily={depth === 0}
        />
        <span className="rounded-md bg-bg-tertiary px-2 py-0.5 text-xs font-medium text-text-secondary">
          {node.isBase ? t('flowerWorkbench.baseSeed') : t('flowerWorkbench.hybridColor')}
        </span>
        {isOwned && (
          <span className="inline-flex items-center gap-1 rounded-md bg-success/15 px-2 py-0.5 text-xs font-semibold text-text-primary">
            <Check className="h-3.5 w-3.5" />
            {t('flowerWorkbench.owned')}
          </span>
        )}
      </div>
      {node.recipes.map(({ recipe, parentA, parentB }) => (
        <div
          key={recipe.id}
          className="rounded-xl border border-border/80 bg-bg-secondary/75 p-3.5 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <ColorChip family={recipe.family} color={recipe.parentA} size="sm" />
              <span className="text-text-secondary font-bold">+</span>
              <ColorChip family={recipe.family} color={recipe.parentB} size="sm" />
              <ArrowRight className="h-4 w-4 text-text-secondary" />
              <ColorChip family={recipe.family} color={recipe.result} size="sm" />
            </div>
            <button
              type="button"
              onClick={() => onSimulateRecipe(recipe)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-accent/45 bg-accent/12 px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent/20 transition-colors"
            >
              <Wand2 className="h-3.5 w-3.5" />
              {t('flowerWorkbench.oneClickLayout')}
            </button>
          </div>
          {(!parentA.isBase || !parentB.isBase) && (
            <div className="space-y-2.5 pt-1">
              {!parentA.isBase && (
                <BreedingTreeView
                  node={parentA}
                  owned={owned}
                  onSimulateRecipe={onSimulateRecipe}
                  depth={depth + 1}
                />
              )}
              {!parentB.isBase && parentB.color !== parentA.color && (
                <BreedingTreeView
                  node={parentB}
                  owned={owned}
                  onSimulateRecipe={onSimulateRecipe}
                  depth={depth + 1}
                />
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function FlowerWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  backBanner,
  initialTarget = null,
  jumpSeq,
  onJumpToNeighbor,
  onJumpToStarsea,
}: FlowerWorkbenchModalProps) {
  const { t, i18n } = useTranslation();
  const isPage = variant === 'page';
  /** First seed shop or islet, translated; Chinese-only sources are hidden in other UI languages. */
  const flowerSourceLabel = (info: ReturnType<typeof getFlowerDetails>) => {
    const shop = info?.seed?.shops?.[0]?.name;
    if (shop) return localizeFlowerText(shop, t, i18n.language);
    const islet = info?.acquisition[0];
    return islet && flowerIsletName(islet, i18n.language);
  };
  const [initial] = useState(() => ({ ...loadFlowerPlan(), maxFlowerCount: loadMaxFlowerCount() }));
  const [tab, setTab] = useState<WorkbenchTab>(initial.showSimulator ? 'simulator' : 'recipes');
  const [boardTarget, setBoardTarget] = useState<FlowerFamilyId | null>(null);
  const openTab = (next: WorkbenchTab, editFamily: FlowerFamilyId | null = null) => {
    setDetailColor(null);
    setBoardTarget(editFamily);
    setTab(next);
  };
  const [category, setCategory] = useState<FlowerCategoryId | 'all'>('all');
  const [collectionCategory, setCollectionCategory] = useState<FlowerCategoryId | 'all'>('all');
  const [selectedFamily, setSelectedFamily] = useState<FlowerFamilyId>('moon_rose');
  const [selectedTargetColor, setSelectedTargetColor] = useState<FlowerColorId>('black_velvet');

  const dialog = useRef<HTMLDivElement>(null);
  const [detailColor, setDetailColor] = useState<FlowerColorId | null>(initialTarget?.openDetail ? initialTarget.color : null);
  const [query, setQuery] = useState('');
  const [progressFilter, setProgressFilter] = useState<ProgressFilter>('all');
  const [layout, setLayout] = useState<HandbookLayout>('grid');

  const lastAppliedJumpSeqRef = useRef<number>(0);
  const initializedModalRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    if (isPage && jumpSeq !== undefined) {
      if (jumpSeq === 0 || jumpSeq === lastAppliedJumpSeqRef.current) return;
      lastAppliedJumpSeqRef.current = jumpSeq;
    } else if (!isPage) {
      if (initializedModalRef.current) return;
      initializedModalRef.current = true;
    }
    if (initialTarget && KNOWN_FLOWER_KEYS.has(flowerKey(initialTarget.family, initialTarget.color))) {
      setCategory('all');
      setSelectedFamily(initialTarget.family);
      setSelectedTargetColor(initialTarget.color);
      setTab('recipes');
      setDetailColor(initialTarget.openDetail ? initialTarget.color : null);
    } else if (!isPage) {
      setDetailColor(null);
    }
  }, [open, isPage, jumpSeq, initialTarget]);

  useModalFocusTrap({
    active: open && !isPage,
    containerRef: dialog,
    onEscape: detailColor ? () => setDetailColor(null) : navigationBack ?? onClose,
  });

  // 收集进度（本地持久化）
  const [owned, setOwned] = useState<Set<string>>(() => loadOwnedSet());

  const [inventory, setInventory] = useState(readInventory);
  const [plan, setPlan] = useState(initial.plan);
  const {
    spaceMode, customRows, customCols, customObstacles, boundaryMode, customTool,
    simFamily, activeTargets, quantityMode, colorCounts, totalCount, strictNoByproduct,
    objective, priorityMode, customOrder, guestWaterCount, npcWaterCount, baseRatePct,
    brushColor, manualCells,
  } = plan;
  const updatePlan = (changes: Partial<FlowerPlan>) => setPlan(prev => ({ ...prev, ...changes }));
  const reSolve = (changes: Partial<FlowerPlan> = {}) => updatePlan({ ...changes, manualCells: null });
  const [maxFlowerCount, setMaxFlowerCount] = useState(initial.maxFlowerCount);
  const [maxCountDraft, setMaxCountDraft] = useState<string>(() => String(maxFlowerCount));
  const applyStoredMaxFlowerCount = useCallback((value: number) => {
    setMaxFlowerCount(value);
    setMaxCountDraft(String(value));
  }, []);
  const [isPainting, setIsPainting] = useState(false);

  const saveFailed = useSaveWorkbenchProgress(OWNED_STORAGE_KEY, owned, open, undefined, {
    load: loadOwnedSet,
    apply: setOwned,
  });
  const inventorySaveFailed = useSaveWorkbenchProgress(FLOWER_INVENTORY_KEY, inventory, open, undefined, {
    load: readInventory,
    apply: setInventory,
  });
  // 只在选中目标、优先级或地形等设置发生变化时写盘，跳过临时试算。
  const settings = JSON.stringify({ plan: flowerPlanSettings(plan), showSimulator: tab === 'simulator' });
  const planSaveFailed = useSaveWorkbenchProgress(FLOWER_PLAN_KEY, settings, open, String);

  const maxCountSaveFailed = useSaveWorkbenchProgress(MAX_COUNT_STORAGE_KEY, maxFlowerCount, open, String, {
    load: loadMaxFlowerCount,
    apply: applyStoredMaxFlowerCount,
  });

  useEffect(() => {
    if (!open) return;
    const onMouseUp = () => setIsPainting(false);
    window.addEventListener('mouseup', onMouseUp);
    return () => window.removeEventListener('mouseup', onMouseUp);
  }, [open]);

  const filteredFamilies = useMemo(
    () =>
      category === 'all'
        ? FLOWER_FAMILIES
        : FLOWER_FAMILIES.filter((f) => f.category === category),
    [category],
  );

  const collectionFamilies = useMemo(
    () =>
      collectionCategory === 'all'
        ? FLOWER_FAMILIES
        : FLOWER_FAMILIES.filter((f) => f.category === collectionCategory),
    [collectionCategory],
  );

  const familyTiers = useMemo(() => getFamilyColorTiers(selectedFamily), [selectedFamily]);
  const familyRecipes = useMemo(() => getFamilyRecipes(selectedFamily), [selectedFamily]);
  const matchesFamily = (family: FlowerFamilyId, color: FlowerColorId) =>
    matchesHandbookQuery(query, getFamilyName(family), flowerPinyin[family], getFlowerDisplayName(family, color), getFlowerIconName(family, color));
  const visibleFamilies = filteredFamilies.filter(({ id }) => getFamilyColorTiers(id).some(({ color }) => matchesFamily(id, color)));
  const visibleColors = familyTiers.filter(({ color }) => matchesFamily(selectedFamily, color) &&
    matchesProgress(progressFilter, owned.has(flowerKey(selectedFamily, color))));
  const qualityOf = (color: FlowerColorId, generation: number) =>
    getFlowerDetails(selectedFamily, color)?.quality ?? (generation ? 'blue' : 'common');


  // 切换花系时自动选中该花系最高代的稀有色作为默认反查目标
  const handleSelectFamily = (fam: FlowerFamilyId) => {
    setSelectedFamily(fam);
    const tiers = getFamilyColorTiers(fam);
    const rarest = tiers[tiers.length - 1];
    if (rarest) setSelectedTargetColor(rarest.color);
  };

  const breedingTree = useMemo(
    () => buildBreedingTree(selectedFamily, selectedTargetColor),
    [selectedFamily, selectedTargetColor],
  );

  const simTiers = useMemo(() => getFamilyColorTiers(simFamily), [simFamily]);
  const simRecipes = useMemo(() => getFamilyRecipes(simFamily), [simFamily]);
  const activeRecipes = useMemo(() => {
    const selected = selectedFlowerRecipes(simRecipes, activeTargets);
    if (selected.length > 0) return selected;
    return simRecipes[0] ? [simRecipes[0]] : [];
  }, [simRecipes, activeTargets]);
  const activeRecipe = activeRecipes[0];
  const multiTopology = useMemo(() => getMultiRecipeTopology(activeRecipes), [activeRecipes]);
  const parentColors = multiTopology.parentColors;
  const targetColors = multiTopology.targetColors;
  const priority = useMemo(
    () => getTargetPriority(simFamily, targetColors, priorityMode, customOrder),
    [simFamily, targetColors, priorityMode, customOrder],
  );
  const moveTarget = (index: number, offset: number) => {
    const order = [...priority.ordered];
    const other = index + offset;
    [order[index], order[other]] = [order[other], order[index]];
    updatePlan({ customOrder: order });
  };
  const isMultiRecipe = activeRecipes.length > 1;
  const isSelfCross =
    activeRecipes.length === 1 && activeRecipes[0].parentA === activeRecipes[0].parentB;
  const familySupportsMultiRecipe = useMemo(
    () =>
      isMultiRecipe ||
      simRecipes.some(
        (r) => !activeRecipes.some((s) => s.id === r.id) && canToggleMultiRecipe(activeRecipes, r),
      ),
    [simRecipes, activeRecipes, isMultiRecipe],
  );

  const byproductRiskColors = useMemo(
    () => getMultiRecipeByproductColors(activeRecipes),
    [activeRecipes],
  );

  const effectiveRate = useMemo(
    () => computeEffectiveBreedingRate(baseRatePct / 100, guestWaterCount, npcWaterCount),
    [baseRatePct, guestWaterCount, npcWaterCount],
  );

  const changeInventory = (next: FlowerInventory, keepLayout = false) => {
    setInventory(next);
    const { affectsPlan, remaining } = syncParentDraft(simFamily, parentColors, colorCounts, inventory, next);
    if (affectsPlan) (keepLayout ? updatePlan : reSolve)({ quantityMode: 'fixed_pair', colorCounts: remaining });
    else if (remaining !== colorCounts) updatePlan({ colorCounts: remaining });
  };
  useFlowerScan(open, inventory, next => changeInventory(next, true));

  useEffect(() => {
    if (!open) {
      setPlan(prev => ({ ...prev, ...defaultFlowerTrial(activeRecipe?.parentA ?? null) }));
    }
  }, [open, activeRecipe]);

  const effectiveQuantityMode: QuantityMode =
    (spaceMode === 'unbounded' && quantityMode === 'unlimited') ||
    (isSelfCross && quantityMode === 'auto_split')
      ? 'fixed_pair'
      : quantityMode;

  const inputs = useMemo(
    () => getInventoryLayoutInputs(activeRecipes, inventory, colorCounts, maxFlowerCount),
    [activeRecipes, inventory, colorCounts, maxFlowerCount],
  );
  const missingRecipes = effectiveQuantityMode === 'fixed_pair' ? inputs.missing : [];
  const { pending, exceedsStockLimit } = useMemo(
    () => getParentStockUpdate(inventory, simFamily, inputs.editedCounts),
    [inventory, simFamily, inputs.editedCounts],
  );

  const requiredParents = minimumFlowerParents(activeRecipes);
  const minTotalForAutoSplit = Math.min(maxFlowerCount, Math.max(2, requiredParents));
  const effTotalCount = Math.max(minTotalForAutoSplit, Math.min(maxFlowerCount, totalCount));

  const setParentColorCount = (color: FlowerColorId, next: number) => {
    reSolve({ colorCounts: { ...colorCounts, [color]: next } });
  };

  const saveParentCounts = () => {
    if (!pending) return;
    setInventory(pending);
    updatePlan({ colorCounts: {} });
  };

  const commitMaxFlowerCount = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    const next = Number.isFinite(parsed)
      ? Math.max(MIN_MAX_FLOWER_COUNT, Math.min(MAX_MAX_FLOWER_COUNT, parsed))
      : maxFlowerCount;
    setMaxFlowerCount(next);
    setMaxCountDraft(String(next));
    updatePlan({
      totalCount: Math.max(minTotalForAutoSplit, Math.min(next, totalCount)),
    });
  };

  const showingSimulator = open && tab === 'simulator';
  // 同一份输入快照用于后台计算和结果校验。
  const solveParams = useMemo<SolveMultiRecipeParams>(() => {
    const solveRecipes = effectiveQuantityMode === 'fixed_pair' ? inputs.recipes : activeRecipes;
    return {
      family: simFamily,
      recipes: showingSimulator ? solveRecipes : [],
      targetRanks: priority.ranks,
      spaceMode,
      rows: customRows,
      cols: customCols,
      obstacles: spaceMode === 'custom' ? customObstacles : undefined,
      boundaryMode,
      quantityMode: effectiveQuantityMode,
      colorCounts: effectiveQuantityMode === 'fixed_pair' ? inputs.colorCounts : {},
      totalCount: effTotalCount,
      strictNoByproduct,
      objective,
      effectiveRate,
    };
  }, [
    showingSimulator,
    priority,
    simFamily,
    activeRecipes,
    spaceMode,
    customRows,
    customCols,
    customObstacles,
    boundaryMode,
    effectiveQuantityMode,
    inputs,
    effTotalCount,
    strictNoByproduct,
    objective,
    effectiveRate,
  ]);

  const insufficient = effectiveQuantityMode === 'auto_split' && effTotalCount < requiredParents;
  const {
    layout: solvedLayout, params: displayedParams, computing, optimizing,
    optimize, cancel, unavailable, outcome,
  } = useFlowerSolver(solveParams, spaceMode === 'custom' && manualCells !== null);

  // 画布尺寸、障碍和花位取自同一次求解，避免调整地形时混用新旧网格。
  const {
    rows: displayRows, cols: displayCols, obstacles: displayObstacles, boundaryMode: displayBoundary,
  } = solvedLayout;
  const canEdit = canEditFlowerLayout(plan, displayedParams) && (!computing || customTool === 'obstacle');
  const isManualOverride = canEdit && manualCells !== null && manualCells.length === solvedLayout.cells.length;
  const displayCells = isManualOverride ? manualCells : solvedLayout.cells;
  const tooLargeToEdit = Math.max(displayRows, displayCols) > CUSTOM_GARDEN_MAX_SIZE;
  const solverStatus = () => {
    if (insufficient) return t('flowerWorkbench.autoBudgetTooSmall', { count: requiredParents });
    if (optimizing) return t('flowerWorkbench.optimizingLayout');
    if (computing) return t('flowerWorkbench.computingLayout');
    if (unavailable) return t('flowerWorkbench.optimizationUnavailable');
    if (outcome === 'applied') return t('flowerWorkbench.optimizationApplied');
    if (outcome === 'kept') return t('flowerWorkbench.optimizationKept');
    if (outcome === 'timeout') return t('flowerWorkbench.optimizationTimeout');
    return null;
  };

  const evaluation = useMemo(
    () =>
      evaluateGarden(displayRows, displayCols, displayCells, {
        obstacles: displayObstacles,
        boundaryMode: displayBoundary,
        targetFamily: activeRecipe?.family,
        targetColors,
      }),
    [displayRows, displayCols, displayCells, displayObstacles, displayBoundary, activeRecipe, targetColors],
  );

  const yieldEstimate = useMemo(
    () =>
      estimateYieldDistribution(displayRows, displayCols, displayCells, {
        obstacles: displayObstacles,
        boundaryMode: displayBoundary,
        targetFamily: activeRecipe?.family,
        targetColors,
        baseRate: baseRatePct / 100,
        guestWaterCount,
        npcWaterCount,
      }),
    [
      displayRows,
      displayCols,
      displayCells,
      displayObstacles,
      displayBoundary,
      activeRecipe,
      targetColors,
      baseRatePct,
      guestWaterCount,
      npcWaterCount,
    ],
  );

  const handleResizeCustomGarden = (nextRows: number, nextCols: number) => {
    const r = Math.max(CUSTOM_GARDEN_MIN_SIZE, Math.min(CUSTOM_GARDEN_MAX_SIZE, nextRows));
    const c = Math.max(CUSTOM_GARDEN_MIN_SIZE, Math.min(CUSTOM_GARDEN_MAX_SIZE, nextCols));
    const next = new Array<boolean>(r * c).fill(false);
    for (let y = 0; y < Math.min(r, customRows); y++) {
      for (let x = 0; x < Math.min(c, customCols); x++) {
        next[y * c + x] = customObstacles[y * customCols + x];
      }
    }
    reSolve({ customRows: r, customCols: c, customObstacles: next });
  };

  const handleEnterCustomFromSolved = () => {
    const custom = customFlowerPlan(displayRows, displayCols, displayCells);
    if (custom) updatePlan(custom);
  };

  const applyCustomCellAction = (index: number, isRightClick = false) => {
    setPlan((prev) => {
      if (!canEdit || !canEditFlowerLayout(prev, displayedParams)) return prev;
      if (customTool === 'obstacle' || prev.customObstacles[index]) {
        if (prev.customObstacles[index] === !isRightClick) return prev;
        const obstacles = [...prev.customObstacles];
        obstacles[index] = !isRightClick;
        return { ...prev, customObstacles: obstacles, manualCells: customTool === 'obstacle' ? null : prev.manualCells };
      }

      const base = prev.manualCells ?? solvedLayout.cells;
      const nextVal: FlowerPlantCell | null =
        isRightClick || brushColor === null ? null : { family: simFamily, color: brushColor };
      const curr = base[index];
      if (
        (curr === null && nextVal === null) ||
        (curr !== null &&
          nextVal !== null &&
          curr.family === nextVal.family &&
          curr.color === nextVal.color)
      ) {
        return prev;
      }
      const copy = [...base];
      copy[index] = nextVal;
      return { ...prev, manualCells: copy };
    });
  };

  // 明确点选某条配方时，以本次选择为准。
  const chooseRecipe = (recipe: FlowerRecipe, resetQuantity = false) => {
    setPlan(prev => ({
      ...switchFlowerFamily(prev, recipe.family),
      activeTargets: [recipe.result],
      brushColor: recipe.parentA,
      manualCells: null,
      ...(resetQuantity && { quantityMode: 'fixed_pair', colorCounts: {} }),
    }));
  };

  const handleSelectSimRecipe = (recipe: FlowerRecipe) => {
    // 路线图中点击产物切到单配方，旁边的加号和勾选按钮负责混种。
    chooseRecipe(recipe);
  };

  const handleToggleMultiRecipe = (recipe: FlowerRecipe) => {
    if (recipe.family !== simFamily || !canToggleMultiRecipe(activeRecipes, recipe)) {
      chooseRecipe(recipe);
      return;
    }
    const nextTargets = targetColors.includes(recipe.result)
      ? targetColors.filter(color => color !== recipe.result)
      : [...targetColors, recipe.result];
    reSolve({ activeTargets: nextTargets });
  };

  const handleSimulateRecipe = (recipe: FlowerRecipe) => {
    chooseRecipe(recipe, true);
    openTab('simulator');
  };

  const toggleOwned = (family: FlowerFamilyId, color: FlowerColorId) => {
    const key = flowerKey(family, color);
    setOwned((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const setFamilyOwnedAll = (family: FlowerFamilyId, selectAll: boolean) => {
    const tiers = getFamilyColorTiers(family);
    setOwned((prev) => {
      const next = new Set(prev);
      for (const tier of tiers) {
        const key = flowerKey(family, tier.color);
        if (selectAll || tier.generation === 0) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };

  const totalCatalogColors = useMemo(
    () => FLOWER_FAMILIES.reduce((sum, fam) => sum + getFamilyColorTiers(fam.id).length, 0),
    [],
  );
  const ownedPercent = Math.round((owned.size / Math.max(1, totalCatalogColors)) * 100);
  const nextUnlockables = useMemo(() => getNextUnlockableRecipes(owned), [owned]);
  const selectedTargetOwned = owned.has(flowerKey(selectedFamily, selectedTargetColor));

  if (!open) return null;

  const flowerTabs = [
    { id: 'recipes', label: t('flowerWorkbench.tabRecipes'), icon: BookOpen },
    { id: 'simulator', label: t('flowerWorkbench.tabSimulator'), icon: Grid3X3 },
    // #212 种花辅助看板：勾库存 → 现场算能配的组合
    { id: 'board', label: t('flowerWorkbench.tabBoard'), icon: Sprout },
    {
      id: 'collection',
      label: t('flowerWorkbench.tabCollection'),
      badge: `${owned.size}/${totalCatalogColors}`,
      icon: Sparkles,
    },
  ] as const;

  const workbenchContent = (
    <>
      {(saveFailed || inventorySaveFailed || maxCountSaveFailed || planSaveFailed) && (
        <p role="alert" className="shrink-0 border-b border-warning/30 bg-warning/10 px-6 py-2 text-sm text-text-primary">
          {inventorySaveFailed || planSaveFailed || maxCountSaveFailed
            ? t('flowerWorkbench.planSaveFailed') : t('common.workbenchSaveFailed')}
        </p>
      )}
      {isPage ? (
        <>
          <header className="mp-page-header">
            <div className="mp-page-header-left">
              {backBanner && <span className="hidden md:inline-flex shrink-0">{backBanner}</span>}
              <div role="tablist" aria-label={t('flowerWorkbench.title')} className="mp-rail min-w-0">
                <div className="mp-rail-scroll">
                  {flowerTabs.map((item) => {
                    const active = tab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => openTab(item.id)}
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
                label={t('handbook.flowerColorPill', '花色收集')}
                current={owned.size}
                total={totalCatalogColors}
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
              <Flower2 className="h-6 w-6" />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-bold tracking-tight text-text-primary">
                {t('flowerWorkbench.title')}
              </h2>
              <p className="mt-0.5 text-xs text-text-secondary truncate">
                {t('flowerWorkbench.subtitle')}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-1 rounded-xl border border-border/80 bg-bg-tertiary/70 p-1">
              {flowerTabs.map((item) => {
                const Icon = item.icon;
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => openTab(item.id)}
                    className={clsx(
                      'inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-all',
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
              aria-label={t('flowerWorkbench.closeAria')}
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
      )}

      {/* 主体滚动区 */}
      <div key={tab} className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
        {!isPage && detailColor ? <div key={flowerKey(selectedFamily, detailColor)} className="space-y-4">
          <HandbookBack onBack={() => setDetailColor(null)} />
          <FlowerHandbookDetail family={selectedFamily} color={detailColor}
            owned={owned.has(flowerKey(selectedFamily, detailColor))} onToggle={() => toggleOwned(selectedFamily, detailColor)}
            onFlower={setDetailColor} onSimulate={handleSimulateRecipe}
            onNeighbor={onJumpToNeighbor} onStarsea={onJumpToStarsea} />
          <HandbookSection title={t('flowerWorkbench.breedingTreeTitle')}>
            <BreedingTreeView node={buildBreedingTree(selectedFamily, detailColor)} owned={owned} onSimulateRecipe={handleSimulateRecipe} />
          </HandbookSection>
        </div> : <>

          {/* ── Tab 1: 配方与目标反查（对齐 Artideck 新版筛选卡 + 自适应网格 + 容器响应列表） ── */}
          {tab === 'recipes' && (
            <div className="space-y-3">
              {/* 统一筛选浮层卡片：工具行 + 花系芯片行 */}
              <div className="rounded-[10px] border border-border bg-bg-elevated px-3.5 py-3 shadow-[var(--mp-card-shadow)] flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
                    <HandbookSearch
                      value={query}
                      placeholder={t('flowerWorkbench.searchPlaceholder')}
                      onChange={(value) => {
                        setQuery(value);
                        const match = filteredFamilies.find(({ id }) =>
                          getFamilyColorTiers(id).some(({ color }) =>
                            matchesHandbookQuery(
                              value,
                              getFamilyName(id),
                              flowerPinyin[id],
                              getFlowerIconName(id, color),
                              getFlowerDisplayName(id, color),
                            ),
                          ),
                        );
                        if (match && value.trim()) handleSelectFamily(match.id);
                      }}
                    />
                    <div className="mp-segmented" role="group" aria-label={t('flowerWorkbench.categoryGroupAria')}>
                      {FLOWER_CATEGORIES.map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => {
                            setCategory(cat.id);
                            const list =
                              cat.id === 'all'
                                ? FLOWER_FAMILIES
                                : FLOWER_FAMILIES.filter((f) => f.category === cat.id);
                            if (list.length > 0 && !list.some((f) => f.id === selectedFamily)) {
                              handleSelectFamily(list[0].id);
                            }
                          }}
                          className={clsx('mp-segmented-item', category === cat.id && 'is-active')}
                        >
                          {getFlowerCategoryLabel(cat.id)}
                        </button>
                      ))}
                    </div>
                    <HandbookChoice
                      value={progressFilter}
                      onChange={setProgressFilter}
                      label={t('handbook.progress')}
                      options={(['all', 'missing', 'owned'] as const).map((id) => ({
                        id,
                        label: t(`handbook.labels.${id}`),
                      }))}
                    />
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      className="mp-btn mp-btn-sm"
                      disabled={!visibleColors.length}
                      onClick={() => {
                        setOwned((previous) => {
                          const next = new Set(previous);
                          const keys = visibleColors.map(({ color }) =>
                            flowerKey(selectedFamily, color),
                          );
                          const markAll = keys.some((key) => !previous.has(key));
                          for (const key of keys) {
                            if (markAll) next.add(key);
                            else next.delete(key);
                          }
                          return next;
                        });
                      }}
                    >
                      {t(
                        visibleColors.every(({ color }) =>
                          owned.has(flowerKey(selectedFamily, color)),
                        )
                          ? 'handbook.unmarkAll'
                          : 'handbook.markAll',
                      )}
                    </button>
                    <HandbookLayoutToggle value={layout} onChange={setLayout} />
                  </div>
                </div>

                {/* 花系胶囊行 */}
                <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-border/60">
                  {visibleFamilies.map((fam) => {
                    const active = fam.id === selectedFamily;
                    const tiers = getFamilyColorTiers(fam.id);
                    const famOwned = tiers.filter((item) =>
                      owned.has(flowerKey(fam.id, item.color)),
                    ).length;
                    return (
                      <button
                        key={fam.id}
                        type="button"
                        onClick={() => handleSelectFamily(fam.id)}
                        className={clsx('mp-dex-chip sm', active && 'active')}
                      >
                        {tiers[0] && (
                          <HandbookItemIcon
                            name={getFlowerIconName(fam.id, tiers[0].color)}
                            size={15}
                          />
                        )}
                        <span>{getFamilyName(fam.id)}</span>
                        <span className="opacity-70 tabular-nums text-[10.5px]">
                          {famOwned}/{tiers.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 自适应网格 / 容器响应列表 */}
              {visibleColors.length > 0 ? (
                layout === 'list' ? (
                  <div className="@container w-full" data-flower-list-stage="true">
                    <div className="hidden @[940px]:grid @[940px]:grid-cols-[262px_minmax(0,1fr)_96px_88px_36px] @[1120px]:grid-cols-[292px_minmax(0,1fr)_110px_96px_38px] @[1400px]:grid-cols-[332px_minmax(0,1fr)_124px_108px_42px] items-center gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5 px-3.5 @[1120px]:px-4 @[1400px]:px-5 pt-0.5 pb-1.5 text-[11px] font-semibold text-text-muted">
                      <span>{t('flowerWorkbench.listColFlower')}</span>
                      <span>{t('flowerWorkbench.listColFormulaSource')}</span>
                      <span className="text-right">{t('flowerWorkbench.listColPrice')}</span>
                      <span className="text-right">{t('flowerWorkbench.listColAction')}</span>
                      <span className="text-center">{t('handbook.labels.owned')}</span>
                    </div>
                    <div className="flex flex-col gap-3.5 @[940px]:gap-2 pt-2 pr-2 @[940px]:pt-0 @[940px]:pr-0">
                      {visibleColors.map(({ color, generation }) => {
                        const info = getFlowerDetails(selectedFamily, color);
                        return (
                          <FlowerRecipeListRow
                            key={color}
                            family={selectedFamily}
                            color={color}
                            generation={generation}
                            name={getFlowerDisplayName(selectedFamily, color)}
                            quality={qualityOf(color, generation)}
                            genText={
                              generation === 0
                                ? t('flowerWorkbench.genBase')
                                : t('flowerWorkbench.genHybrid', { generation })
                            }
                            price={info?.price}
                            source={flowerSourceLabel(info)}
                            recipe={familyRecipes.find((entry) => entry.result === color)}
                            isOwned={owned.has(flowerKey(selectedFamily, color))}
                            onOpen={() => {
                              setSelectedTargetColor(color);
                              setDetailColor(color);
                            }}
                            onToggleOwned={() => toggleOwned(selectedFamily, color)}
                            onSimulate={handleSimulateRecipe}
                          />
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2 items-stretch" data-flower-grid="true">
                    {visibleColors.map(({ color, generation }) => {
                      const info = getFlowerDetails(selectedFamily, color);
                      return (
                        <FlowerRecipeCard
                          key={color}
                          family={selectedFamily}
                          color={color}
                          generation={generation}
                          name={getFlowerDisplayName(selectedFamily, color)}
                          quality={qualityOf(color, generation)}
                          genText={
                            generation === 0
                              ? t('flowerWorkbench.genBase')
                              : t('flowerWorkbench.genHybrid', { generation })
                          }
                          price={info?.price}
                          source={flowerSourceLabel(info)}
                          recipe={familyRecipes.find((entry) => entry.result === color)}
                          isOwned={owned.has(flowerKey(selectedFamily, color))}
                          onOpen={() => {
                            setSelectedTargetColor(color);
                            setDetailColor(color);
                          }}
                          onToggleOwned={() => toggleOwned(selectedFamily, color)}
                          onSimulate={handleSimulateRecipe}
                        />
                      );
                    })}
                  </div>
                )
              ) : (
                <p className="text-sm text-text-secondary">{t('handbook.noResults')}</p>
              )}

              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                {/* 左侧：目标花色与该花系全部配方 */}
                <div className="lg:col-span-5 space-y-5">
                  <div className="rounded-2xl border border-border bg-bg-primary p-5 space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-base font-semibold text-text-primary">
                        {t('flowerWorkbench.selectTargetTitle', {
                          family: getFamilyName(selectedFamily),
                        })}
                      </h3>
                      <span className="rounded-full bg-bg-tertiary px-2.5 py-0.5 text-xs font-medium text-text-secondary">
                        {t('flowerWorkbench.totalColors', { count: familyTiers.length })}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      {familyTiers.map(({ color, generation }) => {
                        const isTarget = selectedTargetColor === color;
                        const isColorOwned = owned.has(flowerKey(selectedFamily, color));
                        return (
                          <button
                            key={color}
                            type="button"
                            onClick={() => setSelectedTargetColor(color)}
                            className={clsx(
                              'flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left transition-all',
                              isTarget
                                ? 'border-accent ring-2 ring-accent/30 bg-accent/10'
                                : 'border-border bg-bg-secondary hover:border-accent/40 hover:bg-bg-hover',
                            )}
                          >
                            <ColorChip family={selectedFamily} color={color} size="sm" />
                            <div className="flex items-center gap-1.5 shrink-0">
                              <span className="text-xs font-medium text-text-secondary">
                                {generation === 0
                                  ? t('flowerWorkbench.genBase')
                                  : t('flowerWorkbench.genN', { n: generation })}
                              </span>
                              {isColorOwned && <Check className="h-3.5 w-3.5 text-success" />}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="rounded-2xl border border-border bg-bg-primary p-5 space-y-3.5">
                    <div className="flex items-center justify-between">
                      <h3 className="text-base font-semibold text-text-primary">
                        {t('flowerWorkbench.allFamilyRecipes')}
                      </h3>
                      <span className="text-xs text-text-secondary">
                        {t('flowerWorkbench.formulaCount', { count: familyRecipes.length })}
                      </span>
                    </div>
                    <div className="space-y-2.5">
                      {!familyRecipes.length && <p className="text-sm text-text-secondary">{t('handbook.pendingFormula')}</p>}
                      {familyRecipes.map((recipe) => (
                        <div
                          key={recipe.id}
                          className="flex items-center justify-between gap-2.5 rounded-xl border border-border/70 bg-bg-secondary/80 px-3.5 py-2.5"
                        >
                          <FlowerFormula recipe={recipe} onFlower={(color) => { setSelectedTargetColor(color); setDetailColor(color); }} />
                          <button
                            type="button"
                            onClick={() => handleSimulateRecipe(recipe)}
                            className="shrink-0 rounded-lg border border-accent/35 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-text-primary hover:bg-accent/20 transition-colors"
                          >
                            {t('flowerWorkbench.layoutShort')}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* 右侧：递归多代反查路线树 + 浇水速查 */}
                <div className="lg:col-span-7 space-y-5">
                  <div className="rounded-2xl border border-border bg-bg-primary p-5 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 pb-3.5">
                      <div className="flex items-center gap-2.5">
                        <h3 className="text-base font-bold text-text-primary">
                          {t('flowerWorkbench.breedingTreeTitle')}
                        </h3>
                        <span className="text-text-secondary">·</span>
                        <span className="text-base font-semibold text-text-primary">
                          {getFlowerDisplayName(selectedFamily, selectedTargetColor)}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => toggleOwned(selectedFamily, selectedTargetColor)}
                        className={clsx(
                          'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors',
                          selectedTargetOwned
                            ? 'border-success/50 bg-success/15 text-text-primary hover:bg-success/20'
                            : 'border-border bg-bg-secondary text-text-secondary hover:border-accent/40 hover:text-text-primary',
                        )}
                      >
                        <Check className="h-3.5 w-3.5" />
                        {selectedTargetOwned
                          ? t('flowerWorkbench.markedOwned')
                          : t('flowerWorkbench.markOwned')}
                      </button>
                    </div>

                    <BreedingTreeView
                      node={breedingTree}
                      owned={owned}
                      onSimulateRecipe={handleSimulateRecipe}
                    />
                  </div>

                  {/* 官方浇水杂交加成速查 */}
                  <div className="rounded-2xl border border-border bg-bg-primary p-5 space-y-3.5">
                    <div className="flex items-center gap-2">
                      <Droplets className="h-4.5 w-4.5 text-accent" />
                      <h3 className="text-base font-semibold text-text-primary">
                        {t('flowerWorkbench.waterBonusTitle')}
                      </h3>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="rounded-xl border border-border/70 bg-bg-secondary/75 p-3.5 space-y-2">
                        <p className="text-sm font-semibold text-text-primary">
                          {t('flowerWorkbench.friendWater')}
                        </p>
                        <div className="grid grid-cols-4 gap-1.5">
                          {WATER_BONUS_INFO.guest.map((g) => (
                            <div
                              key={g.count}
                              className="rounded-lg bg-bg-primary px-2 py-1.5 text-center border border-border/60"
                            >
                              <div className="text-xs text-text-secondary">
                                {t('flowerWorkbench.waterCount', { count: g.count })}
                              </div>
                              <div className="text-sm font-bold text-text-primary tabular-nums">
                                +{g.percent}%
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                      <div className="rounded-xl border border-border/70 bg-bg-secondary/75 p-3.5 space-y-2">
                        <p className="text-sm font-semibold text-text-primary">
                          {t('flowerWorkbench.npcWater')}
                        </p>
                        <div className="grid grid-cols-4 gap-1.5">
                          {WATER_BONUS_INFO.npc.map((n) => (
                            <div
                              key={n.count}
                              className="rounded-lg bg-bg-primary px-2 py-1.5 text-center border border-border/60"
                            >
                              <div className="text-xs text-text-secondary">
                                {t('flowerWorkbench.waterCount', { count: n.count })}
                              </div>
                              <div className="text-sm font-bold text-text-primary tabular-nums">
                                +{n.percent}%
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 2: 空间 + 数量双约束排阵计算器 ── */}
          {tab === 'simulator' && (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              {/* 左侧：空间模式 + 交互网格 + 统计与概率分布 */}
              <div className="lg:col-span-7 space-y-4">
                {/* 空间模式切换栏 */}
                <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-text-primary">
                        {t('flowerWorkbench.spaceModeLabel')}
                      </span>
                      <div className="inline-flex rounded-xl border border-border bg-bg-secondary p-0.5">
                        <button
                          type="button"
                          onClick={() => reSolve({ spaceMode: 'unbounded' })}
                          className={clsx(
                            'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors',
                            spaceMode === 'unbounded'
                              ? clsx(handbookSelected, 'shadow-xs')
                              : 'text-text-secondary hover:text-text-primary',
                          )}
                        >
                          <Maximize2 className="h-3.5 w-3.5" />
                          {t('flowerWorkbench.spaceUnbounded')}
                        </button>
                        <button
                          type="button"
                          onClick={() => reSolve({ spaceMode: 'custom' })}
                          className={clsx(
                            'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors',
                            spaceMode === 'custom'
                              ? clsx(handbookSelected, 'shadow-xs')
                              : 'text-text-secondary hover:text-text-primary',
                          )}
                        >
                          <Grid3X3 className="h-3.5 w-3.5" />
                          {t('flowerWorkbench.spaceCustom')}
                        </button>
                      </div>
                    </div>

                    {spaceMode === 'unbounded' ? (
                      <button
                        type="button"
                        onClick={handleEnterCustomFromSolved}
                        disabled={computing || tooLargeToEdit || insufficient}
                        title={tooLargeToEdit ? t('flowerWorkbench.customSizeExceeded', { size: CUSTOM_GARDEN_MAX_SIZE }) : undefined}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent/20 disabled:opacity-50 transition-colors"
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                        {t('flowerWorkbench.toCustomEdit')}
                      </button>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isManualOverride && (
                          <button
                            type="button"
                            onClick={() => reSolve()}
                            className="inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent/12 px-2.5 py-1 text-xs font-semibold text-text-primary hover:bg-accent/20 transition-colors"
                          >
                            <Wand2 className="h-3.5 w-3.5" />
                            {t('flowerWorkbench.reSolveBtn')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => reSolve({ customObstacles: new Array<boolean>(customRows * customCols).fill(false) })}
                          className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          {t('flowerWorkbench.clearObstacles')}
                        </button>
                        <button
                          type="button"
                          onClick={() => updatePlan({ customTool: 'plant', manualCells: new Array<FlowerPlantCell | null>(customRows * customCols).fill(null) })}
                          className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs font-medium text-text-secondary hover:border-error/40 hover:bg-error/10 hover:underline transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {t('flowerWorkbench.clearGarden')}
                        </button>
                      </div>
                    )}
                  </div>

                  {spaceMode === 'unbounded' ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-success/30 bg-success/8 px-3 py-2 text-xs text-text-secondary">
                      <span>{t('flowerWorkbench.unboundedBanner')}</span>
                      <span className="shrink-0 rounded-md bg-bg-primary px-2 py-0.5 font-mono font-semibold text-text-primary border border-border/60">
                        {t('flowerWorkbench.compactSize', {
                          rows: evaluation.boundingBoxRows || displayRows,
                          cols: evaluation.boundingBoxCols || displayCols,
                        })}
                      </span>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1 border-t border-border/60">
                      {/* 尺寸预设 + 自定义行列 */}
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="font-semibold text-text-secondary">
                          {t('flowerWorkbench.gardenSize')}
                        </span>
                        {GARDEN_SIZE_PRESETS.map((preset) => {
                          const active = customRows === preset.rows && customCols === preset.cols;
                          return (
                            <button
                              key={preset.label}
                              type="button"
                              onClick={() => handleResizeCustomGarden(preset.rows, preset.cols)}
                              className={clsx(
                                'rounded-lg px-2 py-1 font-semibold transition-colors border',
                                active
                                  ? handbookSelected
                                  : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                              )}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                        <SelectDropdown
                          ariaLabel={t('flowerWorkbench.rowsN', { n: customRows })}
                          value={String(customRows)}
                          onChange={(val) => handleResizeCustomGarden(Number(val), customCols)}
                          align="start"
                          minMenuWidth={104}
                          className="min-w-[82px]"
                          triggerClassName="!h-7 !rounded-lg !border-border !bg-bg-secondary !px-2 !py-0 !text-xs !text-text-primary"
                          options={CUSTOM_GARDEN_SIZE_OPTIONS.map((n) => ({
                            value: String(n),
                            label: t('flowerWorkbench.rowsN', { n }),
                          }))}
                        />
                        <span className="text-text-secondary font-semibold">×</span>
                        <SelectDropdown
                          ariaLabel={t('flowerWorkbench.colsN', { n: customCols })}
                          value={String(customCols)}
                          onChange={(val) => handleResizeCustomGarden(customRows, Number(val))}
                          align="start"
                          minMenuWidth={104}
                          className="min-w-[82px]"
                          triggerClassName="!h-7 !rounded-lg !border-border !bg-bg-secondary !px-2 !py-0 !text-xs !text-text-primary"
                          options={CUSTOM_GARDEN_SIZE_OPTIONS.map((n) => ({
                            value: String(n),
                            label: t('flowerWorkbench.colsN', { n }),
                          }))}
                        />
                      </div>

                      {/* 边界模式 + 绘制工具 */}
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="inline-flex rounded-lg border border-border bg-bg-secondary p-0.5 text-xs">
                          <button
                            type="button"
                            onClick={() => reSolve({ boundaryMode: 'open_grass' })}
                            title={t('flowerWorkbench.boundaryOpenHint')}
                            className={clsx(
                              'rounded-md px-2.5 py-1 font-semibold transition-colors',
                              boundaryMode === 'open_grass'
                                ? 'bg-success/20 text-text-primary'
                                : 'text-text-secondary hover:text-text-primary',
                            )}
                          >
                            {t('flowerWorkbench.boundaryOpenGrass')}
                          </button>
                          <button
                            type="button"
                            onClick={() => reSolve({ boundaryMode: 'walled' })}
                            title={t('flowerWorkbench.boundaryWalledHint')}
                            className={clsx(
                              'rounded-md px-2.5 py-1 font-semibold transition-colors',
                              boundaryMode === 'walled'
                                ? 'bg-bg-primary text-text-primary shadow-xs'
                                : 'text-text-secondary hover:text-text-primary',
                            )}
                          >
                            {t('flowerWorkbench.boundaryWalled')}
                          </button>
                        </div>

                        <div className="inline-flex rounded-lg border border-border bg-bg-secondary p-0.5 text-xs">
                          <button
                            type="button"
                            onClick={() => updatePlan({ customTool: 'obstacle' })}
                            className={clsx(
                              'inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-semibold transition-colors',
                              customTool === 'obstacle'
                                ? handbookSelected
                                : 'text-text-secondary hover:text-text-primary',
                            )}
                          >
                            <Ban className="h-3 w-3" />
                            {t('flowerWorkbench.obstacleTool')}
                          </button>
                          <button
                            type="button"
                            onClick={() => updatePlan({ customTool: 'plant' })}
                            className={clsx(
                              'inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-semibold transition-colors',
                              customTool === 'plant'
                                ? handbookSelected
                                : 'text-text-secondary hover:text-text-primary',
                            )}
                          >
                            <Flower2 className="h-3 w-3" />
                            {t('flowerWorkbench.plantTool')}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* 16×16 区块承载上限监控条（10000 ÷ 75 = 133 朵）+ 花种株数汇总 */}
                {(() => {
                  const CHUNK_LOAD_LIMIT = 10000;
                  const FLOWER_UNIT_LOAD = 75;
                  const CHUNK_FLOWER_CAP = Math.floor(CHUNK_LOAD_LIMIT / FLOWER_UNIT_LOAD);
                  const speciesCounts = new Map<string, { key: string; name: string; color: string; count: number }>();
                  let totalFlowers = 0;
                  for (let i = 0; i < displayCells.length; i++) {
                    if (displayObstacles[i]) continue;
                    const cell = displayCells[i];
                    if (!cell) continue;
                    totalFlowers += 1;
                    const key = `${cell.family}:${cell.color}`;
                    const prev = speciesCounts.get(key);
                    if (prev) {
                      prev.count += 1;
                    } else {
                      speciesCounts.set(key, {
                        key,
                        name: getFlowerDisplayName(cell.family, cell.color),
                        color: COLOR_SWATCHES[cell.color]?.bg ?? '#3b82f6',
                        count: 1,
                      });
                    }
                  }
                  const totalLoad = totalFlowers * FLOWER_UNIT_LOAD;
                  const isOverCap = totalFlowers > CHUNK_FLOWER_CAP;
                  const capPct = Math.min(100, Math.round((totalFlowers / CHUNK_FLOWER_CAP) * 100));
                  const speciesList = Array.from(speciesCounts.values()).sort((a, b) => b.count - a.count);

                  return (
                    <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-text-primary inline-flex items-center gap-1.5">
                          <Flower2 className="h-3.5 w-3.5 text-accent" />
                          <span>{t('flowerWorkbench.capacityReferenceTitle', { cap: CHUNK_FLOWER_CAP })}</span>
                        </span>
                        <div className="flex items-center gap-2 font-mono tabular-nums">
                          <span className="text-text-secondary">
                            {t('flowerWorkbench.capacityReferenceLoad', { load: totalLoad.toLocaleString(), limit: CHUNK_LOAD_LIMIT.toLocaleString() })}
                          </span>
                          <span
                            className={clsx(
                              'rounded-md px-2 py-0.5 font-semibold',
                              isOverCap
                                ? 'bg-error/15 text-error'
                                : 'bg-success/15 text-success',
                            )}
                          >
                            {t('flowerWorkbench.capacityReferenceFlowers', { total: totalFlowers, cap: CHUNK_FLOWER_CAP })}
                          </span>
                        </div>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                        <div
                          className={clsx(
                            'h-full rounded-full transition-all duration-300',
                            isOverCap ? 'bg-error' : 'bg-accent',
                          )}
                          style={{ width: `${capPct}%` }}
                        />
                      </div>
                      {isOverCap && (
                        <div className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/12 px-3 py-2 text-xs font-medium text-warning">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          <span>
                            {t('flowerWorkbench.capacityReferenceExceeded', { total: totalFlowers, cap: CHUNK_FLOWER_CAP })}
                          </span>
                        </div>
                      )}
                      {speciesList.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          {speciesList.map((sp) => (
                            <span
                              key={sp.key}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-2 py-0.5 text-xs text-text-primary tabular-nums"
                            >
                              <span
                                className="inline-block h-2 w-2 rounded-full shrink-0"
                                style={{ backgroundColor: sp.color }}
                              />
                              <span>{sp.name}</span>
                              <strong className="font-mono text-text-secondary">×{sp.count}</strong>
                            </span>
                          ))}
                        </div>
                      )}
                      <FlowerPlacementPanel rows={displayRows} cols={displayCols} cells={displayCells}
                        obstacles={displayObstacles} computing={computing || (insufficient && !isManualOverride)} />
                    </div>
                  );
                })()}

                {/* 交互式花田网格 */}
                <div className="rounded-2xl border border-border bg-bg-primary p-5 select-none space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
                    <span>
                      {displayBoundary === 'open_grass'
                        ? t('flowerWorkbench.boundaryOpenHint')
                        : t('flowerWorkbench.boundaryWalledHint')}
                    </span>
                    <div className="flex items-center gap-2">
                      {isManualOverride && (
                        <span className="rounded-full bg-warning/15 px-2.5 py-0.5 text-xs font-semibold text-text-primary">
                          {t('flowerWorkbench.manualEditedBadge')}
                        </span>
                      )}
                      {evaluation.boundingBoxRows > 0 && (
                        <span className="font-mono text-text-secondary">
                          {t('flowerWorkbench.compactSize', {
                            rows: evaluation.boundingBoxRows,
                            cols: evaluation.boundingBoxCols,
                          })}
                        </span>
                      )}
                      {!isManualOverride && solveParams.recipes.length > 0 && (
                        <button
                          type="button"
                          onClick={optimizing ? cancel : optimize}
                          disabled={insufficient || unavailable || (computing && !optimizing)}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-3 py-1.5 font-semibold text-text-primary transition-colors enabled:hover:bg-accent/20 disabled:opacity-50"
                        >
                          {optimizing ? <X className="size-3.5" /> : <Sparkles className="size-3.5 text-accent" />}
                          {t(optimizing ? 'flowerWorkbench.cancelOptimization' : 'flowerWorkbench.optimizeLayout')}
                        </button>
                      )}
                    </div>
                  </div>
                  {!isManualOverride && solveParams.recipes.length > 0 && (
                    <p role="status" className={clsx(
                      'text-xs empty:hidden',
                      insufficient || outcome === 'timeout' ? 'text-warning' : 'text-text-secondary',
                    )}>{solverStatus()}</p>
                  )}

                  {(() => {
                    const showHalo = displayedParams.spaceMode === 'unbounded';
                    const gridRows = showHalo ? displayRows + 2 : displayRows;
                    const gridCols = showHalo ? displayCols + 2 : displayCols;
                    const compactText = gridCols >= 8;
                    const denseGrid = gridCols >= 13;
                    const needsScroll = gridCols >= 15;

                    return (
                      <div className="overflow-x-auto pb-1">
                        <div
                          className={clsx(
                            'mx-auto rounded-2xl transition-colors',
                            denseGrid ? 'p-2' : 'p-2.5',
                            displayBoundary === 'walled'
                              ? 'border-2 border-text-muted/45 bg-bg-secondary/40'
                              : 'border-2 border-dashed border-success/40 bg-success/5',
                          )}
                          style={{
                            maxWidth: needsScroll ? undefined : `${Math.min(gridCols * 72 + 24, 640)}px`,
                            minWidth: needsScroll ? `${gridCols * 38 + 20}px` : undefined,
                          }}
                        >
                          <div
                            className={clsx('grid', denseGrid ? 'gap-1' : 'gap-1.5')}
                            style={{
                              gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`,
                            }}
                          >
                            {Array.from({ length: gridRows * gridCols }, (_, renderIdx) => {
                              const rr = Math.floor(renderIdx / gridCols);
                              const rc = renderIdx % gridCols;

                              if (
                                showHalo &&
                                (rr === 0 || rr === gridRows - 1 || rc === 0 || rc === gridCols - 1)
                              ) {
                                return (
                                  <div
                                    key={`halo-${renderIdx}`}
                                    className={clsx(
                                      'aspect-square border border-dashed border-success/35 bg-success/8 flex items-center justify-center text-[10px] font-medium text-text-primary',
                                      denseGrid ? 'rounded-md' : 'rounded-lg',
                                    )}
                                    title={t('flowerWorkbench.boundaryOpenHint')}
                                  >
                                    {!denseGrid && t('flowerWorkbench.grassMarginBadge')}
                                  </div>
                                );
                              }

                              const r = showHalo ? rr - 1 : rr;
                              const c = showHalo ? rc - 1 : rc;
                              const idx = r * displayCols + c;
                              const isObstacle = Boolean(displayObstacles[idx]);
                              const cell = isObstacle ? null : displayCells[idx];
                              const info = evaluation.perCell[idx];
                              const sw = cell ? COLOR_SWATCHES[cell.color] : null;

                              return (
                                <button
                                  key={idx}
                                  type="button"
                                  disabled={!canEdit}
                                  onMouseDown={(e) => {
                                    if (!canEdit) return;
                                    e.preventDefault();
                                    setIsPainting(true);
                                    applyCustomCellAction(idx, e.button === 2);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (canEdit && isPainting) {
                                      applyCustomCellAction(idx, (e.buttons & 2) !== 0);
                                    }
                                  }}
                                  onContextMenu={(e) => {
                                    if (!canEdit) return;
                                    e.preventDefault();
                                    applyCustomCellAction(idx, true);
                                  }}
                                  title={
                                    isObstacle
                                      ? t('flowerWorkbench.obstacleCellTooltip')
                                      : cell
                                        ? info?.blocked
                                          ? t('flowerWorkbench.cellBlockedTooltip', {
                                              name: getFlowerDisplayName(cell.family, cell.color),
                                            })
                                          : t('flowerWorkbench.cellActiveTooltip', {
                                              name: getFlowerDisplayName(cell.family, cell.color),
                                              target: info?.targetJudgments ?? 0,
                                              byproduct:
                                                (info?.byproductJudgments ?? 0) > 0
                                                  ? t('flowerWorkbench.cellByproductSuffix', {
                                                      count: info?.byproductJudgments ?? 0,
                                                    })
                                                  : '',
                                            })
                                        : t('flowerWorkbench.emptyCellTooltip')
                                  }
                                  className={clsx(
                                    'relative aspect-square transition-all flex flex-col items-center justify-center text-center',
                                    denseGrid ? 'rounded-md border p-0.5' : 'rounded-xl border-2 p-1',
                                    isObstacle
                                      ? 'border-text-muted/40 bg-bg-tertiary text-text-secondary'
                                      : cell
                                        ? info?.blocked
                                          ? 'border-error ring-2 ring-error/45'
                                          : 'border-black/15 shadow-xs'
                                        : 'border-dashed border-border bg-bg-secondary/65',
                                    canEdit && 'hover:border-accent/60 cursor-pointer',
                                  )}
                                  style={
                                    isObstacle
                                      ? {
                                          backgroundImage:
                                            'repeating-linear-gradient(135deg, transparent, transparent 6px, rgba(128,128,128,0.16) 6px, rgba(128,128,128,0.16) 12px)',
                                        }
                                      : sw
                                        ? {
                                            background: sw.accent
                                              ? `linear-gradient(135deg, ${sw.bg} 55%, ${sw.accent} 100%)`
                                              : sw.bg,
                                          }
                                        : undefined
                                  }
                                >
                                  {isObstacle ? (
                                    <>
                                      <Ban className="h-3.5 w-3.5 opacity-75" />
                                      {!compactText && (
                                        <span className="mt-0.5 text-[10px] font-semibold">
                                          {t('flowerWorkbench.obstacleBadge')}
                                        </span>
                                      )}
                                    </>
                                  ) : cell ? (
                                    <>
                                      <span
                                        className={clsx(
                                          'max-w-full truncate rounded bg-bg-primary px-0.5 font-bold leading-tight text-text-primary',
                                          denseGrid
                                            ? 'text-[9px]'
                                            : compactText
                                              ? 'text-[10px]'
                                              : 'text-xs',
                                        )}
                                      >
                                        {getColorName(cell.family, cell.color)}
                                      </span>
                                      {info?.blocked ? (
                                        <span
                                          className={clsx(
                                            'mt-0.5 rounded border border-error bg-bg-primary px-1 py-0.5 font-semibold text-text-primary leading-none',
                                            denseGrid ? 'text-[8px]' : 'text-[10px]',
                                          )}
                                        >
                                          {t('flowerWorkbench.blockedBadge')}
                                        </span>
                                      ) : (
                                        <span
                                          className={clsx(
                                            'mt-0.5 inline-flex items-center gap-0.5 rounded bg-bg-primary px-1 py-0.5 font-mono font-semibold text-text-primary leading-none',
                                            denseGrid ? 'text-[8px]' : 'text-[10px]',
                                          )}
                                        >
                                          ×{info?.targetJudgments ?? 0}
                                          {(info?.byproductJudgments ?? 0) > 0 && (
                                            <span className="text-text-primary">
                                              +{info?.byproductJudgments}
                                            </span>
                                          )}
                                        </span>
                                      )}
                                    </>
                                  ) : (
                                    !denseGrid && (
                                      <span
                                        className={clsx(
                                          'font-medium text-text-secondary',
                                          compactText ? 'text-[10px]' : 'text-xs',
                                        )}
                                      >
                                        {t('flowerWorkbench.emptyBadge')}
                                      </span>
                                    )
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  <p className="text-center text-xs text-text-secondary">
                    {displayedParams.spaceMode === 'unbounded'
                      ? t('flowerWorkbench.paintHintUnbounded')
                      : customTool === 'obstacle'
                        ? t('flowerWorkbench.paintHintObstacle')
                        : t('flowerWorkbench.paintHintFlower')}
                  </p>

                  {!isManualOverride && !insufficient && !computing && solvedLayout.totalUnused > 0 && (
                    <div className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-text-primary leading-relaxed">
                      <Info className="h-4 w-4 mt-0.5 shrink-0" />
                      <span>
                        {t('flowerWorkbench.unusedFlowersHint', {
                          used: solvedLayout.totalUsed,
                          unused: solvedLayout.totalUnused,
                        })}
                      </span>
                    </div>
                  )}
                </div>

                {/* 4 联核心统计 */}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-2xl border border-border bg-bg-primary px-3.5 py-3">
                    <p className="text-xs font-medium text-text-secondary">
                      {t('flowerWorkbench.targetJudgments')}
                    </p>
                    <p className="mt-1 text-2xl font-bold text-text-primary tabular-nums">
                      {evaluation.targetJudgments}
                    </p>
                  </div>
                  <div className="rounded-2xl border border-border bg-bg-primary px-3.5 py-3">
                    <p className="text-xs font-medium text-text-secondary">
                      {t('flowerWorkbench.byproductJudgments')}
                    </p>
                    <p
                      className={clsx(
                        'mt-1 w-fit rounded px-1 text-2xl font-bold tabular-nums text-text-primary',
                        evaluation.byproductJudgments > 0 ? 'bg-warning/15' : 'bg-success/15',
                      )}
                    >
                      {evaluation.byproductJudgments}
                    </p>
                  </div>
                  <div className="rounded-2xl border border-border bg-bg-primary px-3.5 py-3">
                    <p className="text-xs font-medium text-text-secondary">
                      {t('flowerWorkbench.plantedAndSlots')}
                    </p>
                    <p className="mt-1 text-2xl font-bold text-text-primary tabular-nums">
                      {evaluation.plantedCount}{' '}
                      <span className="text-sm font-medium text-text-secondary">
                        / {evaluation.activeSpawnSlots}
                      </span>
                    </p>
                  </div>
                  <div className="rounded-2xl border border-border bg-bg-primary px-3.5 py-3">
                    <p className="text-xs font-medium text-text-secondary">
                      {t('flowerWorkbench.blockedCount')}
                    </p>
                    <p
                      className={clsx(
                        'mt-1 w-fit rounded px-1 text-2xl font-bold tabular-nums text-text-primary',
                        evaluation.blockedCount > 0 ? 'bg-error/15' : 'bg-success/15',
                      )}
                    >
                      {evaluation.blockedCount}
                    </p>
                  </div>
                </div>

                {/* 次日产出期望与概率分布估算卡片 */}
                <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <BarChart3 className="h-4.5 w-4.5 text-accent" />
                      <h3 className="text-sm font-semibold text-text-primary">
                        {t('flowerWorkbench.probPanelTitle')}
                      </h3>
                    </div>
                    <span className="rounded-lg bg-accent/12 px-2.5 py-1 text-xs font-semibold text-text-primary tabular-nums">
                      {t('flowerWorkbench.effectiveRateLabel')}：
                      {(yieldEstimate.effectiveRate * 100).toFixed(1)}%
                    </span>
                  </div>

                  {/* 服务端未公开基础概率的透明说明 */}
                  <div className="flex items-start gap-2 rounded-xl border border-border/80 bg-bg-secondary/75 px-3 py-2 text-xs text-text-secondary leading-relaxed">
                    <Info className="h-4 w-4 mt-0.5 shrink-0 text-accent" />
                    <span>{t('flowerWorkbench.probDisclaimer')}</span>
                  </div>

                  {/* 浇水加成选择 + 单次基础成功率参考滑块 */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-text-secondary">
                          {t('flowerWorkbench.friendWater')}
                        </span>
                        <span className="font-semibold text-text-primary tabular-nums">
                          +{getWaterBonusPct('guest', guestWaterCount)}%
                        </span>
                      </div>
                      <div className="grid grid-cols-5 gap-1">
                        {[0, 1, 2, 3, 4].map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => updatePlan({ guestWaterCount: n })}
                            className={clsx(
                              'rounded-lg border py-1 text-xs font-semibold tabular-nums transition-colors',
                              guestWaterCount === n
                                ? handbookSelected
                                : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover',
                            )}
                          >
                            {n === 0 ? '0' : t('flowerWorkbench.waterCount', { count: n })}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-text-secondary">
                          {t('flowerWorkbench.npcWater')}
                        </span>
                        <span className="font-semibold text-text-primary tabular-nums">
                          +{getWaterBonusPct('npc', npcWaterCount)}%
                        </span>
                      </div>
                      <div className="grid grid-cols-5 gap-1">
                        {[0, 1, 2, 3, 4].map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => updatePlan({ npcWaterCount: n })}
                            className={clsx(
                              'rounded-lg border py-1 text-xs font-semibold tabular-nums transition-colors',
                              npcWaterCount === n
                                ? handbookSelected
                                : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover',
                            )}
                          >
                            {n === 0 ? '0' : t('flowerWorkbench.waterCount', { count: n })}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-text-secondary">
                        {t('flowerWorkbench.baseRateLabel')}
                      </span>
                      <span className="font-mono font-semibold text-text-primary tabular-nums">
                        {baseRatePct}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={2}
                      max={25}
                      step={1}
                      value={baseRatePct}
                      onChange={(e) => updatePlan({ baseRatePct: Number(e.target.value) })}
                      className="w-full accent-[var(--color-accent)] cursor-pointer"
                    />
                  </div>

                  {/* 期望 / 不空军率 / 撞格损耗 */}
                  <div className="grid grid-cols-3 gap-2.5">
                    <div className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5">
                      <p className="text-[11px] font-medium text-text-secondary">
                        {t('flowerWorkbench.expectedDailyYield')}
                      </p>
                      <p className="mt-0.5 text-lg font-bold text-text-primary tabular-nums">
                        {t('flowerWorkbench.expectedUnit', {
                          value: yieldEstimate.expectedTargetYield.toFixed(2),
                        })}
                      </p>
                    </div>
                    <div className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5">
                      <p className="text-[11px] font-medium text-text-secondary">
                        {t('flowerWorkbench.atLeastOneProb')}
                      </p>
                      <p className="mt-0.5 text-lg font-bold text-text-primary tabular-nums">
                        {(yieldEstimate.atLeastOneProb * 100).toFixed(1)}%
                      </p>
                    </div>
                    <div className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5">
                      <p className="text-[11px] font-medium text-text-secondary">
                        {t('flowerWorkbench.collisionLossLabel')}
                      </p>
                      <p
                        className={clsx(
                          'mt-0.5 w-fit rounded px-1 text-lg font-bold tabular-nums text-text-primary',
                          yieldEstimate.collisionLoss >= 0.15 && 'bg-warning/15',
                        )}
                      >
                        {t('flowerWorkbench.collisionLossValue', {
                          value: yieldEstimate.collisionLoss.toFixed(2),
                        })}
                      </p>
                    </div>
                  </div>

                  {/* 多目标各花色预计日产细分（多色混种模式下展示） */}
                  {yieldEstimate.perTargetYields.length > 1 && (
                    <div className="space-y-1.5">
                      <p className="text-xs font-semibold text-text-secondary">
                        {t('flowerWorkbench.perTargetYieldTitle')}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {yieldEstimate.perTargetYields.map((item) => (
                          <div
                            key={flowerKey(item.family, item.color)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-accent/35 bg-accent/8 px-2.5 py-1 text-xs"
                          >
                            <ColorChip family={item.family} color={item.color} size="sm" />
                            <span className="font-mono font-bold text-text-primary tabular-nums">
                              {t('flowerWorkbench.expectedUnit', {
                                value: item.expectedYield.toFixed(2),
                              })}
                            </span>
                            <span className="text-[11px] text-text-secondary tabular-nums">
                              ({t('flowerWorkbench.judgmentsCount', { count: item.judgments })})
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* 概率分布柱状图 */}
                  <div className="space-y-2 pt-1">
                    <p className="text-xs font-semibold text-text-secondary">
                      {t('flowerWorkbench.distributionChartTitle')}
                    </p>
                    <div className="space-y-1.5">
                      {yieldEstimate.distribution.map((bin) => {
                        const pct = Math.max(0, Math.min(100, bin.prob * 100));
                        return (
                          <div key={bin.label} className="flex items-center gap-2.5 text-xs">
                            <span className="w-12 shrink-0 text-right font-medium text-text-secondary tabular-nums">
                              {t('flowerWorkbench.distributionBinLabel', { label: bin.label })}
                            </span>
                            <div className="h-3.5 flex-1 overflow-hidden rounded-md bg-bg-tertiary">
                              <div
                                className={clsx(
                                  'h-full rounded-md transition-all duration-200',
                                  bin.count === 0 ? 'bg-text-muted/45' : 'bg-accent',
                                )}
                                style={{ width: `${Math.max(pct > 0.2 ? 1.5 : 0, pct)}%` }}
                              />
                            </div>
                            <span className="w-12 shrink-0 font-mono font-semibold text-text-primary tabular-nums">
                              {pct.toFixed(1)}%
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* 可触发杂交产出明细 */}
                {evaluation.outcomeCounts.length > 0 && (
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                    <h3 className="text-sm font-semibold text-text-primary">
                      {t('flowerWorkbench.outcomesTitle')}
                    </h3>
                    <div className="flex flex-wrap gap-2">
                      {evaluation.outcomeCounts.map((item) => (
                        <div
                          key={flowerKey(item.family, item.color)}
                          className={clsx(
                            'inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs',
                            item.isTarget
                              ? 'border-accent/45 bg-accent/10'
                              : 'border-warning/40 bg-warning/10',
                          )}
                        >
                          <ColorChip family={item.family} color={item.color} size="sm" showFamily />
                          <span
                            className={clsx(
                              'rounded px-1.5 py-0.5 text-[10px] font-semibold',
                              item.isTarget
                                ? handbookSelected
                                : 'bg-warning/20 text-text-primary',
                            )}
                          >
                            {item.isTarget
                              ? t('flowerWorkbench.targetTag')
                              : t('flowerWorkbench.byproductTag')}
                          </span>
                          <span className="font-mono font-bold text-text-primary tabular-nums">
                            {t('flowerWorkbench.judgmentsCount', { count: item.judgments })}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* 右侧：配方选择 + 数量滑块与求解约束 + 手动画笔 */}
              <div className="lg:col-span-5 space-y-4">
                {/* 1. 目标配方选择 */}
                <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Wand2 className="h-4 w-4 text-accent" />
                      <h3 className="text-sm font-semibold text-text-primary">
                        {t('flowerWorkbench.targetRecipeTitle')}
                      </h3>
                    </div>
                    <SelectDropdown
                      ariaLabel={t('flowerWorkbench.targetRecipeTitle')}
                      value={simFamily}
                      onChange={(val) => setPlan(prev => switchFlowerFamily(prev, val as FlowerFamilyId))}
                      align="end"
                      minMenuWidth={140}
                      className="min-w-[116px]"
                      triggerClassName="!h-7 !rounded-lg !border-border !bg-bg-secondary !px-2.5 !py-0 !text-xs !font-semibold !text-text-primary"
                      options={FLOWER_FAMILIES.map((f) => ({
                        value: f.id,
                        label: getFamilyName(f.id),
                      }))}
                    />
                  </div>

                  {familySupportsMultiRecipe && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      {isMultiRecipe ? (
                        <>
                          <span className="inline-flex items-center gap-1 rounded-lg bg-accent/12 px-2 py-0.5 font-semibold text-text-primary">
                            {multiTopology.kind === 'star'
                              ? t('flowerWorkbench.multiRecipeBadgeStar', {
                                  colors: parentColors.length,
                                })
                              : t('flowerWorkbench.multiRecipeBadgeChain', {
                                  colors: parentColors.length,
                                })}
                          </span>
                          <button
                            type="button"
                            onClick={() => chooseRecipe(activeRecipe)}
                            className="font-medium text-accent hover:underline"
                          >
                            {t('flowerWorkbench.multiRecipeReset')}
                          </button>
                        </>
                      ) : (
                        <span className="text-text-secondary">
                          {t('flowerWorkbench.multiRecipeHint')}
                        </span>
                      )}
                    </div>
                  )}

                  <FlowerBreedingChart
                    family={simFamily}
                    activeRecipes={activeRecipes}
                    onSelectRecipe={handleSelectSimRecipe}
                    onToggleMultiRecipe={handleToggleMultiRecipe}
                  />

                  {isMultiRecipe && (
                    <section className="space-y-2 border-t border-border/70 pt-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="font-semibold text-text-primary">{t('flowerWorkbench.targetPriority')}</h4>
                        <div className="inline-flex flex-wrap rounded-lg border border-border bg-bg-secondary p-0.5">
                          {(['balanced', 'quality', 'custom'] as const).map(mode => (
                            <button
                              key={mode}
                              type="button"
                              aria-pressed={priorityMode === mode}
                              onClick={() => updatePlan({ priorityMode: mode })}
                              className={clsx(
                                'rounded-md px-2.5 py-1 font-semibold transition-colors',
                                priorityMode === mode ? handbookSelected : 'text-text-secondary hover:text-text-primary',
                              )}
                            >
                              {t(`flowerWorkbench.priority.${mode}`)}
                            </button>
                          ))}
                        </div>
                      </div>
                      <ol className="space-y-1">
                        {priority.ordered.map((color, index) => {
                          const quality = getFlowerDetails(simFamily, color)?.quality ?? 'common';
                          const count = evaluation.outcomeCounts.find(o => o.isTarget && o.color === color)?.judgments ?? 0;
                          return (
                            <li key={color} className="flex flex-wrap items-center gap-2 rounded-lg bg-bg-secondary/75 px-2 py-1">
                              {priorityMode === 'custom' && (
                                <span className="w-4 text-center font-mono font-semibold text-text-secondary">{index + 1}</span>
                              )}
                              <ColorChip family={simFamily} color={color} size="sm" />
                              <span className={clsx('mp-pill', qualityTone(quality))}>{t(`handbook.labels.${quality}`)}</span>
                              <span className="ml-auto font-medium tabular-nums text-text-primary">
                                {t('flowerWorkbench.judgmentsCount', { count })}
                              </span>
                              {priorityMode === 'custom' && (
                                <div className="flex gap-1">
                                  {([-1, 1] as const).map(offset => {
                                    const Icon = offset < 0 ? ArrowUp : ArrowDown;
                                    const action = offset < 0 ? t('contextMenu.moveUp') : t('contextMenu.moveDown');
                                    return (
                                      <button
                                        type="button"
                                        key={offset}
                                        title={action}
                                        aria-label={`${action} ${getColorName(simFamily, color)}`}
                                        disabled={index + offset < 0 || index + offset >= priority.ordered.length}
                                        onClick={() => moveTarget(index, offset)}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-bg-primary text-text-primary enabled:hover:border-accent enabled:hover:text-accent disabled:opacity-30"
                                      >
                                        <Icon className="h-3.5 w-3.5" />
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ol>
                      <p className="text-[11px] leading-relaxed text-text-secondary">
                        {isManualOverride ? t('flowerWorkbench.priority.manualHint')
                          : t(`flowerWorkbench.priority.${priorityMode}Hint`)}
                      </p>
                    </section>
                  )}
                </div>

                {/* 2. 数量与求解约束（滑块实时求解） */}
                {activeRecipe && (
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <SlidersHorizontal className="h-4 w-4 text-accent" />
                        <h3 className="text-sm font-semibold text-text-primary">
                          {t('flowerWorkbench.quantityConstraintTitle')}
                        </h3>
                      </div>

                      {effectiveQuantityMode !== 'unlimited' && (
                        <label
                          className="inline-flex items-center gap-1.5 text-xs text-text-secondary"
                          title={t('flowerWorkbench.quantityLimitHint', {
                            min: MIN_MAX_FLOWER_COUNT,
                            max: MAX_MAX_FLOWER_COUNT,
                          })}
                        >
                          <span className="font-medium">
                            {t('flowerWorkbench.quantityLimitLabel')}
                          </span>
                          <input
                            type="number"
                            min={MIN_MAX_FLOWER_COUNT}
                            max={MAX_MAX_FLOWER_COUNT}
                            step={1}
                            value={maxCountDraft}
                            onChange={(e) => {
                              const raw = e.target.value;
                              setMaxCountDraft(raw);
                              const parsed = Number.parseInt(raw, 10);
                              if (
                                Number.isFinite(parsed) &&
                                parsed >= MIN_MAX_FLOWER_COUNT &&
                                parsed <= MAX_MAX_FLOWER_COUNT
                              ) {
                                setMaxFlowerCount(parsed);
                              }
                            }}
                            onBlur={() => commitMaxFlowerCount(maxCountDraft)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                commitMaxFlowerCount(maxCountDraft);
                                e.currentTarget.blur();
                              }
                            }}
                            className="w-16 rounded-lg border border-border bg-bg-secondary px-2 py-0.5 text-right font-mono text-xs font-semibold text-text-primary tabular-nums focus:border-accent focus:outline-none"
                          />
                          {t('flowerWorkbench.unitPlantShort') && (
                            <span>{t('flowerWorkbench.unitPlantShort')}</span>
                          )}
                        </label>
                      )}
                    </div>

                    {/* 数量约束模式切换 */}
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        aria-pressed={effectiveQuantityMode === 'fixed_pair'}
                        onClick={() => reSolve({ quantityMode: 'fixed_pair' })}
                        className={clsx(
                          'rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors',
                          effectiveQuantityMode === 'fixed_pair'
                            ? handbookSelected
                            : 'border-border bg-bg-secondary text-text-secondary hover:text-text-primary',
                        )}
                      >
                        {t('flowerWorkbench.qtyModeFixedPair')}
                      </button>

                      {!isSelfCross && (
                        <button
                          type="button"
                          onClick={() => reSolve({ quantityMode: 'auto_split' })}
                          className={clsx(
                            'rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors',
                            effectiveQuantityMode === 'auto_split'
                              ? handbookSelected
                              : 'border-border bg-bg-secondary text-text-secondary hover:text-text-primary',
                          )}
                        >
                          {t('flowerWorkbench.qtyModeAutoSplit')}
                        </button>
                      )}

                      {spaceMode === 'custom' && (
                        <button
                          type="button"
                          onClick={() => reSolve({ quantityMode: 'unlimited' })}
                          className={clsx(
                            'rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors',
                            effectiveQuantityMode === 'unlimited'
                              ? handbookSelected
                              : 'border-border bg-bg-secondary text-text-secondary hover:text-text-primary',
                          )}
                        >
                          {t('flowerWorkbench.qtyModeUnlimited')}
                        </button>
                      )}
                    </div>

                    {effectiveQuantityMode === 'fixed_pair' && inputs.cappedStock.size > 0 && (
                      <p className="text-xs text-text-secondary" role="status">
                        {t('flowerWorkbench.cappedStockHint', {
                          stock: Array.from(inputs.cappedStock, ([color, n]) => `${getColorName(simFamily, color)} ×${n}`).join(' / '),
                          limit: maxFlowerCount,
                        })}
                      </p>
                    )}
                    {missingRecipes.length > 0 && !isManualOverride && (
                      <p className="text-xs text-text-secondary" role="status">
                        {t('flowerWorkbench.missingParents', {
                          targets: missingRecipes.map(r => getColorName(simFamily, r.result)).join(' / '),
                        })}
                      </p>
                    )}
                    {effectiveQuantityMode === 'unlimited' ? (
                      <p className="rounded-xl border border-border/70 bg-bg-secondary/75 px-3 py-2.5 text-xs text-text-secondary">
                        {t('flowerWorkbench.unlimitedCustomHint')}
                      </p>
                    ) : effectiveQuantityMode === 'auto_split' && !isSelfCross ? (
                      <div className="space-y-3">
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-text-primary">
                              {t('flowerWorkbench.totalCountLabel')}
                            </span>
                            <div className="inline-flex items-center gap-1">
                              <QuantityNumberInput
                                value={effTotalCount}
                                min={minTotalForAutoSplit}
                                max={maxFlowerCount}
                                ariaLabel={t('flowerWorkbench.totalCountLabel')}
                                onCommit={(next) => reSolve({ totalCount: next })}
                              />
                              {t('flowerWorkbench.unitPlantShort') && (
                                <span className="font-medium text-text-secondary">
                                  {t('flowerWorkbench.unitPlantShort')}
                                </span>
                              )}
                            </div>
                          </div>
                          <input
                            type="range"
                            min={minTotalForAutoSplit}
                            max={maxFlowerCount}
                            step={1}
                            value={effTotalCount}
                            onChange={(e) => reSolve({ totalCount: Number(e.target.value) })}
                            className="w-full accent-[var(--color-accent)] cursor-pointer"
                          />
                        </div>
                        {!computing && solvedLayout.bestSplitByColor && (
                          <div className="rounded-xl border border-accent/35 bg-accent/10 px-3 py-2 text-xs font-semibold text-text-primary">
                            {parentColors.length === 2
                              ? t('flowerWorkbench.recommendedSplit', {
                                  nameA: getColorName(activeRecipe.family, parentColors[0]),
                                  countA: solvedLayout.bestSplitByColor[parentColors[0]] ?? 0,
                                  nameB: getColorName(activeRecipe.family, parentColors[1]),
                                  countB: solvedLayout.bestSplitByColor[parentColors[1]] ?? 0,
                                })
                              : t('flowerWorkbench.recommendedSplitMulti', {
                                  items: parentColors
                                    .map((c) => {
                                      const count = solvedLayout.bestSplitByColor?.[c] ?? 0;
                                      const unit = t('flowerWorkbench.unitPlantShort');
                                      return unit
                                        ? `${getColorName(activeRecipe.family, c)} ${count} ${unit}`
                                        : `${count} ${getColorName(activeRecipe.family, c)}`;
                                    })
                                    .join(' + '),
                                })}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {parentColors.map((color) => {
                          const curVal = inputs.displayCounts[color] ?? 0;
                          const label = t('flowerWorkbench.parentCountLabel', {
                            name: getColorName(activeRecipe.family, color),
                          });
                          const isHub = isMultiRecipe && multiTopology.hubColor === color;
                          return (
                            <div key={color} className="space-y-1.5">
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="inline-flex items-center gap-1.5 font-semibold text-text-primary">
                                  <ColorChip
                                    family={activeRecipe.family}
                                    color={color}
                                    size="sm"
                                  />
                                  {label}
                                  {isHub && (
                                    <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                                      {t('flowerWorkbench.hubParentTag')}
                                    </span>
                                  )}
                                </span>
                                <div className="inline-flex items-center gap-1">
                                  <QuantityNumberInput
                                    value={curVal}
                                    min={0}
                                    max={maxFlowerCount}
                                    ariaLabel={label}
                                    onCommit={(next) => setParentColorCount(color, next)}
                                  />
                                  {t('flowerWorkbench.unitPlantShort') && (
                                    <span className="font-medium text-text-secondary">
                                      {t('flowerWorkbench.unitPlantShort')}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <input
                                type="range"
                                min={0}
                                max={maxFlowerCount}
                                step={1}
                                value={curVal}
                                aria-label={label}
                                onChange={(e) => setParentColorCount(color, Number(e.target.value))}
                                className="w-full accent-[var(--color-accent)] cursor-pointer"
                              />
                            </div>
                          );
                        })}
                        {exceedsStockLimit && (
                          <p role="status" className="text-xs text-text-secondary">
                            {t('flowerWorkbench.stockLimitHint', { max: MAX_FLOWER_STOCK })}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => openTab('board', simFamily)}
                            className="me-auto inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                          >
                            {t('flowerWorkbench.editInventory')}
                            <ArrowRight className="h-3.5 w-3.5" />
                          </button>
                          {(pending || exceedsStockLimit) && (
                            <button
                              type="button"
                              onClick={() => reSolve({ colorCounts: {} })}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              {t('flowerWorkbench.restoreInventory')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={saveParentCounts}
                            disabled={!pending}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-on-accent transition-colors enabled:hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-bg-tertiary disabled:text-text-secondary"
                          >
                            <Save className="h-3.5 w-3.5" />
                            {t('flowerWorkbench.saveInventory')}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* 优化目标与严格防串色 */}
                    <div className="space-y-2.5 pt-2 border-t border-border/60">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-text-secondary">
                          {t('flowerWorkbench.objectiveLabel')}
                        </span>
                        <div className="inline-flex rounded-lg border border-border bg-bg-secondary p-0.5">
                          <button
                            type="button"
                            onClick={() => reSolve({ objective: 'max_judgments' })}
                            className={clsx(
                              'rounded-md px-2.5 py-1 font-semibold transition-colors',
                              objective === 'max_judgments'
                                ? handbookSelected
                                : 'text-text-secondary hover:text-text-primary',
                            )}
                          >
                            {t('flowerWorkbench.objectiveJudgments')}
                          </button>
                          <button
                            type="button"
                            onClick={() => reSolve({ objective: 'max_expected' })}
                            className={clsx(
                              'rounded-md px-2.5 py-1 font-semibold transition-colors',
                              objective === 'max_expected'
                                ? handbookSelected
                                : 'text-text-secondary hover:text-text-primary',
                            )}
                          >
                            {t('flowerWorkbench.objectiveExpected')}
                          </button>
                        </div>
                      </div>

                      {!isSelfCross && (
                        <label className="flex items-center gap-2 text-xs font-medium text-text-primary cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={strictNoByproduct}
                            onChange={(e) => reSolve({ strictNoByproduct: e.target.checked })}
                            className="h-3.5 w-3.5 rounded accent-[var(--color-accent)]"
                          />
                          <span>{t('flowerWorkbench.strictNoByproductLabel')}</span>
                        </label>
                      )}

                      {byproductRiskColors.length > 0 && (
                        <div className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 p-2.5 text-xs text-text-primary leading-relaxed">
                          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                          <span>
                            {t('flowerWorkbench.byproductRiskNotice', {
                              colors: byproductRiskColors
                                .map((c) => getColorName(activeRecipe.family, c))
                                .join(' / '),
                            })}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* 3. 手动微调画笔（自由圈定地形模式下展示） */}
                {spaceMode === 'custom' && (
                  <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-text-primary">
                        {t('flowerWorkbench.brushSectionTitle')}
                      </h3>
                      <span className="text-xs text-text-secondary">
                        {getFamilyName(simFamily)}
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => updatePlan({ customTool: 'plant', brushColor: null })}
                        className={clsx(
                          'inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition-colors',
                          customTool === 'plant' && brushColor === null
                            ? handbookSelected
                            : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                        )}
                      >
                        <Eraser className="h-3.5 w-3.5" />
                        {t('flowerWorkbench.eraser')}
                      </button>
                      {simTiers.map(({ color }) => (
                        <button
                          key={color}
                          type="button"
                          onClick={() => updatePlan({ customTool: 'plant', brushColor: color })}
                          className={clsx(
                            'rounded-full border-2 p-0.5 transition-all',
                            customTool === 'plant' && brushColor === color
                              ? 'border-accent ring-2 ring-accent/35 scale-[1.03]'
                              : 'border-transparent hover:border-border',
                          )}
                        >
                          <ColorChip family={simFamily} color={color} size="sm" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {evaluation.blockedCount > 0 && (
                  <div className="flex items-start gap-2 rounded-xl border border-error/35 bg-error/10 p-3 text-xs text-text-primary leading-relaxed">
                    <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                    <span>
                      {t('flowerWorkbench.blockedWarning', { count: evaluation.blockedCount })}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── Tab 3: 种花辅助看板（库存 → 可配组合） ── */}
          {tab === 'board' && (
            <FlowerBreedBoard
              inventory={inventory}
              focusFamily={boardTarget}
              onInventoryChange={changeInventory}
              onSimulateRecipe={handleSimulateRecipe}
            />
          )}

          {/* ── Tab 4: 收集进度 & 下一步推荐 ── */}
          {tab === 'collection' && (
            <div className="space-y-5">
              {/* 总进度横幅 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-base font-bold text-text-primary">
                      {t('flowerWorkbench.collectionTitle')}
                    </h3>
                    <p className="mt-0.5 text-xs text-text-secondary">
                      {t('flowerWorkbench.collectionDesc')}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-lg font-bold text-text-primary tabular-nums">
                      {owned.size} / {totalCatalogColors}
                      <span className="ml-1.5 text-sm font-semibold text-text-secondary">
                        ({ownedPercent}%)
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setOwned(new Set(getAllBaseFlowerKeys()))}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t('flowerWorkbench.resetToBase')}
                    </button>
                  </div>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-300"
                    style={{ width: `${ownedPercent}%` }}
                  />
                </div>
              </div>

              {/* 下一步可直接杂交出的新花 */}
              <div className="rounded-2xl border border-accent/35 bg-accent/8 p-5 space-y-3.5">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4.5 w-4.5 text-accent" />
                  <h3 className="text-base font-semibold text-text-primary">
                    {t('flowerWorkbench.nextUnlockablesTitle', { count: nextUnlockables.length })}
                  </h3>
                </div>
                {nextUnlockables.length > 0 ? (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {nextUnlockables.map((recipe) => (
                      <div
                        key={recipe.id}
                        className="flex items-center justify-between gap-3 rounded-xl border border-border bg-bg-primary px-4 py-3"
                      >
                        <div className="flex flex-wrap items-center gap-1.5 text-sm">
                          <span className="font-semibold text-text-primary mr-1">
                            {getFamilyName(recipe.family)}
                          </span>
                          <ColorChip family={recipe.family} color={recipe.parentA} size="sm" />
                          <span className="text-text-secondary font-bold">+</span>
                          <ColorChip family={recipe.family} color={recipe.parentB} size="sm" />
                          <ArrowRight className="h-4 w-4 text-text-secondary" />
                          <ColorChip family={recipe.family} color={recipe.result} size="sm" />
                        </div>
                        <button
                          type="button"
                          onClick={() => handleSimulateRecipe(recipe)}
                          className="shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-accent/15 px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent/25 transition-colors"
                        >
                          <Wand2 className="h-3.5 w-3.5" />
                          {t('flowerWorkbench.goLayout')}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-text-secondary">
                    {t('flowerWorkbench.noNextUnlockables')}
                  </p>
                )}
              </div>

              {/* 分类筛选 + 全花系收集勾选表 */}
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  {FLOWER_CATEGORIES.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setCollectionCategory(cat.id)}
                      className={clsx(
                        'rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors border',
                        collectionCategory === cat.id
                          ? clsx(handbookSelected, 'font-semibold')
                          : 'bg-bg-primary text-text-secondary border-border hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      {getFlowerCategoryLabel(cat.id)}
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {collectionFamilies.map((fam) => {
                    const tiers = getFamilyColorTiers(fam.id);
                    const famOwned = tiers.filter((item) => owned.has(flowerKey(fam.id, item.color))).length;
                    const allOwned = famOwned === tiers.length;
                    const famPct = Math.round((famOwned / Math.max(1, tiers.length)) * 100);
                    return (
                      <div
                        key={fam.id}
                        className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <span className="text-base font-semibold text-text-primary">
                              {getFamilyName(fam.id)}
                            </span>
                            <span
                              className={clsx(
                                'rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums',
                                allOwned
                                  ? 'bg-success/15 text-text-primary'
                                  : 'bg-bg-tertiary text-text-secondary',
                              )}
                            >
                              {famOwned} / {tiers.length}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setFamilyOwnedAll(fam.id, !allOwned)}
                            className="text-xs font-semibold text-text-primary hover:underline"
                          >
                            {allOwned
                              ? t('flowerWorkbench.keepBaseOnly')
                              : t('flowerWorkbench.selectAllFamily')}
                          </button>
                        </div>

                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                          <div
                            className={clsx(
                              'h-full rounded-full transition-all duration-200',
                              allOwned ? 'bg-success' : 'bg-accent',
                            )}
                            style={{ width: `${famPct}%` }}
                          />
                        </div>

                        <div className="flex flex-wrap gap-2">
                          {tiers.map(({ color }) => {
                            const checked = owned.has(flowerKey(fam.id, color));
                            return (
                              <button
                                key={color}
                                type="button"
                                onClick={() => toggleOwned(fam.id, color)}
                                className={clsx(
                                  'inline-flex items-center gap-1.5 rounded-xl border px-2 py-1 transition-all',
                                  checked
                                    ? 'border-success/55 bg-success/12'
                                    : 'border-border bg-bg-secondary hover:bg-bg-hover',
                                )}
                              >
                                <ColorChip family={fam.id} color={color} size="sm" />
                                {checked && <Check className="h-3.5 w-3.5 text-success" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
          </>}
      </div>
      {isPage && detailColor && (
        <DialogFrame
          open
          onClose={() => setDetailColor(null)}
          title={getFlowerDisplayName(selectedFamily, detailColor)}
          width={780}
          closeLabel={t('common.close')}
          bodyClassName="space-y-4"
        >
          <FlowerHandbookDetail
            family={selectedFamily}
            color={detailColor}
            owned={owned.has(flowerKey(selectedFamily, detailColor))}
            onToggle={() => toggleOwned(selectedFamily, detailColor)}
            onFlower={setDetailColor}
            onSimulate={handleSimulateRecipe}
            onNeighbor={onJumpToNeighbor}
            onStarsea={onJumpToStarsea}
          />
          <HandbookSection title={t('flowerWorkbench.breedingTreeTitle')}>
            <BreedingTreeView
              node={buildBreedingTree(selectedFamily, detailColor)}
              owned={owned}
              onSimulateRecipe={handleSimulateRecipe}
            />
          </HandbookSection>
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
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={t('flowerWorkbench.title')} tabIndex={-1} className="flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-2xl">
        {workbenchContent}
      </div>
    </div>,
    document.body,
  );
}
