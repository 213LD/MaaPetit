export interface AggregatorFavorite {
  itemName: string;
  catalogCategory?: string;
  catalogQuality?: string;
}

const STORAGE_KEY = 'maapetit.aggregator.favorites';
export const MAX_FAVORITES = 500;

const truncateCodePoints = (value: string, max: number) => Array.from(value).slice(0, max).join('');

function formatFavoriteName(value: string): string {
  return truncateCodePoints(value.normalize('NFKC').trim().replace(/\s+/g, ' '), 64);
}

export function normalizeFavoriteName(value: string): string {
  return formatFavoriteName(value).toLocaleLowerCase();
}

function sanitizeFavorite(value: unknown): AggregatorFavorite | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.itemName !== 'string') return null;
  const itemName = formatFavoriteName(raw.itemName);
  if (!itemName) return null;
  const favorite: AggregatorFavorite = { itemName };
  if (typeof raw.catalogCategory === 'string' && raw.catalogCategory.trim()) {
    favorite.catalogCategory = truncateCodePoints(raw.catalogCategory.trim(), 32);
  }
  if (typeof raw.catalogQuality === 'string' && raw.catalogQuality.trim()) {
    favorite.catalogQuality = truncateCodePoints(raw.catalogQuality.trim(), 32);
  }
  return favorite;
}

function sanitizeFavorites(value: unknown): AggregatorFavorite[] {
  if (!Array.isArray(value)) return [];
  const unique = new Map<string, AggregatorFavorite>();
  for (const candidate of value) {
    const favorite = sanitizeFavorite(candidate);
    if (!favorite) continue;
    const key = normalizeFavoriteName(favorite.itemName);
    if (!unique.has(key)) unique.set(key, favorite);
    if (unique.size >= MAX_FAVORITES) break;
  }
  return [...unique.values()];
}

export function loadAggregatorFavorites(): AggregatorFavorite[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? sanitizeFavorites(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function saveAggregatorFavorites(favorites: AggregatorFavorite[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sanitizeFavorites(favorites)));
  } catch {
    // Keep the page usable when storage is unavailable.
  }
}

export function isAggregatorFavorite(favorites: readonly AggregatorFavorite[], itemName: string): boolean {
  const key = normalizeFavoriteName(itemName);
  return Boolean(key) && favorites.some((favorite) => normalizeFavoriteName(favorite.itemName) === key);
}

/** Store only the product name and its catalog labels, never listing or publisher identity. */
export function toggleAggregatorFavorite(
  favorites: readonly AggregatorFavorite[],
  item: { itemName: string; catalogCategory?: string | null; catalogQuality?: string | null },
): AggregatorFavorite[] {
  const sanitized = sanitizeFavorites(favorites);
  const name = formatFavoriteName(item.itemName);
  if (!name) return sanitized;
  const key = normalizeFavoriteName(name);
  if (isAggregatorFavorite(sanitized, name)) {
    const next = sanitized.filter((favorite) => normalizeFavoriteName(favorite.itemName) !== key);
    saveAggregatorFavorites(next);
    return next;
  }
  if (sanitized.length >= MAX_FAVORITES) return sanitized;
  const next = sanitizeFavorites([{
        itemName: name,
        ...(item.catalogCategory ? { catalogCategory: item.catalogCategory } : {}),
        ...(item.catalogQuality ? { catalogQuality: item.catalogQuality } : {}),
      }, ...sanitized]);
  saveAggregatorFavorites(next);
  return next;
}
