export const MIN_OVERLAY_PIXEL_RATIO = 0.5;
export const MAX_OVERLAY_PIXEL_RATIO = 8.0;
export const MIN_OVERLAY_FIT_SCALE = 0.35;
export const MAX_VIEWPORT_CALIBRATION_ATTEMPTS = 2;

const FIT_SCALE_SNAP_EPSILON = 0.001;
const INNER_SIZE_SETTLE_TOLERANCE_PX = 2;
const VIEWPORT_OVERSIZE_TOLERANCE_CSS_PX = 2;
const VIEWPORT_CLIP_TOLERANCE_CSS_PX = 0.5;
const RATIO_CHANGE_EPSILON = 0.015;
const ISOTROPIC_BASE_TOLERANCE = 0.03;

export interface OverlayMeasuredSize {
  cssWidth: number;
  cssHeight: number;
  headerCssHeight: number;
}

export interface OverlaySizeRequest {
  width: number;
  height: number;
  headerHeight: number;
  pixelRatio: number;
}

export interface OverlaySizeResponse {
  appliedWidthPx: number;
  appliedHeightPx: number;
  appliedHeaderHeightPx: number;
  availableWidthPx: number;
  availableHeightPx: number;
  fitScale: number;
  windowScaleFactor: number;
}

export interface OverlayLayoutEventPayload {
  appliedWidthPx: number;
  appliedHeightPx: number;
  appliedHeaderHeightPx: number;
  availableWidthPx: number;
  availableHeightPx: number;
  fitScale: number;
  windowScaleFactor: number;
  resyncRequested?: boolean;
}

export interface PixelRatioCalibration {
  baseDpr: number;
  effectiveRatio: number;
}

export interface OverlayLayoutSnapshot {
  seq: number;
  measured: OverlayMeasuredSize;
  requestedPixelRatio: number;
  appliedWidthPx: number;
  appliedHeightPx: number;
  fitScale: number;
}

export interface DprMediaQueryLike {
  addEventListener: (
    type: 'change',
    listener: () => void,
    options?: { once?: boolean },
  ) => void;
  removeEventListener: (type: 'change', listener: () => void) => void;
}

export interface ViewportCalibrationInput {
  naturalCssWidth: number;
  naturalCssHeight: number;
  requestedPixelRatio: number;
  appliedWidthPx: number;
  appliedHeightPx: number;
  fitScale: number;
  actualInnerWidthPx: number;
  actualInnerHeightPx: number;
  viewportCssWidth: number;
  viewportCssHeight: number;
  attemptsUsed: number;
  maxAttempts?: number;
}

export type ViewportCalibrationDecision =
  | { status: 'pending' }
  | { status: 'settled' }
  | { status: 'recalibrate'; nextPixelRatio: number };

export function sanitizePixelRatio(value: unknown, fallback = 1): number {
  const num = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) {
    return Math.min(MAX_OVERLAY_PIXEL_RATIO, Math.max(MIN_OVERLAY_PIXEL_RATIO, fallback));
  }
  return Math.min(MAX_OVERLAY_PIXEL_RATIO, Math.max(MIN_OVERLAY_PIXEL_RATIO, num));
}

export function sanitizeFitScale(value: unknown): number {
  const num = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) {
    return 1;
  }
  if (num >= 1 - FIT_SCALE_SNAP_EPSILON) {
    return 1;
  }
  return Math.max(MIN_OVERLAY_FIT_SCALE, num);
}

function roundToTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 从当前已提交 `fitScale` 变换后的 DOM 矩形还原面板的自然（未缩放）CSS 尺寸。
 */
export function recoverUnscaledCssSize(
  rect: { width: number; height: number },
  headerRectHeight: number | null | undefined,
  committedFitScale: number,
  fallbackHeaderHeight: number,
): OverlayMeasuredSize | null {
  const scale = sanitizeFitScale(committedFitScale);
  const rawW = rect.width / scale;
  const rawH = rect.height / scale;
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW < 100 || rawH < 20) {
    return null;
  }

  const cssWidth = roundToTwoDecimals(rawW);
  const cssHeight = roundToTwoDecimals(rawH);
  const rawHeaderH =
    typeof headerRectHeight === 'number' && Number.isFinite(headerRectHeight) && headerRectHeight > 0
      ? headerRectHeight / scale
      : fallbackHeaderHeight;
  const headerCssHeight = roundToTwoDecimals(
    Math.min(cssHeight, Math.max(16, Number.isFinite(rawHeaderH) ? rawHeaderH : fallbackHeaderHeight)),
  );

  return { cssWidth, cssHeight, headerCssHeight };
}

