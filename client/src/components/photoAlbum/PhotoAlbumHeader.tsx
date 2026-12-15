import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  Download,
  Eye,
  EyeOff,
  FolderSearch,
  Loader2,
  RefreshCw,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import { maskUid } from '@/utils/photoAlbum';
import type { PhotoAlbumAccount } from '@/services/photoAlbumService';
import { MobileNavTrigger } from '@/components/shell/MobileNavTrigger';
import { SelectDropdown } from '@/components/ui/SelectDropdown';

export interface PhotoAlbumHeaderProps {
  accounts: readonly PhotoAlbumAccount[];
  activeAccount: PhotoAlbumAccount | null;
  revealUid: boolean;
  onToggleRevealUid: () => void;
  onSelectAccount: (uid: string) => void;
  scanning: boolean;
  hasGameDir: boolean;
  displayGameDir: string;
  onRescan: () => void;
  onPickGameDir: () => void;
  exporting: boolean;
  selectedCount: number;
  visibleCount: number;
  onExport: () => void;
}

export function PhotoAlbumHeader({
  accounts,
  activeAccount,
  revealUid,
  onToggleRevealUid,
  onSelectAccount,
  scanning,
  hasGameDir,
  displayGameDir,
  onRescan,
  onPickGameDir,
  exporting,
  selectedCount,
  visibleCount,
  onExport,
}: PhotoAlbumHeaderProps) {
  const { t } = useTranslation();

  const accountOptions = useMemo(
    () =>
      accounts.map((acc) => ({
        value: acc.uid,
        label: `${revealUid ? acc.uid : maskUid(acc.uid)} (${acc.photoCount})`,
      })),
    [accounts, revealUid],
  );

  const exportCount = selectedCount > 0 ? selectedCount : visibleCount;

  return (
    <header className="mp-page-header">
      <div className="mp-page-header-left overflow-hidden">
        <MobileNavTrigger />
        <h1 className="mp-page-title truncate">{t('photoAlbum.title')}</h1>
        <span
          className="hidden xl:inline-flex items-center gap-1 rounded-full border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] px-2 h-5 text-[11px] font-medium text-accent shrink-0"
          title={t('photoAlbum.readOnlyTooltip')}
        >
          <ShieldCheck className="h-3 w-3 shrink-0" />
          <span>{t('photoAlbum.readOnlyBadge')}</span>
        </span>
        {activeAccount && (
          <span className="hidden lg:inline-flex items-center rounded-full border border-border bg-bg-panel px-2 h-5 text-[11px] font-medium tabular-nums text-text-secondary shrink-0">
            {t('photoAlbum.photoCountPill', { count: activeAccount.photoCount })}
          </span>
        )}
      </div>

      <div className="mp-page-header-right">
        {accounts.length > 0 && (
          <div className="flex items-center gap-1">
            {accounts.length > 1 ? (
              <SelectDropdown
                value={activeAccount?.uid ?? ''}
                options={accountOptions}
                onChange={onSelectAccount}
                ariaLabel={t('photoAlbum.accountSelectLabel')}
                triggerLeading={<UserRound className="h-3.5 w-3.5 text-text-muted shrink-0" />}
                triggerClassName="!h-8 !text-[12px] !px-2.5"
                minMenuWidth={180}
              />
            ) : (
              <span className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[8px] border border-border bg-bg-elevated text-[12px] font-mono text-text-secondary tabular-nums">
                <UserRound className="h-3.5 w-3.5 text-text-muted shrink-0" />
                <span>{revealUid ? activeAccount?.uid : maskUid(activeAccount?.uid ?? '')}</span>
              </span>
            )}
            <button
              type="button"
              className="mp-icon-btn"
              onClick={onToggleRevealUid}
              title={revealUid ? t('photoAlbum.hideUid') : t('photoAlbum.showUid')}
              aria-label={revealUid ? t('photoAlbum.hideUid') : t('photoAlbum.showUid')}
            >
              {revealUid ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </button>
          </div>
        )}

        <button
          type="button"
          className="mp-icon-btn"
          disabled={scanning || !hasGameDir}
          onClick={onRescan}
          title={t('photoAlbum.rescan')}
          aria-label={t('photoAlbum.rescan')}
        >
          <RefreshCw className={clsx('h-3.5 w-3.5', scanning && 'animate-spin')} />
        </button>

        <button
          type="button"
          className="mp-btn mp-btn-sm mp-header-action"
          onClick={onPickGameDir}
          title={displayGameDir || t('photoAlbum.selectGameDir')}
        >
          <FolderSearch className="h-3.5 w-3.5" />
          <span className="mp-header-action-label">{t('photoAlbum.selectGameDir')}</span>
        </button>

        <button
          type="button"
          className="mp-btn mp-btn-sm mp-btn-primary"
          disabled={exporting || !activeAccount || exportCount === 0}
          onClick={onExport}
        >
          {exporting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
          <span>
            {selectedCount > 0
              ? t('photoAlbum.exportSelected', { count: selectedCount })
              : t('photoAlbum.exportAll', { count: visibleCount })}
          </span>
        </button>
      </div>
    </header>
  );
}
