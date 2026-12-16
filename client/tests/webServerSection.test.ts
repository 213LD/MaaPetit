import { describe, expect, it } from 'vitest';
import {
  getAddressOptions,
  getEffectivePortDisplay,
  resolvePortInputCommit,
  type WebServerInfo,
} from '@/components/settings/WebServerSection';

const info: WebServerInfo = {
  running: true,
  port: 12703,
  allowLanAccess: true,
  lanAddresses: [
    { ip: '192.168.1.5', name: 'Wi-Fi' },
    { ip: '10.0.0.2', name: 'Ethernet' },
  ],
};

describe('Web server addresses', () => {
  it('preserves the recommendation and uses the bound port for all interfaces', () => {
    expect(getAddressOptions(info)).toEqual([
      { value: '192.168.1.5', label: 'http://192.168.1.5:12703', description: 'Wi-Fi' },
      { value: '10.0.0.2', label: 'http://10.0.0.2:12703', description: 'Ethernet' },
    ]);
  });

  it('only offers loopback for local listeners or when no LAN IP is available', () => {
    for (const override of [{ allowLanAccess: false }, { lanAddresses: [] }]) {
      expect(getAddressOptions({ ...info, ...override }).map(o => o.label))
        .toEqual(['http://127.0.0.1:12703']);
    }
  });

  it('never advertises a configured address while stopped or loading', () => {
    expect(getAddressOptions(null)).toEqual([]);
    expect(getAddressOptions({ ...info, running: false, port: null })).toEqual([]);
  });

  it('displays actual bound port when fallback occurred without overwriting configured port', () => {
    const fallbackInfo: WebServerInfo = { ...info, port: 12702 };
    expect(getEffectivePortDisplay(fallbackInfo, 12701, false)).toEqual({
      port: 12702,
      fallbackFrom: 12701,
    });
    expect(getEffectivePortDisplay(fallbackInfo, 12702, false)).toEqual({
      port: 12702,
      fallbackFrom: null,
    });
    expect(getEffectivePortDisplay(fallbackInfo, 12705, true)).toEqual({
      port: 12705,
      fallbackFrom: null,
    });
    expect(getEffectivePortDisplay({ ...info, running: false, port: null }, 12701, false)).toEqual({
      port: 12701,
      fallbackFrom: null,
    });
    // Upward fallback is bounded by backend MAX_PORT_ATTEMPTS (10: configured..configured+9).
    expect(getEffectivePortDisplay({ ...info, port: 12710 }, 12701, false)).toEqual({
      port: 12710,
      fallbackFrom: 12701,
    });
    expect(getEffectivePortDisplay({ ...info, port: 12711 }, 12701, false)).toEqual({
      port: 12701,
      fallbackFrom: null,
    });
    // Configured port higher than running port (e.g. pending restart after remount) is never a fallback.
    expect(getEffectivePortDisplay({ ...info, port: 12701 }, 12705, false)).toEqual({
      port: 12705,
      fallbackFrom: null,
    });
  });

  it('keeps fallback port edits clean without spurious config writes or restart prompts', () => {
    const fallbackInfo: WebServerInfo = { ...info, port: 12702 };

    // Focusing and blurring without changing the displayed fallback port is a no-op.
    expect(
      resolvePortInputCommit({
        rawInput: '12702',
        configuredPort: 12701,
        info: fallbackInfo,
        portEditedByUser: false,
      }),
    ).toEqual({ action: 'noop', nextInput: '12702' });

    // Invalid input resets back to the displayed effective port.
    expect(
      resolvePortInputCommit({
        rawInput: '99999',
        configuredPort: 12701,
        info: fallbackInfo,
        portEditedByUser: false,
      }),
    ).toEqual({ action: 'reset', nextInput: '12702' });

    // Explicitly changing port to 12705 commits and requires restart.
    expect(
      resolvePortInputCommit({
        rawInput: '12705',
        configuredPort: 12701,
        info: fallbackInfo,
        portEditedByUser: false,
      }),
    ).toEqual({
      action: 'commit',
      nextInput: '12705',
      nextConfiguredPort: 12705,
      nextPortEdited: true,
      needsRestart: true,
    });

    // Reverting from 12705 back to the active running port 12702 clears the edit flag.
    expect(
      resolvePortInputCommit({
        rawInput: '12702',
        configuredPort: 12705,
        info: fallbackInfo,
        portEditedByUser: true,
      }),
    ).toEqual({
      action: 'commit',
      nextInput: '12702',
      nextConfiguredPort: 12702,
      nextPortEdited: false,
      needsRestart: false,
    });
  });
});
