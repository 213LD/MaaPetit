import { detectPlatform } from '@/utils/paths';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, RefreshCw, Settings, X } from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { applyUpdateAndRestart, checkForUpdateNow, startUpdateDownload } from '@/services/silentUpdater';
import { platformHasInstallableUpdate } from '@/services/updateService';
import { DownloadProgressBar, InstallErrorAlert, useOpenUpdateSettings } from './UpdateInfoCard';
import { ModalPortal } from './ui/Modal';

export function UpdatePanel({
  anchorRef,
  onClose,
}: {
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top?: number; bottom?: number; right: number }>({
    top: 40,
    right: 8,
  });
  const {
    updateInfo,
    downloadStatus,
    downloadProgress,
    downloadError,
    installStatus,
    installError,
    installFallbackDir,
    updateCheckLoading,
    backendOS,
  } = useAppStore(
    useShallow((state) => ({
      updateInfo: state.updateInfo,
      downloadStatus: state.downloadStatus,
      downloadProgress: state.downloadProgress,
      downloadError: state.downloadError,
      installStatus: state.installStatus,
      installError: state.installError,
      installFallbackDir: state.installFallbackDir,
      updateCheckLoading: state.updateCheckLoading,
      backendOS: state.backendOS,
    })),
  );
  const openUpdateSettings = useOpenUpdateSettings();

  useEffect(() => {
    const updatePosition = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      const right = Math.max(8, Math.round(window.innerWidth - rect.right));
      // When anchored to the bottom StatusBar (Chapter 8 B2), open upward above the bar
      if (rect.top > window.innerHeight / 2) {
        setPosition({ bottom: Math.max(8, Math.round(window.innerHeight - rect.top + 8)), right });
      } else {
        setPosition({ top: Math.round(rect.bottom + 6), right });
      }
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);

    const outside = (event: MouseEvent) => {
      if (!panel.current?.contains(event.target as Node) && !anchorRef.current?.contains(event.target as Node)) {
        onClose();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
        anchorRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('resize', updatePosition);
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [anchorRef, onClose]);

  const errorCode = updateInfo?.errorCode;
  const knownErrorCodes = [1001, 7001, 7002, 7003, 7004, 7005, 8001, 8002, 8003, 8004, 1];
  // Linux 无可用安装包时，8001-8004（当前系统/架构没有资源）是平台常态，不是待处理的错误。
  const platformCanInstall = platformHasInstallableUpdate(backendOS || undefined);
  const platformNoPackage = !platformCanInstall && Boolean(errorCode && errorCode >= 8001 && errorCode <= 8004);
  const attentionReason = platformNoPackage
    ? ''
    : errorCode
      ? errorCode < 0
        ? t('mirrorChyan.errors.negative')
        : knownErrorCodes.includes(errorCode)
          ? t(`mirrorChyan.errors.${errorCode}`)
          : t('mirrorChyan.errors.unknown', {
            code: errorCode,
            message: updateInfo?.errorMessage || '',
          })
      : updateInfo?.githubError?.code === 'rate_limited'
        ? t('mirrorChyan.githubRateLimited')
        : updateInfo?.githubError?.code === 'unauthorized'
          ? t('mirrorChyan.githubTokenInvalid')
          : updateInfo?.hasUpdate && !updateInfo.downloadUrl && platformCanInstall
            ? t('mirrorChyan.noDownloadUrl')
            : '';
  const attention = Boolean(attentionReason);
  const hasInstallError = installStatus === 'failed' && Boolean(installError);

  if (!updateInfo?.hasUpdate && !attention && !hasInstallError && downloadStatus !== 'failed') {
    return null;
  }

  const retryDownload = () => {
    useAppStore.getState().resetDownloadState();
    void startUpdateDownload();
  };

  return (
    <ModalPortal>
      <div
        ref={panel}
        role="dialog"
        aria-label={t('mirrorChyan.title')}
        className="mxu-overlay-surface fixed z-[145] w-80 max-w-[calc(100vw-16px)] rounded-xl border border-border bg-bg-secondary text-text-primary shadow-xl overflow-hidden"
        style={position}
      >
        <header className="px-4 py-3 flex items-center justify-between border-b border-border">
          <span className="text-sm font-medium">
            {attention ? t('silentUpdate.attention') : updateInfo?.versionName || t('mirrorChyan.title')}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="rounded-md p-1 hover:bg-bg-hover"
          >
            <X className="w-4 h-4" />
          </button>
        </header>
        <div className="p-4 space-y-3">
          {attention && (
            <div role="alert" className="space-y-3 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
              <p className="break-words">{attentionReason}</p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={updateCheckLoading || installStatus === 'installing'}
                  onClick={() => void checkForUpdateNow()}
                  className="flex items-center gap-1.5 rounded-md bg-bg-tertiary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover disabled:opacity-50"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {t('silentUpdate.recheck')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    openUpdateSettings();
                    onClose();
                  }}
                  className="flex items-center gap-1.5 rounded-md bg-bg-tertiary px-2.5 py-1.5 text-xs text-text-secondary hover:bg-bg-hover"
                >
                  <Settings className="h-3.5 w-3.5" />
                  {t('silentUpdate.settings')}
                </button>
              </div>
            </div>
          )}

          {updateInfo?.hasUpdate && (
            <div className="flex items-center gap-2 text-sm">
              {attention && <AlertTriangle className="h-4 w-4 shrink-0 text-warning" />}
              <span>{t('mirrorChyan.newVersion')}</span>
              <span className="font-mono font-semibold text-accent">{updateInfo.versionName}</span>
            </div>
          )}

          {hasInstallError && (detectPlatform(backendOS || undefined) === 'macos' ?
            <div role="alert" className="text-xs text-error break-all">{installError}</div> :
            <InstallErrorAlert
              error={installError!}
              fallbackDir={installFallbackDir}
              onRedownload={retryDownload}
            />
          )}

          {updateInfo?.releaseNote && (
            <p className="max-h-28 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-text-secondary">
              {updateInfo.releaseNote}
            </p>
          )}

          {updateInfo?.downloadUrl && downloadStatus !== 'idle' && installStatus !== 'failed' && (
            <DownloadProgressBar
              downloadStatus={downloadStatus}
              downloadProgress={downloadProgress}
              downloadError={downloadError}
              fileSize={updateInfo.fileSize}
              downloadSource={updateInfo.downloadSource}
              onInstallClick={() => {
                onClose();
                void applyUpdateAndRestart();
              }}
              onRetryClick={retryDownload}
              onSlowDownloadHintClick={() => {
                openUpdateSettings();
                onClose();
              }}
            />
          )}

          {!attention && (
            <button
              type="button"
              onClick={() => {
                openUpdateSettings();
                onClose();
              }}
              className="block text-xs text-accent hover:underline"
            >
              {t('silentUpdate.settings')}
            </button>
          )}
        </div>
      </div>
    </ModalPortal>
  );
}
