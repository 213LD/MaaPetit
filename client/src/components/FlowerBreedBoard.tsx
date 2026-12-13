/**
 * 种花辅助看板（Issue #212）。
 *
 * 玩家在游戏里种花时需要来回切屏看路线图、还要自己记仓库里每种花剩多少。这里把两件事并在一起：
 * 勾一手头持有数量，然后按现有 `FLOWER_RECIPES` 规则直接列出「现在能配哪些组合 / 会出什么颜色」。
 *
 * 布局：宽屏左右分栏（左库存、右推荐且右侧吸顶），窄屏把推荐提到最前面，
 * 避免库存列表太长时用户要翻半天才看得到结果。
 *
 * 全部本地计算：规则来自 `flowerHybrid.ts`，数量存 localStorage，不依赖游戏画面。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eraser, Grid3X3, Search, Sprout } from 'lucide-react';

import {
  COLOR_SWATCHES,
  FLOWER_FAMILIES,
  flowerKey,
  getColorName,
  getFamilyColorTiers,
  getFamilyName,
  getFlowerDisplayName,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerRecipe,
} from '@/utils/flowerHybrid';
import { buildBreedRecommendations, type BreedRecommendation, type FlowerInventory } from '@/utils/flowerBoard';
import { matchesPinyinQuery } from '@/utils/pinyinSearch';

const STORAGE_KEY = 'maapetit-flower-inventory-v1';

type Inventory = FlowerInventory;

interface Props {
  /** 把某条组合带到「双约束排阵计算器」里算摆法（父本锁定、花系锁定、数量按库存带过去） */
  onSimulateRecipe?: (
    recipe: FlowerRecipe,
    counts: { a: number; b: number },
  ) => void;
}

/** 全部已知「花系:颜色」键，用来把废弃/伪造的库存键挡在计算之外。 */
const KNOWN_FLOWER_KEYS = new Set<string>(FLOWER_FAMILIES.flatMap(({ id }) =>
  getFamilyColorTiers(id).map(({ color }) => flowerKey(id, color)),
));

/** 读取本地库存；坏数据一律当空，别让看板起不来。 */
function readInventory(): Inventory {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    // JSON 数组同样是 object，必须先挡掉；否则下标键会混进库存。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: Inventory = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      // 只认已知花色键 + 真正的 number（布尔/字符串一律丢弃，避免 Number(true) === 1 的幽灵计数）。
      if (!KNOWN_FLOWER_KEYS.has(key) || typeof value !== 'number') continue;
      const qty = Math.trunc(value);
      if (Number.isFinite(qty) && qty > 0) next[key] = Math.min(99, qty);
    }
    return next;
  } catch {
    return {};
  }
}

function clampQty(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(99, Math.trunc(value)));
}

function ColorDot({ color }: { color: FlowerColorId }) {
  const swatch = COLOR_SWATCHES[color];
  return (
    <span
      aria-hidden
      className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border border-border"
      style={{
        background: swatch?.accent
          ? `linear-gradient(135deg, ${swatch.bg} 55%, ${swatch.accent} 100%)`
          : swatch?.bg ?? 'transparent',
      }}
    />
  );
}

