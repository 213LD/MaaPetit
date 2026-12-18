import { expect, it } from 'vitest';

import { classifyWebHeartbeat } from '../src/utils/webHeartbeat';
import enUS from '../src/i18n/locales/en-US';
import jaJP from '../src/i18n/locales/ja-JP';
import koKR from '../src/i18n/locales/ko-KR';
import viVN from '../src/i18n/locales/vi-VN';
import zhCN from '../src/i18n/locales/zh-CN';
import zhTW from '../src/i18n/locales/zh-TW';

it('distinguishes forbidden heartbeat responses from connection failures', () => {
  expect(classifyWebHeartbeat(403, false, 'text/plain')).toBe('forbidden');
  expect(classifyWebHeartbeat(401, false, 'application/json')).toBe('login');
  expect(classifyWebHeartbeat(200, true, 'application/json')).toBe('ready');
  expect(classifyWebHeartbeat(200, true, 'text/html')).toBe('error');
  expect(classifyWebHeartbeat(502, false, 'text/plain')).toBe('error');
});

it('provides a forbidden-origin message in every shipped locale', () => {
  for (const locale of [zhCN, zhTW, enUS, jaJP, koKR, viVN]) {
    expect(locale.webserver.originForbidden.trim()).not.toBe('');
  }
});
