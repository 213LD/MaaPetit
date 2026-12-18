import { useTranslation } from 'react-i18next';
import { ShieldAlert, Loader2, Info } from 'lucide-react';
import { DialogFrame } from '@/components/ui/DialogFrame';

interface PermissionModalProps {
  isOpen: boolean;
  isRestarting: boolean;
  onCancel: () => void;
  onRestart: () => void;
}

export function PermissionModal({
  isOpen,
  isRestarting,
  onCancel,
  onRestart,
}: PermissionModalProps) {
  const { t } = useTranslation();

  return (
    <DialogFrame
      open={isOpen}
      onClose={onCancel}
      busy={isRestarting}
      width={460}
      closeLabel={t('common.close')}
      title={
        <span className="inline-flex items-center gap-2.5">
          <span className="w-7 h-7 rounded-[8px] border border-warning/35 bg-warning/10 text-warning inline-flex items-center justify-center shrink-0">
            <ShieldAlert className="w-4 h-4" />
          </span>
          <span>{t('permission.title')}</span>
        </span>
      }
      description={t('permission.dialogDesc')}
      footer={
        <>
          <button
            type="button"
            onClick={onCancel}
            disabled={isRestarting}
            className="mp-btn mp-btn-sm"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={onRestart}
            disabled={isRestarting}
            className="mp-btn mp-btn-sm mp-btn-primary"
          >
            {isRestarting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{t('permission.restarting')}</span>
              </>
            ) : (
              <span>{t('permission.restart')}</span>
            )}
          </button>
        </>
      }
    >
      <div className="space-y-3.5">
        <p className="text-text-primary text-sm leading-relaxed">{t('permission.message')}</p>
        <div className="flex items-start gap-2 rounded-[8px] border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] px-3 py-2.5 text-xs leading-5 text-text-primary">
          <Info className="w-4 h-4 text-accent shrink-0 mt-0.5" />
          <span>{t('permission.hint')}</span>
        </div>
      </div>
    </DialogFrame>
  );
}
