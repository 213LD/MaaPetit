import { describe, expect, it } from 'vitest';
import {
  buildRedeemCodesApiPath,
  formatRedeemAccountOption,
  parseCustomCodesInput,
} from '../src/stores/redeemCodesStore';

describe('redeemCodesStore helpers', () => {
  it('builds LAN web API paths with optional accountKey and forceRefresh', () => {
    expect(buildRedeemCodesApiPath()).toBe('/redeem-codes');
    expect(buildRedeemCodesApiPath('CN:123456789')).toBe('/redeem-codes?accountKey=CN%3A123456789');
    expect(buildRedeemCodesApiPath('CN:123456789', true)).toBe(
      '/redeem-codes?accountKey=CN%3A123456789&forceRefresh=true',
    );
    expect(buildRedeemCodesApiPath(null, true)).toBe('/redeem-codes?forceRefresh=true');
  });

  it('formats multi-account selector labels and deduplicates custom code inputs', () => {
    expect(
      formatRedeemAccountOption(
        {
          key: 'CN:123456789',
          uid: '123456789',
          label: 'UID 123456789',
          redeemed_count: 11,
          total_active_count: 15,
          is_active: true,
        },
        '默认记录',
        '当前账号',
      ),
    ).toBe('UID 123456789（11/15） · 当前账号');

    expect(
      formatRedeemAccountOption(
        {
          key: 'default',
          uid: null,
          label: '默认记录',
          redeemed_count: 2,
          total_active_count: 15,
          is_active: false,
        },
        'Default Record',
        'Active',
      ),
    ).toBe('Default Record（2/15）');

    expect(parseCustomCodesInput(' CODE1, CODE2，CODE1；CODE3\nCODE4 ')).toEqual([
      'CODE1',
      'CODE2',
      'CODE3',
      'CODE4',
    ]);
  });
});
