import { describe, expect, it } from 'vitest';

import {
  applyLayoutEventToSnapshot,
  computePhysicalDimensions,
  evaluateViewportCalibration,
  isSameSizeRequest,
  recoverUnscaledCssSize,
  resolveEffectivePixelRatio,
  sanitizeFitScale,
  sanitizePixelRatio,
  subscribeDevicePixelRatioChange,
  type DprMediaQueryLike,
  type OverlayLayoutSnapshot,
} from '@/utils/overlaySizing';

describe('overlaySizing', () => {
  it('sanitizes pixel ratio and fitScale bounds cleanly', () => {
    expect(sanitizePixelRatio(Number.NaN, 1.25)).toBe(1.25);
    expect(sanitizePixelRatio(0.1)).toBe(0.5);
    expect(sanitizePixelRatio(12)).toBe(8);
    expect(sanitizeFitScale(0.9995)).toBe(1);
    expect(sanitizeFitScale(0.82)).toBe(0.82);
    expect(sanitizeFitScale(0.1)).toBe(0.35);
  });

  it('recovers natural unscaled CSS size even while fitScale < 1 is applied', () => {
    // Natural panel 548x580, header 36, currently scaled down to fitScale=0.8
    const recovered = recoverUnscaledCssSize(
      { width: 548 * 0.8, height: 580 * 0.8 },
      36 * 0.8,
      0.8,
      36,
    );
    expect(recovered).toEqual({
      cssWidth: 548,
      cssHeight: 580,
      headerCssHeight: 36,
    });

    // Rejects unmounted/collapsed invalid measurements
    expect(recoverUnscaledCssSize({ width: 0, height: 0 }, 0, 1, 36)).toBeNull();
  });

  it('computes exact physical dimensions across standard, text-scaled, and custom DPRs', () => {
    const expanded = { cssWidth: 548, cssHeight: 580, headerCssHeight: 36 };
    // Windows 125% + 120% accessibility text scale => effective DPR 1.5
    expect(computePhysicalDimensions(expanded, 1.5)).toEqual({
      widthPx: 822,
      heightPx: 870,
      headerHeightPx: 54,
    });

    // Custom 135% * 115% text scale = 1.5525
    expect(
      computePhysicalDimensions(
        { cssWidth: 548, cssHeight: 560.4, headerCssHeight: 36.2 },
        1.5525,
      ),
    ).toEqual({
      widthPx: 851,
      heightPx: 871,
      headerHeightPx: 57,
    });

    // Fit-scaled header and panel dimensions remain proportional
    expect(computePhysicalDimensions(expanded, 1.5, 0.75)).toEqual({
      widthPx: 617,
      heightPx: 653,
      headerHeightPx: 41,
    });
  });

  it('does not drop 1px CSS changes or DPR transitions during deduplication', () => {
    const base = { width: 548, height: 560, headerHeight: 36, pixelRatio: 1.25 };
    expect(isSameSizeRequest(base, { ...base })).toBe(true);
    // 1 CSS px change must not be swallowed by an old <=1 deadzone
    expect(isSameSizeRequest(base, { ...base, height: 561 })).toBe(false);
    // DPR transition with identical CSS size (e.g. moving across monitors) must report
    expect(isSameSizeRequest(base, { ...base, pixelRatio: 1.5 })).toBe(false);
  });

  it('waits for native innerSize convergence before calibrating (async SWP guard)', () => {
    const decision = evaluateViewportCalibration({
      naturalCssWidth: 548,
      naturalCssHeight: 580,
      requestedPixelRatio: 1.5,
      appliedWidthPx: 822,
      appliedHeightPx: 870,
      fitScale: 1,
      // Native window still at old collapsed size before WM_SIZE settles
      actualInnerWidthPx: 525,
      actualInnerHeightPx: 45,
      viewportCssWidth: 350,
      viewportCssHeight: 30,
      attemptsUsed: 0,
    });
    expect(decision).toEqual({ status: 'pending' });
  });

  it('treats stale renderer viewport (HWND resized before SetBounds) as pending', () => {
    // HWND innerSize already updated to expanded 822x870, while WebView2 renderer still reports old collapsed 420x37
    const decision = evaluateViewportCalibration({
      naturalCssWidth: 548,
      naturalCssHeight: 580,
      requestedPixelRatio: 1.5,
      appliedWidthPx: 822,
      appliedHeightPx: 870,
      fitScale: 1,
      actualInnerWidthPx: 822,
      actualInnerHeightPx: 870,
      viewportCssWidth: 420,
      viewportCssHeight: 37,
      attemptsUsed: 0,
    });
    expect(decision).toEqual({ status: 'pending' });
  });

  it('recalibrates upward when settled viewport is clipped (e.g. text-scale mismatch)', () => {
    // Requested 1.25 -> applied 685x725, but WebView2 actually renders at 1.50 (457x483 CSS)
    const decision = evaluateViewportCalibration({
      naturalCssWidth: 548,
      naturalCssHeight: 580,
      requestedPixelRatio: 1.25,
      appliedWidthPx: 685,
      appliedHeightPx: 725,
      fitScale: 1,
      actualInnerWidthPx: 685,
      actualInnerHeightPx: 725,
      viewportCssWidth: 457,
      viewportCssHeight: 483,
      attemptsUsed: 0,
    });
    expect(decision.status).toBe('recalibrate');
    if (decision.status === 'recalibrate') {
      expect(decision.nextPixelRatio).toBeCloseTo(1.5, 2);
    }
  });

  it('recalibrates downward when viewport becomes oversized after scale drops', () => {
    // Window still sized for 1.50 (822x870) while effective rendering dropped to 1.25 (658x696 CSS)
    const decision = evaluateViewportCalibration({
      naturalCssWidth: 548,
      naturalCssHeight: 580,
      requestedPixelRatio: 1.5,
      appliedWidthPx: 822,
      appliedHeightPx: 870,
      fitScale: 1,
      actualInnerWidthPx: 822,
      actualInnerHeightPx: 870,
      viewportCssWidth: 658,
      viewportCssHeight: 696,
      attemptsUsed: 0,
    });
    expect(decision.status).toBe('recalibrate');
    if (decision.status === 'recalibrate') {
      expect(decision.nextPixelRatio).toBeCloseTo(1.25, 2);
    }
  });

  it('settles cleanly with fitScale < 1, minor integer rounding, and bounded retry cap', () => {
    // Constrained by tiny area: fitScale=0.75 -> expected CSS 411x435 at DPR=1.5 => 617x653 px
    expect(
      evaluateViewportCalibration({
        naturalCssWidth: 548,
        naturalCssHeight: 580,
        requestedPixelRatio: 1.5,
        appliedWidthPx: 617,
        appliedHeightPx: 653,
        fitScale: 0.75,
        actualInnerWidthPx: 617,
        actualInnerHeightPx: 653,
        viewportCssWidth: 411,
        viewportCssHeight: 435,
        attemptsUsed: 0,
      }),
    ).toEqual({ status: 'settled' });

    // +1 CSS px rounding from ceil on fractional DPR must not trigger recalibration
    expect(
      evaluateViewportCalibration({
        naturalCssWidth: 548,
        naturalCssHeight: 561,
        requestedPixelRatio: 1.25,
        appliedWidthPx: 685,
        appliedHeightPx: 702,
        fitScale: 1,
        actualInnerWidthPx: 685,
        actualInnerHeightPx: 702,
        viewportCssWidth: 548,
        viewportCssHeight: 562,
        attemptsUsed: 0,
      }),
    ).toEqual({ status: 'settled' });

    // Respects maxAttempts ceiling so calibration can never oscillate infinitely
    expect(
      evaluateViewportCalibration({
        naturalCssWidth: 548,
        naturalCssHeight: 580,
        requestedPixelRatio: 1.25,
        appliedWidthPx: 685,
        appliedHeightPx: 725,
        fitScale: 1,
        actualInnerWidthPx: 685,
        actualInnerHeightPx: 725,
        viewportCssWidth: 457,
        viewportCssHeight: 483,
        attemptsUsed: 2,
        maxAttempts: 2,
      }),
    ).toEqual({ status: 'settled' });
  });

  it('prefers the wider axis on collapsed bars to avoid small-height quantization drift', () => {
    // Collapsed bar 420x37 at requested 1.25 -> 525x47 px, true ratio 1.50 -> 350x31 CSS
    // ratioX = 525/350 = 1.5000 (exact), ratioY = 47/31 = 1.5161 (quantized)
    const decision = evaluateViewportCalibration({
      naturalCssWidth: 420,
      naturalCssHeight: 37,
      requestedPixelRatio: 1.25,
      appliedWidthPx: 525,
      appliedHeightPx: 47,
      fitScale: 1,
      actualInnerWidthPx: 525,
      actualInnerHeightPx: 47,
      viewportCssWidth: 350,
      viewportCssHeight: 31,
      attemptsUsed: 0,
    });
    expect(decision).toEqual({ status: 'recalibrate', nextPixelRatio: 1.5 });
  });

  it('reuses calibrated ratio only while base DPR stays unchanged', () => {
    const calibration = { baseDpr: 1.25, effectiveRatio: 1.5 };
    expect(resolveEffectivePixelRatio(1.25, calibration)).toBe(1.5);
    // Moving to a 150% monitor invalidates the 125% calibration override
    expect(resolveEffectivePixelRatio(1.5, calibration)).toBe(1.5);
    expect(resolveEffectivePixelRatio(1.0, calibration)).toBe(1.0);
  });

  it('syncs layoutEvent updates into pending/settled snapshots with sanitized fitScale and new references', () => {
    expect(
      applyLayoutEventToSnapshot(null, {
        appliedWidthPx: 617,
        appliedHeightPx: 653,
        fitScale: 0.75,
      }),
    ).toBeNull();

    const initial: OverlayLayoutSnapshot = {
      seq: 3,
      measured: { cssWidth: 548, cssHeight: 580, headerCssHeight: 36 },
      requestedPixelRatio: 1.5,
      appliedWidthPx: 822,
      appliedHeightPx: 870,
      fitScale: 1,
    };

    // Identical geometry keeps the same reference so in-flight calibration is not spuriously invalidated
    const unchanged = applyLayoutEventToSnapshot(initial, {
      appliedWidthPx: 822,
      appliedHeightPx: 870,
      fitScale: 0.9998,
    });
    expect(unchanged).toBe(initial);

    // Backend shrinks fitScale mid-calibration (resyncRequested=false): returns a fresh reference
    const updated = applyLayoutEventToSnapshot(initial, {
      appliedWidthPx: 617,
      appliedHeightPx: 653,
      fitScale: 0.75,
    });
    expect(updated).not.toBe(initial);
    expect(updated).toEqual({
      ...initial,
      appliedWidthPx: 617,
      appliedHeightPx: 653,
      fitScale: 0.75,
    });

    // Calibration against the updated snapshot settles once innerSize reaches 617x653
    expect(
      evaluateViewportCalibration({
        naturalCssWidth: updated!.measured.cssWidth,
        naturalCssHeight: updated!.measured.cssHeight,
        requestedPixelRatio: updated!.requestedPixelRatio,
        appliedWidthPx: updated!.appliedWidthPx,
        appliedHeightPx: updated!.appliedHeightPx,
        fitScale: updated!.fitScale,
        actualInnerWidthPx: 617,
        actualInnerHeightPx: 653,
        viewportCssWidth: 411,
        viewportCssHeight: 435,
        attemptsUsed: 0,
      }),
    ).toEqual({ status: 'settled' });
  });

  it('removes matchMedia change listeners cleanly on DPR rebind and unmount', () => {
    interface FakeMediaQuery extends DprMediaQueryLike {
      query: string;
      listeners: Set<() => void>;
      trigger: () => void;
    }

    const queries: FakeMediaQuery[] = [];
    let currentDpr = 1.25;
    let changeCount = 0;

    const matchMediaMock = (query: string): FakeMediaQuery => {
      const listeners = new Set<() => void>();
      const mq: FakeMediaQuery = {
        query,
        listeners,
        addEventListener(_type, listener) {
          listeners.add(listener);
        },
        removeEventListener(_type, listener) {
          listeners.delete(listener);
        },
        trigger() {
          for (const listener of Array.from(listeners)) {
            listener();
          }
        },
      };
      queries.push(mq);
      return mq;
    };

    const unsubscribe = subscribeDevicePixelRatioChange(
      () => currentDpr,
      matchMediaMock,
      () => {
        changeCount += 1;
      },
    );

    expect(queries).toHaveLength(1);
    expect(queries[0].query).toBe('(resolution: 1.25dppx)');
    expect(queries[0].listeners.size).toBe(1);

    // Simulate runtime DPR switch from 1.25 -> 1.50
    currentDpr = 1.5;
    queries[0].trigger();

    expect(changeCount).toBe(1);
    expect(queries[0].listeners.size).toBe(0);
    expect(queries).toHaveLength(2);
    expect(queries[1].query).toBe('(resolution: 1.5dppx)');
    expect(queries[1].listeners.size).toBe(1);

    // Unmount detaches the active listener from the current MediaQueryList
    unsubscribe();
    expect(queries[1].listeners.size).toBe(0);

    // Late trigger after unmount does nothing
    queries[1].trigger();
    expect(changeCount).toBe(1);
    expect(queries).toHaveLength(2);
  });
});