export function computePhysicalDimensions(
  size: OverlayMeasuredSize,
  pixelRatio: number,
  fitScale = 1,
): { widthPx: number; heightPx: number; headerHeightPx: number } {
  const ratio = sanitizePixelRatio(pixelRatio, 1);
  const fit = sanitizeFitScale(fitScale);
  const widthPx = Math.max(1, Math.ceil(size.cssWidth * fit * ratio));
  const heightPx = Math.max(1, Math.ceil(size.cssHeight * fit * ratio));
  const headerHeightPx = Math.min(
    heightPx,
    Math.max(1, Math.ceil(size.headerCssHeight * fit * ratio)),
  );
  return { widthPx, heightPx, headerHeightPx };
}

/**
 * 精确去重：只要物理像素目标或有效倍率发生变化就不吞帧，避免 `<= 1` 死区丢掉末帧边框像素。
 */
export function isSameSizeRequest(
  prev: OverlaySizeRequest | null,
  next: OverlaySizeRequest,
): boolean {
  if (!prev) return false;
  if (Math.abs(prev.pixelRatio - next.pixelRatio) >= 0.001) return false;
  if (
    Math.abs(prev.width - next.width) >= 0.05 ||
    Math.abs(prev.height - next.height) >= 0.05 ||
    Math.abs(prev.headerHeight - next.headerHeight) >= 0.05
  ) {
    return false;
  }
  const prevPhys = computePhysicalDimensions(
    { cssWidth: prev.width, cssHeight: prev.height, headerCssHeight: prev.headerHeight },
    prev.pixelRatio,
  );
  const nextPhys = computePhysicalDimensions(
    { cssWidth: next.width, cssHeight: next.height, headerCssHeight: next.headerHeight },
    next.pixelRatio,
  );
  return (
    prevPhys.widthPx === nextPhys.widthPx &&
    prevPhys.heightPx === nextPhys.heightPx &&
    prevPhys.headerHeightPx === nextPhys.headerHeightPx
  );
}

export function resolveEffectivePixelRatio(
  currentDpr: number,
  calibration: PixelRatioCalibration | null,
): number {
  const safeDpr = sanitizePixelRatio(currentDpr, 1);
  if (calibration && Math.abs(calibration.baseDpr - safeDpr) < 0.005) {
    return sanitizePixelRatio(calibration.effectiveRatio, safeDpr);
  }
  return safeDpr;
}

/**
 * 将后端推送的 `*-overlay-layout` 几何更新同步到当前快照（存在才更新）。
 * 若目标物理尺寸或 `fitScale` 有变化则返回新对象引用，供在途异步校准通过引用比较识别过期目标。
 */
export function applyLayoutEventToSnapshot(
  snapshot: OverlayLayoutSnapshot | null,
  payload: Pick<OverlayLayoutEventPayload, 'appliedWidthPx' | 'appliedHeightPx' | 'fitScale'>,
): OverlayLayoutSnapshot | null {
  if (!snapshot) return null;
  const nextFit = sanitizeFitScale(payload.fitScale);
  if (
    snapshot.appliedWidthPx === payload.appliedWidthPx &&
    snapshot.appliedHeightPx === payload.appliedHeightPx &&
    Math.abs(snapshot.fitScale - nextFit) <= 1e-6
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    appliedWidthPx: payload.appliedWidthPx,
    appliedHeightPx: payload.appliedHeightPx,
    fitScale: nextFit,
  };
}

/**
 * 订阅当前 `devicePixelRatio` 的 `matchMedia(dppx)` 变化：
 * 保存当前 `MediaQueryList` 与处理函数，确保每次重绑与卸载时都能准确移除 `change` 监听器。
 */
export function subscribeDevicePixelRatioChange(
  getDevicePixelRatio: () => number,
  matchMediaFn: ((query: string) => DprMediaQueryLike) | undefined,
  onChange: () => void,
): () => void {
  let mediaQuery: DprMediaQueryLike | null = null;
  let currentHandler: (() => void) | null = null;
  let disposed = false;

  const detach = () => {
    if (mediaQuery && currentHandler) {
      mediaQuery.removeEventListener('change', currentHandler);
    }
    mediaQuery = null;
    currentHandler = null;
  };

  const bind = () => {
    detach();
    if (disposed || typeof matchMediaFn !== 'function') return;
    const dpr = sanitizePixelRatio(getDevicePixelRatio(), 1);
    const nextMediaQuery = matchMediaFn(`(resolution: ${dpr}dppx)`);
    const nextHandler = () => {
      detach();
      if (disposed) return;
      onChange();
      bind();
    };
    mediaQuery = nextMediaQuery;
    currentHandler = nextHandler;
    nextMediaQuery.addEventListener('change', nextHandler, { once: true });
  };

  bind();

  return () => {
    disposed = true;
    detach();
  };
}

