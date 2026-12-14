import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@/services/configService';

const failingFetch = () =>
  vi.fn(async () => {
    throw new Error('backend unavailable');
  });

describe('configService.loadConfig strict fallback guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('throws instead of returning the default config when allowFallback is false', async () => {
    vi.stubGlobal('fetch', failingFetch());
    await expect(loadConfig('/app', 'MaaPetit', { allowFallback: false })).rejects.toThrow();
  });

  it('keeps the legacy fallback for startup', async () => {
    vi.stubGlobal('fetch', failingFetch());
    const loaded = await loadConfig('/app', 'MaaPetit');
    expect(loaded.config.instances).toEqual([]);
    expect(loaded.lockedSecrets).toEqual([]);
  });
});
