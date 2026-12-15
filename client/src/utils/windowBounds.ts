import {
  MAX_WINDOW_HEIGHT,
  MAX_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
} from './windowUtils';

export interface WindowSizeLike {
  width: number;
  height: number;
}

export interface WindowPositionLike {
  x: number;
  y: number;
}

export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MonitorLike {
  name?: string | null;
  position: WindowPositionLike;
  size: WindowSizeLike;
  workArea?: {
    position: WindowPositionLike;
    size: WindowSizeLike;
  } | null;
  scaleFactor?: number;
}

export interface ResolveWindowBoundsInput {
  /** Saved window size in logical pixels. */
  savedSize?: WindowSizeLike | null;
  /** Saved window outer position in physical pixels. */
  savedPosition?: WindowPositionLike | null;
  /** Fallback default window size in logical pixels. */
  defaultSize: WindowSizeLike;
  /** Available monitors from Tauri (physical coordinates + scaleFactor). */
  monitors: readonly MonitorLike[];
  /** Optional primary monitor from Tauri primaryMonitor(). */
  primaryMonitor?: MonitorLike | null;
  /**
   * Optional outer window frame decoration inset in physical pixels:
   * { width: max(0, outerSize.width - innerSize.width), height: max(0, outerSize.height - innerSize.height) }.
   * Defaults to { width: 0, height: 0 }.
   */
  frameInset?: WindowSizeLike | null;
  /** Minimum window size in logical pixels (defaults to MIN_WINDOW_WIDTH x MIN_WINDOW_HEIGHT). */
  minSize?: WindowSizeLike;
  /** Maximum window size in logical pixels (defaults to MAX_WINDOW_WIDTH x MAX_WINDOW_HEIGHT). */
  maxSize?: WindowSizeLike;
}

export interface ResolvedWindowBounds {
  /** Final window size in logical pixels. */
  size: WindowSizeLike;
  /** Final window position in physical pixels; undefined only when no valid monitor exists. */
  position?: WindowPositionLike;
  /** True when savedSize was invalid or clamped to fit the target workArea. */
  sizeAdjusted: boolean;
  /** True when savedPosition was missing, off-screen, or clamped into workArea. */
  positionAdjusted: boolean;
  /** True when the window is centered inside the target monitor workArea. */
  centered: boolean;
}

interface NormalizedMonitor {
  workArea: PhysicalRect;
  scaleFactor: number;
}

/**
 * Minimum visible overlap with a monitor's workArea (in logical pixels) required
 * to treat a saved window position as belonging to that monitor instead of off-screen.
 */
const MIN_VISIBLE_WIDTH_LOGICAL = 100;
const MIN_VISIBLE_HEIGHT_LOGICAL = 50;

function isValidRect(position?: WindowPositionLike | null, size?: WindowSizeLike | null): boolean {
  return Boolean(
    position &&
      size &&
      Number.isFinite(position.x) &&
      Number.isFinite(position.y) &&
      Number.isFinite(size.width) &&
      Number.isFinite(size.height) &&
      size.width > 0 &&
      size.height > 0,
  );
}

function normalizeScaleFactor(scaleFactor?: number): number {
  return typeof scaleFactor === 'number' && Number.isFinite(scaleFactor) && scaleFactor > 0
    ? scaleFactor
    : 1;
}

function normalizeFrameInset(frameInset?: WindowSizeLike | null): WindowSizeLike {
  const width =
    frameInset && Number.isFinite(frameInset.width) && frameInset.width > 0
      ? Math.round(frameInset.width)
      : 0;
  const height =
    frameInset && Number.isFinite(frameInset.height) && frameInset.height > 0
      ? Math.round(frameInset.height)
      : 0;
  return { width, height };
}

function normalizeMonitor(monitor?: MonitorLike | null): NormalizedMonitor | null {
  if (!monitor) return null;

  const scaleFactor = normalizeScaleFactor(monitor.scaleFactor);
  if (monitor.workArea && isValidRect(monitor.workArea.position, monitor.workArea.size)) {
    return {
      workArea: {
        x: monitor.workArea.position.x,
        y: monitor.workArea.position.y,
        width: monitor.workArea.size.width,
        height: monitor.workArea.size.height,
      },
      scaleFactor,
    };
  }

  if (isValidRect(monitor.position, monitor.size)) {
    return {
      workArea: {
        x: monitor.position.x,
        y: monitor.position.y,
        width: monitor.size.width,
        height: monitor.size.height,
      },
      scaleFactor,
    };
  }

  return null;
}