/**
 * 有界视口倍率校验：
 * 1. 仅当原生窗口 `innerSize()` 已收敛到上次下发的 `(appliedWidthPx, appliedHeightPx)` 时才采样，
 *    避免 Win32 `SWP_ASYNCWINDOWPOS` 异步未生效期间把旧视口误判成倍率缺口；
 * 2. 使用绝对映射比 `actualInnerPx / viewportCss` 计算真实倍率，既能向上修复裁切，也能在倍率下降后回缩；
 * 3. 限制最大纠偏次数与最小倍率变化阈值，防止边界振荡。
 */
export function evaluateViewportCalibration(
  input: ViewportCalibrationInput,
): ViewportCalibrationDecision {
  const {
    naturalCssWidth,
    naturalCssHeight,
    requestedPixelRatio,
    appliedWidthPx,
    appliedHeightPx,
    fitScale,
    actualInnerWidthPx,
    actualInnerHeightPx,
    viewportCssWidth,
    viewportCssHeight,
    attemptsUsed,
    maxAttempts = MAX_VIEWPORT_CALIBRATION_ATTEMPTS,
  } = input;

  if (
    !Number.isFinite(actualInnerWidthPx) ||
    !Number.isFinite(actualInnerHeightPx) ||
    actualInnerWidthPx <= 0 ||
    actualInnerHeightPx <= 0 ||
    Math.abs(actualInnerWidthPx - appliedWidthPx) > INNER_SIZE_SETTLE_TOLERANCE_PX ||
    Math.abs(actualInnerHeightPx - appliedHeightPx) > INNER_SIZE_SETTLE_TOLERANCE_PX
  ) {
    return { status: 'pending' };
  }

  if (
    attemptsUsed >= maxAttempts ||
    !Number.isFinite(viewportCssWidth) ||
    !Number.isFinite(viewportCssHeight) ||
    viewportCssWidth <= 0 ||
    viewportCssHeight <= 0
  ) {
    return { status: 'settled' };
  }

  const safeFit = sanitizeFitScale(fitScale);
  const expectedCssW = naturalCssWidth * safeFit;
  const expectedCssH = naturalCssHeight * safeFit;

  const clipped =
    viewportCssWidth + VIEWPORT_CLIP_TOLERANCE_CSS_PX < expectedCssW ||
    viewportCssHeight + VIEWPORT_CLIP_TOLERANCE_CSS_PX < expectedCssH;
  const oversized =
    viewportCssWidth > Math.ceil(expectedCssW) + VIEWPORT_OVERSIZE_TOLERANCE_CSS_PX ||
    viewportCssHeight > Math.ceil(expectedCssH) + VIEWPORT_OVERSIZE_TOLERANCE_CSS_PX;

  if (!clipped && !oversized) {
    return { status: 'settled' };
  }

  const ratioX = actualInnerWidthPx / viewportCssWidth;
  const ratioY = actualInnerHeightPx / viewportCssHeight;
  if (!Number.isFinite(ratioX) || !Number.isFinite(ratioY) || ratioX <= 0 || ratioY <= 0) {
    return { status: 'settled' };
  }

  const maxRatio = Math.max(ratioX, ratioY);
  const minRatio = Math.min(ratioX, ratioY);
  const relDiff = maxRatio > 0 ? (maxRatio - minRatio) / maxRatio : 0;
  // 真实显示缩放、系统文本放大与 WebView2 缩放均为各向同性；
  // 若 X/Y 实测倍率偏差超过整数视口取整误差，说明 WebView2 SetBounds 尚未把新视口同步到渲染进程，
  // 必须判为 pending 等待下一次结算，绝不拿旧视口尺寸误校准。
  const isotropicTolerance =
    ISOTROPIC_BASE_TOLERANCE + 1 / Math.max(1, viewportCssWidth) + 1 / Math.max(1, viewportCssHeight);
  if (relDiff > isotropicTolerance) {
    return { status: 'pending' };
  }

  // 优先取 CSS 维度更大的一轴，减少小高度（如收起条 36px）上的整数取整误差
  const rawNextRatio = viewportCssWidth >= viewportCssHeight ? ratioX : ratioY;

  const nextPixelRatio = sanitizePixelRatio(
    Math.round(rawNextRatio * 10000) / 10000,
    requestedPixelRatio,
  );

  if (Math.abs(nextPixelRatio - requestedPixelRatio) < RATIO_CHANGE_EPSILON) {
    return { status: 'settled' };
  }

  return { status: 'recalibrate', nextPixelRatio };
}
