import { useState } from 'react';
import { isWeixinLab, useWeixinSession } from '@/utils/weixinSession';
import { Plus } from 'lucide-react';
import { ClawbotLab } from './ClawbotLab';
import { WeixinLive, weixinName } from './WeixinLive';

// Keep build selection and binding UI out of the persisted channel list.
export function useWeixinPanel(preview: { title: string; content: string }) {
  const { id, error } = useWeixinSession();
  const bound = Boolean(id);
  const [open, setOpen] = useState(false);
  const live = !isWeixinLab();
  const existing = live && (bound || Boolean(error));
  return {
    bound,
    trigger: !existing && (
      <button type="button" className="mp-btn mp-btn-sm" aria-expanded={open}
        onClick={() => setOpen(value => !value)}>
        <Plus className="w-3.5 h-3.5" />
        <span>{live ? '添加' + weixinName : '微信 ClawBot · 离线验证'}</span>
      </button>
    ),
    panel: (existing || open) && (live
      ? <WeixinLive key={id} onClose={() => setOpen(false)} />
      : <ClawbotLab preview={preview} onClose={() => setOpen(false)} />),
  };
}
