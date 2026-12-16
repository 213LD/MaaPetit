import { useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, FolderOpen, Copy, Check } from 'lucide-react';
import { DialogFrame } from '@/components/ui/DialogFrame';
import { IntegritySupportNotice } from '@/components/shell/IntegrityNotice';

type ExportStatus = 'exporting' | 'success' | 'error';

interface ExportLogsModalProps {
  show: boolean;
  status: ExportStatus;
  zipPath?: string;
  error?: string;
  onClose: () => void;
  onOpen?: () => void;
}

export function ExportLogsModal({
  show,
  status,
  zipPath,
  error,
  onClose,
  onOpen,
}: ExportLogsModalProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    if (!zipPath) return;
    try {
      await navigator.clipboard.writeText(zipPath);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 复制失败，静默处理
    }
  }, [zipPath]);

  const busy = status === 'exporting';

  const titleNode =
    status === 'success'
      ? t('debug.logsExported')
      : status === 'error'
        ? t('debug.exportLogsFailed')
        : t('debug.exportLogs');

  return (
    <DialogFrame
      open={show}
      onClose={onClose}
      busy={busy}
      width={480}
      title={titleNode}
      closeLabel={t('common.close')}
      footer={
        !busy ? (
          <>
            <button type="button" onClick={onClose} className="mp-btn mp-btn-sm">
              {t('common.close')}
            </button>
            {status === 'success' && onOpen && (
              <button type="button" onClick={onOpen} className="mp-btn mp-btn-sm mp-btn-primary">
                <FolderOpen className="w-3.5 h-3.5" />
                <span>{t('common.open')}</span>
              </button>
            )}
          </>
        ) : undefined
      }
    >
      {status === 'exporting' && (
        <div className="flex items-center gap-3 py-2 text-sm text-text-primary">
          <Loader2 className="w-4 h-4 animate-spin text-accent shrink-0" />
          <span>{t('debug.exportingLogs')}</span>
        </div>
      )}

      {status === 'success' && (
        <div className="space-y-3">
          <IntegritySupportNotice />
          <p className="text-xs leading-5 text-text-secondary">{t('debug.exportLogsHint')}</p>
          {zipPath && (
            <div className="flex items-center justify-between gap-2 rounded-[8px] border border-border bg-bg-panel px-3 py-2">
              <p className="flex-1 min-w-0 font-mono text-xs text-text-primary break-all">
                {zipPath}
              </p>
              <button
                type="button"
                onClick={handleCopy}
                className="mp-btn mp-btn-sm !h-7 !px-2.5 !text-xs shrink-0"
                title={t('logs.copyAll')}
              >
                {copied ? (
                  <Check className="w-3.5 h-3.5 text-success" />
                ) : (
                  <Copy className="w-3.5 h-3.5 text-text-muted" />
                )}
                <span>{copied ? t('aiAssistantSection.copied') : t('aiAssistantSection.copy')}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {status === 'error' && (
        <div className="space-y-2">
          <p className="text-sm text-error">{t('debug.exportLogsFailed')}</p>
          {error && (
            <p className="rounded-[8px] border border-error/25 bg-error/8 px-3 py-2 font-mono text-xs text-text-secondary break-all">
              {error}
            </p>
          )}
        </div>
      )}
    </DialogFrame>
  );
}
