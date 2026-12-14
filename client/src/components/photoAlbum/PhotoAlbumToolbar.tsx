import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertCircle, Calendar, Check, CheckCircle2, FolderOpen, Loader2, X } from 'lucide-react';
import { formatByteSize, type PhotoExportQuality } from '@/utils/photoAlbum';
import { openExportDirectory, type PhotoAlbumExportResult } from '@/services/photoAlbumService';
import { Segmented } from '@/components/ui/Segmented';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import type { ExportProgressState } from './usePhotoAlbum';

export interface PhotoAlbumToolbarProps {
  visibleCount: number;
  selectedCount: number;
  totalCount: number;
  dateBuckets: readonly [string, number][];
  dateFilter: string;
  onDateFilterChange: (date: string) => void;
  sortOrder: 'newest' | 'oldest';
  onSortOrderChange: (order: 'newest' | 'oldest') => void;
  quality: PhotoExportQuality;
  onQualityChange: (quality: PhotoExportQuality) => void;
  incremental: boolean;
  onToggleIncremental: () => void;
  createUidSubfolder: boolean;
  onToggleUidSubfolder: () => void;
  exportDir: string;
  onPickExportDir: () => void;
  onSelectAll: () => void;
  onInvertSelection: () => void;
  onClearSelection: () => void;
  exporting: boolean;
  exportProgress: ExportProgressState | null;
  onCancelExport: () => void;
  lastExportResult: PhotoAlbumExportResult | null;
  onDismissExportResult: () => void;
}

