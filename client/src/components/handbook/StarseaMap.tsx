import { useId } from 'react';
import clsx from 'clsx';
import type { Islet, StarMap } from '@/utils/handbookStarsea';
import { getStarseaPinSrc, STARSEA_OPTION_B_REGIONS } from './starseaMapAssets';

interface Props {
  map: StarMap;
  regionId?: string;
  name: string;
  stationLabel: string;
  islets: readonly Islet[];
  selected: string | null;
  visited: ReadonlySet<string>;
  highlighted: ReadonlySet<string>;
  getName: (islet: Islet) => string;
  getRegion?: (id: string) => string;
  onSelect: (id: string) => void;
  onGate?: (id: string) => void;
}

const STARS = Array.from({ length: 92 }, (_, index) => ({
  x: ((index * 173 + 13) % 487) / 487,
  y: ((index * 107 + 43) % 503) / 503,
  radius: index % 11 === 0 ? 1.4 : 0.65,
}));

const activities: Record<string, string> = {
  ore: 'M-7 4L-2-6H5L8 1 3 7Z',
  shore: 'M-8 5Q0-12 8 5Q0 10-8 5Z',
  riverFish: 'M-8 0Q0-9 6 0Q0 9-8 0ZM6 0L10-4V4Z',
  seaFish: 'M-8 0Q0-9 6 0Q0 9-8 0ZM6 0L10-4V4Z',
  fish: 'M-8 0Q0-9 6 0Q0 9-8 0ZM6 0L10-4V4Z',
  insect: 'M0-7V7M0 0Q-12-10-9 0Q-6 10 0 1Q6 10 9 0Q12-10 0 0Z',
  crop: 'M0 8V-3Q-8-8-9-2Q-5 3 0 4Q9 1 8-6Q3-7 0-3',
  specialty: 'M0-8L5 0 0 8-5 0Z',
  play: 'M0-8L2-2 8-2 3 2 5 8 0 4-5 8-3 2-8-2-2-2Z',
};

