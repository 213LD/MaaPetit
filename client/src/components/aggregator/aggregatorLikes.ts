const STORAGE_PREFIX = 'maapetit.aggregator.liked-items.';
const MAX_STORED_LIKES = 2_000;

export function aggregatorLikeKey(channel: string, id: string | number): string {
  return `${channel}:${String(id).slice(0, 128)}`;
}

function storageKey(clientToken: string): string {
  return `${STORAGE_PREFIX}${clientToken.slice(0, 128)}`;
}

export function loadAggregatorLikes(clientToken: string): Set<string> {
  try {
    const raw = localStorage.getItem(storageKey(clientToken));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((value): value is string => typeof value === 'string').slice(-MAX_STORED_LIKES));
  } catch {
    return new Set();
  }
}

export function saveAggregatorLikes(clientToken: string, likes: ReadonlySet<string>): boolean {
  try {
    localStorage.setItem(storageKey(clientToken), JSON.stringify([...likes].slice(-MAX_STORED_LIKES)));
    return true;
  } catch {
    return false;
  }
}

export function setAggregatorLikeState(
  current: ReadonlySet<string>,
  key: string,
  isLiked: boolean,
): Set<string> {
  const next = new Set(current);
  if (isLiked) next.add(key);
  else next.delete(key);
  return next;
}

export function optimisticAggregatorLikeCount(current: number, wasLiked: boolean): { next: number; appliedDelta: number } {
  const next = Math.max(0, current + (wasLiked ? -1 : 1));
  return { next, appliedDelta: next - current };
}

export function rollbackAggregatorLikeCount(current: number, appliedDelta: number): number {
  return Math.max(0, current - appliedDelta);
}
