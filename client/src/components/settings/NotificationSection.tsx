import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { isTauri } from '@/utils/paths';
import { hasLockedSecrets, isChannelLocked } from '@/utils/lockedSecrets';
import { ChevronDown, ChevronUp, Plus, QrCode, Send } from 'lucide-react';
import { command } from '@/services/hostClient';
import { openUrl } from '@tauri-apps/plugin-opener';
import clsx from 'clsx';

import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { generateId } from '@/stores/helpers';
import type { ExternalNotificationConfig, QqBotNotificationConfig } from '@/types/config';
import { ChannelAutomatic } from './notification/ChannelAutomatic';
import { useWeixinPanel } from './notification/weixin/useWeixinPanel';
import { SwitchButton } from '@/components/FormControls';
import { HelpTip } from '@/components/ui/HelpTip';
import { buildNotificationPreview } from '@/utils/notificationReport';
import { renderPlain, renderQqMarkdown } from '@/utils/notificationRenderers';

import type { ChannelDeliveryResult, DeliveryStatus } from '@/stores/types';
import { testExternalNotification } from '@/utils/sendExternalNotification';

const deliveryStatuses: DeliveryStatus[] = ['accepted', 'failed', 'partial', 'unknown', 'not_attempted'];
const deliveryStatusPill: Record<DeliveryStatus, string> = {
  accepted: 'mp-pill-ok',
  failed: 'mp-pill-danger',
  partial: 'mp-pill-warn',
  unknown: 'mp-pill-warn',
  not_attempted: '',
};

type BindState = {
  phase: 'waiting' | 'scanned' | 'expired' | 'error';
  qrImage: string;
  qrUrl: string;
  message?: string;
};

const inputClassName =
  'w-full rounded-[8px] border border-border-strong bg-bg-elevated px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted outline-none focus:border-accent';
const labelClassName = 'inline-flex items-center gap-1 text-xs font-semibold text-text-secondary mb-1';

function isChannelConfigured(config: ExternalNotificationConfig, locked = false): boolean {
  if (locked) return true;
  if (config.type === 'qqBot') {
    return Boolean(config.appId && config.appSecret && config.userOpenid);
  }
  return Boolean(config.url?.trim());
}

