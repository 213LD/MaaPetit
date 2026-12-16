import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

import {
  applyLayoutEventToSnapshot,
  evaluateViewportCalibration,
  isSameSizeRequest,
  MAX_VIEWPORT_CALIBRATION_ATTEMPTS,
  recoverUnscaledCssSize,
  resolveEffectivePixelRatio,
  sanitizeFitScale,
  sanitizePixelRatio,
  subscribeDevicePixelRatioChange,
  type OverlayLayoutEventPayload,
  type OverlayLayoutSnapshot,
  type OverlaySizeRequest,
  type OverlaySizeResponse,
  type PixelRatioCalibration,
} from '@/utils/overlaySizing';
import { isTauri } from '@/utils/paths';

export interface UseOverlayWindowSyncOptions {
  rootRef: RefObject<HTMLDivElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  sizeCommand: string;
  layoutEvent: string;
  fallbackHeaderHeight: number;
  layoutKey?: string | number | boolean;
}

export interface UseOverlayWindowSyncResult {
  fitScale: number;
  fitTransformStyle: CSSProperties | undefined;
  requestResync: (options?: { resetCalibration?: boolean }) => void;
}

const SCALE_CHANGE_SETTLE_DELAY_MS = 120;
const CALIBRATION_CHECK_DELAYS_MS = [160, 360] as const;

/**
 * 钓鱼日报与调试悬浮窗共用的原生窗口物理尺寸同步 Hook：
 * - 测量面板自然（未缩放）CSS 尺寸与抬头高度，按有效像素倍率上报 Rust 侧应用 `PhysicalSize`；
 * - 监听 `ResizeObserver`、`matchMedia(dppx)`、`tauri://scale-change`、`window.resize`
 *   以及后端 `*-overlay-layout` 事件，兼容常规/自定义缩放、文本放大、异 DPI 跨屏与运行中变化；
 * - 极小可用区域时应用后端返回的等比 `fitScale`，区域恢复后自动回到 `1.0`；
 * - 在 `innerSize()` 确认收敛后才进行有界视口倍率校准，避免异步未生效时误判与振荡。
 */
