import { useRef, useState, type ReactNode } from 'react';
import { ImageOff } from 'lucide-react';
import clsx from 'clsx';
import { aggregatorIconFallback, type AggregatorItemIcon } from '@/components/aggregator/aggregatorIcons';
import { resolveHandbookIcon } from '@/utils/handbookIcons';

interface HandbookItemIconProps {
  name: string;
  size?: number;
  rounded?: boolean;
  className?: string;
  fallbackIcon?: ReactNode;
}

function IconImage({ icon, placeholder, size }: {
  icon: AggregatorItemIcon;
  placeholder: ReactNode;
  size: number;
}) {
  const [source, setSource] = useState<string | null>(icon.url);
  const triedFallback = useRef(false);

  if (!source) return placeholder;
  return (
    <img src={source} alt="" width={size} height={size} loading="lazy" decoding="async"
      referrerPolicy="no-referrer" className="h-full w-full object-contain"
      onError={() => {
        if (triedFallback.current) {
          setSource(null);
          return;
        }
        triedFallback.current = true;
        void aggregatorIconFallback(icon).then(setSource, () => setSource(null));
      }}
    />
  );
}

export function HandbookItemIcon({ name, size = 48, rounded = false, className, fallbackIcon }: HandbookItemIconProps) {
  const icon = resolveHandbookIcon(name);
  const placeholder = fallbackIcon ?? (
    <ImageOff className="h-2/5 w-2/5 opacity-70" strokeWidth={1.75} />
  );
  return (
    <span aria-hidden="true" style={{ width: size, height: size }} className={clsx(
      'inline-flex shrink-0 items-center justify-center overflow-hidden bg-bg-tertiary p-0.5 font-semibold text-text-secondary',
      rounded ? 'rounded-full' : 'rounded-lg',
      className,
    )}>
      {icon ? <IconImage key={icon.url} icon={icon} size={size} placeholder={placeholder} /> : placeholder}
    </span>
  );
}
