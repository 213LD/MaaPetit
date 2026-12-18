import {
  FLOWER_FAMILIES,
  CUSTOM_GARDEN_MAX_SIZE,
  MAX_PLACEMENT_SIDE,
  getFamilyRecipes,
  getFlowerIconName,
  getMultiRecipeTopology,
  type BoundaryMode,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
  type FlowerRecipe,
  type QuantityMode,
  type SolveMultiRecipeParams,
  type SolveObjective,
  type SpaceMode,
} from './flowerHybrid';
import { getFlowerDetails } from './handbookFlowers';

export const FLOWER_PLAN_KEY = 'maapetit-flower-plan-v1';
export const CUSTOM_GARDEN_MIN_SIZE = 3;
export { CUSTOM_GARDEN_MAX_SIZE, MAX_PLACEMENT_SIDE };
export const MAX_MAX_FLOWER_COUNT = 999;

export function exceedsPlacementLimit(rows: number, cols: number) {
  return rows > MAX_PLACEMENT_SIDE || cols > MAX_PLACEMENT_SIDE;
}

/** 转入手动微调时原样复制花位。尽量保留外围草地，不把可摆放的阵型扩成超限画布。 */
export function customFlowerPlan(rows: number, cols: number, cells: readonly (FlowerPlantCell | null)[]) {
  if (cells.length !== rows * cols || Math.max(rows, cols) > CUSTOM_GARDEN_MAX_SIZE) return null;
  const limit = exceedsPlacementLimit(rows, cols) ? CUSTOM_GARDEN_MAX_SIZE : MAX_PLACEMENT_SIDE;
  const customRows = Math.min(limit, Math.max(5, rows + 2));
  const customCols = Math.min(limit, Math.max(5, cols + 2));
  const top = Math.floor((customRows - rows) / 2);
  const left = Math.floor((customCols - cols) / 2);
  const manualCells = new Array<FlowerPlantCell | null>(customRows * customCols).fill(null);
  cells.forEach((cell, i) => {
    manualCells[(Math.floor(i / cols) + top) * customCols + i % cols + left] = cell;
  });
  return {
    customRows, customCols, manualCells,
    customObstacles: new Array<boolean>(manualCells.length).fill(false),
    boundaryMode: 'open_grass', customTool: 'plant', spaceMode: 'custom',
  } satisfies Partial<FlowerPlan>;
}

export function placementCells(cells: readonly (FlowerPlantCell | null)[], obstacles: readonly boolean[]) {
  return cells.map((cell, index) =>
    cell && !obstacles[index] ? getFlowerIconName(cell.family, cell.color) : null);
}

export type TargetPriority = 'balanced' | 'quality' | 'custom';

interface FlowerSelection {
  // 每个花系的产物花色唯一，保存它可以避免配方表调整顺序后 ID 失效。
  activeTargets: FlowerColorId[];
  priorityMode: TargetPriority;
  customOrder: FlowerColorId[];
}

