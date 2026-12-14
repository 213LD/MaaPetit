import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { apiGet, apiPost } from '@/utils/backendApi';
import { isTauri } from '@/utils/paths';

export type RedeemCodeStatus = 'available' | 'redeemed' | 'invalid' | 'expired';

export interface RedeemCodeItem {
  code: string;
  reward: string;
  all_rewards: string;
  expires_at: string;
  is_expired: boolean;
  status: RedeemCodeStatus;
  redeemed_at?: string | null;
  record_message?: string;
}

export interface RedeemCustomRecord {
  code: string;
  status: 'redeemed' | 'invalid';
  redeemed_at?: string | null;
  record_message?: string;
}

export interface RedeemAccountSummary {
  key: string;
  uid?: string | null;
  label: string;
  redeemed_count: number;
  total_active_count: number;
  updated_at?: string | null;
  is_active: boolean;
}

export interface RedeemCatalogMeta {
  author: string;
  source: 'remote' | 'cache' | 'builtin';
  fetched_at?: string | null;
  stale: boolean;
  error?: string | null;
}

export interface RedeemCodesStateResponse {
  selected_key: string;
  active_key?: string | null;
  accounts: RedeemAccountSummary[];
  catalog: RedeemCatalogMeta;
  codes: RedeemCodeItem[];
  custom_redeemed: RedeemCustomRecord[];
}

export interface RedeemCodesSummary {
  available: number;
  redeemed: number;
  invalid: number;
  expired: number;
  activeTotal: number;
  total: number;
}

const STATUS_SORT_RANK: Record<RedeemCodeStatus, number> = {
  available: 0,
  redeemed: 1,
  invalid: 2,
  expired: 3,
};

export function buildRedeemCodesApiPath(
  accountKey?: string | null,
  forceRefresh = false,
): string {
  const params = new URLSearchParams();
  const key = accountKey?.trim();
  if (key) params.set('accountKey', key);
  if (forceRefresh) params.set('forceRefresh', 'true');
  const qs = params.toString();
  return qs ? `/redeem-codes?${qs}` : '/redeem-codes';
}

export function summarizeRedeemCodes(data: RedeemCodesStateResponse | null): RedeemCodesSummary {
  if (!data) {
    return { available: 0, redeemed: 0, invalid: 0, expired: 0, activeTotal: 0, total: 0 };
  }
  let available = 0;
  let redeemed = 0;
  let invalid = 0;
  let expired = 0;
  let activeTotal = 0;
  for (const item of data.codes) {
    if (!item.is_expired) {
      activeTotal += 1;
    }
    if (item.status === 'available') {
      available += 1;
    } else if (item.status === 'redeemed') {
      redeemed += 1;
    } else if (item.status === 'invalid') {
      invalid += 1;
    } else if (item.status === 'expired') {
      expired += 1;
    }
  }
  return {
    available,
    redeemed,
    invalid,
    expired,
    activeTotal,
    total: data.codes.length,
  };
}

export function sortRedeemCodesForDisplay(codes: readonly RedeemCodeItem[]): RedeemCodeItem[] {
  return codes
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const rankDiff = STATUS_SORT_RANK[a.item.status] - STATUS_SORT_RANK[b.item.status];
      if (rankDiff !== 0) return rankDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}

export function formatRedeemAccountOption(
  account: RedeemAccountSummary,
  defaultLabel: string,
  activeTag?: string,
): string {
  const baseName = account.key === 'default' ? defaultLabel : account.label;
  const suffix = activeTag && account.is_active ? ` · ${activeTag}` : '';
  if (account.total_active_count > 0) {
    return `${baseName}（${account.redeemed_count}/${account.total_active_count}）${suffix}`;
  }
  return `${baseName}${suffix}`;
}

export function parseCustomCodesInput(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of raw.trim().split(/[\s,，;；|、]+/)) {
    const code = token.trim();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    result.push(code);
  }
  return result;
}

interface RedeemCodesStoreState {
  data: RedeemCodesStateResponse | null;
  selectedAccountKey: string | null;
  loading: boolean;
  refreshing: boolean;
  mutatingCode: string | null;
  error: string | null;
  initialized: boolean;
  fetchState: (options?: {
    accountKey?: string | null;
    forceRefresh?: boolean;
    silent?: boolean;
  }) => Promise<RedeemCodesStateResponse | null>;
  selectAccount: (accountKey: string) => Promise<void>;
  toggleCodeStatus: (code: string, redeemed: boolean) => Promise<RedeemCodesStateResponse | null>;
}

let requestSeq = 0;

export const useRedeemCodesStore = create<RedeemCodesStoreState>((set, get) => ({
  data: null,
  selectedAccountKey: null,
  loading: false,
  refreshing: false,
  mutatingCode: null,
  error: null,
  initialized: false,

  fetchState: async (options = {}) => {
    const { forceRefresh = false, silent = false } = options;
    const requestedKey =
      options.accountKey !== undefined ? options.accountKey : get().selectedAccountKey;
    const seq = ++requestSeq;

    if (!silent) {
      set({
        loading: get().data === null,
        refreshing: forceRefresh || get().data !== null,
      });
    }

    try {
      const response = isTauri()
        ? await invoke<RedeemCodesStateResponse>('get_redeem_codes_state', {
            accountKey: requestedKey,
            forceRefresh,
          })
        : await apiGet<RedeemCodesStateResponse>(
            buildRedeemCodesApiPath(requestedKey, forceRefresh),
          );

      if (seq !== requestSeq) return null;

      set({
        data: response,
        selectedAccountKey: response.selected_key,
        error: null,
        initialized: true,
        loading: false,
        refreshing: false,
      });
      return response;
    } catch (err) {
      if (seq !== requestSeq) return null;
      set({
        error: String(err),
        initialized: true,
        loading: false,
        refreshing: false,
      });
      return null;
    }
  },

  selectAccount: async (accountKey: string) => {
    set({ selectedAccountKey: accountKey });
    await get().fetchState({ accountKey, forceRefresh: false });
  },

  toggleCodeStatus: async (code: string, redeemed: boolean) => {
    const targetKey = get().selectedAccountKey ?? get().data?.selected_key ?? 'default';
    set({ mutatingCode: code });
    const seq = ++requestSeq;
    try {
      const response = isTauri()
        ? await invoke<RedeemCodesStateResponse>('set_redeem_code_status', {
            accountKey: targetKey,
            code,
            redeemed,
          })
        : await apiPost<RedeemCodesStateResponse>('/redeem-codes/status', {
            accountKey: targetKey,
            code,
            redeemed,
          });
      if (seq === requestSeq) {
        set({
          data: response,
          selectedAccountKey: response.selected_key,
          error: null,
          initialized: true,
        });
      }
      return response;
    } catch (err) {
      if (seq === requestSeq) {
        set({ error: String(err) });
      }
      throw err;
    } finally {
      set((state) => (state.mutatingCode === code ? { mutatingCode: null } : state));
    }
  },
}));