function summarizeChannel(
  config: ExternalNotificationConfig,
  locked: boolean,
  lockedSummary: string,
): string {
  if (locked) return lockedSummary;
  if (config.type === 'qqBot') {
    if (config.appId && config.userOpenid) {
      return `AppID ${config.appId} · OpenID …${config.userOpenid.slice(-6)}`;
    }
    return '点击下方「扫码绑定」后生成临时二维码，绑定成功后自动折叠为摘要行';
  }
  const url = config.url?.trim();
  if (!url) return '尚未填写推送地址，请展开配置';
  try {
    const { protocol, origin } = new URL(url);
    if (protocol === 'https:' || protocol === 'http:') return origin;
  } catch {
    // A partially entered URL can still contain credentials.
  }
  return '••••••';
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function NotificationSection() {
  const { t, i18n } = useTranslation();
  const {
    externalNotification,
    setExternalNotificationDelivery,
    addExternalNotificationConfig,
    updateExternalNotificationConfig,
    removeExternalNotificationConfig,
    notificationHistory,
    lockedSecrets,
    secretStoreError,
    resetLockedConfigSecrets,
  } = useAppStore(
    useShallow((state) => ({
      externalNotification: state.externalNotification,
      setExternalNotificationDelivery: state.setExternalNotificationDelivery,
      addExternalNotificationConfig: state.addExternalNotificationConfig,
      updateExternalNotificationConfig: state.updateExternalNotificationConfig,
      removeExternalNotificationConfig: state.removeExternalNotificationConfig,
      notificationHistory: state.notificationDeliveryHistory,
      lockedSecrets: state.lockedSecrets,
      secretStoreError: state.secretStoreError,
      resetLockedConfigSecrets: state.resetLockedConfigSecrets,
    })),
  );
  const { delivery, configs } = externalNotification;
  const hasLocked = hasLockedSecrets(lockedSecrets);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [resettingLocked, setResettingLocked] = useState(false);
  const [bindStates, setBindStates] = useState<Record<string, BindState>>({});
  // 方案 B：已配渠道默认折叠为摘要行，新建或未配置/扫码中自动展开
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const pollTimers = useRef<Record<string, ReturnType<typeof setInterval>>>({});
  const mountedRef = useRef(true);
  const bindSeqRef = useRef<Record<string, number>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      Object.values(pollTimers.current).forEach(clearInterval);
      pollTimers.current = {};
    };
  }, []);

  const isChannelExpanded = (config: ExternalNotificationConfig, locked = false): boolean => {
    const bindPhase = bindStates[config.id]?.phase;
    if (bindPhase === 'waiting' || bindPhase === 'scanned') return true;
    if (config.id in expandedOverrides) return expandedOverrides[config.id];
    return !isChannelConfigured(config, locked);
  };

  const pinChannelExpanded = (id: string) => {
    setExpandedOverrides((prev) => (prev[id] === true ? prev : { ...prev, [id]: true }));
  };

  const toggleChannelExpanded = (config: ExternalNotificationConfig, locked = false) => {
    const next = !isChannelExpanded(config, locked);
    if (!next && bindStates[config.id]) {
      stopBindPolling(config.id);
      setBindStates((prev) => {
        if (!(config.id in prev)) return prev;
        const copy = { ...prev };
        delete copy[config.id];
        return copy;
      });
    }
    setExpandedOverrides((prev) => ({ ...prev, [config.id]: next }));
  };

  const enableDeliveryOnFirstAdd = () => {
    // 首次添加渠道时顺带打开总开关，避免配完却没生效
    if (!delivery.enable) setExternalNotificationDelivery({ enable: true });
  };

  const handleAdd = () => {
    const id = generateId();
    const config: ExternalNotificationConfig = {
      id,
      type: 'customWebhook',
      url: '',
      headers: '',
      body: '{"title":"{title}","content":"{content}"}',
    };
    addExternalNotificationConfig(config);
    setExpandedOverrides((prev) => ({ ...prev, [id]: true }));
    enableDeliveryOnFirstAdd();
  };

  const handleAddQq = () => {
    const id = generateId();
    const config: ExternalNotificationConfig = {
      id,
      type: 'qqBot',
      format: 'plain',
      appId: '',
      appSecret: '',
      userOpenid: '',
    };
    addExternalNotificationConfig(config);
    setExpandedOverrides((prev) => ({ ...prev, [id]: true }));
    enableDeliveryOnFirstAdd();
  };

  const stopBindPolling = (id: string) => {
    bindSeqRef.current[id] = (bindSeqRef.current[id] ?? 0) + 1;
    const timer = pollTimers.current[id];
    if (timer) {
      clearInterval(timer);
      delete pollTimers.current[id];
    }
  };

  /** 发起 QQ 扫码绑定：拿到二维码后每 2.5 秒轮询，绑定成功即回填凭据到渠道配置。 */
  const startBind = async (config: QqBotNotificationConfig) => {
    stopBindPolling(config.id);
    const seq = bindSeqRef.current[config.id];
    let start: { sessionId: string; qrUrl: string; qrImage: string };
    try {
      start = await command('qq_bind_start', '/notifications/qq/start');
    } catch (error) {
      if (!mountedRef.current || bindSeqRef.current[config.id] !== seq) return;
      setBindStates((prev) => ({
        ...prev,
        [config.id]: { phase: 'error', qrImage: '', qrUrl: '', message: String(error) },
      }));
      return;
    }
    const stillPresent = useAppStore
      .getState()
      .externalNotification.configs.some((c) => c.id === config.id);
    if (!mountedRef.current || bindSeqRef.current[config.id] !== seq || !stillPresent) return;
    setBindStates((prev) => ({
      ...prev,
      [config.id]: { phase: 'waiting', qrImage: start.qrImage, qrUrl: start.qrUrl },
    }));
    let polling = false;
    const timer = setInterval(() => {
      if (!mountedRef.current || bindSeqRef.current[config.id] !== seq) {
        clearInterval(timer);
        return;
      }
      // 上一轮轮询未返回时跳过本轮，避免慢网络下请求重叠、旧响应覆盖新状态
      if (polling) return;
      polling = true;
      void (async () => {
        let result: {
          state: string;
          message?: string | null;
          appId?: string | null;
          appSecret?: string | null;
          userOpenid?: string | null;
        };
        try {
          result = await command('qq_bind_poll', '/notifications/qq/poll', { sessionId: start.sessionId });
        } catch {
          // 单次轮询失败不中断绑定流程，等下一轮
          return;
        }
        if (!mountedRef.current || bindSeqRef.current[config.id] !== seq) return;
        if (result.state === 'bound' && result.appId && result.appSecret && result.userOpenid) {
          stopBindPolling(config.id);
          const latest = useAppStore
            .getState()
            .externalNotification.configs.find((c) => c.id === config.id);
          if (latest?.type === 'qqBot') {
            updateExternalNotificationConfig(config.id, {
              ...latest,
              appId: result.appId,
              appSecret: result.appSecret,
              userOpenid: result.userOpenid,
            });
          }
          setBindStates((prev) => {
            const next = { ...prev };
            delete next[config.id];
            return next;
          });
          // 绑定成功后自动折叠为单行摘要
          setExpandedOverrides((prev) => ({ ...prev, [config.id]: false }));
        } else if (result.state === 'waiting' || result.state === 'scanned') {
          setBindStates((prev) =>
            prev[config.id]
              ? {
                  ...prev,
                  [config.id]: {
                    ...prev[config.id],
                    phase: result.state as 'waiting' | 'scanned',
                    message: result.message ?? undefined,
                  },
                }
              : prev,
          );
        } else {
          stopBindPolling(config.id);
          setBindStates((prev) => ({
            ...prev,
            [config.id]: {
              phase: result.state === 'expired' ? 'expired' : 'error',
              qrImage: '',
              qrUrl: start.qrUrl,
              message: result.message ?? undefined,
            },
          }));
        }
      })().finally(() => {
        polling = false;
      });
    }, 2500);
    pollTimers.current[config.id] = timer;
  };

  const latest = notificationHistory.latest;
  const describeResult = (result: ChannelDeliveryResult) => (
    <>
      <span className={clsx('mp-pill', deliveryStatusPill[result.status])}>
        {t(`notification.deliveryStatus.${result.status}`)}
      </span>
      {result.phase && <> · {t(`notification.deliveryPhase.${result.phase}`)}</>}
      {result.totalSegments !== null && (
        <> · {t('notification.deliverySegments', { accepted: result.acceptedSegments, total: result.totalSegments })}</>
      )}
      {result.error && <> · {result.error}</>}
    </>
  );

  const channelName = (config: ExternalNotificationConfig) =>
    t(config.type === 'customWebhook' ? 'notification.channelCustomWebhook' : 'notification.channelQqBot');

  // 预览依赖当前语言与投递设置，跟随它们重算即可，避免每次渲染重新生成示例数据。
  const sample = useMemo(() => buildNotificationPreview(), [t]);
  const preview = useMemo(
    () => renderPlain(sample, delivery),
    [delivery, sample],
  );
  const weixin = useWeixinPanel(preview);
  const markdownPreview = useMemo(
    () => renderQqMarkdown(sample, delivery),
    [delivery, sample],
  );

  return (
    <section id="section-notification" className="space-y-4">
      {!isTauri() && <p className="text-xs text-text-secondary">{t('notification.hiddenFields')}</p>}
      <h2 className="text-base font-bold text-text-primary">{t('notification.title')}</h2>

      {/* 投递条件白卡 */}
      <div className="mp-card">
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('notification.enable')}</span>
              <HelpTip alwaysVisible content={t('notification.enableHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={delivery.enable}
              onChange={(v) => setExternalNotificationDelivery({ enable: v })}
            />
          </div>
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className={clsx('mp-set-row-label', !delivery.enable && '!text-text-muted')}>
              <span>{t('notification.sendWhenComplete')}</span>
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={delivery.sendWhenComplete}
              onChange={(v) => setExternalNotificationDelivery({ sendWhenComplete: v })}
              disabled={!delivery.enable}
            />
          </div>
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className={clsx('mp-set-row-label', !delivery.enable && '!text-text-muted')}>
              <span>{t('notification.sendWhenError')}</span>
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={delivery.sendWhenError}
              onChange={(v) => setExternalNotificationDelivery({ sendWhenError: v })}
              disabled={!delivery.enable}
            />
          </div>
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className={clsx('mp-set-row-label', !delivery.enable && '!text-text-muted')}>
              <span>{t('notification.sendWhenStopped')}</span>
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              ariaLabel={t('notification.sendWhenStopped')}
              value={delivery.sendWhenStopped}
              onChange={(v) => setExternalNotificationDelivery({ sendWhenStopped: v })}
              disabled={!delivery.enable}
            />
          </div>
        </div>
      </div>

      {hasLocked && (
        <div className="mp-card p-4 border border-warning/40 bg-warning/5 space-y-2">
          <div className="text-sm font-semibold text-warning">
            {t('config.lockedSecretsBanner', { count: lockedSecrets.length })}
          </div>
          <p className="text-xs text-text-secondary leading-5">
            {t('config.lockedSecretsDetail')}
            {secretStoreError ? ` (${secretStoreError})` : ''}
          </p>
          {isTauri() && (
            <div className="pt-1">
              <button
                type="button"
                disabled={resettingLocked || Boolean(secretStoreError)}
                title={secretStoreError ?? undefined}
                onClick={() => setShowResetConfirm(true)}
                className="mp-btn mp-btn-sm text-error border-error/40 hover:bg-error/10 disabled:opacity-60"
              >
                {t('config.resetLockedSecretsButton')}
              </button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={showResetConfirm}
        title={t('config.resetLockedSecretsTitle')}
        message={t('config.resetLockedSecretsConfirm')}
        confirmText={t('config.resetLockedSecretsButton')}
        cancelText={t('common.cancel')}
        destructive
        onCancel={() => setShowResetConfirm(false)}
        onConfirm={() => {
          setShowResetConfirm(false);
          setResettingLocked(true);
          void resetLockedConfigSecrets().finally(() => setResettingLocked(false));
        }}
      />

      {/* 渠道列表头（方案 B） */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-bold text-text-primary">
          {t('notification.channelsTitle', { count: configs.length + Number(weixin.bound) })}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          {weixin.trigger}
          <button
            type="button"
            onClick={handleAdd}
            disabled={hasLocked}
            className="mp-btn mp-btn-sm disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('notification.addChannel', { name: t('notification.channelCustomWebhook') })}</span>
          </button>
          <button
            type="button"
            onClick={handleAddQq}
            disabled={hasLocked}
            className="mp-btn mp-btn-sm disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('notification.addChannel', { name: t('notification.channelQqBot') })}</span>
          </button>
        </div>
      </div>

      {weixin.panel}

      {/* 渠道卡片（方案 B：已配默认折叠摘要，未配/新建/扫码中自动展开） */}
      {configs.map((config, index) => {
        const repeatedType = configs.some((other) => other !== config && other.type === config.type);
        const label = repeatedType ? `${channelName(config)} #${index + 1}` : channelName(config);
        const channelDelivery = Object.prototype.hasOwnProperty.call(notificationHistory.channels, config.id)
          ? notificationHistory.channels[config.id]
          : undefined;
        const testing = notificationHistory.pendingTests.has(config.id);
        const bindState = config.type === 'qqBot' ? bindStates[config.id] : undefined;
        const channelLocked = isChannelLocked(lockedSecrets, config.id, index);
        const configured = isChannelConfigured(config, channelLocked);
        const expanded = isChannelExpanded(config, channelLocked);
        const statusText = channelLocked
          ? t('config.lockedBadge')
          : config.type === 'qqBot'
            ? bindState
              ? bindState.phase === 'scanned'
                ? t('notification.qqBindScanned')
                : bindState.phase === 'waiting'
                  ? '等待扫码绑定'
                  : bindState.phase === 'expired'
                    ? '二维码已过期'
                    : '绑定失败'
              : configured
                ? '已就绪'
                : '未绑定'
            : configured
              ? '已就绪'
              : '未配置';
        const statusTone = !channelLocked && configured && !bindState ? 'ok' : 'warn';

        return (
          <article key={config.id || `locked-channel-${index}`} className="mp-card">
            <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1 basis-48 flex items-center gap-3">
                <span
                  className={clsx(
                    'w-2 h-2 rounded-full shrink-0',
                    statusTone === 'ok' ? 'bg-success' : 'bg-warning',
                  )}
                />
                <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-text-primary truncate">
                      {label}
                    </span>
                    <span
                      className={clsx(
                        'mp-pill',
                        statusTone === 'ok' ? 'mp-pill-ok' : 'mp-pill-warn',
                      )}
                    >
                      {statusText}
                    </span>
                  </div>
                  <div
                    className={clsx(
                      'text-xs text-text-muted truncate tabular-nums',
                      configured && 'font-mono',
                    )}
                  >
                    {bindState
                      ? '扫码绑定成功后自动回填凭据并折叠为摘要行'
                      : summarizeChannel(config, channelLocked, t('notification.lockedChannelSummary'))}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <ChannelAutomatic
                  channel={label}
                  value={config.enabled !== false}
                  onChange={(enabled) => updateExternalNotificationConfig(config.id, { ...config, enabled })}
                />
                {configured && (
                  <button
                    type="button"
                    onClick={() => void testExternalNotification(config, i18n.resolvedLanguage)}
                    disabled={testing || channelLocked}
                    className="mp-btn mp-btn-sm disabled:opacity-60"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{t('notification.sendTest')}{config.type === 'qqBot' && config.format === 'markdown' && ' · Markdown'}</span>
                  </button>
                )}
                {expanded && (
                  <button
                    type="button"
                    onClick={() => {
                      stopBindPolling(config.id);
                      removeExternalNotificationConfig(config.id, index);
                    }}
                    className="mp-btn mp-btn-sm mp-btn-ghost text-error hover:text-error"
                  >
                    {t('common.delete')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => toggleChannelExpanded(config, channelLocked)}
                  className="mp-btn mp-btn-sm mp-btn-ghost"
                >
                  <span>{expanded ? '收起' : '展开编辑'}</span>
                  {expanded ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>

            {expanded && (
              <div className="px-4 py-4 border-t border-border bg-bg-canvas space-y-3">
                {config.type === 'customWebhook' && (
                  <>
                    <div>
                      <label className={labelClassName}>{t('notification.webhookUrl')}</label>
                      <input
                        type="url"
                        value={config.url}
                        onFocus={() => pinChannelExpanded(config.id)}
                        onChange={(e) => {
                          pinChannelExpanded(config.id);
                          updateExternalNotificationConfig(config.id, {
                            ...config,
                            url: e.target.value,
                          });
                        }}
                        disabled={channelLocked || hasLocked}
                        placeholder={
                          channelLocked || hasLocked
                            ? t('config.lockedSecretPlaceholder')
                            : 'https://'
                        }
                        className={inputClassName}
                      />
                    </div>
                    <div>
                      <label className={labelClassName}>{t('notification.webhookHeaders')}</label>
                      <textarea
                        value={config.headers}
                        onChange={(e) =>
                          updateExternalNotificationConfig(config.id, {
                            ...config,
                            headers: e.target.value,
                          })
                        }
                        disabled={channelLocked || hasLocked}
                        placeholder={
                          channelLocked || hasLocked
                            ? t('config.lockedSecretPlaceholder')
                            : t('notification.webhookHeadersPlaceholder')
                        }
                        rows={2}
                        className={inputClassName}
                      />
                    </div>
                    <div>
                      <label className={labelClassName}>
                        <span>{t('notification.webhookBody')}</span>
                        <HelpTip alwaysVisible content={t('notification.webhookBodyHint')} />
                      </label>
                      <textarea
                        value={config.body}
                        onChange={(e) =>
                          updateExternalNotificationConfig(config.id, {
                            ...config,
                            body: e.target.value,
                          })
                        }
                        disabled={channelLocked || hasLocked}
                        placeholder={
                          channelLocked || hasLocked
                            ? t('config.lockedSecretPlaceholder')
                            : undefined
                        }
                        rows={3}
                        className={inputClassName}
                      />
                    </div>
                  </>
                )}

                {config.type === 'qqBot' && (() => {
                  const bound = Boolean(config.appId && config.userOpenid);
                  return (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('notification.qqFormat')}>
                        <span className="text-xs text-text-secondary">{t('notification.qqFormat')}</span>
                        {(['plain', 'markdown'] as const).map((format) => (
                          <button
                            key={format}
                            type="button"
                            aria-pressed={(config.format ?? 'plain') === format}
                            className="mp-btn mp-btn-sm aria-pressed:text-accent aria-pressed:border-accent"
                            onClick={() => updateExternalNotificationConfig(config.id, { ...config, format })}
                          >
                            {format === 'plain' ? t('notification.qqPlain') : 'Markdown (β)'}
                          </button>
                        ))}
                      </div>
                      {config.format === 'markdown' && (
                        <>
                          <p className="text-xs leading-5 text-text-secondary">{t('notification.qqExperiment')}</p>
                          <pre className="whitespace-pre-wrap break-words rounded-lg bg-black/5 p-3 font-sans text-xs leading-5">
                            {markdownPreview}
                          </pre>
                        </>
                      )}
                      {!bindState && (
                        <>
                          <p className="text-xs leading-5 text-text-secondary">
                            {t('notification.qqBindHint')}
                          </p>
                          {bound ? (
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs font-medium text-success">
                                {t('notification.qqBoundInfo', {
                                  appId: config.appId,
                                  tail: config.userOpenid.slice(-6),
                                })}
                              </span>
                              <button
                                type="button"
                                disabled={channelLocked || hasLocked}
                                onClick={() => void startBind(config)}
                                className="mp-btn mp-btn-sm disabled:opacity-50"
                              >
                                <QrCode className="w-3.5 h-3.5" />
                                <span>{t('notification.qqRebind')}</span>
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={channelLocked || hasLocked}
                              onClick={() => void startBind(config)}
                              className="mp-btn mp-btn-sm disabled:opacity-50"
                            >
                              <QrCode className="w-3.5 h-3.5" />
                              <span>{t('notification.qqBindButton')}</span>
                            </button>
                          )}
                        </>
                      )}

                      {bindState && (
                        <div className="flex flex-wrap items-start gap-5">
                          {(bindState.phase === 'waiting' || bindState.phase === 'scanned') &&
                            bindState.qrImage && (
                              <div className="w-[144px] h-[144px] p-2 rounded-[8px] border border-border-strong bg-white shrink-0 flex items-center justify-center">
                                <img
                                  src={bindState.qrImage}
                                  alt={t('notification.qqScanTip')}
                                  className="w-full h-full object-contain"
                                />
                              </div>
                            )}
                          <div className="flex-1 min-w-[220px] space-y-2">
                            {(bindState.phase === 'waiting' || bindState.phase === 'scanned') && (
                              <>
                                <div className="text-sm font-semibold text-text-primary">
                                  {t('notification.qqScanTip')} ·{' '}
                                  {bindState.phase === 'scanned'
                                    ? t('notification.qqBindScanned')
                                    : t('notification.qqBindWaiting')}
                                </div>
                                <p className="text-xs leading-5 text-text-secondary">
                                  {t('notification.qqBindHint')}
                                </p>
                                {bindState.qrUrl && (
                                  <button
                                    type="button"
                                    onClick={() => isTauri() ? void openUrl(bindState.qrUrl) : void window.open(bindState.qrUrl, '_blank', 'noopener,noreferrer')}
                                    className="mp-btn mp-btn-sm"
                                  >
                                    {t('notification.qqOpenBindPage')}
                                  </button>
                                )}
                              </>
                            )}
                            {bindState.phase === 'expired' && (
                              <>
                                <p className="text-xs text-error">
                                  {t('notification.qqBindExpired')}
                                </p>
                                <button
                                  type="button"
                                  onClick={() => void startBind(config)}
                                  className="mp-btn mp-btn-sm"
                                >
                                  <QrCode className="w-3.5 h-3.5" />
                                  <span>{t('notification.qqBindButton')}</span>
                                </button>
                              </>
                            )}
                            {bindState.phase === 'error' && (
                              <>
                                <p className="text-xs text-error">
                                  {t('notification.qqBindFailed', {
                                    error: bindState.message ?? '',
                                  })}
                                </p>
                                <button
                                  type="button"
                                  onClick={() => void startBind(config)}
                                  className="mp-btn mp-btn-sm"
                                >
                                  <QrCode className="w-3.5 h-3.5" />
                                  <span>{t('notification.qqBindButton')}</span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {(testing || channelDelivery?.result) && (
              <div className="px-4 py-2 border-t border-border bg-bg-elevated text-xs text-text-secondary">
                {testing && <div role="status">{t('notification.testSending')}</div>}
                {channelDelivery?.result && <div>{describeResult(channelDelivery.result)}</div>}
              </div>
            )}
          </article>
        );
      })}

      {/* 最近一次发送状态（内存态，重启后清空） */}
      {latest && (
        <div className="space-y-2">
          <div className="inline-flex items-center gap-1 text-sm font-bold text-text-primary">
            <span>{t('notification.lastSend')}</span>
            <HelpTip
              alwaysVisible
              content="仅记录本次启动期间的最近一次推送或测试结果，未发送时隐藏、重启软件后自动清空"
            />
          </div>
          <div className="mp-card px-4 py-3 text-xs space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {deliveryStatuses.map((status) => {
                  const count = latest.results.filter((result) => result.status === status).length;
                  return count > 0 && (
                    <span key={status} className={clsx('mp-pill', deliveryStatusPill[status])}>
                      {t(`notification.deliveryStatus.${status}`)} {count}
                    </span>
                  );
                })}
                {latest.source === 'test' && (
                  <>
                    <span className="text-text-muted">·</span>
                    <span className="text-text-secondary">{t('notification.lastSendTest')}</span>
                  </>
                )}
              </div>
              <span className="font-mono text-text-muted tabular-nums">
                {formatClock(latest.at)}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* 报告详略与预览 */}
      <div className="mp-card">
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('notificationReport.detailLevel')}</span>
            </div>
          </div>
          <div className="mp-set-row-right">
            <div
              className="mp-segmented"
              role="group"
              aria-label={t('notificationReport.detailLevel')}
            >
              {([
                { value: 'detailed', label: t('notificationReport.detailDetailed') },
                { value: 'compact', label: t('notificationReport.detailCompact') },
              ] as const).map((option) => {
                const active = delivery.detailLevel === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setExternalNotificationDelivery({ detailLevel: option.value })}
                    className={clsx('mp-segmented-item', active && 'is-active')}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('notificationReport.includeFishingStats')}</span>
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              ariaLabel={t('notificationReport.includeFishingStats')}
              value={delivery.includeFishingStats}
              onChange={(v) => setExternalNotificationDelivery({ includeFishingStats: v })}
            />
          </div>
        </div>
      </div>

      <div id="notification-report-preview" className="mp-card p-4 space-y-3">
        <h3 className="text-sm font-medium text-text-primary">{t('notificationReport.previewTitle')}</h3>
        <p className="text-xs text-text-muted">{t('notificationReport.previewHint')}</p>
        <div className="rounded-lg border border-border bg-bg-primary p-3 text-sm text-text-primary">
          <div className="font-medium">{preview.title}</div>
          <div className="mt-1 whitespace-pre-wrap break-words">{preview.content}</div>
        </div>
      </div>
    </section>
  );
}
