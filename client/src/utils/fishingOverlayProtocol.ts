/**
 * 钓鱼数据悬浮窗前后端同步与事件定序辅助工具（纯逻辑，便于离线单测覆盖）。
 */

export interface OverlaySyncQueue<TPayload extends object> {
  enqueue: (payload: TPayload) => void;
  dispose: () => void;
  getLastSeq: () => number;
}

export interface OverlaySyncMeta {
  syncSession?: number;
  syncSeq: number;
}

export interface CreateOverlaySyncQueueOptions<TPayload extends object> {
  send: (payload: TPayload & OverlaySyncMeta) => Promise<void>;
  initSession?: () => Promise<number>;
  onError?: (err: unknown) => void;
  sessionRetryDelaysMs?: readonly number[];
}

const DEFAULT_SESSION_RETRY_DELAYS_MS = [250, 500, 1000] as const;

/**
 * 串行合并 `sync_fishing_overlay` 同步请求：
 * - 同一时刻最多 1 个在途 IPC；
 * - 首次发送前向后端申请单调递增的 `syncSession`，确保前端重载或 Hook 重新挂载后 `syncSeq`
 *   重新从 1 计数也不会被进程内旧状态拒绝，同时后端可拒绝旧队列迟到的在途请求；
 * - 若 `initSession` 瞬态失败，保留最新 `pending` 快照并按有上限延迟自动重试（`dispose` 时取消）；
 * - 在途期间的连续配置/预览/开关变更只保留最新快照，消除前端乱序到达导致的旧状态反覆写。
 */
export function createOverlaySyncQueue<TPayload extends object>(
  optionsOrSend:
    | CreateOverlaySyncQueueOptions<TPayload>
    | ((payload: TPayload & OverlaySyncMeta) => Promise<void>),
  legacyOnError?: (err: unknown) => void,
): OverlaySyncQueue<TPayload> {
  const {
    send,
    initSession,
    onError,
    sessionRetryDelaysMs = DEFAULT_SESSION_RETRY_DELAYS_MS,
  }: CreateOverlaySyncQueueOptions<TPayload> =
    typeof optionsOrSend === 'function'
      ? { send: optionsOrSend, onError: legacyOnError }
      : optionsOrSend;

  let seq = 0;
  let sessionId: number | undefined;
  let sessionInitialized = !initSession;
  let sessionRetryCount = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let disposed = false;
  let pending: (TPayload & { syncSeq: number }) | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const ensureSession = async (): Promise<boolean> => {
    if (sessionInitialized || !initSession) return true;
    try {
      const allocated = await initSession();
      if (typeof allocated === 'number' && Number.isFinite(allocated) && allocated > 0) {
        sessionId = allocated;
        sessionInitialized = true;
        sessionRetryCount = 0;
        clearRetryTimer();
        return true;
      }
      return false;
    } catch (err) {
      onError?.(err);
      return false;
    }
  };

  const scheduleSessionRetry = () => {
    if (disposed || pending === null || retryTimer !== null) return;
    if (sessionRetryCount >= sessionRetryDelaysMs.length) return;
    const delayMs = sessionRetryDelaysMs[sessionRetryCount];
    sessionRetryCount += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed && pending !== null) {
        void drain();
      }
    }, delayMs);
  };

  const drain = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      while (!disposed && pending !== null) {
        if (!sessionInitialized) {
          const ok = await ensureSession();
          if (disposed) break;
          if (!ok) {
            scheduleSessionRetry();
            break;
          }
        }
        const current = pending;
        pending = null;
        if (!current) break;
        try {
          await send(
            sessionId !== undefined ? { ...current, syncSession: sessionId } : current,
          );
        } catch (err) {
          onError?.(err);
        }
      }
    } finally {
      inFlight = false;
      if (!disposed && pending !== null && (sessionInitialized || retryTimer === null)) {
        if (sessionInitialized) {
          void drain();
        }
      }
    }
  };

  return {
    enqueue(payload: TPayload) {
      if (disposed) return;
      seq += 1;
      pending = { ...payload, syncSeq: seq };
      if (!sessionInitialized) {
        sessionRetryCount = 0;
        clearRetryTimer();
      }
      void drain();
    },
    dispose() {
      disposed = true;
      pending = null;
      clearRetryTimer();
    },
    getLastSeq() {
      return seq;
    },
  };
}

/**
 * 按 Rust 下发的单调 `configSeq` 合并配置快照/事件，防止冷启动迟到的快照覆盖更新的显隐事件。
 */
export function applyIncomingOverlayConfig<T extends { configSeq?: number }>(
  current: T,
  lastConfigSeq: number,
  incoming: Partial<T> | null | undefined,
): { nextConfig: T; nextSeq: number; applied: boolean } {
  if (!incoming || typeof incoming !== 'object') {
    return { nextConfig: current, nextSeq: lastConfigSeq, applied: false };
  }
  const incomingSeq =
    typeof incoming.configSeq === 'number' && Number.isFinite(incoming.configSeq)
      ? incoming.configSeq
      : null;
  if (incomingSeq !== null && incomingSeq < lastConfigSeq) {
    return { nextConfig: current, nextSeq: lastConfigSeq, applied: false };
  }
  return {
    nextConfig: { ...current, ...incoming },
    nextSeq: incomingSeq !== null ? incomingSeq : lastConfigSeq,
    applied: true,
  };
}

export interface OverlayConfigInitOptions<T extends { configSeq?: number }> {
  subscribe: (onEvent: (cfg: Partial<T>) => void) => Promise<() => void>;
  fetchSnapshot: () => Promise<Partial<T> | null | undefined>;
  onConfig: (cfg: Partial<T>) => void;
}

/**
 * 先完成 `fishing-overlay-config` 监听注册，再拉取初始配置快照，彻底消除快照与监听之间的丢事件窗口。
 */
export async function initializeOverlayConfigSubscription<T extends { configSeq?: number }>(
  options: OverlayConfigInitOptions<T>,
  isDisposed: () => boolean,
): Promise<() => void> {
  const unlisten = await options.subscribe((payload) => {
    if (!isDisposed()) {
      options.onConfig(payload);
    }
  });
  if (isDisposed()) {
    unlisten();
    return () => {};
  }

  try {
    const snapshot = await options.fetchSnapshot();
    if (!isDisposed() && snapshot) {
      options.onConfig(snapshot);
    }
  } catch {
    // 忽略冷启动瞬态读取异常，后续事件流会继续同步
  }

  return unlisten;
}
