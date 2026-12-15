import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mutable flag read by the mocked @/utils/paths. vi.hoisted is required
// because vi.mock factories are hoisted above ordinary top-level variables.
const pathState = vi.hoisted(() => ({ tauriAvailable: true }));
const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

vi.mock('@/utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/paths')>();
  return {
    ...actual,
    isTauri: () => pathState.tauriAvailable,
  };
});

import {
  deleteCredential,
  getCredentialStatus,
  setCredential,
  type CredentialStatus,
} from '@/services/credentialService';

const status: CredentialStatus = {
  storage: 'os',
  available: true,
  cdkConfigured: true,
  cdkLast4: '1234',
  githubPatConfigured: false,
  credentialVersion: 3,
  legacyPending: false,
};

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(status);
  pathState.tauriAvailable = true;

});

afterEach(() => {
  pathState.tauriAvailable = true;
});

describe('credentialService Tauri command wrappers', () => {
  it('setCredential invokes set_credential with the kind and the raw value', async () => {
    await setCredential('cdk', '  abcdef  ');
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('set_credential', {
      kind: 'cdk',
      value: '  abcdef  ',
    });
  });

  it('deleteCredential invokes delete_credential', async () => {
    await deleteCredential('githubPat');
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('delete_credential', { kind: 'githubPat' });
  });

  it('getCredentialStatus invokes credential_status without arguments', async () => {
    await getCredentialStatus();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    // The wrapper calls invoke() without an args object; the real
    // @tauri-apps/api/core defaults that to {} before hitting the IPC layer.
    expect(invokeMock).toHaveBeenCalledWith('credential_status');
  });

  it('uses the authenticated API in a browser', async () => {
    pathState.tauriAvailable = false;
    const post = vi.fn().mockResolvedValue(Response.json(status));
    vi.stubGlobal('window', { location: { host: 'localhost' } });
    vi.stubGlobal('fetch', post);
    try {
      expect(await setCredential('cdk', 'abc')).toEqual(status);
      expect(post).toHaveBeenCalledWith('/api/credentials/set', expect.objectContaining({
        method: 'POST', body: JSON.stringify({ kind: 'cdk', value: 'abc' }),
      }));
      expect(invokeMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('propagates host vault failures', async () => {
    await setCredential('cdk', 'secret-123456789');

    await deleteCredential('cdk');

    invokeMock.mockRejectedValueOnce(new Error('vault unavailable'));
    await expect(setCredential('cdk', 'secret-123456789')).rejects.toThrow('vault unavailable');
  });
});