export interface FlowerPlan extends FlowerSelection {
  simFamily: FlowerFamilyId;
  otherFamilies: Partial<Record<FlowerFamilyId, FlowerSelection>>;
  quantityMode: QuantityMode;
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

/** 只保存配方、优先级和地形。库存从看板读取，试算和手动摆花仅在本次使用。 */
export function flowerPlanSettings({
  simFamily, activeTargets, priorityMode, customOrder, otherFamilies, objective,
  spaceMode, customRows, customCols, customObstacles, boundaryMode,
}: FlowerPlan) {
  return {
    simFamily, activeTargets, priorityMode, customOrder, otherFamilies, objective,
    spaceMode, customRows, customCols, customObstacles, boundaryMode,
  };
}

export function selectedFlowerRecipes(recipes: readonly FlowerRecipe[], targets: readonly FlowerColorId[]) {
  return recipes.filter(recipe => targets.includes(recipe.result));
}

function familySettings(family: FlowerFamilyId, saved?: FlowerSelection | null) {
  const recipes = getFamilyRecipes(family);
  const first = saved ? selectedFlowerRecipes(recipes, saved.activeTargets)[0] : recipes[0];
  const selection: FlowerSelection = saved ?? {
    activeTargets: first ? [first.result] : [],
    priorityMode: 'quality',
    customOrder: [],
  };
  return { simFamily: family, ...selection, brushColor: first?.parentA ?? null };
}

/** 切离工作台只清除试算和摆花，防串色及浇水参数保留到本次使用结束。 */
export function defaultFlowerTrial(brushColor: FlowerColorId | null) {
  return {
    quantityMode: 'fixed_pair' as const,
    colorCounts: {},
    totalCount: 10,
    customTool: 'obstacle' as const,
    brushColor,
    manualCells: null,
  };
}

export function defaultFlowerPlan(): FlowerPlan {
  const first = familySettings('moon_rose');
  return {
    ...first,
    otherFamilies: {},
    ...defaultFlowerTrial(first.brushColor),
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

/** 下拉切换时只交换花系的目标和优先级，数量从新花系的看板读取。 */
export function switchFlowerFamily(plan: FlowerPlan, family: FlowerFamilyId): FlowerPlan {
  if (family === plan.simFamily) return plan;
  const { [family]: saved, ...others } = plan.otherFamilies;
  const { activeTargets, priorityMode, customOrder } = plan;
  return {
    ...plan,
    ...familySettings(family, saved),
    otherFamilies: { ...others, [plan.simFamily]: { activeTargets, priorityMode, customOrder } },
    quantityMode: 'fixed_pair',
    colorCounts: {},
    manualCells: null,
  };
}

// 延迟求解期间仍显示上次的画布。行列互换时格数相同，但格子索引已改变。
export function canEditFlowerLayout(plan: FlowerPlan, solved: SolveMultiRecipeParams) {
  return plan.spaceMode === 'custom' && solved.spaceMode === 'custom' &&
    plan.customRows === solved.rows && plan.customCols === solved.cols && plan.simFamily === solved.family;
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

function readSelection(family: FlowerFamilyId, value?: FlowerSelection): FlowerSelection | null {
  if (!value || !Array.isArray(value.activeTargets) || !Array.isArray(value.customOrder) ||
      !['balanced', 'quality', 'custom'].includes(value.priorityMode)) return null;
  const recipes = getFamilyRecipes(family);
  const selected = selectedFlowerRecipes(recipes, value.activeTargets);
  if (selected.length !== value.activeTargets.length || (recipes.length && !selected.length) ||
      getMultiRecipeTopology(selected).kind === 'disconnected') return null;
  return {
    activeTargets: value.activeTargets,
    priorityMode: value.priorityMode,
    customOrder: value.customOrder.filter(color => recipes.some(r => r.result === color)),
  };
}

/** 兼容旧版完整排阵，但不再恢复其中的数量、布局或临时试算参数。 */
export function loadFlowerPlan() {
  const fallback = { plan: defaultFlowerPlan(), showSimulator: false };
  try {
    const raw = localStorage.getItem(FLOWER_PLAN_KEY);
    if (!raw) return fallback;
    const { plan, showSimulator } = JSON.parse(raw) as { plan: FlowerPlan; showSimulator: boolean };
    if (!plan || !FLOWER_FAMILIES.some(f => f.id === plan.simFamily)) return fallback;
    // 当前花系的配方失效时，只回退该花系，避免重新保存时抹掉其他花系。
    const current = readSelection(plan.simFamily, plan);
    const otherFamilies: FlowerPlan['otherFamilies'] = {};
    for (const { id } of FLOWER_FAMILIES) {
      if (id === plan.simFamily) continue;
      const saved = readSelection(id, plan.otherFamilies?.[id]);
      if (saved) otherFamilies[id] = saved;
    }

    const { customRows, customCols, customObstacles } = plan;
    const size = customRows * customCols;
    if (!inRange(customRows, CUSTOM_GARDEN_MIN_SIZE, CUSTOM_GARDEN_MAX_SIZE) ||
        !inRange(customCols, CUSTOM_GARDEN_MIN_SIZE, CUSTOM_GARDEN_MAX_SIZE) ||
        !Array.isArray(customObstacles) || customObstacles.length !== size ||
        !customObstacles.every(v => typeof v === 'boolean') ||
        !['unbounded', 'custom'].includes(plan.spaceMode) ||
        !['open_grass', 'walled'].includes(plan.boundaryMode) ||
        !['max_judgments', 'max_expected'].includes(plan.objective)) {
      return fallback;
    }

    return {
      plan: {
        ...fallback.plan, ...flowerPlanSettings(plan),
        ...familySettings(plan.simFamily, current), otherFamilies,
      },
      showSimulator: showSimulator === true,
    };
  } catch {
    return fallback;
  }
}
