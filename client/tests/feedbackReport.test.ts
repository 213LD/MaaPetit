import { describe, expect, it } from 'vitest';
import { defaultExternalNotificationSettings } from '@/types/config';
import { captureFeedback, feedbackUrl, formatFeedback } from '@/utils/feedbackReport';
import { STARTUP_FREE_NOTICE_LOG_ID } from '@/utils/runtimeLogPersistence';

const log = (id: string, message: string, type: 'error' | 'warning' | 'info' = 'error') => ({
  id, message, type, timestamp: new Date(2026, 11, 14, 9, 5, 2),
});
const state: Parameters<typeof captureFeedback>[0] = {
  activeInstanceId: 'one',
  instances: [{
    id: 'one', name: 'private tab', isRunning: false,
    selectedTasks: ['fishing_coastal', 'daily'].map((taskName) => ({
      id: taskName, taskName, enabled: true, expanded: false, optionValues: {}, customName: 'private alias',
    })),
  }],
  instanceTaskRunStatus: { one: { fishing_coastal: 'failed', daily: 'succeeded' } },
  instanceLogs: { one: [], two: [log('other', 'private message')] },
  externalNotification: defaultExternalNotificationSettings,
};
const draft = { problem: 'timeout', steps: '1. Start\n2. Wait', expected: 'continue', display: '1080p', phase: 'reel' };
const t = (key: string) => key.split('.').pop()!;

describe('feedback report', () => {
  it('uses allowlisted environment fields, selected task IDs and stable section order', () => {
    const snapshot = captureFeedback(state, { entries: [
      { key: 'projectVersion', value: '1.2.3' },
      { key: 'os', value: 'Windows' },
      { key: 'arch', value: 'x64' },
      { key: 'elevated', value: 'false' },
      { key: 'currentLogFile', value: 'private.log' },
    ] });
    expect(formatFeedback(draft, snapshot, true, t)).toBe([
      '[problem] timeout', '[steps] 1. Start\n2. Wait', '[expected] continue',
      '[environment] MaaPetit: 1.2.3 · OS: Windows x64 · Elevated: false\ndisplay: 1080p',
      '[tasks] fishing_coastal (failed)\nphase: reel', '[logs]\nnoLogs',
    ].join('\n\n'));
  });

  it('keeps the latest 21 warnings and errors from this tab, excluding the startup notice', () => {
    const one = Array.from({ length: 22 }, (_, i) => log(String(i), 'failure ' + i));
    one.push(log('warn', 'retry', 'warning'), log('skip', 'info', 'info'),
      log(STARTUP_FREE_NOTICE_LOG_ID, 'notice', 'warning'));
    const snapshot = captureFeedback({ ...state, instanceLogs: { ...state.instanceLogs, one } }, { entries: [] });
    one.push(log('new', 'later'));
    expect(snapshot.logs).toHaveLength(21);
    expect(snapshot.logs[0]).toBe('[2026-12-14 09:05:02] [error] failure 2');
    expect(snapshot.logs[20]).toContain('[warning] retry');
    expect(formatFeedback(draft, snapshot, false, t)).not.toContain('[logs]');
  });

  it('redacts common credentials, paths, URLs and account IDs before previewing', () => {
    const one = [
      log('secret', 'uid=123456 token=hidden https://example.com/secret'),
      log('path', 'file C:\\Users\\private\\data'),
      log('long', 'x'.repeat(450)),
    ];
    const snapshot = captureFeedback({ ...state, instanceLogs: { one } }, { entries: [] });
    const report = formatFeedback({ ...draft, problem: 'CDK=secret ghp_hidden' }, snapshot, true, t);
    expect(report).not.toMatch(/123456|hidden|example|private|secret|x{300}/);
    expect(report).toContain('***');
  });

  it('masks structured account IDs and complete notification secrets before partial replacements', () => {
    const snapshot = captureFeedback({
      ...state,
      externalNotification: {
        ...defaultExternalNotificationSettings,
        configs: [{ id: 'bot', type: 'qqBot', appId: '', userOpenid: '', appSecret: 'top secret' }],
      },
      instanceLogs: { one: [log('bot', 'token=top secret'), log('json', '{"uid":"123456789","account":"user123"}')] },
    }, { entries: [] });
    const report = formatFeedback({ ...draft, problem: '{"uid": 987654321}' }, snapshot, true, t);
    expect(report).not.toMatch(/top|secret|123456789|user123|987654321/);
  });

  it('still produces a local report without a selected tab or system data', () => {
    const snapshot = captureFeedback({ ...state, activeInstanceId: null }, { entries: [] });
    expect(snapshot).toEqual({ tasks: [], logs: [], archiveLogs: [], environment: [] });
    expect(formatFeedback(draft, snapshot, true, t)).toContain('[environment] display: 1080p');
    expect(feedbackUrl).toBe('https://github.com/architect9331/MaaPetit/issues/new?template=bug_report.yml');
  });
});
