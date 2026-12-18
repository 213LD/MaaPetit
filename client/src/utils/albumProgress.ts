import i18n from '@/i18n';
import { dispatchWorkbenchProgressReload } from '@/hooks/useSaveWorkbenchProgress';
import { creatures, findFishCreatureId } from './handbookCreatures';
import { FISH_TRAD_TO_SIMP } from './fishRarity';
import { CROP_CATALOG } from './cropPlantingData';
import { CUISINE_RECIPES, LEGACY_RECIPE_ID_MAP } from './cuisineRecipes';
import { flowerTargets } from './handbookFlowers';
import { flowerKey, getFlowerIconName } from './flowerHybrid';
import { readKnownProgress } from './handbook';

export const CREATURE_TABS = ['fish', 'land', 'star'] as const;
export type CreatureTab = (typeof CREATURE_TABS)[number];
const CREATURE_KINDS = { fish: 'fish', land: 'insect', star: 'shore' } as const;
export type AlbumTab = CreatureTab | 'crop' | 'flower' | 'dishes';
export type AlbumSectionKey = 'creature' | 'plant' | 'dishes';
export type AlbumResults = Partial<Record<AlbumTab, { count: number; names: string[] }>>;

export const ALBUM_TABS: readonly AlbumTab[] = [...CREATURE_TABS, 'crop', 'flower', 'dishes'];
export const ALBUM_SECTIONS: readonly { key: AlbumSectionKey; tabs: readonly AlbumTab[] }[] = [
  { key: 'creature', tabs: CREATURE_TABS },
  { key: 'plant', tabs: ['crop', 'flower'] },
  { key: 'dishes', tabs: ['dishes'] },
];

type Id = number | string;

export interface AlbumSuggestion {
  tab: AlbumTab;
  index: number;
  raw: string;
  candidates: string[];
}

export interface AlbumTabSummary {
  tab: AlbumTab;
  matched: number;
  expected: number;
  unmatched: string[];
  suggestions: AlbumSuggestion[];
}

export class AlbumMismatchError extends Error {
  readonly mismatches: AlbumTabSummary[];

  constructor(mismatches: AlbumTabSummary[]) {
    const first = mismatches[0];
    super(i18n.t('album.mismatch', {
      tab: i18n.t(`album.${first.tab}`),
      found: first.matched,
      expected: first.expected,
    }));
    this.mismatches = mismatches;
  }
}

export interface AlbumStorageChange {
  group: 'creature' | 'crop' | 'flower' | 'cuisine';
  key: string;
  before: string | null;
  next: Id[];
  added: number;
  removed: number;
}

export interface AlbumSyncPlan {
  changes: AlbumStorageChange[];
  summaries: AlbumTabSummary[];
  completedTabs: AlbumTab[];
  totalMatched: number;
  totalAdded: number;
  totalRemoved: number;
  totalUnmatched: number;
  overwrite: boolean;
  partial: boolean;
}

const OCR_ALIASES = new Map<string, string>([
  ['彩石螃皱', '彩石鳑鲏'],
  ['彩石鳑皱', '彩石鳑鲏'],
  ['彩石旁鲏', '彩石鳑鲏'],
  ['彩虹鱵', '彩虹鱥'],
  ['彩虹鱼', '彩虹鱥'],
]);