export function useOverlayWindowSync({
  rootRef,
  headerRef,
  sizeCommand,
  layoutEvent,
  fallbackHeaderHeight,
  layoutKey,
}: UseOverlayWindowSyncOptions): UseOverlayWindowSyncResult {
  const [fitScale, setFitScale] = useState(1);
  const committedFitScaleRef = useRef(1);
  const disposedRef = useRef(false);
  const requestSeqRef = useRef(0);
  const syncRafRef = useRef(0);
  const followUpTimerRef = useRef<number | null>(null);
  const calibrationTimersRef = useRef<number[]>([]);
  const lastRequestRef = useRef<OverlaySizeRequest | null>(null);
  const calibrationRef = useRef<PixelRatioCalibration | null>(null);
  const calibrationAttemptsRef = useRef(0);
  const pendingSettlementRef = useRef<OverlayLayoutSnapshot | null>(null);
  const settledSnapshotRef = useRef<OverlayLayoutSnapshot | null>(null);
  const checkingCalibrationRef = useRef(false);
  const recheckRequestedWhileBusyRef = useRef(false);

  useLayoutEffect(() => {
    committedFitScaleRef.current = fitScale;
  }, [fitScale]);

  const clearCalibrationTimers = useCallback(() => {
    for (const id of calibrationTimersRef.current) {
      window.clearTimeout(id);
    }
    calibrationTimersRef.current = [];
  }, []);

  const clearFollowUpTimer = useCallback(() => {
    if (followUpTimerRef.current !== null) {
      window.clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = null;
    }
  }, []);

  const syncSizeRef = useRef<(force?: boolean) => void>(() => {});
  const pendingForceRef = useRef(false);
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRootRef = useRef<HTMLElement | null>(null);
  const observedHeaderRef = useRef<HTMLElement | null>(null);
  const runCalibrationCheckRef = useRef<(allowSettledRecheck?: boolean) => Promise<void>>(
    async () => {},
  );

  const runCalibrationCheck = useCallback(async (allowSettledRecheck = false) => {
    if (disposedRef.current || !isTauri()) return;
    if (checkingCalibrationRef.current) {
      if (pendingSettlementRef.current) {
        recheckRequestedWhileBusyRef.current = true;
      }
      return;
    }
    const getCurrentTarget = () =>
      pendingSettlementRef.current ?? (allowSettledRecheck ? settledSnapshotRef.current : null);
    const target = getCurrentTarget();
    if (!target) return;

    checkingCalibrationRef.current = true;
    recheckRequestedWhileBusyRef.current = false;
    try {
      const inner = await getCurrentWindow().innerSize();
      if (disposedRef.current || getCurrentTarget() !== target) return;

      const decision = evaluateViewportCalibration({
        naturalCssWidth: target.measured.cssWidth,
        naturalCssHeight: target.measured.cssHeight,
        requestedPixelRatio: target.requestedPixelRatio,
        appliedWidthPx: target.appliedWidthPx,
        appliedHeightPx: target.appliedHeightPx,
        fitScale: target.fitScale,
        actualInnerWidthPx: inner.width,
        actualInnerHeightPx: inner.height,
        viewportCssWidth: window.innerWidth,
        viewportCssHeight: window.innerHeight,
        attemptsUsed: calibrationAttemptsRef.current,
        maxAttempts: MAX_VIEWPORT_CALIBRATION_ATTEMPTS,
      });

      if (decision.status === 'pending') {
        return;
      }

      if (decision.status === 'recalibrate') {
        // 二次确认：等待一帧确保 WebView2 视口尺寸与原生窗口尺寸已完全稳定，再触发重校准
        const firstInnerW = inner.width;
        const firstInnerH = inner.height;
        const firstViewW = window.innerWidth;
        const firstViewH = window.innerHeight;
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        });
        if (disposedRef.current || getCurrentTarget() !== target) return;
        const confirmInner = await getCurrentWindow().innerSize();
        if (disposedRef.current || getCurrentTarget() !== target) return;
        if (
          confirmInner.width !== firstInnerW ||
          confirmInner.height !== firstInnerH ||
          window.innerWidth !== firstViewW ||
          window.innerHeight !== firstViewH
        ) {
          return;
        }

        clearCalibrationTimers();
        pendingSettlementRef.current = null;
        settledSnapshotRef.current = target;
        calibrationAttemptsRef.current += 1;
        calibrationRef.current = {
          baseDpr: sanitizePixelRatio(window.devicePixelRatio, 1),
          effectiveRatio: decision.nextPixelRatio,
        };
        syncSizeRef.current(true);
        return;
      }

      clearCalibrationTimers();
      pendingSettlementRef.current = null;
      settledSnapshotRef.current = target;
    } catch {
      // 忽略窗口关闭或不可用时的瞬态异常
    } finally {
      checkingCalibrationRef.current = false;
      if (
        !disposedRef.current &&
        recheckRequestedWhileBusyRef.current &&
        pendingSettlementRef.current
      ) {
        recheckRequestedWhileBusyRef.current = false;
        queueMicrotask(() => {
          void runCalibrationCheckRef.current(false);
        });
      }
    }
  }, [clearCalibrationTimers]);

  runCalibrationCheckRef.current = runCalibrationCheck;

  const scheduleCalibrationChecks = useCallback(() => {
    clearCalibrationTimers();
    if (!isTauri()) return;
    for (const delayMs of CALIBRATION_CHECK_DELAYS_MS) {
      const id = window.setTimeout(() => {
        void runCalibrationCheck(false);
      }, delayMs);
      calibrationTimersRef.current.push(id);
    }
  }, [clearCalibrationTimers, runCalibrationCheck]);

  const syncSize = useCallback(
    (force = false) => {
      if (disposedRef.current) return;
      const el = rootRef.current;
      if (!el) return;

      const measured = recoverUnscaledCssSize(
        el.getBoundingClientRect(),
        headerRef.current?.getBoundingClientRect().height,
        committedFitScaleRef.current,
        fallbackHeaderHeight,
      );
      if (!measured) return;

      const currentDpr = sanitizePixelRatio(window.devicePixelRatio, 1);
      const pixelRatio = resolveEffectivePixelRatio(currentDpr, calibrationRef.current);

      const nextRequest: OverlaySizeRequest = {
        width: measured.cssWidth,
        height: measured.cssHeight,
        headerHeight: measured.headerCssHeight,
        pixelRatio,
      };

      if (!force && isSameSizeRequest(lastRequestRef.current, nextRequest)) {
        return;
      }

      lastRequestRef.current = nextRequest;
      if (!isTauri()) return;

      const seq = ++requestSeqRef.current;
      clearCalibrationTimers();
      pendingSettlementRef.current = null;

      void invoke<OverlaySizeResponse>(sizeCommand, {
        width: nextRequest.width,
        height: nextRequest.height,
        headerHeight: nextRequest.headerHeight,
        pixelRatio: nextRequest.pixelRatio,
      })
        .then((res) => {
          if (disposedRef.current || seq !== requestSeqRef.current || !res) return;
          const nextFit = sanitizeFitScale(res.fitScale);
          setFitScale((prev) => (Math.abs(prev - nextFit) > 0.001 ? nextFit : prev));

          const snapshot: OverlayLayoutSnapshot = {
            seq,
            measured,
            requestedPixelRatio: nextRequest.pixelRatio,
            appliedWidthPx: res.appliedWidthPx,
            appliedHeightPx: res.appliedHeightPx,
            fitScale: nextFit,
          };
          pendingSettlementRef.current = snapshot;
          settledSnapshotRef.current = snapshot;
          scheduleCalibrationChecks();
        })
        .catch(() => {});
    },
    [clearCalibrationTimers, fallbackHeaderHeight, headerRef, rootRef, scheduleCalibrationChecks, sizeCommand],
  );

  syncSizeRef.current = syncSize;

  const scheduleSync = useCallback(
    (options?: { force?: boolean; withSettleFollowUp?: boolean }) => {
      if (options?.force) {
        pendingForceRef.current = true;
      }
      cancelAnimationFrame(syncRafRef.current);
      syncRafRef.current = requestAnimationFrame(() => {
        const shouldForce = pendingForceRef.current;
        pendingForceRef.current = false;
        syncSizeRef.current(shouldForce);
      });
      if (options?.withSettleFollowUp) {
        clearFollowUpTimer();
        followUpTimerRef.current = window.setTimeout(() => {
          followUpTimerRef.current = null;
          syncSizeRef.current(true);
        }, SCALE_CHANGE_SETTLE_DELAY_MS);
      }
    },
    [clearFollowUpTimer],
  );

  const rebindObservedTargets = useCallback(() => {
    const observer = observerRef.current;
    if (!observer) return;
    const nextRoot = rootRef.current;
    const nextHeader = headerRef.current;
    if (observedRootRef.current !== nextRoot) {
      if (observedRootRef.current) {
        observer.unobserve(observedRootRef.current);
      }
      if (nextRoot) {
        observer.observe(nextRoot);
      }
      observedRootRef.current = nextRoot;
    }
    if (observedHeaderRef.current !== nextHeader) {
      if (observedHeaderRef.current && observedHeaderRef.current !== observedRootRef.current) {
        observer.unobserve(observedHeaderRef.current);
      }
      if (nextHeader && nextHeader !== nextRoot) {
        observer.observe(nextHeader);
      }
      observedHeaderRef.current = nextHeader;
    }
  }, [headerRef, rootRef]);

  const requestResync = useCallback(
    (options?: { resetCalibration?: boolean }) => {
      if (options?.resetCalibration !== false) {
        calibrationRef.current = null;
      }
      calibrationAttemptsRef.current = 0;
      scheduleSync({ force: true, withSettleFollowUp: true });
    },
    [scheduleSync],
  );

  // 1. 监听面板与抬头自然尺寸变化（不因 layoutKey 反复销毁重建观察器）
  useEffect(() => {
    disposedRef.current = false;
    const observer = new ResizeObserver(() => {
      calibrationAttemptsRef.current = 0;
      scheduleSync();
    });
    observerRef.current = observer;
    rebindObservedTargets();
    scheduleSync({ force: true });

    return () => {
      disposedRef.current = true;
      pendingForceRef.current = false;
      cancelAnimationFrame(syncRafRef.current);
      clearFollowUpTimer();
      clearCalibrationTimers();
      observer.disconnect();
      observerRef.current = null;
      observedRootRef.current = null;
      observedHeaderRef.current = null;
    };
  }, [clearCalibrationTimers, clearFollowUpTimer, rebindObservedTargets, scheduleSync]);

  // 2. 样式切换或折叠/展开等结构性状态变化时，按需补绑替换后的 DOM 节点并主动重报
  useEffect(() => {
    rebindObservedTargets();
    calibrationAttemptsRef.current = 0;
    scheduleSync();
  }, [layoutKey, rebindObservedTargets, scheduleSync]);

  // 3. 监听 devicePixelRatio（系统显示缩放 / 辅助文本放大 / 跨屏 DPI）与视口变化
  useEffect(() => {
    let disposed = false;

    const unsubscribeDpr = subscribeDevicePixelRatioChange(
      () => window.devicePixelRatio,
      typeof window.matchMedia === 'function' ? (query) => window.matchMedia(query) : undefined,
      () => {
        calibrationRef.current = null;
        calibrationAttemptsRef.current = 0;
        scheduleSync({ force: true, withSettleFollowUp: true });
      },
    );

    let resizeRaf = 0;
    const onWindowResize = () => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        if (disposed) return;
        if (pendingSettlementRef.current) {
          void runCalibrationCheck(false);
        } else if (settledSnapshotRef.current) {
          // 运行中系统文本放大或缩放导致视口突变时，重置本次预算并检查是否需要重校准
          calibrationAttemptsRef.current = 0;
          void runCalibrationCheck(true);
        }
      });
    };

    window.addEventListener('resize', onWindowResize);

    return () => {
      disposed = true;
      cancelAnimationFrame(resizeRaf);
      window.removeEventListener('resize', onWindowResize);
      unsubscribeDpr();
    };
  }, [runCalibrationCheck, scheduleSync]);

  // 4. 监听原生窗口 DPI 变化与 Rust 后端可用区域/适配比例事件
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void getCurrentWindow()
      .onScaleChanged(() => {
        if (disposed) return;
        calibrationRef.current = null;
        calibrationAttemptsRef.current = 0;
        scheduleSync({ force: true, withSettleFollowUp: true });
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlisteners.push(unlisten);
      })
      .catch(() => {});

    void listen<OverlayLayoutEventPayload>(layoutEvent, (event) => {
      if (disposed || !event.payload) return;
      const payload = event.payload;
      const nextFit = sanitizeFitScale(payload.fitScale);
      setFitScale((prev) => (Math.abs(prev - nextFit) > 0.001 ? nextFit : prev));

      const prevPending = pendingSettlementRef.current;
      const nextPending = applyLayoutEventToSnapshot(prevPending, payload);
      const pendingUpdated = nextPending !== prevPending;
      if (pendingUpdated) {
        pendingSettlementRef.current = nextPending;
      }

      const prevSettled = settledSnapshotRef.current;
      const nextSettled =
        prevSettled && prevSettled === prevPending
          ? nextPending
          : applyLayoutEventToSnapshot(prevSettled, payload);
      if (nextSettled !== prevSettled) {
        settledSnapshotRef.current = nextSettled;
      }

      if (payload.resyncRequested) {
        calibrationRef.current = null;
        calibrationAttemptsRef.current = 0;
        scheduleSync({ force: true, withSettleFollowUp: true });
      } else if (pendingUpdated && nextPending) {
        if (checkingCalibrationRef.current) {
          recheckRequestedWhileBusyRef.current = true;
        }
        scheduleCalibrationChecks();
      }
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlisteners.push(unlisten);
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [layoutEvent, scheduleCalibrationChecks, scheduleSync]);

  const fitTransformStyle = useMemo<CSSProperties | undefined>(() => {
    if (fitScale >= 0.999) return undefined;
    return {
      transform: `scale(${fitScale})`,
      transformOrigin: 'top left',
    };
  }, [fitScale]);

  return {
    fitScale,
    fitTransformStyle,
    requestResync,
  };
}
