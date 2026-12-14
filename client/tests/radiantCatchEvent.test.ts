import { describe, expect, it } from 'vitest';

import type { ExternalNotificationDeliverySettings } from '@/types/config';
import {
  formatRadiantCatchNotification,
  parseRadiantCatchEvent,
  shouldSendRadiantExternalNotification,
} from '@/utils/radiantCatchEvent';

const validEvent = {
  v: 1,
  event_id: '1d8ee7b79ce34f92bbf2281c64ec93ab',
  kind: 'fishing.radiant_catch',
  occurred_at: '2026-12-12T16:08:01.284+08:00',
  instance_id: 'maapetit',
  data: {
    mode: 'coastal',
    fish_name: '青鱼',
    cast_index: 12,
  },
} as const;

const delivery: ExternalNotificationDeliverySettings = {
  enable: true,
  sendWhenComplete: false,
  sendWhenError: false,
  sendOnRadiantCatch: true,
  detailLevel: 'compact',
  includeFishingStats: false,
};

describe('radiant catch client event', () => {
  it('accepts the versioned coastal event contract', () => {
    expect(parseRadiantCatchEvent(validEvent)).toEqual(validEvent);
  });

  it('rejects unsupported modes, invalid ids, and oversized fish names', () => {
    expect(parseRadiantCatchEvent({ ...validEvent, v: 2 })).toBeNull();
    expect(parseRadiantCatchEvent({
      ...validEvent,
      data: { ...validEvent.data, mode: 'spot' },
    })).toBeNull();
    expect(parseRadiantCatchEvent({ ...validEvent, event_id: 'bad id' })).toBeNull();
    expect(parseRadiantCatchEvent({
      ...validEvent,
      data: { ...validEvent.data, fish_name: '鱼'.repeat(41) },
    })).toBeNull();
  });

  it('follows the external master switch and defaults the radiant flag to enabled', () => {
    const legacyDelivery = { ...delivery, sendOnRadiantCatch: undefined };
    expect(shouldSendRadiantExternalNotification(legacyDelivery, 1, true)).toBe(true);
    expect(shouldSendRadiantExternalNotification({ ...delivery, enable: false }, 1, true)).toBe(false);
    expect(shouldSendRadiantExternalNotification(delivery, 0, true)).toBe(false);
    expect(shouldSendRadiantExternalNotification(delivery, 1, false)).toBe(false);
    expect(shouldSendRadiantExternalNotification(
      { ...delivery, sendOnRadiantCatch: false },
      1,
      true,
    )).toBe(false);
  });

  it('formats a short localized headline without expanding into a report', () => {
    const event = parseRadiantCatchEvent(validEvent);
    expect(event).not.toBeNull();
    const result = formatRadiantCatchNotification(event!, (key, options) => {
      if (key === 'radiantCatch.notificationTitle') return '✨ Radiant Catch ✨';
      return `${String(options?.name)} · Coastal Patrol`;
    });
    expect(result).toEqual({
      title: '✨ Radiant Catch ✨',
      content: '青鱼 · Coastal Patrol',
    });
  });
});
