import type {
  FishingDayDoc,
  FishingHourlyBucket,
  FishingLastCatch,
  FishingMode,
  FishingSessionEntry,
  FishingStatsResponse,
} from '@/components/FishingReportPanel';
import { petitServerDayKey } from '@/stores/accountStateStore';
import { creatures } from '@/utils/handbookCreatures';
import {
  getFishRarity,
  normalizeFishLookupName,
  raritySortRank,
  type FishRarity,
} from '@/utils/fishRarity';
import { calculateCatchRatePct } from '@/utils/fishingStats';

/** 估算系数：参考图鉴基础/最高售价的 0.8 折算实际平均售价 */
export const ESTIMATED_PRICE_FACTOR = 0.8;
/** 《星布谷地》服务器时钟偏移（UTC+8），与 petitServerDayKey / daily.clock 保持一致 */
const PETIT_SERVER_OFFSET_MS = 8 * 60 * 60 * 1000;

function toServerDate(ms: number): Date {
  return new Date(ms + PETIT_SERVER_OFFSET_MS);
}

const FISH_PRICE_MAP = (() => {
  const map = new Map<string, number>();
  for (const item of creatures) {
    if (item.kind !== 'fish' || typeof item.price !== 'number' || item.price <= 0) {
      continue;
    }
    const candidates = [item.names['zh-CN'], item.names['zh-TW'], item.names.en];
    for (const raw of candidates) {
      if (!raw) continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      map.set(trimmed, item.price);
      map.set(trimmed.toLowerCase(), item.price);
      const normalized = normalizeFishLookupName(trimmed);
      if (normalized) {
        map.set(normalized, item.price);
      }
    }
  }
  return map;
})();

export function lookupFishHandbookPrice(name: string): number | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const direct = FISH_PRICE_MAP.get(trimmed);
  if (direct !== undefined) return direct;
  const normalized = normalizeFishLookupName(trimmed);
  if (normalized) {
    const byNorm = FISH_PRICE_MAP.get(normalized);
    if (byNorm !== undefined) return byNorm;
  }
  const byLower = FISH_PRICE_MAP.get(trimmed.toLowerCase());
  return byLower ?? null;
}

export interface OverlaySpeciesItem {
  name: string;
  count: number;
  rarity: FishRarity;
  radiantCount: number;
  estimatedRevenue: number | null;
  hasPrice: boolean;
}

export interface OverlayDisplaySpeciesItem {
  key: string;
  name: string;
  count: number;
  rarity: FishRarity;
  isRadiant: boolean;
  estimatedRevenue: number | null;
  hasPrice: boolean;
}

/**
 * 将同鱼种里的焕彩/炫彩渔获与普通渔获拆分为独立条目：
 * 例如账本记录「太阳鱼 total=11, radiant=1」时，拆分为「焕彩·太阳鱼 ×1」与「太阳鱼 ×10」，
 * 避免炫彩鱼与普通鱼混在一起造成数量误解。
 */
export function splitRadiantOverlaySpecies(
  species: readonly OverlaySpeciesItem[],
): OverlayDisplaySpeciesItem[] {
  const radiantRows: OverlayDisplaySpeciesItem[] = [];
  const regularRows: OverlayDisplaySpeciesItem[] = [];

  for (const item of species) {
    if (item.count <= 0) continue;
    const radiantQty = Math.min(item.count, Math.max(0, Math.round(item.radiantCount)));
    const regularQty = Math.max(0, item.count - radiantQty);
    const unitPrice = item.hasPrice ? lookupFishHandbookPrice(item.name) : null;
    const unitEst =
      unitPrice !== null
        ? unitPrice * ESTIMATED_PRICE_FACTOR
        : item.estimatedRevenue !== null && item.count > 0
          ? item.estimatedRevenue / item.count
          : null;

    if (radiantQty > 0) {
      radiantRows.push({
        key: `${item.name}::radiant`,
        name: item.name,
        count: radiantQty,
        rarity: item.rarity,
        isRadiant: true,
        estimatedRevenue: unitEst !== null ? Math.round(unitEst * radiantQty) : null,
        hasPrice: item.hasPrice,
      });
    }

    if (regularQty > 0) {
      regularRows.push({
        key: `${item.name}::regular`,
        name: item.name,
        count: regularQty,
        rarity: item.rarity,
        isRadiant: false,
        estimatedRevenue: unitEst !== null ? Math.round(unitEst * regularQty) : null,
        hasPrice: item.hasPrice,
      });
    }
  }

  const sortRows = (a: OverlayDisplaySpeciesItem, b: OverlayDisplaySpeciesItem) => {
    const rDiff = raritySortRank(a.rarity) - raritySortRank(b.rarity);
    if (rDiff !== 0) return rDiff;
    if (b.count !== a.count) return b.count - a.count;
    return (b.estimatedRevenue ?? 0) - (a.estimatedRevenue ?? 0);
  };

  radiantRows.sort(sortRows);
  regularRows.sort(sortRows);
  return [...radiantRows, ...regularRows];
}

