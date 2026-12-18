import { expect, it, vi } from 'vitest';
import { defaultExternalNotificationSettings } from '@/types/config';
import { buildNotificationPreview } from '@/utils/notificationReport';
import { dispatchExternalNotification, testExternalNotification, testWeixinNotification } from '@/utils/sendExternalNotification';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@/utils/paths', async (original) => ({
  ...await original<typeof import('@/utils/paths')>(),
  isTauri: () => true,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/stores/appStore', () => {
  const pendingTests = new Map();
  return { useAppStore: { getState: () => ({
    notificationDeliveryHistory: { pendingTests },
    beginNotificationDispatch: ([id]: string[], source: string) => {
      if (source === 'test') pendingTests.set(id, 1);
      return 1;
    },
    finishNotificationDispatch: () => pendingTests.clear(),
  }) } };
});

const qq = { id: 'q', type: 'qqBot', appId: 'a', appSecret: 's', userOpenid: 'o', format: 'markdown' } as const;

it('uses the selected format once without a legacy probe on lost IPC response', async () => {
  invoke.mockRejectedValueOnce(new Error('lost'));
  await Promise.all([testExternalNotification(qq, 'zh-CN'), testExternalNotification(qq, 'zh-CN')]);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('test_external_notification_v2', { config: qq, locale: 'zh-CN' });
});

it('keeps plain and webhook channels unchanged in a single batch', async () => {
  invoke.mockClear().mockResolvedValueOnce([]);
  const plain = { ...qq, id: 'plain', format: 'plain' } as const;
  const hook = { id: 'hook', type: 'customWebhook', headers: '', body: '{}', url: 'https://example.org' } as const;
  await dispatchExternalNotification([qq, plain, hook], 'title', 'content', 'run', {
    report: buildNotificationPreview(), delivery: defaultExternalNotificationSettings.delivery,
  });
  expect(invoke).toHaveBeenCalledExactlyOnceWith('send_external_notifications_v2', {
    configs: [{ ...qq, qqMarkdown: expect.stringContaining('🎣') }, plain, hook],
    title: 'title', content: 'content',
  });
});

it('preserves multiline reminder lines without truncating the complete QQ Markdown message', async () => {
  invoke.mockClear().mockResolvedValueOnce([]);
  const content = Array.from({ length: 10 }, (_, index) => `物品${index + 1}\n星空码：CODE${index + 1}`).join('\n\n');
  await dispatchExternalNotification([qq], '购物提醒', content, 'run', { multilineContent: true });

  const args = invoke.mock.calls[0][1] as { configs: Array<{ qqMarkdown?: string }> };
  const markdown = args.configs[0].qqMarkdown ?? '';
  expect(markdown.split('\n')).toHaveLength(30);
  expect(markdown).toContain('CODE10');
  expect(markdown).toContain('物品1');
  expect(markdown).not.toContain('……');
});

it('reports shopping delivery success only for configured channels even when Weixin is enabled', async () => {
  const { setWeixinSession } = await import('@/utils/weixinSession');
  try {
    setWeixinSession('fixture', true);
    const reminder = { multilineContent: true } as const;
    invoke.mockClear().mockResolvedValueOnce([{ id: qq.id, type: qq.type, success: true }]);
    expect(await dispatchExternalNotification([], '购物提醒', '物品', 'run', reminder)).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    expect(await dispatchExternalNotification([qq], '购物提醒', '物品', 'run', reminder)).toBe(true);
    expect(invoke.mock.calls[0][1].configs).toEqual([{ ...qq, qqMarkdown: expect.any(String) }]);
  } finally {
    setWeixinSession('');
  }
});

it('isolates invalid fields from neighboring channels and test sends', async () => {
  const plain = { ...qq, id: 'plain-test', format: 'plain' } as const;
  const hook = { id: 'hook', type: 'customWebhook', url: 'https://example.org', headers: '', body: '' } as const;
  const invalidHook = { ...hook, format: 123, qqMarkdown: false };
  const invalidPlain = { ...plain, qqMarkdown: false };
  invoke.mockClear().mockResolvedValueOnce([]);
  await dispatchExternalNotification([invalidHook, invalidPlain], 'title', 'body');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('send_external_notifications_v2', {
    configs: [hook, plain], title: 'title', content: 'body',
  });
  invoke.mockClear().mockResolvedValueOnce({ id: plain.id, type: plain.type, success: true });
  await testExternalNotification(invalidPlain, 'zh-CN');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('test_external_notification_v2', { config: plain, locale: 'zh-CN' });
});