export function FlowerBreedBoard({ onSimulateRecipe }: Props = {}) {
  const { t, i18n } = useTranslation();
  const [inventory, setInventory] = useState<Inventory>(readInventory);
  const [query, setQuery] = useState('');
  const [onlyOwned, setOnlyOwned] = useState(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(inventory));
    } catch {
      // 本地存储不可用（隐私模式等）时忽略，只是不持久化。
    }
  }, [inventory]);

  const setQty = useCallback((family: FlowerFamilyId, color: FlowerColorId, raw: number) => {
    const key = flowerKey(family, color);
    const qty = clampQty(raw);
    setInventory((prev) => {
      const next = { ...prev };
      if (qty === 0) delete next[key];
      else next[key] = qty;
      return next;
    });
  }, []);

  // 数字输入的草稿：手机端退格会先经过空串，若立刻把 0 写进库存，配合「只看已填」整块花色会当场消失、
  // 输入框也跟着失焦。这里先只改草稿，输入合法数字才落库，空串留到 blur 再按 0 处理。
  const [qtyDraft, setQtyDraft] = useState<Record<string, string>>({});

  const commitDraft = useCallback(
    (family: FlowerFamilyId, color: FlowerColorId, raw: string) => {
      const key = flowerKey(family, color);
      setQtyDraft((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      if (raw.trim() === '') {
        setQty(family, color, 0);
        return;
      }
      const value = Number(raw);
      if (Number.isFinite(value)) setQty(family, color, value);
    },
    [setQty],
  );

  const ownedKinds = Object.keys(inventory).length;

  const recommendations = useMemo<BreedRecommendation[]>(
    () => buildBreedRecommendations(inventory),
    [inventory],
  );

  const normalizedQuery = query.trim().toLowerCase();
  const language = i18n.language;
  const visibleFamilies = useMemo(() => {
    return FLOWER_FAMILIES.filter((family) => {
      const tiers = getFamilyColorTiers(family.id);
      const matchesQuery = normalizedQuery.length === 0
        || matchesPinyinQuery(
          query,
          getFamilyName(family.id),
          ...tiers.flatMap((tier) => [
            getColorName(family.id, tier.color),
            // 完整花名（如「青百合」/「White Daisy」）也要能搜到，别只匹配花系名和颜色名。
            getFlowerDisplayName(family.id, tier.color),
          ]),
        );
      if (!matchesQuery) return false;
      if (!onlyOwned) return true;
      return tiers.some((tier) => (inventory[flowerKey(family.id, tier.color)] ?? 0) > 0);
    });
    // language 进依赖：花系/颜色名是随界面语言变化的，切语言要重算。
  }, [inventory, normalizedQuery, onlyOwned, language]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-sm text-text-secondary">{t('flowerWorkbench.boardHint')}</p>
        <label className="flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-sm focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/30">
          <Search className="h-3.5 w-3.5 text-text-secondary" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('flowerWorkbench.boardSearch')}
            aria-label={t('flowerWorkbench.boardSearch')}
            className="w-32 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-secondary sm:w-40"
          />
        </label>
        <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 py-1.5 text-sm text-text-primary">
          <input
            type="checkbox"
            checked={onlyOwned}
            onChange={(event) => setOnlyOwned(event.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--color-accent)]"
          />
          {t('flowerWorkbench.boardOnlyOwned')}
        </label>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(320px,0.85fr)] lg:items-start">
        {/* 库存区：DOM 顺序第一位，宽屏落在左侧宽栏，Tab 顺序也先走库存输入 */}
        <section className="space-y-3 rounded-2xl border border-border bg-bg-primary p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-base font-bold text-text-primary">
              <Sprout className="h-4 w-4 text-accent" />
              {t('flowerWorkbench.boardInventory')}
            </h3>
            <button
              type="button"
              onClick={() => {
                setInventory({});
                setQtyDraft({});
              }}
              className="rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs text-text-primary hover:border-accent/60"
            >
              <Eraser className="mr-1 inline h-3 w-3" />
              {t('flowerWorkbench.boardClear')}
            </button>
          </div>

          {visibleFamilies.length === 0 ? (
            <p className="py-8 text-center text-sm text-text-secondary">
              {t('flowerWorkbench.boardNoMatch')}
            </p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {visibleFamilies.map((family) => {
                const tiers = getFamilyColorTiers(family.id);
                return (
                  <div key={family.id} className="rounded-xl border border-border bg-bg-secondary p-3">
                    <h4 className="mb-2 text-sm font-semibold text-text-primary">
                      {getFamilyName(family.id)}
                    </h4>
                    <div className="space-y-1.5">
                      {tiers.map((tier) => (
                        <label
                          key={tier.color}
                          className="flex items-center justify-between gap-2 text-sm text-text-primary"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <ColorDot color={tier.color} />
                            <span className="truncate">{getColorName(family.id, tier.color)}</span>
                          </span>
                          <input
                            type="number"
                            min={0}
                            max={99}
                            inputMode="numeric"
                            value={
                              qtyDraft[flowerKey(family.id, tier.color)]
                                ?? (inventory[flowerKey(family.id, tier.color)] ?? '')
                            }
                            placeholder="0"
                            onChange={(event) => {
                              const key = flowerKey(family.id, tier.color);
                              const raw = event.target.value;
                              setQtyDraft((prev) => ({ ...prev, [key]: raw }));
                              // 只有合法数字才即时落库；空串/半截输入先只留在草稿里，避免花色当场消失。
                              if (raw.trim() !== '') {
                                const value = Number(raw);
                                if (Number.isFinite(value)) setQty(family.id, tier.color, value);
                              }
                            }}
                            onBlur={(event) => commitDraft(family.id, tier.color, event.target.value)}
                            className="w-16 rounded-md border border-border bg-bg-primary px-2 py-1 text-right text-sm tabular-nums text-text-primary"
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 推荐区：窄屏用 order-first 提到最前，宽屏 lg:order-none 回到右栏并吸顶，滚动库存时始终可见 */}
        <section className="order-first space-y-3 rounded-2xl border border-border bg-bg-primary p-4 sm:p-5 lg:order-none lg:sticky lg:top-4 lg:max-h-[calc(100vh-9rem)] lg:overflow-y-auto">
          <h3 className="flex items-center gap-2 text-base font-bold text-text-primary">
            {t('flowerWorkbench.boardRecommend')}
            <span className="text-xs font-normal text-text-secondary">
              {t('flowerWorkbench.boardOwned', { count: ownedKinds })}
            </span>
          </h3>
          {recommendations.length === 0 ? (
            <p className="py-6 text-center text-sm text-text-secondary">
              {t('flowerWorkbench.boardEmpty')}
            </p>
          ) : (
            <ul className="space-y-2">
              {recommendations.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-bg-secondary px-3 py-2 text-sm"
                >
                  <ColorDot color={item.parentA} />
                  <span>{getColorName(item.family, item.parentA)}</span>
                  <span className="text-text-secondary">
                    {item.selfCross
                      ? t('flowerWorkbench.boardSelfTimes')
                      : t('flowerWorkbench.boardCross')}
                  </span>
                  {!item.selfCross && (
                    <>
                      <ColorDot color={item.parentB} />
                      <span>{getColorName(item.family, item.parentB)}</span>
                    </>
                  )}
                  <span className="text-text-secondary">→</span>
                  <ColorDot color={item.result} />
                  <span className="font-medium">{getColorName(item.family, item.result)}</span>
                  <span className="ml-auto text-xs text-text-secondary">
                    {getFamilyName(item.family)}
                  </span>
                  {onSimulateRecipe && (
                    <button
                      type="button"
                      onClick={() =>
                        onSimulateRecipe(item.recipe, {
                          a: inventory[flowerKey(item.family, item.parentA)] ?? 0,
                          b:
                            inventory[
                              flowerKey(item.family, item.selfCross ? item.parentA : item.parentB)
                            ] ?? 0,
                        })
                      }
                      className="rounded-lg border border-border bg-bg-primary px-2 py-1 text-xs font-medium text-text-primary hover:border-accent/60"
                      title={t('flowerWorkbench.boardGoSimulate')}
                    >
                      <Grid3X3 className="mr-1 inline h-3 w-3" />
                      {t('flowerWorkbench.boardGoSimulate')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
