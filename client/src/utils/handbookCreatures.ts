import data from '@/data/handbook/creatures.json';
import { handbookName, matchesHandbookQuery, matchesProgress, type HandbookNames } from './handbook';
import { normalizeFishLookupName } from './fishRarity';

export type CreatureKind = 'fish' | 'shore' | 'insect';
export type CreatureArea = 'hexia' | 'tafa' | 'starsea';
export type CreatureAreaFilter = 'all' | CreatureArea;
export type CreatureMatchMode = 'pool' | 'exclusive';
export type CreatureSortMode = 'default' | 'missingFirst' | 'rankDesc' | 'priceDesc';
export type CreatureStarseaScope = 'any' | 'starsea-hexia' | 'starsea-tafa' | 'starsea-snow' | 'starsea';

export interface Creature {
  id: string;
  kind: CreatureKind;
  names: HandbookNames;
  description: HandbookNames;
  highlights: string[];
  sources: string[];
  habitat: string;
  where: string;
  time: string;
  weather: string;
  seasons: string[];
  rank: number;
  price: number | null;
  size: number[] | null;
  set: string | null;
  regions: string[];
}

export const creatures: readonly Creature[] = data.creatures as readonly Creature[];
export const creatureById = new Map(creatures.map((item) => [item.id, item]));
const creatureByZhName = new Map(creatures.map((item) => [item.names['zh-CN'], item]));

/**
 * Display name of a creature recorded by Chinese name (stats ledgers store OCR'd Chinese names).
 * Normalizes traditional/OCR fish variants, then follows the UI language (official Vietnamese names,
 * English fallback). Unknown names are returned unchanged.
 */
export function localizedCreatureName(zhName: string, language: string): string {
  if (language.toLowerCase().startsWith('zh')) return zhName;
  const creature = creatureByZhName.get(zhName.trim()) ?? creatureByZhName.get(normalizeFishLookupName(zhName));
  return creature ? handbookName(creature.names, language) : zhName;
}
export const creatureSets = new Map(data.sets.map((set) => [set.id, set]));
export const creatureKinds: readonly CreatureKind[] = ['fish', 'shore', 'insect'];
export const creatureAreas: readonly CreatureArea[] = ['hexia', 'tafa', 'starsea'];
export const creatureAreaFilters: readonly CreatureAreaFilter[] = ['all', 'hexia', 'tafa', 'starsea'];
export const creatureStarseaScopes: readonly CreatureStarseaScope[] = [
  'any',
  'starsea-hexia',
  'starsea-tafa',
  'starsea-snow',
  'starsea',
];

const HABITAT_ORDER: readonly string[] = [
  'sea',
  'river',
  'highlake',
  'lowlake',
  'waterfall',
  'intertidal',
  'air',
  'trees',
  'meadow',
  'flowers',
  'bushland',
  'ore',
  'crop',
  'cliff',
];

function sortHabitats(values: Iterable<string>): string[] {
  const rank = new Map(HABITAT_ORDER.map((value, index) => [value, index]));
  return [...new Set(values)].sort((a, b) => {
    const ra = rank.get(a) ?? HABITAT_ORDER.length;
    const rb = rank.get(b) ?? HABITAT_ORDER.length;
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });
}

/**
 * 钓鱼统计里的鱼名 -> 生物手册鱼类条目 id。
 *
 * 统计账本记录的是 OCR 识别出的鱼名（可能有繁简/形近字变体），先按品质目录的
 * `normalizeFishLookupName` 归一，再对齐手册里 `kind === 'fish'` 条目的中文名。
 */
const fishCreatureIdByCanonicalName = new Map<string, string>();
for (const creature of creatures) {
  if (creature.kind !== 'fish') continue;
  const canonical = normalizeFishLookupName(creature.names['zh-CN']);
  if (canonical) fishCreatureIdByCanonicalName.set(canonical, creature.id);
}

/** 查找统计鱼名对应的生物手册条目 id；未收录时返回 undefined。 */
export function findFishCreatureId(name: string): string | undefined {
  const trimmed = name?.trim();
  if (!trimmed) return undefined;
  return fishCreatureIdByCanonicalName.get(normalizeFishLookupName(trimmed))
    ?? fishCreatureIdByCanonicalName.get(trimmed);
}

export const creatureHabitats: readonly string[] = sortHabitats(creatures.map((item) => item.habitat));

const habitatsByKind: Record<'all' | CreatureKind, readonly string[]> = {
  all: creatureHabitats,
  fish: sortHabitats(creatures.filter((item) => item.kind === 'fish').map((item) => item.habitat)),
  shore: sortHabitats(creatures.filter((item) => item.kind === 'shore').map((item) => item.habitat)),
  insect: sortHabitats(creatures.filter((item) => item.kind === 'insect').map((item) => item.habitat)),
};

export function getHabitatsForKind(kind: 'all' | CreatureKind): readonly string[] {
  return habitatsByKind[kind];
}

