import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useModalFocusTrap } from './ui/Modal';
import { DialogFrame } from './ui/DialogFrame';
import { MobileNavTrigger } from './shell/MobileNavTrigger';
import { ConfirmDialog } from './ConfirmDialog';
import { CookingHandbookDetail } from './handbook/CookingHandbookDetail';
import { HandbookBack, HandbookLayoutToggle, HandbookMark, HandbookProgressPill, WorkbenchNavigationBack, handbookGrid, handbookSelected, type HandbookLayout } from './handbook/HandbookUI';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import { cookingItems, cuisineById, recipeUsesItem } from '@/utils/handbookCooking';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useSaveWorkbenchProgress } from '@/hooks/useSaveWorkbenchProgress';
import clsx from 'clsx';
import {
  BookOpen,
  Check,
  ChefHat,
  Coins,
  Flame,
  RotateCcw,
  Search,
  Sparkles,
  UtensilsCrossed,
  X,
  Zap,
} from 'lucide-react';
import {
  BUFF_FAMILIES,
  COOKING_APPLIANCES,
  CUISINE_RECIPES,
  DISH_CATEGORIES,
  DISH_QUALITIES,
  LEGACY_RECIPE_ID_MAP,
  PANTRY_GROUPS,
  PANTRY_OPTIONS,
  QUICK_PANTRY_PRESETS,
  filterRecipes,
  findCraftableRecipes,
  formatMaterialCost,
  formatStaminaPerCoin,
  getApplianceLabel,
  getBuffFamilyLabel,
  getBuffFamilySummary,
  getCategoryHint,
  getCategoryLabel,
  getPantryGroupLabel,
  getPantryOptionLabel,
  getPantryPresetDescription,
  getPantryPresetLabel,
  getQualityLabel,
  getRecipeBuffLabel,
  getRecipeMaterialCost,
  getRecipeMaterialCostBreakdown,
  getRecipeName,
  getRecipeNote,
  getRecipeTagLabel,
  getSlotLabel,
  getStaminaPerCoin,
  isZeroRareRecipe,
  type BuffFamilyId,
  type CookingApplianceId,
  type CuisineRecipe,
  type DishCategoryId,
  type DishQuality,
  type IngredientId,
  type IngredientSlot,
  type PantryQualityMode,
  type RecipeSortMode,
} from '@/utils/cuisineRecipes';
import { useCuisineCustomStore } from '@/stores/cuisineCustomStore';
import {
  getMaterialCookingCost,
  getSlotCandidateMaterials,
  type MaterialPriceEntry,
  type SlotSelections,
} from '@/utils/materialPrices';
import { CookingSlotPicker } from './CookingSlotPicker';

const OWNED_STORAGE_KEY = 'maapetit-cuisine-owned-v1';

const VALID_RECIPE_IDS = new Set(CUISINE_RECIPES.map((r) => r.id));

function loadOwnedRecipes(): Set<string> {
  try {
    const raw = localStorage.getItem(OWNED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const migrated: string[] = [];
      for (const v of parsed) {
        if (typeof v !== 'string') continue;
        const resolved = LEGACY_RECIPE_ID_MAP[v] ?? v;
        if (VALID_RECIPE_IDS.has(resolved)) {
          migrated.push(resolved);
        }
      }
      return new Set(migrated);
    }
  } catch {
    // 忽略本地存储读取异常，回退为空进度
  }
  return new Set();
}

function QualityBadge({ quality }: { quality: DishQuality }) {
  return (
    <span
      className={clsx(
        'mp-pill',
        quality === 'gold' && 'mp-pill-gold',
        quality === 'purple' && 'mp-pill-purple',
        quality === 'normal' && 'mp-pill-ok',
      )}
    >
      {getQualityLabel(quality)}
    </span>
  );
}

function BuffBadge({ recipe }: { recipe: CuisineRecipe }) {
  const { t } = useTranslation();
  if (recipe.buffFamily === 'none') {
    return (
      <span className="mp-pill mp-pill-neutral">
        {t('cookingWorkbench.pureStamina')}
      </span>
    );
  }
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold',
        recipe.buffFamily === 'fishing' &&
          'border-sky-500/35 bg-sky-500/12 text-text-primary',
        recipe.buffFamily === 'stealth' &&
          'border-indigo-500/35 bg-indigo-500/12 text-text-primary',
        recipe.buffFamily === 'chop' &&
          'border-orange-500/35 bg-orange-500/12 text-text-primary',
        recipe.buffFamily === 'sow' &&
          'border-emerald-500/35 bg-emerald-500/12 text-text-primary',
        recipe.buffFamily === 'till' &&
          'border-teal-500/35 bg-teal-500/12 text-text-primary',
        recipe.buffFamily === 'happy' &&
          'border-pink-500/35 bg-pink-500/12 text-text-primary',
        recipe.buffFamily === 'mystery' &&
          'border-slate-500/35 bg-slate-500/12 text-text-primary',
      )}
    >
      <Sparkles className="h-3 w-3 shrink-0" />
      <span>{getRecipeBuffLabel(recipe)}</span>
      {recipe.buffChance !== null && (
        <span className="ml-0.5 rounded bg-black/8 dark:bg-white/12 px-1.5 py-0.5 text-xs font-semibold leading-none tabular-nums">
          {recipe.buffChance === 100
            ? t('cookingWorkbench.buffGuaranteed')
            : `${recipe.buffChance}%`}
        </span>
      )}
    </span>
  );
}

