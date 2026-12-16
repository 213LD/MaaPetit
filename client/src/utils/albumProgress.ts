import i18n from '@/i18n';
import { dispatchWorkbenchProgressReload } from '@/hooks/useSaveWorkbenchProgress';
import { creatures } from './handbookCreatures';
import { CROP_CATALOG } from './cropPlantingData';
import { CUISINE_RECIPES, LEGACY_RECIPE_ID_MAP } from './cuisineRecipes';
import { flowerTargets } from './handbookFlowers';
import { flowerKey, getFlowerIconName } from './flowerHybrid';

export type AlbumTab = 'fish' | 'land' | 'star' | 'crop' | 'flower' | 'dishes';
export type AlbumSectionKey = 'creature' | 'plant' | 'dishes';
export type AlbumResults = Partial<Record<AlbumTab, { count: number; names: string[] }>>;

export const ALBUM_TABS: readonly AlbumTab[] = ['fish', 'land', 'star', 'crop', 'flower', 'dishes'];
export const ALBUM_SECTIONS: readonly { key: AlbumSectionKey; tabs: readonly AlbumTab[] }[] = [
  { key: 'creature', tabs: ['fish', 'land', 'star'] },
  { key: 'plant', tabs: ['crop', 'flower'] },
  { key: 'dishes', tabs: ['dishes'] },
];

type Id = number | string;

export interface AlbumTabSummary {
  tab: AlbumTab;
  matched: number;
  expected: number;
  unmatched: string[];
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
  const normalizedEntries: [string, Id][] = [];
  for (const [label, id] of entries) {
    const norm = normalizeName(label);
    if (!norm) continue;
    byNormalized.set(norm, id);
    normalizedEntries.push([norm, id]);
  }

  const ids = new Set<Id>();
  const unmatched: string[] = [];
  for (const raw of names) {
    const clean = normalizeName(raw);
    if (!clean) continue;
    const alias = OCR_ALIASES.get(clean);
    let matchedId = byNormalized.get(clean) ?? (alias ? byNormalized.get(normalizeName(alias)) : undefined);
    if (allowFuzzy && matchedId === undefined && clean.length >= 3) {
      let fuzzyMatch: Id | undefined;
      let ambiguous = false;
      for (const [candidate, candidateId] of normalizedEntries) {
        if (candidate.length >= 3 && isEditDistanceOne(clean, candidate)) {
          if (fuzzyMatch !== undefined && fuzzyMatch !== candidateId) {
            ambiguous = true;
            break;
          }
          fuzzyMatch = candidateId;
        }
      }
      if (!ambiguous && fuzzyMatch !== undefined) {
        matchedId = fuzzyMatch;
      }
    }
    if (matchedId !== undefined) {
      ids.add(matchedId);
    } else {
      unmatched.push(raw.trim());
    }
  }

  return {
    ids: [...ids],
    summary: {
      tab,
      matched: ids.size,
      expected: count,
      unmatched,
    },
  };
}

const KNOWN_CREATURE_IDS = new Set<Id>(creatures.map((c) => c.id));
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
    fish: resolveTab('fish', results, creatureCatalog('fish'), allowFuzzy) ?? undefined,
    land: resolveTab('land', results, creatureCatalog('insect'), allowFuzzy) ?? undefined,
    star: resolveTab('star', results, creatureCatalog('shore'), allowFuzzy) ?? undefined,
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
    for (const summary of summaries) {
      if (summary.matched !== summary.expected) {
        throw new Error(
          i18n.t('album.mismatch', {
            tab: i18n.t(`album.${summary.tab}`),
            found: summary.matched,
            expected: summary.expected,
          }),
        );
      }
    }
  }

  const groupSpecs: {
    group: AlbumStorageChange['group'];
    tabs: readonly AlbumTab[];
    knownIds: ReadonlySet<Id>;
  }[] = [
    { group: 'creature', tabs: ['fish', 'land', 'star'], knownIds: KNOWN_CREATURE_IDS },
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
