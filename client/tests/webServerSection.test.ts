import { describe, expect, it } from 'vitest';
import { getAddressOptions, type WebServerInfo } from '@/components/settings/WebServerSection';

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
});
