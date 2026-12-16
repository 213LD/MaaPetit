import { memo, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';

export interface NumberRollerProps {
  /** Formatted numeric display text, e.g. "128", "46.5", "14,820", "—" */
  value: string;
  className?: string;
}

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

/**
 * 苹果灵动岛风格数字上下滚动翻页器（Odometer / Slot-Roll）。
 * 仅对数字位做垂直弹性位移动画，分隔符与小数点保持静止，避免数字变化时整体抖动。
 */
export const NumberRoller = memo(function NumberRoller({ value, className }: NumberRollerProps) {
  const prevValueRef = useRef(value);
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    if (prevValueRef.current !== value) {
      prevValueRef.current = value;
      setFlash(true);
      const timer = window.setTimeout(() => setFlash(false), 520);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [value]);

  const chars = Array.from(value);

  return (
    <span
      className={clsx(
        'inline-flex items-baseline tabular-nums leading-[1.22] transition-[filter] duration-300 motion-reduce:transition-none',
        flash && 'brightness-125',
        className,
      )}
      aria-label={value}
    >
      {chars.map((ch, idx) => {
        // Key from right-to-left so adding a leading digit (99 -> 100) keeps existing columns aligned
        const slotKey = `pos-${chars.length - idx}`;
        const digit = ch >= '0' && ch <= '9' ? Number(ch) : -1;

        if (digit < 0) {
          return (
            <span key={`${slotKey}-sep-${ch}`} aria-hidden="true" className="inline-block">
              {ch}
            </span>
          );
        }

        return (
          <span
            key={slotKey}
            aria-hidden="true"
            className="relative inline-block h-[1.22em] w-[0.64em] overflow-hidden align-bottom"
          >
            <span
              className="flex flex-col will-change-transform transition-transform duration-500 ease-[cubic-bezier(0.22,1.18,0.36,1)]"
              style={{ transform: `translateY(-${digit * 10}%)` }}
            >
              {DIGITS.map((d) => (
                <span
                  key={d}
                  className="flex h-[1.22em] items-center justify-center leading-[1.22]"
                >
                  {d}
                </span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
});
