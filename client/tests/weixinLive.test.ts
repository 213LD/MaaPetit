import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';
import zhCN from '@/i18n/locales/zh-CN';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { bindingPollMessage, VerificationCode, WeixinLive } from '@/components/settings/notification/weixin/WeixinLive';
import { invoke } from '@tauri-apps/api/core';
import { handleWeixinStartError, handleWeixinResult, restoreWeixinSession, saveWeixinAutomatic, unlinkWeixin, confirmWeixin, automaticWeixin, currentWeixin, setWeixinSession } from '@/utils/weixinSession';

await createInstance().use(initReactI18next).init({
  lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } },
});

const history = vi.hoisted(() => ({ enabled: true, pendingTests: new Map<string, number>(), channels: {} as Record<string, unknown> }));
vi.mock('@/stores/appStore', () => ({
  useAppStore: (select: (state: unknown) => unknown) => select({ notificationDeliveryHistory: history, externalNotification: { delivery: { enable: history.enabled } } }),
}));

vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));

afterEach(() => {
  history.enabled = true;
  history.channels = {};
  history.pendingTests.clear();
  vi.resetAllMocks();
  setWeixinSession('');
  vi.unstubAllEnvs();
});

it('does not start binding or expose a recipient on mount', () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  const markup = renderPanel();
  expect(markup).toContain('未绑定');
  expect(markup).toMatch(/微信扫码.*发送校验码.*确认单聊/);
  expect(markup).toContain('微信 ClawBot（实验性功能）');
  expect(markup).toMatch(/<aside[^>]*text-left[^>]*>.*使用提醒.*隐私说明.*<\/aside>/);
  expect(markup).toContain('仅支持向微信ClawBot发送通知。');
  expect(markup).toContain('不读取微信通讯录');
  expect(markup).toContain('任务结果、用时、钓鱼统计和鱼名');
  expect(markup).not.toContain('定时策略名');
  expect(markup).toContain('不保存消息正文');
  expect(markup).not.toContain('>删除<');
  expect(markup).not.toMatch(/App ID|申请讨论|联系插件维护者|type="text"/);
  expect(markup.match(/<input/g)).toHaveLength(1);
  expect(markup).toContain('type="checkbox"');
  expect(markup).toMatch(/disabled=""[^>]*>.*?扫码绑定微信/);
  expect(markup).not.toMatch(/<img|发送测试消息/);
});

it('requires explicit opt-in for task reports and clears on unlink', () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  setWeixinSession('fixture');
  expect(currentWeixin()).toEqual({ id: 'fixture', type: 'clawbotLive' });
  expect(automaticWeixin()).toBeNull();
  setWeixinSession('fixture', true);
  expect(automaticWeixin()).toEqual(currentWeixin());
  vi.stubEnv('VITE_CLAWBOT_LAB', '1');
  expect(automaticWeixin()).toBeNull();
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  setWeixinSession('');
  expect(currentWeixin()).toBeNull();
  expect(automaticWeixin()).toBeNull();
});

it('offers a copy button and a selectable fallback only for the challenge', () => {
  const html = renderToStaticMarkup(createElement(VerificationCode, { code: 'fixture-code' }));
  expect(html).toContain('justify-center');
  expect(html).toContain('select-all');
  expect(html).toContain('fixture-code');
  expect(html).toContain('复制校验码');
  expect(html).toContain('role="status"');
});

function renderPanel() {
  return renderToStaticMarkup(createElement(WeixinLive, { onClose: () => {} }));
}

it('keeps one channel switch before manual testing and collapses binding details', () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  setWeixinSession('fixture');
  const manual = renderPanel();
  expect(manual).toContain('微信单聊 · 本机直连');
  expect(manual.match(/role="switch"/g)).toHaveLength(1);
  expect(manual).toContain('自动发送');
  expect(manual).toMatch(/aria-checked="false".*发送测试.*展开编辑/);
  expect(manual).not.toMatch(/自动发送任务报告|通知条件|钓鱼统计|解除本地绑定|>删除<|隐私说明/);
  setWeixinSession('fixture', true);
  expect(renderPanel()).toContain('aria-checked="true"');
});

