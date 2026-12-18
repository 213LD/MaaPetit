import { describe, expect, it } from 'vitest';
import { defaultExternalNotificationSettings, type AppSettings, type ExternalNotificationSettings } from '@/types/config';
import { encryptSecret } from '@/utils/secretCrypto';
import { sanitizeCredentialBackup } from '@/services/configService';
import {
  loadExternalNotificationSettings,
  serializeExternalNotificationSettings,
} from '@/utils/notificationConfig';

describe('external notification config migration and normalization', () => {
  it('drops the old GET setting even when the channel list is malformed', () => {
    for (const externalNotification of [undefined, { configs: 'invalid' }]) {
      const settings = { runResultWebhook: 'https://legacy.example', externalNotification };
      expect(loadExternalNotificationSettings(settings as unknown as AppSettings))
        .toEqual(defaultExternalNotificationSettings);
    }
  });

  it('removes retired channels before decryption, backup and reload', () => {
    const settings = {
      runResultWebhook: 'enc:v2:retired',
      externalNotification: {
        delivery: { enable: true, detailLevel: 'compact' },
        configs: [{ type: 'legacyWebhook', id: 'old', url: 'enc:v2:retired' }],
      },
    };
    const runtime = loadExternalNotificationSettings(settings as unknown as AppSettings);
    expect(runtime.delivery.enable).toBe(false);
    expect(serializeExternalNotificationSettings(runtime).configs).toEqual([]);
    const backup = sanitizeCredentialBackup(JSON.stringify({ settings }))!;
    expect(backup).not.toMatch(/retired|legacyWebhook|runResultWebhook/);
    expect(loadExternalNotificationSettings(JSON.parse(backup).settings)).toEqual(runtime);
  });

  it('reads legacy v1 and prepares plaintext for authenticated encryption', () => {
    const encoded = 'enc:v1:' + encryptSecret('old-key', 'MXU-NOTIFICATION-project');
    const migrated = loadExternalNotificationSettings({
      externalNotification: {
        ...defaultExternalNotificationSettings,
        configs: [{ type: 'customWebhook', id: 'old', url: encoded, headers: '', body: '{}' }],
      },
    }, 'project');
    expect(serializeExternalNotificationSettings(migrated).configs[0]).toMatchObject({ url: 'old-key' });
  });

  it('prefers botCommands over legacy qqCommands, separates botControl, and defaults both to disabled', () => {
    const load = (delivery: Record<string, unknown>) => loadExternalNotificationSettings({
      externalNotification: { delivery: { enable: true, ...delivery }, configs: [] },
    } as unknown as AppSettings).delivery;
    expect(load({}).botCommands).toBe(false);
    expect(load({}).botControl).toBe(false);
    expect(load({ qqCommands: true }).botCommands).toBe(true);
    expect(load({ qqCommands: false }).botCommands).toBe(false);
    expect(load({ botCommands: true, qqCommands: false }).botCommands).toBe(true);
    expect(load({ botCommands: false, qqCommands: true }).botCommands).toBe(false);
    expect(load({ botCommands: true }).botControl).toBe(false);
    expect(load({ botCommands: true, botControl: true }).botControl).toBe(true);

    const saved = serializeExternalNotificationSettings({
      delivery: {
        ...defaultExternalNotificationSettings.delivery,
        botCommands: false,
        botControl: true,
        qqCommands: true,
      },
      configs: [],
    }).delivery;
    expect(saved.botCommands).toBe(false);
    expect(saved.botControl).toBe(true);
    expect('qqCommands' in saved).toBe(false);
  });

  it('defaults to disabled with empty configs when no settings exist', () => {
    const s = loadExternalNotificationSettings({});
    expect(s.configs).toHaveLength(0);
    expect(s.delivery.enable).toBe(false);
    expect(s.delivery.sendOnRadiantCatch).toBe(true);
  });

  it('defaults missing radiant catch delivery to enabled and preserves an explicit opt-out', () => {
    const missing = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true },
        configs: [],
      } as unknown as ExternalNotificationSettings,
    });
    expect(missing.delivery.sendOnRadiantCatch).toBe(true);

    const optedOut = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true, sendOnRadiantCatch: false },
        configs: [],
      } as unknown as ExternalNotificationSettings,
    });
    expect(optedOut.delivery.sendOnRadiantCatch).toBe(false);
  });

  it.each([undefined, true, false])('round trips radiant preference %s without changing a locked channel', initial => {
    const locked = [{
      field: 'headers', reason: 'keyMissing',
      scope: { kind: 'externalNotification', channelId: 'stable', index: 0 },
    }] as const;
    const configs = [{
      id: 'stable', type: 'customWebhook' as const, url: 'https://example.invalid',
      headers: 'enc:v2:fixture', body: '{}', enabled: false,
    }];
    const delivery = { ...defaultExternalNotificationSettings.delivery };
    if (initial === undefined) delete delivery.sendOnRadiantCatch;
    else delivery.sendOnRadiantCatch = initial;
    const loaded = loadExternalNotificationSettings({ externalNotification: { delivery, configs } }, undefined, locked);
    expect(loaded.delivery.sendOnRadiantCatch).toBe(initial !== false);
    for (const value of [initial !== false, initial === false]) {
      loaded.delivery.sendOnRadiantCatch = value;
      const saved = serializeExternalNotificationSettings(loaded, locked);
      const restored = loadExternalNotificationSettings({ externalNotification: saved }, undefined, locked);
      expect(restored.configs).toEqual(configs);
      expect(restored.delivery).toEqual({ ...delivery, sendOnRadiantCatch: value });
    }
  });

  it('preserves the order and delivery preferences of remaining channels', () => {
    const mixed = {
      externalNotification: {
        delivery: { enable: true, detailLevel: 'compact', includeFishingStats: false },
        configs: [
          { id: 'q', type: 'qqBot', appId: 'kept' },
          { id: 'old', type: 'legacyWebhook', url: 'https://legacy.example/' },
          { id: 'unknown', type: 'serverChan' },
          { id: 'custom', type: 'customWebhook', url: 'https://a.example/' },
        ],
      },
    };
    const saved = serializeExternalNotificationSettings(
      loadExternalNotificationSettings(mixed as unknown as AppSettings),
    );
    expect(saved.configs.map((c) => c.id)).toEqual(['q', 'custom']);
    expect(saved.delivery).toMatchObject(mixed.externalNotification.delivery);
    expect(loadExternalNotificationSettings({ externalNotification: saved })).toEqual(saved);
  });

  it('keeps the in-memory snapshot stable before the desktop encryption boundary', () => {
    const runtime = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'c1',
            type: 'customWebhook',
            url: 'https://a.example/token',
            headers: 'Authorization: Bearer abc',
            body: '{"k":"{title}"}',
          },
        ],
      },
    });
    const saved = serializeExternalNotificationSettings(runtime);
    const savedCfg = saved.configs[0];
    expect(savedCfg.type).toBe('customWebhook');
    if (savedCfg.type === 'customWebhook') {
      expect(savedCfg).toEqual(runtime.configs[0]);
    }

    const back = loadExternalNotificationSettings({ externalNotification: saved });
    const backCfg = back.configs[0];
    expect(backCfg.type).toBe('customWebhook');
    if (backCfg.type === 'customWebhook') {
      expect(backCfg.url).toBe('https://a.example/token');
      expect(backCfg.headers).toBe('Authorization: Bearer abc');
      expect(backCfg.body).toBe('{"k":"{title}"}');
    }
  });

  it('reads unprefixed plaintext fields and preserves undecryptable values without clearing', () => {
    const plain = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: false, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'c1',
            type: 'customWebhook',
            url: 'https://a.example/',
            headers: '',
            body: 'plain-body',
          },
        ],
      },
    });
    expect(plain.configs[0].type === 'customWebhook' && plain.configs[0].body).toBe('plain-body');

    const corrupted = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: false, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'c1',
            type: 'customWebhook',
            url: 'enc:v1:%%%invalid%%%',
            headers: '',
            body: '',
          },
        ],
      },
    });
    expect(corrupted.configs[0].type === 'customWebhook' && corrupted.configs[0].url).toBe(
      '%%%invalid%%%',
    );
  });

  it('preserves QQ fields before the desktop encryption boundary', () => {
    const runtime = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'q1',
            type: 'qqBot',
            appId: '1024',
            appSecret: 'plain-secret',
            userOpenid: 'OPENID_X',
          },
        ],
      },
    });
    expect(runtime.configs).toHaveLength(1);
    expect(runtime.configs[0]).toMatchObject({ type: 'qqBot', format: 'plain' });
    if (runtime.configs[0].type === 'qqBot') runtime.configs[0].format = 'markdown';

    const saved = serializeExternalNotificationSettings(runtime);
    const savedQq = saved.configs[0];
    expect(savedQq.type).toBe('qqBot');
    if (savedQq.type === 'qqBot') {
      expect(savedQq.format).toBe('markdown');
      expect(savedQq.appSecret).toBe('plain-secret');
      expect(savedQq.appId).toBe('1024');
      expect(savedQq.userOpenid).toBe('OPENID_X');
    }

    const back = loadExternalNotificationSettings({ externalNotification: saved });
    expect(back.configs[0]).toMatchObject({ format: 'markdown' });
    expect(back.configs[0].type === 'qqBot' && back.configs[0].appSecret).toBe('plain-secret');
  });

  it('fills missing defaults and isolates fields with invalid runtime types', () => {
    const missing = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true },
        configs: [{ id: 'c1', type: 'customWebhook' }],
      } as unknown as ExternalNotificationSettings,
    });
    expect(missing.delivery.sendWhenComplete).toBe(true);
    expect(missing.delivery.sendWhenError).toBe(true);
    if (missing.configs[0].type === 'customWebhook') {
      expect(missing.configs[0].url).toBe('');
      expect(missing.configs[0].body).toBe('');
    }

    const wrongTypes = loadExternalNotificationSettings({
      externalNotification: {
        configs: [
          { id: 123, type: 'customWebhook', url: 456, headers: true, body: null, format: 123 },
          { id: 'q1', type: 'qqBot', format: 42, qqMarkdown: false, appId: 999, appSecret: 's', userOpenid: 'o' },
        ],
      } as unknown as ExternalNotificationSettings,
    } as AppSettings);
    expect(wrongTypes.configs[0]).not.toHaveProperty('format');
    expect(wrongTypes.configs[1]).toMatchObject({ format: 'plain' });
    expect(wrongTypes.configs[1]).not.toHaveProperty('qqMarkdown');
    expect(typeof wrongTypes.configs[0].id).toBe('string');
    expect(wrongTypes.configs[0].id).not.toBe('123');
    if (wrongTypes.configs[0].type === 'customWebhook') {
      expect(wrongTypes.configs[0].url).toBe('');
      expect(wrongTypes.configs[0].headers).toBe('');
      expect(wrongTypes.configs[0].body).toBe('');
    }
    if (wrongTypes.configs[1].type === 'qqBot') {
      expect(wrongTypes.configs[1].appId).toBe('');
      expect(wrongTypes.configs[1].appSecret).toBe('s');
    }
  });
});

