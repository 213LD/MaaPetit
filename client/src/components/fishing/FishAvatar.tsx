import clsx from 'clsx';
import { Fish } from 'lucide-react';
import { HandbookItemIcon } from '@/components/handbook/HandbookItemIcon';
import { resolveFishIconName } from '@/utils/fishingDashboard';
import type { FishRarity } from '@/utils/fishRarity';

export interface FishAvatarProps {
  /** Ledger fish name (OCR variant or canonical Chinese name). */
  name: string;
  rarity?: FishRarity;
  size?: number;
  rounded?: boolean;
  className?: string;
}

const RARITY_FRAME_CLASSES: Record<FishRarity, string> = {
  gold: 'bg-amber-500/14 ring-1 ring-amber-400/45 dark:bg-amber-400/16 dark:ring-amber-300/35',
  purple: 'bg-purple-500/14 ring-1 ring-purple-400/40 dark:bg-purple-400/16 dark:ring-purple-300/35',
  normal: 'bg-sky-500/10 ring-1 ring-sky-400/25 dark:bg-sky-400/12 dark:ring-sky-300/20',
};

const RARITY_FALLBACK_COLOR: Record<FishRarity, string> = {
  gold: 'text-amber-600 dark:text-amber-300',
  purple: 'text-purple-600 dark:text-purple-300',
  normal: 'text-sky-600 dark:text-sky-300',
};

/**
 * Renders the canonical game sprite for a fish with a soft rarity-tinted frame
 * and a graceful Lucide fish fallback when offline or unmapped.
 */
export function FishAvatar({
  name,
  rarity = 'normal',
  size = 24,
  rounded = false,
  className,
}: FishAvatarProps) {
  const iconName = resolveFishIconName(name);
  const iconPadding = size <= 20 ? 'p-0.5' : 'p-1';

  return (
    <HandbookItemIcon
      name={iconName}
      size={size}
      rounded={rounded}
      className={clsx(
        'mp-fish-avatar shrink-0',
        iconPadding,
        RARITY_FRAME_CLASSES[rarity],
        className,
      )}
      fallbackIcon={
        <Fish
          className={clsx('h-3/5 w-3/5', RARITY_FALLBACK_COLOR[rarity])}
          strokeWidth={2}
        />
      }
    />
  );
}
