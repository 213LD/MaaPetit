import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { Check, Plus } from 'lucide-react';
import { ColorChip } from './FlowerColorChip';
import { getFlowerDetails } from '@/utils/handbookFlowers';
import {
  canToggleMultiRecipe,
  getFamilyColorTiers,
  getFamilyRecipes,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerRecipe,
} from '@/utils/flowerHybrid';
import { getColorName, getFamilyName } from '@/utils/flowerLabels';

const ROW = 46; // 行距：胶囊高约 24px，留出间距避免上下重叠
const COL_GAP = 56; // 相邻列胶囊边缘之间的空隙，用来放折线括号
const PAD_X = 10;
const PAD_RIGHT_MULTI = 32; // 最右列产物外挂 20px (+4px 间距) 的多色混种按钮留白，避免裁切
const PAD_Y = 14;
const GROUP_GAP = 0.2;

type Quality = 'common' | 'blue' | 'purple' | 'gold';

/** 线段颜色 = 稀有度。普通用中性灰，浅色/深色背景都能看清 */
const QUALITY_STROKE: Record<Quality, string> = {
  common: '#8B8680',
  blue: '#3B82F6',
  purple: '#A855F7',
  gold: '#D4A017',
};

const QUALITY_ORDER: Quality[] = ['common', 'blue', 'purple', 'gold'];

/** 手册稀有度：按中文花朵全名在 flowerDetails.json 的 variants 里查 quality */
function qualityOf(family: FlowerFamilyId, color: FlowerColorId): Quality {
  const q = getFlowerDetails(family, color)?.quality;
  return q === 'blue' || q === 'purple' || q === 'gold' ? q : 'common';
}

export type ChartNode = {
  key: string;
  color: FlowerColorId;
  col: number;
  row: number;
  kind: 'expanded' | 'stub' | 'base';
  recipe?: FlowerRecipe;
  parents?: [ChartNode, ChartNode];
  laid?: boolean;
};

export type ChartEdge = {
  from: ChartNode;
  to: ChartNode;
  recipe: FlowerRecipe;
};

type Size = { w: number; h: number };

