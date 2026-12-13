import { describe, expect, it } from 'vitest';
import type { FishingDayDoc } from '@/components/FishingReportPanel';
import { reconcileStaleRunningDays } from '@/utils/fishingSessionStatus';

function makeSession(overrides: Partial<FishingDayDoc['sessions'][number]>) {
  return {
    id: 'id-1',
    session_id: 's1',
    mode: 'coastal' as const,
    started_at: '2026-04-17T10:00:00+08:00',
    updated_at: '2026-04-17T10:15:00+08:00',
    ended_at: null,
    duration_secs: 900,
    status: 'running',
    casts: 10,
    catches: 10,
    gold_catches: 0,
    new_catches: 0,
    eats: 0,
    escaped: 0,
    timeouts: 0,
    ...overrides,
  };
}

describe('reconcileStaleRunningDays', () => {
  it('marks older same-day running sessions as interrupted and backfills ended_at', () => {
    const days: Record<string, FishingDayDoc> = {
      '2026-04-17': {
        sessions: [
          makeSession({
            id: '2026-04-17-s1',
            session_id: 's1',
            started_at: '2026-04-17T09:00:00+08:00',
            updated_at: '2026-04-17T09:20:00+08:00',
            status: 'running',
          }),
          makeSession({
            id: '2026-04-17-s2',
            session_id: 's2',
            started_at: '2026-04-17T11:00:00+08:00',
            updated_at: '2026-04-17T11:05:00+08:00',
            status: 'running',
          }),
        ],
      },
    };

    const result = reconcileStaleRunningDays(days);
    const sessions = result['2026-04-17'].sessions;
    expect(sessions[0].status).toBe('interrupted');
    expect(sessions[0].ended_at).toBe('2026-04-17T09:20:00+08:00');
    expect(sessions[1].status).toBe('running');
    expect(sessions[1].ended_at).toBeNull();
  });

  it('marks cross-day stale running session as interrupted when a newer completed session exists', () => {
    const days: Record<string, FishingDayDoc> = {
      '2026-04-16': {
        sessions: [
          makeSession({
            id: '2026-04-16-crash',
            session_id: 'crash',
            started_at: '2026-04-16T22:00:00+08:00',
            updated_at: undefined,
            ended_at: null,
            status: 'running',
          }),
        ],
      },
      '2026-04-17': {
        sessions: [
          makeSession({
            id: '2026-04-17-done',
            session_id: 'done',
            started_at: '2026-04-17T08:00:00+08:00',
            ended_at: '2026-04-17T08:30:00+08:00',
            status: 'completed',
          }),
        ],
      },
    };

    const result = reconcileStaleRunningDays(days);
    expect(result['2026-04-16'].sessions[0].status).toBe('interrupted');
    expect(result['2026-04-16'].sessions[0].ended_at).toBe('2026-04-16T22:00:00+08:00');
    expect(result['2026-04-17'].sessions[0].status).toBe('completed');
  });

  it('keeps the original object reference when only the single newest session is running', () => {
    const days: Record<string, FishingDayDoc> = {
      '2026-04-17': {
        sessions: [
          makeSession({
            id: '2026-04-17-done',
            session_id: 'done',
            started_at: '2026-04-17T08:00:00+08:00',
            ended_at: '2026-04-17T08:30:00+08:00',
            status: 'completed',
          }),
          makeSession({
            id: '2026-04-17-live',
            session_id: 'live',
            started_at: '2026-04-17T09:00:00+08:00',
            ended_at: null,
            status: 'running',
          }),
        ],
      },
    };

    const result = reconcileStaleRunningDays(days);
    expect(result).toBe(days);
    expect(result['2026-04-17'].sessions[1].status).toBe('running');
  });
});