it('keeps manual stop notifications off by default and persists opt-in', () => {
  const settings = loadExternalNotificationSettings({});
  expect(settings.delivery.sendWhenStopped).toBe(false);
  settings.delivery.sendWhenStopped = true;
  const externalNotification = serializeExternalNotificationSettings(settings);
  expect(loadExternalNotificationSettings({ externalNotification }).delivery.sendWhenStopped).toBe(true);
});

it('round-trips an explicit channel opt-out while leaving absent and malformed flags unset', () => {
  const old = { id: 'old', type: 'customWebhook', url: 'https://example.org', headers: '', body: '' } as const;
  const qq = { id: 'qq', type: 'qqBot', appId: '', appSecret: '', userOpenid: '', enabled: false } as const;
  const malformed = { ...old, id: 'malformed', enabled: 'false' };
  const runtime = loadExternalNotificationSettings({
    externalNotification: {
      ...defaultExternalNotificationSettings,
      configs: [old, qq, malformed],
    } as unknown as ExternalNotificationSettings,
  });
  const saved = serializeExternalNotificationSettings(runtime);
  expect(saved.configs.map((config) => config.enabled)).toEqual([undefined, false, undefined]);
  expect(loadExternalNotificationSettings({ externalNotification: saved })).toEqual(runtime);
});
