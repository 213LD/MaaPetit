import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/stores/appStore', () => ({ useAppStore: { getState: () => ({ backendOS: 'windows', backendArch: 'x86_64' }) } }));
vi.mock('@/services/configService', () => ({ backupConfigBeforeUpdate: vi.fn() }));

import {
  extractChangelogForVersion,
  findChangelogEntryForVersion,
  loadLocalChangelog,
  normalizeChangelogVersion,
  parseChangelogEntries,
} from '../src/services/updateService';
import { resolveChangelogSelection } from '../src/components/ChangelogModal';

afterEach(() => {
  invokeMock.mockReset();
  vi.unstubAllGlobals();
});

describe('CHANGELOG.md parsing & version lookup (#253)', () => {
  it('parses the repository CHANGELOG.md into ordered release entries with dates and bodies', () => {
    const markdown = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
    const entries = parseChangelogEntries(markdown);

    expect(entries.length).toBeGreaterThanOrEqual(5);
    expect(entries[0].version).toMatch(/^\d+\.\d+\.\d+/);
    expect(entries[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(entries[0].body.length).toBeGreaterThan(20);
    expect(entries.every((entry) => entry.version.length > 0 && entry.body.length > 0)).toBe(true);

    // extractChangelogForVersion remains consistent with parsed entries (with or without v prefix).
    expect(extractChangelogForVersion(markdown, entries[0].version)).toBe(entries[0].body);
    expect(extractChangelogForVersion(markdown, `v${entries[0].version}`)).toBe(entries[0].body);
  });

  it('handles UTF-8 BOM, CRLF, optional dates, v prefixes, and skips empty placeholder sections', () => {
    const sample = [
      '\uFEFF# 更新日志',
      '',
      '## [待发布]',
      '',
      '## [v0.2.6-beta.1] - 2026-12-10',
      '### ✨ 新功能',
      '- 新增常驻更新日志',
      '',
      '## [0.2.5]',
      '- 修复若干问题',
      '',
      '## Invalid heading without brackets',
      '- ignored',
      '',
    ].join('\r\n');

    const entries = parseChangelogEntries(sample);
    expect(entries).toEqual([
      {
        version: '0.2.6-beta.1',
        date: '2026-12-10',
        body: '### ✨ 新功能\n- 新增常驻更新日志',
      },
      {
        version: '0.2.5',
        date: '',
        body: '- 修复若干问题',
      },
    ]);
    expect(parseChangelogEntries('')).toEqual([]);
  });

  it('normalizes versions and matches case-insensitively', () => {
    const entries = parseChangelogEntries(
      '## [0.2.6-beta.1] - 2026-12-10\n- beta\n\n## [0.2.5] - 2026-12-09\n- stable\n',
    );
    expect(normalizeChangelogVersion(' v0.2.6-beta.1 ')).toBe('0.2.6-beta.1');
    expect(findChangelogEntryForVersion(entries, 'V0.2.6-BETA.1')?.version).toBe('0.2.6-beta.1');
    expect(findChangelogEntryForVersion(entries, '0.2.5')?.version).toBe('0.2.5');
    expect(findChangelogEntryForVersion(entries, '9.9.9')).toBeNull();
    expect(findChangelogEntryForVersion(entries, '')).toBeNull();
  });
});

describe('resolveChangelogSelection (#253)', () => {
  const entries = [
    { version: '0.2.6-beta.1', date: '2026-12-10', body: '- latest beta' },
    { version: '0.2.5', date: '2026-12-10', body: '- stable release' },
    { version: '0.2.4', date: '2026-12-09', body: '- older release' },
  ];

  it('selects the matching current version on the current tab without unmatched warning', () => {
    const result = resolveChangelogSelection(entries, 'v0.2.5', 'current', '');
    expect(result.currentEntry?.version).toBe('0.2.5');
    expect(result.displayEntry?.version).toBe('0.2.5');
    expect(result.unmatchedCurrentVersion).toBe(false);
  });

  it('falls back to the newest entry and flags unmatchedCurrentVersion for unreleased stable tags', () => {
    const result = resolveChangelogSelection(entries, '0.2.9', 'current', '');
    expect(result.currentEntry).toBeNull();
    expect(result.displayEntry?.version).toBe('0.2.6-beta.1');
    expect(result.unmatchedCurrentVersion).toBe(true);
  });

  it('suppresses unmatched warning for debug builds while still showing the latest changelog', () => {
    const result = resolveChangelogSelection(entries, 'DEBUG_VERSION', 'current', '');
    expect(result.currentEntry).toBeNull();
    expect(result.displayEntry?.version).toBe('0.2.6-beta.1');
    expect(result.unmatchedCurrentVersion).toBe(false);
  });

  it('switches cleanly to any selected historical version on the history tab', () => {
    const selected = resolveChangelogSelection(entries, '0.2.5', 'history', '0.2.4');
    expect(selected.displayEntry?.version).toBe('0.2.4');
    expect(selected.unmatchedCurrentVersion).toBe(false);

    const fallbackToCurrent = resolveChangelogSelection(entries, '0.2.5', 'history', 'missing');
    expect(fallbackToCurrent.displayEntry?.version).toBe('0.2.5');
  });

  it('handles empty entries safely across both tabs', () => {
    expect(resolveChangelogSelection([], '0.2.5', 'current', '')).toEqual({
      currentEntry: null,
      displayEntry: null,
      unmatchedCurrentVersion: false,
    });
    expect(resolveChangelogSelection([], '0.2.5', 'history', '0.2.5')).toEqual({
      currentEntry: null,
      displayEntry: null,
      unmatchedCurrentVersion: false,
    });
  });
});

describe('loadLocalChangelog transport (#253)', () => {
  it('uses Tauri read_local_file IPC when running inside desktop runtime', async () => {
    vi.stubGlobal('window', { __TAURI__: {}, location: { protocol: 'tauri:', hostname: 'localhost', host: 'localhost' } });
    invokeMock.mockResolvedValue('# 更新日志\n\n## [0.2.6] - 2026-12-10\n- ok');

    const content = await loadLocalChangelog();
    expect(invokeMock).toHaveBeenCalledWith('read_local_file', { filename: 'CHANGELOG.md' });
    expect(content).toContain('0.2.6');
  });

  it('fetches /api/local-file?path=CHANGELOG.md in browser WebUI mode and throws on HTTP error', async () => {
    vi.stubGlobal('window', { location: { protocol: 'http:', hostname: '127.0.0.1', host: '127.0.0.1:5000' } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '## [0.2.5]\n- webui' })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => 'not found' });
    vi.stubGlobal('fetch', fetchMock);

    await expect(loadLocalChangelog()).resolves.toContain('webui');
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/local-file?path=CHANGELOG.md');
    await expect(loadLocalChangelog()).rejects.toThrow('HTTP 404');
  });
});

describe('persistent entry points wiring (#253)', () => {
  it('exposes persistent changelog buttons in both UpdateSection and AboutSection', () => {
    const updateSection = readFileSync(
      new URL('../src/components/settings/UpdateSection.tsx', import.meta.url),
      'utf8',
    );
    const aboutSection = readFileSync(
      new URL('../src/components/settings/AboutSection.tsx', import.meta.url),
      'utf8',
    );

    expect(updateSection).toContain('data-testid="open-changelog-from-update"');
    expect(updateSection).toContain('<ChangelogModal');
    expect(aboutSection).toContain('data-testid="open-changelog-from-about"');
    expect(aboutSection).toContain('<ChangelogModal');
  });
});