// Only character variants found in album names. Keep lookalike guesses out of overwrite mode.
const ALBUM_TRAD_TO_SIMP: Readonly<Record<string, string>> = {
  ...FISH_TRAD_TO_SIMP,
  叢: '丛', 絲: '丝', 兩: '两', 豐: '丰', 鄉: '乡', 亞: '亚', 優: '优', 偽: '伪',
  蘭: '兰', 軍: '军', 沖: '冲', 涼: '凉', 鳳: '凤', 擊: '击', 劍: '剑', 醫: '医',
  葉: '叶', 號: '号', 園: '园', 殼: '壳', 壺: '壶', 夾: '夹', 婦: '妇', 宮: '宫',
  寬: '宽', 對: '对', 壽: '寿', 層: '层', 巖: '岩', 慶: '庆', 異: '异', 報: '报',
  擁: '拥', 撻: '挞', 撈: '捞', 搖: '摇', 斕: '斓', 斷: '断', 無: '无', 時: '时',
  曉: '晓', 機: '机', 雜: '杂', 極: '极', 槍: '枪', 樹: '树', 夢: '梦', 檳: '槟',
  氣: '气', 漢: '汉', 湯: '汤', 溝: '沟', 潔: '洁', 濃: '浓', 滿: '满', 漿: '浆',
  靈: '灵', 燦: '灿', 燉: '炖', 熗: '炝', 熾: '炽', 爛: '烂', 燒: '烧', 燴: '烩',
  愛: '爱', 牽: '牵', 獨: '独', 貍: '狸', 貓: '猫', 環: '环', 畫: '画', 暢: '畅',
  盤: '盘', 碩: '硕', 禮: '礼', 禿: '秃', 種: '种', 篤: '笃', 筍: '笋', 紗: '纱',
  細: '细', 絨: '绒', 絢: '绚', 絳: '绛', 繡: '绣', 綺: '绮', 緋: '绯', 維: '维',
  綿: '绵', 綠: '绿', 緣: '缘', 網: '网', 膽: '胆', 勝: '胜', 脈: '脉', 腳: '脚',
  艷: '艳', 莧: '苋', 蘋: '苹', 薈: '荟', 蕁: '荨', 蓮: '莲', 獲: '获', 蘿: '萝',
  螢: '萤', 營: '营', 薩: '萨', 蔥: '葱', 蟲: '虫', 蝦: '虾', 蟻: '蚁', 蠶: '蚕',
  蟶: '蛏', 蛺: '蛱', 蝸: '蜗', 貝: '贝', 賽: '赛', 轟: '轰', 輻: '辐', 過: '过',
  跡: '迹', 醬: '酱', 釀: '酿', 鈴: '铃', 鋪: '铺', 鍋: '锅', 鋸: '锯', 鍬: '锹',
  長: '长', 陸: '陆', 雛: '雏', 霧: '雾', 靚: '靓', 頂: '顶', 頸: '颈', 顏: '颜',
  風: '风', 飯: '饭', 飲: '饮', 餃: '饺', 餅: '饼', 駐: '驻', 髏: '髅', 鮑: '鲍',
  鮮: '鲜', 鳥: '鸟', 鵝: '鹅', 鶴: '鹤', 鷹: '鹰', 麥: '麦', 龜: '龟', 麵: '面',
};

function foldVariants(name: string): string {
  return Array.from(name, (ch) => ALBUM_TRAD_TO_SIMP[ch] ?? ch).join('');
}

function normalizeName(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\s·・\-－_'"“”‘’()（）[\]【】]+/g, '')
    .trim();
}

/** True when `a` and `b` differ by at most 1 edit (insert, delete, or substitute). */
function isEditDistanceOne(a: string, b: string): boolean {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let diffs = 0;
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i] && ++diffs > 1) return false;
    }
    return diffs === 1;
  }
  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else if (skipped) {
      return false;
    } else {
      skipped = true;
      j++;
    }
  }
  return true;
}

/** Suggestions never resolve an ID. A user choice must go through the normal planner again. */
function suggestNames(
  tab: AlbumTab,
  raw: string,
  entries: readonly [string, Id][],
  matched: ReadonlySet<Id>,
): string[] {
  const name = foldVariants(normalizeName(raw));
  if (name.length < 2) return [];
  const knownFish = tab === 'fish' ? findFishCreatureId(name) : undefined;
  const options = new Map<Id, { label: string; rank: number }>();
  for (const [label, id] of entries) {
    if (matched.has(id)) continue;
    const candidate = foldVariants(normalizeName(label));
    const known = id === knownFish || candidate === name;
    if (!known && !isEditDistanceOne(name, candidate)) continue;
    // Prioritize known OCR variants, then a substitution over adding/removing a character.
    const rank = known ? 0 : candidate.length === name.length ? 1 : 2;
    if (rank < (options.get(id)?.rank ?? Infinity)) options.set(id, { label, rank });
  }
  return [...options.values()].sort((a, b) => a.rank - b.rank).slice(0, 6).map(({ label }) => label);
}

