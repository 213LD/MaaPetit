import { useMemo } from 'react';
import { Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import type { TFunction } from 'i18next';
import { GAME_ICONS } from '@/assets/gameIcons';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import {
  formatMaterialCost,
  formatStaminaPerCoin,
  getApplianceLabel,
  getCategoryLabel,
  getQualityLabel,
  getRecipeBuffLabel,
  getRecipeMaterialCost,
  getRecipeMaterialCostBreakdown,
  getRecipeName,
  getRecipeTagLabel,
  getSlotLabel,
  getStaminaPerCoin,
  type CookingApplianceId,
  type CuisineRecipe,
  type IngredientSlot,
} from '@/utils/cuisineRecipes';
import { cookingDetails } from '@/utils/handbookCooking';
import { handbookName } from '@/utils/handbook';
import { neighbors } from '@/utils/handbookNeighbors';
import { getMaterialCookingCost, type SlotSelections } from '@/utils/materialPrices';

const APPLIANCE_ICON_MAP: Partial<Record<CookingApplianceId, string>> = {
  pot: GAME_ICONS.appliancePot,
  oven: GAME_ICONS.applianceOven,
  juicer: GAME_ICONS.applianceJuicer,
};

const SPECIAL_NPC_NAMES: Readonly<Record<'zh-TW' | 'en' | 'ja' | 'ko' | 'vi', Readonly<Record<string, string>>>> = {
  'zh-TW': {
    纳蕾娜: '納蕾娜',
    莫白: '莫白',
    格连: '格連',
    艾莎莎尼: '艾莎莎尼',
  },
  en: {
    纳蕾娜: 'Nerina',
    莫白: 'Mobai',
    格连: 'Glenn',
    艾莎莎尼: 'Elsasani',
  },
  ja: {
    纳蕾娜: 'ネレイナ',
    莫白: 'モーバ',
    格连: 'グレン',
    艾莎莎尼: 'エササーニ',
  },
  ko: {
    纳蕾娜: '네리나',
    莫白: '모바이',
    格连: '글렌',
    艾莎莎尼: '엘샤샤니',
  },
  vi: {
    纳蕾娜: 'Nerina',
    莫白: 'Mobai',
    格连: 'Glenn',
    艾莎莎尼: 'Elsasani',
  },
};

function isTraditionalZhLocale(language: string): boolean {
  const lower = language.toLowerCase();
  return lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-hant');
}

function localizeNpcName(zhName: string, language: string): string {
  const neighbor = neighbors.find((n) => n.names['zh-CN'] === zhName);
  if (neighbor) return handbookName(neighbor.names, language);
  const lower = language.toLowerCase();
  if (isTraditionalZhLocale(language)) return SPECIAL_NPC_NAMES['zh-TW'][zhName] ?? zhName;
  if (lower.startsWith('zh')) return zhName;
  if (lower.startsWith('ja')) return SPECIAL_NPC_NAMES.ja[zhName] ?? zhName;
  if (lower.startsWith('ko')) return SPECIAL_NPC_NAMES.ko[zhName] ?? zhName;
  if (lower.startsWith('vi')) return SPECIAL_NPC_NAMES.vi[zhName] ?? zhName;
  return SPECIAL_NPC_NAMES.en[zhName] ?? zhName;
}

/**
 * 料理来源短标签（覆盖全库 150/165 道料理）：
 * 119 等级菜 Lv.N · 14 友邻秘制 友邻名（含 潮汐优格→纳蕾娜 兜底）· 8 奇迹 Lv.4+ ·
 * 3 生日 XX生日 · 5 任务 任务获得 · 1 节日 星礼节；自由烹饪/神秘/无记录秘制返回 null。
 */
export function getRecipeSourceShortTag(
  recipe: CuisineRecipe,
  language: string,
  t: TFunction,
): string | null {
  const detail = cookingDetails[recipe.name];
  if (detail?.unlockKind === 'level' && detail.level != null) {
    return `Lv.${detail.level}`;
  }
  if (recipe.category === 'miracle') {
    return 'Lv.4+';
  }
  if (detail?.unlockSource) {
    return localizeNpcName(detail.unlockSource, language);
  }
  const note = recipe.note.trim();
  if (!note) return null;

  const neighborMatch = /^通过(.+?)获得食谱/.exec(note);
  if (neighborMatch) {
    return localizeNpcName(neighborMatch[1], language);
  }
  const birthdayMatch = /^(.+?)生日赠礼获得$/.exec(note);
  if (birthdayMatch) {
    return t('cookingWorkbench.sourceBirthday', {
      name: localizeNpcName(birthdayMatch[1], language),
    });
  }
  if (note.includes('星礼节')) {
    return t('cookingWorkbench.sourceStarGiftDay');
  }
  if (note.startsWith('任务')) {
    return t('cookingWorkbench.sourceQuest');
  }
  return null;
}

export function getZeroSlotHint(recipe: CuisineRecipe, t: TFunction): string {
  if (recipe.category === 'miracle' && recipe.tags.length > 0) {
    return t('cookingWorkbench.miracleEmptyHint', {
      tag: getRecipeTagLabel(recipe.tags[0]),
    });
  }
  if (recipe.category === 'mysterious') {
    return t('cookingWorkbench.mysteriousEmptyHint');
  }
  return t('cookingWorkbench.noFixedIngredients');
}

/** 构建菜品材料价算价明细悬浮说明（Grid / List 与 Tab 2 RecipeCard 共用） */
export function buildRecipePriceTooltip(
  recipe: CuisineRecipe,
  slotSelections: SlotSelections,
  materialCost: number | null,
  t: TFunction,
): string | undefined {
  if (materialCost === null) return undefined;
  const breakdown = getRecipeMaterialCostBreakdown(recipe, slotSelections);
  if (breakdown.length === 0) return undefined;
  const detail = breakdown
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
}

function CookingApplianceCell({
  appliance,
  size = 'card',
  className,
}: {
  appliance: CookingApplianceId;
  size?: 'card' | 'list';
  className?: string;
}) {
  const { t } = useTranslation();
  const iconSrc = APPLIANCE_ICON_MAP[appliance];
  const label =
    appliance === 'any'
      ? t('cookingWorkbench.applianceAnyCard')
      : getApplianceLabel(appliance);

  const iconClass =
    size === 'card'
      ? appliance === 'oven'
        ? 'w-[28px] h-[28px] -mx-[2px] -translate-y-[1px]'
        : appliance === 'pot'
          ? 'w-[26px] h-[26px] -ml-[1px]'
          : 'w-[23px] h-[23px] -mx-[3px] translate-y-[0.5px]'
      : appliance === 'oven'
        ? 'w-[27px] h-[27px] -mx-[2px] -translate-y-[1px]'
        : appliance === 'pot'
          ? 'w-[25px] h-[25px] -ml-[1px]'
          : 'w-[22px] h-[22px] -mx-[3px] translate-y-[0.5px]';

  return (
    <span
      className={clsx(
        'inline-flex items-center justify-start gap-1 min-h-[24px] text-[12px] leading-4 whitespace-nowrap shrink-0',
        iconSrc ? 'font-semibold text-text-secondary' : 'font-medium text-text-muted',
        className,
      )}
    >
      {iconSrc && (
        <img
          src={iconSrc}
          alt=""
          aria-hidden="true"
          className={clsx('object-contain block shrink-0', iconClass)}
        />
      )}
      <span>{label}</span>
    </span>
  );
}

function StaticIngredientChips({
  recipe,
  onOpen,
}: {
  recipe: CuisineRecipe;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  if (recipe.ingredients.length === 0) {
    return (
      <span className="inline-flex items-center min-h-[24px] text-[11.5px] text-text-muted">
        {getZeroSlotHint(recipe, t)}
      </span>
    );
  }
  return (
    <>
      {recipe.ingredients.map((slot: IngredientSlot, idx: number) => {
        const slotText = getSlotLabel(slot);
        const isRare = slot.quality !== 'normal';
        const title = isRare
          ? t('cookingWorkbench.slotQualityTitle', {
              slot: slotText,
              quality: getQualityLabel(slot.quality),
            })
          : undefined;
        return (
          <span
            key={`${recipe.id}-slot-${idx}`}
            title={title}
            onClick={isRare ? onOpen : undefined}
            className={clsx(
              'mp-cook-ing-chip',
              isRare && 'relative z-10 cursor-pointer',
              slot.quality === 'gold' && 'is-gold',
              slot.quality === 'purple' && 'is-purple',
            )}
          >
            {slotText}
          </span>
        );
      })}
    </>
  );
}

function CatalogBuffBadge({ recipe }: { recipe: CuisineRecipe }) {
  const { t } = useTranslation();
  if (recipe.buffFamily === 'none') {
    return (
      <span className="inline-flex items-center h-[24px] px-2 rounded-[4px] bg-bg-panel text-[11.5px] font-medium leading-none text-text-secondary whitespace-nowrap">
        {t('cookingWorkbench.pureStamina')}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center h-[24px] px-2 rounded-[4px] bg-[var(--mp-accent-soft)] text-[var(--color-accent-hover)] dark:text-accent text-[11.5px] font-semibold leading-none whitespace-nowrap max-w-full truncate">
      {getRecipeBuffLabel(recipe)}
    </span>
  );
}

function StaminaReadout({
  stamina,
  className,
}: {
  stamina: number | null;
  className?: string;
}) {
  const { t } = useTranslation();
  if (stamina === null) {
    return (
      <span className={clsx('text-[11.5px] text-text-muted whitespace-nowrap', className)}>
        {t('cookingWorkbench.staminaTbd')}
      </span>
    );
  }
  return (
    <div className={clsx('inline-flex items-center gap-1 whitespace-nowrap tabular-nums', className)}>
      <span className="text-[12px] font-semibold leading-none text-text-secondary">
        {t('cookingWorkbench.staminaShort')}
      </span>
      <span className="inline-flex items-center text-[13.5px] font-bold leading-none text-text-primary tracking-[-0.02em]">
        <span className="text-[12px] font-bold leading-none mr-[0.5px] -translate-y-[0.5px]">+</span>
        <span>{stamina}</span>
      </span>
    </div>
  );
}

function OwnedCheckButton({
  isOwned,
  displayName,
  onToggle,
  corner = false,
}: {
  isOwned: boolean;
  displayName: string;
  onToggle: () => void;
  corner?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-pressed={isOwned}
      onClick={onToggle}
      title={isOwned ? t('cookingWorkbench.ownedTooltip') : t('cookingWorkbench.markOwnedTooltip')}
      aria-label={
        isOwned
          ? t('cookingWorkbench.unmarkOwnedAria', { name: displayName })
          : t('cookingWorkbench.markOwnedAria', { name: displayName })
      }
      className={clsx(
        'mp-cook-check',
        isOwned ? 'on' : 'off',
        corner ? 'absolute -top-[7px] -right-[7px] z-10' : 'relative z-10',
      )}
    >
      <Check size={14} strokeWidth={2.8} />
    </button>
  );
}

interface CatalogCardProps {
  recipe: CuisineRecipe;
  isOwned: boolean;
  isCustom: boolean;
  slotSelections: SlotSelections;
  onOpen: () => void;
  onToggleOwned: () => void;
}

/** Artideck 定稿网格卡 */
export function CookingCatalogGridCard({
  recipe,
  isOwned,
  isCustom,
  slotSelections,
  onOpen,
  onToggleOwned,
}: CatalogCardProps) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const displayName = getRecipeName(recipe);
  const cost = getRecipeMaterialCost(recipe, slotSelections);
  const eff = getStaminaPerCoin(recipe, slotSelections);
  const sourceTag = getRecipeSourceShortTag(recipe, language, t);
  const priceTooltip = useMemo(
    () => buildRecipePriceTooltip(recipe, slotSelections, cost, t),
    [recipe, slotSelections, cost, t],
  );

  return (
    <article
      data-cooking-card={recipe.id}
      className="relative [container-type:inline-size] w-full min-w-0 rounded-[10px] border border-border bg-bg-elevated py-[14px] px-[clamp(14px,5cqi,18px)] shadow-[var(--mp-card-shadow)] flex flex-col gap-3 transition-colors hover:border-border-strong text-text-primary"
    >
      <OwnedCheckButton
        isOwned={isOwned}
        displayName={displayName}
        onToggle={onToggleOwned}
        corner
      />

      {/* Header: 72×72 品质图框 + 固定 3 行头部 */}
      <div className="flex items-start gap-[clamp(16px,5.5cqi,20px)] min-w-0">
        <div
          className={clsx(
            'w-[72px] h-[72px] rounded-[10px] p-1 inline-flex items-center justify-center shrink-0 overflow-hidden',
            `mp-cook-thumb-${recipe.quality}`,
          )}
        >
          <HandbookItemIcon
            name={recipe.name}
            size={64}
            className="!bg-transparent !p-0 !rounded-none"
          />
        </div>

        <div className="flex-1 min-w-0 min-h-[72px] pt-[1px] flex flex-col gap-[5px]">
          <button
            type="button"
            onClick={onOpen}
            className="text-left pr-[14px] text-[16px] font-bold leading-[22px] text-text-primary truncate hover:underline after:absolute after:inset-0 after:rounded-[10px]"
          >
            {displayName}
          </button>

          {/* Row 2: 品质 → 菜系… → 分类（左对齐顺排，无 # 前缀；中文 1440px 下单行不折，西文窄卡自动换行不裁切） */}
          <div className="flex items-center flex-wrap gap-1">
            <span className={clsx('mp-cook-tag', `is-${recipe.quality}`)}>
              {getQualityLabel(recipe.quality)}
            </span>
            {recipe.tags.map((tag) => (
              <span key={tag} className="mp-cook-tag">
                {getRecipeTagLabel(tag)}
              </span>
            ))}
            <span className="mp-cook-tag">{getCategoryLabel(recipe.category)}</span>
          </div>

          {/* Row 3: 等级/来源 + 按需 已自定义（无值仍占位保齐高度） */}
          <div className="flex items-center gap-1 min-h-[18px] whitespace-nowrap overflow-hidden">
            {sourceTag && <span className="mp-cook-tag">{sourceTag}</span>}
            {isCustom && (
              <span className="mp-cook-tag is-custom">
                {t('cookingWorkbench.customizedBadge')}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Cook Row: 72px 厨具左轴 + 静态食材芯片（顶对齐） */}
      <div className="flex items-start gap-[clamp(16px,5.5cqi,20px)] min-w-0">
        <CookingApplianceCell appliance={recipe.appliance} size="card" className="w-[72px] h-[24px]" />
        <div className="flex-1 min-w-0 flex flex-wrap items-center gap-[5px]">
          <StaticIngredientChips recipe={recipe} onOpen={onOpen} />
        </div>
      </div>

      {/* Benefit Row: 72px 力气左轴 + Buff / 纯回体 */}
      <div className="shrink-0 flex items-center gap-[clamp(16px,5.5cqi,20px)] min-w-0">
        <StaminaReadout stamina={recipe.stamina} className="w-[72px] h-[24px] shrink-0" />
        <div className="flex-1 min-w-0 flex items-center">
          <CatalogBuffBadge recipe={recipe} />
        </div>
      </div>

      {/* Footer (位置 B 沉底) */}
      <div className="mt-auto shrink-0 pt-[9px] border-t border-border/60 flex items-center justify-between gap-2 text-[11.5px] leading-4 text-text-muted whitespace-nowrap tabular-nums">
        {cost !== null ? (
          <>
            <span
              title={priceTooltip}
              onClick={priceTooltip ? onOpen : undefined}
              className={clsx(
                'inline-flex items-baseline gap-[3px]',
                priceTooltip && 'relative z-10 cursor-pointer',
              )}
            >
              <span>{t('cookingWorkbench.materialPriceLabel')}</span>
              <span className="text-[12.5px] font-semibold text-text-primary">
                {formatMaterialCost(cost)}
              </span>
              <span>{t('cookingWorkbench.coinsUnit')}</span>
            </span>
            {eff !== null && (
              <span className="inline-flex items-baseline gap-[3px]">
                <span className="text-[12.5px] font-semibold text-text-primary">
                  {formatStaminaPerCoin(eff)}
                </span>
                <span>{t('cookingWorkbench.staminaPerCoinUnit')}</span>
              </span>
            )}
          </>
        ) : (
          <span>{t('cookingWorkbench.costFollowsBase')}</span>
        )}
      </div>
    </article>
  );
}

/** 单 DOM 容器响应式列表行：通过 @container cooklist 在 L1(≥940) / L2(480–939) / 手机(<480) 间零重复节点切换 */
function CookingCatalogListRow({
  recipe,
  isOwned,
  isCustom,
  slotSelections,
  onOpen,
  onToggleOwned,
}: CatalogCardProps) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const displayName = getRecipeName(recipe);
  const cost = getRecipeMaterialCost(recipe, slotSelections);
  const eff = getStaminaPerCoin(recipe, slotSelections);
  const sourceTag = getRecipeSourceShortTag(recipe, language, t);
  const priceTooltip = useMemo(
    () => buildRecipePriceTooltip(recipe, slotSelections, cost, t),
    [recipe, slotSelections, cost, t],
  );

  return (
    <article
      data-cooking-list-row={recipe.id}
      className="mp-cook-list-row relative min-w-0 rounded-[10px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] transition-colors hover:border-border-strong text-text-primary"
    >
      {/* 1. 菜品图框 + 标题与标签 */}
      <div className="mp-cook-row-dish">
        <div
          className={clsx(
            'mp-cook-row-thumb inline-flex items-center justify-center shrink-0 overflow-hidden',
            `mp-cook-thumb-${recipe.quality}`,
          )}
        >
          <HandbookItemIcon
            name={recipe.name}
            size={64}
            className="!w-full !h-full !bg-transparent !p-0 !rounded-none"
          />
        </div>
        <div className="mp-cook-row-info">
          <div className="mp-cook-row-title-line">
            <button
              type="button"
              onClick={onOpen}
              className="mp-cook-row-name text-left font-bold text-text-primary truncate hover:underline after:absolute after:inset-0 after:rounded-[10px]"
            >
              {displayName}
            </button>
            {isCustom && (
              <span className="mp-cook-tag is-custom">
                {t('cookingWorkbench.customizedBadge')}
              </span>
            )}
          </div>
          <div className="flex items-center flex-wrap gap-1">
            <span className={clsx('mp-cook-tag', `is-${recipe.quality}`)}>
              {getQualityLabel(recipe.quality)}
            </span>
            {recipe.tags.map((tag) => (
              <span key={tag} className="mp-cook-tag">
                {getRecipeTagLabel(tag)}
              </span>
            ))}
            <span className="mp-cook-tag">{getCategoryLabel(recipe.category)}</span>
            {sourceTag && <span className="mp-cook-tag">{sourceTag}</span>}
          </div>
        </div>
      </div>

      {/* 2. 厨具 */}
      <div className="mp-cook-row-app">
        <CookingApplianceCell appliance={recipe.appliance} size="list" />
      </div>

      {/* 3. 静态食材芯片 */}
      <div className="mp-cook-row-ings">
        <StaticIngredientChips recipe={recipe} onOpen={onOpen} />
      </div>

      {/* 4–6. 力气 / Buff / 材料价与性价比（L1 下 display:contents 直入 7 列网格，L2 组成底栏，手机分两行） */}
      <div className="mp-cook-row-bottom">
        <div className="mp-cook-row-benefit">
          <div className="mp-cook-row-stamina">
            <StaminaReadout stamina={recipe.stamina} />
          </div>
          <div className="mp-cook-row-buff">
            <CatalogBuffBadge recipe={recipe} />
          </div>
        </div>

        <div data-cooking-row-econ={recipe.id} className="mp-cook-row-econ">
          {cost !== null ? (
            <>
              <span
                title={priceTooltip}
                onClick={priceTooltip ? onOpen : undefined}
                className={clsx(
                  'inline-flex items-baseline gap-[3px] text-[12px] text-text-secondary',
                  priceTooltip && 'relative z-10 cursor-pointer',
                )}
              >
                <span>{t('cookingWorkbench.materialPriceLabel')}</span>
                <strong className="font-semibold text-text-primary">
                  {formatMaterialCost(cost)}
                </strong>
                <span>{t('cookingWorkbench.coinsUnit')}</span>
              </span>
              {eff !== null && (
                <>
                  <span className="mp-cook-row-sep opacity-45" aria-hidden="true">·</span>
                  <span className="inline-flex items-baseline gap-[2px] text-[11.5px] text-text-muted">
                    <strong className="font-semibold text-text-secondary">
                      {formatStaminaPerCoin(eff)}
                    </strong>
                    <span>{t('cookingWorkbench.staminaPerCoinUnit')}</span>
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="text-[11.5px] text-text-muted">
              {t('cookingWorkbench.costFollowsBase')}
            </span>
          )}
        </div>
      </div>

      {/* 7. 收集圆勾（L1 行末居中，L2 与手机端右上骑角） */}
      <div className="mp-cook-row-check">
        <OwnedCheckButton
          isOwned={isOwned}
          displayName={displayName}
          onToggle={onToggleOwned}
        />
      </div>
    </article>
  );
}

export function CookingCatalogList({
  recipes,
  owned,
  customDishes,
  onOpen,
  onToggleOwned,
}: {
  recipes: readonly CuisineRecipe[];
  owned: ReadonlySet<string>;
  customDishes: Readonly<Record<string, SlotSelections | undefined>>;
  onOpen: (recipeId: string) => void;
  onToggleOwned: (recipeId: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <section data-cooking-list-stage="true" className="mp-cook-list-stage">
      <div className="mp-cook-l1-head text-[11px] font-semibold text-text-muted tracking-[0.01em]">
        <span>{t('cookingWorkbench.listColDish')}</span>
        <span>{t('cookingWorkbench.appliance')}</span>
        <span>{t('cookingWorkbench.listColIngredients')}</span>
        <span>{t('cookingWorkbench.buff')}</span>
        <span className="text-right">{t('cookingWorkbench.listColStamina')}</span>
        <span className="text-right">{t('cookingWorkbench.listColCostEff')}</span>
        <span className="text-center">{t('cookingWorkbench.listColOwned')}</span>
      </div>
      <div className="mp-cook-list-rows">
        {recipes.map((recipe) => {
          const selections = customDishes[recipe.id] ?? {};
          return (
            <CookingCatalogListRow
              key={recipe.id}
              recipe={recipe}
              isOwned={owned.has(recipe.id)}
              isCustom={Object.keys(selections).length > 0}
              slotSelections={selections}
              onOpen={() => onOpen(recipe.id)}
              onToggleOwned={() => onToggleOwned(recipe.id)}
            />
          );
        })}
      </div>
    </section>
  );
}
