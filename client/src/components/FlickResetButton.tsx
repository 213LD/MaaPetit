import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { command } from '@/services/hostClient';
import { useAppStore } from '@/stores/appStore';
import { ConfirmDialog } from './ConfirmDialog';

export function FlickResetButton({ mode, adaptive, disabled }: {
  mode: 'coastal' | 'pond';
  adaptive: boolean;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const running = useAppStore((state) => state.instances.some((instance) => instance.isRunning));
  const blocked = disabled || running || pending;
  const title = t(adaptive ? 'optionEditor.resetAdaptiveFlick' : 'optionEditor.resetFlick');
  const reset = async () => {
    if (blocked) return;
    setPending(true);
    try {
      const count = await command<number>('reset_flick_calibration', '/fishing/flick-calibration/reset', {
        mode: adaptive ? `adaptive_${mode}` : mode, confirmed: true,
      });
      if (count > 0) toast.success(t('optionEditor.flickResetDone'));
      else toast.info(t('optionEditor.flickResetEmpty'));
    } catch {
      toast.error(t('optionEditor.flickResetFailed'));
    } finally {
      setPending(false);
      setOpen(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="ml-auto inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg border border-border px-2 text-xs text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
        aria-label={title}
        title={running ? t('optionEditor.flickResetBusy') : title}
        disabled={blocked}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
        <span className="hidden sm:inline">{adaptive ? title : t('optionEditor.flickResetShort')}</span>
      </button>
      <ConfirmDialog
        open={open}
        title={title}
        message={running ? t('optionEditor.flickResetBusy') : t(adaptive ? 'optionEditor.adaptiveFlickResetConfirm' : 'optionEditor.flickResetConfirm', {
          mode: t(mode === 'pond' ? 'optionEditor.flickPond' : 'optionEditor.flickCoastal'),
        })}
        confirmText={adaptive ? title : t('optionEditor.flickResetShort')}
        cancelText={t('common.cancel')}
        destructive
        confirmOnEnter={false}
        confirmDisabled={blocked}
        onConfirm={reset}
        onCancel={() => setOpen(false)}
      />
    </>
  );
}