function resolveTab(
  tab: AlbumTab,
  results: AlbumResults,
  entries: readonly [string, Id][],
  allowFuzzy: boolean,
): { ids: Id[]; summary: AlbumTabSummary } | null {
  const result = results[tab];
  if (!result) return null;
  const { names, count } = result;
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
    throw new Error(i18n.t('album.invalid'));
  }
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(i18n.t('album.invalid'));
  }

  const byNormalized = new Map<string, Id>();
  // A folded name shared by distinct IDs must not fall through to fuzzy matching.
  const byVariant = new Map<string, Id | null>();
  const normalizedEntries: [string, Id][] = [];
  for (const [label, id] of entries) {
    const norm = normalizeName(label);
    if (!norm) continue;
    byNormalized.set(norm, id);
    const folded = foldVariants(norm);
    const previous = byVariant.get(folded);
    byVariant.set(folded, previous === undefined || previous === id ? id : null);
    normalizedEntries.push([norm, id]);
  }

  const ids = new Set<Id>();
  const unmatched: string[] = [];
  const missing: number[] = [];
  for (const [index, raw] of names.entries()) {
    const clean = normalizeName(raw);
    if (!clean) continue;
    const alias = OCR_ALIASES.get(clean);
    let matchedId = byNormalized.get(clean) ?? (alias ? byNormalized.get(alias) : undefined)
      ?? byVariant.get(foldVariants(clean));
    // Fishing lookalikes (e.g. 赤紅 → 赤魟) are only safe for incremental scans.
    if (tab === 'fish' && allowFuzzy && matchedId === undefined) {
      matchedId = findFishCreatureId(clean);
    }
    if (allowFuzzy && matchedId === undefined && clean.length >= 3) {
      // Allow short names only for one extra edge letter (z香鱼), not an interior edit.
      // Include longer competing names in the same uniqueness check before accepting it.
      const folded = foldVariants(clean);
      const edge = /^(?:[a-zA-Z](\p{Script=Han}{2,})|(\p{Script=Han}{2,})[a-zA-Z])$/u.exec(folded);
      const edgeId = edge ? byVariant.get(edge[1] ?? edge[2]) : undefined;
      let fuzzyMatch = edgeId;
      for (const [candidate, candidateId] of normalizedEntries) {
        if (candidate.length < 3 || candidateId === fuzzyMatch) continue;
        const near = edgeId === undefined
          ? isEditDistanceOne(clean, candidate)
          : isEditDistanceOne(folded, foldVariants(candidate));
        if (!near) continue;
        if (fuzzyMatch !== undefined) {
          fuzzyMatch = null;
          break;
        }
        fuzzyMatch = candidateId;
      }
      matchedId = fuzzyMatch;
    }
    if (matchedId != null) {
      ids.add(matchedId);
    } else {
      unmatched.push(raw.trim());
      missing.push(index);
    }
  }

  return {
    ids: [...ids],
    summary: {
      tab,
      matched: ids.size,
      expected: count,
      unmatched,
      suggestions: missing.flatMap((index) => {
        const raw = names[index];
        const candidates = suggestNames(tab, raw, entries, ids);
        return candidates.length ? [{ tab, index, raw, candidates }] : [];
      }),
    },
  };
}

const KNOWN_CREATURE_IDS = new Set(creatures.map((c) => c.id));

export function readCreatureCounts() {
  const owned = readKnownProgress('maapetit-creature-owned-v1', KNOWN_CREATURE_IDS);
  const counts = {} as Record<CreatureTab, { owned: number; total: number }>;
  for (const tab of CREATURE_TABS) {
    const items = creatures.filter((c) => c.kind === CREATURE_KINDS[tab]);
    counts[tab] = { owned: items.filter((c) => owned.has(c.id)).length, total: items.length };
  }
  return counts;
}

const KNOWN_CROP_IDS = new Set<Id>(CROP_CATALOG.flatMap((c) => c.fruits.map((f) => f.id)));
const KNOWN_FLOWER_IDS = new Set<Id>(
  Array.from(flowerTargets.values(), ({ family, color }) => flowerKey(family, color)),
);
const KNOWN_CUISINE_IDS = new Set<Id>(CUISINE_RECIPES.map((r) => r.id));

