import { describe, expect, it } from 'vitest';
import { runRemoteStartFlow } from '@/services/remoteStartFlow';

describe('remote start flow', () => {
  it('revokes execution before pre-actions when the claim fails after preflight', async () => {
    let releasePreflight!: () => void;
    let preflightStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      preflightStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let claimed = false;
    let startedTasks = false;

    const pending = runRemoteStartFlow({
      requestId: 'request-1',
      preflight: async () => {
        preflightStarted();
        await gate;
        return [];
      },
      permissionRequired: async () => false,
      claim: async () => {
        claimed = true;
        return false;
      },
      start: async () => {
        startedTasks = true;
        return 'started';
      },
    });

    await started;
    releasePreflight();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    expect(claimed).toBe(true);
    expect(startedTasks).toBe(false);
  });

  it('starts only after the one-time claim succeeds', async () => {
    const calls: string[] = [];
    const result = await runRemoteStartFlow({
      requestId: 'request-2',
      preflight: async () => {
        calls.push('preflight');
        return [];
      },
      permissionRequired: async () => {
        calls.push('permission');
        return false;
      },
      claim: async () => {
        calls.push('claim');
        return true;
      },
      start: async () => {
        calls.push('start');
        return 'started';
      },
    });
    expect(result).toEqual({ status: 'started' });
    expect(calls).toEqual(['preflight', 'permission', 'claim', 'start']);
  });

  it('does not claim when preflight reports blockers', async () => {
    let claims = 0;
    const result = await runRemoteStartFlow({
      requestId: 'request-3',
      preflight: async () => [{ message: 'blocked' }],
      permissionRequired: async () => {
        throw new Error('permission should not run');
      },
      claim: async () => {
        claims += 1;
        return true;
      },
      start: async () => 'started',
    });
    expect(result).toEqual({ status: 'failed', reason: 'preflight' });
    expect(claims).toBe(0);
  });
});
