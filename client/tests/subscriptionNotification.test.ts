import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { beginSubscriptionNotification } from '@/components/app/subscriptionNotifications/subscriptionNotification';
import { automaticWeixin, currentWeixin, setWeixinSession } from '@/utils/weixinSession';

const finish = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(),
}));
vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => ({
      beginNotificationDispatch: () => 1,
      finishNotificationDispatch: finish,
    }),
  },
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  setWeixinSession('');
});

it.each([
  ['weixin_revoked', 'shopping'],
  ['weixin_changed', 'vegetablePrice'],
] as const)('clears the matching WeChat session on %s', async (safeErrorCode, kind) => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  setWeixinSession('bound', true);
  expect(automaticWeixin()?.id).toBe('bound');

  const recipient = { id: 'bound', type: 'clawbotLive' };
  const receipt = { ...recipient, safeErrorCode, success: false, status: 'failed' };
  vi.mocked(invoke)
    .mockResolvedValueOnce({ token: 'plan', recipients: [recipient] })
    .mockResolvedValueOnce([receipt]);

  const plan = await beginSubscriptionNotification(kind);
  expect(await plan?.submit('title', 'body')).toBe(false);
  expect(currentWeixin()).toBeNull();
  expect(automaticWeixin()).toBeNull();
  expect(finish).toHaveBeenCalledWith(1, [receipt], 'run');
});