function isValidSizeInRange(
  size: WindowSizeLike | null | undefined,
  minSize: WindowSizeLike,
  maxSize: WindowSizeLike,
): size is WindowSizeLike {
  return Boolean(
    size &&
      Number.isFinite(size.width) &&
      Number.isFinite(size.height) &&
      size.width >= minSize.width &&
      size.height >= minSize.height &&
      size.width <= maxSize.width &&
      size.height <= maxSize.height,
  );
}

function isValidPosition(pos: WindowPositionLike | null | undefined): pos is WindowPositionLike {
  return Boolean(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y));
}

function containsPoint(rect: PhysicalRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

function pickPrimaryMonitor(
  monitors: readonly NormalizedMonitor[],
  primaryCandidate: NormalizedMonitor | null,
): NormalizedMonitor {
  if (primaryCandidate) {
    const matched = monitors.find(
      (m) =>
        m.workArea.x === primaryCandidate.workArea.x &&
        m.workArea.y === primaryCandidate.workArea.y &&
        m.workArea.width === primaryCandidate.workArea.width &&
        m.workArea.height === primaryCandidate.workArea.height &&
        m.scaleFactor === primaryCandidate.scaleFactor,
    );
    return matched ?? primaryCandidate;
  }

  const originMonitor = monitors.find((m) => containsPoint(m.workArea, 0, 0));
  return originMonitor ?? monitors[0];
}

function clampLogicalSizeToWorkArea(
  requested: WindowSizeLike,
  workArea: PhysicalRect,
  scaleFactor: number,
  minSize: WindowSizeLike,
  frameInset: WindowSizeLike,
): WindowSizeLike {
  const availableInnerPhysWidth = Math.max(1, workArea.width - frameInset.width);
  const availableInnerPhysHeight = Math.max(1, workArea.height - frameInset.height);
  const maxLogicalWidth = Math.max(1, Math.floor(availableInnerPhysWidth / scaleFactor));
  const maxLogicalHeight = Math.max(1, Math.floor(availableInnerPhysHeight / scaleFactor));
  const effectiveMinWidth = Math.min(minSize.width, maxLogicalWidth);
  const effectiveMinHeight = Math.min(minSize.height, maxLogicalHeight);

  return {
    width: Math.min(Math.max(Math.round(requested.width), effectiveMinWidth), maxLogicalWidth),
    height: Math.min(Math.max(Math.round(requested.height), effectiveMinHeight), maxLogicalHeight),
  };
}

/**
 * Resolve restored main window size (logical px) and position (physical px) against
 * available monitor workAreas so the window never opens off-screen or behind a taskbar.
 */
export function resolveRestoredWindowBounds(
  input: ResolveWindowBoundsInput,
): ResolvedWindowBounds {
  const minSize = input.minSize ?? { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT };
  const maxSize = input.maxSize ?? { width: MAX_WINDOW_WIDTH, height: MAX_WINDOW_HEIGHT };
  const frameInset = normalizeFrameInset(input.frameInset);

  const hasValidSavedSize = isValidSizeInRange(input.savedSize, minSize, maxSize);
  const requestedSize: WindowSizeLike = hasValidSavedSize
    ? { width: Math.round(input.savedSize!.width), height: Math.round(input.savedSize!.height) }
    : { width: Math.round(input.defaultSize.width), height: Math.round(input.defaultSize.height) };

  const normalizedMonitors = input.monitors
    .map((m) => normalizeMonitor(m))
    .filter((m): m is NormalizedMonitor => m !== null);
  const normalizedPrimary = normalizeMonitor(input.primaryMonitor);

  if (normalizedMonitors.length === 0 && !normalizedPrimary) {
    return {
      size: requestedSize,
      position: isValidPosition(input.savedPosition)
        ? { x: Math.round(input.savedPosition.x), y: Math.round(input.savedPosition.y) }
        : undefined,
      sizeAdjusted: Boolean(input.savedSize) && !hasValidSavedSize,
      positionAdjusted: !isValidPosition(input.savedPosition),
      centered: false,
    };
  }

  const allMonitors =
    normalizedMonitors.length > 0 ? normalizedMonitors : [normalizedPrimary!];
  const primary = pickPrimaryMonitor(allMonitors, normalizedPrimary);

  let targetMonitor = primary;
  let centered = true;

  if (isValidPosition(input.savedPosition)) {
    const savedX = Math.round(input.savedPosition.x);
    const savedY = Math.round(input.savedPosition.y);

    let bestMonitor: NormalizedMonitor | null = null;
    let bestContainsOrigin = false;
    let bestOverlapArea = 0;

    for (const monitor of allMonitors) {
      const { workArea, scaleFactor } = monitor;
      const estimatedPhysWidth = Math.max(
        1,
        Math.round(requestedSize.width * scaleFactor) + frameInset.width,
      );
      const estimatedPhysHeight = Math.max(
        1,
        Math.round(requestedSize.height * scaleFactor) + frameInset.height,
      );

      const overlapWidth = Math.max(
        0,
        Math.min(savedX + estimatedPhysWidth, workArea.x + workArea.width) -
          Math.max(savedX, workArea.x),
      );
      const overlapHeight = Math.max(
        0,
        Math.min(savedY + estimatedPhysHeight, workArea.y + workArea.height) -
          Math.max(savedY, workArea.y),
      );

      const minVisibleWidth = Math.min(
        Math.round(MIN_VISIBLE_WIDTH_LOGICAL * scaleFactor),
        estimatedPhysWidth,
        workArea.width,
      );
      const minVisibleHeight = Math.min(
        Math.round(MIN_VISIBLE_HEIGHT_LOGICAL * scaleFactor),
        estimatedPhysHeight,
        workArea.height,
      );

      if (overlapWidth < minVisibleWidth || overlapHeight < minVisibleHeight) {
        continue;
      }

      const originInside = containsPoint(workArea, savedX, savedY);
      const overlapArea = overlapWidth * overlapHeight;

      if (
        !bestMonitor ||
        (originInside && !bestContainsOrigin) ||
        (originInside === bestContainsOrigin && overlapArea > bestOverlapArea)
      ) {
        bestMonitor = monitor;
        bestContainsOrigin = originInside;
        bestOverlapArea = overlapArea;
      }
    }

    if (bestMonitor) {
      targetMonitor = bestMonitor;
      centered = false;
    }
  }

  const clampedSize = clampLogicalSizeToWorkArea(
    requestedSize,
    targetMonitor.workArea,
    targetMonitor.scaleFactor,
    minSize,
    frameInset,
  );

  const physWidth = Math.min(
    targetMonitor.workArea.width,
    Math.round(clampedSize.width * targetMonitor.scaleFactor) + frameInset.width,
  );
  const physHeight = Math.min(
    targetMonitor.workArea.height,
    Math.round(clampedSize.height * targetMonitor.scaleFactor) + frameInset.height,
  );

  const maxX = targetMonitor.workArea.x + Math.max(0, targetMonitor.workArea.width - physWidth);
  const maxY = targetMonitor.workArea.y + Math.max(0, targetMonitor.workArea.height - physHeight);

  let finalPosition: WindowPositionLike;
  if (centered) {
    finalPosition = {
      x: targetMonitor.workArea.x + Math.floor(Math.max(0, targetMonitor.workArea.width - physWidth) / 2),
      y: targetMonitor.workArea.y + Math.floor(Math.max(0, targetMonitor.workArea.height - physHeight) / 2),
    };
  } else {
    const savedX = Math.round(input.savedPosition!.x);
    const savedY = Math.round(input.savedPosition!.y);
    finalPosition = {
      x: Math.min(Math.max(savedX, targetMonitor.workArea.x), maxX),
      y: Math.min(Math.max(savedY, targetMonitor.workArea.y), maxY),
    };
  }

  const sizeAdjusted =
    (Boolean(input.savedSize) && !hasValidSavedSize) ||
    clampedSize.width !== requestedSize.width ||
    clampedSize.height !== requestedSize.height;

  const positionAdjusted =
    !isValidPosition(input.savedPosition) ||
    finalPosition.x !== Math.round(input.savedPosition.x) ||
    finalPosition.y !== Math.round(input.savedPosition.y);

  return {
    size: clampedSize,
    position: finalPosition,
    sizeAdjusted,
    positionAdjusted,
    centered,
  };
}
