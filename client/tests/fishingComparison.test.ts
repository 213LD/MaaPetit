import { describe, expect, it } from 'vitest';
import type { FishingStatsResponse } from '@/utils/fishingStats';
import {
  buildSessionPairComparison,
  buildVersionComparison,
  compareAppVersionDesc,
  extractComparableSessions,
  formatAppVersionTag,
  LEGACY_VERSION_KEY,
  normalizeAppVersionTag,
} from '@/utils/fishingComparison';
import { buildFishingOverlayViewModelForScope } from '@/utils/fishingOverlayStats';

function buildMultiVersionStats(): FishingStatsResponse {
  return {
    selected_key: 'default',
    accounts: [{ key: 'default', label: '默认记录', days_count: 2 }],
    stats: {
      schema_version: 1,
      scope: 'fishing_stats',
      account_key: 'default',
      days: {
        '2026-12-15': {
          summary: {
            sessions: 2,
            casts: 160,
            catches: 130,
            escaped: 18,
            timeouts: 12,
            duration_secs: 5400,
          },
          fish: { 沙丁鱼: 100, 虹鳟: 30 },
          sessions: [
            {
              id: 's-legacy',
              session_id: 's-legacy',
              mode: 'coastal',
              started_at: '2026-12-15T09:00:00+08:00',
              ended_at: '2026-12-15T09:30:00+08:00',
              duration_secs: 1800,
              status: 'completed',
              casts: 60,
              catches: 45,
              gold_catches: 0,
              new_catches: 0,
              eats: 0,
              escaped: 10,
              timeouts: 5,
              fish: { 沙丁鱼: 45 },
            },
            {
              id: 's-b7',
              session_id: 's-b7',
              mode: 'coastal',
              app_version: '0.2.6-beta.7',
              started_at: '2026-12-15T14:00:00+08:00',
              ended_at: '2026-12-15T15:00:00+08:00',
              duration_secs: 3600,
              status: 'completed',
              casts: 100,
              catches: 85,
              gold_catches: 1,
              purple_catches: 10,
              new_catches: 0,
              eats: 1,
              escaped: 8,
              timeouts: 7,
              fish: { 沙丁鱼: 55, 虹鳟: 30 },
            },
          ],
        },
        '2026-12-16': {
          summary: {
            sessions: 2,
            casts: 180,
            catches: 168,
            escaped: 6,
            timeouts: 6,
            duration_secs: 5400,
          },
          fish: { 沙丁鱼: 120, 虹鳟: 40, 青衣鱼: 8 },
          radiant_fish: { 青衣鱼: 1 },
          sessions: [
            {
              id: 's-b8-lake',
              session_id: 's-b8-lake',
              mode: 'inland_lake',
              app_version: '0.2.6-beta.8',
              started_at: '2026-12-16T08:00:00+08:00',
              ended_at: '2026-12-16T08:30:00+08:00',
              duration_secs: 1800,
              status: 'completed',
              casts: 50,
              catches: 44,
              gold_catches: 0,
              new_catches: 0,
              eats: 0,
              escaped: 3,
              timeouts: 3,
              fish: { 沙丁鱼: 44 },
            },
            {
              id: 's-b8-live',
              session_id: 's-b8-live',
              mode: 'coastal',
              app_version: 'v0.2.6-beta.8',
              started_at: '2026-12-16T10:00:00+08:00',
              updated_at: '2026-12-16T11:00:00+08:00',
              duration_secs: 3600,
              status: 'running',
              casts: 130,
              catches: 124,
              gold_catches: 2,
              gold_rarity_catches: 8,
              purple_catches: 40,
              radiant_catches: 1,
              new_catches: 0,
              eats: 2,
              escaped: 3,
              timeouts: 3,
              fish: { 沙丁鱼: 76, 虹鳟: 40, 青衣鱼: 8 },
              radiant_fish: { 青衣鱼: 1 },
              hourly: {
                '10': { catches: 124, active_secs: 3600 },
              },
              last_catch: {
                time: '2026-12-16T10:59:30+08:00',
                name: '青衣鱼',
                rarity: 'gold',
                radiant: true,
                cast_no: 130,
              },
            },
          ],
        },
      },
    },
  };
}