it('restores the saved preference without sending or exposing the handle', async () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '1');
  await restoreWeixinSession();
  expect(invoke).not.toHaveBeenCalled();
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  vi.mocked(invoke).mockResolvedValueOnce({ id: 'fresh', automatic: true, recipient: '••••1234' });
  expect(await restoreWeixinSession()).toBe(true);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('wx_restore');
  expect(automaticWeixin()).toEqual({ id: 'fresh', type: 'clawbotLive' });
  expect(renderPanel()).toContain('aria-checked="true"');
  expect(renderPanel()).not.toContain('fresh');
});

it('persists only confirmed changes and pauses on a failed write or deletion', async () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  vi.mocked(invoke).mockResolvedValueOnce({ id: 'fixture', automatic: false, recipient: '••••1234' });
  await confirmWeixin('fixture');
  expect(automaticWeixin()).toBeNull();
  await saveWeixinAutomatic(true);
  expect(invoke).toHaveBeenLastCalledWith('wx_set_automatic', { id: 'fixture', enabled: true });
  expect(automaticWeixin()?.id).toBe('fixture');
  vi.mocked(invoke).mockRejectedValueOnce('private-detail');
  const pending = saveWeixinAutomatic(false);
  expect(automaticWeixin()).toBeNull();
  expect(await pending).toBe(false);
  expect(renderPanel()).toContain('重新读取');
  expect(renderPanel()).not.toMatch(/private-detail|扫码绑定微信/);
  vi.mocked(invoke).mockRejectedValueOnce('private-detail');
  expect(await unlinkWeixin()).toBe(false);
  expect(renderPanel()).toContain('>删除<');
  expect(await unlinkWeixin()).toBe(true);
  expect(invoke).toHaveBeenLastCalledWith('wx_unlink');
  expect(currentWeixin()).toBeNull();
  expect(renderPanel()).toContain('扫码绑定微信');
});

it('explains a directory conflict and lets the user retry without deleting credentials', async () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  vi.mocked(invoke).mockRejectedValueOnce('其他进程正在使用此目录的微信绑定，请退出另一实例后重试。');
  expect(await restoreWeixinSession()).toBe(false);
  expect(renderPanel()).toContain('退出另一实例');
  expect(renderPanel()).not.toContain('>删除<');
  expect(renderPanel()).toContain('重新读取');
  vi.mocked(invoke).mockResolvedValueOnce({ id: 'retry', automatic: false, recipient: '••••1234' });
  expect(await restoreWeixinSession()).toBe(true);
  expect(renderPanel()).toContain('已绑定');
});

it('never keeps an old recipient when recovery fails or returns empty', async () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  setWeixinSession('old', true);
  vi.mocked(invoke).mockRejectedValueOnce(new Error('private-detail')).mockResolvedValueOnce(null);
  expect(await restoreWeixinSession()).toBe(false);
  expect(currentWeixin()).toBeNull();
  expect(renderPanel()).not.toContain('private-detail');
  expect(await restoreWeixinSession()).toBe(true);
  expect(renderPanel()).toContain('扫码绑定微信');
});

it('replaces the delivery handle only after confirmation and resets automatic delivery', async () => {
  vi.stubEnv('VITE_CLAWBOT_LAB', '0');
  setWeixinSession('old', true, '••••1234');
  vi.mocked(invoke).mockResolvedValueOnce({ id: 'new', automatic: false, recipient: '••••5678' });
  expect(await confirmWeixin('new')).toBe(true);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('wx_confirm', { id: 'new' });
  expect(automaticWeixin()).toBeNull();
  expect(currentWeixin()).toEqual({ id: 'new', type: 'clawbotLive' });
  expect(renderPanel()).not.toMatch(/••••|重新绑定/);
});

it('restores pending tests and shows only the current binding’s delivery feedback', () => {
  setWeixinSession('current');
  history.pendingTests.set('current', 1);
  expect(renderPanel()).toContain('正在发送…');
  history.pendingTests.clear();
  history.channels.current = { source: 'run', result: { status: 'unknown', totalSegments: null, safeErrorCode: 'weixin_candidate' } };
  expect(renderPanel()).toMatch(/role="status"[^>]*border-t[^>]*>.*请在手机上确认是否收到任务报告.*<\/div><\/article>$/);
  setWeixinSession('next');
  expect(renderPanel()).not.toContain('请在手机上确认');
});