export interface OverlayHourSlot {
  hour: number;
  hourKey: string;
  label: string;
  rangeLabel: string;
  catches: number;
  activeSecs: number;
  cph: number;
  /** 本时段按有效采样折算的预估每小时效率（当前小时为实时预估，历史小时为累计滚动均值参考） */
  estimatedCph: number;
  /** 本时段估算失败数（跑鱼 + 超时，按场次跨小时时长比例分配） */
  failures: number;
  isCurrent: boolean;
}

export interface OverlayPrevHourSummary {
  rangeLabel: string;
  catches: number;
  activeMins: number;
  cph: number;
}

export interface OverlayCurHourSummary {
  rangeLabel: string;
  catches: number;
  elapsedMins: number;
  cph: number;
}

export interface OverlayLastCatchInfo {
  timeLabel: string;
  name: string;
  rarity: FishRarity;
  radiant: boolean;
  castNo: number;
}

export type FishingOverlayDataScope = 'session' | 'today';

export interface OverlaySessionMeta {
  sessionId: string;
  dayKey: string;
  mode: FishingMode;
  modeLabel: string;
  status: string;
  isRunning: boolean;
  startedAtLabel: string;
  durationSecs: number;
  durationLabel: string;
  appVersion: string | null;
  deltaVsAvgPct: number | null;
  isToday: boolean;
}

export interface FishingOverlayViewModel {
  dayKey: string;
  dateBadge: string;
  isLiveSession: boolean;
  sessionsCount: number;
  totalCatches: number;
  totalCasts: number;
  avgCastsPerSession: number;
  primaryMode: FishingMode;
  primaryModeLabel: string;
  primaryModeCatches: number;
  primaryModeDurationLabel: string;
  primaryModeCph: number;
  catchRatePct: number;
  escaped: number;
  timeouts: number;
  estimatedRevenue: number;
  avgRevenuePerFish: number;
  hasAnyPricedFish: boolean;
  prevHour: OverlayPrevHourSummary | null;
  curHour: OverlayCurHourSummary | null;
  hourlySlots: OverlayHourSlot[];
  rarityCounts: {
    gold: number;
    purple: number;
    radiant: number;
    normal: number;
    total: number;
  };
  speciesCount: number;
  species: OverlaySpeciesItem[];
  lastCatch: OverlayLastCatchInfo | null;
  dataScope?: FishingOverlayDataScope;
  activeSession?: OverlaySessionMeta | null;
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

const MODE_SHORT_LABELS: Record<FishingMode, string> = {
  coastal: '海岸',
  bazaar_bridge: '街市',
  inland_lake: '鱼塘',
  spot: '定点',
  assist: '常驻',
};

function formatDateBadge(dayKey: string): string {
  const parts = dayKey.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return `${dayKey} · 06:00起`;
  }
  const [y, m, d] = parts;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const mm = String(m).padStart(2, '0');
  const dd = String(d).padStart(2, '0');
  const wk = WEEKDAY_ZH[dt.getUTCDay()] ?? '';
  return `${mm}-${dd} ${wk} · 06:00起`;
}

function formatCompactDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}`;
  }
  if (mins > 0) {
    return `${mins}分`;
  }
  return `${safe}秒`;
}

function gameDayHourOrder(hour: number): number {
  return (hour - 6 + 24) % 24;
}

function formatHourRange(hour: number): { short: string; full: string } {
  const h1 = String(hour).padStart(2, '0');
  const h2 = String((hour + 1) % 24).padStart(2, '0');
  return {
    short: `${h1}-${h2}`,
    full: `${h1}:00-${h2}:00`,
  };
}

/** 将 `[startMs, endMs)` 按服务器小时边界拆分为连续段，供渔获与失败数按时长比例分摊复用。 */
function splitSessionIntoHourlySegments(
  startMs: number,
  endMs: number,
): { hour: number; wallMs: number }[] {
  const segments: { hour: number; wallMs: number }[] = [];
  let cursor = startMs;
  while (cursor < endMs && segments.length < 25) {
    const dt = toServerDate(cursor);
    const nextHourServerMs = Date.UTC(
      dt.getUTCFullYear(),
      dt.getUTCMonth(),
      dt.getUTCDate(),
      dt.getUTCHours() + 1,
      0,
      0,
      0,
    );
    const segEnd = Math.min(endMs, nextHourServerMs - PETIT_SERVER_OFFSET_MS);
    const wallMs = Math.max(0, segEnd - cursor);
    if (wallMs > 0) {
      segments.push({ hour: dt.getUTCHours(), wallMs });
    }
    cursor = segEnd;
  }
  return segments;
}

/**
 * 兼容旧账本（无 session.hourly 字段）时，根据场次起止时间把渔获与活跃时长按比例分配到跨过的小时槽中。
 */
function buildHourlyMapFromDay(dayDoc?: FishingDayDoc): Map<number, FishingHourlyBucket> {
  const merged = new Map<number, FishingHourlyBucket>();
  const addBucket = (hour: number, catches: number, activeSecs: number) => {
    if (hour < 0 || hour > 23) return;
    if (catches <= 0 && activeSecs <= 0) return;
    const prev = merged.get(hour) ?? { catches: 0, active_secs: 0 };
    prev.catches += catches;
    prev.active_secs += activeSecs;
    merged.set(hour, prev);
  };

  if (dayDoc?.hourly && Object.keys(dayDoc.hourly).length > 0) {
    for (const [k, v] of Object.entries(dayDoc.hourly)) {
      const hour = Number(k);
      if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && v) {
        addBucket(hour, Math.max(0, Number(v.catches) || 0), Math.max(0, Number(v.active_secs) || 0));
      }
    }
    return merged;
  }

  for (const session of dayDoc?.sessions ?? []) {
    if (session.hourly && Object.keys(session.hourly).length > 0) {
      for (const [k, v] of Object.entries(session.hourly)) {
        const hour = Number(k);
        if (Number.isInteger(hour) && hour >= 0 && hour <= 23 && v) {
          addBucket(hour, Math.max(0, Number(v.catches) || 0), Math.max(0, Number(v.active_secs) || 0));
        }
      }
      continue;
    }

    const startMs = Date.parse(session.started_at);
    if (Number.isNaN(startMs)) continue;
    const endRaw = session.ended_at || session.updated_at || session.started_at;
    const endMs = Math.max(startMs, Date.parse(endRaw) || startMs);
    const catches = Math.max(0, session.catches ?? 0);
    const activeSecs = Math.max(0, session.duration_secs ?? 0);
    if (catches <= 0 && activeSecs <= 0) continue;

    if (endMs <= startMs + 1000) {
      addBucket(toServerDate(startMs).getUTCHours(), catches, activeSecs);
      continue;
    }

    const segments = splitSessionIntoHourlySegments(startMs, endMs);

    const totalWall = segments.reduce((sum, s) => sum + s.wallMs, 0);
    if (totalWall <= 0) {
      addBucket(toServerDate(startMs).getUTCHours(), catches, activeSecs);
      continue;
    }

    let remainingCatches = catches;
    let remainingSecs = activeSecs;
    segments.forEach((seg, idx) => {
      const ratio = seg.wallMs / totalWall;
      const isLast = idx === segments.length - 1;
      const segCatches = isLast ? remainingCatches : Math.round(catches * ratio);
      const segSecs = isLast ? remainingSecs : Math.round(activeSecs * ratio);
      remainingCatches = Math.max(0, remainingCatches - segCatches);
      remainingSecs = Math.max(0, remainingSecs - segSecs);
      addBucket(seg.hour, Math.max(0, segCatches), Math.max(0, segSecs));
    });
  }

  return merged;
}

/**
 * 根据当日场次起止时间把跑鱼 + 超时失败数按活跃比例分配到各小时槽，供灵动岛折线图展示时段失败趋势。
 */
function buildHourlyFailureMapFromDay(dayDoc?: FishingDayDoc): Map<number, number> {
  const failuresByHour = new Map<number, number>();
  const addFailure = (hour: number, count: number) => {
    if (hour < 0 || hour > 23 || count <= 0) return;
    failuresByHour.set(hour, (failuresByHour.get(hour) ?? 0) + count);
  };

  for (const session of dayDoc?.sessions ?? []) {
    const sessionFails = Math.max(0, (session.escaped ?? 0) + (session.timeouts ?? 0));
    if (sessionFails <= 0) continue;

    if (session.hourly && Object.keys(session.hourly).length > 0) {
      const entries = Object.entries(session.hourly)
        .map(([k, v]) => ({
          hour: Number(k),
          weight: Math.max(0, Number(v?.active_secs) || 0) || Math.max(0, Number(v?.catches) || 0),
        }))
        .filter((e) => Number.isInteger(e.hour) && e.hour >= 0 && e.hour <= 23 && e.weight > 0);
      const totalWeight = entries.reduce((sum, e) => sum + e.weight, 0);
      if (totalWeight > 0) {
        let remaining = sessionFails;
        entries.forEach((entry, idx) => {
          const share =
            idx === entries.length - 1
              ? remaining
              : Math.min(remaining, Math.round((sessionFails * entry.weight) / totalWeight));
          remaining = Math.max(0, remaining - share);
          addFailure(entry.hour, share);
        });
        continue;
      }
    }

    const startMs = Date.parse(session.started_at);
    if (Number.isNaN(startMs)) continue;
    const endRaw = session.ended_at || session.updated_at || session.started_at;
    const endMs = Math.max(startMs, Date.parse(endRaw) || startMs);
    if (endMs <= startMs + 1000) {
      addFailure(toServerDate(startMs).getUTCHours(), sessionFails);
      continue;
    }

    const segments = splitSessionIntoHourlySegments(startMs, endMs);
    const totalWall = segments.reduce((sum, s) => sum + s.wallMs, 0);
    if (totalWall <= 0) {
      addFailure(toServerDate(startMs).getUTCHours(), sessionFails);
      continue;
    }
    let remaining = sessionFails;
    segments.forEach((seg, idx) => {
      const share =
        idx === segments.length - 1
          ? remaining
          : Math.min(remaining, Math.round((sessionFails * seg.wallMs) / totalWall));
      remaining = Math.max(0, remaining - share);
      addFailure(seg.hour, share);
    });
  }

  return failuresByHour;
}

function formatClockTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    const match = iso.match(/(\d{2}:\d{2}:\d{2})/);
    return match ? match[1] : '';
  }
  const dt = toServerDate(ms);
  return `${String(dt.getUTCHours()).padStart(2, '0')}:${String(dt.getUTCMinutes()).padStart(2, '0')}:${String(dt.getUTCSeconds()).padStart(2, '0')}`;
}

function resolveLastCatch(dayDoc?: FishingDayDoc): OverlayLastCatchInfo | null {
  let latest: FishingLastCatch | null = dayDoc?.last_catch ?? null;
  if (!latest) {
    for (const s of dayDoc?.sessions ?? []) {
      if (s.last_catch?.time && (!latest || s.last_catch.time >= latest.time)) {
        latest = s.last_catch;
      }
    }
  }
  if (latest?.time) {
    const name = latest.name?.trim() || '未知鱼种';
    return {
      timeLabel: formatClockTime(latest.time),
      name,
      rarity: getFishRarity(name, latest.rarity),
      radiant: Boolean(latest.radiant),
      castNo: Math.max(0, latest.cast_no ?? 0),
    };
  }

  // 旧账本无 last_catch 时，回退显示最近活跃场次的更新时间与竿数
  const sessions = dayDoc?.sessions ?? [];
  let latestSession: FishingSessionEntry | null = null;
  for (const s of sessions) {
    const stamp = s.updated_at || s.ended_at || s.started_at;
    const prevStamp = latestSession?.updated_at || latestSession?.ended_at || latestSession?.started_at || '';
    if (stamp && stamp >= prevStamp) {
      latestSession = s;
    }
  }
  if (!latestSession || (latestSession.catches ?? 0) <= 0) {
    return null;
  }
  const fishEntries = Object.entries(latestSession.fish ?? {}).sort((a, b) => b[1] - a[1]);
  const fallbackName = fishEntries[0]?.[0] ?? '最新渔获';
  const stamp = latestSession.updated_at || latestSession.ended_at || latestSession.started_at;
  return {
    timeLabel: formatClockTime(stamp),
    name: fallbackName,
    rarity: getFishRarity(fallbackName, latestSession.fish_rarity?.[fallbackName]),
    radiant: false,
    castNo: Math.max(latestSession.casts ?? 0, latestSession.catches ?? 0),
  };
}

function pickPrimaryMode(dayDoc?: FishingDayDoc): {
  mode: FishingMode;
  catches: number;
  durationSecs: number;
} {
  const validModes: FishingMode[] = ['coastal', 'bazaar_bridge', 'inland_lake', 'spot', 'assist'];
  const sessions = dayDoc?.sessions ?? [];
  const runningSession = [...sessions].reverse().find((s) => s.status === 'running');
  const byMode = dayDoc?.summary?.by_mode ?? {};

  if (runningSession && validModes.includes(runningSession.mode as FishingMode)) {
    const mode = runningSession.mode as FishingMode;
    const bucket = byMode[mode];
    if (bucket) {
      return { mode, catches: bucket.catches ?? 0, durationSecs: bucket.duration_secs ?? 0 };
    }
    return {
      mode,
      catches: runningSession.catches ?? 0,
      durationSecs: runningSession.duration_secs ?? 0,
    };
  }

  let bestMode: FishingMode = 'coastal';
  let bestCatches = -1;
  let bestDuration = 0;
  for (const mode of validModes) {
    const bucket = byMode[mode];
    if (!bucket) continue;
    if ((bucket.catches ?? 0) > bestCatches) {
      bestMode = mode;
      bestCatches = bucket.catches ?? 0;
      bestDuration = bucket.duration_secs ?? 0;
    }
  }
  if (bestCatches < 0) {
    return {
      mode: 'coastal',
      catches: dayDoc?.summary?.catches ?? 0,
      durationSecs: dayDoc?.summary?.duration_secs ?? 0,
    };
  }
  return { mode: bestMode, catches: bestCatches, durationSecs: bestDuration };
}

export function buildFishingOverlayViewModel(
  response: FishingStatsResponse | null,
  now: Date = new Date(),
): FishingOverlayViewModel {
  const dayKey = petitServerDayKey(now.getTime());
  const dayDoc = response?.stats?.days?.[dayKey];
  const summary = dayDoc?.summary;
  const sessions = dayDoc?.sessions ?? [];
  const isLiveSession = sessions.some((s) => s.status === 'running');

  const sessionsCount = summary?.sessions ?? sessions.length;
  const totalCatches = summary?.catches ?? 0;
  const totalCasts = summary?.casts ?? 0;
  const escaped = summary?.escaped ?? 0;
  const timeouts = summary?.timeouts ?? 0;
  const avgCastsPerSession =
    sessionsCount > 0 ? Math.round((totalCasts / sessionsCount) * 10) / 10 : 0;
  const catchRatePct = calculateCatchRatePct(totalCatches, totalCasts, 1);

  const primary = pickPrimaryMode(dayDoc);
  const primaryModeCph =
    primary.durationSecs >= 30 && primary.catches > 0
      ? Math.round((primary.catches / (primary.durationSecs / 3600)) * 10) / 10
      : 0;

  // 鱼种明细与预估收益（按图鉴最高售价 × 0.8）
  const fishMap = dayDoc?.fish ?? {};
  const fishRarityMap = dayDoc?.fish_rarity ?? {};
  const radiantMap = dayDoc?.radiant_fish ?? {};

  let estimatedRevenue = 0;
  let hasAnyPricedFish = false;
  const species: OverlaySpeciesItem[] = [];

  for (const [name, count] of Object.entries(fishMap)) {
    if (!count || count <= 0) continue;
    const rarity = getFishRarity(name, fishRarityMap[name]);
    const unitPrice = lookupFishHandbookPrice(name);
    const rev =
      unitPrice !== null ? Math.round(unitPrice * ESTIMATED_PRICE_FACTOR * count) : null;
    if (rev !== null) {
      estimatedRevenue += rev;
      hasAnyPricedFish = true;
    }
    species.push({
      name,
      count,
      rarity,
      radiantCount: Math.max(0, radiantMap[name] ?? 0),
      estimatedRevenue: rev,
      hasPrice: unitPrice !== null,
    });
  }

  species.sort((a, b) => {
    const rDiff = raritySortRank(a.rarity) - raritySortRank(b.rarity);
    if (rDiff !== 0) return rDiff;
    if (b.count !== a.count) return b.count - a.count;
    return (b.estimatedRevenue ?? 0) - (a.estimatedRevenue ?? 0);
  });

  const avgRevenuePerFish =
    totalCatches > 0 && hasAnyPricedFish
      ? Math.round((estimatedRevenue / totalCatches) * 10) / 10
      : 0;

  const goldCount = Math.max(0, summary?.gold_rarity_catches ?? 0);
  const purpleCount = Math.max(0, summary?.purple_catches ?? 0);
  const radiantCount = Math.max(0, summary?.radiant_catches ?? 0);
  const normalCount = Math.max(0, totalCatches - goldCount - purpleCount);

  // 分小时统计（游戏日 06:00 起，按服务器 UTC+8 划分）
  const curHourNum = toServerDate(now.getTime()).getUTCHours();
  const prevHourNum = (curHourNum + 23) % 24;
  const hourlyMap = buildHourlyMapFromDay(dayDoc);
  const hourlyFailureMap = buildHourlyFailureMapFromDay(dayDoc);

  const hourlySlots: OverlayHourSlot[] = [];
  for (const [hour, bucket] of hourlyMap.entries()) {
    const { short, full } = formatHourRange(hour);
    const cph =
      bucket.active_secs >= 30 && bucket.catches > 0
        ? Math.round((bucket.catches / (bucket.active_secs / 3600)) * 10) / 10
        : 0;
    hourlySlots.push({
      hour,
      hourKey: String(hour).padStart(2, '0'),
      label: short,
      rangeLabel: full,
      catches: bucket.catches,
      activeSecs: bucket.active_secs,
      cph,
      estimatedCph: cph,
      failures: hourlyFailureMap.get(hour) ?? 0,
      isCurrent: hour === curHourNum,
    });
  }
  hourlySlots.sort((a, b) => gameDayHourOrder(a.hour) - gameDayHourOrder(b.hour));

  // 为每个小时槽补齐平滑预估效率基线（累计滚动活跃折算速率，便于与单小时瞬时效率对比走势）
  let cumulativeCatches = 0;
  let cumulativeSecs = 0;
  for (const slot of hourlySlots) {
    cumulativeCatches += slot.catches;
    cumulativeSecs += slot.activeSecs;
    if (cumulativeSecs >= 30 && cumulativeCatches > 0) {
      slot.estimatedCph =
        Math.round((cumulativeCatches / (cumulativeSecs / 3600)) * 10) / 10;
    } else {
      slot.estimatedCph = slot.cph;
    }
  }

  const prevBucket = hourlyMap.get(prevHourNum);
  const prevHour: OverlayPrevHourSummary | null =
    prevBucket && (prevBucket.catches > 0 || prevBucket.active_secs > 0)
      ? {
          rangeLabel: formatHourRange(prevHourNum).full,
          catches: prevBucket.catches,
          activeMins: Math.max(1, Math.round(prevBucket.active_secs / 60)),
          cph:
            prevBucket.active_secs >= 30 && prevBucket.catches > 0
              ? Math.round((prevBucket.catches / (prevBucket.active_secs / 3600)) * 10) / 10
              : 0,
        }
      : null;

  const curBucket = hourlyMap.get(curHourNum);
  const curElapsedMins = Math.max(1, Math.round((curBucket?.active_secs ?? 0) / 60));
  const curHour: OverlayCurHourSummary | null =
    curBucket && (curBucket.catches > 0 || curBucket.active_secs > 0)
      ? {
          rangeLabel: formatHourRange(curHourNum).full,
          catches: curBucket.catches,
          elapsedMins: curElapsedMins,
          cph:
            curBucket.active_secs >= 30 && curBucket.catches > 0
              ? Math.round((curBucket.catches / (curBucket.active_secs / 3600)) * 10) / 10
              : 0,
        }
      : null;

  return {
    dayKey,
    dateBadge: formatDateBadge(dayKey),
    isLiveSession,
    sessionsCount,
    totalCatches,
    totalCasts,
    avgCastsPerSession,
    primaryMode: primary.mode,
    primaryModeLabel: MODE_SHORT_LABELS[primary.mode],
    primaryModeCatches: primary.catches,
    primaryModeDurationLabel: formatCompactDuration(primary.durationSecs),
    primaryModeCph,
    catchRatePct,
    escaped,
    timeouts,
    estimatedRevenue,
    avgRevenuePerFish,
    hasAnyPricedFish,
    prevHour,
    curHour,
    hourlySlots,
    rarityCounts: {
      gold: goldCount,
      purple: purpleCount,
      radiant: radiantCount,
      normal: normalCount,
      total: totalCatches,
    },
    speciesCount: species.length,
    species,
    lastCatch: resolveLastCatch(dayDoc),
  };
}

function normalizeOverlayMode(raw?: string | null): FishingMode {
  if (
    raw === 'coastal' ||
    raw === 'bazaar_bridge' ||
    raw === 'inland_lake' ||
    raw === 'spot' ||
    raw === 'assist'
  ) {
    return raw;
  }
  return 'spot';
}

function normalizeSessionVersion(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (cleaned.length >= 2 && (cleaned[0] === 'v' || cleaned[0] === 'V') && /\d/.test(cleaned[1])) {
    cleaned = cleaned.slice(1);
  }
  cleaned = cleaned.slice(0, 32).trim();
  return cleaned || null;
}

function formatSessionStartedLabel(startedAt: string, sessionDayKey: string, todayKey: string): string {
  const ms = Date.parse(startedAt);
  if (Number.isFinite(ms)) {
    const dt = toServerDate(ms);
    const hh = String(dt.getUTCHours()).padStart(2, '0');
    const min = String(dt.getUTCMinutes()).padStart(2, '0');
    if (sessionDayKey === todayKey) {
      return `${hh}:${min}`;
    }
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${min}`;
  }
  const match = startedAt.match(/(\d{2}:\d{2})/);
  return match ? match[1] : sessionDayKey.slice(5);
}

