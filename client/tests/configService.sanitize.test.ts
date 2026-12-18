import { describe, expect, it } from 'vitest';

import { backupLabel, parseBackupSuffix, sanitizeCredentialBackup } from '@/services/configService';

const CDK = 'SUPER_SECRET_CDK_1234';
const PAT = 'ghp_SUPERSECRETPATVALUE';
const CDK_ENC = 'ENC_CDK_BLOB_ABCDEF';
const PAT_ENC = 'ENC_PAT_BLOB_ABCDEF';

/** All field names that must never survive into a backup. */
const FORBIDDEN_KEYS = [
  'cdk',
  'cdkEncrypted',
  'cdkLast4',
  'cdkConfigured',
  'githubPat',
  'githubPatEncrypted',
  'githubPatLast4',
  'githubPatConfigured',
];

function collectKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      collectKeys(child, out);
    }
  }
  return out;
}

function expectNoSecret(text: string): void {
  for (const secret of [CDK, PAT, CDK_ENC, PAT_ENC]) {
    expect(text).not.toContain(secret);
  }
}

describe('configService.sanitizeCredentialBackup', () => {
  it('strips credential fields from JSONC that contains comments', () => {
    const input = `{
  // 旧版 MirrorChyan CDK（明文）
  "cdk": "${CDK}",
  "cdkEncrypted": "${CDK_ENC}",
  "mirrorChyan": {
    "channel": "stable",
    "cdkLast4": "1234",
    "githubPat": "${PAT}",
    "githubPatEncrypted": "${PAT_ENC}",
    "customMirrors": ["https://mirror.example.com"]
  },
  "theme": "dark", // 普通设置必须保留
}`;

    const output = sanitizeCredentialBackup(input);

    expect(output).not.toBeNull();
    expectNoSecret(output as string);

    const parsed = JSON.parse(output as string) as Record<string, unknown>;
    expect(parsed.theme).toBe('dark');
    expect(parsed.mirrorChyan).toEqual({
      channel: 'stable',
      customMirrors: ['https://mirror.example.com'],
    });
    // JSONC comments are dropped because the backup is re-serialized; a comment
    // may itself contain a pasted CDK/PAT.
    expect(output as string).not.toContain('旧版 MirrorChyan CDK');

    const keys = collectKeys(parsed);
    for (const forbidden of FORBIDDEN_KEYS) {
      expect(keys).not.toContain(forbidden);
    }
  });

  it('strips credential fields nested inside arrays', () => {
    const input = JSON.stringify({
      groups: [
        { name: 'a', cdk: CDK },
        { name: 'b', nested: [{ githubPat: PAT, keep: 1 }] },
      ],
    });

    const output = sanitizeCredentialBackup(input);

    expect(output).not.toBeNull();
    expectNoSecret(output as string);

    const parsed = JSON.parse(output as string) as Record<string, unknown>;
    expect(parsed).toEqual({
      groups: [{ name: 'a' }, { name: 'b', nested: [{ keep: 1 }] }],
    });
    const keys = collectKeys(parsed);
    expect(keys).not.toContain('cdk');
    expect(keys).not.toContain('githubPat');
  });

  it('re-serializes when there is nothing to strip and drops comments', () => {
    const input = `{
  // 普通注释
  "theme": "light",
  "mirrorChyan": { "channel": "stable" },
}`;

    const output = sanitizeCredentialBackup(input);

    expect(output).not.toBeNull();
    expect(JSON.parse(output as string)).toEqual({
      theme: 'light',
      mirrorChyan: { channel: 'stable' },
    });
    expect(output as string).not.toContain('普通注释');
    expect(output as string).not.toContain('//');
  });

  it('returns null for content that cannot be parsed as JSONC', () => {
    for (const bad of ['not json at all', '', '   ', '{ "cdk": "x", ', '[] trailing']) {
      expect(sanitizeCredentialBackup(bad), `expected null for ${JSON.stringify(bad)}`).toBeNull();
    }
  });

  it('returns null for non-object JSON values (a backup must be an object)', () => {
    for (const value of ['[]', '[1, 2]', '"cdk"', '123', 'null', 'true']) {
      expect(sanitizeCredentialBackup(value), `expected null for ${value}`).toBeNull();
    }
  });

  it('returns null for comment-only content that may still embed a secret', () => {
    const input = `// cdk: ${CDK}\n// githubPat: ${PAT}`;
    expect(sanitizeCredentialBackup(input)).toBeNull();
  });
});

describe('backupLabel', () => {
  it('shows host wall time for current and legacy backup names', () => {
    expect(backupLabel('mxu-MaaPetit-20261218-090510.345678.json')).toBe('2026-12-18 09:05:10');
    expect(backupLabel('mxu-MaaPetit-20261218-090510-2.json')).toBe('2026-12-18 09:05:10');
    expect(backupLabel('manual.json')).toBe('manual.json');
  });
});

describe('configService.parseBackupSuffix', () => {
  it('parses only the numeric suffix after the timestamp', () => {
    expect(parseBackupSuffix('mxu-MaaPetit-20260501-120000.json')).toBe(0);
    expect(parseBackupSuffix('mxu-MaaPetit-20260501-120000-1.json')).toBe(1);
    expect(parseBackupSuffix('mxu-MaaPetit-20260501-120000-10.json')).toBe(10);
    expect(parseBackupSuffix('mxu-MaaPetit-20260501-120000-abc.json')).toBe(0);
  });
});
