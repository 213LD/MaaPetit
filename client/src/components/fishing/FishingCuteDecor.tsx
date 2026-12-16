import { useId } from 'react';
import clsx from 'clsx';
import { Sparkles, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FishRarity } from '@/utils/fishRarity';

/**
 * Soft, unobtrusive water ripples and rising bubbles decoration for the fishing header.
 * Pure SVG with pointer-events-none; respects reduced-motion preferences via CSS.
 */
export function FishingHeaderBackdrop({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={clsx(
        'pointer-events-none absolute inset-0 overflow-hidden select-none',
        className,
      )}
    >
      <svg
        viewBox="0 0 420 120"
        fill="none"
        preserveAspectRatio="xMaxYMid slice"
        className="h-full w-full opacity-75 dark:opacity-55"
      >
        {/* Soft water wave curve */}
        <path
          d="M0 96 C 65 82, 130 108, 210 92 C 285 78, 355 104, 420 88 L 420 120 L 0 120 Z"
          className="fill-sky-400/12 dark:fill-sky-300/8"
        />
        <path
          d="M0 106 C 80 94, 150 116, 240 102 C 315 90, 370 112, 420 100 L 420 120 L 0 120 Z"
          className="fill-teal-400/10 dark:fill-teal-300/7"
        />
        {/* Concentric water ripple rings on the right */}
        <ellipse
          cx="352"
          cy="76"
          rx="42"
          ry="11"
          className="mp-fish-ripple stroke-sky-400/30 dark:stroke-sky-300/22"
          strokeWidth="1.2"
        />
        <ellipse
          cx="352"
          cy="76"
          rx="24"
          ry="6"
          className="stroke-sky-400/35 dark:stroke-sky-300/26"
          strokeWidth="1.1"
        />
        {/* Rising tiny bubbles */}
        <circle
          cx="318"
          cy="44"
          r="5"
          className="mp-fish-bubble fill-sky-300/25 stroke-sky-400/45 dark:fill-sky-300/15 dark:stroke-sky-300/35"
          strokeWidth="1"
        />
        <circle
          cx="334"
          cy="28"
          r="3.2"
          className="mp-fish-bubble mp-fish-bubble-delay fill-teal-300/28 stroke-teal-400/45 dark:fill-teal-300/15 dark:stroke-teal-300/35"
          strokeWidth="1"
        />
        <circle
          cx="378"
          cy="38"
          r="4"
          className="mp-fish-bubble mp-fish-bubble-slow fill-sky-300/22 stroke-sky-400/40 dark:fill-sky-300/12 dark:stroke-sky-300/30"
          strokeWidth="1"
        />
        {/* Tiny pastel swimming fish silhouette */}
        <g className="mp-fish-swim" transform="translate(274 52)">
          <path
            d="M12 7 C 16 2.5, 24 2.5, 28 7 C 24 11.5, 16 11.5, 12 7 Z"
            className="fill-sky-400/35 dark:fill-sky-300/25"
          />
          <path
            d="M12 7 L 6.5 3.5 L 8 7 L 6.5 10.5 Z"
            className="fill-sky-400/30 dark:fill-sky-300/22"
          />
          <circle cx="23.5" cy="6.4" r="1" className="fill-bg-elevated" />
        </g>
        {/* Starlight sparkles */}
        <path
          d="M394 18 L395.5 22.5 L400 24 L395.5 25.5 L394 30 L392.5 25.5 L388 24 L392.5 22.5 Z"
          className="fill-amber-400/55 dark:fill-amber-300/45"
        />
        <path
          d="M258 22 L259 25 L262 26 L259 27 L258 30 L257 27 L254 26 L257 25 Z"
          className="fill-purple-400/45 dark:fill-purple-300/40"
        />
      </svg>
    </div>
  );
}

/**
 * Cozy Petit-Planet themed empty-state pond illustration:
 * bobbing red-and-cream float, concentric water ripples, rising bubbles, curious little fish, and stars.
 */
