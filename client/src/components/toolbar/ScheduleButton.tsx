import { useTranslation } from 'react-i18next';
import { Clock } from 'lucide-react';
import clsx from 'clsx';
import { Tooltip } from '@/components/ui/Tooltip';
import type { ScheduleExecutionInfo } from '@/stores/types';

interface ScheduleButtonProps {
  enabledCount: number;
  scheduleExecution: ScheduleExecutionInfo | null;
  showPanel: boolean;
  onToggle: () => void;
  desktopHeaderMode?: boolean;
  compactIconOnly?: boolean;
  nextScheduleLabel?: string | null;
}

export function ScheduleButton({
  enabledCount,
  scheduleExecution,
  showPanel,
  onToggle,
  desktopHeaderMode = false,
  compactIconOnly = false,
  nextScheduleLabel = null,
}: ScheduleButtonProps) {
  const { t } = useTranslation();

  // 格式化开始时间
  const formatStartTime = (timestamp: number) => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  };

  const titleText = scheduleExecution
    ? t('schedule.executingPolicy', { name: scheduleExecution.policyName })
    : nextScheduleLabel
      ? `${t('schedule.title')} · ${nextScheduleLabel}`
      : t('schedule.title');

  const compactAriaLabel = [
    titleText,
    enabledCount > 0 && !scheduleExecution ? `(${enabledCount})` : null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="relative">
      <Tooltip content={compactIconOnly ? titleText : undefined}>
        <button
          type="button"
          data-schedule-trigger="true"
          title={compactIconOnly ? undefined : titleText}
          onClick={onToggle}
          aria-expanded={showPanel}
          aria-label={compactIconOnly ? compactAriaLabel : undefined}
          className={clsx(
            desktopHeaderMode
              ? compactIconOnly
                ? clsx(
                    'mp-ghost-icon relative',
                    scheduleExecution && '!bg-success !text-white !border-transparent',
                    !scheduleExecution &&
                      showPanel &&
                      '!border-accent !bg-[var(--mp-accent-soft)] !text-accent',
                  )
                : clsx(
                    'mp-btn mp-btn-sm mp-header-action relative',
                    scheduleExecution && '!bg-success !text-white !border-transparent',
                    !scheduleExecution &&
                      showPanel &&
                      '!border-accent !bg-[var(--mp-accent-soft)] !text-accent',
                  )
              : clsx(
                  'flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm transition-colors relative',
                  scheduleExecution
                    ? 'bg-success text-white'
                    : showPanel
                      ? 'bg-accent text-on-accent'
                      : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                ),
          )}
        >
          <Clock className={clsx('w-3.5 h-3.5 shrink-0', scheduleExecution && 'animate-pulse')} />
          {!compactIconOnly &&
            (desktopHeaderMode ? (
              <span className="tabular-nums mp-header-action-label">
                {nextScheduleLabel || t('schedule.button')}
              </span>
            ) : (
              <span className="hidden sm:inline">{t('schedule.button')}</span>
            ))}
          {/* 启用数量徽章 */}
          {enabledCount > 0 && !showPanel && !scheduleExecution && (
            <span
              aria-hidden={compactIconOnly ? true : undefined}
              className="absolute -top-1.5 -right-1.5 min-w-[16px] h-[16px] px-1 flex items-center justify-center bg-accent text-on-accent text-[10px] font-semibold rounded-full tabular-nums"
            >
              {enabledCount}
            </span>
          )}
        </button>
      </Tooltip>

      {/* 定时执行状态气泡（移动端紧凑图标模式不显示悬浮气泡，避免窄屏裁切） */}
      {!compactIconOnly && scheduleExecution && !showPanel && (
        <div
          className={clsx(
            'absolute left-1/2 -translate-x-1/2 z-30',
            desktopHeaderMode ? 'top-full mt-2' : 'bottom-full mb-2',
            'px-3 py-2 rounded-lg shadow-lg',
            'bg-success text-white text-xs whitespace-nowrap',
            'animate-fade-in',
          )}
        >
          <div className="font-medium">
            {t('schedule.executingPolicy', { name: scheduleExecution.policyName })}
          </div>
          <div className="opacity-80 mt-0.5">
            {t('schedule.startedAt', {
              time: formatStartTime(scheduleExecution.startTime),
            })}
          </div>
          {/* 气泡箭头 */}
          <div
            className={clsx(
              'absolute left-1/2 -translate-x-1/2 border-4 border-transparent',
              desktopHeaderMode ? 'bottom-full border-b-success' : 'top-full border-t-success',
            )}
          />
        </div>
      )}
    </div>
  );
}
