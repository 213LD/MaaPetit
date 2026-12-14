import { useTranslation } from 'react-i18next';
import { useAppStore } from '@/stores/appStore';
import { selectTaskFailure, type FailureSource } from '@/utils/taskFailureFeedback';

export function FailureFeedbackButton({ instanceId, source }: {
  instanceId: string;
  source: FailureSource;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="shrink-0 text-xs font-medium text-accent hover:underline leading-5"
      onClick={() => {
        const failure = selectTaskFailure(useAppStore.getState(), instanceId, source);
        useAppStore.setState({ currentPage: 'settings', settingsTargetSection: { failure } });
      }}
    >
      {t('feedback.reportFailure')}
    </button>
  );
}
