import { describe, expect, it } from 'vitest';

import { buildTaskFailureHint, resolveTaskFailureReason } from '@/utils/taskFailureHints';

describe('buildTaskFailureHint', () => {
  it('可信白名单入口返回固定提示文案', () => {
    expect(buildTaskFailureHint({ entryName: 'daily_routine', taskLabel: '一条龙' })).toBe(
      'taskRuntime.failureHints.daily_routine',
    );
    expect(
      buildTaskFailureHint({ entryName: '__MXU_PRETASK__start_game', taskLabel: '启动游戏' }),
    ).toBe('taskRuntime.failureHints.start_game');
    expect(buildTaskFailureHint({ entryName: 'crop_market_check', taskLabel: '作物' })).toBe(
      'taskRuntime.failureHints.crop_market_check',
    );
    expect(
      buildTaskFailureHint({ entryName: 'galactic_bazaar_daily', taskLabel: '星际商队' }),
    ).toBe('taskRuntime.failureHints.galactic_bazaar_daily');
  });

  it('未识别或缺失入口返回 null', () => {
    expect(buildTaskFailureHint({ entryName: 'unknown_entry', taskLabel: '未知任务' })).toBeNull();
    expect(buildTaskFailureHint({ entryName: '', taskLabel: '' })).toBeNull();
  });

  it('提示只取决于入口，与动态任务名无关', () => {
    const withSecret = buildTaskFailureHint({
      entryName: 'daily_routine',
      taskLabel: 'ERROR raw stack token=secret',
    });
    const plain = buildTaskFailureHint({ entryName: 'daily_routine', taskLabel: '一条龙' });
    expect(withSecret).toBe(plain);
  });
});

describe('resolveTaskFailureReason', () => {
  it('命中白名单时返回固定提示', () => {
    expect(resolveTaskFailureReason({ entryName: 'daily_routine', taskLabel: '一条龙' })).toBe(
      'taskRuntime.failureHints.daily_routine',
    );
  });

  it('未命中时使用固定兜底，绝不使用动态内容', () => {
    const reason = resolveTaskFailureReason({
      entryName: 'unknown_entry',
      taskLabel: 'Error: connect ECONNREFUSED 127.0.0.1:8080',
    });
    expect(reason).toBe('taskRuntime.notifyFailureGenericReason');
    expect(reason).not.toContain('ECONNREFUSED');
  });
});
