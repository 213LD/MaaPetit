import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import { DialogFrame } from '@/components/ui/DialogFrame';
import type { PreflightIssue } from '@/utils/preflight';

export function PreflightDialog({
  issues,
  onCancel,
  onContinue,
}: {
  issues: PreflightIssue[];
  onCancel: () => void;
  onContinue: () => void;
}) {
  const { t } = useTranslation();

  return (
    <DialogFrame
      open
      onClose={onCancel}
      width={480}
      closeLabel={t('common.close')}
      title={
        <span className="inline-flex items-center gap-2.5">
          <span className="w-7 h-7 rounded-[8px] border border-warning/35 bg-warning/10 text-warning inline-flex items-center justify-center shrink-0">
            <AlertTriangle className="h-4 w-4" />
          </span>
          <span>{t('preflight.title')}</span>
        </span>
      }
      description={t('preflight.dialogDesc')}
      footer={
        <>
          <button type="button" onClick={onCancel} className="mp-btn mp-btn-sm">
            {t('preflight.fixFirst')}
          </button>
          <button type="button" onClick={onContinue} className="mp-btn mp-btn-sm mp-btn-primary">
            {t('preflight.continueRun')}
          </button>
        </>
      }
    >
      <ul className="space-y-3">
        {issues.map((issue, idx) => (
          <li
            key={issue.id}
            className="rounded-[10px] border border-border bg-bg-elevated px-4 py-3 space-y-1.5"
          >
            <p className="text-[13.5px] font-semibold text-text-primary">
              {idx + 1}. {issue.title}
            </p>
            <p className="text-xs leading-5 text-text-secondary">{issue.detail}</p>
            {issue.once && (
              <p className="pt-0.5 text-[11.5px] text-text-muted">{t('preflight.onceHint')}</p>
            )}
          </li>
        ))}
      </ul>
    </DialogFrame>
  );
}
