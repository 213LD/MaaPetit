import {
  FLOWER_FAMILIES,
  getFamilyRecipes,
  getMultiRecipeTopology,
  type BoundaryMode,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
  type QuantityMode,
  type SolveObjective,
  type SpaceMode,
} from './flowerHybrid';
import { getFlowerDetails } from './handbookFlowers';

export const FLOWER_PLAN_KEY = 'maapetit-flower-plan-v1';
export const CUSTOM_GARDEN_MIN_SIZE = 3;
export const CUSTOM_GARDEN_MAX_SIZE = 16;
export const MAX_MAX_FLOWER_COUNT = 300;

export type TargetPriority = 'balanced' | 'quality' | 'custom';

export interface FlowerPlan {
  simFamily: FlowerFamilyId;
  // 每个花系的产物花色唯一，保存它可以避免配方表调整顺序后 ID 失效。
  activeTargets: FlowerColorId[];
  priorityMode: TargetPriority;
  customOrder: FlowerColorId[];
  quantityMode: QuantityMode | 'inventory';
  colorCounts: Partial<Record<FlowerColorId, number>>;
  totalCount: number;
  strictNoByproduct: boolean;
  objective: SolveObjective;
  guestWaterCount: number;
  npcWaterCount: number;
  baseRatePct: number;
  spaceMode: SpaceMode;
  customRows: number;
  customCols: number;
  customObstacles: boolean[];
  boundaryMode: BoundaryMode;
  customTool: 'obstacle' | 'plant';
  brushColor: FlowerColorId | null;
  manualCells: Array<FlowerPlantCell | null> | null;
}

/** 只保存所选花系、目标花色、优先级和地形。库存从看板读取，试算和手动摆花仅在本次使用。 */
export function flowerPlanSettings({
  simFamily, activeTargets, priorityMode, customOrder, objective,
  spaceMode, customRows, customCols, customObstacles, boundaryMode,
}: FlowerPlan) {
  return {
    simFamily, activeTargets, priorityMode, customOrder, objective,
    spaceMode, customRows, customCols, customObstacles, boundaryMode,
  };
}

/** 切离工作台只清除试算和摆花，防串色及浇水参数保留到本次使用结束。 */
export function defaultFlowerTrial(brushColor: FlowerColorId | null) {
  return {
    quantityMode: 'inventory' as const,
    colorCounts: {},
    totalCount: 10,
    customTool: 'obstacle' as const,
    brushColor,
    manualCells: null,
  };
}

export function defaultFlowerPlan(): FlowerPlan {
  const first = getFamilyRecipes('moon_rose')[0];
  return {
    simFamily: first.family,
    activeTargets: [first.result],
    priorityMode: 'quality',
    customOrder: [],
    ...defaultFlowerTrial(first.parentA),
    strictNoByproduct: false,
    objective: 'max_judgments',
    guestWaterCount: 0,
    npcWaterCount: 0,
    baseRatePct: 8,
    spaceMode: 'unbounded',
    customRows: 7,
    customCols: 7,
    customObstacles: new Array<boolean>(49).fill(false),
    boundaryMode: 'open_grass',
  };
}

const QUALITY_ORDER = ['common', 'blue', 'purple', 'gold'];

/** 同品质同权。自定义顺序只应用于当前目标，新增目标按品质排在已有目标之后。 */
export function getTargetPriority(
  family: FlowerFamilyId,
  targets: readonly FlowerColorId[],
  mode: TargetPriority,
  customOrder: readonly FlowerColorId[],
) {
  const ranks: Partial<Record<FlowerColorId, number>> = {};
  const ordered = [...targets];
  if (mode !== 'balanced') {
    for (const color of targets) {
      const quality = getFlowerDetails(family, color)?.quality ?? 'common';
      ranks[color] = Math.max(0, QUALITY_ORDER.indexOf(quality));
    }
    ordered.sort((a, b) => ranks[b]! - ranks[a]!);
    if (mode === 'custom') {
      const index = (color: FlowerColorId) => {
        const i = customOrder.indexOf(color);
        return i < 0 ? customOrder.length : i;
      };
      ordered.sort((a, b) => index(a) - index(b));
      ordered.forEach((color, i) => { ranks[color] = ordered.length - i; });
    }
  }
  return { ordered, ranks };
}

const inRange = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

/** 兼容旧版完整排阵，但不再恢复其中的数量、布局或临时试算参数。 */
export function loadFlowerPlan() {
  const fallback = { plan: defaultFlowerPlan(), showSimulator: false };
  try {
    const raw = localStorage.getItem(FLOWER_PLAN_KEY);
    if (!raw) return fallback;
    const { plan, showSimulator } = JSON.parse(raw) as { plan: FlowerPlan; showSimulator: boolean };
    if (!plan || !FLOWER_FAMILIES.some(f => f.id === plan.simFamily)) return fallback;
    const recipes = getFamilyRecipes(plan.simFamily);
    if (!Array.isArray(plan.activeTargets) || !Array.isArray(plan.customOrder)) return fallback;
    const selected = recipes.filter(r => plan.activeTargets.includes(r.result));
    if (selected.length !== plan.activeTargets.length || (recipes.length && !selected.length) ||
        getMultiRecipeTopology(selected).kind === 'disconnected') return fallback;

    const { customRows, customCols, customObstacles } = plan;
    const size = customRows * customCols;
    if (!inRange(customRows, CUSTOM_GARDEN_MIN_SIZE, CUSTOM_GARDEN_MAX_SIZE) ||
        !inRange(customCols, CUSTOM_GARDEN_MIN_SIZE, CUSTOM_GARDEN_MAX_SIZE) ||
        !Array.isArray(customObstacles) || customObstacles.length !== size ||
        !customObstacles.every(v => typeof v === 'boolean') ||
        !['unbounded', 'custom'].includes(plan.spaceMode) ||
        !['open_grass', 'walled'].includes(plan.boundaryMode) ||
        !['balanced', 'quality', 'custom'].includes(plan.priorityMode) ||
        !['max_judgments', 'max_expected'].includes(plan.objective)) {
      return fallback;
    }

    return {
      plan: {
        ...fallback.plan, ...flowerPlanSettings(plan),
        customOrder: plan.customOrder.filter(color => recipes.some(r => r.result === color)),
        brushColor: selected[0]?.parentA ?? null,
      },
      showSimulator: showSimulator === true,
    };
  } catch {
    return fallback;
  }
}