/** Read and normalize existing workbench progress, matching legacy ID migration and corrupt-JSON tolerance. */
function readStoredOwnedIds(
  group: AlbumStorageChange['group'],
  raw: string | null,
  knownIds: ReadonlySet<Id>,
): Set<Id> {
  if (!raw) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();

  const normalized = new Set<Id>();
  for (const item of parsed) {
    if (group === 'crop') {
      if (typeof item === 'number' && Number.isSafeInteger(item) && knownIds.has(item)) {
        normalized.add(item);
      }
      continue;
    }
    if (typeof item !== 'string') continue;
    let id = item;
    if (group === 'flower' && id === 'daisy:champagne') {
      id = 'daisy:pastel_pink';
    } else if (group === 'cuisine') {
      id = LEGACY_RECIPE_ID_MAP[id] ?? id;
    }
    if (knownIds.has(id)) {
      normalized.add(id);
    }
  }
  return normalized;
}

/**
 * Compute an album sync plan without mutating `localStorage`.
 *
 * - Incremental mode (`overwrite = false`): merges matched IDs even if individual names fail OCR,
 *   allowing unique edit-distance-1 recovery and returning unmatched diagnostics in `summaries`.
 * - Overwrite mode (`overwrite = true`): disables fuzzy edit-distance matching and requires exact
 *   count match on every scanned tab before allowing deletions, protecting manual progress.
 */
export function planAlbumSync(results: AlbumResults, overwrite: boolean): AlbumSyncPlan {
  const completedTabs = ALBUM_TABS.filter((tab) => results[tab] !== undefined);
  if (!completedTabs.length) throw new Error(i18n.t('album.empty'));

  const allowFuzzy = !overwrite;
  const creatureCatalog = (kind: string): [string, string][] =>
    creatures.filter((c) => c.kind === kind).map((c) => [c.names['zh-CN'], c.id]);

  const resolved: Partial<Record<AlbumTab, { ids: Id[]; summary: AlbumTabSummary }>> = {
    fish: resolveTab('fish', results, creatureCatalog(CREATURE_KINDS.fish), allowFuzzy) ?? undefined,
    land: resolveTab('land', results, creatureCatalog(CREATURE_KINDS.land), allowFuzzy) ?? undefined,
    star: resolveTab('star', results, creatureCatalog(CREATURE_KINDS.star), allowFuzzy) ?? undefined,
    crop:
      resolveTab(
        'crop',
        results,
        CROP_CATALOG.flatMap((c) => c.fruits.map((f) => [f.name, f.id] as [string, number])),
        allowFuzzy,
      ) ?? undefined,
    flower:
      resolveTab(
        'flower',
        results,
        Array.from(flowerTargets.values()).flatMap(({ family, color }) => {
          const iconName = getFlowerIconName(family, color);
          const id = flowerKey(family, color);
          const pairs: [string, string][] = [[iconName, id]];
          if (family === 'portulaca') {
            pairs.push([iconName.replace('大花马齿苋', '马齿苋'), id]);
          }
          return pairs;
        }),
        allowFuzzy,
      ) ?? undefined,
    dishes:
      resolveTab(
        'dishes',
        results,
        CUISINE_RECIPES.map((r) => [r.name, r.id]),
        allowFuzzy,
      ) ?? undefined,
  };

  const summaries: AlbumTabSummary[] = [];
  for (const tab of completedTabs) {
    const item = resolved[tab];
    if (item) summaries.push(item.summary);
  }

  // Overwrite safety: verify exact match on every scanned tab before allowing destructive replace.
  if (overwrite) {
    const mismatches = summaries.filter((summary) => summary.matched !== summary.expected);
    if (mismatches.length) throw new AlbumMismatchError(mismatches);
  }

  const groupSpecs: {
    group: AlbumStorageChange['group'];
    tabs: readonly AlbumTab[];
    knownIds: ReadonlySet<Id>;
  }[] = [
    { group: 'creature', tabs: CREATURE_TABS, knownIds: KNOWN_CREATURE_IDS },
    { group: 'crop', tabs: ['crop'], knownIds: KNOWN_CROP_IDS },
    { group: 'flower', tabs: ['flower'], knownIds: KNOWN_FLOWER_IDS },
    { group: 'cuisine', tabs: ['dishes'], knownIds: KNOWN_CUISINE_IDS },
  ];

  const changes: AlbumStorageChange[] = [];
  for (const spec of groupSpecs) {
    const present = spec.tabs.filter((tab) => resolved[tab] !== undefined);
    if (!present.length) continue;
    const allGroupTabsPresent = present.length === spec.tabs.length;
    const replaceGroup = overwrite && allGroupTabsPresent;
    const mergedIds = present.flatMap((tab) => resolved[tab]!.ids);
    if (!replaceGroup && mergedIds.length === 0) continue;

    const key = `maapetit-${spec.group}-owned-v1`;
    const before = localStorage.getItem(key);
    const oldSet = readStoredOwnedIds(spec.group, before, spec.knownIds);
    const nextSet = new Set<Id>(replaceGroup ? mergedIds : [...oldSet, ...mergedIds]);
    let added = 0;
    let removed = 0;
    for (const id of nextSet) if (!oldSet.has(id)) added++;
    for (const id of oldSet) if (!nextSet.has(id)) removed++;

    if (added > 0 || removed > 0) {
      changes.push({
        group: spec.group,
        key,
        before,
        next: [...nextSet],
        added,
        removed,
      });
    }
  }

  return {
    changes,
    summaries,
    completedTabs,
    totalMatched: summaries.reduce((sum, s) => sum + s.matched, 0),
    totalAdded: changes.reduce((sum, c) => sum + c.added, 0),
    totalRemoved: changes.reduce((sum, c) => sum + c.removed, 0),
    totalUnmatched: summaries.reduce((sum, s) => sum + s.unmatched.length, 0),
    overwrite,
    partial: completedTabs.length !== ALBUM_TABS.length,
  };
}