it('requires a fresh read when the active record changes and ignores stale feedback', () => {
  setWeixinSession('active', true);
  const result = { type: 'clawbotLive', safeErrorCode: 'weixin_changed' };
  handleWeixinResult({ ...result, id: 'old' });
  expect(automaticWeixin()?.id).toBe('active');
  handleWeixinResult({ ...result, id: 'active' });
  expect(currentWeixin()).toBeNull();
  expect(renderPanel()).toContain('微信绑定已变更');
  expect(renderPanel()).not.toContain('>删除<');
});

it('offers recovery when a second instance binds before scanning starts', () => {
  expect(handleWeixinStartError('private-detail')).toBe(false);
  expect(handleWeixinStartError('微信绑定已变更，请重新读取。')).toBe(true);
  expect(renderPanel()).toContain('>重新读取<');
  expect(renderPanel()).not.toContain('>删除<');
  setWeixinSession('replacement', true);
  expect(handleWeixinStartError('微信绑定已变更，请重新读取。', 'old')).toBe(false);
  expect(currentWeixin()?.id).toBe('replacement');
});

it('publishes the confirmed replacement even if the old delivery is revoked during IPC', async () => {
  setWeixinSession('old', true);
  let finish!: () => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ id: 'new', automatic: false, recipient: '••••1234' });
  }));
  const saving = confirmWeixin('new');
  handleWeixinResult({ type: 'clawbotLive', id: 'old', safeErrorCode: 'weixin_revoked' });
  finish();
  expect(await saving).toBe(true);
  expect(currentWeixin()?.id).toBe('new');
  expect(renderPanel()).toContain('通知示意预览');
  expect(renderPanel()).toContain('启用后向已绑定的微信发送任务报告');
});

it('keeps the previous session only when confirmation expired before writing', async () => {
  setWeixinSession('old', true);
  const retry = vi.fn();
  vi.mocked(invoke).mockResolvedValueOnce({ code: 'candidate_expired' });
  expect(await confirmWeixin('candidate', retry)).toBe(false);
  expect(retry).toHaveBeenCalledOnce();
  expect(automaticWeixin()?.id).toBe('old');
  vi.mocked(invoke).mockRejectedValueOnce('unknown write result');
  expect(await confirmWeixin('candidate', retry)).toBe(false);
  expect(currentWeixin()).toBeNull();
  expect(retry).toHaveBeenCalledOnce();
});

it.each([[false, false], [false, true], [true, false], [true, true]])(
  'separates binding and delivery when master=%s and WeChat=%s', (master, automatic) => {
    history.enabled = master;
    setWeixinSession('fixture', automatic);
    const html = renderPanel();
    expect(html).toContain('已绑定');
    expect(html).toContain('发送测试');
    expect(html.includes('mp-pill-ok')).toBe(master && automatic);
    expect(html).toContain(master && automatic ? '自动接收' : '未开启');
    expect(invoke).not.toHaveBeenCalled();
  },
);

it('keeps waiting and retry notes out of wrongChat during WeChat context polling', () => {
  expect(bindingPollMessage('context')).toBe('');
  expect(bindingPollMessage('context', '仍在等待微信消息，无需重新扫码。')).toBe('retry');
  expect(bindingPollMessage('context', '网络暂时中断，正在重试接收。')).toBe('retry');
  expect(bindingPollMessage('context', '已忽略群消息，请在本人单聊中发送。')).toBe('wrongChat');
  expect(bindingPollMessage('wait', '本次状态查询超时，正在继续等待微信确认，请勿重复扫码。')).toBe('retry');
});

it.each(['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR'])(
  'provides the binding and notification controls without language fallback in %s', async language => {
    const locale = (await import(`../src/i18n/locales/${language}.ts`)).default;
    const fields = locale.notification;
    expect(Object.keys(fields.binding).sort()).toEqual(Object.keys(zhCN.notification.binding).sort());
    for (const name of Object.keys(zhCN.notification)) expect(fields[name]).toBeTruthy();
    expect(locale.aggregator.priceSubscriptions.title).toBeTruthy();
    expect(fields.binding.details).not.toContain('定时策略名');
  },
);
