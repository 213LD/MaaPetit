import { describe, expect, it } from 'vitest';

import type { ExternalNotificationSettings } from '../src/types/config';
import type { ProjectInterface } from '../src/types/interface';
import {
  buildClientConfigSnapshot,
  formatDiagnosticSnapshotLines,
  toExportClientContext,
  type ClientConfigSnapshotInput,
} from '../src/utils/diagnosticContext';
import type { FileLoggerStatus } from '../src/utils/fileLogWriter';

const projectInterface: ProjectInterface = {
  interface_version: 2,
  name: 'MaaPetit',
  version: '0.2.2',
  controller: [
    { name: 'win', type: 'Win32' },
    { name: 'adb', type: 'Adb' },
  ],
  resource: [{ name: 'Official', path: ['resource'] }],
  task: [],
};

const externalNotification: ExternalNotificationSettings = {
  delivery: {
    enable: true,
    sendWhenComplete: true,
    sendWhenError: true,
  },
  configs: [
    {
      id: 'webhook',
      type: 'customWebhook',
      url: 'https://hooks.example/secret-token',
      headers: 'Authorization: Bearer secret-header',
      body: '{"token":"secret-body"}',
    },
    {
      id: 'qq',
      type: 'qqBot',
      appId: 'appId-value',
      appSecret: 'qq-secret',
      userOpenid: 'openid-abc',
    },
  ],
};

const logFileStatus: FileLoggerStatus = {
  state: 'ready',
  logsDir: '/secret/location/debug',
  logFileName: '2026-12-10-1.log',
  queuedCount: 0,
  droppedCount: 1,
  writtenLines: 12,
  writtenBatches: 2,
  retryCount: 3,
  lastDiagnostic: {
    phase: 'append',
    kind: 'transient',
    message: 'ENOENT /secret/location/debug',
    attempt: 1,
    error: new Error('secret error'),
  },
};

const input: ClientConfigSnapshotInput = {
  projectInterface,
  projectName: 'MaaPetit',
  projectVersion: '0.2.2',
  clientVersion: '0.2.2',
  mode: 'prod',
  maafwVersion: '5.0.0',
  os: 'windows',
  osVersion: 'Windows 11',
  arch: 'x86_64',
  tauriVersion: '2.7.1',
  elevated: true,
  webview2Mode: 'bundled',
  locale: 'zh-CN',
  uiLanguage: 'zh-CN',
  timezone: 'Asia/Shanghai',
  autostartEnabled: true,
  launchedByAutostart: false,
  quitAfterRun: true,
  autoRunOnLaunch: false,
  autoStartConfigured: true,
  activeInstance: { controllerName: 'adb', resourceName: 'Official' },
  instances: [{ controllerName: 'win' }, { controllerName: 'adb' }, { controllerName: 'missing' }],
  updateChannel: 'beta',
  autoUpdate: true,
  proxyUrl: 'http://alice:pa55@127.0.0.1:7890',
  tcpCompatMode: true,
  hdrCaptureMode: 'force',
  hdrBrightness: 120,
  minimizeToTray: true,
  webServerEnabled: true,
  allowLanAccess: false,
  logRetentionDays: 14,
  devMode: true,
  externalNotification,
  logFileStatus,
};

function entries(inputValue: ClientConfigSnapshotInput): Record<string, string> {
  return Object.fromEntries(
    buildClientConfigSnapshot(inputValue).entries.map(({ key, value }) => [key, value]),
  );
}

function joinedLines(inputValue: ClientConfigSnapshotInput): string {
  return formatDiagnosticSnapshotLines(buildClientConfigSnapshot(inputValue)).join('\n');
}

