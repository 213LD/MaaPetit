import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ChevronDown, ChevronUp, LoaderCircle, QrCode, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ChannelAutomatic } from '../ChannelAutomatic';
import { invoke } from '@tauri-apps/api/core';
import { handleWeixinStartError, confirmWeixin, currentWeixin, restoreWeixinSession, saveWeixinAutomatic, unlinkWeixin, useWeixinSession } from '@/utils/weixinSession';
import { useAppStore } from '@/stores/appStore';
import { testWeixinNotification } from '@/utils/sendExternalNotification';

export const weixinName = '微信 ClawBot（实验性功能）';

const stages = {
  idle: '未绑定', starting: '正在获取二维码', wait: '请使用本人微信扫码',
  scaned: '已扫码，请在手机确认', pin: '请填写手机显示的 PIN',
  context: '请在微信中向刚绑定的机器人单独发送下方完整校验码',
  verify: '校验短语和双方标识匹配，请再次确认聊天对象',
};
type Step = keyof typeof stages;
type Poll = { stage: Step; challenge?: string; note?: string };
const button = 'mp-btn mp-btn-sm';
const primary = button + ' mp-btn-primary';
const input = 'w-full rounded-lg border border-border-strong bg-bg-elevated p-2 text-sm';
const clear = (id: string) => invoke('wx_clear', { id });

export function VerificationCode({ code }: { code: string }) {
  const [feedback, setFeedback] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setFeedback('已复制，请在本人单聊中粘贴发送。');
    } catch {
      setFeedback('复制失败，请选中校验码后按 Ctrl+C。');
    }
  }
  return (
    <div className="space-y-2 text-center">
      <div className="flex flex-wrap items-center justify-center gap-2">
        <code className="select-all break-all rounded-lg border border-border-strong bg-bg-elevated px-3 py-2 font-mono text-base">{code}</code>
        <button type="button" className={primary} onClick={copy}><Copy size={14} />复制校验码</button>
      </div>
      <p role="status" className="text-xs text-text-secondary">{feedback}</p>
    </div>
  );
}

