import { describe, expect, it, vi } from 'vitest';
import { cropMarketWindowInfo, nextDailyResetCountdown, petitServerDayKey } from '@/stores/accountStateStore';

vi.mock('@/i18n', () => ({
  default: { t: (key: string, values?: object) => values ?? key },
}));

describe('game server clock', () => {
  it.each([
    ['us', '2026-07-01T11:00:00Z'],
    ['eu', '2026-07-01T05:00:00Z'],
    ['asia', '2026-06-30T22:00:00Z'],
    ['cht', '2026-06-30T22:00:00Z'],
    ['cn', '2026-06-30T22:00:00Z'],
  ] as const)('rolls over at 06:00 on %s', (server, instant) => {
    const reset = Date.parse(instant);
    expect(petitServerDayKey(reset - 1, server)).toBe('2026-06-30');
    expect(petitServerDayKey(reset, server)).toBe('2026-07-01');
    expect(nextDailyResetCountdown(reset - 60000, server)).toEqual({ minutes: 1 });
    expect(nextDailyResetCountdown(reset, server)).toEqual({ hours: 24, minutes: '00' });
    expect(nextDailyResetCountdown(reset + 60000, server)).toEqual({ hours: 23, minutes: '59' });
  });

  it('uses the selected clock for crop price windows', () => {
    const now = Date.parse('2026-12-18T12:00:00Z');
    expect(cropMarketWindowInfo(now, 'us').label).toBe('quickAssist.marketMorning');
    expect(cropMarketWindowInfo(now, 'eu').label).toBe('quickAssist.marketMidday');
    expect(cropMarketWindowInfo(now, 'cn').label).toBe('quickAssist.marketEvening');
  });
});