interface PickedSession {
  dayKey: string;
  dayDoc: FishingDayDoc;
  session: FishingSessionEntry;
}

function sessionTimestamp(session: FishingSessionEntry): number {
  const raw = session.started_at || session.updated_at || session.ended_at || '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function pickLatestSessionForOverlay(
  response: FishingStatsResponse | null,
  todayKey: string,
): PickedSession | null {
  const days = response?.stats?.days;
  if (!days) return null;

  // 1. Prefer an actively running session (today first, then any day).
  const todayDoc = days[todayKey];
  if (todayDoc?.sessions?.length) {
    const runningToday = [...todayDoc.sessions].reverse().find((s) => s.status === 'running');
    if (runningToday) {
      return { dayKey: todayKey, dayDoc: todayDoc, session: runningToday };
    }
  }

  let runningAny: PickedSession | null = null;
  let latestToday: PickedSession | null = null;
  let latestAny: PickedSession | null = null;

  const sortedDayKeys = Object.keys(days).sort();
  for (const dk of sortedDayKeys) {
    const doc = days[dk];
    const sessions = doc?.sessions ?? [];
    for (const s of sessions) {
      if ((s.casts ?? 0) <= 0 && (s.catches ?? 0) <= 0 && s.status !== 'running') {
        continue;
      }
      const candidate: PickedSession = { dayKey: dk, dayDoc: doc, session: s };
      if (s.status === 'running') {
        if (!runningAny || sessionTimestamp(s) >= sessionTimestamp(runningAny.session)) {
          runningAny = candidate;
        }
      }
      if (dk === todayKey) {
        if (!latestToday || sessionTimestamp(s) >= sessionTimestamp(latestToday.session)) {
          latestToday = candidate;
        }
      }
      if (!latestAny || sessionTimestamp(s) >= sessionTimestamp(latestAny.session)) {
        latestAny = candidate;
      }
    }
  }

  return runningAny ?? latestToday ?? latestAny;
}

