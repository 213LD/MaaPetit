import { DeliveryReceipt } from '../DeliveryReceipt';
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ChevronDown, ChevronUp, LoaderCircle, QrCode, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ChannelAutomatic } from '../ChannelAutomatic';
import { invoke } from '@tauri-apps/api/core';
import { handleWeixinStartError, confirmWeixin, currentWeixin, restoreWeixinSession, saveWeixinAutomatic, unlinkWeixin, useWeixinSession } from '@/utils/weixinSession';
import { useAppStore } from '@/stores/appStore';
import { testWeixinNotification } from '@/utils/sendExternalNotification';


type Step = 'idle' | 'starting' | 'wait' | 'scaned' | 'pin' | 'context' | 'verify';
type Poll = { stage: Step; challenge?: string; note?: string };
const contextWaitingNotes = new Set([
  '仍在等待微信消息，无需重新扫码。',
  '网络暂时中断，正在重试接收。',
]);

export function bindingPollMessage(stage: Step, note?: string): '' | 'retry' | 'wrongChat' {
  if (!note) return '';
  if (stage === 'context' && !contextWaitingNotes.has(note)) return 'wrongChat';
  return 'retry';
}
const button = 'mp-btn mp-btn-sm';
const primary = button + ' mp-btn-primary';
const input = 'w-full rounded-lg border border-border-strong bg-bg-elevated p-2 text-sm';
const clear = (id: string) => invoke('wx_clear', { id });

export function VerificationCode({ code }: { code: string }) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setFeedback(t('notification.binding.copied'));
    } catch {
      setFeedback(t('notification.binding.copyFailed'));
    }
  }
  return (
    <div className="space-y-2 text-center">
      <div className="flex flex-wrap items-center justify-center gap-2">
        <code className="select-all break-all rounded-lg border border-border-strong bg-bg-elevated px-3 py-2 font-mono text-base">{code}</code>
        <button type="button" className={primary} onClick={copy}><Copy size={14} />{t('notification.binding.copy')}</button>
      </div>
      <p role="status" className="text-xs text-text-secondary">{feedback}</p>
    </div>
  );
}