describe('fishingComparison & single-session overlay scope', () => {
  it('normalizes and sorts semver app versions descending with legacy last', () => {
    expect(normalizeAppVersionTag(' v0.2.6-beta.8 ')).toBe('0.2.6-beta.8');
    expect(formatAppVersionTag('0.2.6-beta.8')).toBe('v0.2.6-beta.8');
    expect(normalizeAppVersionTag('')).toBeNull();

    const sorted = [
      LEGACY_VERSION_KEY,
      '0.2.6-beta.7',
      '0.2.6-beta.10',
      '0.2.6',
      '0.2.6-beta.8',
      '0.2.5',
    ].sort(compareAppVersionDesc);

    expect(sorted).toEqual([
      '0.2.6',
      '0.2.6-beta.10',
      '0.2.6-beta.8',
      '0.2.6-beta.7',
      '0.2.5',
      LEGACY_VERSION_KEY,
    ]);
  });

  it('builds single-session overlay view model separately from today summary', () => {
    const now = new Date('2026-12-16T11:05:00+08:00');
    const stats = buildMultiVersionStats();

    const sessionVm = buildFishingOverlayViewModelForScope(stats, 'session', now);
    const todayVm = buildFishingOverlayViewModelForScope(stats, 'today', now);

    // Single session only counts the live coastal run (124 catches), whereas today sums both sessions (168).
    expect(sessionVm.dataScope).toBe('session');
    expect(sessionVm.totalCatches).toBe(124);
    expect(sessionVm.totalCasts).toBe(130);
    expect(sessionVm.primaryMode).toBe('coastal');
    expect(sessionVm.primaryModeCph).toBeCloseTo(124.0, 1);
    expect(sessionVm.activeSession?.appVersion).toBe('0.2.6-beta.8');
    expect(sessionVm.activeSession?.isRunning).toBe(true);
    // Historical coastal average is (45+85) / 1.5h = 86.7/h -> 124 is ~+43.1% higher.
    expect(sessionVm.activeSession?.deltaVsAvgPct).toBeGreaterThan(40);

    expect(todayVm.dataScope).toBe('today');
    expect(todayVm.totalCatches).toBe(168);
    expect(todayVm.sessionsCount).toBe(2);
  });

  it('extracts comparable sessions and builds A vs B pair metrics with lower-is-better failRate', () => {
    const stats = buildMultiVersionStats();
    const coastalSessions = extractComparableSessions(stats, { modeFilter: 'coastal' });
    expect(coastalSessions.map((s) => s.id)).toEqual(['s-b8-live', 's-b7', 's-legacy']);
    expect(coastalSessions[0].isBestCph).toBe(true);
    expect(coastalSessions[0].appVersion).toBe('0.2.6-beta.8');
    expect(coastalSessions[2].appVersion).toBeNull();

    const pair = buildSessionPairComparison(coastalSessions[0], coastalSessions[1]);
    expect(pair.sameMode).toBe(true);
    expect(pair.sameVersion).toBe(false);

    const cphMetric = pair.metrics.find((m) => m.key === 'cph')!;
    expect(cphMetric.valueA).toBeCloseTo(124.0, 1);
    expect(cphMetric.valueB).toBeCloseTo(85.0, 1);
    expect(cphMetric.better).toBe('a');
    expect(cphMetric.deltaPct).toBeCloseTo(45.9, 1);

    const failMetric = pair.metrics.find((m) => m.key === 'failRatePct')!;
    // A: 6/130 = 4.6%, B: 15/100 = 15.0% -> lower is better, so A wins and delta is negative!
    expect(failMetric.lowerIsBetter).toBe(true);
    expect(failMetric.better).toBe('a');
    expect(failMetric.delta).toBeLessThan(-10);
  });

  it('aggregates version comparison rows and computes deltas vs previous version', () => {
    const stats = buildMultiVersionStats();
    const coastalSessions = extractComparableSessions(stats, { modeFilter: 'coastal' });
    const versions = buildVersionComparison(coastalSessions);

    expect(versions.map((v) => v.versionKey)).toEqual([
      '0.2.6-beta.8',
      '0.2.6-beta.7',
      LEGACY_VERSION_KEY,
    ]);
    expect(versions[0].isBestCph).toBe(true);
    expect(versions[0].avgCph).toBeCloseTo(124.0, 1);
    expect(versions[0].deltaCphPctVsPrev).toBeCloseTo(45.9, 1);
    expect(versions[0].deltaFailRatePtsVsPrev).toBeLessThan(-10);
    expect(versions[0].deltaCatchRatePtsVsPrev).toBeGreaterThan(10);

    expect(versions[1].avgCph).toBeCloseTo(85.0, 1);
    // 85 vs legacy 90 (45 in 0.5h) -> -5.6%
    expect(versions[1].deltaCphPctVsPrev).toBeCloseTo(-5.6, 1);
    expect(versions[2].deltaCphPctVsPrev).toBeNull();
  });
});