export function creatureInArea(creature: Creature, area: CreatureAreaFilter): boolean {
  if (area === 'all') return true;
  if (area === 'starsea') return creature.where.startsWith('starsea') || creature.regions.length > 0;
  return creature.where === 'home' || creature.where === area;
}

export function matchesCreatureStarseaScope(creature: Creature, scope: string | undefined): boolean {
  if (!scope || scope === 'any') return true;
  if (scope === 'starsea-hexia') return creature.where === 'starsea-hexia' || creature.regions.includes('hexia-h83');
  if (scope === 'starsea-tafa') return creature.where === 'starsea-tafa' || creature.regions.includes('taffeh-t31');
  if (scope === 'starsea-snow') return creature.where === 'starsea-snow' || creature.regions.includes('hexia-h84');
  return creature.where === scope;
}

export function matchesCreatureSeason(
  creature: Creature,
  season: string,
  matchMode: CreatureMatchMode = 'pool',
): boolean {
  if (season === 'any') return true;
  if (matchMode === 'exclusive') return creature.seasons.includes(season);
  return !creature.seasons.length || creature.seasons.includes(season);
}

export function matchesCreatureTime(
  creature: Creature,
  time: string,
  matchMode: CreatureMatchMode = 'pool',
): boolean {
  if (time === 'any') return true;
  if (matchMode === 'exclusive') return creature.time === time;
  return creature.time === 'all' || creature.time === time;
}

export function matchesCreatureWeather(
  creature: Creature,
  weather: string,
  matchMode: CreatureMatchMode = 'pool',
): boolean {
  if (weather === 'any') return true;
  if (weather === 'clear') return creature.weather === 'all';
  if (matchMode === 'exclusive') return creature.weather === weather;
  return creature.weather === 'all' || creature.weather === weather;
}

export interface CreatureFilters {
  area: CreatureAreaFilter;
  kind: 'all' | CreatureKind;
  query: string;
  progress: 'all' | 'missing' | 'owned';
  season: string;
  time: string;
  weather: string;
  rank: string;
  habitat?: string;
  starseaScope?: string;
  matchMode?: CreatureMatchMode;
  sortBy?: CreatureSortMode;
}

export function createDefaultCreatureFilters(area: CreatureAreaFilter = 'all'): CreatureFilters {
  return {
    area,
    kind: 'all',
    query: '',
    progress: 'all',
    season: 'any',
    time: 'any',
    weather: 'any',
    rank: 'any',
    habitat: 'any',
    starseaScope: 'any',
    matchMode: 'pool',
    sortBy: 'default',
  };
}

export function sortCreatures(
  list: readonly Creature[],
  sortBy: CreatureSortMode,
  owned: ReadonlySet<string>,
): Creature[] {
  if (sortBy === 'default') return [...list];
  const copy = [...list];
  copy.sort((a, b) => {
    if (sortBy === 'missingFirst') {
      const aOwned = owned.has(a.id) ? 1 : 0;
      const bOwned = owned.has(b.id) ? 1 : 0;
      if (aOwned !== bOwned) return aOwned - bOwned;
      if (b.rank !== a.rank) return b.rank - a.rank;
      return (b.price ?? -1) - (a.price ?? -1);
    }
    if (sortBy === 'rankDesc') {
      if (b.rank !== a.rank) return b.rank - a.rank;
      if ((b.price ?? -1) !== (a.price ?? -1)) return (b.price ?? -1) - (a.price ?? -1);
      const aOwned = owned.has(a.id) ? 1 : 0;
      const bOwned = owned.has(b.id) ? 1 : 0;
      return aOwned - bOwned;
    }
    const priceDiff = (b.price ?? -1) - (a.price ?? -1);
    if (priceDiff !== 0) return priceDiff;
    return b.rank - a.rank;
  });
  return copy;
}

export function filterCreatures(
  filters: CreatureFilters,
  owned: ReadonlySet<string>,
  allowedIds?: ReadonlySet<string>,
): Creature[] {
  const habitat = filters.habitat ?? 'any';
  const matchMode = filters.matchMode ?? 'pool';
  const sortBy = filters.sortBy ?? 'default';

  const matched = creatures.filter((creature) => {
    if (allowedIds && !allowedIds.has(creature.id)) return false;
    const setName = creature.set ? creatureSets.get(creature.set)?.names : undefined;
    return creatureInArea(creature, filters.area) &&
      (filters.area !== 'starsea' || matchesCreatureStarseaScope(creature, filters.starseaScope)) &&
      (filters.kind === 'all' || creature.kind === filters.kind) &&
      (habitat === 'any' || creature.habitat === habitat) &&
      matchesProgress(filters.progress, owned.has(creature.id)) &&
      matchesCreatureSeason(creature, filters.season, matchMode) &&
      matchesCreatureTime(creature, filters.time, matchMode) &&
      matchesCreatureWeather(creature, filters.weather, matchMode) &&
      (filters.rank === 'any' || String(creature.rank) === filters.rank) &&
      matchesHandbookQuery(filters.query, ...Object.values(creature.names), ...Object.values(setName ?? {}));
  });

  return sortCreatures(matched, sortBy, owned);
}
