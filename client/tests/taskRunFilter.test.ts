import { describe, expect, it } from 'vitest';
import { filterTasksForRun } from '@/utils/taskRunFilter';
import type { SelectedTask } from '@/types/interface';

const task = (id: string, taskName: string, enabled = true): SelectedTask => ({
  id,
  taskName,
  enabled,
  optionValues: {},
  expanded: false,
});

describe('filterTasksForRun', () => {
  it('preserves the user-specified queue order and filters disabled tasks', () => {
    const tasks = [
      task('one', 'fishing_coastal'),
      task('two', 'fishing_inland_lake', false),
      task('three', 'fishing_bazaar_bridge'),
      task('four', 'tree_chopping', true),
    ];

    expect(filterTasksForRun(tasks).map((item) => item.id)).toEqual([
      'one',
      'three',
      'four',
    ]);
  });

  it('keeps the explicit start anchor and preserves order after it', () => {
    const tasks = [
      task('one', 'fishing_coastal'),
      task('two', 'fishing_inland_lake', false),
      task('three', 'fishing_bazaar_bridge'),
    ];

    expect(
      filterTasksForRun(tasks, { startFromTaskId: 'two' }).map((item) => item.id),
    ).toEqual(['two', 'three']);
  });

  it('returns only the requested single task', () => {
    const tasks = [
      task('one', 'fishing_coastal'),
      task('two', 'fishing_inland_lake'),
    ];

    expect(
      filterTasksForRun(tasks, { singleTaskId: 'two' }).map((item) => item.id),
    ).toEqual(['two']);
  });
});
