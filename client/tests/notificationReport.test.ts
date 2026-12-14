import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { buildNotificationPreview, buildNotificationReport } from '@/utils/notificationReport';
import { renderPlain, renderQqMarkdown } from '@/utils/notificationRenderers';

vi.mock('@/i18n', async () => {
  const { createInstance } = await import('i18next');
  const { default: en } = await import('@/i18n/locales/en-US');
  const { default: zh } = await import('@/i18n/locales/zh-CN');
  const instance = createInstance();
  await instance.init({
    lng: 'en-US',
    fallbackLng: 'en-US',
    resources: { 'en-US': { translation: en }, 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
  return { default: instance };
});

afterEach(async () => { await i18n.changeLanguage('en-US'); });

describe('plain notification report', () => {
  it('renders unverified completion in English and Chinese', async () => {
    const facts = {
      kind: 'run_result',
      completeness: 'unknown',
      time: { endedAt: new Date(2026, 1, 3).getTime(), approximate: true },
      tasks: [{ taskId: 1, label: 'Daily', seenSucceeded: true, seenFailed: false }],
    } as const;
    const report = buildNotificationReport(facts);
    expect(report.eventId).toMatch(/^[0-9a-f]{32}$/);
    expect(report.eventId).not.toBe(buildNotificationReport(facts).eventId);
    expect(renderPlain(report)).toMatchInlineSnapshot(`
      {
        "content": "Profile: Unknown
      Source was not recorded.
      Confirmed: 1 successful · 0 failed · 0 conflicting
      Overall task completion could not be verified.
      Completed: Daily

      Regards, MaaPetit",
        "title": "02-03: Run ended with no recorded failures",
      }
    `);
    await i18n.changeLanguage('zh-CN');
    expect(renderPlain(report)).toMatchInlineSnapshot(`
      {
        "content": "配置：未知
      来源未记录。
      已确认成功 1 项 · 失败 0 项 · 状态冲突 0 项
      无法确认本轮所有任务的完成情况。
      已完成：Daily

      MaaPetit敬上",
        "title": "02-03：运行结束，未记录失败",
      }
    `);
  });

  it('shows the named Chinese title, recorded task timestamps and closing line', async () => {
    await i18n.changeLanguage('zh-CN');
    const sample = buildNotificationPreview();
    const preview = renderPlain(sample);
    expect(preview.title).toBe('01-01：日常领奖，1个任务未完成。');
    expect(preview.content).toContain('任务时间：09:00:12 至 09:10:24（约 10 分钟）');
    expect(preview.content.endsWith('\nMaaPetit敬上')).toBe(true);
    expect(preview.content).toContain('配置：日常领奖');
    const compact = renderPlain(sample, { detailLevel: 'compact' });
    expect(compact.title).toBe(preview.title);
    expect(compact.content).not.toMatch(/配置：|来源：|已确认成功|建议|请|无法确认|抛竿|金边|新鱼|逃脱|超时|稀有/);
    expect(compact.content).toContain('已完成：领取奖励');
    expect(compact.content).toContain('渔获：8\n用时：10 分钟\n品质：金 0 · 紫 0');
    expect(compact.content).not.toContain('按重叠场次估算');
    expect(renderPlain(sample, { detailLevel: 'compact', includeFishingStats: false }).content).not.toContain('渔获：');
  });

  it('omits source, profile and advice from compact scheduled startup failures', async () => {
    await i18n.changeLanguage('zh-CN');
    const report = buildNotificationReport({
      kind: 'schedule_start_failed',
      instanceName: '日常领奖',
      source: { kind: 'schedule', policyName: '早间计划', slotLabel: '09:00' },
    });
    expect(renderPlain(report, { detailLevel: 'compact' }).content)
      .toBe('定时启动未完成。\n\nMaaPetit敬上');
  });

  it('keeps failure evidence first and caps failures, successes and rare fish independently', () => {
    const sample = buildNotificationPreview();
    if (sample.kind !== 'run_result' || !sample.fishing) throw Error('Missing sample fishing data');
    const fishing = {
      ...sample.fishing,
      fishNames: { ...sample.fishing.fishNames, status: 'complete' as const },
      rareFish: Array.from({ length: 12 }, (_, i) => ({
        name: 'Rare ' + (i + 1) + '!', rarity: 'gold' as const, count: 1,
      })),
    };
    const report = buildNotificationReport({
      kind: 'run_result',
      completeness: 'unknown',
      instanceName: 'My config',
      fishing,
      tasks: [
        ...Array.from({ length: 11 }, (_, i) => ({
          taskId: i, label: 'Success ' + (i + 1) + '!', seenSucceeded: true, seenFailed: false,
        })),
        ...Array.from({ length: 7 }, (_, i) => ({
          taskId: i + 11, label: 'Failure ' + (i + 1) + '!', seenSucceeded: i === 0, seenFailed: true,
        })),
      ],
    });
    const { content } = renderPlain(report);
    expect(content.indexOf('Failure 1!')).toBeLessThan(content.indexOf('Success 1!'));
    expect(content.indexOf('Success 1!')).toBeLessThan(content.indexOf('Rare 1!'));
    expect(content).toContain('2 additional items with failure evidence');
    expect(content).toContain('1 additional successful tasks');
    expect(content).toContain('2 additional entries');
    expect(content).not.toMatch(/Failure 6!|Success 11!|Rare 11!/);
    expect(content).toMatch(/overlap/i);
    const compact = renderPlain(report, { detailLevel: 'compact' }).content;
    expect(compact).toContain('Failure 1!');
    expect(compact).toContain('Success 1!');
    expect(compact).toContain('1 additional successful tasks');
    expect(compact).not.toMatch(/My config|Profile:|Source was|Confirmed:|Overall task completion|Success 11!|Rare 1!|overlap/i);
    expect(renderPlain(report, { includeFishingStats: false }).content).not.toContain('Rare 1!');
  });

  it('filters known credentials, URLs, local paths and unknown callback entries before rendering', () => {
    const report = buildNotificationReport({
      kind: 'run_result',
      completeness: 'unknown',
      instanceName: 'label https://private.example/secret',
      source: { kind: 'schedule', policyName: 'C:\\User Files\\private.txt', slotLabel: 'uid=987654' },
      tasks: [{
        taskId: 1, label: 'Daily short-credential',
        entry: '/home/private/file.log', seenSucceeded: false, seenFailed: true,
      }],
    }, ['short-credential']);
    const secrets = /private|short-credential|987654/;
    expect(JSON.stringify(report)).not.toMatch(secrets);
    expect(renderPlain(report).content).not.toMatch(secrets);
    expect(renderPlain(buildNotificationPreview()).content).not.toMatch(secrets);
  });
});

it('escapes filtered report fields and preserves six QQ fishing items and coverage notes', async () => {
  await i18n.changeLanguage('zh-CN');
  const sample = buildNotificationPreview();
  if (sample.kind !== 'run_result' || !sample.fishing) throw Error('Missing fishing data');
  const report = buildNotificationReport({
    ...sample,
    tasks: [{ taskId: 1, label: '*_[]()#\\🐟\nsecret-value', seenFailed: true, seenSucceeded: false }],
    fishing: {
      ...sample.fishing,
      fishNames: { ...sample.fishing.fishNames, status: 'complete' },
      stopReason: undefined,
      rareFish: [
        { rarity: 'gold', name: '[鱼]' + '🐟'.repeat(100), count: 1 },
        { rarity: 'purple', name: '*紫*', count: 2 },
        { rarity: 'unknown' as 'gold', name: '未知', count: 1 },
      ],
    },
  }, ['secret-value']);
  const text = renderQqMarkdown(report);
  expect(text).not.toContain('secret-value');
  expect(text).toContain('\\*\\_\\[\\]\\(\\)\\#\\\\🐟');
  const lines = text.slice(text.indexOf('🎣')).split('\n');
  expect(lines[0]).toBe('🎣 钓鱼小结');
  expect(lines[1]).toContain('⏱️ 钓鱼用时');
  expect(lines[2]).toMatch(/1 场.*抛竿 12.*渔获 8.*逃脱 2.*超时 2/);
  expect(lines[3]).toMatch(/🟨金色 0.*🟪紫色 0.*金边 0.*新鱼种 1/);
  expect(lines[4]).toContain('🟨金·\\[鱼\\]');
  expect(lines[4]).toContain('…×1、🟪紫·\\*紫\\*×2、未知×1');
  expect(lines[5]).toContain('停止原因：未记录');
  expect(lines[6]).toContain('重叠场次');
  expect(renderQqMarkdown(report, { includeFishingStats: false })).not.toContain('🎣');
  expect(renderPlain(report).content).not.toMatch(/🟨|🟪|🎣/);
});

it('distinguishes missing and partial metrics in compact QQ reports', async () => {
  await i18n.changeLanguage('zh-CN');
  const sample = buildNotificationPreview();
  if (sample.kind !== 'run_result' || !sample.fishing) throw Error('Missing fishing data');
  sample.fishing.sessions = 2;
  sample.fishing.catches = { status: 'partial', recordedSessions: 1, totalSessions: 2, total: 3 };
  sample.fishing.durationSecs = { status: 'missing', recordedSessions: 0, totalSessions: 2, total: null };
  const text = renderQqMarkdown(sample, { detailLevel: 'compact' });
  expect(text).toContain('无法确认本轮所有任务');
  expect(text).toContain('钓鱼用时 未记录');
  expect(text).toContain('渔获：3（1\\/2 场有记录）');
  expect(text).toContain('不代表本轮实际渔获的下限');
});

it('dates both formats by local task end across New Year', async () => {
  await i18n.changeLanguage('zh-CN');
  const report = buildNotificationReport({
    kind: 'run_result', completeness: 'unknown', instanceName: '鱼塘自动钓鱼',
    time: {
      startedAt: new Date(2026, 11, 31, 23, 59).getTime(),
      endedAt: new Date(2027, 0, 1, 0, 1).getTime(), approximate: true,
    },
    tasks: [{ taskId: 1, label: '钓鱼', seenSucceeded: false, seenFailed: true }],
  });
  expect(renderPlain(report).title).toBe('01-01：鱼塘自动钓鱼，1个任务未完成。');
  expect(renderQqMarkdown(report).split('\n')[0]).toBe('**01-01：鱼塘自动钓鱼，1个任务未完成。**');
});

it('separates the fishing summary and sign-off by one blank line', async () => {
  await i18n.changeLanguage('zh-CN');
  const report = buildNotificationPreview();
  for (const detailLevel of ['compact', 'detailed'] as const) {
    const md = renderQqMarkdown(report, { detailLevel });
    const plain = renderPlain(report, { detailLevel }).content;
    expect(md).toContain('\n\n🎣 钓鱼小结');
    expect(plain).toContain('\n\n— 钓鱼小结 —');
    const noFish = renderQqMarkdown(report, { detailLevel, includeFishingStats: false });
    for (const body of [md, plain, noFish]) {
      expect(body.endsWith('\n\nMaaPetit敬上')).toBe(true);
      expect(body).not.toContain('\n\n\n');
    }
  }
});

it('keeps fish names and stop reasons out of both compact formats', async () => {
  await i18n.changeLanguage('zh-CN');
  const report = buildNotificationPreview();
  if (report.kind !== 'run_result' || !report.fishing) throw Error('Missing fishing data');
  report.fishing.fishNames.status = 'complete';
  report.fishing.rareFish = [{ name: '专属鱼名', rarity: 'gold', count: 1 }];
  report.fishing.stopReason = '专属停止原因';
  const compact = { detailLevel: 'compact' } as const;
  for (const body of [renderPlain(report, compact).content, renderQqMarkdown(report, compact)]) {
    expect(body).not.toMatch(/专属鱼名|专属停止原因|金边|抛竿|新鱼种|鱼名未记录/);
    expect(body).toContain('渔获：8');
  }
  expect(renderQqMarkdown(report, compact)).toContain('🟨金色 0 · 🟪紫色 0');
  for (const body of [renderPlain(report).content, renderQqMarkdown(report)]) {
    expect(body).toContain('专属鱼名');
    expect(body).toContain('专属停止原因');
  }
});

it('dates progress and stopped titles and keeps completeness warnings out of progress reports', async () => {
  await i18n.changeLanguage('zh-CN');
  const time = {
    startedAt: new Date(2026, 11, 12, 9, 0).getTime(),
    endedAt: new Date(2026, 11, 12, 9, 30).getTime(),
    approximate: true,
  } as const;
  const progress = buildNotificationReport({
    kind: 'run_result',
    status: 'progress',
    completeness: 'unknown',
    instanceName: '主账号',
    time,
    tasks: [],
  });
  for (const detailLevel of ['detailed', 'compact'] as const) {
    const plain = renderPlain(progress, { detailLevel });
    const md = renderQqMarkdown(progress, { detailLevel });
    expect(plain.title).toBe('12-12：主账号 · 海岸巡逻钓鱼中');
    expect(md.split('\n')[0]).toBe('**12-12：主账号 · 海岸巡逻钓鱼中**');
    expect(plain.content).not.toContain('无法确认本轮所有任务');
    expect(md).not.toContain('无法确认本轮所有任务');
    const unavailable = '暂未获取到本次钓鱼统计。';
    expect(plain.content).toContain(unavailable);
    expect(md).toContain(unavailable);
    expect(renderPlain(progress, { detailLevel, includeFishingStats: false }).content).not.toContain(unavailable);
  }

  const pondProgress = buildNotificationReport({
    kind: 'run_result',
    status: 'progress',
    progressMode: 'inland_lake',
    completeness: 'unknown',
    instanceName: '主账号',
    time,
    tasks: [],
  });
  for (const detailLevel of ['detailed', 'compact'] as const) {
    const plain = renderPlain(pondProgress, { detailLevel });
    const md = renderQqMarkdown(pondProgress, { detailLevel });
    expect(plain.title).toBe('12-12：主账号 · 鱼塘自动钓鱼中');
    expect(md.split('\n')[0]).toBe('**12-12：主账号 · 鱼塘自动钓鱼中**');
    expect(plain.content).not.toContain('无法确认本轮所有任务');
    expect(md).not.toContain('无法确认本轮所有任务');
  }

  const stopped = buildNotificationReport({
    kind: 'run_result',
    status: 'stopped',
    completeness: 'unknown',
    instanceName: '主账号',
    time,
    tasks: [],
  });
  expect(renderPlain(stopped).title).toBe('12-12：主账号 · 任务已手动停止');
  expect(renderQqMarkdown(stopped).split('\n')[0]).toBe('**12-12：主账号 · 任务已手动停止**');
  expect(renderPlain(stopped).content).toContain('无法确认本轮所有任务');
  expect(renderQqMarkdown(stopped, { detailLevel: 'compact' })).toContain('无法确认本轮所有任务');

  await i18n.changeLanguage('en-US');
  expect(renderPlain(progress).title).toBe('12-12: 主账号 · Coastal Patrol fishing in progress');
  expect(renderQqMarkdown(progress)).not.toContain('Overall task completion could not be verified.');
});
