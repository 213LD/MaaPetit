import { ALBUM_TABS, type AlbumResults, type AlbumSuggestion, type AlbumTab } from './albumProgress';

const KEY = 'maapetit-album-corrections-v1';
const LIMIT = 100;

type Correction = { tab: AlbumTab; raw: string; label: string };

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function readCorrections(): Correction[] {
  try {
    const data = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(data)) return [];
    return data.slice(-LIMIT).filter((item) => ALBUM_TABS.includes(item?.tab)
      && validName(item.raw) && validName(item.label));
  } catch {
    return [];
  }
}

export function correctionCount(): number {
  return readCorrections().length;
}

export function clearCorrections(): void {
  localStorage.removeItem(KEY);
}

// Only remember confirmed, unambiguous rows. Never persist the scan, session or progress here.
export function rememberChoices(results: AlbumResults, rows: AlbumSuggestion[], choices: ReadonlyMap<number, string>): void {
  let saved = readCorrections();
  for (const [index, label] of choices) {
    const { tab, raw } = rows[index];
    if (!validName(raw) || !validName(label) || results[tab]?.names.filter((v) => v === raw).length !== 1) continue;
    saved = saved.filter((item) => item.tab !== tab || item.raw !== raw);
    saved.push({ tab, raw, label });
  }
  localStorage.setItem(KEY, JSON.stringify(saved.slice(-LIMIT)));
}

// Only reapply a choice still offered by the live catalog, never over an automatic match.
export function recallChoices(results: AlbumResults, rows: AlbumSuggestion[]) {
  const saved = readCorrections();
  const hits: (Correction & { index: number })[] = [];
  for (const { tab, raw, index, candidates } of rows) {
    const matches = saved.filter((item) => item.tab === tab && item.raw === raw);
    if (matches.length !== 1 || !candidates.includes(matches[0].label)) continue;
    if (results[tab]?.names.filter((v) => v === raw).length !== 1) continue;
    hits.push({ ...matches[0], index });
  }
  // Two OCR strings can point to the same name. Leave both for manual review in that case.
  return hits.filter((hit) => !hits.some((other) => other !== hit
    && other.tab === hit.tab && other.label === hit.label));
}
