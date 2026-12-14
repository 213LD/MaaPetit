export const replies = {
  zero: 'HTTP 200 · ret=0（候选）',
  before_dispatch: '请求前截止',
  lost_after_dispatch: '提交后失联',
  empty: 'HTTP 204 · 空响应',
  not_json: '非 JSON 响应',
  missing: '缺少 ret',
  string: 'ret 为字符串',
  boolean: 'ret 为布尔值',
  conflict: '返回字段冲突',
  business: '业务错误',
  redirect: 'HTTP 302 · 重定向',
  auth: 'HTTP 401 · 未授权',
  rate: 'HTTP 429 · 频控',
  server: 'HTTP 503 · 服务异常',
  no_context: '上下文已失效',
} as const;

export type Reply = keyof typeof replies;
export type Stage = 'unbound' | 'scan' | 'pin' | 'context' | 'ready' | 'stopped';
export type Session = { stage: Stage; note: string };
export const initial: Session = { stage: 'unbound', note: '' };
export const blocked = {
  expired: '模拟二维码已过期，请重新开始。',
  verify_code_blocked: '验证次数受限，已结束本次验证。',
  scaned_but_redirect: '目标主机未经核实，已阻止跳转。',
  binded_redirect: '已有连接，未接管原有绑定。',
  realname: '需要额外实名验证，已停止。',
} as const;
export type Event = keyof typeof blocked | 'start' | 'scaned' | 'confirmed' | 'cancel'
  | 'group' | 'stranger' | 'unverified' | 'ownerFixture' | 'expiredContext';

export function advance(state: Session, event: Event): Session {
  if (event === 'cancel') return initial;
  if (state.stage === 'unbound' || state.stage === 'stopped') {
    return event === 'start' ? { stage: 'scan', note: '' } : state;
  }
  if (state.stage === 'scan' || state.stage === 'pin') {
    if (Object.prototype.hasOwnProperty.call(blocked, event)) return { stage: 'stopped', note: blocked[event as keyof typeof blocked] };
    if (state.stage === 'scan' && event === 'scaned') return { stage: 'pin', note: '' };
    if (state.stage === 'pin' && event === 'confirmed') return { stage: 'context', note: '' };
    return state;
  }
  if (event === 'expiredContext') return { stage: 'context', note: '上下文已失效，请重新模拟本人私聊。' };
  if (state.stage === 'context') {
    // Only an explicit synthetic proof may activate the lab. No inference from missing group_id.
    if (event === 'ownerFixture') return { stage: 'ready', note: '' };
    if (event === 'group' || event === 'stranger' || event === 'unverified') {
      return { stage: 'context', note: '已拦截。无法证明是本人单聊，未保存上下文。' };
    }
  }
  return state;
}