export function StarseaMap({
  map,
  regionId,
  name,
  stationLabel,
  islets,
  selected,
  visited,
  highlighted,
  getName,
  onSelect,
}: Props) {
  const gradient = useId();
  const optionB = regionId ? STARSEA_OPTION_B_REGIONS[regionId] : undefined;

  // Option B: Locally bundled Gameta-gg WebP base map + 9 official WebP pins inside one aspect-locked stage box
  if (optionB) {
    const [ratioW, ratioH] = optionB.aspectRatio;
    return (
      <div
        role="group"
        aria-label={name}
        className="relative flex flex-1 min-h-[260px] md:min-h-[380px] w-full items-center justify-center overflow-hidden rounded-[12px] border border-[#23375a] bg-[radial-gradient(ellipse_at_50%_45%,#1a2e55_0%,#0d1930_75%,#091224_100%)] p-2 md:p-4 select-none [container-type:size]"
      >
        {/* Single aspect-locked box shared by WebP base image + % pins so drawer open/close never shifts alignment */}
        <div
          className="relative max-w-full"
          style={{
            width: `min(100cqw, calc(min(100cqh, 560px) * ${ratioW} / ${ratioH}))`,
            aspectRatio: `${ratioW} / ${ratioH}`,
          }}
        >
          <img
            src={optionB.mapSrc}
            alt={name}
            draggable={false}
            className="block h-full w-full object-fill pointer-events-none select-none"
          />

          {/* Station text marker */}
          <div
            style={{ left: `${optionB.station.xPct}%`, top: `${optionB.station.yPct}%` }}
            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border border-[#829bd3]/55 bg-[#152442]/80 px-2 py-0.5 text-xs font-medium text-[#e7edff] whitespace-nowrap"
          >
            {stationLabel}
          </div>

          {/* 12 official WebP pins for visible islets */}
          {islets.map((islet) => {
            const coord = optionB.points[islet.id];
            if (!coord) return null;
            const active = selected === islet.id;
            const lit = highlighted.has(islet.id);
            const isVisited = visited.has(islet.id);
            const isletName = getName(islet);
            return (
              <button
                key={islet.id}
                type="button"
                aria-label={isletName}
                aria-pressed={active}
                onClick={() => onSelect(islet.id)}
                style={{ left: `${coord.xPct}%`, top: `${coord.yPct}%` }}
                className={clsx(
                  'group absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center gap-0.5 cursor-pointer outline-none transition-transform focus-visible:scale-110',
                  active ? 'z-20 scale-110' : lit ? 'z-15 scale-105' : 'z-10 hover:z-15 hover:scale-105',
                )}
              >
                <span
                  className={clsx(
                    'relative grid h-9 w-9 place-items-center rounded-full border transition-all',
                    active
                      ? 'border-[#ffe0a1] bg-[#584621]/90 ring-2 ring-[#ffe0a1]/70 shadow-lg'
                      : lit
                        ? 'border-[#8af5cd] bg-[#163b3b]/90 ring-2 ring-[#8af5cd]/75 motion-safe:animate-pulse'
                        : 'border-[#98b7e5]/70 bg-[#1a2e52]/85 group-hover:border-white',
                  )}
                >
                  <img
                    src={getStarseaPinSrc(islet.type)}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    className="h-6 w-6 object-contain pointer-events-none"
                  />
                  {isVisited && (
                    <span
                      aria-hidden="true"
                      className="absolute -right-1 -top-1 grid h-4 w-4 place-items-center rounded-full bg-[#152847] border border-[#ffe0a1]/80 text-xs font-bold text-[#ffe0a1] leading-none"
                    >
                      ✓
                    </span>
                  )}
                </span>
                <span
                  className={clsx(
                    'rounded-full px-1.5 py-0.5 text-xs font-medium leading-none whitespace-nowrap shadow-xs',
                    active
                      ? 'bg-[#ffe0a1] text-[#1a1408] font-semibold'
                      : lit
                        ? 'bg-[#8af5cd] text-[#0b2520] font-semibold'
                        : 'bg-[#0b152a]/85 text-[#f0f5ff] border border-[#3a5585]/50',
                  )}
                >
                  {isletName}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  // Fallback SVG star map (used when regionId is omitted or in non-Option-B test harnesses)
  const [left, top, width, height] = map.crop;
  const [stationX, stationY] = map.station;
  return (
    <svg
      viewBox={map.crop.join(' ')}
      role="group"
      aria-label={name}
      className="mx-auto block max-h-[55vh] w-full rounded-xl border border-border bg-[#0b142b]"
    >
      <defs>
        <radialGradient id={gradient}>
          <stop stopColor="#4d79bc" stopOpacity=".36" />
          <stop offset="1" stopColor="#243c75" stopOpacity=".05" />
        </radialGradient>
      </defs>
      <ellipse
        cx={left + width / 2}
        cy={top + height / 2}
        rx={width * 0.39}
        ry={height * 0.39}
        fill={`url(#${gradient})`}
        stroke="#8ea9d2"
        strokeOpacity=".45"
        strokeDasharray="2 6"
      />
      {STARS.map(({ x, y, radius }, index) => (
        <circle
          key={index}
          cx={left + x * width}
          cy={top + y * height}
          r={radius}
          fill="#dde9ff"
          opacity={index % 4 === 0 ? '.9' : '.45'}
        />
      ))}
      <circle cx={stationX} cy={stationY} r={18} fill="#273a64" stroke="#829bd3" />
      <path
        transform={`translate(${stationX} ${stationY})`}
        fill="#f9e5a8"
        d="M4 -8A9 9 0 1 0 7 6C0 9-6 1-2-6Z"
      />
      <text x={stationX} y={stationY + 32} textAnchor="middle" fill="#e7edff" fontSize={11}>
        {stationLabel}
      </text>
      {islets.map((islet) => {
        const point = map.points[islet.id];
        if (!point) return null;
        const active = selected === islet.id;
        const lit = highlighted.has(islet.id);
        return (
          <g
            key={islet.id}
            transform={`translate(${point.join(' ')})`}
            role="button"
            tabIndex={0}
            aria-label={getName(islet)}
            aria-pressed={active}
            className="cursor-pointer outline-none focus-visible:[&>circle:first-of-type]:stroke-white"
            onClick={() => onSelect(islet.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(islet.id);
              }
            }}
          >
            <circle
              r={18}
              fill={active ? '#584621' : '#20365b'}
              stroke={active ? '#ffe0a1' : '#98b7e5'}
              strokeWidth={active ? 2.5 : 1}
            />
            {lit && (
              <circle
                r={23}
                fill="none"
                stroke="#8af5cd"
                strokeWidth={2}
                className="motion-safe:animate-pulse"
              />
            )}
            <path
              d={activities[islet.type] ?? activities.specialty}
              fill="none"
              stroke="#eff5ff"
              strokeWidth={1.5}
            />
            {visited.has(islet.id) && (
              <text x={13} y={-11} fill="#ffe0a1" fontSize={12}>
                ✓
              </text>
            )}
            <text
              y={33}
              textAnchor="middle"
              fill="white"
              stroke="#0b142b"
              strokeWidth="3"
              paintOrder="stroke"
              fontSize={11}
            >
              {getName(islet)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