/** 培育路线结构：父本在左、子代在右；同一朵花的来源只展开一次 */
export function buildFamilyTree(family: FlowerFamilyId): { nodes: ChartNode[]; edges: ChartEdge[] } {
  const recipes = getFamilyRecipes(family);
  // 无配方花系（如矮牵牛）即使有色阶，也不应画出孤立节点，交给空态文案
  if (recipes.length === 0) return { nodes: [], edges: [] };

  const tiers = getFamilyColorTiers(family);
  const genOf = new Map(tiers.map((t) => [t.color, t.generation]));
  const colOf = (color: FlowerColorId): number => Math.max(0, genOf.get(color) ?? 0);
  const rankOf = (color: FlowerColorId): number => -(genOf.get(color) ?? 0);

  const byResult = new Map<FlowerColorId, FlowerRecipe>();
  for (const r of recipes) {
    if (!byResult.has(r.result)) byResult.set(r.result, r);
  }
  const parentColors = new Set<FlowerColorId>();
  for (const r of recipes) {
    parentColors.add(r.parentA);
    parentColors.add(r.parentB);
  }

  const allColors = new Set<FlowerColorId>();
  for (const t of tiers) allColors.add(t.color);
  for (const r of recipes) {
    allColors.add(r.parentA);
    allColors.add(r.parentB);
    allColors.add(r.result);
  }

  const nodes: ChartNode[] = [];
  let seq = 0;
  const addNode = (color: FlowerColorId, col: number, kind: ChartNode['kind']): ChartNode => {
    const n: ChartNode = {
      key: `${col}::${color}::${(seq += 1)}`,
      color,
      col,
      row: 0,
      kind,
    };
    nodes.push(n);
    return n;
  };

  const expanded = new Map<FlowerColorId, ChartNode>();

  function buildParent(color: FlowerColorId, childCol: number): ChartNode {
    if (!byResult.has(color)) return addNode(color, Math.max(0, childCol - 1), 'base');
    if (expanded.has(color)) {
      const stub = addNode(color, colOf(color), 'stub');
      stub.recipe = byResult.get(color);
      return stub;
    }
    return buildSourced(color);
  }

  function buildSourced(color: FlowerColorId): ChartNode {
    const recipe = byResult.get(color);
    if (!recipe) return addNode(color, colOf(color), 'base');
    if (expanded.has(color)) {
      const stub = addNode(color, colOf(color), 'stub');
      stub.recipe = recipe;
      return stub;
    }
    const node = addNode(color, colOf(color), 'expanded');
    expanded.set(color, node);
    const a = buildParent(recipe.parentA, node.col);
    const b = buildParent(recipe.parentB, node.col);
    node.parents = [a, b];
    node.recipe = recipe;
    return node;
  }

  const roots = Array.from(allColors)
    .filter((c) => !parentColors.has(c))
    .sort(
      (a, b) =>
        rankOf(a) - rankOf(b) ||
        (byResult.get(a)?.id ?? '').localeCompare(byResult.get(b)?.id ?? ''),
    );

  const rootColors = roots.length > 0 ? roots : recipes.map((r) => r.result);
  const uniqueRoots = Array.from(new Set(rootColors));
  const rootNodes = uniqueRoots.map((c) => buildSourced(c));

  for (const r of recipes) {
    if (!expanded.has(r.result)) buildSourced(r.result);
  }

  // 同一次杂交的两个亲本放在结果左侧同一列。
  // 普通（基础）亲本若与更高代的花杂交，把这一次出现挪到那个杂交亲本所在列。
  for (const n of nodes) {
    if (n.kind !== 'base') n.col = colOf(n.color);
  }
  for (const n of nodes) {
    if (!n.parents) continue;
    const [a, b] = n.parents;
    const aBase = a.kind === 'base';
    const bBase = b.kind === 'base';
    const leftCol = Math.max(0, n.col - 1);
    if (aBase && bBase) {
      a.col = leftCol;
      b.col = leftCol;
    } else if (aBase) {
      a.col = b.col;
    } else if (bBase) {
      b.col = a.col;
    }
  }

  let cursor = 0;
  const nextLeaf = () => {
    const row = cursor;
    cursor += 1;
    return row;
  };

  const layoutBelow = (node: ChartNode) => {
    if (node.laid) return;
    if (!node.parents) {
      node.row = nextLeaf();
      node.laid = true;
      return;
    }
    const [a, b] = node.parents;
    layoutBelow(a);
    if (b.kind === 'stub' && b.color === a.color) {
      b.row = a.row + 1;
      b.laid = true;
      cursor = Math.max(cursor, b.row + 1);
    } else {
      layoutBelow(b);
    }
    node.row = (a.row + b.row) / 2;
    node.laid = true;
  };

  for (const root of rootNodes) {
    layoutBelow(root);
    cursor += GROUP_GAP;
  }
  for (const n of nodes) {
    if (!n.laid) layoutBelow(n);
  }

  const edges: ChartEdge[] = [];
  for (const n of nodes) {
    if (!n.parents || !n.recipe) continue;
    edges.push({ from: n.parents[0], to: n, recipe: n.recipe }, { from: n.parents[1], to: n, recipe: n.recipe });
  }

  if (nodes.length > 0) {
    const minRow = Math.min(...nodes.map((n) => n.row));
    for (const n of nodes) n.row -= minRow;
    const usedCols = Array.from(new Set(nodes.map((n) => n.col))).sort((a, b) => a - b);
    const remap = new Map(usedCols.map((c, i) => [c, i]));
    for (const n of nodes) n.col = remap.get(n.col) ?? 0;
  }

  return { nodes, edges };
}

function estimateChipSize(label: string): Size {
  let text = 0;
  for (const ch of label) text += ch.charCodeAt(0) > 0xff ? 12 : 7;
  return { w: Math.ceil(22 + 10 + 6 + text), h: 24 };
}

type Segment = {
  key: string;
  d: string;
  quality: Quality;
  active: boolean;
};

export interface FlowerBreedingChartProps {
  family: FlowerFamilyId;
  activeRecipes: ReadonlyArray<FlowerRecipe>;
  onSelectRecipe: (recipe: FlowerRecipe) => void;
  /** 多色混种叠加/移出；不传则只保留单选 */
  onToggleMultiRecipe?: (recipe: FlowerRecipe) => void;
  className?: string;
}

