import { afterEach, describe, expect, it } from 'vitest';
import { taskStartService } from '@/services/taskStartService';
import type { Instance } from '@/types/interface';

const instance = { id: 'instance-a', name: 'A' } as unknown as Instance;

describe('remote start service', () => {
  afterEach(() => {
    taskStartService.setRequestHandler(null);
  });

  it('waits for the Toolbar handler after switching pages', async () => {
    const pending = taskStartService.startWithPreflight(instance);
    taskStartService.setRequestHandler(async () => ({ status: 'started' }));
    await expect(pending).resolves.toEqual({ status: 'started' });
  });

  it('returns the structured failed reason from the handler', async () => {
    taskStartService.setRequestHandler(async () => ({
      status: 'failed',
      reason: 'permission',
    }));
    await expect(taskStartService.startWithPreflight(instance)).resolves.toEqual({
      status: 'failed',
      reason: 'permission',
    });
  });

  it('forwards the Bot request id to the Toolbar handler', async () => {
    let seen: string | undefined;
    taskStartService.setRequestHandler(async (_instance, options) => {
      seen = options?.requestId;
      return { status: 'started' };
    });
    await expect(
      taskStartService.startWithPreflight(instance, { requestId: 'request-1' }),
    ).resolves.toEqual({ status: 'started' });
    expect(seen).toBe('request-1');
  });
});
