import { useState } from 'react';
import { Package } from 'lucide-react';
import type { AggregatorItemIcon } from './aggregatorIcons';
import { aggregatorIconFallback } from './aggregatorIcons';

export function getItemVisualLayout(icons: readonly AggregatorItemIcon[], _variant: 'card' | 'list') {
  const count = icons.length;
  const maximum = count > 4 ? 3 : 4;
  return { shown: icons.slice(0, maximum), remaining: Math.max(0, count - maximum) };
}

export function AggregatorItemVisual({
  icons,
  variant = 'card',
}: {
  icons: readonly AggregatorItemIcon[];
  variant?: 'card' | 'list';
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const available = icons.filter((icon) => !failed.has(icon.url));

  if (!available.length) {
    if (variant === 'card') {
      return (
        <div
          data-item-visual="card"
          data-item-visual-empty="true"
          aria-hidden="true"
          className="hidden sm:flex shrink-0 sm:w-20 sm:h-20 lg:w-28 lg:h-28 rounded-[8px] border border-dashed border-border/80 bg-bg-canvas items-center justify-center text-text-muted/50"
        >
          <Package className="w-5 h-5 lg:w-6 lg:h-6" strokeWidth={1.5} />
        </div>
      );
    }
    return null;
  }

  const { shown, remaining } = getItemVisualLayout(available, variant);
  const count = available.length;
  const title = available.map((icon) => icon.label).join('、');

  // Responsive 1/2/3/4/3+N quadrant grid: compact on narrow/medium viewports, full 112px card / 72px list on desktop lg+ (#540)
  const size =
    variant === 'list'
      ? count === 1
        ? 'w-12 h-12 sm:w-14 sm:h-14 lg:w-[72px] lg:h-[72px] p-1 lg:p-1.5 flex items-center justify-center'
        : count === 2
          ? 'w-12 h-12 sm:w-14 sm:h-14 lg:w-[72px] lg:h-[72px] p-1 grid grid-cols-2 items-center justify-items-center gap-0.5 lg:gap-1'
          : 'w-12 h-12 sm:w-14 sm:h-14 lg:w-[72px] lg:h-[72px] p-1 grid grid-cols-2 grid-rows-2 items-center justify-items-center gap-0.5 lg:gap-1'
      : count === 1
        ? 'w-16 h-16 sm:w-20 sm:h-20 lg:w-28 lg:h-28 p-1.5 lg:p-2 flex items-center justify-center'
        : count === 2
          ? 'w-16 h-16 sm:w-20 sm:h-20 lg:w-28 lg:h-28 p-1 sm:p-1.5 lg:p-2 grid grid-cols-2 items-center justify-items-center gap-1'
          : 'w-16 h-16 sm:w-20 sm:h-20 lg:w-28 lg:h-28 p-1 sm:p-1.5 lg:p-2 grid grid-cols-2 grid-rows-2 items-center justify-items-center gap-1';

  return (
    <div
      data-item-visual={variant}
      title={title}
      className={`shrink-0 ${size} rounded-[8px] border border-border bg-bg-canvas overflow-hidden`}
    >
      {shown.map((icon, index) => (
        <img
          key={icon.url}
          src={icon.url}
          alt={icon.label}
          title={icon.label}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className={`object-contain min-w-0 min-h-0 mp-sprite-shadow ${
            variant === 'list'
              ? count === 1
                ? 'w-9 h-9 sm:w-11 sm:h-11 lg:w-14 lg:h-14'
                : count === 2
                  ? 'w-5 h-5 sm:w-6 sm:h-6 lg:w-7 lg:h-7'
                  : `w-4 h-4 sm:w-5 sm:h-5 lg:w-6 lg:h-6 ${count === 3 && index === 2 ? 'col-span-2 justify-self-center' : ''}`
              : count === 1
                ? 'w-12 h-12 sm:w-16 sm:h-16 lg:w-20 lg:h-20'
                : `${count === 2 ? 'w-6 h-6 sm:w-8 sm:h-8 lg:w-10 lg:h-10' : 'w-6 h-6 sm:w-7 sm:h-7 lg:w-9 lg:h-9'} ${count === 3 && index === 2 ? 'col-span-2 justify-self-center' : ''}`
          }`}
          onError={async (event) => {
            const image = event.currentTarget;
            const hide = () => {
              image.hidden = true;
              setFailed((previous) => new Set([...previous, icon.url]));
            };
            if (image.dataset?.fallbackAttempted) {
              hide();
              return;
            }
            if (image.dataset) image.dataset.fallbackAttempted = 'true';
            try {
              const source = await aggregatorIconFallback(icon);
              if (image.isConnected) image.src = source;
              else hide();
            } catch {
              hide();
            }
          }}
        />
      ))}
      {remaining > 0 && (
        <span
          className={`flex items-center justify-center font-semibold tabular-nums rounded-[4px] bg-bg-panel border border-border text-text-secondary leading-none ${
            variant === 'list'
              ? 'w-4 h-4 sm:w-5 sm:h-5 lg:w-6 lg:h-6 text-[10px] lg:text-xs'
              : 'w-6 h-6 sm:w-7 sm:h-7 lg:w-9 lg:h-9 text-[10px] sm:text-xs'
          }`}
          title={title}
        >
          +{remaining}
        </span>
      )}
    </div>
  );
}