export function WeixinLive({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [editing, setEditing] = useState(false);
  const { id, error, busy, automatic, recipient, locked } = useWeixinSession();
  const [action, setAction] = useState<'view' | 'remove' | 'rebind'>('view');
  const removing = action === 'remove';
  const rebinding = action === 'rebind';
  const testing = useAppStore(state => state.notificationDeliveryHistory.pendingTests.has(id));
  const delivery = useAppStore(state => state.notificationDeliveryHistory.channels[id]);
  const result = delivery?.result;
  const feedback = result?.safeErrorCode === 'weixin_candidate'
    ? '微信接口已返回成功，请在手机上确认是否收到' + (delivery.source === 'test' ? '测试消息。' : '任务报告。')
    : result?.error ?? (result?.status === 'unknown' ? '结果未知，请先检查手机，避免重复发送。' : '');
  const disabled = testing || busy || rebinding;
  const expanded = !id || editing;
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <article className="mp-card">
      <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
        <div className="flex min-w-0 flex-1 basis-48 items-center gap-3">
          <span className={'h-2 w-2 shrink-0 rounded-full ' + (id ? 'bg-success' : 'bg-warning')} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-text-primary">{weixinName}</span>
              <span className={'mp-pill ' + (id ? 'mp-pill-ok' : 'mp-pill-warn')}>
                {error ? '恢复异常' : id ? '已绑定' : '未绑定'}
              </span>
            </div>
            <span className="truncate text-xs text-text-muted">
              {id ? '微信单聊 · 本机直连' : error ? '微信通知已暂停' : '扫码验证本人单聊，确认后保存到系统凭据库'}
            </span>
            {id && <span className="text-xs text-text-muted">
              启用后向已绑定的微信发送任务报告。
              <button type="button" className="text-accent hover:underline" onClick={() =>
                document.getElementById('notification-report-preview')?.scrollIntoView({ block: 'nearest' })}>
                预览报告
              </button>
            </span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {id && <>
            <ChannelAutomatic channel={weixinName} value={automatic} disabled={disabled} onChange={saveWeixinAutomatic} />
            <button type="button" className={button} disabled={disabled} onClick={() => void testWeixinNotification(id, i18n.resolvedLanguage)}>
              {testing ? <LoaderCircle className="animate-spin" size={14} /> : <Send size={14} />}
              <span>{testing ? '发送中…' : '发送测试'}</span>
            </button>
          </>}
          {expanded && !locked && (id || error) && action === 'view' && (
            <button type="button" className={button + ' mp-btn-ghost text-error hover:text-error'} disabled={disabled}
              onClick={() => setAction('remove')}>{t('common.delete', '删除')}</button>
          )}
          {id ? (
            <button type="button" className={button + ' mp-btn-ghost'} disabled={busy} aria-expanded={expanded}
              onClick={() => { setEditing(!editing); setAction('view'); }}>
              <span>{expanded ? '收起' : '展开编辑'}</span><Chevron className="h-3.5 w-3.5" />
            </button>
          ) : !error && (
            <button type="button" className={button + ' mp-btn-ghost'} disabled={busy} onClick={onClose}>收起<ChevronUp size={14} /></button>
          )}
        </div>
      </div>
      {expanded && <div className="space-y-3 border-t border-border bg-bg-canvas p-4 text-sm text-text-primary">
        {error && <div className="space-y-2">
          <p role="alert">{error}</p>
          <button type="button" className={primary} disabled={busy} onClick={() => { setAction('view'); void restoreWeixinSession(); }}>重新读取</button>
        </div>}
        {!removing && <aside className="rounded-lg bg-bg-elevated px-4 py-3 text-left text-xs leading-5 text-text-secondary">
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
            <dt className="font-semibold text-text-primary">使用提醒</dt>
            <dd>仅支持向微信ClawBot发送通知。扫码可能影响已有连接，授权失效或网络异常时可能收不到通知，请以客户端记录为准。</dd>
            <dt className="font-semibold text-text-primary">隐私说明</dt>
            <dd>启用后，发往微信的报告可能包含配置名、定时策略名、任务结果和钓鱼统计。MaaPetit 不读取微信通讯录或其他聊天记录。仅在绑定验证时临时接收发给机器人的消息，核对双方标识和校验码，不保存消息正文。账号标识和会话凭据保存在本机系统凭据库。</dd>
          </dl>
        </aside>}
        {id && <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-text-secondary">连接对象</span>
            <span>微信用户 · <code>{recipient}</code></span>
          </div>
          {action === 'view' && (
            <button type="button" className={button} disabled={disabled}
              onClick={() => setAction('rebind')}><QrCode size={14} />重新绑定</button>
          )}
        </div>}
        {rebinding && <p className="text-xs text-text-secondary">确认后才会替换本机绑定。新绑定默认关闭，请按需重新启用。</p>}
        {removing && <div className="flex flex-wrap items-center gap-2">
          <p className="flex-1 text-xs text-text-secondary">删除本机凭据和渠道开关后需重新扫码。微信端授权需另行撤销。</p>
          <button type="button" className={button} disabled={disabled} onClick={() => setAction('view')}>取消</button>
          <button type="button" className={button + ' text-error'} disabled={disabled} onClick={async () => {
            setAction('view');
            setEditing(false);
            if (await unlinkWeixin()) onClose();
          }}>确认删除</button>
        </div>}
        {(!id || rebinding) && !error && <BindingSteps saving={busy} replaceId={id || undefined}
          onCancel={() => setAction('view')} />}
      </div>}
      {id && (testing || feedback) && (
        <div role="status" className="px-4 py-2 border-t border-border bg-bg-elevated text-xs text-text-secondary">
          {testing ? t('notification.testSending', '正在发送测试消息…') : feedback}
        </div>
      )}
    </article>
  );
}

function BindingSteps({ saving, replaceId, onCancel }: { saving: boolean; replaceId?: string; onCancel: () => void }) {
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
    if (old) void clear(old).catch(() => setMessage('清理未确认，请退出程序清空本机会话。'));
  }

  useEffect(() => () => {
    generation.current++;
    if (id.current && id.current !== currentWeixin()?.id) void clear(id.current).catch(() => {});
  }, []);
  useEffect(() => {
    if (!binding) return;
    const timer = setTimeout(() => stop('绑定已超时。'), 300000);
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
        setMessage(next.note ?? '');
        if (next.stage === 'pin' || next.stage === 'verify') return;
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    } catch (e) {
      if (generation.current !== seq) return;
      if (!id.current && handleWeixinStartError(e, replaceId)) return;
      stop(typeof e === 'string' && !/[a-z]{3,}:\/\//i.test(e) ? e : '微信验证中断。');
    } finally {
      if (generation.current === seq) setBusy(false);
    }
  }

  const step = stage === 'verify' ? 2 : stage === 'context' ? 1 : 0;
  return (
    <div ref={panel} className="space-y-4">
      <ol aria-label="绑定进度" className="flex flex-wrap gap-2">
        {['微信扫码', '发送校验码', '确认单聊'].map((label, i) => (
          <li key={label} aria-current={step === i ? 'step' : undefined}
            className={'flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-2 text-xs ' +
              (step === i ? 'bg-accent/10 font-semibold text-accent' : 'bg-bg-elevated text-text-secondary')}>
            {step > i ? <Check size={14} /> : i + 1}{label}
          </li>
        ))}
      </ol>
      {binding && <p role="status" className="text-center font-medium">{stages[stage]}</p>}
      {message && <p role="status" className="rounded-lg bg-bg-elevated px-3 py-2 text-xs leading-5 text-text-secondary">{message}</p>}
      {stage === 'idle' && <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={consent}
            onChange={e => setConsent(e.target.checked)} />同意临时接收消息并在验证后保存本机绑定</label>
          <button type="button" className={primary} disabled={!consent || busy} onClick={() => run('start')}>
            <QrCode size={15} />扫码绑定微信</button>
        </div>
      </>}
      {image && <img src={image} className="mx-auto h-56 w-56 max-w-full rounded-lg bg-white object-contain p-1" alt="微信绑定二维码，请勿分享" />}
      {stage === 'pin' && <div className="mx-auto flex max-w-sm items-center gap-2">
        <input aria-label="微信 PIN" className={input} type="password" autoComplete="off" inputMode="numeric"
          value={pin} maxLength={12} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} />
        <button type="button" className={primary} disabled={!pin || busy} onClick={() => run('pin')}>确认 PIN</button>
      </div>}
      {challenge && <VerificationCode key={challenge} code={challenge} />}
      {stage === 'verify' && (
        <div className="flex justify-center">
          <button type="button" className={primary} disabled={saving || busy} onClick={() => confirmWeixin(id.current, () => stop('本次验证已过期，请重新扫码。'))}>
            确认由我在本人单聊中发送
          </button>
        </div>
      )}
      {(binding || replaceId) && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-strong pt-3">
        <p className="text-xs text-text-secondary">请在 5 分钟内完成。收起面板将取消未确认的绑定。</p>
        <button type="button" className={button} disabled={saving} onClick={() => { stop(); onCancel(); }}>{replaceId ? '取消重新绑定' : '取消绑定'}</button>
      </div>}
    </div>
  );
}