describe('whitelisted client snapshot', () => {
  it('extracts controller types, counts and switches', () => {
    const snapshot = entries(input);

    expect(snapshot.activeControllerType).toBe('Adb');
    expect(snapshot.activeResourceName).toBe('Official');
    expect(snapshot.instanceCount).toBe('3');
    expect(snapshot.controllerCounts).toBe('Adb×1, Win32×1, unknown×1');
    expect(snapshot.webview2Mode).toBe('bundled');
    expect(snapshot.uiLanguage).toBe('zh-CN');
    expect(entries({ webview2Mode: 'n/a' }).webview2Mode).toBe('n/a');
    expect(snapshot.proxyScheme).toBe('http');
    expect(snapshot.externalNotification).toBe(
      'enabled=true (customWebhook×1, qqBot×1)',
    );
    expect(snapshot.autostartEnabled).toBe('true');
    expect(snapshot.launchedByAutostart).toBe('false');
    expect(snapshot.quitAfterRun).toBe('true');
    expect(snapshot.autoStartConfigured).toBe('true');
    expect(snapshot.updateChannel).toBe('beta');
    expect(snapshot.currentLogFile).toBe('2026-12-10-1.log');
    expect(snapshot.fileLoggerStatus).toBe(
      'state=ready writtenLines=12 writtenBatches=2 droppedCount=1 retryCount=3 lastDiagnostic=append:transient#1',
    );
  });

  it('never emits credentials, paths, addresses, window titles or custom names', () => {
    const raw = {
      ...input,
      cdk: 'cdk-value',
      cdkEncrypted: 'enc-cdk',
      githubPat: 'ghp_abcdefghijklmnopqrstuvwxyz',
      githubPatEncrypted: 'enc-pat',
      password: 'hunter2',
      connectedProgramPath: 'C:\\Users\\alice\\Game\\game.exe',
      backgroundImage: 'C:\\Users\\alice\\Pictures\\bg.png',
      webview2Path: 'C:\\Users\\alice\\WebView2',
      adbAddress: '127.0.0.1:5555',
      adbSerial: 'ADB-123456',
      windowTitle: 'Private Window Title',
      instanceName: 'Private Instance',
      schedulePolicyName: 'Private Schedule',
      activeInstance: {
        controllerName: 'adb',
        resourceName: 'Official',
        name: 'Private Instance',
        windowTitle: 'Private Window Title',
      },
      instances: [
        { controllerName: 'win', name: 'Private Instance' },
        { controllerName: 'adb', schedulePolicyName: 'Private Schedule' },
      ],
    } as unknown as ClientConfigSnapshotInput;

    const text = joinedLines(raw);
    for (const secret of [
      'cdk-value',
      'enc-cdk',
      'ghp_abcdefghijklmnopqrstuvwxyz',
      'enc-pat',
      'hunter2',
      'alice',
      '127.0.0.1',
      '5555',
      'ADB-123456',
      'Private Window Title',
      'Private Instance',
      'Private Schedule',
      'secret-token',
      'secret-header',
      'secret-body',
      'qq-secret',
      'openid-abc',
      'appId-value',
      '/secret/location',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('omits absent optional fields instead of emitting placeholders', () => {
    const snapshot = entries({});
    expect(snapshot).toEqual({});
    expect(formatDiagnosticSnapshotLines(buildClientConfigSnapshot({}))).toEqual([]);
  });

  it('maps proxy schemes without exposing host, port or credentials', () => {
    expect(entries({ proxyUrl: 'socks5://user:pass@10.0.0.2:1080' }).proxyScheme).toBe(
      'socks5',
    );
    expect(entries({ proxyUrl: 'https://user:pass@example.com:443' }).proxyScheme).toBe(
      'https',
    );
    expect(entries({ proxyUrl: 'ftp://example.com' }).proxyScheme).toBe('other');
    expect(entries({ proxyUrl: '' }).proxyScheme).toBe('none');
    expect(entries({}).proxyScheme).toBeUndefined();
  });

  it('summarizes disabled and empty notification setups', () => {
    const disabled: ExternalNotificationSettings = {
      delivery: { enable: false, sendWhenComplete: true, sendWhenError: true },
      configs: [{ id: 'webhook', type: 'customWebhook', headers: '', body: '{}', url: 'https://example.com/x' }],
    };
    expect(entries({ externalNotification: disabled }).externalNotification).toBe('disabled');
    expect(
      entries({
        externalNotification: {
          delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
          configs: [],
        },
      }).externalNotification,
    ).toBe('enabled=true');
  });

  it('builds a Rust export payload without raw diagnostic messages', () => {
    const payload = toExportClientContext(buildClientConfigSnapshot(input));

    expect(payload.clientVersion).toBe('0.2.2');
    expect(payload.maafwVersion).toBe('5.0.0');
    expect(payload.currentLogFile).toBe('2026-12-10-1.log');
    expect(payload.locale).toBe('zh-CN');
    expect(payload.timezone).toBe('Asia/Shanghai');
    expect(payload.fileLoggerStatus).toContain('state=ready');
    expect(payload.summaryLines).toContain('uiLanguage: zh-CN');
    expect(payload.summaryLines.length).toBeGreaterThan(5);
    expect(payload.summaryLines).toContain('activeControllerType: Adb');
    // 已由 [Environment] / [Client context] 单独展示的字段不再重复进 Snapshot。
    for (const key of [
      'os:',
      'clientVersion:',
      'maafwVersion:',
      'fileLoggerStatus:',
      'currentLogFile:',
    ]) {
      expect(payload.summaryLines.some((line) => line.startsWith(key))).toBe(false);
    }
    expect(JSON.stringify(payload)).not.toContain('/secret/location');
  });
});
