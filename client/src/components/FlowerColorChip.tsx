import clsx from 'clsx';
import {
  COLOR_SWATCHES,
  type FlowerColorId,
  type FlowerFamilyId,
} from '@/utils/flowerHybrid';
import { getColorName, getFlowerDisplayName } from '@/utils/flowerLabels';

/** 单个花朵展示：小圆色点 + 颜色名（原 FlowerWorkbenchModal 内的 ColorChip，抽出来复用） */
export function ColorChip({
  family,
  color,
  size = 'md',
  showFamily = false,
  quantity,
  className,
}: {
  family: FlowerFamilyId;
  color: FlowerColorId;
  size?: 'sm' | 'md';
  showFamily?: boolean;
  quantity?: number;
  className?: string;
}) {
  const sw = COLOR_SWATCHES[color];
  const label = showFamily ? getFlowerDisplayName(family, color) : getColorName(family, color);
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-primary font-semibold whitespace-nowrap text-text-primary shadow-xs',
        size === 'sm' ? 'px-2.5 py-0.5 text-xs' : 'px-3 py-1 text-sm',
        className,
      )}
    >
      <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full border border-border"
        style={{ background: sw.accent ? `linear-gradient(135deg, ${sw.bg} 55%, ${sw.accent} 100%)` : sw.bg }} />
      {label}
      {quantity !== undefined && <strong className="font-mono tabular-nums">×{quantity}</strong>}
    </span>
  );
}
