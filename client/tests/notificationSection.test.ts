import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { fishingInterval, fishingProgressSpec } from '@/notifications/fishingInterval';
import { inspectChannel } from '@/notifications/channel';
import { reportMarkdownPreview, reportPreview, catchPreviewLanguage } from '@/notifications/reportPreview';
import { NotificationSection } from '@/components/settings/NotificationSection';
import { NotificationHistory } from '@/components/settings/notification/DeliveryReceipt';
import { QqMarkdownPreview } from '@/components/settings/notification/QqMarkdownPreview';
import { defaultExternalNotificationSettings } from '@/types/config';

const settings = vi.hoisted(() => ({
  desktop: true,
  body: '{}',
  tasks: false,
  webhook: false,
  locked: false,
  special: undefined as boolean | undefined,
  markdown: false,
  detailLevel: 'detailed' as 'detailed' | 'compact',
}));

function patrol(id: string, minutes: string) {
  return {
    taskName: 'fishing_coastal', id,
    optionValues: {
      CoastalFishing_IntervalNotify: { type: 'switch', value: true },
      CoastalFishing_IntervalMinutes: { type: 'input', values: { minutes } },
    },
  };
}

vi.mock('@/utils/paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/paths')>(),
  isTauri: () => settings.desktop,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t(key: string, options?: { name?: string; minutes?: number }) {
      if (key === 'notification.addChannel') return '添加' + options?.name;
      return options?.minutes ? key + ' ' + options.minutes : key;
    },
  }),
}));

vi.mock('@/stores/appStore', async () => {
  const { defaultExternalNotificationSettings } = await import('@/types/config');
  return {
    useAppStore: (select: (state: unknown) => unknown) => select({
      activeInstanceId: 'current',
      instances: settings.tasks ? [
        { id: 'other', selectedTasks: [patrol('other', '90')] },
        { id: 'current', selectedTasks: [
          patrol('first', '30'), patrol('second', '60'), patrol('invalid', '0'),
          { taskName: 'fishing_inland_lake', id: 'pond', optionValues: {} },
          { taskName: 'fishing_bazaar_bridge', id: 'bazaar-old', optionValues: {} },
          { taskName: 'fishing_bazaar_bridge', id: 'bazaar-on', optionValues: {
            BazaarFishing_IntervalNotify: { type: 'switch', value: true },
            BazaarFishing_IntervalMinutes: { type: 'input', values: { minutes: '45' } },
          } },
        ] },
      ] : [],
      lockedSecrets: settings.locked ? [{
        field: 'headers', reason: 'keyMissing',
        scope: { kind: 'externalNotification', channelId: 'second', index: 1 },
      }] : [],
      notificationDeliveryHistory: {
        generation: 0, pendingTests: new Map(), channels: {},
        latest: settings.webhook ? { at: 0, source: 'test', results: [] } : null,
      },
      externalNotification: {
        configs: settings.markdown ? [
          { id: 'sample', type: 'qqBot', appId: '', appSecret: '', userOpenid: '', format: 'markdown' },
        ] : settings.webhook ? ['first', 'second'].map((id) => ({
          id, type: 'customWebhook', enabled: id === 'second',
          url: settings.desktop ? `https://user:private@example.org/private/${id}?token=private` : '', headers: '', body: settings.body,
        })) : [],
        delivery: { ...defaultExternalNotificationSettings.delivery, enable: !settings.desktop, sendOnRadiantCatch: settings.special, detailLevel: settings.detailLevel },
      },
    }),
  };
});

vi.mock('@/components/settings/notification/useNotificationHistory', () => ({
  useNotificationHistory: () => ({ status: 'legacy' }),
}));

function fishingToggle(markup: string): string | undefined {
  return markup.match(
    /<button[^>]*aria-label="notificationReport\.includeFishingStats"[^>]*>/,
  )?.[0];
}

it('keeps a paused channel testable above the results and report without exposing its URL', () => {
  settings.webhook = true;
  try {
    const markup = renderToStaticMarkup(createElement(NotificationSection));
    expect(markup).toContain('https://example.org');
    expect(markup).not.toContain('private');
    expect(markup).toContain('aria-checked="false" aria-label="notification.channelCustomWebhook #1 · notification.channelAutomatic"');
    expect(markup).toContain('aria-checked="true" aria-label="notification.channelCustomWebhook #2 · notification.channelAutomatic"');
    expect(markup).toContain('>notification.channelCustomWebhook #1</span>');
    expect(markup).toContain('>notification.channelCustomWebhook #2</span>');
    expect(markup).toMatch(/notification\.channelAutomatic.*notification\.sendTest.*notification\.lastSend.*notificationReport\.detailLevel.*notificationReport\.includeFishingStats.*notificationReport\.previewTitle/s);
  } finally {
    settings.webhook = false;
  }
});

