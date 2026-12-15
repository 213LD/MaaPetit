import { useEffect, useRef, type RefObject } from 'react';
import clsx from 'clsx';
import { useAppStore } from '@/stores/appStore';
import {
  playSelectionIndicator,
  type SelectionIndicatorPose,
} from '@/utils/interfaceMotion';

interface SelectionIndicatorProps {
  containerRef: RefObject<HTMLElement | null>;
  activeKey: string;
  variant: 'nav' | 'segmented';
  /** 兄弟项布局变化可能移动当前项但不会改变其尺寸，用它触发重新测量。 */
  layoutKey?: string;
}

export function SelectionIndicator({
  containerRef,
  activeKey,
  variant,
  layoutKey,
}: SelectionIndicatorProps) {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const previousPoseRef = useRef<SelectionIndicatorPose | null>(null);
  const previousKeyRef = useRef(activeKey);
  const interfaceMotionEnabled = useAppStore((state) => state.interfaceMotionEnabled);

  useEffect(() => {
    const container = containerRef.current;
    const indicator = indicatorRef.current;
    if (
      !container ||
      !indicator ||
      typeof container.querySelectorAll !== 'function' ||
      typeof container.getBoundingClientRect !== 'function'
    ) return;

    let currentAnimation: Animation | null = null;
    let disposed = false;

    const findActive = () =>
      Array.from(container.querySelectorAll('[data-selection-key]')).find(
        (element) =>
          (element as Element).getAttribute('data-selection-key') === activeKey,
      );

    const findScrollContainers = (root: Element): HTMLElement[] => {
      const result: HTMLElement[] = [];
      const walk = (el: Element) => {
        if (
          typeof (el as HTMLElement).getBoundingClientRect !== 'function'
        ) return;
        const htmlEl = el as HTMLElement;
        const style = getComputedStyle(htmlEl);
        const isScroll =
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          htmlEl.scrollHeight > htmlEl.clientHeight + 1;
        if (isScroll) result.push(htmlEl);
        for (const child of Array.from(el.children)) walk(child);
      };
      walk(root);
      return result;
    };

    const update = () => {
      if (disposed) return;
      const active = findActive();
      if (!active) {
        indicator.style.opacity = '0';
        previousPoseRef.current = null;
        previousKeyRef.current = activeKey;
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      const next = {
        x: activeRect.left - containerRect.left + container.scrollLeft,
        y: activeRect.top - containerRect.top + container.scrollTop,
        width: activeRect.width,
        height: activeRect.height,
      };
      if (next.width <= 0 || next.height <= 0) {
        indicator.style.opacity = '0';
        previousPoseRef.current = null;
        previousKeyRef.current = activeKey;
        return;
      }

      const previous = previousPoseRef.current;
      const selectionChanged = previousKeyRef.current !== activeKey;
      previousPoseRef.current = next;
      previousKeyRef.current = activeKey;

      indicator.style.width = `${next.width}px`;
      indicator.style.height = `${next.height}px`;
      indicator.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
      indicator.style.opacity = '1';

      if (selectionChanged && previous) {
        currentAnimation = playSelectionIndicator(
          indicator,
          previous,
          next,
          interfaceMotionEnabled,
        );
      }
    };

    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(container);
    const active = findActive();
    if (active) observer?.observe(active);

    const scrollContainers = findScrollContainers(container);
    scrollContainers.forEach((sc) => sc.addEventListener('scroll', update, { passive: true }));

    return () => {
      disposed = true;
      observer?.disconnect();
      currentAnimation?.cancel();
      scrollContainers.forEach((sc) => sc.removeEventListener('scroll', update));
    };
  }, [activeKey, containerRef, interfaceMotionEnabled, layoutKey]);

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