export function FishingEmptyIllustration({ className }: { className?: string }) {
  const uid = useId();
  const pondWaterId = `${uid}-pond-water`;
  const pondSkyId = `${uid}-pond-sky`;
  const cuteFishId = `${uid}-cute-fish`;

  return (
    <div
      aria-hidden="true"
      className={clsx('relative mx-auto flex h-36 w-56 items-center justify-center select-none', className)}
    >
      <svg viewBox="0 0 224 144" fill="none" className="h-full w-full overflow-visible">
        <defs>
          <linearGradient id={pondWaterId} x1="112" y1="68" x2="112" y2="136" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#14b8a6" stopOpacity="0.10" />
          </linearGradient>
          <linearGradient id={pondSkyId} x1="112" y1="8" x2="112" y2="90" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#fbbf24" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={cuteFishId} x1="58" y1="96" x2="102" y2="122" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#fb923c" />
            <stop offset="100%" stopColor="#f472b6" />
          </linearGradient>
        </defs>

        {/* Warm ambient halo */}
        <ellipse cx="112" cy="64" rx="88" ry="52" fill={`url(#${pondSkyId})`} />

        {/* Cozy pond oval */}
        <ellipse
          cx="112"
          cy="102"
          rx="92"
          ry="31"
          fill={`url(#${pondWaterId})`}
          className="stroke-sky-400/40 dark:stroke-sky-300/30"
          strokeWidth="1.5"
        />

        {/* Ripples around bobber */}
        <ellipse
          cx="138"
          cy="94"
          rx="32"
          ry="9"
          className="mp-fish-ripple stroke-sky-500/35 dark:stroke-sky-300/30"
          strokeWidth="1.4"
        />
        <ellipse
          cx="138"
          cy="94"
          rx="18"
          ry="5"
          className="stroke-sky-500/50 dark:stroke-sky-300/45"
          strokeWidth="1.3"
        />

        {/* Curved fishing rod line from top-right */}
        <path
          d="M196 18 C 170 28, 152 46, 138 78"
          className="stroke-text-muted/60"
          strokeWidth="1.4"
          strokeDasharray="3 3"
          strokeLinecap="round"
        />
        {/* Wooden rod tip */}
        <path
          d="M214 10 L195 18.5"
          className="stroke-amber-600/80 dark:stroke-amber-400/80"
          strokeWidth="3"
          strokeLinecap="round"
        />

        {/* Cute bobber floating on the water */}
        <g className="mp-fish-bob">
          <line x1="138" y1="74" x2="138" y2="82" stroke="#f97316" strokeWidth="2.2" strokeLinecap="round" />
          <path d="M129 89 A9 9 0 0 1 147 89 Z" fill="#fb7185" />
          <path d="M129 89 A9 9 0 0 0 147 89 Z" fill="#fffbeb" className="stroke-rose-300/60" strokeWidth="0.8" />
          <circle cx="135" cy="85.5" r="1.6" fill="#ffffff" fillOpacity="0.85" />
        </g>

        {/* Curious smiling pastel fish peeking in the pond */}
        <g className="mp-fish-swim">
          <path
            d="M66 108 L54 100 C53 105, 53 111, 54 116 Z"
            fill="#f472b6"
            fillOpacity="0.85"
          />
          <ellipse cx="82" cy="108" rx="18" ry="11" fill={`url(#${cuteFishId})`} />
          {/* Dorsal fin */}
          <path d="M76 98 C80 92, 88 93, 90 98 Z" fill="#fbbf24" fillOpacity="0.85" />
          {/* Eye + blush + smile */}
          <circle cx="91.5" cy="106" r="2.2" fill="#1e293b" />
          <circle cx="92.2" cy="105.2" r="0.8" fill="#ffffff" />
          <ellipse cx="88" cy="110.5" rx="2.4" ry="1.3" fill="#fecdd3" fillOpacity="0.85" />
          <path d="M93.5 111 Q95.5 112.6 97.2 110.6" stroke="#7c2d12" strokeWidth="1.2" strokeLinecap="round" />
        </g>

        {/* Rising translucent water bubbles */}
        <circle
          cx="104"
          cy="78"
          r="4.5"
          className="mp-fish-bubble fill-sky-300/35 stroke-sky-400/60 dark:fill-sky-300/20 dark:stroke-sky-300/50"
          strokeWidth="1.2"
        />
        <circle
          cx="114"
          cy="62"
          r="3"
          className="mp-fish-bubble mp-fish-bubble-delay fill-teal-300/35 stroke-teal-400/60 dark:fill-teal-300/20 dark:stroke-teal-300/50"
          strokeWidth="1.1"
        />
        <circle
          cx="96"
          cy="52"
          r="2.2"
          className="mp-fish-bubble mp-fish-bubble-slow fill-sky-300/30 stroke-sky-400/55 dark:fill-sky-300/20 dark:stroke-sky-300/45"
          strokeWidth="1"
        />

        {/* Twinkling starlight accents */}
        <path
          d="M44 36 L46 42 L52 44 L46 46 L44 52 L42 46 L36 44 L42 42 Z"
          className="fill-amber-400/80 dark:fill-amber-300/80"
        />
        <path
          d="M174 44 L175.4 48.2 L179.6 49.6 L175.4 51 L174 55.2 L172.6 51 L168.4 49.6 L172.6 48.2 Z"
          className="fill-purple-400/75 dark:fill-purple-300/75"
        />
        <circle cx="64" cy="28" r="2" className="fill-sky-400/65 dark:fill-sky-300/60" />
        <circle cx="158" cy="26" r="1.8" className="fill-pink-400/65 dark:fill-pink-300/60" />
      </svg>
    </div>
  );
}

/**
 * Cozy rarity badge combining distinct tint, star rank indicator, and label.
 */
export function RarityStarPill({
  rarity,
  compact = false,
  className,
}: {
  rarity: FishRarity;
  compact?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const starCount = rarity === 'gold' ? 3 : rarity === 'purple' ? 2 : 1;
  const label =
    rarity === 'gold'
      ? t('stats.page.rarity.gold')
      : rarity === 'purple'
        ? t('stats.page.rarity.purple')
        : t('stats.page.rarity.normal');

  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1 rounded-full font-semibold leading-none whitespace-nowrap shrink-0',
        compact ? 'h-5 px-1.5 text-[11px]' : 'h-[22px] px-2 text-xs',
        rarity === 'gold'
          ? 'bg-amber-500/16 text-[#9a5508] ring-1 ring-amber-400/35 dark:bg-amber-400/18 dark:text-amber-200 dark:ring-amber-300/30'
          : rarity === 'purple'
            ? 'bg-purple-500/15 text-[#6b21a8] ring-1 ring-purple-400/30 dark:bg-purple-400/18 dark:text-purple-200 dark:ring-purple-300/30'
            : 'bg-sky-500/12 text-sky-700 ring-1 ring-sky-400/25 dark:bg-sky-400/14 dark:text-sky-200 dark:ring-sky-300/25',
        className,
      )}
    >
      <span className="inline-flex items-center gap-[1px]" aria-hidden="true">
        {Array.from({ length: starCount }).map((_, idx) => (
          <Star key={idx} className="h-2.5 w-2.5 fill-current" strokeWidth={1.6} />
        ))}
      </span>
      <span>{label}</span>
    </span>
  );
}

/** Inline radiant sparkle icon accent. */
export function RadiantSparkleIcon({ className }: { className?: string }) {
  return <Sparkles className={clsx('h-3 w-3 shrink-0', className)} aria-hidden="true" />;
}