function RecipeCard({
  recipe,
  isOwned,
  onToggleOwned,
  missingSlots,
  onOpen,
  slotSelections,
  onSlotSelect,
}: {
  recipe: CuisineRecipe;
  isOwned: boolean;
  onToggleOwned: (id: string) => void;
  missingSlots?: IngredientSlot[];
  onOpen: () => void;
  slotSelections: SlotSelections;
  onSlotSelect: (slotIndex: number, materialId: number | null) => void;
}) {
  const { t } = useTranslation();
  const materialCost = getRecipeMaterialCost(recipe, slotSelections);
  const costBreakdown = useMemo(
    () => getRecipeMaterialCostBreakdown(recipe, slotSelections),
    [recipe, slotSelections],
  );
  const efficiency = getStaminaPerCoin(recipe, slotSelections);
  const slotCandidates = useMemo(
    () => recipe.ingredients.map((slot) => getSlotCandidateMaterials(slot) as readonly MaterialPriceEntry[]),
    [recipe],
  );
  const missingSet = useMemo(() => new Set(missingSlots ?? []), [missingSlots]);
  const displayName = getRecipeName(recipe);
  const displayNote = getRecipeNote(recipe);
  const priceTooltip = useMemo(() => {
    if (materialCost === null || costBreakdown.length === 0) return undefined;
    const detail = costBreakdown
      .map((d) => {
        const qSuffix =
          d.slot.quality === 'purple'
            ? `·${t('cookingWorkbench.purpleShort')}`
            : d.slot.quality === 'gold'
              ? `·${t('cookingWorkbench.goldShort')}`
              : '';
        if (d.price === null || d.minPrice === null) {
          return `${getSlotLabel(d.slot)}${qSuffix}: ?`;
        }
        const cheapestNames = d.candidates
          .filter((c) => getMaterialCookingCost(c) === d.minPrice)
          .map((c) => c.name);
        return `${getSlotLabel(d.slot)}${qSuffix}(${formatMaterialCost(d.price)})：${cheapestNames.join('、')}`;
      })
      .join('\n');
    return t('cookingWorkbench.priceBreakdownTitle', { detail });
  }, [costBreakdown, materialCost, t]);

  return (
    <div className="relative flex flex-col justify-between gap-3 rounded-[8px] border border-border bg-bg-elevated p-4 shadow-[var(--mp-card-shadow)] transition-colors hover:border-border-strong">
      <div className="space-y-2.5">
        {/* 顶行：菜名、品质、厨具、回复力气 */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" onClick={onOpen} className="inline-flex items-center gap-2 text-left text-[15px] font-bold text-text-primary hover:underline after:absolute after:inset-0 after:rounded-[8px]">
                <HandbookItemIcon name={recipe.name} size={36} rounded />{displayName}
              </button>
              <QualityBadge quality={recipe.quality} />
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-text-secondary">
              <span className="inline-flex items-center gap-1 rounded-md bg-bg-tertiary px-2 py-0.5 font-medium text-text-primary">
                <Flame className="h-3 w-3 text-accent" />
                {getApplianceLabel(recipe.appliance)}
              </span>
              <span className="rounded-md bg-bg-secondary px-2 py-0.5 border border-border/60">
                {getCategoryLabel(recipe.category)}
              </span>
              {materialCost !== null && (
                <span
                  title={priceTooltip}
                  className="relative z-10 inline-flex items-center gap-1 rounded-md bg-amber-500/10 border border-amber-500/25 px-1.5 py-0.5 font-medium text-text-primary tabular-nums"
                >
                  <Coins className="h-3 w-3 shrink-0" />
                  {t('cookingWorkbench.priceLabel', { price: formatMaterialCost(materialCost) })}
                </span>
              )}
              {recipe.tags.map((tag) => (
                <span key={tag} className="text-text-secondary">
                  #{getRecipeTagLabel(tag)}
                </span>
              ))}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <div className="text-right">
              {recipe.stamina !== null ? (
                <>
                  <div className="inline-flex items-center gap-1 rounded-lg bg-accent/12 px-2.5 py-1 text-sm font-bold text-text-primary tabular-nums">
                    <Zap className="h-3.5 w-3.5 shrink-0" />
                    +{recipe.stamina}
                  </div>
                  {efficiency !== null && (
                    <div className="mt-0.5 text-xs text-text-secondary tabular-nums">
                      {t('cookingWorkbench.staminaPerCoin', {
                        ratio: formatStaminaPerCoin(efficiency),
                      })}
                    </div>
                  )}
                </>
              ) : (
                <span className="inline-flex items-center rounded-lg border border-dashed border-border px-2 py-1 text-xs text-text-secondary">
                  {t('cookingWorkbench.staminaTbd')}
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => onToggleOwned(recipe.id)}
              className={clsx(
                'relative z-10 flex h-8 w-8 items-center justify-center rounded-lg border transition-colors',
                isOwned
                  ? 'border-success/50 bg-success/15 text-text-primary hover:bg-success/25'
                  : 'border-border bg-bg-secondary text-text-secondary hover:border-accent/40 hover:text-text-primary',
              )}
              title={
                isOwned
                  ? t('cookingWorkbench.ownedTooltip')
                  : t('cookingWorkbench.markOwnedTooltip')
              }
              aria-label={
                isOwned
                  ? t('cookingWorkbench.unmarkOwnedAria', { name: displayName })
                  : t('cookingWorkbench.markOwnedAria', { name: displayName })
              }
            >
              <Check className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 食材行：槽位可点击指定具体材料 */}
        <div className="relative z-10 flex flex-wrap items-center gap-1.5">
          {recipe.ingredients.length > 0 ? (
            recipe.ingredients.map((slot, idx) => (
              <div key={`${recipe.id}-slot-${idx}`} className="inline-flex items-center gap-1.5">
                {idx > 0 && <span className="text-xs font-bold text-text-secondary">+</span>}
                <CookingSlotPicker
                  slot={slot}
                  candidates={slotCandidates[idx]}
                  selectedId={slotSelections[String(idx)] ?? null}
                  missing={missingSet.has(slot)}
                  onSelect={(materialId) => onSlotSelect(idx, materialId)}
                />
              </div>
            ))
          ) : (
            <span className="inline-flex items-center rounded-lg border border-dashed border-border bg-bg-tertiary/50 px-2.5 py-1 text-xs text-text-secondary">
              {t('cookingWorkbench.noFixedIngredients')}
            </span>
          )}
        </div>
      </div>

      {/* 底行：Buff 词条与来源备注 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
        <BuffBadge recipe={recipe} />
        {displayNote && (
          <span className="text-xs text-text-secondary leading-relaxed">{displayNote}</span>
        )}
      </div>
    </div>
  );
}

interface CookingWorkbenchModalProps {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  backBanner?: ReactNode;
  initialRecipeId?: string | null;
  jumpSeq?: number;
  onJumpToNeighbor?: (id: string) => void;
}

export function CookingWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  backBanner,
  initialRecipeId,
  jumpSeq,
  onJumpToNeighbor,
}: CookingWorkbenchModalProps) {
  const { t } = useTranslation();
  const isPage = variant === 'page';
  const [tab, setTab] = useState<'catalog' | 'pantry' | 'collection'>('catalog');

  const dialog = useRef<HTMLDivElement>(null);
  const [detailId, setDetailId] = useState(initialRecipeId ?? null);
  const [itemId, setItemId] = useState<string | null>(null);
  const [layout, setLayout] = useState<HandbookLayout>('grid');
  const detailRecipe = detailId ? cuisineById.get(detailId) : undefined;

  // Tab 1: 食谱与 Buff 速查状态
  const [query, setQuery] = useState('');
  const [appliance, setAppliance] = useState<CookingApplianceId | 'all'>('all');
  const [category, setCategory] = useState<DishCategoryId | 'all'>('all');
  const [buffFamily, setBuffFamily] = useState<BuffFamilyId | 'all'>('all');
  const [quality, setQuality] = useState<DishQuality | 'all'>('all');
  const [zeroRareOnly, setZeroRareOnly] = useState(false);
  const [unownedOnly, setUnownedOnly] = useState(false);
  const [customOnly, setCustomOnly] = useState(false);
  const [sortBy, setSortBy] = useState<RecipeSortMode>('default');

  // Tab 2: 手头食材反查状态
  const [selectedPantry, setSelectedPantry] = useState<Set<IngredientId>>(
    () => new Set<IngredientId>(['any_fish', 'freshwater_fish', 'sea_fish']),
  );
  const [pantryQualityMode, setPantryQualityMode] = useState<PantryQualityMode>('normal_only');
  const [pantryAppliance, setPantryAppliance] = useState<CookingApplianceId | 'all'>('all');
  const [pantrySort, setPantrySort] = useState<RecipeSortMode>('stamina_desc');
  const [pantryExactOnly, setPantryExactOnly] = useState(false);
  const [showAllAlmostReady, setShowAllAlmostReady] = useState(false);

  // Tab 3: 图鉴收集进度状态
  const [owned, setOwned] = useState<Set<string>>(() => loadOwnedRecipes());
  const [collectionCategory, setCollectionCategory] = useState<DishCategoryId | 'all'>('all');
  const [collectionUnownedOnly, setCollectionUnownedOnly] = useState(false);

  // 用户自定义槽位材料（config/cuisine-custom.json，全 Tab 共享）
  // 应用启动后由常驻的模态预热一次，卡片渲染时同步取 store，不再异步读盘
  const cuisineCustom = useCuisineCustomStore((state) => state.data);
  const selectCuisineMaterial = useCuisineCustomStore((state) => state.selectMaterial);

  useEffect(() => {
    void useCuisineCustomStore.getState().initialize();
  }, []);

  const saveFailed = useSaveWorkbenchProgress(OWNED_STORAGE_KEY, owned, open, undefined, {
    load: loadOwnedRecipes,
    apply: setOwned,
  });

  const [showResetAllConfirm, setShowResetAllConfirm] = useState(false);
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
    setDetailId(initialRecipeId ?? null);
    if (initialRecipeId) setTab('catalog');
  }, [open, isPage, jumpSeq, initialRecipeId]);

  useModalFocusTrap({
    active: open && !isPage,
    containerRef: dialog,
    onEscape: detailRecipe ? () => setDetailId(null) : navigationBack ?? onClose,
  });

  const customDishIds = useMemo(
    () =>
      new Set(
        Object.entries(cuisineCustom.dishes)
          .filter(([, slots]) => slots && Object.keys(slots).length > 0)
          .map(([id]) => id),
      ),
    [cuisineCustom.dishes],
  );

  const resetDishCustomSlots = (recipeId: string) => {
    const slots = cuisineCustom.dishes[recipeId];
    if (!slots) return;
    for (const slotKey of Object.keys(slots)) {
      selectCuisineMaterial(recipeId, Number(slotKey), null);
    }
  };

  const resetAllCustomSlots = () => {
    for (const [recipeId, slots] of Object.entries(cuisineCustom.dishes)) {
      if (!slots) continue;
      for (const slotKey of Object.keys(slots)) {
        selectCuisineMaterial(recipeId, Number(slotKey), null);
      }
    }
    setCustomOnly(false);
  };

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of CUISINE_RECIPES) {
      counts[r.category] = (counts[r.category] ?? 0) + 1;
    }
    return counts;
  }, []);

  const filteredRecipes = useMemo(() => {
    const base = filterRecipes({
      query,
      appliance,
      category,
      buffFamily,
      quality,
      zeroRareOnly,
      sortBy,
      slotSelections: cuisineCustom.dishes,
    });
    return base.filter(
      (recipe) =>
        (!unownedOnly || !owned.has(recipe.id)) &&
        (!customOnly || customDishIds.has(recipe.id)) &&
        (!itemId || recipeUsesItem(recipe, itemId)),
    );
  }, [
    query,
    appliance,
    category,
    buffFamily,
    quality,
    zeroRareOnly,
    unownedOnly,
    customOnly,
    customDishIds,
    sortBy,
    owned,
    itemId,
    cuisineCustom.dishes,
  ]);

  const hasActiveCatalogFilter =
    Boolean(itemId) ||
    query.trim().length > 0 ||
    appliance !== 'all' ||
    category !== 'all' ||
    buffFamily !== 'all' ||
    quality !== 'all' ||
    zeroRareOnly ||
    unownedOnly ||
    customOnly ||
    sortBy !== 'default';

  const resetCatalogFilters = () => {
    setQuery('');
    setItemId(null);
    setAppliance('all');
    setCategory('all');
    setCustomOnly(false);
    setBuffFamily('all');
    setQuality('all');
    setZeroRareOnly(false);
    setUnownedOnly(false);
    setSortBy('default');
  };

  const selectedBuffDef = useMemo(
    () => (buffFamily === 'all' ? null : BUFF_FAMILIES.find((b) => b.id === buffFamily) ?? null),
    [buffFamily],
  );

  const rawPantryResult = useMemo(
    () =>
      findCraftableRecipes(
        selectedPantry,
        pantryQualityMode,
        pantrySort,
        pantryAppliance,
        cuisineCustom.dishes,
      ),
    [selectedPantry, pantryQualityMode, pantrySort, pantryAppliance, cuisineCustom.dishes],
  );

  const concreteSelectedPantry = useMemo(() => {
    const categoryIds = new Set(PANTRY_OPTIONS.filter((o) => o.isCategory).map((o) => o.id));
    return new Set([...selectedPantry].filter((id) => !categoryIds.has(id)));
  }, [selectedPantry]);

  const pantryResult = useMemo(() => {
    if (concreteSelectedPantry.size === 0) return rawPantryResult;
    const hasExplicitMatch = (recipe: CuisineRecipe) =>
      recipe.ingredients.some((slot) => !slot.isCategory && slot.accepts.some((id) => concreteSelectedPantry.has(id)));
    const process = <T extends { recipe?: CuisineRecipe } | CuisineRecipe>(
      list: readonly T[],
      getRecipe: (item: T) => CuisineRecipe,
    ) => {
      const filtered = pantryExactOnly ? list.filter((it) => hasExplicitMatch(getRecipe(it))) : list;
      return [...filtered].sort(
        (a, b) => Number(hasExplicitMatch(getRecipe(b))) - Number(hasExplicitMatch(getRecipe(a))),
      );
    };
    return {
      craftable: process(rawPantryResult.craftable, (r) => r),
      almostReady: process(rawPantryResult.almostReady, (entry) => entry.recipe),
    };
  }, [rawPantryResult, concreteSelectedPantry, pantryExactOnly]);

  const togglePantryItem = (id: IngredientId) => {
    setSelectedPantry((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const applyPantryPreset = (presetId: string) => {
    const preset = QUICK_PANTRY_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setSelectedPantry(new Set(preset.ingredients));
    setPantryQualityMode(preset.qualityMode);
    setShowAllAlmostReady(false);
  };

  const toggleOwned = (id: string) => {
    setOwned((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const setCategoryOwnedAll = (catId: DishCategoryId, selectAll: boolean) => {
    const ids = CUISINE_RECIPES.filter((r) => r.category === catId).map((r) => r.id);
    setOwned((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (selectAll) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const markZeroRareOwned = () => {
    setOwned((prev) => {
      const next = new Set(prev);
      for (const recipe of CUISINE_RECIPES) {
        if (isZeroRareRecipe(recipe)) next.add(recipe.id);
      }
      return next;
    });
  };

  const totalRecipes = CUISINE_RECIPES.length;
  const ownedPercent = Math.round((owned.size / Math.max(1, totalRecipes)) * 100);

  const applianceStats = useMemo(
    () =>
      COOKING_APPLIANCES.map((app) => {
        const list = CUISINE_RECIPES.filter((r) => r.appliance === app.id);
        const count = list.filter((r) => owned.has(r.id)).length;
        return {
          ...app,
          owned: count,
          total: list.length,
          percent: Math.round((count / Math.max(1, list.length)) * 100),
        };
      }),
    [owned],
  );

  const collectionCategories = useMemo(
    () =>
      collectionCategory === 'all'
        ? DISH_CATEGORIES
        : DISH_CATEGORIES.filter((c) => c.id === collectionCategory),
    [collectionCategory],
  );

  const visibleAlmostReady = showAllAlmostReady
    ? pantryResult.almostReady
    : pantryResult.almostReady.slice(0, 8);

  if (!open) return null;

  const cookingTabs = [
    { id: 'catalog', label: t('cookingWorkbench.tabCatalog'), icon: BookOpen },
    {
      id: 'pantry',
      label: t('cookingWorkbench.tabPantry'),
      badge: selectedPantry.size > 0 ? `${selectedPantry.size}` : undefined,
      icon: UtensilsCrossed,
    },
    {
      id: 'collection',
      label: t('cookingWorkbench.tabCollection'),
      badge: `${owned.size}/${totalRecipes}`,
      icon: Sparkles,
    },
  ] as const;

  const workbenchContent = (
    <>
      {saveFailed && (
        <p role="alert" className="shrink-0 border-b border-warning/30 bg-warning/10 px-6 py-2 text-sm text-text-primary">
          {t('common.workbenchSaveFailed')}
        </p>
      )}
      {isPage ? (
        <>
          <header className="mp-page-header">
            <div className="mp-page-header-left">
              <MobileNavTrigger />
              {backBanner && <span className="hidden md:inline-flex shrink-0">{backBanner}</span>}
              <div role="tablist" aria-label={t('cookingWorkbench.title')} className="mp-rail min-w-0">
                <div className="mp-rail-scroll">
                  {cookingTabs.map((item) => {
                    const active = tab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          setDetailId(null);
                          setTab(item.id);
                        }}
                        className={clsx('mp-rail-tab', active && 'is-active')}
                      >
                        <span>{item.label}</span>
                        {item.id === 'pantry' && selectedPantry.size > 0 && (
                          <span className="ml-1 text-xs tabular-nums opacity-75">
                            ({selectedPantry.size})
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
            <div className="mp-page-header-right">
              <HandbookProgressPill
                label={t('handbook.recipeCollectionPill', '食谱收集')}
                current={owned.size}
                total={totalRecipes}
              />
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
              <ChefHat className="h-6 w-6" />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-bold tracking-tight text-text-primary">
                {t('cookingWorkbench.title')}
              </h2>
              <p className="mt-0.5 text-xs text-text-secondary truncate">
                {t('cookingWorkbench.subtitle', { count: totalRecipes })}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <div className="flex items-center gap-1 rounded-xl border border-border/80 bg-bg-tertiary/70 p-1">
              {cookingTabs.map((item) => {
                const Icon = item.icon;
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => { setDetailId(null); setTab(item.id); }}
                    className={clsx(
                      'inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-all',
                      active
                        ? clsx(handbookSelected, 'shadow-xs')
                        : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                    )}
                  >
                    <Icon className="h-4 w-4" />
                    <span>{item.label}</span>
                    {'badge' in item && item.badge && (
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
              aria-label={t('cookingWorkbench.closeAria')}
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
      )}

      {/* 主体滚动区 */}
      <div className="flex-1 min-h-0 flex flex-col overflow-y-auto px-3 py-3 md:px-6 md:py-5 space-y-4 md:space-y-5">
        {!isPage && detailRecipe ? <div key={detailRecipe.id}>
          <HandbookBack onBack={() => setDetailId(null)} />
          <CookingHandbookDetail recipe={detailRecipe} owned={owned} buff={<BuffBadge recipe={detailRecipe} />}
            slotSelections={cuisineCustom.dishes[detailRecipe.id]}
            onSelectSlot={(slotIndex, materialId) => selectCuisineMaterial(detailRecipe.id, slotIndex, materialId)}
            onResetSlots={() => resetDishCustomSlots(detailRecipe.id)}
            onToggleOwned={() => toggleOwned(detailRecipe.id)} onRecipe={setDetailId} onNeighbor={onJumpToNeighbor}
            onIngredient={(id) => {
              resetCatalogFilters();
              setItemId(id);
              setTab('catalog');
              setDetailId(null);
            }} />
        </div> : <>

        {/* ── Tab 1: 食谱与 Buff 速查 ── */}
        {tab === 'catalog' && (
          <div className="flex-1 flex flex-col gap-3">
              {/* 筛选条件卡片（匹配第八章 plan-cook-01-catalog.html 四行紧凑布局 + 右上视图切换） */}
              <div className="mp-card p-3 space-y-2">
                {/* Row 1: 搜索框 + 排序分段 + 快捷筛选 + 右侧视图切换 */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-2 w-full md:w-auto md:flex-1 md:min-w-[176px] md:max-w-[260px]">
                    <div className="relative flex items-center h-8 flex-1 min-w-0 rounded-[8px] border border-border bg-bg-elevated px-2.5 gap-2 focus-within:border-accent transition-colors">
                      <Search className="h-3.5 w-3.5 text-text-muted shrink-0 pointer-events-none" />
                      <input
                        type="text"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={t('cookingWorkbench.searchPlaceholder')}
                        className="w-full min-w-0 bg-transparent text-[13px] text-text-primary placeholder:text-text-secondary placeholder:opacity-100 focus:outline-none"
                      />
                      {query && (
                        <button
                          type="button"
                          onClick={() => setQuery('')}
                          className="rounded p-0.5 text-text-muted hover:text-text-primary shrink-0"
                          aria-label={t('cookingWorkbench.clearSearch')}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <div className="md:hidden shrink-0">
                      <HandbookLayoutToggle value={layout} onChange={setLayout} />
                    </div>
                  </div>

                  <div
                    className="mp-segmented w-full md:w-auto max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                    role="group"
                    aria-label={t('cookingWorkbench.sortDefault')}
                  >
                    {(
                      [
                        { id: 'default', label: t('cookingWorkbench.sortDefault') },
                        { id: 'stamina_desc', label: t('cookingWorkbench.sortStamina') },
                        { id: 'efficiency_desc', label: t('cookingWorkbench.sortEfficiency') },
                        { id: 'price_desc', label: t('cookingWorkbench.sortPrice') },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setSortBy(opt.id)}
                        className={clsx(
                          'mp-segmented-item flex-1 md:flex-none !px-1.5 md:!px-2.5',
                          sortBy === opt.id ? 'is-active text-text-primary' : 'text-text-secondary',
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={() => setZeroRareOnly((v) => !v)}
                    className={clsx('mp-dex-chip', zeroRareOnly && 'active')}
                    title={t('cookingWorkbench.zeroRareTooltip')}
                  >
                    {t('cookingWorkbench.zeroRareOnly')}
                  </button>

                  <button
                    type="button"
                    onClick={() => setUnownedOnly((v) => !v)}
                    className={clsx('mp-dex-chip', unownedOnly && 'active')}
                    title={t('cookingWorkbench.unownedOnlyTooltip')}
                  >
                    {t('cookingWorkbench.unownedOnly')}
                  </button>

                  {customDishIds.size > 0 && (
                    <button
                      type="button"
                      aria-pressed={customOnly}
                      onClick={() => setCustomOnly((prev) => !prev)}
                      className={clsx('mp-dex-chip', customOnly && 'active')}
                    >
                      仅看已自定义 ({customDishIds.size})
                    </button>
                  )}

                  {hasActiveCatalogFilter && (
                    <button
                      type="button"
                      onClick={resetCatalogFilters}
                      className="mp-btn mp-btn-sm mp-btn-ghost"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>{t('cookingWorkbench.reset')}</span>
                    </button>
                  )}

                  <div
                    className={clsx(
                      'items-center gap-2 shrink-0 md:ml-auto',
                      customDishIds.size > 0 ? 'flex' : 'hidden md:flex',
                    )}
                  >
                    {customDishIds.size > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowResetAllConfirm(true)}
                        className="mp-btn mp-btn-sm mp-btn-ghost"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>重置全部自定义 ({customDishIds.size})</span>
                      </button>
                    )}
                    <div className="hidden md:block">
                      <HandbookLayoutToggle value={layout} onChange={setLayout} />
                    </div>
                  </div>
                </div>

                {/* Row 2: 分类筛选 */}
                <div className="flex flex-wrap items-center gap-1 border-t border-border pt-2 text-xs">
                  <span className="font-semibold text-text-secondary mr-1">
                    {t('cookingWorkbench.category')}
                  </span>
                  <button
                    type="button"
                    onClick={() => setCategory('all')}
                    className={clsx('mp-dex-chip sm', category === 'all' && 'active')}
                  >
                    <span>{t('cookingWorkbench.all')}</span>
                    <span className="opacity-75 tabular-nums">{totalRecipes}</span>
                  </button>
                  {DISH_CATEGORIES.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setCategory(cat.id)}
                      title={getCategoryHint(cat.id)}
                      className={clsx('mp-dex-chip sm', category === cat.id && 'active')}
                    >
                      <span>{getCategoryLabel(cat.id)}</span>
                      <span className="opacity-75 tabular-nums">
                        {categoryCounts[cat.id] ?? 0}
                      </span>
                    </button>
                  ))}
                </div>

                {/* Row 3: 厨具 + 品质 */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border pt-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-semibold text-text-muted mr-1">
                      {t('cookingWorkbench.appliance')}
                    </span>
                    <button
                      type="button"
                      onClick={() => setAppliance('all')}
                      className={clsx('mp-dex-chip sm', appliance === 'all' && 'active')}
                    >
                      {t('cookingWorkbench.all')}
                    </button>
                    {COOKING_APPLIANCES.map((app) => (
                      <button
                        key={app.id}
                        type="button"
                        onClick={() => setAppliance(app.id)}
                        className={clsx('mp-dex-chip sm', appliance === app.id && 'active')}
                      >
                        {getApplianceLabel(app.id)}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-semibold text-text-muted mr-1">
                      {t('cookingWorkbench.quality')}
                    </span>
                    <button
                      type="button"
                      onClick={() => setQuality('all')}
                      className={clsx('mp-dex-chip sm', quality === 'all' && 'active')}
                    >
                      {t('cookingWorkbench.all')}
                    </button>
                    {DISH_QUALITIES.map((q) => (
                      <button
                        key={q.id}
                        type="button"
                        onClick={() => setQuality(q.id)}
                        className={clsx('mp-dex-chip sm', quality === q.id && 'active')}
                      >
                        {getQualityLabel(q.id)}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Row 4: Buff 词条筛选 */}
                <div className="flex flex-wrap items-center gap-1 border-t border-border pt-2 text-xs">
                  <span className="font-semibold text-text-muted mr-1">
                    {t('cookingWorkbench.buff')}
                  </span>
                  <button
                    type="button"
                    onClick={() => setBuffFamily('all')}
                    className={clsx('mp-dex-chip sm', buffFamily === 'all' && 'active')}
                  >
                    {t('cookingWorkbench.allBuffs')}
                  </button>
                  {BUFF_FAMILIES.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => setBuffFamily(b.id)}
                      title={getBuffFamilySummary(b.id)}
                      className={clsx(
                        'mp-dex-chip sm',
                        buffFamily === b.id ? 'active text-text-primary' : 'text-text-secondary',
                      )}
                    >
                      {getBuffFamilyLabel(b.id)}
                    </button>
                  ))}
                </div>

                {selectedBuffDef && (
                  <p className="rounded-[8px] border border-accent/25 bg-[var(--mp-accent-soft)] px-3 py-1.5 text-xs text-text-secondary">
                    <span className="font-semibold text-text-primary">
                      {getBuffFamilyLabel(selectedBuffDef.id)}:{' '}
                    </span>
                    {getBuffFamilySummary(selectedBuffDef.id)}
                  </p>
                )}
              </div>

              {itemId && (
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => setItemId(null)} className="mp-dex-chip active">
                    <span>{cookingItems[itemId]?.name} ×</span>
                  </button>
                </div>
              )}

              {filteredRecipes.length > 0 ? (
                <div className={layout === 'grid' ? handbookGrid : 'grid grid-cols-1 gap-3 md:grid-cols-2'}>
                  {filteredRecipes.map((recipe) => {
                    const selections = cuisineCustom.dishes[recipe.id] ?? {};
                    const cost = getRecipeMaterialCost(recipe, selections);
                    const eff = getStaminaPerCoin(recipe, selections);
                    const isCustom = Object.keys(selections).length > 0;
                    const qualityTone =
                      recipe.quality === 'gold'
                        ? 'gold'
                        : recipe.quality === 'purple'
                          ? 'purple'
                          : 'neutral';
                    const hasBuff = recipe.buffFamily !== 'none';
                    const buffText = hasBuff
                      ? getRecipeBuffLabel(recipe)
                      : t('cookingWorkbench.pureStamina');

                    return layout === 'grid' ? (
                      <article key={recipe.id} className="mp-dex-card text-text-primary">
                        <div className="mp-dex-card-top">
                          <div className="mp-dex-thumb">
                            <HandbookItemIcon name={recipe.name} size={40} />
                          </div>
                          <div className="mp-dex-card-info">
                            <button
                              type="button"
                              onClick={() => setDetailId(recipe.id)}
                              className="mp-dex-card-title text-left after:absolute after:inset-0 after:rounded-[8px]"
                            >
                              {getRecipeName(recipe)}
                            </button>
                            <div className="mp-dex-card-meta">
                              <span className="inline-flex items-center gap-1 rounded-md border border-border-strong bg-bg-secondary px-1.5 py-0.5 text-[11px] font-semibold text-text-primary">
                                {getApplianceLabel(recipe.appliance)}
                              </span>
                              <span className={clsx('mp-pill', qualityTone)}>
                                {getQualityLabel(recipe.quality)}
                              </span>
                              <span className="text-[11px] text-text-muted">{getCategoryLabel(recipe.category)}</span>
                            </div>
                          </div>
                          <div className="relative z-10">
                            <HandbookMark
                              checked={owned.has(recipe.id)}
                              label={t('cookingWorkbench.markOwnedAria', { name: getRecipeName(recipe) })}
                              onToggle={() => toggleOwned(recipe.id)}
                            />
                          </div>
                        </div>

                        {/* 一级主信息：核心 Buff 高亮胶囊 + 体力/性价比 */}
                        <div className="flex items-center justify-between gap-1.5 flex-wrap">
                          <div className="flex items-center gap-1 min-w-0 flex-wrap">
                            <span className={clsx('mp-pill font-semibold', hasBuff ? 'accent' : 'neutral text-text-secondary')}>
                              {buffText}
                            </span>
                            {isCustom && <span className="mp-pill accent">{t('cookingWorkbench.customizedBadge')}</span>}
                          </div>
                          <span className="text-xs font-bold text-text-primary tabular-nums shrink-0">
                            {recipe.stamina !== null
                              ? t('cookingWorkbench.staminaTooltip', { stamina: recipe.stamina })
                              : t('cookingWorkbench.staminaTbd')}
                          </span>
                        </div>

                        {/* 二级核心信息：直接展示所需食材与品质底色，无需点进详情 */}
                        {recipe.ingredients.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            {recipe.ingredients.map((slot, idx) => (
                              <span
                                key={`${recipe.id}-gslot-${idx}`}
                                className={clsx(
                                  'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-tight',
                                  slot.quality === 'gold'
                                    ? 'mp-ing-chip-gold'
                                    : slot.quality === 'purple'
                                      ? 'mp-ing-chip-purple'
                                      : 'border border-border bg-bg-secondary text-text-secondary',
                                )}
                              >
                                <span>{getSlotLabel(slot)}</span>
                                {slot.quality === 'gold' && <span className="text-[10px] font-bold">{t('cookingWorkbench.goldShort')}</span>}
                                {slot.quality === 'purple' && <span className="text-[10px] font-bold">{t('cookingWorkbench.purpleShort')}</span>}
                              </span>
                            ))}
                          </div>
                        )}

                        {/* 三级降噪辅助信息：性价比与材料价 */}
                        <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/50 text-[11px] text-text-muted tabular-nums">
                          <span>
                            {cost !== null ? t('cookingWorkbench.ingredientCost', { price: formatMaterialCost(cost) }) : ''}
                          </span>
                          {eff !== null && (
                            <strong className="font-semibold text-accent">
                              {t('cookingWorkbench.staminaPerCoin', { ratio: formatStaminaPerCoin(eff) })}
                            </strong>
                          )}
                        </div>
                      </article>
                    ) : (
                      <RecipeCard
                        key={recipe.id}
                        recipe={recipe}
                        isOwned={owned.has(recipe.id)}
                        onToggleOwned={toggleOwned}
                        onOpen={() => setDetailId(recipe.id)}
                        slotSelections={selections}
                        onSlotSelect={(slotIndex, materialId) =>
                          selectCuisineMaterial(recipe.id, slotIndex, materialId)
                        }
                      />
                    );
                  })}
                </div>
              ) : (
                <div className="flex-1 min-h-[220px] flex flex-col items-center justify-center gap-3 rounded-[8px] border border-dashed border-border bg-bg-elevated p-8 text-center">
                  <p className="text-sm font-medium text-text-secondary">
                    {t('cookingWorkbench.noMatch')}
                  </p>
                  <button
                    type="button"
                    onClick={resetCatalogFilters}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-accent bg-accent/15 px-3.5 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent/25 transition-colors"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t('cookingWorkbench.clearFilters')}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ── Tab 2: 手头食材反查（宽屏左选食材、右实时看结果） ── */}
          {tab === 'pantry' && (
            <div className="space-y-4">
              {/* 顶部控制条：标题 + 快捷预设 + 品质/厨具/排序 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-base font-bold text-text-primary">
                      {t('cookingWorkbench.pantryTitle')}
                    </h3>
                    <p className="mt-0.5 text-xs text-text-secondary">
                      {t('cookingWorkbench.pantryDesc')}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedPantry(new Set())}
                    disabled={selectedPantry.size === 0}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40 transition-colors"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t('cookingWorkbench.clearSelected', { count: selectedPantry.size })}
                  </button>
                </div>

                {/* 一键场景预设 */}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('cookingWorkbench.quickPresets')}
                  </span>
                  {QUICK_PANTRY_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => applyPantryPreset(preset.id)}
                      title={getPantryPresetDescription(preset)}
                      className="rounded-lg border border-accent/35 bg-accent/10 px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent/20 transition-colors"
                    >
                      {getPantryPresetLabel(preset)}
                    </button>
                  ))}
                </div>

                {/* 品质模式 + 厨具 + 排序 */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-text-secondary mr-1">
                      {t('cookingWorkbench.ingredientQuality')}
                    </span>
                    {(
                      [
                        { id: 'normal_only', label: t('cookingWorkbench.qualityNormalOnly') },
                        { id: 'up_to_purple', label: t('cookingWorkbench.qualityUpToPurple') },
                        { id: 'ignore', label: t('cookingWorkbench.qualityIgnore') },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setPantryQualityMode(m.id)}
                        className={clsx(
                          'rounded-lg px-2.5 py-1 text-xs font-medium border transition-colors',
                          pantryQualityMode === m.id
                            ? clsx(handbookSelected, 'font-semibold')
                            : 'bg-bg-secondary text-text-secondary border-border/60 hover:bg-bg-hover hover:text-text-primary',
                        )}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setPantryAppliance('all')}
                        className={clsx(
                          'rounded-lg px-2 py-1 text-xs font-medium border transition-colors',
                          pantryAppliance === 'all'
                            ? clsx(handbookSelected, 'font-semibold')
                            : 'bg-bg-secondary text-text-secondary border-border/60 hover:bg-bg-hover',
                        )}
                      >
                        {t('cookingWorkbench.allAppliances')}
                      </button>
                      {COOKING_APPLIANCES.filter((app) => app.id !== 'any').map((app) => (
                        <button
                          key={app.id}
                          type="button"
                          onClick={() => setPantryAppliance(app.id)}
                          className={clsx(
                            'rounded-lg px-2 py-1 text-xs font-medium border transition-colors',
                            pantryAppliance === app.id
                              ? clsx(handbookSelected, 'font-semibold')
                              : 'bg-bg-secondary text-text-secondary border-border/60 hover:bg-bg-hover',
                          )}
                        >
                          {getApplianceLabel(app.id)}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-1 rounded-lg border border-border/70 bg-bg-secondary p-0.5">
                      {(
                        [
                          { id: 'stamina_desc', label: t('cookingWorkbench.sortStaminaFirst') },
                          { id: 'efficiency_desc', label: t('cookingWorkbench.sortEfficiencyFirst') },
                          { id: 'price_desc', label: t('cookingWorkbench.sortPriceFirst') },
                        ] as const
                      ).map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => setPantrySort(s.id)}
                          className={clsx(
                            'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                            pantrySort === s.id
                              ? clsx(handbookSelected, 'font-semibold')
                              : 'text-text-secondary hover:text-text-primary',
                          )}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* 左右双栏：左侧选食材（宽屏吸附），右侧实时呈现匹配料理 */}
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 items-start">
                {/* 左侧：食材分组勾选 */}
                <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3 lg:col-span-5 lg:sticky lg:top-0 lg:max-h-[calc(90vh-220px)] lg:overflow-y-auto">
                  {PANTRY_GROUPS.map((group) => {
                    const opts = PANTRY_OPTIONS.filter((o) => o.group === group.id);
                    return (
                      <div key={group.id} className="space-y-1.5">
                        <div className="text-xs font-semibold text-text-secondary">
                          {getPantryGroupLabel(group.id)}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {opts.map((opt) => {
                            const active = selectedPantry.has(opt.id);
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => togglePantryItem(opt.id)}
                                className={clsx(
                                  'inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors',
                                  active
                                    ? clsx(handbookSelected, 'font-semibold')
                                    : opt.isCategory
                                      ? 'border-dashed border-border bg-bg-secondary text-text-primary hover:border-accent/45 hover:bg-bg-hover'
                                      : 'border-border/70 bg-bg-secondary text-text-secondary hover:border-accent/45 hover:bg-bg-hover hover:text-text-primary',
                                )}
                              >
                                {active && <Check className="h-3 w-3 shrink-0" />}
                                <span>{getPantryOptionLabel(opt)}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* 右侧：实时结果区 */}
                <div className="space-y-4 lg:col-span-7">
                  {/* 立即可做结果 */}
                  <div className="rounded-2xl border border-accent/35 bg-accent/8 p-4 space-y-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <UtensilsCrossed className="h-4.5 w-4.5 text-accent" />
                        <h3 className="text-base font-bold text-text-primary">
                          {t('cookingWorkbench.craftableTitle', {
                            count: pantryResult.craftable.length,
                          })}
                        </h3>
                      </div>
                      <div className="flex flex-wrap items-center gap-2.5">
                        {concreteSelectedPantry.size > 0 && (
                          <label className="inline-flex items-center gap-1.5 rounded-lg border border-border-strong bg-bg-elevated px-2.5 py-1 text-xs font-medium text-text-primary cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={pantryExactOnly}
                              onChange={(e) => setPantryExactOnly(e.target.checked)}
                              className="accent-accent h-3.5 w-3.5"
                            />
                            <span>{t('cookingWorkbench.pantryExactOnly')}</span>
                          </label>
                        )}
                        {pantryQualityMode === 'normal_only' && pantryResult.craftable.length > 0 && (
                          <span className="text-xs text-text-secondary">
                            {t('cookingWorkbench.normalSupplyNote')}
                          </span>
                        )}
                      </div>
                    </div>

                    {selectedPantry.size === 0 ? (
                      <p className="text-sm text-text-secondary">
                        {t('cookingWorkbench.pantryEmptyPrompt')}
                      </p>
                    ) : pantryResult.craftable.length > 0 ? (
                      <div className="grid grid-cols-1 gap-3">
                        {pantryResult.craftable.map((recipe) => (
                          <RecipeCard
                            key={recipe.id}
                            recipe={recipe}
                            isOwned={owned.has(recipe.id)}
                            onToggleOwned={toggleOwned}
                            onOpen={() => setDetailId(recipe.id)}
                            slotSelections={cuisineCustom.dishes[recipe.id] ?? {}}
                            onSlotSelect={(slotIndex, materialId) =>
                              selectCuisineMaterial(recipe.id, slotIndex, materialId)
                            }
                          />
                        ))}
                      </div>
                    ) : (
                      <p className="text-sm text-text-secondary">
                        {t('cookingWorkbench.pantryNoMatch')}
                      </p>
                    )}
                  </div>

                  {/* 只差 1 种食材即可制作 */}
                  {selectedPantry.size > 0 && pantryResult.almostReady.length > 0 && (
                    <div className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h3 className="text-base font-bold text-text-primary">
                            {t('cookingWorkbench.almostReadyTitle', {
                              count: pantryResult.almostReady.length,
                            })}
                          </h3>
                          <p className="mt-0.5 text-xs text-text-secondary">
                            {t('cookingWorkbench.almostReadyDesc')}
                          </p>
                        </div>
                        {pantryResult.almostReady.length > 8 && (
                          <button
                            type="button"
                            onClick={() => setShowAllAlmostReady((v) => !v)}
                            className="text-xs font-semibold text-text-primary hover:underline"
                          >
                            {showAllAlmostReady
                              ? t('cookingWorkbench.collapsePartial')
                              : t('cookingWorkbench.expandAllCount', {
                                  count: pantryResult.almostReady.length,
                                })}
                          </button>
                        )}
                      </div>

                      <div className="grid grid-cols-1 gap-3">
                        {visibleAlmostReady.map(({ recipe, missingSlots }) => (
                          <RecipeCard
                            key={recipe.id}
                            recipe={recipe}
                            isOwned={owned.has(recipe.id)}
                            onToggleOwned={toggleOwned}
                            onOpen={() => setDetailId(recipe.id)}
                            missingSlots={missingSlots}
                            slotSelections={cuisineCustom.dishes[recipe.id] ?? {}}
                            onSlotSelect={(slotIndex, materialId) =>
                              selectCuisineMaterial(recipe.id, slotIndex, materialId)
                            }
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 3: 图鉴收集进度 ── */}
          {tab === 'collection' && (
            <div className="space-y-5">
              {/* 总进度横幅 */}
              <div className="rounded-2xl border border-border bg-bg-primary p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-base font-bold text-text-primary">
                      {t('cookingWorkbench.collectionTitle')}
                    </h3>
                    <p className="mt-0.5 text-xs text-text-secondary">
                      {t('cookingWorkbench.collectionDesc')}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-lg font-bold text-text-primary tabular-nums">
                      {owned.size} / {totalRecipes}
                      <span className="ml-1.5 text-sm font-semibold text-text-secondary">
                        ({ownedPercent}%)
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={markZeroRareOwned}
                      className="rounded-lg border border-accent/35 bg-accent/10 px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-accent/20 transition-colors"
                    >
                      {t('cookingWorkbench.selectZeroRare')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setOwned(new Set())}
                      disabled={owned.size === 0}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40 transition-colors"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t('cookingWorkbench.clearProgress')}
                    </button>
                  </div>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-300"
                    style={{ width: `${ownedPercent}%` }}
                  />
                </div>

                {/* 按厨具汇总 */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 pt-1">
                  {applianceStats.map((stat) => (
                    <div
                      key={stat.id}
                      className="rounded-xl border border-border/70 bg-bg-secondary/70 p-3 space-y-2"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-text-primary">
                          {getApplianceLabel(stat.id)}
                        </span>
                        <span className="tabular-nums text-text-secondary">
                          {stat.owned} / {stat.total} ({stat.percent}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                        <div
                          className={clsx(
                            'h-full rounded-full transition-all duration-200',
                            stat.owned === stat.total ? 'bg-success' : 'bg-accent',
                          )}
                          style={{ width: `${stat.percent}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 分类筛选 + 仅看未收集 */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCollectionCategory('all')}
                    className={clsx(
                      'rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors border',
                      collectionCategory === 'all'
                        ? clsx(handbookSelected, 'font-semibold')
                        : 'bg-bg-primary text-text-secondary border-border hover:bg-bg-hover hover:text-text-primary',
                    )}
                  >
                    {t('cookingWorkbench.allCategories')}
                  </button>
                  {DISH_CATEGORIES.map((cat) => (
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
                      {getCategoryLabel(cat.id)}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => setCollectionUnownedOnly((v) => !v)}
                  className={clsx(
                    'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                    collectionUnownedOnly
                      ? clsx(handbookSelected, 'font-semibold')
                      : 'border-border bg-bg-primary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                  )}
                >
                  {t('cookingWorkbench.unownedOnly')}
                </button>
              </div>

              {/* 分组勾选表 */}
              <div className="space-y-4">
                {collectionCategories.map((cat) => {
                  const list = CUISINE_RECIPES.filter((r) => r.category === cat.id);
                  const catOwned = list.filter((r) => owned.has(r.id)).length;
                  const allOwned = catOwned === list.length;
                  const pct = Math.round((catOwned / Math.max(1, list.length)) * 100);
                  const visibleList = collectionUnownedOnly
                    ? list.filter((r) => !owned.has(r.id))
                    : list;

                  return (
                    <div
                      key={cat.id}
                      className="rounded-2xl border border-border bg-bg-primary p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2.5">
                          <span className="text-base font-semibold text-text-primary">
                            {getCategoryLabel(cat.id)}
                          </span>
                          <span
                            className={clsx(
                              'rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums',
                              allOwned
                                ? 'bg-success/15 text-text-primary'
                                : 'bg-bg-tertiary text-text-secondary',
                            )}
                          >
                            {catOwned} / {list.length}
                          </span>
                          <span className="text-xs text-text-secondary hidden sm:inline">
                            {getCategoryHint(cat.id)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setCategoryOwnedAll(cat.id, !allOwned)}
                          className="text-xs font-semibold text-text-primary hover:underline"
                        >
                          {allOwned
                            ? t('cookingWorkbench.unselectAll')
                            : t('cookingWorkbench.selectAllCategory')}
                        </button>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-tertiary">
                        <div
                          className={clsx(
                            'h-full rounded-full transition-all duration-200',
                            allOwned ? 'bg-success' : 'bg-accent',
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      {visibleList.length > 0 ? (
                        <div className="flex flex-wrap gap-2">
                          {visibleList.map((recipe) => {
                            const checked = owned.has(recipe.id);
                            const displayNote = getRecipeNote(recipe);
                            return (
                              <button
                                key={recipe.id}
                                type="button"
                                onClick={() => toggleOwned(recipe.id)}
                                title={`${getApplianceLabel(recipe.appliance)} · ${
                                  recipe.stamina !== null
                                    ? t('cookingWorkbench.staminaTooltip', {
                                        stamina: recipe.stamina,
                                      })
                                    : t('cookingWorkbench.staminaTbd')
                                } · ${
                                  recipe.ingredients.length > 0
                                    ? recipe.ingredients.map((s) => getSlotLabel(s)).join(' + ')
                                    : t('cookingWorkbench.noFixedIngredients')
                                }${displayNote ? ` (${displayNote})` : ''}`}
                                className={clsx(
                                  'inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-all',
                                  checked
                                    ? 'border-success/55 bg-success/12 text-text-primary font-semibold'
                                    : 'border-border bg-bg-secondary text-text-secondary hover:border-accent/40 hover:text-text-primary',
                                )}
                              >
                                <span
                                  className={clsx(
                                    'h-2 w-2 rounded-full shrink-0',
                                    recipe.quality === 'gold' && 'bg-amber-400',
                                    recipe.quality === 'purple' && 'bg-purple-400',
                                    recipe.quality === 'normal' && 'bg-emerald-400',
                                  )}
                                />
                                <span>{getRecipeName(recipe)}</span>
                                <span className="text-xs text-text-secondary">
                                  {getApplianceLabel(recipe.appliance)}
                                </span>
                                {checked && <Check className="h-3.5 w-3.5 text-success shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="text-xs text-text-primary font-medium">
                          {t('cookingWorkbench.categoryCompleted')}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          </>}
      </div>
      {isPage && detailRecipe && (
        <DialogFrame
          open
          onClose={() => setDetailId(null)}
          title={getRecipeName(detailRecipe)}
          width={780}
          closeLabel={t('common.close')}
        >
          <CookingHandbookDetail
            key={detailRecipe.id}
            recipe={detailRecipe}
            owned={owned}
            buff={<BuffBadge recipe={detailRecipe} />}
            slotSelections={cuisineCustom.dishes[detailRecipe.id]}
            onSelectSlot={(slotIndex, materialId) =>
              selectCuisineMaterial(detailRecipe.id, slotIndex, materialId)
            }
            onResetSlots={() => resetDishCustomSlots(detailRecipe.id)}
            onToggleOwned={() => toggleOwned(detailRecipe.id)}
            onRecipe={setDetailId}
            onNeighbor={onJumpToNeighbor}
            onIngredient={(id) => {
              resetCatalogFilters();
              setItemId(id);
              setTab('catalog');
              setDetailId(null);
            }}
          />
        </DialogFrame>
      )}
      <ConfirmDialog
        open={showResetAllConfirm}
        title="重置全部自定义槽位"
        message={`确定要清除全部 ${customDishIds.size} 道菜品的自定义选材吗？清除后将恢复默认最低价口径（包含当前筛选范围外的菜品）。`}
        confirmText="确认重置"
        cancelText={t('common.cancel')}
        destructive
        onConfirm={() => {
          resetAllCustomSlots();
          setShowResetAllConfirm(false);
        }}
        onCancel={() => setShowResetAllConfirm(false)}
      />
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
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={t('cookingWorkbench.title')} tabIndex={-1} className="flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-2xl">
        {workbenchContent}
      </div>
    </div>,
    document.body,
  );
}
