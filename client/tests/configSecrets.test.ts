import { describe, expect, it, vi } from 'vitest';
import { sanitizeCredentialBackup, saveConfig } from '@/services/configService';
import { defaultConfig } from '@/types/config';
import type { Instance, OptionDefinition } from '@/types/interface';
import { buildTabConfigExportText, importTabConfigFromText } from '@/utils/tabExportImport';
import { decryptPasswordOptionValues, preparePasswordOptionValues } from '@/utils/passwordOptionValues';
import { encryptSecret } from '@/utils/secretCrypto';

vi.mock('@/utils/backendApi', () => ({
  apiPut: vi.fn().mockRejectedValue(new Error('offline')),
}));

const options = {
  field: { type: 'input', inputs: [{ name: 'visible' }, { name: 'pin', password: true }] },
} as Record<string, OptionDefinition>;

async function buildLegacyShareText(wire: unknown): Promise<string> {
  const compressed = await new Response(
    new Blob([JSON.stringify(wire)]).stream().pipeThrough(new CompressionStream('deflate-raw')),
  ).arrayBuffer();
  const binary = Array.from(new Uint8Array(compressed), (byte) => String.fromCharCode(byte)).join('');
  const base64 = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `project://tab-sharing/v1/tab/${base64}`;
}

describe('config secret boundaries', () => {
  it('does not cache a failed browser save or report success', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem });
    try {
      expect((await saveConfig('', defaultConfig, 'project')).ok).toBe(false);
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves v2 for local restore and drops legacy fields', () => {
    const backup = sanitizeCredentialBackup(JSON.stringify({
      settings: {
        externalNotification: { configs: [{ body: 'enc:v1:unsafe', headers: 'unsafe', appSecret: 'unsafe', url: 'enc:v2:sealed' }] },
        runResultWebhook: 'unsafe', proxy: { url: 'https://user:unsafe@proxy' },
      },
      encryptedValues: { pin: 'unsafe', other: 'enc:v2:other' },
      values: { url: 'unsafe', args: 'unsafe' },
    }));
    expect(backup).not.toContain('unsafe');
    expect(backup).toContain('enc:v2:sealed');
    expect(backup).toContain('enc:v2:other');
  });

  it('keeps empty sensitive strings in local backups', () => {
    const backup = sanitizeCredentialBackup(JSON.stringify({
      instances: [{ preActions: [{ program: 'demo', args: '' }] }],
      settings: {
        externalNotification: { configs: [{ body: '', headers: '', appSecret: '', url: '' }] },
      },
      globalOptionValues: { input: { values: { pin: '' }, encryptedValues: { pin: '' } } },
    }));
    const parsed = JSON.parse(backup ?? '{}');

    expect(parsed.instances[0].preActions[0].args).toBe('');
    expect(parsed.settings.externalNotification.configs[0]).toMatchObject({
      body: '', headers: '', appSecret: '', url: '',
    });
    expect(parsed.globalOptionValues.input.encryptedValues.pin).toBe('');
  });

  it('migrates legacy passwords and preserves opaque WebUI values', () => {
    const pin = encryptSecret('unsafe', 'MXU-INPUT-project-field-pin');
    const load = (value: string) => decryptPasswordOptionValues({
      field: { type: 'input', values: { pin: '' }, encryptedValues: { pin: value } },
    }, options, 'project');
    expect(preparePasswordOptionValues(load(pin), options).field)
      .toMatchObject({ values: { pin: '' }, encryptedValues: { pin: 'unsafe' } });
    expect(preparePasswordOptionValues(load('enc:v2:opaque'), options).field)
      .toMatchObject({ values: { pin: '' }, encryptedValues: { pin: 'enc:v2:opaque' } });
  });

  it.each([true, false])('filters actual share codes with option definitions present = %s', async (known) => {
    const instance = {
      name: 'test', preActions: [{ id: 'pre', program: 'demo', args: 'unsafe' }],
      selectedTasks: [{
        id: 'task', taskName: '__MXU_WEBHOOK__', enabled: true,
        optionValues: {
          field: { type: 'input', values: { visible: 'ok', pin: 'unsafe' }, encryptedValues: { old: 'unsafe' } },
          __MXU_WEBHOOK_OPTION__: { type: 'input', values: { url: 'unsafe' } },
          __MXU_LAUNCH_OPTION__: { type: 'input', values: { program: 'demo', args: 'unsafe' } },
        },
      }],
    } as unknown as Instance;
    const text = await buildTabConfigExportText(instance, 'project', '', '', known ? options : undefined);
    const { payload } = await importTabConfigFromText('project', text);
    expect(JSON.stringify(payload)).not.toMatch(/unsafe|encryptedValues/);
    expect(JSON.stringify(payload)).toContain('demo');
    if (known) expect(JSON.stringify(payload)).toContain('ok');
    expect(JSON.stringify(instance)).toContain('unsafe');
  });

  it('drops encrypted values from legacy share codes during import', async () => {
    const text = await buildLegacyShareText({
      t: [{
        i: 'task',
        tn: '__MXU_WEBHOOK__',
        e: true,
        ov: {
          field: {
            t: 'in',
            v: { visible: 'ok' },
            ev: { pin: 'enc:v2:foreign' },
          },
        },
      }],
    });

    const { payload } = await importTabConfigFromText('project', text);
    expect(payload.selectedTasks[0].optionValues.field).toEqual({
      type: 'input',
      values: { visible: 'ok' },
    });
    expect(JSON.stringify(payload)).not.toMatch(/encryptedValues|enc:v2:foreign/);
  });
});
