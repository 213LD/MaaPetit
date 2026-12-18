export type WebHeartbeatStatus = 'login' | 'ready' | 'forbidden' | 'error';

export function classifyWebHeartbeat(
  status: number,
  ok: boolean,
  contentType: string | null,
): WebHeartbeatStatus {
  if (status === 401) return 'login';
  if (status === 403) return 'forbidden';
  if (ok && contentType?.includes('json')) return 'ready';
  return 'error';
}
