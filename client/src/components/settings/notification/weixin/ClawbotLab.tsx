import { useEffect, useReducer, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ShieldCheck, X } from 'lucide-react';
import type { ChannelDeliveryResult } from '@/stores/types';
import { advance, blocked, initial, replies, type Reply } from '@/components/settings/notification/weixin/labState';

const labels = {
  unbound: '开始验证', scan: '等待模拟扫码', pin: '模拟 PIN 确认',
  context: '等待本人私聊', ready: '可模拟投递', stopped: '本次验证已停止',
};
const button = 'mp-btn mp-btn-sm';

export function ClawbotLab({ preview, onClose }: {
  preview: { title: string; content: string }; onClose: () => void;
}) {
  const [session, dispatch] = useReducer(advance, initial);
  const [consent, setConsent] = useState(false);
  const [reply, setReply] = useState<Reply>('zero');
  const [result, setResult] = useState('');
  const [pending, setPending] = useState(false);
  const generation = useRef(0);
  const card = useRef<HTMLDivElement>(null);
  const { stage, note } = session;
  const binding = stage === 'scan' || stage === 'pin';
  const bound = stage === 'context' || stage === 'ready';

  useEffect(() => {
    card.current?.scrollIntoView({ block: 'nearest' });
    return () => { generation.current++; };
  }, [stage]);

  useEffect(() => {
    if (!binding) return;
    const timer = setTimeout(() => dispatch('expired'), 120_000);
    return () => clearTimeout(timer);
  }, [binding]);

  function reset() {
    generation.current++;
    dispatch('cancel');
    setConsent(false);
    setResult('');
    setReply('zero');
    setPending(false);
  }

  async function test() {
    if (pending || stage !== 'ready') return;
    const seq = ++generation.current;
    setPending(true);
    setResult('');
    try {
      const response = await invoke<ChannelDeliveryResult>('test_external_notification_v2', {
        config: { id: reply, type: 'clawbotOffline' },
      });
      if (seq !== generation.current) return;
      if (reply === 'no_context') dispatch('expiredContext');
      const message = response.status === 'unknown'
        ? '受理待确认，未自动重试。'
        : response.status === 'not_attempted' ? '截止前未发起请求。' : '准备失败，请检查模拟上下文。';
      setResult(message + ' 已受理 ' + response.acceptedSegments + '/' + (response.totalSegments ?? '—'));
    } catch {
      if (seq === generation.current) setResult('本地验证命令不可用，请检查构建版本。');
    } finally {
      if (seq === generation.current) setPending(false);
    }
  }

  return (
    <div ref={card} className="mp-card space-y-3 p-4 text-sm text-text-primary" aria-label="微信离线验证">
      <div className="flex items-center gap-2">
        <ShieldCheck className="h-4 w-4 text-accent" />
        <strong>微信 ClawBot</strong>
        <span className="text-xs text-accent">仅离线模拟</span>
        <button type="button" className="ml-auto p-1" aria-label="关闭并清空模拟会话" onClick={onClose}>
          <X className="h-4 w-4" />
        </button>
      </div>
      <p className="text-xs text-text-secondary">不连接微信，不收发消息。关闭面板后清空模拟会话，不计入推送渠道。</p>
      <div className="rounded-lg border border-border-strong bg-bg-elevated p-3 space-y-3">
        <div role="status" className="space-y-1">
          <div className="font-semibold">{labels[stage]}</div>
          {note && <p className="text-xs text-text-secondary">{note}</p>}
          {result && <p className="text-xs text-text-secondary">模拟结果 · {result}</p>}
        </div>
        {!bound && !binding && <>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />
            我了解这是模拟流程，无需真实扫码或输入验证码
          </label>
          <button type="button" className={button} disabled={!consent} onClick={() => dispatch('start')}>开始模拟绑定</button>
        </>}
        {binding && <>
          <p className="text-xs text-text-secondary">绑定演练限时 2 分钟。{stage === 'scan' ? '点击下方按钮代替手机扫码。' : '仅模拟确认，不输入真实 PIN。'}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} onClick={() => dispatch(stage === 'scan' ? 'scaned' : 'confirmed')}>
              {stage === 'scan' ? '模拟已扫码' : '模拟 PIN 通过'}
            </button>
            <select aria-label="模拟绑定异常" value="" className="rounded-md bg-bg-elevated text-xs"
              onChange={e => dispatch(e.target.value as keyof typeof blocked)}>
              <option value="" disabled>模拟异常…</option>
              <option value="expired">二维码过期</option>
              <option value="verify_code_blocked">PIN 锁定</option>
              <option value="scaned_but_redirect">未知主机</option>
              <option value="binded_redirect">已有绑定</option>
              <option value="realname">要求实名</option>
            </select>
          </div>
        </>}
        {stage === 'context' && <>
          <p className="text-xs text-text-secondary">模拟入站消息，检查哪些会话能激活通知。</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} onClick={() => { setResult(''); dispatch('ownerFixture'); }}>本人私聊（模拟已核验）</button>
            <button type="button" className={button} onClick={() => dispatch('group')}>群消息</button>
            <button type="button" className={button} onClick={() => dispatch('stranger')}>其他用户</button>
            <button type="button" className={button} onClick={() => dispatch('unverified')}>身份信息不全</button>
          </div>
        </>}
        {stage === 'ready' && <>
          <details className="text-xs text-text-secondary">
            <summary className="cursor-pointer">查看示例通知</summary>
            <div className="mt-2 whitespace-pre-wrap break-words">{preview.title}{'\n'}{preview.content}</div>
          </details>
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label="模拟投递场景" className="rounded-lg border border-border-strong bg-bg-elevated p-2 text-xs"
              value={reply} disabled={pending} onChange={e => { setReply(e.target.value as Reply); setResult(''); }}>
              {Object.entries(replies).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
            <button type="button" className={button} disabled={pending} onClick={test}>模拟测试发送</button>
          </div>
        </>}
        {(binding || bound) && <button type="button" className="text-xs text-text-secondary hover:text-accent" onClick={reset}>
          {binding ? '取消绑定' : '解除模拟绑定'}
        </button>}
      </div>
    </div>
  );
}