/** Commit a computed `AlbumSyncPlan` atomically to `localStorage` and notify all workbenches. */
export function commitAlbumSync(plan: AlbumSyncPlan): string {
  const written: AlbumStorageChange[] = [];
  try {
    for (const change of plan.changes) {
      localStorage.setItem(change.key, JSON.stringify(change.next));
      written.push(change);
    }
  } catch (error) {
    for (const { key, before } of written) {
      if (before === null) localStorage.removeItem(key);
      else localStorage.setItem(key, before);
    }
    throw error;
  }

  for (const { key } of plan.changes) {
    dispatchWorkbenchProgressReload(key);
  }

  return formatAlbumSyncMessage(plan);
}

export function formatAlbumSyncMessage(plan: AlbumSyncPlan): string {
  const summaryMap = new Map(plan.summaries.map((s) => [s.tab, s.matched]));
  if (plan.totalUnmatched > 0) {
    return i18n.t('album.savedWithUnmatched', {
      matched: plan.totalMatched,
      added: plan.totalAdded,
      unmatched: plan.totalUnmatched,
    });
  }
  if (plan.partial) {
    return i18n.t('album.partialSaved', {
      size: plan.completedTabs.length,
      matched: plan.totalMatched,
      added: plan.totalAdded,
    });
  }
  return i18n.t('album.saved', {
    creatures:
      (summaryMap.get('fish') ?? 0) +
      (summaryMap.get('land') ?? 0) +
      (summaryMap.get('star') ?? 0),
    crops: summaryMap.get('crop') ?? 0,
    flowers: summaryMap.get('flower') ?? 0,
    dishes: summaryMap.get('dishes') ?? 0,
  });
}

/** Direct helper for non-interactive callers/tests; refuses unconfirmed destructive removals. */
export function saveAlbum(
  results: AlbumResults,
  overwrite: boolean,
  allowRemovals = false,
): string {
  const plan = planAlbumSync(results, overwrite);
  if (plan.totalRemoved > 0 && !allowRemovals) {
    throw new Error(i18n.t('album.cancelled'));
  }
  return commitAlbumSync(plan);
}
