import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

vi.mock('@/utils/paths', async () => {
  const actual = await vi.importActual<typeof import('@/utils/paths')>('@/utils/paths');
  return {
    ...actual,
    isTauri: () => true,
    getCacheDir: async () => '/mock/cache',
  };
});

import { saveConfig } from '@/services/configService';
import type { MxuConfig } from '@/types/config';

function makeConfig(theme: 'light' | 'dark', language: string): MxuConfig {
  return {
    version: '1.0',
    instances: [
      {
        id: 'tab-1',
        name: '默认',
        controllerName: 'win32_ctrl',
        resourceName: 'default_res',
        tasks: [],
      },
    ],
    settings: { theme, language },
    globalOptionValues: {},
    recentlyClosed: [],
    interfaceTaskSnapshot: [],
    newTaskNames: [],
    lastActiveInstanceId: 'tab-1',
    presetInitialized: true,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('configService.saveConfig concurrency safety', () => {
  beforeEach(() => { invoke.mockReset(); });

  it('waits for an older desktop commit before submitting the next one', async () => {
    const firstWriteGate = deferred();
    const firstWriteStarted = deferred();
    invoke.mockImplementationOnce(async () => {
      firstWriteStarted.resolve();
      await firstWriteGate.promise;
    });

    const olderSave = saveConfig('/mock/app', makeConfig('light', 'zh-CN'), 'MaaPetit');
    await firstWriteStarted.promise;

    const newerSave = saveConfig('/mock/app', makeConfig('dark', 'en-US'), 'MaaPetit');

    // Allow microtasks to run; while serialized, the second write must not start yet.
    await Promise.resolve();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);

    firstWriteGate.resolve();
    const [ok1, ok2] = await Promise.all([olderSave, newerSave]);

    expect(ok1.ok).toBe(true);
    expect(ok2.ok).toBe(true);
    expect(invoke).toHaveBeenNthCalledWith(2, 'save_desktop_config', {
      config: makeConfig('dark', 'en-US'),
    });
  });

  it('continues processing subsequent queued saves after an earlier write fails', async () => {
    invoke.mockRejectedValueOnce(new Error('disk busy'));

    const [firstOk, secondOk] = await Promise.all([
      saveConfig('/mock/app', makeConfig('light', 'zh-CN'), 'MaaPetit'),
      saveConfig('/mock/app', makeConfig('dark', 'en-US'), 'MaaPetit'),
    ]);

    expect(firstOk.ok).toBe(false);
    expect(secondOk.ok).toBe(true);

    expect(invoke).toHaveBeenNthCalledWith(2, 'save_desktop_config', {
      config: makeConfig('dark', 'en-US'),
    });
  });
});
