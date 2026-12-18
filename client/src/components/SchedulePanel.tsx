import { useState, useCallback, useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Clock,
  Plus,
  X,
  ChevronDown,
  ChevronRight,
  Trash2,
  ToggleLeft,
  ToggleRight,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import type { SchedulePolicy } from '@/types/interface';
import clsx from 'clsx';
import { ConfirmDialog } from './ConfirmDialog';
import { DialogFrame } from './ui/DialogFrame';
import { ModalPortal } from './ui/Modal';
import { SwitchButton } from './FormControls';
import { useIsMobile } from '@/hooks/useIsMobile';
import { MobileSheet } from './shell/MobileSheet';

const generateId = () => Math.random().toString(36).substring(2, 9);
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function formatPolicyWeekdays(
  weekdays: number[],
  weekdayLabels: string[],
  t: (k: string) => string,
  language: string,
): string {
  if (weekdays.length === 0) return t('schedule.noWeekdays');
  if (weekdays.length === 7) return t('schedule.everyday');
  if (weekdays.length === 5 && [1, 2, 3, 4, 5].every((d) => weekdays.includes(d))) {
    return t('schedule.weekdaysMonToFri');
  }
  const sep = language.toLowerCase().startsWith('zh') ? '、' : ', ';
  return weekdays.map((d) => weekdayLabels[d]).join(sep);
}

function formatPolicyTimes(times: string[], t: (k: string) => string): string {
  if (times.length === 0) return t('schedule.noTimes');
  if (times.length <= 3) return times.join(', ');
  return `${times.length} ${t('schedule.timesSelected')}`;
}

/** Artideck 02d lightweight desktop quick-toggle popover for ScheduleButton */
export function ScheduleQuickPopover({
  instanceId,
  anchorRef,
  onClose,
  onEditPolicy,
  onAddPolicy,
}: {
  instanceId: string;
  anchorRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onEditPolicy: (policyId: string) => void;
  onAddPolicy: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const { instances, updateInstance } = useAppStore();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({ top: 56, right: 16 });

  const instance = instances.find((i) => i.id === instanceId);
  const policies = instance?.schedulePolicies || [];
  const anyEnabled = policies.some((p) => p.enabled);
  const weekdayLabels = t('schedule.weekdays', { returnObjects: true }) as string[];

  useEffect(() => {
    if (isMobile) return;
    const updatePosition = () => {
      const rect = anchorRef?.current?.getBoundingClientRect();
      if (!rect) return;
      const right = Math.max(12, Math.round(window.innerWidth - rect.right));
      setPositionStyle({ top: Math.round(rect.bottom + 8), right });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [anchorRef, isMobile]);

  useEffect(() => {
    if (isMobile) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && popoverRef.current?.contains(target)) return;
      if (target?.closest?.('[data-schedule-trigger="true"]')) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose, isMobile]);

  const handleToggleAll = (nextEnabled: boolean) => {
    if (policies.length === 0) return;
    updateInstance(instanceId, {
      schedulePolicies: policies.map((p) => ({ ...p, enabled: nextEnabled })),
    });
  };

  const handleTogglePolicy = (policyId: string, nextEnabled: boolean) => {
    updateInstance(instanceId, {
      schedulePolicies: policies.map((p) =>
        p.id === policyId ? { ...p, enabled: nextEnabled } : p,
      ),
    });
  };

  const policiesList = (
    <div className={clsx(isMobile ? 'overflow-y-auto divide-y divide-border' : 'max-h-[260px] overflow-y-auto divide-y divide-border')}>
      {policies.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-text-muted">
          {t('schedule.noPolicies')}
        </div>
      ) : (
        policies.map((policy) => (
          <div
            key={policy.id}
            className="flex items-center justify-between gap-2 px-2 py-1.5 hover:bg-bg-hover/70 transition-colors"
          >
            <button
              type="button"
              onClick={() => onEditPolicy(policy.id)}
              className="min-w-0 flex-1 text-left px-2 py-1.5 rounded-[6px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <div className="text-[13.5px] font-medium text-text-primary truncate">
                {policy.name}
              </div>
              <div className="text-[12px] text-text-muted truncate mt-0.5 tabular-nums">
                {formatPolicyWeekdays(policy.weekdays, weekdayLabels, t, i18n.language)} ·{' '}
                {formatPolicyTimes(policy.times, t)}
              </div>
            </button>
            <div className="shrink-0 pr-2">
              <SwitchButton
                value={policy.enabled}
                ariaLabel={policy.name}
                onChange={(v) => handleTogglePolicy(policy.id, v)}
              />
            </div>
          </div>
        ))
      )}
    </div>
  );

  const footerBar = (
    <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t border-border bg-bg-panel/40">
      <button
        type="button"
        onClick={onAddPolicy}
        className="inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:text-accent-hover transition-colors"
      >
        <Plus className="w-3.5 h-3.5" />
        <span>{t('schedule.addPolicyBtn')}</span>
      </button>
      <span className="text-xs text-text-muted">{t('schedule.clickPolicyHint')}</span>
    </div>
  );

  if (isMobile) {
    return (
      <MobileSheet
        open
        onClose={onClose}
        title={t('schedule.title')}
        headerRight={
          <SwitchButton
            value={anyEnabled}
            ariaLabel={t('schedule.title')}
            disabled={policies.length === 0}
            onChange={handleToggleAll}
          />
        }
        maxHeight="75dvh"
      >
        {policiesList}
        {footerBar}
      </MobileSheet>
    );
  }

  return (
    <ModalPortal>
      <div
        ref={popoverRef}
        role="dialog"
        aria-label={t('schedule.title')}
        style={positionStyle}
        className="mxu-overlay-surface fixed z-[145] w-[320px] max-w-[calc(100vw-24px)] rounded-[12px] border border-border-strong bg-bg-elevated shadow-[var(--mp-shadow-popover)] overflow-hidden"
      >
      {/* Master header toggle */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border">
        <span className="text-[14px] font-semibold text-text-primary">{t('schedule.title')}</span>
        <SwitchButton
          value={anyEnabled}
          ariaLabel={t('schedule.title')}
          disabled={policies.length === 0}
          onChange={handleToggleAll}
        />
      </div>

      {/* Policies list */}
      {policiesList}

      {/* Bottom add policy footer */}
      {footerBar}
      </div>
    </ModalPortal>
  );
}

interface SchedulePanelProps {
  instanceId: string;
  onClose: () => void;
  /** When set (desktop 02e flow), opens Artideck hairline single-policy editor modal. */
  editingPolicyId?: string | 'new' | null;
}

/** Artideck 02e single-policy hairline edit modal */
function SinglePolicyEditorModal({
  instanceId,
  editingPolicyId,
  onClose,
}: {
  instanceId: string;
  editingPolicyId: string | 'new';
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { instances, updateInstance, confirmBeforeDelete } = useAppStore();
  const instance = instances.find((i) => i.id === instanceId);
  const policies = instance?.schedulePolicies || [];
  const existing =
    editingPolicyId === 'new' ? null : policies.find((p) => p.id === editingPolicyId) ?? null;

  const [enabled, setEnabled] = useState(existing ? existing.enabled : true);
  const [name, setName] = useState(
    existing ? existing.name : `${t('schedule.defaultPolicyName')} ${policies.length + 1}`,
  );
  const [weekdays, setWeekdays] = useState<number[]>(
    existing ? [...existing.weekdays] : [1, 2, 3, 4, 5],
  );
  const [times, setTimes] = useState<string[]>(existing ? [...existing.times] : ['06:15']);
  const [addingTime, setAddingTime] = useState(false);
  const [timeDraft, setTimeDraft] = useState('08:00');
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const weekdayLabels = t('schedule.weekdays', { returnObjects: true }) as string[];
  const shortWeekdayLabels = [
    t('schedule.shortWeekday0'),
    t('schedule.shortWeekday1'),
    t('schedule.shortWeekday2'),
    t('schedule.shortWeekday3'),
    t('schedule.shortWeekday4'),
    t('schedule.shortWeekday5'),
    t('schedule.shortWeekday6'),
  ];
  const tzOffset = -new Date().getTimezoneOffset() / 60;
  const tzLabel = `UTC${tzOffset >= 0 ? '+' : ''}${tzOffset}`;

  const toggleWeekday = (day: number) => {
    setWeekdays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b),
    );
  };

  const toggleEveryday = () => {
    setWeekdays((prev) => (prev.length === 7 ? [] : [0, 1, 2, 3, 4, 5, 6]));
  };

  const commitAddTime = () => {
    if (!TIME_PATTERN.test(timeDraft)) return;
    if (!times.includes(timeDraft)) {
      setTimes((prev) => [...prev, timeDraft].sort((a, b) => a.localeCompare(b)));
    }
    setAddingTime(false);
  };

  const removeTime = (value: string) => {
    setTimes((prev) => prev.filter((x) => x !== value));
  };

  const handleSave = () => {
    const cleanName = name.trim() || t('schedule.defaultPolicyName');
    const nextPolicy: SchedulePolicy = {
      id: existing ? existing.id : generateId(),
      name: cleanName,
      enabled,
      weekdays,
      times,
    };
    const nextList = existing
      ? policies.map((p) => (p.id === existing.id ? nextPolicy : p))
      : [...policies, nextPolicy];
    updateInstance(instanceId, { schedulePolicies: nextList });
    onClose();
  };

  const performDelete = () => {
    if (!existing) {
      onClose();
      return;
    }
    updateInstance(instanceId, {
      schedulePolicies: policies.filter((p) => p.id !== existing.id),
    });
    onClose();
  };

  return (
    <>
      <DialogFrame
        open
        onClose={onClose}
        width={540}
        closeLabel={t('common.close')}
        title={existing ? t('schedule.editPolicyTitle') : t('schedule.addPolicyTitle')}
        description={t('schedule.dialogDesc', { name: instance?.name || '' })}
        footer={
          <>
            {existing && (
              <button
                type="button"
                onClick={() => {
                  if (confirmBeforeDelete) setShowDeleteConfirm(true);
                  else performDelete();
                }}
                className="mp-btn mp-btn-sm mp-btn-ghost !text-error mr-auto"
              >
                {t('schedule.deletePolicyBtn')}
              </button>
            )}
            <button type="button" onClick={onClose} className="mp-btn mp-btn-sm">
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="mp-btn mp-btn-sm mp-btn-primary"
            >
              {t('schedule.savePolicyBtn')}
            </button>
          </>
        }
      >
        <div>
          {/* 启用策略 */}
          <div className="mp-s-row">
            <div className="mp-s-label">{t('schedule.enablePolicy')}</div>
            <div className="mp-s-ctrl">
              <SwitchButton value={enabled} onChange={setEnabled} />
            </div>
          </div>

          {/* 策略名称 */}
          <div className="mp-s-row">
            <label htmlFor="schedule-policy-name" className="mp-s-label">
              {t('schedule.policyName')}
            </label>
            <div className="mp-s-ctrl">
              <input
                id="schedule-policy-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mp-input !h-9 w-64"
              />
            </div>
          </div>

          {/* 重复日期 */}
          <div className="mp-s-row">
            <div className="mp-s-label">{t('schedule.repeatDays')}</div>
            <div className="mp-s-ctrl flex-wrap gap-1.5">
              <button
                type="button"
                onClick={toggleEveryday}
                className={clsx(
                  'h-8 px-2.5 rounded-[7px] border text-xs font-medium transition-colors',
                  weekdays.length === 7
                    ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold'
                    : 'border-border-strong bg-bg-elevated text-text-secondary hover:border-accent',
                )}
              >
                {t('schedule.everyday')}
              </button>
              {[1, 2, 3, 4, 5, 6, 0].map((day) => {
                const active = weekdays.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    onClick={() => toggleWeekday(day)}
                    title={weekdayLabels[day]}
                    className={clsx(
                      'w-8 h-8 rounded-[7px] border text-xs font-medium transition-colors inline-flex items-center justify-center',
                      active
                        ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-semibold'
                        : 'border-border-strong bg-bg-elevated text-text-secondary hover:border-accent',
                    )}
                  >
                    {shortWeekdayLabels[day] ?? weekdayLabels[day]}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 开始时间 */}
          <div className="mp-s-row">
            <div className="min-w-0">
              <div className="mp-s-label">{t('schedule.startTime')}</div>
              <p className="mp-s-desc">{t('schedule.multiTimesHint', { tz: tzLabel })}</p>
            </div>
            <div className="mp-s-ctrl flex-wrap gap-1.5 justify-end">
              {times.map((tm) => (
                <span
                  key={tm}
                  className="inline-flex items-center gap-1.5 h-8 pl-2.5 pr-1.5 rounded-[7px] border border-border-strong bg-bg-elevated text-xs font-mono font-medium text-text-primary tabular-nums"
                >
                  <span>{tm}</span>
                  <button
                    type="button"
                    onClick={() => removeTime(tm)}
                    aria-label={`${t('common.delete')} ${tm}`}
                    className="w-4 h-4 rounded inline-flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-bg-hover"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
              {addingTime ? (
                <div className="inline-flex items-center gap-1">
                  <input
                    type="time"
                    value={timeDraft}
                    onChange={(e) => setTimeDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitAddTime();
                      } else if (e.key === 'Escape') {
                        setAddingTime(false);
                      }
                    }}
                    className="mp-input !h-8 w-28 font-mono text-xs"
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={commitAddTime}
                    className="mp-btn mp-btn-sm mp-btn-primary !px-2.5"
                  >
                    {t('common.confirm')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setAddingTime(true)}
                  className="mp-btn mp-btn-sm"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('schedule.addTime')}</span>
                </button>
              )}
            </div>
          </div>

          {/* 当前摘要 */}
          <div className="mp-s-row">
            <span className="text-xs text-text-muted">{t('schedule.currentSummary')}</span>
            <span className="text-[13px] font-medium text-text-primary tabular-nums">
              {formatPolicyWeekdays(weekdays, weekdayLabels, t, i18n.language)} · {formatPolicyTimes(times, t)}
            </span>
          </div>
        </div>
      </DialogFrame>

      <ConfirmDialog
        open={showDeleteConfirm}
        title={t('schedule.deletePolicyTitle')}
        message={t('schedule.deletePolicyConfirm', { name })}
        cancelText={t('common.cancel')}
        confirmText={t('common.confirm')}
        destructive
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={() => {
          setShowDeleteConfirm(false);
          performDelete();
        }}
      />
    </>
  );
}

/** 策略卡片组件（移动端全列表模式） */
function PolicyCard({
  policy,
  onUpdate,
  onDelete,
  isExpanded,
  onToggleExpand,
}: {
  policy: SchedulePolicy;
  onUpdate: (updates: Partial<SchedulePolicy>) => void;
  onDelete: () => void;
  isExpanded: boolean;
  onToggleExpand: () => void;
}) {
  const { t, i18n } = useTranslation();
  const confirmBeforeDelete = useAppStore((state) => state.confirmBeforeDelete);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [timeDraft, setTimeDraft] = useState('08:00');
  const weekdayLabels = t('schedule.weekdays', { returnObjects: true }) as string[];

  const handleToggleWeekday = (day: number) => {
    const newWeekdays = policy.weekdays.includes(day)
      ? policy.weekdays.filter((d) => d !== day)
      : [...policy.weekdays, day].sort((a, b) => a - b);
    onUpdate({ weekdays: newWeekdays });
  };

  const handleAddTime = () => {
    if (!TIME_PATTERN.test(timeDraft)) return;
    if (policy.times.includes(timeDraft)) return;
    const newTimes = [...policy.times, timeDraft].sort((a, b) => a.localeCompare(b));
    onUpdate({ times: newTimes });
  };

  return (
    <div
      className={clsx(
        'bg-bg-secondary rounded-lg border border-border overflow-hidden',
        !policy.enabled && 'opacity-60',
      )}
    >
      <div className="flex items-center gap-2 p-3">
        <div className="flex-1 min-w-0">
          <span className="text-sm font-medium text-text-primary truncate block">{policy.name}</span>
        </div>
        <button
          onClick={() => onUpdate({ enabled: !policy.enabled })}
          className="p-1 rounded-lg hover:bg-bg-hover"
          title={policy.enabled ? t('schedule.disable') : t('schedule.enable')}
        >
          {policy.enabled ? (
            <ToggleRight className="w-5 h-5 text-accent" />
          ) : (
            <ToggleLeft className="w-5 h-5 text-text-muted" />
          )}
        </button>
        <button onClick={onToggleExpand} className="p-1 rounded-lg hover:bg-bg-hover">
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-text-secondary" />
          ) : (
            <ChevronRight className="w-4 h-4 text-text-secondary" />
          )}
        </button>
        <button
          onClick={() => {
            if (confirmBeforeDelete) setShowDeleteConfirm(true);
            else onDelete();
          }}
          className="p-1 rounded-lg hover:bg-error/10 text-text-muted hover:text-error"
          title={t('common.delete')}
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>

      {isExpanded ? (
        <div className="border-t border-border bg-bg-tertiary p-3 space-y-3">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-text-secondary">
              {t('schedule.policyName')}
            </label>
            <input
              type="text"
              value={policy.name}
              onChange={(e) => onUpdate({ name: e.target.value })}
              className="mp-input w-full !h-8"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-text-secondary">
              {t('schedule.repeatDays')}
            </label>
            <div className="flex flex-wrap gap-1">
              <button
                onClick={() =>
                  onUpdate({ weekdays: policy.weekdays.length === 7 ? [] : [0, 1, 2, 3, 4, 5, 6] })
                }
                className={clsx(
                  'px-2 py-1 text-xs rounded-lg border',
                  policy.weekdays.length === 7
                    ? 'bg-accent text-on-accent border-accent'
                    : 'bg-bg-primary text-text-secondary border-border',
                )}
              >
                {t('schedule.everyday')}
              </button>
              {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                <button
                  key={day}
                  onClick={() => handleToggleWeekday(day)}
                  className={clsx(
                    'px-2 py-1 text-xs rounded-lg border',
                    policy.weekdays.includes(day)
                      ? 'bg-accent text-on-accent border-accent'
                      : 'bg-bg-primary text-text-secondary border-border',
                  )}
                >
                  {weekdayLabels[day]}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <input
                type="time"
                value={timeDraft}
                onChange={(e) => setTimeDraft(e.target.value)}
                className="mp-input flex-1 !h-8"
              />
              <button
                onClick={handleAddTime}
                disabled={!TIME_PATTERN.test(timeDraft) || policy.times.includes(timeDraft)}
                className="mp-btn mp-btn-sm"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t('schedule.addTime')}</span>
              </button>
            </div>
            <div className="flex flex-wrap gap-1">
              {policy.times.map((time) => (
                <span
                  key={time}
                  className="flex items-center gap-1 pl-2 pr-1 py-1 text-xs rounded-lg border border-accent bg-accent/10 text-accent"
                >
                  {time}
                  <button
                    onClick={() => onUpdate({ times: policy.times.filter((x) => x !== time) })}
                    className="p-0.5 rounded-lg hover:bg-accent/20"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="px-3 pb-2">
          <p className="text-xs text-text-muted truncate">
            {formatPolicyWeekdays(policy.weekdays, weekdayLabels, t, i18n.language)} ·{' '}
            {formatPolicyTimes(policy.times, t)}
          </p>
        </div>
      )}

      <ConfirmDialog
        open={showDeleteConfirm}
        title={t('schedule.deletePolicyTitle')}
        message={t('schedule.deletePolicyConfirm', { name: policy.name })}
        cancelText={t('common.cancel')}
        confirmText={t('common.confirm')}
        destructive
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={() => {
          setShowDeleteConfirm(false);
          onDelete();
        }}
      />
    </div>
  );
}

function SchedulePolicyListModal({
  instanceId,
  onClose,
}: {
  instanceId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { instance, updateInstance } = useAppStore(
    useShallow((state) => ({
      instance: state.instances.find((i) => i.id === instanceId) || null,
      updateInstance: state.updateInstance,
    })),
  );
  const [expandedPolicyId, setExpandedPolicyId] = useState<string | null>(null);
  const policies = instance?.schedulePolicies || [];
  const anyEnabled = policies.some((p) => p.enabled);

  const handleAddPolicy = useCallback(() => {
    const newPolicy: SchedulePolicy = {
      id: generateId(),
      name: `${t('schedule.defaultPolicyName')} ${policies.length + 1}`,
      enabled: true,
      weekdays: [1, 2, 3, 4, 5],
      times: ['08:00'],
    };
    updateInstance(instanceId, { schedulePolicies: [...policies, newPolicy] });
    setExpandedPolicyId(newPolicy.id);
  }, [instanceId, policies, t, updateInstance]);

  const handleUpdatePolicy = useCallback(
    (policyId: string, updates: Partial<SchedulePolicy>) => {
      updateInstance(instanceId, {
        schedulePolicies: policies.map((p) => (p.id === policyId ? { ...p, ...updates } : p)),
      });
    },
    [instanceId, policies, updateInstance],
  );

  const handleDeletePolicy = useCallback(
    (policyId: string) => {
      updateInstance(instanceId, {
        schedulePolicies: policies.filter((p) => p.id !== policyId),
      });
      if (expandedPolicyId === policyId) setExpandedPolicyId(null);
    },
    [instanceId, policies, expandedPolicyId, updateInstance],
  );

  const handleToggleAll = useCallback(() => {
    if (policies.length === 0) return;
    updateInstance(instanceId, {
      schedulePolicies: policies.map((p) => ({ ...p, enabled: !anyEnabled })),
    });
  }, [anyEnabled, instanceId, policies, updateInstance]);

  return (
    <DialogFrame
      open
      onClose={onClose}
      width={520}
      closeLabel={t('common.close')}
      title={
        <span className="inline-flex items-center gap-2">
          <Clock className="w-4 h-4 text-accent shrink-0" />
          <span>{t('schedule.title')}</span>
        </span>
      }
      description={t('schedule.hint')}
      footer={
        <>
          <button
            type="button"
            onClick={handleToggleAll}
            disabled={policies.length === 0}
            className="mp-btn mp-btn-sm mr-auto"
          >
            {anyEnabled ? (
              <ToggleRight className="w-4 h-4 text-accent" />
            ) : (
              <ToggleLeft className="w-4 h-4 text-text-muted" />
            )}
            <span>{anyEnabled ? t('schedule.disableAll') : t('schedule.enableAll')}</span>
          </button>
          <button type="button" onClick={handleAddPolicy} className="mp-btn mp-btn-sm">
            <Plus className="w-3.5 h-3.5" />
            <span>{t('schedule.addPolicy')}</span>
          </button>
          <button type="button" onClick={onClose} className="mp-btn mp-btn-sm mp-btn-primary">
            {t('common.close')}
          </button>
        </>
      }
    >
      <div className="space-y-2.5">
        {policies.length === 0 ? (
          <div className="text-center py-8">
            <Clock className="w-8 h-8 text-text-muted mx-auto mb-2" />
            <p className="text-sm text-text-muted">{t('schedule.noPolicies')}</p>
            <p className="text-xs text-text-muted mt-1">{t('schedule.noPoliciesHint')}</p>
          </div>
        ) : (
          policies.map((policy) => (
            <PolicyCard
              key={policy.id}
              policy={policy}
              onUpdate={(updates) => handleUpdatePolicy(policy.id, updates)}
              onDelete={() => handleDeletePolicy(policy.id)}
              isExpanded={expandedPolicyId === policy.id}
              onToggleExpand={() =>
                setExpandedPolicyId(expandedPolicyId === policy.id ? null : policy.id)
              }
            />
          ))
        )}
      </div>
    </DialogFrame>
  );
}

export function SchedulePanel({ instanceId, onClose, editingPolicyId }: SchedulePanelProps) {
  if (editingPolicyId) {
    return (
      <SinglePolicyEditorModal
        instanceId={instanceId}
        editingPolicyId={editingPolicyId}
        onClose={onClose}
      />
    );
  }
  return <SchedulePolicyListModal instanceId={instanceId} onClose={onClose} />;
}
