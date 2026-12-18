import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { beginSubscriptionNotification } from '@/components/app/subscriptionNotifications/subscriptionNotification';
import { automaticWeixin, currentWeixin, setWeixinSession } from '@/utils/weixinSession';

const { begin, finish } = vi.hoisted(() => ({ begin: vi.fn(() => 1), finish: vi.fn() }));
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke: vi.fn(),
}));
vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => ({
      beginNotificationDispatch: begin,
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
  expect(await plan?.submit('title', 'body')).toMatchObject({ outcome: 'notAccepted', receipts: [receipt] });
  expect(currentWeixin()).toBeNull();
  expect(automaticWeixin()).toBeNull();
  expect(finish).toHaveBeenCalledWith(1, [receipt], 'run');
});

it('keeps recorded outcomes in host history when the plan has a request ID', async () => {
  const recipient = { id: 'test-hook', type: 'customWebhook' };
  const receipt = { ...recipient, success: false, status: 'unknown' };
  vi.mocked(invoke)
    .mockResolvedValueOnce({ token: 'plan', requestId: 'host-request', recipients: [recipient] })
    .mockResolvedValueOnce([receipt]);
  const plan = await beginSubscriptionNotification('shopping');
  expect(await plan?.submit('title', 'body')).toEqual({
    requestId: 'host-request', outcome: 'unconfirmed', receipts: [receipt],
  });
  expect(begin).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});
