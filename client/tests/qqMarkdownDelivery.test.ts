import { expect, it, vi } from 'vitest';
import { defaultExternalNotificationSettings } from '@/types/config';
import { buildNotificationPreview } from '@/utils/notificationReport';
import { dispatchExternalNotification, testExternalNotification } from '@/utils/sendExternalNotification';

const invoke = vi.hoisted(() => vi.fn());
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

it('isolates invalid fields from neighboring channels and test sends', async () => {
  const plain = { ...qq, format: 'plain' } as const;
  const hook = { id: 'hook', type: 'customWebhook', url: 'https://example.org', headers: '', body: '' } as const;
  const invalidHook = { ...hook, format: 123, qqMarkdown: false };
  const invalidPlain = { ...plain, qqMarkdown: false };
  invoke.mockClear().mockResolvedValueOnce([]);
  await dispatchExternalNotification([invalidHook, invalidPlain], 'title', 'body');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('send_external_notifications_v2', {
    configs: [hook, plain], title: 'title', content: 'body',
  });
  invoke.mockClear().mockResolvedValueOnce({ id: 'q', type: 'qqBot', success: true });
  await testExternalNotification(invalidPlain, 'zh-CN');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('test_external_notification_v2', { config: plain, locale: 'zh-CN' });
});

it('skips disabled channels for automatic sends but still lets them send a test', async () => {
  const disabled = { ...qq, enabled: false } as const;
  const hook = { id: 'hook', type: 'customWebhook', url: 'https://example.org', headers: '', body: '' } as const;
  invoke.mockClear().mockResolvedValueOnce([]);
  await dispatchExternalNotification([disabled, hook], 'title', 'content', 'radiant');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('send_external_notifications_v2', {
    configs: [hook], title: 'title', content: 'content',
  });

  invoke.mockClear();
  await dispatchExternalNotification([disabled], 'title', 'content', 'run');
  expect(invoke).not.toHaveBeenCalled();

  invoke.mockResolvedValueOnce({ id: qq.id, type: qq.type, success: true });
  await testExternalNotification(disabled, 'zh-CN');
  expect(invoke).toHaveBeenCalledExactlyOnceWith('test_external_notification_v2', {
    config: disabled, locale: 'zh-CN',
  });
});