export function PhotoAlbumToolbar({
  visibleCount,
  selectedCount,
  totalCount,
  dateBuckets,
  dateFilter,
  onDateFilterChange,
  sortOrder,
  onSortOrderChange,
  quality,
  onQualityChange,
  incremental,
  onToggleIncremental,
  createUidSubfolder,
  onToggleUidSubfolder,
  exportDir,
  onPickExportDir,
  onSelectAll,
  onInvertSelection,
  onClearSelection,
  exporting,
  exportProgress,
  onCancelExport,
  lastExportResult,
  onDismissExportResult,
}: PhotoAlbumToolbarProps) {
  const { t } = useTranslation();

  const dateOptions = useMemo(
    () => [
      { value: 'all', label: t('photoAlbum.allDates', { count: totalCount }) },
      ...dateBuckets.map(([dateKey, count]) => ({
        value: dateKey,
        label: `${dateKey} (${count})`,
      })),
    ],
    [dateBuckets, totalCount, t],
  );

  return (
    <>
      <div className="shrink-0 border-b border-border bg-bg-canvas px-4 md:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              className="mp-btn mp-btn-sm mp-btn-ghost !px-2 !text-[12px]"
              onClick={onSelectAll}
              disabled={visibleCount === 0}
            >
              {t('photoAlbum.selectAll')}
            </button>
            <button
              type="button"
              className="mp-btn mp-btn-sm mp-btn-ghost !px-2 !text-[12px]"
              onClick={onInvertSelection}
              disabled={visibleCount === 0}
            >
              {t('photoAlbum.invertSelection')}
            </button>
            {selectedCount > 0 && (
              <button
                type="button"
                className="mp-btn mp-btn-sm mp-btn-ghost !px-2 !text-[12px]"
                onClick={onClearSelection}
              >
                {t('photoAlbum.clearSelection')}
              </button>
            )}
          </div>

          {selectedCount > 0 && (
            <span className="inline-flex items-center rounded-full bg-[var(--mp-accent-soft)] border border-[var(--mp-selected-border)] px-2 h-6 text-[12px] font-semibold text-accent tabular-nums">
              {t('photoAlbum.selectedCount', { count: selectedCount })}
            </span>
          )}

          {dateBuckets.length > 1 && (
            <SelectDropdown
              value={dateFilter}
              options={dateOptions}
              onChange={onDateFilterChange}
              ariaLabel={t('photoAlbum.dateFilterLabel')}
              triggerLeading={<Calendar className="h-3.5 w-3.5 text-text-muted shrink-0" />}
              triggerClassName="!h-8 !text-[12px] !px-2.5"
              minMenuWidth={170}
              align="start"
            />
          )}

          <Segmented
            size="sm"
            ariaLabel={t('photoAlbum.sortLabel')}
            value={sortOrder}
            onChange={onSortOrderChange}
            options={[
              { value: 'newest', label: t('photoAlbum.sortNewest') },
              { value: 'oldest', label: t('photoAlbum.sortOldest') },
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            size="sm"
            ariaLabel={t('photoAlbum.qualityLabel')}
            value={quality}
            onChange={onQualityChange}
            options={[
              {
                value: 'original',
                label: t('photoAlbum.qualityOriginal'),
                title: t('photoAlbum.qualityOriginalHint'),
              },
              {
                value: 'compressed',
                label: t('photoAlbum.qualityCompressed'),
                title: t('photoAlbum.qualityCompressedHint'),
              },
            ]}
          />

          <button
            type="button"
            role="checkbox"
            aria-checked={incremental}
            onClick={onToggleIncremental}
            title={t('photoAlbum.incrementalHint')}
            className={clsx(
              'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[8px] border text-[12px] font-medium transition-colors',
              incremental
                ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent'
                : 'border-border bg-bg-elevated text-text-secondary hover:border-border-strong',
            )}
          >
            <span
              className={clsx(
                'flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border',
                incremental
                  ? 'border-accent bg-accent text-on-accent'
                  : 'border-border-strong bg-bg-canvas',
              )}
            >
              {incremental && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
            </span>
            <span>{t('photoAlbum.incrementalLabel')}</span>
          </button>

          <button
            type="button"
            role="checkbox"
            aria-checked={createUidSubfolder}
            onClick={onToggleUidSubfolder}
            className={clsx(
              'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[8px] border text-[12px] font-medium transition-colors',
              createUidSubfolder
                ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent'
                : 'border-border bg-bg-elevated text-text-secondary hover:border-border-strong',
            )}
          >
            <span
              className={clsx(
                'flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border',
                createUidSubfolder
                  ? 'border-accent bg-accent text-on-accent'
                  : 'border-border-strong bg-bg-canvas',
              )}
            >
              {createUidSubfolder && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
            </span>
            <span>{t('photoAlbum.uidSubfolderLabel')}</span>
          </button>

          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              className="mp-btn mp-btn-sm max-w-[200px]"
              onClick={onPickExportDir}
              title={exportDir || t('photoAlbum.chooseExportDir')}
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-text-muted" />
              <span className="truncate text-[12px]">
                {exportDir
                  ? exportDir.split(/[\\/]/).filter(Boolean).slice(-1)[0] || exportDir
                  : t('photoAlbum.chooseExportDir')}
              </span>
            </button>
            {exportDir && (
              <button
                type="button"
                className="mp-icon-btn"
                onClick={() => void openExportDirectory(exportDir, true)}
                title={t('photoAlbum.openExportDir')}
                aria-label={t('photoAlbum.openExportDir')}
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {exporting && exportProgress && (
        <div className="shrink-0 border-b border-border bg-bg-elevated px-4 md:px-6 py-2.5 flex items-center gap-3">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
          <div className="flex-1 min-w-0 space-y-1">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="font-medium text-text-primary truncate">
                {t('photoAlbum.exportingProgress', {
                  done: exportProgress.done,
                  total: exportProgress.total,
                  file: exportProgress.currentName || '...',
                })}
              </span>
              <span className="tabular-nums text-text-muted shrink-0">
                {Math.round((exportProgress.done / Math.max(1, exportProgress.total)) * 100)}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-panel">
              <div
                className="h-full rounded-full bg-accent transition-all duration-150"
                style={{
                  width: `${Math.min(100, Math.round((exportProgress.done / Math.max(1, exportProgress.total)) * 100))}%`,
                }}
              />
            </div>
          </div>
          <button type="button" className="mp-btn mp-btn-sm" onClick={onCancelExport}>
            {t('common.cancel')}
          </button>
        </div>
      )}

      {!exporting && lastExportResult && (
        <div
          className={clsx(
            'shrink-0 border-b px-4 md:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-[12px]',
            lastExportResult.failed > 0
              ? 'border-warning/35 bg-warning/10 text-text-primary'
              : 'border-success/30 bg-success/10 text-text-primary',
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            {lastExportResult.failed > 0 ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
            )}
            <span className="truncate">
              {t('photoAlbum.exportSummaryBanner', {
                exported: lastExportResult.exported,
                skipped: lastExportResult.skipped,
                failed: lastExportResult.failed,
                size: formatByteSize(lastExportResult.totalBytes),
              })}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className="mp-btn mp-btn-sm !h-7 !text-[12px]"
              onClick={() => void openExportDirectory(lastExportResult.targetDir, false)}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{t('photoAlbum.openExportDir')}</span>
            </button>
            <button
              type="button"
              className="mp-icon-btn !h-7 !w-7"
              onClick={onDismissExportResult}
              aria-label={t('common.close')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