function computeDeltaVsHistoricalAvg(
  response: FishingStatsResponse | null,
  target: PickedSession,
  targetCph: number,
): number | null {
  if (targetCph <= 0 || !response?.stats?.days) return null;
  const targetMode = normalizeOverlayMode(target.session.mode);

  let sameModeCatches = 0;
  let sameModeSecs = 0;
  let allOtherCatches = 0;
  let allOtherSecs = 0;

  for (const [dk, doc] of Object.entries(response.stats.days)) {
    for (const s of doc?.sessions ?? []) {
      if (
        dk === target.dayKey &&
        s.session_id === target.session.session_id &&
        s.started_at === target.session.started_at
      ) {
        continue;
      }
      const dur = Math.max(0, s.duration_secs ?? 0);
      const catches = Math.max(0, s.catches ?? 0);
      if (dur < 30 || catches <= 0) continue;
      allOtherCatches += catches;
      allOtherSecs += dur;
      if (normalizeOverlayMode(s.mode) === targetMode) {
        sameModeCatches += catches;
        sameModeSecs += dur;
      }
    }
  }

  const baseCatches = sameModeSecs >= 30 ? sameModeCatches : allOtherCatches;
  const baseSecs = sameModeSecs >= 30 ? sameModeSecs : allOtherSecs;
  if (baseSecs < 30 || baseCatches <= 0) return null;
  const baseCph = baseCatches / (baseSecs / 3600);
  if (baseCph <= 0) return null;
  return Math.round(((targetCph - baseCph) / baseCph) * 1000) / 10;
}

