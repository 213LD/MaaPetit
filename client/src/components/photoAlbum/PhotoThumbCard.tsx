import { useEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertCircle, Check, Image as ImageIcon, Maximize2 } from 'lucide-react';
import { formatPhotoDateTime, type PhotoAlbumEntry } from '@/utils/photoAlbum';

export interface PhotoThumbCardProps {
  entry: PhotoAlbumEntry;
  selected: boolean;
  thumbUrl?: string;
  thumbFailed?: boolean;
  onEnsureThumb: (entry: PhotoAlbumEntry) => void;
  onToggleSelect: (entry: PhotoAlbumEntry, shiftKey: boolean) => void;
  onOpenPreview: (entry: PhotoAlbumEntry) => void;
}

function formatShortCardTime(timestampMs: number | null, fallbackId: string): string {
  if (timestampMs === null) return fallbackId;
  const full = formatPhotoDateTime(timestampMs);
  return full ? full.slice(5, 16) : fallbackId;
}

export function PhotoThumbCard({
  entry,
  selected,
  thumbUrl,
  thumbFailed,
  onEnsureThumb,
  onToggleSelect,
  onOpenPreview,
}: PhotoThumbCardProps) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (thumbUrl || thumbFailed) return;
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      onEnsureThumb(entry);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((item) => item.isIntersecting)) {
          onEnsureThumb(entry);
          observer.disconnect();
        }
      },
      { rootMargin: '220px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [entry, thumbUrl, thumbFailed, onEnsureThumb]);

  const fullTime = formatPhotoDateTime(entry.timestampMs);
  const shortTime = formatShortCardTime(entry.timestampMs, entry.id);

  const handleCardClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    onToggleSelect(entry, event.shiftKey);
  };

  return (
    <div
      ref={cardRef}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      onClick={handleCardClick}
      onDoubleClick={() => onOpenPreview(entry)}
      onKeyDown={(event) => {
        if (event.key === ' ') {
          event.preventDefault();
          onToggleSelect(entry, event.shiftKey);
        } else if (event.key === 'Enter') {
          event.preventDefault();
          onOpenPreview(entry);
        }
      }}
      className={clsx(
        'group relative flex flex-col overflow-hidden rounded-[12px] border bg-bg-elevated transition-all cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-accent shadow-[var(--mp-card-shadow)]',
        selected ? 'border-accent ring-2 ring-accent/30' : 'border-border hover:border-border-strong',
      )}
    >
      <div className="relative aspect-[16/10] w-full overflow-hidden bg-bg-panel">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt={fullTime || entry.id}
            loading="lazy"
            draggable={false}
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
          />
        ) : thumbFailed ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-text-muted">
            <AlertCircle className="h-5 w-5 opacity-70" />
            <span className="text-[11px]">{t('photoAlbum.decodeFailedShort')}</span>
          </div>
        ) : (
          <div className="flex h-full w-full items-center justify-center text-text-muted/60 animate-pulse">
            <ImageIcon className="h-6 w-6" />
          </div>
        )}

        <button
          type="button"
          tabIndex={-1}
          aria-label={selected ? t('photoAlbum.deselectPhoto') : t('photoAlbum.selectPhoto')}
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelect(entry, event.shiftKey);
          }}
          className={clsx(
            'absolute left-2 top-2 flex h-6 w-6 items-center justify-center rounded-[7px] border transition-all',
            selected
              ? 'border-accent bg-accent text-on-accent opacity-100 shadow-sm'
              : 'border-white/70 bg-black/45 text-white opacity-0 group-hover:opacity-100',
          )}
        >
          {selected && <Check className="h-3.5 w-3.5" strokeWidth={2.5} />}
        </button>

        <button
          type="button"
          tabIndex={-1}
          aria-label={t('photoAlbum.previewPhoto')}
          title={t('photoAlbum.previewPhoto')}
          onClick={(event) => {
            event.stopPropagation();
            onOpenPreview(entry);
          }}
          className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-[7px] border border-white/30 bg-black/45 text-white opacity-0 transition-opacity hover:bg-black/70 group-hover:opacity-100"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex items-center justify-between gap-1.5 px-2.5 py-2">
        <span
          className="truncate text-[12px] font-medium tabular-nums text-text-primary"
          title={fullTime || entry.id}
        >
          {shortTime}
        </span>
        <span
          className={clsx(
            'shrink-0 rounded-[5px] border px-1.5 py-0.5 text-[10px] font-semibold tracking-wide',
            entry.cacheFile
              ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent'
              : 'border-border bg-bg-panel text-text-muted',
          )}
          title={
            entry.cacheFile ? t('photoAlbum.badgeOriginalHint') : t('photoAlbum.badgeCompressedHint')
          }
        >
          {entry.cacheFile ? t('photoAlbum.badgeOriginal') : t('photoAlbum.badgeCompressed')}
        </span>
      </div>
    </div>
  );
}