export function FlowerBreedingChart({
  family,
  activeRecipes,
  onSelectRecipe,
  onToggleMultiRecipe,
  className,
}: FlowerBreedingChartProps) {
  const { t, i18n } = useTranslation();
  const tree = useMemo(() => buildFamilyTree(family), [family]);
  const activeIds = useMemo(() => new Set(activeRecipes.map((r) => r.id)), [activeRecipes]);
  const isMultiRecipe = activeRecipes.length > 1;

  const chipRefs = useRef(new Map<string, HTMLSpanElement>());
  const [sizes, setSizes] = useState<Record<string, Size>>({});

  useLayoutEffect(() => {
    setSizes((prev) => {
      const next: Record<string, Size> = {};
      let changed = false;
      for (const n of tree.nodes) {
        const el = chipRefs.current.get(n.key);
        if (!el) continue;
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        next[n.key] = { w, h };
        const old = prev[n.key];
        if (!old || Math.abs(old.w - w) > 0.5 || Math.abs(old.h - h) > 0.5) changed = true;
      }
      if (!changed && Object.keys(next).length === Object.keys(prev).length) return prev;
      return next;
    });
  }, [tree, i18n.language]);

  const hasMultiToggle = Boolean(onToggleMultiRecipe);

  const layout = useMemo(() => {
    const sizeOf = (n: ChartNode): Size => sizes[n.key] ?? estimateChipSize(getColorName(family, n.color));
    const colCount = Math.max(0, ...tree.nodes.map((n) => n.col)) + 1;
    const colWidth = Array.from({ length: colCount }, (_, c) =>
      Math.max(0, ...tree.nodes.filter((n) => n.col === c).map((n) => sizeOf(n).w)),
    );
    const colLeft: number[] = [];
    let x = PAD_X;
    for (let c = 0; c < colCount; c++) {
      colLeft.push(x);
      x += colWidth[c] + COL_GAP;
    }
    const width = x - COL_GAP + (hasMultiToggle ? PAD_RIGHT_MULTI : PAD_X);

    const placed = tree.nodes.map((n) => {
      const s = sizeOf(n);
      const cx = colLeft[n.col] + colWidth[n.col] / 2;
      const cy = PAD_Y + s.h / 2 + n.row * ROW;
      return { node: n, w: s.w, h: s.h, cx, cy, left: cx - s.w / 2, right: cx + s.w / 2 };
    });
    const byKey = new Map(placed.map((p) => [p.node.key, p]));
    const maxBottom = Math.max(0, ...placed.map((p) => p.cy + p.h / 2));
    const height = maxBottom + PAD_Y;

    const paths = tree.edges.map((e) => {
      const from = byKey.get(e.from.key)!;
      const to = byKey.get(e.to.key)!;
      const rail = Math.max(from.right + 12, to.left - 22);
      return { ...e, from, to, rail };
    });

    // 括号分段上色：左上/左下横线（含各自竖线）= 该侧原料稀有度；右侧接产物横线 = 目标稀有度
    const segments: Segment[] = [];
    const byRecipe = new Map<string, typeof paths>();
    for (const p of paths) {
      const list = byRecipe.get(p.recipe.id) ?? [];
      list.push(p);
      byRecipe.set(p.recipe.id, list);
    }
    for (const group of byRecipe.values()) {
      const active = activeIds.has(group[0].recipe.id);
      for (const p of group) {
        segments.push({
          key: `${p.recipe.id}-parent-${p.from.node.key}`,
          d: `M ${p.from.right} ${p.from.cy} H ${p.rail} V ${p.to.cy}`,
          quality: qualityOf(family, p.from.node.color),
          active,
        });
      }
      const first = group[0];
      segments.push({
        key: `${first.recipe.id}-result`,
        d: `M ${first.rail} ${first.to.cy} H ${first.to.left}`,
        quality: qualityOf(family, first.recipe.result),
        active,
      });
    }

    return { placed, segments, width, height };
  }, [tree, sizes, family, activeIds, hasMultiToggle]);

  if (!tree.nodes.length || !tree.edges.length) {
    return <p className="text-sm text-text-secondary">{t('handbook.pendingFormula')}</p>;
  }

  const familyLabel = getFamilyName(family);

  return (
    <div className={clsx('relative w-full space-y-2', className)}>
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-text-secondary"
        aria-label={t('flowerWorkbench.breedingChartRarityLegend')}
      >
        {QUALITY_ORDER.map((q) => (
          <span key={q} className="inline-flex items-center gap-1">
            <span
              aria-hidden="true"
              className="inline-block h-0.5 w-3 rounded-full"
              style={{ backgroundColor: QUALITY_STROKE[q] }}
            />
            {t(`handbook.labels.${q}`)}
          </span>
        ))}
      </div>

      <div className="relative w-full overflow-x-auto overflow-y-hidden">
        <div
          className="relative mx-auto"
          style={{ width: layout.width, height: layout.height }}
          role="group"
          aria-label={t('flowerWorkbench.breedingChartLabel', { family: familyLabel })}
        >
          <svg
            className="pointer-events-none absolute inset-0"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            aria-hidden="true"
          >
            <g fill="none" strokeLinecap="butt" strokeLinejoin="round">
              {layout.segments.map((seg) => (
                <path
                  key={seg.key}
                  d={seg.d}
                  stroke={QUALITY_STROKE[seg.quality]}
                  strokeWidth={seg.active ? 3.25 : 2.5}
                />
              ))}
            </g>
          </svg>

          {layout.placed.map(({ node: n, cx, cy }) => {
            const recipe = n.recipe;
            const isProduct = Boolean(recipe);
            const active = recipe ? activeIds.has(recipe.id) : false;
            const canToggle =
              Boolean(onToggleMultiRecipe) && recipe ? canToggleMultiRecipe(activeRecipes, recipe) : false;
            const label = getColorName(family, n.color);
            const aria = recipe ? t('flowerWorkbench.breedingChartSelectRecipe', { name: label }) : label;
            const isStub = n.kind === 'stub';

            const chip = (
              <span
                ref={(el) => {
                  if (el) chipRefs.current.set(n.key, el);
                  else chipRefs.current.delete(n.key);
                }}
                className="relative inline-flex"
              >
                <ColorChip
                  family={family}
                  color={n.color}
                  size="sm"
                  className={clsx(
                    'transition-colors',
                    isStub && !active && 'border-dashed opacity-80',
                    active && 'border-accent bg-accent/15 ring-2 ring-accent/60',
                    isProduct && !active && 'hover:border-accent/55 hover:bg-accent/10',
                  )}
                />
                {isProduct && active && !(isMultiRecipe && canToggle) && (
                  <span
                    aria-hidden="true"
                    className="absolute -right-1.5 -top-1.5 inline-flex h-4 w-4 items-center justify-center rounded-full bg-accent text-white shadow-xs"
                  >
                    <Check className="h-2.5 w-2.5" strokeWidth={3.5} />
                  </span>
                )}
              </span>
            );

            const style = { left: cx, top: cy, transform: 'translate(-50%, -50%)' } as const;

            if (!recipe) {
              return (
                <span key={n.key} className="absolute z-20" style={style}>
                  {chip}
                </span>
              );
            }

            return (
              <div key={n.key} className="absolute z-20" style={style}>
                <div className="relative inline-flex items-center">
                  <button
                    type="button"
                    className="cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-accent"
                    aria-label={aria}
                    aria-pressed={active}
                    onClick={() => onSelectRecipe(recipe)}
                  >
                    {chip}
                  </button>
                  {onToggleMultiRecipe && canToggle && (
                    active && isMultiRecipe ? (
                      <button
                        type="button"
                        title={t('flowerWorkbench.multiRecipeRemoveTitle')}
                        aria-label={t('flowerWorkbench.multiRecipeRemoveTitle')}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleMultiRecipe(recipe);
                        }}
                        className="absolute -right-6 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 cursor-pointer overflow-hidden rounded-md border border-accent/40 bg-bg-primary text-accent transition-colors"
                      >
                        <span className="inline-flex h-full w-full items-center justify-center bg-accent/15 transition-colors hover:bg-accent/25">
                          <Check className="h-3 w-3" />
                        </span>
                      </button>
                    ) : !active ? (
                      <button
                        type="button"
                        title={t('flowerWorkbench.multiRecipeAddTitle')}
                        aria-label={t('flowerWorkbench.multiRecipeAddTitle')}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleMultiRecipe(recipe);
                        }}
                        className="absolute -right-6 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border border-border bg-bg-primary text-text-secondary transition-colors hover:border-accent hover:text-accent"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    ) : null
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