it('skips disabled channels for automatic sends but still lets them send a test', async () => {
  const disabled = { ...qq, id: 'disabled', enabled: false } as const;
  const hook = { id: 'hook', type: 'customWebhook', url: 'https://example.org', headers: '', body: '' } as const;
  invoke.mockClear().mockResolvedValueOnce([]);
  await dispatchExternalNotification([disabled, hook], 'title', 'content', 'radiant');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('send_external_notifications_v2', {
    configs: [hook], title: 'title', content: 'content',
  });

  invoke.mockClear();
  await dispatchExternalNotification([disabled], 'title', 'content', 'run');
  expect(invoke).not.toHaveBeenCalled();

  invoke.mockResolvedValueOnce({ id: disabled.id, type: disabled.type, success: true });
  await testExternalNotification(disabled, 'zh-CN');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('test_external_notification_v2', {
    config: disabled, locale: 'zh-CN',
  });
});

it('only appends the opted-in Weixin session to task reports', async () => {
  const { setWeixinSession } = await import('@/utils/weixinSession');
  try {
    setWeixinSession('fixture', true);
    invoke.mockClear().mockResolvedValue([]);
    const hook = { id: 'hook', type: 'customWebhook', headers: '', body: '{}', url: 'https://example.org' } as const;
    const context = { report: buildNotificationPreview(), delivery: defaultExternalNotificationSettings.delivery, weixinId: 'fixture' };
    await dispatchExternalNotification([{ ...hook, enabled: false }], 'title', 'body', 'run', context);
    expect(invoke.mock.calls[0][1].configs).toEqual([{ id: 'fixture', type: 'clawbotLive' }]);
    await dispatchExternalNotification([hook], 'title', 'body', 'radiant', context);
    expect(invoke.mock.calls[1][1].configs).toEqual([hook]);
    setWeixinSession('replacement', true);
    await dispatchExternalNotification([hook], 'title', 'body', 'run', context);
    expect(invoke.mock.calls[2][1].configs).toEqual([hook]);
    await dispatchExternalNotification([], 'title', 'body', 'run', { ...context, weixinId: undefined });
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    setWeixinSession('');
    vi.unstubAllEnvs();
  }
});

it('pauses only the explicitly revoked session, ignoring late replies after rebinding', async () => {
  const { setWeixinSession, automaticWeixin } = await import('@/utils/weixinSession');
  try {
    setWeixinSession('current', true);
    invoke.mockClear();
    const context = { report: buildNotificationPreview(), delivery: defaultExternalNotificationSettings.delivery, weixinId: 'current' };
    const send = () => dispatchExternalNotification([], 'title', 'body', 'run', context);
    const failure = { type: 'clawbotLive', success: false, status: 'failed', safeErrorCode: 'weixin_revoked' };
    invoke.mockResolvedValueOnce([{ ...failure, id: 'previous' }]);
    await send();
    expect(automaticWeixin()?.id).toBe('current');
    invoke.mockResolvedValueOnce([{ ...failure, id: 'current', safeErrorCode: 'request_failed', status: 'unknown' }]);
    await send();
    expect(automaticWeixin()?.id).toBe('current');
    invoke.mockResolvedValueOnce([{ ...failure, id: 'current' }]);
    await send();
    expect(automaticWeixin()).toBeNull();
    await send();
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    setWeixinSession('');
    vi.unstubAllEnvs();
  }
});

it('deduplicates manual Weixin tests across views and ignores stale handles', async () => {
  const { setWeixinSession } = await import('@/utils/weixinSession');
  try {
    setWeixinSession('current', false);
    invoke.mockClear().mockResolvedValueOnce({ id: 'current', type: 'clawbotLive', success: false, status: 'unknown', safeErrorCode: 'weixin_candidate' });
    await Promise.all(['previous', 'current', 'current'].map(id => testWeixinNotification(id, 'zh-CN')));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('test_external_notification_v2', {
      config: { id: 'current', type: 'clawbotLive' }, locale: 'zh-CN',
    });
  } finally {
    setWeixinSession('');
    vi.unstubAllEnvs();
  }
});

it.each(['accepted', 'failed'] as const)('ignores a second click after a fast %s receipt', async (status) => {
  vi.useFakeTimers({ toFake: ['performance'] });
  try {
    const first = { id: `fast-${status}`, type: 'customWebhook', url: 'https://example.org/a', headers: '', body: '{}' } as const;
    const other = { ...first, id: `other-${status}`, url: 'https://example.org/b' };
    invoke.mockReset().mockResolvedValue({ id: first.id, type: first.type, status, success: status === 'accepted' });

    await testExternalNotification(first);
    vi.advanceTimersByTime(175);
    await testExternalNotification(first);
    expect(invoke).toHaveBeenCalledTimes(1);

    await testExternalNotification(other);
    expect(invoke).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(575);
    await testExternalNotification(first);
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    vi.advanceTimersByTime(750);
    vi.useRealTimers();
  }
});