function activeDetailLabel(markup: string): string | undefined {
  return markup.match(
    /<button[^>]*aria-pressed="true"[^>]*>(notificationReport\.detail(?:Compact|Detailed))<\/button>/,
  )?.[1];
}

it('keeps fishing statistics enabled in both detail modes', () => {
  expect(defaultExternalNotificationSettings.delivery.includeFishingStats).toBe(true);

  settings.detailLevel = 'compact';
  const compact = renderToStaticMarkup(createElement(NotificationSection));
  const compactToggle = fishingToggle(compact);
  expect(compactToggle).toBeDefined();
  expect(compactToggle).toContain('aria-checked="true"');
  expect(compactToggle).not.toContain('disabled=""');
  expect(activeDetailLabel(compact)).toBe('notificationReport.detailCompact');
  expect(compact).toContain('✗ 失败：#2 领取飞件箱');
  expect(compact).toContain('✓ 成功 1/2：#1');
  expect(compact).toContain('渔获 48 · 96 条/时 · 进食 2 次');
  expect(compact).toContain('炫彩 1 · 金品质 3 · 紫品质 7');
  expect(compact).toContain('MaaPetit 敬上');
  expect(compact).not.toContain('虹鳟');
  expect(compact).not.toContain('<select');
  expect(compact).not.toContain('type="checkbox"');

  settings.detailLevel = 'detailed';
  const detailed = renderToStaticMarkup(createElement(NotificationSection));
  expect(detailed).toContain('【任务失败】定时 · 12-16');
  expect(detailed).toContain('✗ 失败 1 项：#2 领取飞件箱');
  expect(detailed).toContain('✓ 成功 1 项：#1');
  expect(detailed).toContain('效率 96 条/时');
  expect(detailed).toContain('进食 2 次');
  expect(detailed).toContain('炫彩 1｜金鳟 ×1');
  expect(detailed).toContain('紫品质 7｜虹鳟 ×7');
  expect(detailed).toContain('MaaPetit 敬上');
  expect(detailed).not.toContain('未记录');
  expect(detailed).not.toContain('未识别渔获 0');
  expect(detailed).toContain('aggregator.priceSubscriptions.title');
  const detailedToggle = fishingToggle(detailed);
  expect(detailedToggle).toBeDefined();
  expect(detailedToggle).toContain('aria-checked="true"');
  expect(detailedToggle).not.toContain('disabled=""');
  expect(activeDetailLabel(detailed)).toBe('notificationReport.detailDetailed');
});

it('labels each preview outside its message border without changing the message body', () => {
  const html = renderToStaticMarkup(createElement(NotificationSection));
  const cards = Array.from(html.matchAll(/<figcaption[^>]*>(.*?)<\/figcaption><div class="[^"]*\bborder\b[^"]*"><pre[^>]*>(.*?)<\/pre>/gs));
  expect(cards.map(card => card[1])).toEqual(['notificationReport.intervalPreview', 'notificationReport.endPreview']);
  expect(cards[0][2]).toContain('星空街市绕桥钓鱼进度');
  expect(cards[1][2]).toContain('任务失败');
  for (const card of cards) expect(card[2]).not.toContain('notificationReport.');
});

it('marks the chosen QQ format and shows its experimental preview', () => {
  settings.markdown = true;
  try {
    const markup = renderToStaticMarkup(createElement(NotificationSection));
    expect(markup).toMatch(/aria-pressed="true"[^>]*>Markdown [(]β[)]/);
    expect(markup).toContain('notification.qqExperiment');
    expect(markup).toContain('QQ Markdown');
    expect(markup).toContain('Webhook JSON');
    expect(markup.match(/<pre /g)).toHaveLength(2);
  } finally {
    settings.markdown = false;
  }
});

