import { describe, expect, it } from 'vitest';

import {
  IDLE_RELEASE_MS,
  isIdle,
  isWin32Instance,
  nextIdleState,
  type IdleProbe,
} from '@/utils/idleRelease';

const idle: IdleProbe = {
  enabled: true,
  win32: true,
  connected: true,
  running: false,
  reserved: false,
};

describe('idle release', () => {
  it('starts counting when the instance becomes idle and releases after the delay', () => {
    const first = nextIdleState(undefined, idle, 1_000);
    expect(first).toEqual({ idleSince: 1_000, release: false });
    expect(nextIdleState(first.idleSince, idle, 1_000 + IDLE_RELEASE_MS - 1).release).toBe(false);
    expect(nextIdleState(first.idleSince, idle, 1_000 + IDLE_RELEASE_MS)).toEqual({
      idleSince: 1_000,
      release: true,
    });
  });

  it.each([
    ['the setting is off', { enabled: false }],
    ['the controller is not Win32', { win32: false }],
    ['the window is not connected', { connected: false }],
    ['a task is running', { running: true }],
    ['a task is starting', { reserved: true }],
  ])('keeps the connection and resets the countdown when %s', (_name, patch) => {
    const probe = { ...idle, ...patch };
    expect(isIdle(probe)).toBe(false);
    expect(nextIdleState(0, probe, IDLE_RELEASE_MS * 10)).toEqual({
      idleSince: undefined,
      release: false,
    });
  });

  it('counts the delay from the end of the last run', () => {
    const before = nextIdleState(undefined, idle, 0);
    const during = nextIdleState(before.idleSince, { ...idle, running: true }, 20_000);
    expect(during.idleSince).toBeUndefined();
    const after = nextIdleState(during.idleSince, idle, 25_000);
    expect(after).toEqual({ idleSince: 25_000, release: false });
    expect(nextIdleState(after.idleSince, idle, 25_000 + IDLE_RELEASE_MS).release).toBe(true);
  });

  it('picks the controller the same way as starting a task', () => {
    const pi = {
      controller: [
        { name: 'petit_windows', type: 'Win32' },
        { name: 'petit_linux', type: 'Linux' },
      ],
    } as Parameters<typeof isWin32Instance>[0];
    expect(isWin32Instance(pi, undefined)).toBe(true);
    expect(isWin32Instance(pi, 'petit_windows')).toBe(true);
    expect(isWin32Instance(pi, 'petit_linux')).toBe(false);
    expect(isWin32Instance(null, undefined)).toBe(false);
  });
});
