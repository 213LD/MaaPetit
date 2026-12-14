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
import { reconcileStaleRunningDays } from '@/utils/fishingSessionStatus';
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

export interface OverlayHourSlot {
  hour: number;
  hourKey: string;
  label: string;
  rangeLabel: string;
  catches: number;
  activeSecs: number;
  cph: number;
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
  const normalizedDays = reconcileStaleRunningDays(response?.stats?.days);
  const dayDoc = normalizedDays[dayKey];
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
      isCurrent: hour === curHourNum,
    });
  }
  hourlySlots.sort((a, b) => gameDayHourOrder(a.hour) - gameDayHourOrder(b.hour));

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