export function WeixinLive({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [editing, setEditing] = useState(false);
  const { id, error, busy, automatic, recipient, locked, problem, canReceiveAutomatically } = useWeixinSession();
  const enabled = useAppStore(state => state.externalNotification.delivery.enable);
  const active = enabled && canReceiveAutomatically;
  const status = problem ?? (!id ? 'unbound' : active ? 'active' : 'off');
  const [action, setAction] = useState<'view' | 'remove' | 'rebind'>('view');
  const removing = action === 'remove';
  const rebinding = action === 'rebind';
  const testing = useAppStore(state => state.notificationDeliveryHistory.pendingTests.has(id));
  const delivery = useAppStore(state => state.notificationDeliveryHistory.channels[id]);
  const result = delivery?.result;
  const feedback = result?.safeErrorCode === 'weixin_candidate'
    ? t(delivery.source === 'test' ? 'notification.binding.checkTest' : 'notification.binding.checkReport')
    : result?.error ?? (result?.status === 'unknown' ? t('notification.binding.unknown') : '');
  const disabled = testing || busy || rebinding;
  const expanded = !id || editing;
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <article className="mp-card">
      <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
        <div className="flex min-w-0 flex-1 basis-48 items-center gap-3">
          <span className={'h-2 w-2 shrink-0 rounded-full ' + (active ? 'bg-success' : 'bg-warning')} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-text-primary">{t('notification.wxName')}</span>
              <span className={'mp-pill ' + (active ? 'mp-pill-ok' : 'mp-pill-warn')}>
                {t(`notification.${status}`)}
              </span>
            </div>
            <span className="truncate text-xs text-text-muted">
              {id && t('notification.bound') + ' · '}{t(id ? 'notification.wxDirect' : error ? 'notification.wxPaused' : 'notification.wxBind')}
            </span>
            {id && <span className="text-xs text-text-muted">
              {t('notification.wxHint')}{' '}
              <button type="button" className="text-accent hover:underline" onClick={() =>
                document.getElementById('notification-report-preview')?.scrollIntoView({ block: 'nearest' })}>
                {t('notificationReport.previewTitle')}
              </button>
            </span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {id && <>
            <ChannelAutomatic channel={t('notification.wxName')} value={automatic} disabled={disabled} onChange={saveWeixinAutomatic} />
            <button type="button" className={button} disabled={disabled} onClick={() => void testWeixinNotification(id, i18n.resolvedLanguage)}>
              {testing ? <LoaderCircle className="animate-spin" size={14} /> : <Send size={14} />}
              <span>{testing ? t('notification.testSending') : t('notification.sendTest')}</span>
            </button>
          </>}
          {expanded && !locked && (id || error) && action === 'view' && (
            <button type="button" className={button + ' mp-btn-ghost text-error hover:text-error'} disabled={disabled}
              onClick={() => setAction('remove')}>{t('common.delete')}</button>
          )}
          {id ? (
            <button type="button" className={button + ' mp-btn-ghost'} disabled={busy} aria-expanded={expanded}
              onClick={() => { setEditing(!editing); setAction('view'); }}>
              <span>{expanded ? t('notification.collapse') : t('notification.edit')}</span><Chevron className="h-3.5 w-3.5" />
            </button>
          ) : !error && (
            <button type="button" className={button + ' mp-btn-ghost'} disabled={busy} onClick={onClose}>{t('notification.collapse')}<ChevronUp size={14} /></button>
          )}
        </div>
      </div>
      {expanded && <div className="space-y-3 border-t border-border bg-bg-canvas p-4 text-sm text-text-primary">
        {error && <div className="space-y-2">
          <p role="alert">{t(`notification.binding.${error}`)}</p>
          <button type="button" className={primary} disabled={busy} onClick={() => { setAction('view'); void restoreWeixinSession(); }}>{t('notification.binding.reload')}</button>
        </div>}
        {!removing && <aside className="rounded-lg bg-bg-elevated px-4 py-3 text-left text-xs leading-5 text-text-secondary">
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
            <dt className="font-semibold text-text-primary">{t('notification.binding.notice')}</dt>
            <dd>{t('notification.binding.warning')}</dd>
            <dt className="font-semibold text-text-primary">{t('notification.binding.privacy')}</dt>
            <dd>{t('notification.binding.details')}</dd>
          </dl>
        </aside>}
        {id && <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-text-secondary">{t('notification.binding.recipient')}</span>
            <span>WeChat · <code>{recipient}</code></span>
          </div>
          {action === 'view' && (
            <button type="button" className={button} disabled={disabled}
              onClick={() => setAction('rebind')}><QrCode size={14} />{t('notification.binding.rebind')}</button>
          )}
        </div>}
        {rebinding && <p className="text-xs text-text-secondary">{t('notification.binding.replacement')}</p>}
        {removing && <div className="flex flex-wrap items-center gap-2">
          <p className="flex-1 text-xs text-text-secondary">{t('notification.binding.removeHint')}</p>
          <button type="button" className={button} disabled={disabled} onClick={() => setAction('view')}>{t('common.cancel')}</button>
          <button type="button" className={button + ' text-error'} disabled={disabled} onClick={async () => {
            setAction('view');
            setEditing(false);
            if (await unlinkWeixin()) onClose();
          }}>{t('notification.binding.remove')}</button>
        </div>}
        {(!id || rebinding) && !error && <BindingSteps saving={busy} replaceId={id || undefined}
          onCancel={() => setAction('view')} />}
      </div>}
      {id && (testing || feedback || result) && (
        <div role="status" className="px-4 py-2 border-t border-border bg-bg-elevated text-xs text-text-secondary">
          {testing ? t('notification.testSending') : result && (
            <DeliveryReceipt result={result} feedback={feedback} />
          )}
        </div>
      )}
    </article>
  );
}

function BindingSteps({ saving, replaceId, onCancel }: { saving: boolean; replaceId?: string; onCancel: () => void }) {
  const { t } = useTranslation();
  const [stage, setStage] = useState<Step>('idle');
  const [consent, setConsent] = useState(false);
  const [image, setImage] = useState('');
  const [pin, setPin] = useState('');
  const [challenge, setChallenge] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const id = useRef('');
  const generation = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const binding = stage !== 'idle';

  function stop(reason = '') {
    generation.current++;
    const old = id.current;
    id.current = '';
    setStage('idle');
    setConsent(false);
    setPin('');
    setImage('');
    setChallenge('');
    setBusy(false);
    setMessage(reason);
    if (old) void clear(old).catch(() => setMessage('cleanup'));
  }

  useEffect(() => () => {
    generation.current++;
    if (id.current && id.current !== currentWeixin()?.id) void clear(id.current).catch(() => {});
  }, []);
  useEffect(() => {
    if (!binding) return;
    const timer = setTimeout(() => stop('timeout'), 300000);
    return () => clearTimeout(timer);
  }, [binding]);
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, [stage]);

  async function run(action: 'start' | 'pin') {
    if (busy) return;
    const seq = ++generation.current;
    setBusy(true);
    setMessage('');
    try {
      if (action === 'start') {
        setStage('starting');
        const start = await invoke<{ id: string; image: string }>('wx_start', { replaceId });
        if (generation.current !== seq) { await clear(start.id); return; }
        id.current = start.id;
        setImage(start.image);
        setStage('wait');
      }
      let code = action === 'pin' ? pin : null;
      setPin('');
      while (generation.current === seq) {
        const next = await invoke<Poll>('wx_poll', { id: id.current, pin: code });
        code = null;
        if (generation.current !== seq) return;
        setStage(next.stage);
        if (next.stage !== 'wait' && next.stage !== 'scaned') setImage('');
        setChallenge(next.challenge ?? '');
        setMessage(bindingPollMessage(next.stage, next.note));
        if (next.stage === 'pin' || next.stage === 'verify') return;
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    } catch (e) {
      if (generation.current !== seq) return;
      if (!id.current && handleWeixinStartError(e, replaceId)) return;
      stop('interrupted');
    } finally {
      if (generation.current === seq) setBusy(false);
    }
  }

  const step = stage === 'verify' ? 2 : stage === 'context' ? 1 : 0;
  return (
    <div ref={panel} className="space-y-4">
      <ol aria-label={t('notification.binding.progress')} className="flex flex-wrap gap-2">
        {['scan', 'send', 'confirm'].map((label, i) => (
          <li key={label} aria-current={step === i ? 'step' : undefined}
            className={'flex flex-1 items-center justify-center gap-1.5 text-center rounded-lg px-2 py-2 text-xs ' +
              (step === i ? 'bg-accent/10 font-semibold text-accent' : 'bg-bg-elevated text-text-secondary')}>
            {step > i ? <Check size={14} /> : i + 1}{t(`notification.binding.${label}`)}
          </li>
        ))}
      </ol>
      {binding && <p role="status" className="text-center font-medium">{t(`notification.binding.${stage}`)}</p>}
      {message && <p role="status" className="rounded-lg bg-bg-elevated px-3 py-2 text-xs leading-5 text-text-secondary">{t(`notification.binding.${message}`)}</p>}
      {stage === 'idle' && <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={consent}
            onChange={e => setConsent(e.target.checked)} />{t('notification.binding.consent')}</label>
          <button type="button" className={primary} disabled={!consent || busy} onClick={() => run('start')}>
            <QrCode size={15} />{t('notification.binding.start')}</button>
        </div>
      </>}
      {image && <img src={image} className="mx-auto h-56 w-56 max-w-full rounded-lg bg-white object-contain p-1" alt={t('notification.binding.qr')} />}
      {stage === 'pin' && <div className="mx-auto flex max-w-sm items-center gap-2">
        <input aria-label="WeChat PIN" className={input} type="password" autoComplete="off" inputMode="numeric"
          value={pin} maxLength={12} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} />
        <button type="button" className={primary} disabled={!pin || busy} onClick={() => run('pin')}>{t('notification.binding.submitPin')}</button>
      </div>}
      {challenge && <VerificationCode key={challenge} code={challenge} />}
      {stage === 'verify' && (
        <div className="flex justify-center">
          <button type="button" className={primary} disabled={saving || busy} onClick={() => confirmWeixin(id.current, () => stop('timeout'))}>
            {t('notification.binding.mine')}
          </button>
        </div>
      )}
      {(binding || replaceId) && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-strong pt-3">
        <p className="text-xs text-text-secondary">{t('notification.binding.deadline')}</p>
        <button type="button" className={button} disabled={saving} onClick={() => { stop(); onCancel(); }}>{t('common.cancel')}</button>
      </div>}
    </div>
  );
}
