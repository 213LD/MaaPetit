import { describe, expect, it } from 'vitest';
import {
  resolveQqStatsAccount,
  resolveQqStatsScope,
  selectQqStatsInstance,
  selectQqStatsSessions,
  statsContainsAccount,
} from '@/utils/qqStatsReport';
import type {
  FishingSessionEntry,
  FishingStatsResponse,
} from '@/utils/fishingStats';

function session(
  id: string,
  status: string,
  run: string | undefined,
  startedAt = '2026-12-17T00:00:00+08:00',
  taskId = 7,
): FishingSessionEntry {
  return {
    id,
    session_id: id,
    mode: 'coastal',
    started_at: startedAt,
    duration_secs: 0,
    status,
    casts: 0,
    catches: 0,
    gold_catches: 0,
    new_catches: 0,
    eats: 0,
    escaped: 0,
    timeouts: 0,
    meta: run ? { maa_run_id: run, maa_task_id: taskId } : { maa_task_id: taskId },
  };
}

const activeRunStartedAt = Date.parse('2026-12-17T00:00:00+08:00');

const stats: FishingStatsResponse = {
  selected_key: 'default',
  accounts: [],
  stats: {
    schema_version: 1,
    scope: 'default',
    account_key: 'default',
    days: {
      '2026-12-17': {
        sessions: [
          session('current', 'running', 'run-current'),
          session('stale', 'running', 'run-old'),
          session('finished', 'completed', 'run-current'),
        ],
      },
      '2026-12-16': {
        sessions: [session('yesterday', 'completed', 'run-yesterday')],
      },
    },
  },
};

describe('Bot fishing report session selection', () => {
  it('progress is limited to the active auto-flow run', () => {
    const selected = selectQqStatsSessions(
      'progress',
      stats,
      'run-current',
      activeRunStartedAt,
      [7],
      '2026-12-17',
    );
    expect(selected.map((entry) => entry.id)).toEqual(['current']);
  });

  it('progress is empty when no auto-flow is active', () => {
    expect(
      selectQqStatsSessions('progress', stats, undefined, undefined, [], '2026-12-17'),
    ).toEqual([]);
  });

  it('falls back to the run start time for journals without maa_run_id', () => {
    const legacy: FishingStatsResponse = {
      ...stats,
      stats: {
        ...stats.stats,
        days: {
          '2026-12-17': {
            sessions: [
              session('active-legacy', 'running', undefined, '2026-12-17T00:01:00+08:00'),
              session('stale-legacy', 'running', undefined, '2026-12-16T23:50:00+08:00'),
              session('other-run', 'running', 'run-old', '2026-12-17T00:01:00+08:00'),
            ],
          },
        },
      },
    };
    const selected = selectQqStatsSessions(
      'progress',
      legacy,
      'run-current',
      activeRunStartedAt,
      [7],
      '2026-12-17',
    );
    expect(selected.map((entry) => entry.id)).toEqual(['active-legacy']);
  });

  it('progress excludes sessions from another native task in the same run', () => {
    const withTask: FishingStatsResponse = {
      ...stats,
      stats: {
        ...stats.stats,
        days: {
          '2026-12-17': {
            sessions: [
              session('task-7', 'running', 'run-current', '2026-12-17T00:00:00+08:00', 7),
              session('task-9', 'running', 'run-current', '2026-12-17T00:00:00+08:00', 9),
            ],
          },
        },
      },
    };
    const selected = selectQqStatsSessions(
      'progress',
      withTask,
      'run-current',
      activeRunStartedAt,
      [7],
      '2026-12-17',
    );
    expect(selected.map((entry) => entry.id)).toEqual(['task-7']);
  });

  it('summary includes every session of the current game day only', () => {
    const selected = selectQqStatsSessions(
      'summary',
      stats,
      'run-current',
      activeRunStartedAt,
      [7],
      '2026-12-17',
    );
    expect(selected.map((entry) => entry.id)).toEqual(['current', 'stale', 'finished']);
  });

  it('single-account mode explicitly targets default even with a cached UID', () => {
    expect(resolveQqStatsAccount(false, 'CN:102337275')).toBe('default');
  });

  it('prefers the detected account, then an explicit non-default selection, and never guesses when missing', () => {
    expect(resolveQqStatsAccount(true, 'CN:102337275', 'CN:102337276')).toBe('CN:102337275');
    expect(resolveQqStatsAccount(true, null, 'CN:102337276')).toBe('CN:102337276');
    expect(resolveQqStatsAccount(true, '   ', 'CN:102337276')).toBe('CN:102337276');
    expect(resolveQqStatsAccount(true, null, 'default')).toBeNull();
    expect(resolveQqStatsAccount(true, null)).toBeNull();
    expect(resolveQqStatsAccount(true, '   ')).toBeNull();
    expect(resolveQqStatsAccount(false, 'CN:102337275', 'CN:102337276')).toBe('default');
  });

  it('freezes the game day at query time across the 06:00 reset', () => {
    const beforeReset = resolveQqStatsScope(
      'summary',
      false,
      'CN:102337275',
      undefined,
      undefined,
      Date.parse('2026-12-17T05:59:00+08:00'),
    );
    const afterReset = resolveQqStatsScope(
      'summary',
      false,
      'CN:102337275',
      undefined,
      undefined,
      Date.parse('2026-12-17T06:01:00+08:00'),
    );
    expect(beforeReset?.gameDay).toBe('2026-12-16');
    expect(afterReset?.gameDay).toBe('2026-12-17');
    expect(beforeReset?.accountKey).toBe('default');
  });

  it('progress follows the running instance even when another tab is foregrounded', () => {
    const instances = [
      { id: 'idle', isRunning: false },
      { id: 'running', isRunning: true, activeRunId: 'run-1' },
    ];
    expect(selectQqStatsInstance('progress', instances, 'idle')?.id).toBe('running');
    expect(selectQqStatsInstance('summary', instances, 'idle')?.id).toBe('idle');
    expect(selectQqStatsInstance('progress', instances, 'running')?.id).toBe('running');
  });

  it('rejects a scoped account that is no longer present in stats.accounts', () => {
    const response: FishingStatsResponse = {
      ...stats,
      accounts: [
        { key: 'CN:102337276', uid: '102337276', label: 'UID 102337276', days_count: 1, updated_at: null },
      ],
    };
    expect(statsContainsAccount(response, 'CN:102337276')).toBe(true);
    expect(statsContainsAccount(response, 'CN:102337275')).toBe(false);
    expect(statsContainsAccount(stats, 'default')).toBe(false);
  });

  it('refuses to create a scope when multi-account mode cannot identify the account', () => {
    expect(
      resolveQqStatsScope('summary', true, null, undefined, undefined, Date.parse('2026-12-17T12:00:00+08:00')),
    ).toBeNull();
  });
});
