import { useTranslation } from 'react-i18next';
import { SwitchButton } from '@/components/FormControls';

type Props = {
  channel: string;
  value: boolean;
  disabled?: boolean;
  onChange: (enabled: boolean) => void;
};

export function ChannelAutomatic({ channel, ...props }: Props) {
  const { t } = useTranslation();
  const label = t('notification.channelAutomatic', '自动发送');
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs text-text-secondary">{label}</span>
      <SwitchButton ariaLabel={`${channel} · ${label}`} {...props} />
    </div>
  );
}
