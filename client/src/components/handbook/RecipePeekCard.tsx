/**
 * 轻量食谱浮层（Issue #359）。
 *
 * 友邻手册里看到「最喜爱 / 喜欢」的料理时，用户真正想知道的往往是「这菜怎么做」。
 * 直接跳到烹饪工作台会销毁友邻手册这个 modal，回来后还要重新找人和滚动（#357），
 * 所以这里做一张原地弹出的小卡：食材槽 / 厨具 / 体力 / Buff 一次看全，
 * 真要深究再通过底部按钮进入烹饪工作台。
 */
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Flame, X, Zap } from 'lucide-react';

import { cookingDetails, cuisineById } from '@/utils/handbookCooking';
import {
  getApplianceLabel,
  getCategoryLabel,
  getRecipeBuffLabel,
  getRecipeName,
  getRecipeTagLabel,
  getSlotLabel,
  type IngredientSlot,
} from '@/utils/cuisineRecipes';
import { ModalPortal, useModalFocusTrap } from '../ui/Modal';
import { HandbookItemIcon } from './HandbookItemIcon';

interface Props {
  /** 要预览的料理 ID；传 null 表示不显示 */
  recipeId: string | null;
  onClose: () => void;
  /** 进入烹饪工作台（父级注入 openWorkbench({ type: 'cooking', id })） */
  onOpenWorkbench?: (recipeId: string) => void;
}

const chip = 'inline-flex items-center gap-1 rounded-md bg-bg-tertiary px-2 py-0.5 text-xs text-text-primary';

export function RecipePeekCard({ recipeId, onClose, onOpenWorkbench }: Props) {
  const { t, i18n } = useTranslation();
  const dialog = useRef<HTMLDivElement>(null);
  const open = Boolean(recipeId);
  useModalFocusTrap({ active: open, containerRef: dialog, onEscape: onClose });
  if (!recipeId) return null;

  const recipe = cuisineById.get(recipeId);
  if (!recipe) return null;
  const name = getRecipeName(recipe);
  // cookingDetails is keyed by the Chinese recipe name; only show the English name as a caption when it adds info.
  const enName = cookingDetails[recipe.name]?.enName;
  const caption = (i18n.language || '').toLowerCase().startsWith('zh') && enName && enName !== name ? enName : undefined;

  const qualitySuffix = (slot: IngredientSlot) =>
    slot.quality === 'purple'
      ? ` · ${t('cookingWorkbench.purpleShort')}`
      : slot.quality === 'gold'
        ? ` · ${t('cookingWorkbench.goldShort')}`
        : '';

  return (
    <ModalPortal>
      {/* z-[160]：必须压在 HandbookModal(130) 与其上的 DialogFrame(150) 之上，
          否则整页模式下的友邻详情会把浮层盖住，用户得先关掉详情才看得见卡片。 */}
      <div
        className="fixed inset-0 z-[160] grid place-items-center bg-black/50 p-4"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-label={name}
          tabIndex={-1}
          className="w-full max-w-md space-y-3 rounded-2xl border border-border bg-bg-secondary p-4 text-text-primary shadow-2xl"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <HandbookItemIcon name={recipe.name} size={40} rounded />
              <div className="min-w-0">
                <p className="truncate font-bold">{name}</p>
                {caption && <p className="truncate text-xs text-text-secondary">{caption}</p>}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('handbook.close')}
              className="rounded-lg border border-border bg-bg-primary p-1.5 text-text-secondary hover:border-accent/60"
            >
              <X size={16} />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className={chip}><Flame className="h-3 w-3 text-accent" />{getApplianceLabel(recipe.appliance)}</span>
            <span className={chip}>{getCategoryLabel(recipe.category)}</span>
            {recipe.stamina !== null && (
              <span className={chip}><Zap className="h-3 w-3 shrink-0" />+{recipe.stamina}</span>
            )}
            {recipe.tags.map((tag) => (
              <span key={tag} className="text-xs text-text-secondary">#{getRecipeTagLabel(tag)}</span>
            ))}
          </div>

          <div className="space-y-1">
            <p className="text-xs font-semibold text-text-secondary">{t('handbook.recipePeekIngredients')}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              {recipe.ingredients.length > 0 ? recipe.ingredients.map((slot, index) => (
                <span key={`${recipe.id}-slot-${index}`} className={chip}>
                  {getSlotLabel(slot)}{qualitySuffix(slot)}
                </span>
              )) : (
                <span className="text-xs text-text-secondary">{t('cookingWorkbench.noFixedIngredients')}</span>
              )}
            </div>
          </div>

          {recipe.buffLabel && (
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">{t('handbook.recipePeekBuff')}</p>
              <p className="text-sm">
                {getRecipeBuffLabel(recipe)}
                {recipe.buffChance !== null ? ` · ${recipe.buffChance}%` : ''}
              </p>
            </div>
          )}

          {onOpenWorkbench && (
            <div className="flex justify-end gap-2 border-t border-border/60 pt-3">
              <button type="button" onClick={onClose} className="rounded-lg border border-border bg-bg-primary px-3 py-1.5 text-sm hover:border-accent/60">
                {t('handbook.close')}
              </button>
              <button
                type="button"
                onClick={() => onOpenWorkbench(recipe.id)}
                className="rounded-lg border border-accent/50 bg-accent/15 px-3 py-1.5 text-sm font-medium hover:bg-accent/25"
              >
                {t('handbook.recipePeekOpen')}
              </button>
            </div>
          )}
        </div>
      </div>
    </ModalPortal>
  );
}