/**
 * 构建支持「单次自动化钓鱼 (`session`)」与「今日汇总 (`today`)」双维度的悬浮窗视图模型。
 * 原有 `buildFishingOverlayViewModel` 保持不变，供经典悬浮窗继续使用。
 */
export function buildFishingOverlayViewModelForScope(
  response: FishingStatsResponse | null,
  scope: FishingOverlayDataScope,
  now: Date = new Date(),
): FishingOverlayViewModel {
  const todayKey = petitServerDayKey(now.getTime());
  const picked = pickLatestSessionForOverlay(response, todayKey);

  if (scope === 'today') {
    const todayVm = buildFishingOverlayViewModel(response, now);
    if (!picked) {
      return { ...todayVm, dataScope: 'today', activeSession: null };
    }
    const mode = normalizeOverlayMode(picked.session.mode);
    const dur = Math.max(0, picked.session.duration_secs ?? 0);
    const sessionCph =
      dur >= 30 && (picked.session.catches ?? 0) > 0
        ? Math.round(((picked.session.catches ?? 0) / (dur / 3600)) * 10) / 10
        : 0;
    return {
      ...todayVm,
      dataScope: 'today',
      activeSession: {
        sessionId: picked.session.session_id,
        dayKey: picked.dayKey,
        mode,
        modeLabel: MODE_SHORT_LABELS[mode],
        status: picked.session.status,
        isRunning: picked.session.status === 'running',
        startedAtLabel: formatSessionStartedLabel(picked.session.started_at, picked.dayKey, todayKey),
        durationSecs: dur,
        durationLabel: formatCompactDuration(dur),
        appVersion: normalizeSessionVersion(picked.session.app_version),
        deltaVsAvgPct: computeDeltaVsHistoricalAvg(response, picked, sessionCph),
        isToday: picked.dayKey === todayKey,
      },
    };
  }

  if (!picked) {
    const empty = buildFishingOverlayViewModel(null, now);
    return {
      ...empty,
      dayKey: todayKey,
      dateBadge: formatDateBadge(todayKey),
      dataScope: 'session',
      activeSession: null,
    };
  }

  const { session, dayDoc, dayKey } = picked;
  const mode = normalizeOverlayMode(session.mode);
  const totalCatches = Math.max(0, session.catches ?? 0);
  const totalCasts = Math.max(0, session.casts ?? 0);
  const escaped = Math.max(0, session.escaped ?? 0);
  const timeouts = Math.max(0, session.timeouts ?? 0);
  const durationSecs = Math.max(0, session.duration_secs ?? 0);
  const catchRatePct = calculateCatchRatePct(totalCatches, totalCasts, 1);
  const primaryModeCph =
    durationSecs >= 30 && totalCatches > 0
      ? Math.round((totalCatches / (durationSecs / 3600)) * 10) / 10
      : 0;

  const fishMap = session.fish ?? {};
  const fishRarityMap = { ...(dayDoc.fish_rarity ?? {}), ...(session.fish_rarity ?? {}) };
  const radiantMap = session.radiant_fish ?? {};

  let estimatedRevenue = 0;
  let hasAnyPricedFish = false;
  const species: OverlaySpeciesItem[] = [];
  let namedGold = 0;
  let namedPurple = 0;

  for (const [name, count] of Object.entries(fishMap)) {
    if (!count || count <= 0) continue;
    const rarity = getFishRarity(name, fishRarityMap[name]);
    if (rarity === 'gold') namedGold += count;
    else if (rarity === 'purple') namedPurple += count;
    const unitPrice = lookupFishHandbookPrice(name);
    const rev =
      unitPrice !== null ? Math.round(unitPrice * ESTIMATED_PRICE_FACTOR * count) : null;
    if (rev !== null) {
      estimatedRevenue += rev;
      hasAnyPricedFish = true;
    }
    species.push({
      name,
      count,
      rarity,
      radiantCount: Math.max(0, radiantMap[name] ?? 0),
      estimatedRevenue: rev,
      hasPrice: unitPrice !== null,
    });
  }

  species.sort((a, b) => {
    const rDiff = raritySortRank(a.rarity) - raritySortRank(b.rarity);
    if (rDiff !== 0) return rDiff;
    if (b.count !== a.count) return b.count - a.count;
    return (b.estimatedRevenue ?? 0) - (a.estimatedRevenue ?? 0);
  });

  const avgRevenuePerFish =
    totalCatches > 0 && hasAnyPricedFish
      ? Math.round((estimatedRevenue / totalCatches) * 10) / 10
      : 0;

  const goldCount = Math.max(namedGold, Math.max(0, session.gold_rarity_catches ?? 0));
  const purpleCount = Math.max(namedPurple, Math.max(0, session.purple_catches ?? 0));
  const radiantFromMap = Object.values(radiantMap).reduce((sum, n) => sum + Math.max(0, n || 0), 0);
  const radiantCount = Math.max(radiantFromMap, Math.max(0, session.radiant_catches ?? 0));
  const normalCount = Math.max(0, totalCatches - goldCount - purpleCount);

  const syntheticSessionDay: FishingDayDoc = {
    sessions: [session],
    hourly: session.hourly,
    last_catch: session.last_catch,
    fish: session.fish,
    fish_rarity: fishRarityMap,
    radiant_fish: session.radiant_fish,
  };

  const curHourNum = toServerDate(now.getTime()).getUTCHours();
  const prevHourNum = (curHourNum + 23) % 24;
  const hourlyMap = buildHourlyMapFromDay(syntheticSessionDay);
  const hourlyFailureMap = buildHourlyFailureMapFromDay(syntheticSessionDay);

  const hourlySlots: OverlayHourSlot[] = [];
  for (const [hour, bucket] of hourlyMap.entries()) {
    const { short, full } = formatHourRange(hour);
    const cph =
      bucket.active_secs >= 30 && bucket.catches > 0
        ? Math.round((bucket.catches / (bucket.active_secs / 3600)) * 10) / 10
        : 0;
    hourlySlots.push({
      hour,
      hourKey: String(hour).padStart(2, '0'),
      label: short,
      rangeLabel: full,
      catches: bucket.catches,
      activeSecs: bucket.active_secs,
      cph,
      estimatedCph: cph,
      failures: hourlyFailureMap.get(hour) ?? 0,
      isCurrent: dayKey === todayKey && hour === curHourNum,
    });
  }
  hourlySlots.sort((a, b) => gameDayHourOrder(a.hour) - gameDayHourOrder(b.hour));

  let cumulativeCatches = 0;
  let cumulativeSecs = 0;
  for (const slot of hourlySlots) {
    cumulativeCatches += slot.catches;
    cumulativeSecs += slot.activeSecs;
    if (cumulativeSecs >= 30 && cumulativeCatches > 0) {
      slot.estimatedCph =
        Math.round((cumulativeCatches / (cumulativeSecs / 3600)) * 10) / 10;
    } else {
      slot.estimatedCph = slot.cph;
    }
  }

  const prevBucket = dayKey === todayKey ? hourlyMap.get(prevHourNum) : undefined;
  const prevHour: OverlayPrevHourSummary | null =
    prevBucket && (prevBucket.catches > 0 || prevBucket.active_secs > 0)
      ? {
          rangeLabel: formatHourRange(prevHourNum).full,
          catches: prevBucket.catches,
          activeMins: Math.max(1, Math.round(prevBucket.active_secs / 60)),
          cph:
            prevBucket.active_secs >= 30 && prevBucket.catches > 0
              ? Math.round((prevBucket.catches / (prevBucket.active_secs / 3600)) * 10) / 10
              : 0,
        }
      : null;

  const latestSlot = hourlySlots[hourlySlots.length - 1];
  const curBucket = dayKey === todayKey ? hourlyMap.get(curHourNum) : undefined;
  const effectiveCurBucket = curBucket ?? (latestSlot ? { catches: latestSlot.catches, active_secs: latestSlot.activeSecs } : undefined);
  const effectiveCurHourNum = curBucket ? curHourNum : latestSlot?.hour ?? curHourNum;
  const curHour: OverlayCurHourSummary | null =
    effectiveCurBucket && (effectiveCurBucket.catches > 0 || effectiveCurBucket.active_secs > 0)
      ? {
          rangeLabel: formatHourRange(effectiveCurHourNum).full,
          catches: effectiveCurBucket.catches,
          elapsedMins: Math.max(1, Math.round(effectiveCurBucket.active_secs / 60)),
          cph:
            effectiveCurBucket.active_secs >= 30 && effectiveCurBucket.catches > 0
              ? Math.round((effectiveCurBucket.catches / (effectiveCurBucket.active_secs / 3600)) * 10) / 10
              : 0,
        }
      : null;

  const startedAtLabel = formatSessionStartedLabel(session.started_at, dayKey, todayKey);
  const durationLabel = formatCompactDuration(durationSecs);
  const appVersion = normalizeSessionVersion(session.app_version);

  return {
    dayKey,
    dateBadge: `${MODE_SHORT_LABELS[mode]} · ${startedAtLabel}`,
    isLiveSession: session.status === 'running',
    sessionsCount: 1,
    totalCatches,
    totalCasts,
    avgCastsPerSession: totalCasts,
    primaryMode: mode,
    primaryModeLabel: MODE_SHORT_LABELS[mode],
    primaryModeCatches: totalCatches,
    primaryModeDurationLabel: durationLabel,
    primaryModeCph,
    catchRatePct,
    escaped,
    timeouts,
    estimatedRevenue,
    avgRevenuePerFish,
    hasAnyPricedFish,
    prevHour,
    curHour,
    hourlySlots,
    rarityCounts: {
      gold: goldCount,
      purple: purpleCount,
      radiant: radiantCount,
      normal: normalCount,
      total: totalCatches,
    },
    speciesCount: species.length,
    species,
    lastCatch: resolveLastCatch(syntheticSessionDay),
    dataScope: 'session',
    activeSession: {
      sessionId: session.session_id,
      dayKey,
      mode,
      modeLabel: MODE_SHORT_LABELS[mode],
      status: session.status,
      isRunning: session.status === 'running',
      startedAtLabel,
      durationSecs,
      durationLabel,
      appVersion,
      deltaVsAvgPct: computeDeltaVsHistoricalAvg(response, picked, primaryModeCph),
      isToday: dayKey === todayKey,
    },
  };
}
