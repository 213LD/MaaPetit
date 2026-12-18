import { useEffect, useRef, type RefObject } from 'react';
import clsx from 'clsx';
import { useAppStore } from '@/stores/appStore';
import {
  composeSelectionTraversalPoses,
  getRemainingSelectionTraversalPath,
  playSelectionIndicator,
  playSelectionTraversal,
  type SelectionIndicatorPose,
} from '@/utils/interfaceMotion';

interface SelectionIndicatorProps {
  containerRef: RefObject<HTMLElement | null>;
  activeKey: string;
  variant: 'nav' | 'segmented';
  /** 兄弟项布局变化可能移动当前项但不会改变其尺寸，用它触发重新测量。 */
  layoutKey?: string;
  /** 按实际渲染顺序经过中间项，而不是远距离时直接跳过去。 */
  traverseOrdered?: boolean;
}

interface SelectionStop {
  key: string;
  pose: SelectionIndicatorPose;
}

export function SelectionIndicator({
  containerRef,
  activeKey,
  variant,
  layoutKey,
  traverseOrdered = false,
}: SelectionIndicatorProps) {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const updateRef = useRef<(() => void) | null>(null);
  const activeKeyRef = useRef(activeKey);
  const interfaceMotionEnabled = useAppStore((state) => state.interfaceMotionEnabled);
  const motionEnabledRef = useRef(interfaceMotionEnabled);
  const traverseOrderedRef = useRef(traverseOrdered);

  // The measuring/listening graph stays alive while only the selection changes. Recreating it per
  // selection used to fire a fresh ResizeObserver notification during the opening animation.
  useEffect(() => {
    const container = containerRef.current;
    const indicator = indicatorRef.current;
    if (
      !container ||
      !indicator ||
      typeof container.querySelectorAll !== 'function' ||
      typeof container.getBoundingClientRect !== 'function'
    ) return;

    let disposed = false;
    let currentAnimation: Animation | null = null;
    let observedElement: Element | null = null;
    let lastSignature: string | null = null;
    let lastTargetKey = activeKeyRef.current;
    let pendingFrame: number | null = null;
    let pendingGeometryRefresh = false;

    const findElement = (key: string) =>
      Array.from(container.querySelectorAll<HTMLElement>('[data-selection-key]')).find(
        (element) => element.getAttribute('data-selection-key') === key,
      );

    const measure = (element: Element, containerRect: DOMRect): SelectionIndicatorPose => {
      const rect = element.getBoundingClientRect();
      return {
        x: rect.left - containerRect.left + container.scrollLeft,
        y: rect.top - containerRect.top + container.scrollTop,
        width: rect.width,
        height: rect.height,
      };
    };

    const getCurrentPose = (containerRect: DOMRect): SelectionIndicatorPose | null => {
      if (indicator.style.opacity === '0') return null;
      const rect = indicator.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        x: rect.left - containerRect.left + container.scrollLeft,
        y: rect.top - containerRect.top + container.scrollTop,
        width: rect.width,
        height: rect.height,
      };
    };

    const applyPose = (pose: SelectionIndicatorPose) => {
      indicator.style.width = `${pose.width}px`;
      indicator.style.height = `${pose.height}px`;
      indicator.style.transform = `translate3d(${pose.x}px, ${pose.y}px, 0)`;
      indicator.style.opacity = '1';
    };

    const hide = () => {
      currentAnimation?.cancel();
      currentAnimation = null;
      pendingGeometryRefresh = false;
      indicator.style.opacity = '0';
      lastSignature = null;
    };

    const reducedMotion =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    const canAnimate = () =>
      motionEnabledRef.current &&
      typeof window !== 'undefined' &&
      typeof indicator.animate === 'function' &&
      !(reducedMotion?.matches ?? false);

    const isRunning = () =>
      currentAnimation !== null && currentAnimation.playState === 'running';

    const update = () => {
      if (disposed) return;

      const targetKey = activeKeyRef.current;
      const active = findElement(targetKey);
      if (!active) {
        hide();
        lastTargetKey = targetKey;
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const next = measure(active, containerRect);
      if (next.width <= 0 || next.height <= 0) {
        hide();
        lastTargetKey = targetKey;
        return;
      }

      const stops: SelectionStop[] = Array.from(
        container.querySelectorAll<HTMLElement>('[data-selection-key]'),
      ).flatMap((element) => {
        const key = element.getAttribute('data-selection-key');
        if (!key) return [];
        const pose = measure(element, containerRect);
        return pose.width > 0 && pose.height > 0 ? [{ key, pose }] : [];
      });

      const signature = `${containerRect.width.toFixed(2)}:${containerRect.height.toFixed(2)}|${targetKey}|${stops
        .map(
          (stop) =>
            `${stop.key}:${stop.pose.x.toFixed(2)}:${stop.pose.y.toFixed(2)}:${stop.pose.width.toFixed(2)}:${stop.pose.height.toFixed(2)}`,
        )
        .join('|')}`;
      const selectionChanged = lastTargetKey !== targetKey;
      const motionAllowed = canAnimate();
      const animationWasRunning = isRunning();

      if (!motionAllowed) {
        currentAnimation?.cancel();
        currentAnimation = null;
        pendingGeometryRefresh = false;
      }

      // A fresh ResizeObserver notification looks exactly like this and must not kill the
      // animation that was just opened for the new selection.
      if (!selectionChanged && signature === lastSignature && !pendingGeometryRefresh) return;

      // A width transition moves every row without changing the selection. Let the current
      // sweep finish at its own pace, then re-measure and continue from where it landed.
      if (animationWasRunning && !selectionChanged && motionAllowed) {
        pendingGeometryRefresh = true;
        return;
      }

      const continueLayoutMotion = pendingGeometryRefresh;
      pendingGeometryRefresh = false;
      const currentPose = motionAllowed ? getCurrentPose(containerRect) : null;
      currentAnimation?.cancel();
      currentAnimation = null;
      applyPose(next);
      lastSignature = signature;
      lastTargetKey = targetKey;

      if (resizeObserver && observedElement !== active) {
        if (observedElement) resizeObserver.unobserve(observedElement);
        resizeObserver.observe(active);
        observedElement = active;
      }

      if (
        !motionAllowed ||
        !currentPose ||
        !(selectionChanged || animationWasRunning || continueLayoutMotion)
      ) return;

      if (traverseOrderedRef.current) {
        const path = getRemainingSelectionTraversalPath(stops, currentPose, targetKey);
        const poses = composeSelectionTraversalPoses(
          currentPose,
          path.length > 0 ? path.map((stop) => stop.pose) : [next],
        );
        currentAnimation = playSelectionTraversal(indicator, poses, true);
      } else {
        currentAnimation = playSelectionIndicator(indicator, currentPose, next, true);
      }
      if (currentAnimation) {
        const animation = currentAnimation;
        animation.onfinish = () => {
          if (!disposed && currentAnimation === animation) scheduleUpdate();
        };
      }
    };

    const scheduleUpdate = () => {
      if (disposed || pendingFrame !== null) return;
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null;
        update();
      });
    };

    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleUpdate);
    resizeObserver?.observe(container);

    // Capture catches scrolling in the navigation list even when it only becomes scrollable
    // after a height change; scroll itself does not bubble.
    container.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
    window.addEventListener('resize', scheduleUpdate);
    reducedMotion?.addEventListener?.('change', scheduleUpdate);

    updateRef.current = update;
    update();

    return () => {
      disposed = true;
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
      currentAnimation?.cancel();
      resizeObserver?.disconnect();
      container.removeEventListener('scroll', scheduleUpdate, { capture: true });
      window.removeEventListener('resize', scheduleUpdate);
      reducedMotion?.removeEventListener?.('change', scheduleUpdate);
      if (updateRef.current === update) updateRef.current = null;
    };
  }, [containerRef]);

  useEffect(() => {
    activeKeyRef.current = activeKey;
    motionEnabledRef.current = interfaceMotionEnabled;
    traverseOrderedRef.current = traverseOrdered;
    updateRef.current?.();
  }, [activeKey, interfaceMotionEnabled, layoutKey, traverseOrdered]);

  return (
    <div
      ref={indicatorRef}
      aria-hidden="true"
      data-selection-indicator={variant}
      data-active-selection={activeKey}
      className={clsx('mp-selection-indicator', `mp-selection-indicator-${variant}`)}
      style={{ opacity: 0 }}
    />
  );
}