it('exposes the offline lab only in explicit validation builds', () => {
  try {
    for (const flag of [undefined, '0', '1']) {
      vi.stubEnv('VITE_CLAWBOT_LAB', flag);
      const markup = renderToStaticMarkup(createElement(NotificationSection));
      expect(markup.includes('添加notification.wxName')).toBe(flag !== '1');
      expect(markup.includes('微信 ClawBot · 离线验证')).toBe(flag === '1');
      expect(markup).not.toContain('模拟测试发送');
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([undefined, true, false])('shows the legacy special catch preference %s independently of the master switch', value => {
  settings.special = value;
  try {
    const markup = renderToStaticMarkup(createElement(NotificationSection));
    const toggle = markup.match(/<button[^>]*aria-label="notification.special"[^>]*>/)?.[0];
    expect(toggle).toContain(`aria-checked="${value !== false}"`);
    expect(toggle).not.toContain('disabled');
    expect(markup).toContain('notification.noTasks');
    expect(markup).toContain('notification.addWarning');
    expect(markup).toContain('notification.compatibility');
  } finally {
    settings.special = undefined;
  }
});

it('hides all fields and disables testing when only the headers are locked', () => {
  settings.webhook = settings.locked = true;
  try {
    const markup = renderToStaticMarkup(createElement(NotificationSection));
    const [first, locked] = markup.match(/<article.*?<\/article>/gs)!;
    expect(first).toContain('https://example.org');
    expect(locked).toContain('notification.lockedChannelSummary');
    expect(locked).not.toMatch(/example.org|private|<input|<textarea/);
    expect(locked.match(/<button[^>]+>/g)?.every(button => button.includes('disabled'))).toBe(true);
    expect(markup).not.toContain('notification.addWarning');
  } finally {
    settings.webhook = settings.locked = false;
  }
});

it('lists each interval in the current profile, including disabled and invalid values', () => {
  settings.tasks = true;
  try {
    const markup = renderToStaticMarkup(createElement(NotificationSection));
    expect(markup).toMatch(/coastal #1.*every 30.*coastal #2.*every 60.*coastal #3.*notification.invalid.*inland_lake #1.*notification.off.*bazaar_bridge #1.*notification.off.*bazaar_bridge #2.*every 45/s);
    expect(markup).not.toContain('every 90');
  } finally {
    settings.tasks = false;
  }
});

it('does not infer missing credentials or expose desktop-only links on the web', () => {
  settings.desktop = false;
  settings.webhook = true;
  try {
    const markup = renderToStaticMarkup(createElement(NotificationSection));
    expect(markup).toContain('notification.channelsTitle');
    expect(markup).toContain('notification.desktopStatus');
    expect(markup).toContain('notification.channelAutomatic');
    expect(markup).not.toMatch(/notification\.(missing|noTargets|receivers|manage|sendTest|setup)/);
  } finally {
    settings.desktop = true;
    settings.webhook = false;
  }
});

it('matches the host language fallback and omits disabled statistics', () => {
  expect(reportPreview('ja-JP', 'detailed', false)).toMatchObject({
    title: 'Failed · Scheduled · 12-16',
    content: '09:00–09:35 · about 35 min\n──────────\n✗ Failed 1: #2 Claim Mailbox\n✓ Succeeded 1: #1\nCheck the local run history\n\nRegards, MaaPetit',
  });
  expect(reportPreview('system', 'compact', false).content).toBe('09:00–09:35 · 约 35 分钟\n✗ 失败：#2 领取飞件箱\n✓ 成功 1/2：#1\n\nMaaPetit 敬上');
});

const hook = { type: 'customWebhook' as const, url: 'https://example.org/private', headers: '', body: '{"text":"{title} {content} {time}"}' };
it.each([
  [{ url: 'file:///private' }, 'badUrl'],
  [{ url: 'https://' }, 'badUrl'],
  [{ url: 'https:example.org' }, 'badUrl'],
  [{ headers: 'broken' }, 'badHeaders'],
  [{ headers: 'X-Test: one\nx-test: two' }, 'badHeaders'],
  [{ headers: 'bad key: data' }, 'badHeaders'],
  [{ headers: 'X: a\u0000b' }, 'badHeaders'],
  [{ headers: 'X: 中文' }, 'badHeaders'],
  [{ body: '' }, 'badBody'],
  [{ body: '{"text":{content}}' }, 'badBody'],
  [{ body: '[{"{title}":1}]' }, 'badBody'],
] as const)('rejects an invalid webhook field without echoing it (%j)', (fields, issue) => {
  expect(inspectChannel({ ...hook, ...fields })).toEqual({ issue });
});

it('accepts nested templates, CRLF and colons in header values', () => {
  expect(inspectChannel({ ...hook, headers: 'X-Test: a:b\r\nAccept: application/json' }))
    .toEqual({ summary: 'https://example.org' });
});

it('keeps invalid templates folded and out of manual and automatic delivery', () => {
  settings.webhook = true;
  settings.body = 'private-template';
  try {
    const html = renderToStaticMarkup(createElement(NotificationSection));
    expect(html).toContain('notification.badBody');
    expect(html).not.toMatch(/private|notification\.(sendTest|active)/);
  } finally {
    settings.webhook = false;
    settings.body = '{}';
  }
});

it.each(['system', 'zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'])(
  'uses the host catch language for %s', language => {
    expect(catchPreviewLanguage(language)).toBe(language === 'system' ? 'zh-CN' : language);
  },
);

it.each(['compact', 'detailed'] as const)('keeps named failures in %s reports without leaking QQ markup', detail => {
  for (const include of [true, false]) {
    const failure = reportPreview('zh-CN', detail, include);
    const md = reportMarkdownPreview(failure);
    expect(md).toContain('❌');
    expect(md).toContain('：#2 领取飞件箱');
    expect(failure.content).toContain('：#2 领取飞件箱');
    expect(failure.content).not.toMatch(/❌|🎣|###|\*\*/);
    expect(md.includes('进食 2 次')).toBe(include);
    expect(failure.content.includes('进食 2 次')).toBe(include);
  }
});

it('formats QQ Markdown previews with host layouts and line-start escaping', () => {
  expect(reportMarkdownPreview({ title: '[Report] *today*', content: '# Heading\nJob #1\nMaaPetit 敬上' }))
    .toBe('**\\[Report\\] \\*today\\***\n\n\\# Heading\nJob #1\nMaaPetit 敬上');
  for (const event of ['progress', 'failure'] as const) {
    const detailed = reportPreview('zh-CN', 'detailed', true, event);
    const md = reportMarkdownPreview(detailed);
    expect(md).toMatch(/^### /);
    expect(md).not.toContain('\\#');
    expect(md).toMatch(/\n\nMaaPetit 敬上$/);
    const compact = reportPreview('zh-CN', 'compact', true, event);
    expect(reportMarkdownPreview(compact)).toMatch(/\n\nMaaPetit 敬上$/);
  }
  const rendered = renderToStaticMarkup(createElement(QqMarkdownPreview, {
    markdown: reportMarkdownPreview(reportPreview('zh-CN', 'detailed', true, 'failure')),
  }));
  expect(rendered).toContain('<blockquote');
  expect(rendered).toContain('<hr');
  expect(rendered).toContain('<strong');
  expect(rendered).not.toContain('###');
  expect(rendered).not.toContain('**');
});

it('renders the current history, including empty, pending and omitted states', () => {
  const empty = renderToStaticMarkup(createElement(NotificationHistory, { snapshot: { automatic: [], tests: [] } }));
  expect(empty).toContain('notification.historyEmpty');
  const entry = { requestId: 'auto', source: 'completed' as const, runId: null, startedAt: 1,
    finishedAt: null, channels: [
      { type: 'customWebhook' as const, id: 'abcdefgh' },
      { type: 'qqBot' as const, id: 'qqsample' },
      { type: 'clawbotLive' as const, id: 'wxsample' },
      { type: 'other' as const, id: 'fallback' },
    ], omittedChannels: 3 };
  const html = renderToStaticMarkup(createElement(NotificationHistory, { snapshot: {
    automatic: [entry], tests: [{ ...entry, requestId: 'test', source: 'test' }],
  } }));
  expect(html).toContain('notification.historyAutomatic');
  expect(html).toContain('notification.lastSendTest');
  expect(html).toContain('notification.historyPending');
  expect(html).toContain('notification.historyOmittedChannels');
  expect(html).toContain('notification.channelCustomWebhook abcdefgh');
  expect(html).toContain('notification.channelQqBot qqsample');
  expect(html).toContain('notification.channelWeixin wxsample');
  expect(html).toContain('notification.historyOtherChannel fallback');
});

it('uses the Bazaar task default and rejects invalid progress intervals', () => {
  const spec = fishingProgressSpec('fishing_bazaar_bridge')!;
  const toggle = { type: 'switch', value: true };
  expect(fishingInterval({}, spec)).toBe('off');
  expect(fishingInterval({ BazaarFishing_IntervalNotify: toggle }, spec)).toBe(30);
  for (const [minutes, expected] of [['1', 1], ['9999', 9999], ['0', 'invalid'], ['10000', 'invalid'], ['', 'invalid'], ['1.5', 'invalid'], [' 30', 'invalid']] as const) {
    expect(fishingInterval({
      BazaarFishing_IntervalNotify: toggle,
      BazaarFishing_IntervalMinutes: { type: 'input', values: { minutes } },
    }, spec)).toBe(expected);
  }
});

it('renders Bot query and remote start/stop switches off by default with control gated on queries', () => {
  const html = renderToStaticMarkup(createElement(NotificationSection));
  const querySwitch = html.match(/<button[^>]*aria-label="notification\.botCommands"[^>]*>/)?.[0];
  const controlSwitch = html.match(/<button[^>]*aria-label="notification\.botControl"[^>]*>/)?.[0];
  expect(querySwitch).toBeTruthy();
  expect(querySwitch).toContain('aria-checked="false"');
  expect(querySwitch).not.toContain('disabled=""');
  expect(controlSwitch).toBeTruthy();
  expect(controlSwitch).toContain('aria-checked="false"');
  expect(controlSwitch).toContain('disabled=""');
});
