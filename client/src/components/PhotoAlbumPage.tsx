import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  FolderSearch,
  Image as ImageIcon,
  Images,
  Loader2,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { MobileNavTrigger } from '@/components/shell/MobileNavTrigger';
import { usePhotoAlbum } from './photoAlbum/usePhotoAlbum';
import { PhotoAlbumHeader } from './photoAlbum/PhotoAlbumHeader';
import { PhotoAlbumToolbar } from './photoAlbum/PhotoAlbumToolbar';
import { PhotoThumbCard } from './photoAlbum/PhotoThumbCard';
import { PhotoLightboxModal } from './photoAlbum/PhotoLightboxModal';

export interface PhotoAlbumPageProps {
  open: boolean;
}

export function PhotoAlbumPage({ open }: PhotoAlbumPageProps) {
  const { t } = useTranslation();
  const album = usePhotoAlbum(open);

  if (!open) return null;

  if (!album.tauriRuntime) {
    return (
      <section className="flex-1 min-h-0 flex flex-col bg-bg-canvas text-text-primary overflow-hidden">
        <header className="mp-page-header">
          <div className="mp-page-header-left">
            <MobileNavTrigger />
            <h1 className="mp-page-title">{t('photoAlbum.title')}</h1>
          </div>
        </header>
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md rounded-xl border border-border bg-bg-elevated p-6 text-center shadow-[var(--mp-card-shadow)] space-y-2">
            <div className="mp-medallion mp-medallion-lg mx-auto text-accent">
              <Images className="h-5 w-5" />
            </div>
            <h2 className="text-[15px] font-semibold text-text-primary">
              {t('photoAlbum.desktopOnlyTitle')}
            </h2>
            <p className="text-[13px] text-text-secondary leading-relaxed">
              {t('photoAlbum.desktopOnlyDesc')}
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      className="flex-1 min-h-0 flex flex-col bg-bg-canvas text-text-primary overflow-hidden"
      aria-label={t('photoAlbum.title')}
      data-testid="photo-album-page"
    >
      <PhotoAlbumHeader
        accounts={album.accounts}
        activeAccount={album.activeAccount}
        revealUid={album.revealUid}
        onToggleRevealUid={() => album.setRevealUid((prev) => !prev)}
        onSelectAccount={album.handleSelectAccount}
        scanning={album.scanning}
        hasGameDir={Boolean(album.gameDir)}
        displayGameDir={album.displayGameDir}
        onRescan={() => void album.runScan(album.gameDir, album.sortOrder)}
        onPickGameDir={() => void album.handlePickGameDir()}
        exporting={album.exporting}
        selectedCount={album.selectedEntries.length}
        visibleCount={album.visibleEntries.length}
        onExport={() => void album.executeExport(album.exportTargets)}
      />

      {album.activeAccount && (
        <PhotoAlbumToolbar
          visibleCount={album.visibleEntries.length}
          selectedCount={album.selectedEntries.length}
          totalCount={album.sortedEntries.length}
          dateBuckets={album.dateBuckets}
          dateFilter={album.dateFilter}
          onDateFilterChange={(val) => {
            album.setDateFilter(val);
            album.handleClearSelection();
          }}
          sortOrder={album.sortOrder}
          onSortOrderChange={album.setSortOrder}
          quality={album.quality}
          onQualityChange={album.handleQualityChange}
          incremental={album.incremental}
          onToggleIncremental={album.handleToggleIncremental}
          createUidSubfolder={album.createUidSubfolder}
          onToggleUidSubfolder={album.handleToggleUidSubfolder}
          exportDir={album.exportDir}
          onPickExportDir={() => void album.handlePickExportDir()}
          onSelectAll={album.handleSelectAllVisible}
          onInvertSelection={album.handleInvertSelection}
          onClearSelection={album.handleClearSelection}
          exporting={album.exporting}
          exportProgress={album.exportProgress}
          onCancelExport={album.cancelExport}
          lastExportResult={album.lastExportResult}
          onDismissExportResult={() => album.setLastExportResult(null)}
        />
      )}

      <div className="flex-1 min-h-0 overflow-y-auto px-4 md:px-6 py-4 md:py-5">
        {album.scanning || album.detecting ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2.5 text-text-secondary">
            <Loader2 className="h-6 w-6 animate-spin text-accent" />
            <span className="text-[13px]">
              {album.detecting ? t('photoAlbum.detectingGameDir') : t('photoAlbum.scanningAlbum')}
            </span>
          </div>
        ) : !album.activeAccount ? (
          <div className="mx-auto my-8 max-w-lg rounded-[14px] border border-border bg-bg-elevated p-6 md:p-8 shadow-[var(--mp-card-shadow)] space-y-5">
            <div className="flex items-start gap-3.5">
              <div className="mp-medallion mp-medallion-lg text-accent shrink-0">
                <Images className="h-5 w-5" />
              </div>
              <div className="space-y-1 min-w-0">
                <h2 className="text-[16px] font-semibold text-text-primary">
                  {t('photoAlbum.emptySetupTitle')}
                </h2>
                <p className="text-[13px] text-text-secondary leading-relaxed">
                  {t('photoAlbum.emptySetupDesc')}
                </p>
              </div>
            </div>

            {album.scanError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[10px] border border-warning/35 bg-warning/10 px-3 py-2.5 text-[12px] text-text-primary"
              >
                <AlertCircle className="h-4 w-4 shrink-0 text-warning mt-0.5" />
                <span>{album.scanError}</span>
              </div>
            )}

            <div className="rounded-[10px] border border-border bg-bg-canvas px-3.5 py-3 space-y-1.5 text-[12px] text-text-secondary">
              <div className="flex items-center gap-1.5 font-medium text-text-primary">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" />
                <span>{t('photoAlbum.safetyNoteTitle')}</span>
              </div>
              <p className="leading-relaxed">{t('photoAlbum.safetyNoteBody')}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                className="mp-btn mp-btn-primary"
                onClick={() => void album.handlePickGameDir()}
              >
                <FolderSearch className="h-4 w-4" />
                <span>{t('photoAlbum.selectGameDir')}</span>
              </button>
              <button
                type="button"
                className="mp-btn"
                onClick={() => void album.handleAutoDetectGameDir()}
              >
                <Sparkles className="h-4 w-4 text-accent" />
                <span>{t('photoAlbum.autoDetectGameDir')}</span>
              </button>
            </div>
          </div>
        ) : album.visibleEntries.length === 0 ? (
          <div className="mx-auto my-12 max-w-md rounded-[14px] border border-border bg-bg-elevated p-6 text-center shadow-[var(--mp-card-shadow)] space-y-2">
            <div className="mp-medallion mp-medallion-lg mx-auto text-text-muted">
              <ImageIcon className="h-5 w-5" />
            </div>
            <h2 className="text-[15px] font-semibold text-text-primary">
              {t('photoAlbum.noPhotosTitle')}
            </h2>
            <p className="text-[13px] text-text-secondary">{t('photoAlbum.noPhotosDesc')}</p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-text-muted">
              <span className="truncate" title={album.displayGameDir}>
                {t('photoAlbum.sourcePathHint', { path: album.displayGameDir })}
              </span>
              <span className="shrink-0">{t('photoAlbum.selectionGestureHint')}</span>
            </div>

            <div
              role="listbox"
              aria-multiselectable="true"
              aria-label={t('photoAlbum.galleryLabel')}
              className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
            >
              {album.visibleEntries.map((entry) => {
                const cacheKey = `${album.activeAccount!.uid}:${entry.id}`;
                return (
                  <PhotoThumbCard
                    key={cacheKey}
                    entry={entry}
                    selected={album.selectedIds.has(entry.id)}
                    thumbUrl={album.thumbMap[cacheKey]}
                    thumbFailed={album.thumbFailedMap[cacheKey]}
                    onEnsureThumb={album.handleEnsureThumb}
                    onToggleSelect={album.handleToggleSelect}
                    onOpenPreview={album.openPreview}
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>

      <PhotoLightboxModal
        open={open}
        entry={album.previewEntry}
        index={album.previewIndex}
        total={album.visibleEntries.length}
        selected={album.previewEntry ? album.selectedIds.has(album.previewEntry.id) : false}
        previewQuality={album.previewQuality}
        onPreviewQualityChange={album.setPreviewQuality}
        previewBlob={album.previewBlob}
        previewLoading={album.previewLoading}
        exporting={album.exporting}
        onToggleSelect={(entry) => album.handleToggleSelect(entry, false)}
        onExportSingle={(entry) => void album.executeExport([entry])}
        onStep={album.stepPreview}
        onClose={album.closePreview}
      />
    </section>
  );
}
