import { invoke } from '@tauri-apps/api/core';
import { useSyncExternalStore } from 'react';

// The masked recipient is display-only. Delivery uses the opaque process handle.
type Session = { id: string; automatic: boolean; recipient: string };
// Convert only known host errors to UI keys. Never display raw IPC failures.
const recoveryMessages = new Map([
  ['微信会话已失效，请解除本地绑定后重新扫码。', 'revoked'],
  ['微信绑定状态无法读写，请检查数据目录权限。', 'recover'],
  ['其他进程正在使用此目录的微信绑定，请退出另一实例后重试。', 'occupied'],
  ['系统凭据库不可用或保存失败，已暂停微信通知。请解锁凭据库后重试。', 'storage'],
  ['微信凭据缺失或版本不兼容，已暂停发送。请检查系统凭据库或清除后重新绑定。', 'repair'],
  ['上次微信凭据操作未完成，已暂停发送。请清理后重新绑定。', 'repair'],
  ['微信绑定已变更，请重新读取。', 'changed'],
]);

function recoveryMessage(error: unknown) {
  return typeof error === 'string' ? recoveryMessages.get(error) : undefined;
}

const empty = { recipient: '', id: '', automatic: false, error: '', busy: false };
let state = empty;
type ExpiredCandidate = { code: 'candidate_expired' };
let inFlight: { snapshot: typeof empty; invalidation?: string } | undefined;
const listeners = new Set<() => void>();

function publish(next: typeof state) {
  state = next;
  listeners.forEach(listener => listener());
}
export function subscribeWeixin(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const snapshot = () => state;
export function useWeixinSession() {
  const session = useSyncExternalStore(subscribeWeixin, snapshot, snapshot);
  const locked = session.error === 'occupied' || session.error === 'changed';
  const problem = session.error === 'revoked' ? 'expired'
    : locked ? 'sessionLocked'
    : session.busy || session.error ? 'unavailable' : null;
  return { ...session, locked, problem, canReceiveAutomatically: recipientFor(session, true) !== null };
}
export function setWeixinSession(id: string, automatic = false, recipient = '') {
  publish({ ...empty, id, automatic, recipient });
}
export function isWeixinLab() {
  return import.meta.env.VITE_CLAWBOT_LAB === '1';
}
function recipientFor(session: typeof state, automatic: boolean) {
  if (isWeixinLab() || !session.id) return null;
  if (automatic && (session.busy || !session.automatic)) return null;
  return { type: 'clawbotLive', id: session.id };
}
export function currentWeixin() {
  return recipientFor(state, false);
}
export function automaticWeixin() {
  return recipientFor(state, true);
}

export function handleWeixinResult(result: { id: string; type: string; safeErrorCode: string | null }) {
  if (result.type !== 'clawbotLive' || result.id !== state.id) return;
  const error = result.safeErrorCode === 'weixin_revoked' ? 'revoked'
    : result.safeErrorCode === 'weixin_changed' ? 'changed' : undefined;
  if (!error) return;
  // A completed write can reach the UI after the old channel's last delivery result.
  if (inFlight?.snapshot === state) inFlight.invalidation = error;
  else publish({ ...empty, error });
}

export function handleWeixinStartError(reason: unknown, replaceId?: string) {
  const error = recoveryMessage(reason);
  if (!error || state.busy || state.id !== (replaceId ?? '')) return false;
  publish({ ...empty, error });
  return true;
}

async function update(operation: () => Promise<Session | ExpiredCandidate | null>, onExpired?: () => void) {
  if (state.busy || isWeixinLab()) return false;
  const previous = state;
  const pending: NonNullable<typeof inFlight> = { snapshot: { ...state, busy: true } };
  inFlight = pending;
  publish(pending.snapshot);
  try {
    const saved = await operation();
    if (state !== pending.snapshot) return false;
    if (saved && 'code' in saved) {
      publish(pending.invalidation ? { ...empty, error: pending.invalidation } : previous);
      onExpired?.();
      return false;
    }
    if (pending.invalidation && saved?.id === previous.id) {
      publish({ ...empty, error: pending.invalidation });
      return false;
    }
    setWeixinSession(saved?.id ?? '', saved?.automatic, saved?.recipient);
    return true;
  } catch (error) {
    if (state !== pending.snapshot) return false;
    publish({ ...empty, error: recoveryMessage(error) ?? 'recover' });
    return false;
  } finally {
    if (inFlight === pending) inFlight = undefined;
  }
}

export function restoreWeixinSession() {
  return update(() => invoke<Session | null>('wx_restore'));
}
export function confirmWeixin(id: string, onExpired?: () => void) {
  return update(() => invoke<Session | ExpiredCandidate>('wx_confirm', { id }), onExpired);
}
export function saveWeixinAutomatic(enabled: boolean) {
  const { id, recipient } = state;
  return update(async () => {
    await invoke('wx_set_automatic', { id, enabled });
    return { id, recipient, automatic: enabled };
  });
}
export function unlinkWeixin() {
  return update(async () => {
    await invoke('wx_unlink');
    return null;
  });
}
