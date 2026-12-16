import type { ReactNode } from 'react';
import clsx from 'clsx';

export interface ButtonGroupProps {
  children: ReactNode;
  ariaLabel?: string;
  className?: string;
}

/** 视觉上将相邻按钮合并为一组：首尾保留圆角，中间无缝共享边框。 */
export function ButtonGroup({ children, ariaLabel, className }: ButtonGroupProps) {
  return (
    <div role="group" aria-label={ariaLabel} className={clsx('mp-btn-group', className)}>
      {children}
    </div>
  );
}
