import type { FishingDayDoc } from '@/components/FishingReportPanel';

function parseIsoMillis(value?: string | null): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

interface SessionOrderKey {
  hasTs: number;
  ms: number;
  dayKey: string;
  idx: number;
}

export interface RunningSessionLike {
  status?: string;
  started_at?: string | null;
  updated_at?: string | null;
  ended_at?: string | null;
}

export interface RunningDayDocLike {
  sessions?: RunningSessionLike[];
}

function sessionOrderKey(dayKey: string, idx: number, entry: RunningSessionLike): SessionOrderKey {
  for (const field of ['started_at', 'updated_at', 'ended_at'] as const) {
    const ms = parseIsoMillis(entry[field]);
    if (ms !== null) {
      return { hasTs: 1, ms, dayKey, idx };
    }
  }
  return { hasTs: 0, ms: 0, dayKey, idx };
}

function compareOrderKey(a: SessionOrderKey, b: SessionOrderKey): number {
  if (a.hasTs !== b.hasTs) return a.hasTs - b.hasTs;
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.dayKey !== b.dayKey) return a.dayKey < b.dayKey ? -1 : 1;
  return a.idx - b.idx;
}

/**
 * 兜底收敛遗留的 `running` 场次：
 * 同一账本中只允许时间上最新的一条场次保持 `running`；
 * 若已存在更新的钓鱼记录，则将更早未终止的 `running` 场次统一视为 `interrupted`（异常中断），
 * 并在缺少 `ended_at` 时回退使用 `updated_at` 或 `started_at`。
 */
export function reconcileStaleRunningDays<TDay extends RunningDayDocLike = FishingDayDoc>(
  days?: Record<string, TDay> | null,
): Record<string, TDay> {
  if (!days) return {};

  let newestKey: SessionOrderKey | null = null;
  let newestDayKey = '';
  let newestIdx = -1;
  let hasAnyRunning = false;

  for (const [dayKey, dayDoc] of Object.entries(days)) {
    const sessions = dayDoc?.sessions;
    if (!Array.isArray(sessions)) continue;
    for (let idx = 0; idx < sessions.length; idx += 1) {
      const entry = sessions[idx];
      if (!entry) continue;
      if (entry.status === 'running') {
        hasAnyRunning = true;
      }
      const key = sessionOrderKey(dayKey, idx, entry);
      if (newestKey === null || compareOrderKey(key, newestKey) > 0) {
        newestKey = key;
        newestDayKey = dayKey;
        newestIdx = idx;
      }
    }
  }

  if (!hasAnyRunning || newestKey === null) {
    return days;
  }

  let changedAny = false;
  const normalized: Record<string, TDay> = {};

  for (const [dayKey, dayDoc] of Object.entries(days)) {
    const sessions = dayDoc?.sessions;
    if (!Array.isArray(sessions) || sessions.length === 0) {
      normalized[dayKey] = dayDoc;
      continue;
    }

    let dayChanged = false;
    const nextSessions = sessions.map((entry, idx) => {
      if (!entry || entry.status !== 'running') {
        return entry;
      }
      if (dayKey === newestDayKey && idx === newestIdx) {
        return entry;
      }
      dayChanged = true;
      const hasEnded = typeof entry.ended_at === 'string' && entry.ended_at.trim().length > 0;
      const fallbackEnded =
        (typeof entry.updated_at === 'string' && entry.updated_at.trim()) ||
        (typeof entry.started_at === 'string' && entry.started_at.trim()) ||
        null;
      return {
        ...entry,
        status: 'interrupted',
        ended_at: hasEnded ? entry.ended_at : fallbackEnded,
      };
    }) as TDay['sessions'];

    if (dayChanged) {
      changedAny = true;
      normalized[dayKey] = {
        ...dayDoc,
        sessions: nextSessions,
      };
    } else {
      normalized[dayKey] = dayDoc;
    }
  }

  return changedAny ? normalized : days;
}
