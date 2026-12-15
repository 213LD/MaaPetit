import { describe, expect, it } from 'vitest';

import { parseRadiantCatchEvent } from '@/utils/radiantCatchEvent';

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
});
