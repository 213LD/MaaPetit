import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assist: false,
  daily: false,
}));

vi.mock('@/services/explorationService', () => ({
  explorationOwnsWindow: () => mocks.assist,
  dailyWindowReserved: () => mocks.daily,
  suspendExplorationForUpdate: vi.fn(async () => true),
  resumeExplorationAfterUpdate: vi.fn(),
}));


import { assistIsOnlyBlocker, updateBlockers } from '@/services/silentUpdater';
import { useAppStore } from '@/stores/appStore';

function setRunningTasks(running: boolean) {
  useAppStore.setState({
    instances: [
      {
        id: 'instance-a',
        label: 'Instance A',
        isRunning: running,
      } as never,
    ],
  });
}

describe('update blockers while the resident assist is running', () => {
  beforeEach(() => {
    mocks.assist = false;
    mocks.daily = false;
    setRunningTasks(false);
  });

  it('treats the resident assist as the only blocker when nothing else is running', () => {
    mocks.assist = true;
    expect(assistIsOnlyBlocker(updateBlockers())).toBe(true);
  });

  it('keeps waiting when a queued task is running', () => {
    mocks.assist = true;
    setRunningTasks(true);
    const blockers = updateBlockers();
    expect(blockers.runningTasks).toBe(true);
    expect(assistIsOnlyBlocker(blockers)).toBe(false);
  });

  it('keeps waiting while a daily window is reserved', () => {
    mocks.assist = true;
    mocks.daily = true;
    expect(assistIsOnlyBlocker(updateBlockers())).toBe(false);
  });

  it('does not pre-empt the assist when it is not running', () => {
    expect(updateBlockers().assist).toBe(false);
    expect(assistIsOnlyBlocker(updateBlockers())).toBe(false);
  });
});
