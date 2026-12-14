import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import * as persistence from '@/utils/runtimeLogPersistence';
import type { LogEntry } from '@/stores/types';

const { sanitize, browser } = vi.hoisted(() => ({
  sanitize: vi.fn(),
  browser: { supported: false },
}));

vi.mock('dompurify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('dompurify')>();
  return {
    default: {
      get isSupported() {
        return browser.supported || actual.default.isSupported;
      },
      sanitize,
    },
  };
});

const storageKey = 'mxu.runtime-logs.v1';
const contents = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => contents.get(key) ?? null,
  setItem: vi.fn((key: string, value: string) => contents.set(key, value)),
  removeItem: (key: string) => contents.delete(key),
};
const rawEntry = { id: 'entry', timestamp: '2026-12-09T00:00:00.000Z', type: 'focus', message: 'Plain text' };
const log: LogEntry = { ...rawEntry, type: 'focus', timestamp: new Date(rawEntry.timestamp) };

function seed(logs: Record<string, unknown>) {
  contents.set(storageKey, JSON.stringify({ version: 1, logs }));
}

beforeEach(() => {
  vi.useFakeTimers();
  contents.clear();
  browser.supported = false;
  sanitize.mockReset();
  localStorage.setItem.mockClear();
  vi.stubGlobal('window', { localStorage, setTimeout, clearTimeout });
});

afterEach(() => {
  persistence.clearPersistedRuntimeLogs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps only the purifier output when restoring rich text', () => {
  const html = '<strong>Focus</strong><script></script><img alt="Icon" onerror="">';
  browser.supported = true;
  sanitize.mockReturnValue('<strong>Focus</strong><img alt="Icon">');
  seed({ tab: [{ ...rawEntry, html }] });

  expect(persistence.loadPersistedRuntimeLogs(100).tab[0]).toEqual({
    ...log, html: '<strong>Focus</strong><img alt="Icon">',
  });
  expect(sanitize).toHaveBeenCalledExactlyOnceWith(html, { ADD_ATTR: ['target', 'rel', 'style'] });
});

it('drops restored HTML in Node and keeps the plain-text message', () => {
  seed({ tab: [{ ...rawEntry, html: '<b>Focus</b>' }] });

  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({ tab: [log] });
  expect(sanitize).not.toHaveBeenCalled();
});

it('keeps valid entries alongside malformed entries and buckets', () => {
  seed({
    tab: [
      null,
      1,
      { ...rawEntry, id: 123 },
      { ...rawEntry, id: 'bad-message', message: null },
      { ...rawEntry, id: 'bad-type', type: 'unknown' },
      { ...rawEntry, id: 'bad-date', timestamp: 'invalid' },
      { ...rawEntry, id: 'null-date', timestamp: null },
      { ...rawEntry, html: 12 },
    ],
    corruptBucket: { ...rawEntry },
  });

  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({ tab: [log] });
});

it('deduplicates by ID and retains the newest entries up to the requested limit', () => {
  const entries = Array.from({ length: 102 }, (_, i) => ({
    ...rawEntry,
    id: String(i),
    timestamp: new Date(Date.parse(rawEntry.timestamp) + i * 1000).toISOString(),
  }));
  seed({ tab: [...entries.reverse(), { ...entries[0], message: 'Replacement' }] });

  const { tab } = persistence.loadPersistedRuntimeLogs(100);
  expect(tab.map((entry) => entry.id)).toEqual(Array.from({ length: 100 }, (_, i) => String(i + 2)));
  expect(tab.at(-1)?.message).toBe('Replacement');
});

it('flushes the latest snapshot immediately and cancels the debounce timer', () => {
  persistence.persistRuntimeLogs({ tab: [log] }, 100);
  const latest = { ...log, id: 'latest' };
  persistence.persistRuntimeLogs({ tab: [latest] }, 100);
  expect(localStorage.getItem(storageKey)).toBeNull();

  persistence.flushPersistedRuntimeLogs();

  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({ tab: [latest] });
  expect(vi.getTimerCount()).toBe(0);
  expect(localStorage.setItem).toHaveBeenCalledTimes(1);
});

it('also cancels an idle callback that was already queued', () => {
  const requestIdleCallback = vi.fn(() => 7);
  const cancelIdleCallback = vi.fn();
  Object.assign(window, { requestIdleCallback, cancelIdleCallback });
  persistence.persistRuntimeLogs({ tab: [log] }, 100);
  vi.advanceTimersByTime(250);
  expect(requestIdleCallback).toHaveBeenCalledTimes(1);

  persistence.flushPersistedRuntimeLogs();

  expect(cancelIdleCallback).toHaveBeenCalledWith(7);
  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({ tab: [log] });
});

it('cancels a pending write instead of resurrecting cleared instance logs', () => {
  persistence.persistRuntimeLogs({ tabA: [log] }, 100);
  persistence.clearPersistedRuntimeLogs('tabA', 100);
  vi.advanceTimersByTime(300);

  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({});
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels a pending update for the sole stored instance when cleared', () => {
  persistence.persistRuntimeLogs({ tabA: [log] }, 100);
  persistence.flushPersistedRuntimeLogs();

  const log2 = { ...log, id: 'entry-2', message: 'Second' };
  persistence.persistRuntimeLogs({ tabA: [log, log2] }, 100);
  persistence.clearPersistedRuntimeLogs('tabA', 100);
  vi.advanceTimersByTime(300);

  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({});
});

it('preserves pending logs for other instances when clearing one instance', () => {
  const logB1 = { ...log, id: 'b1', message: 'B1' };
  const logB2 = { ...log, id: 'b2', message: 'B2' };
  persistence.persistRuntimeLogs({ tabA: [log], tabB: [logB1] }, 100);
  persistence.flushPersistedRuntimeLogs();

  persistence.persistRuntimeLogs({ tabA: [log], tabB: [logB1, logB2] }, 100);
  persistence.clearPersistedRuntimeLogs('tabA', 100);
  vi.advanceTimersByTime(300);

  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({ tabB: [logB1, logB2] });
});

it('does not cancel a scheduled clean write when reading corrupt storage', () => {
  contents.set(storageKey, '{broken-json');
  persistence.persistRuntimeLogs({ tabA: [log] }, 100);

  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({});
  vi.advanceTimersByTime(300);
  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({ tabA: [log] });
});

it('never stores or restores the local markers used to correlate failure reports', () => {
  const markers = { feedbackOrigin: { afterId: 'local-only', taskId: 42 }, taskEvent: { kind: 'started' as const, taskId: 42 } };
  persistence.persistRuntimeLogs({ tab: [{ ...log, ...markers }] }, 100);
  persistence.flushPersistedRuntimeLogs();
  expect(contents.get(storageKey)).not.toMatch(/feedbackOrigin|local-only|taskEvent/);
  seed({ tab: [{ ...rawEntry, ...markers }] });
  expect(persistence.loadPersistedRuntimeLogs(100)).toEqual({ tab: [log] });
});
