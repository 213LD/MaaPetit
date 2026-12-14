import { describe, expect, it } from 'vitest';
import {
  buildRedeemCodesApiPath,
  formatRedeemAccountOption,
  parseCustomCodesInput,
  sortRedeemCodesForDisplay,
  summarizeRedeemCodes,
  type RedeemCodeItem,
  type RedeemCodesStateResponse,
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

  it('summarizes available, redeemed, invalid, and expired counts accurately', () => {
    const sample: RedeemCodesStateResponse = {
      selected_key: 'CN:100000001',
      active_key: 'CN:100000001',
      accounts: [],
      catalog: {
        author: 'MortalCat',
        source: 'remote',
        fetched_at: '2026-12-11T22:00:00+08:00',
        stale: false,
        error: null,
      },
      codes: [
        {
          code: 'A',
          reward: '奇物海哨*10',
          all_rewards: '',
          expires_at: '2027-01-03 10:00',
          is_expired: false,
          status: 'available',
        },
        {
          code: 'B',
          reward: '开服小礼',
          all_rewards: '',
          expires_at: '',
          is_expired: false,
          status: 'redeemed',
        },
        {
          code: 'C',
          reward: '碎钱*50',
          all_rewards: '',
          expires_at: '',
          is_expired: false,
          status: 'invalid',
        },
        {
          code: 'D',
          reward: '过期礼',
          all_rewards: '',
          expires_at: '2025-01-01 00:00',
          is_expired: true,
          status: 'expired',
        },
      ],
      custom_redeemed: [],
    };

    expect(summarizeRedeemCodes(sample)).toEqual({
      available: 1,
      redeemed: 1,
      invalid: 1,
      expired: 1,
      activeTotal: 3,
      total: 4,
    });
  });

  it('sorts available codes first while keeping original order inside each status bucket', () => {
    const codes: RedeemCodeItem[] = [
      { code: 'R1', reward: '', all_rewards: '', expires_at: '', is_expired: false, status: 'redeemed' },
      { code: 'E1', reward: '', all_rewards: '', expires_at: '', is_expired: true, status: 'expired' },
      { code: 'A1', reward: '', all_rewards: '', expires_at: '', is_expired: false, status: 'available' },
      { code: 'I1', reward: '', all_rewards: '', expires_at: '', is_expired: false, status: 'invalid' },
      { code: 'A2', reward: '', all_rewards: '', expires_at: '', is_expired: false, status: 'available' },
      { code: 'R2', reward: '', all_rewards: '', expires_at: '', is_expired: false, status: 'redeemed' },
    ];
    expect(sortRedeemCodesForDisplay(codes).map((c) => c.code)).toEqual([
      'A1',
      'A2',
      'R1',
      'R2',
      'I1',
      'E1',
    ]);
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
