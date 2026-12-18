import { useAccountStateStore, periodCompleted, periodTaskLabel, crownTargetStars, crownProgress } from '@/stores/accountStateStore';
import { useRedeemCodesStore } from '@/stores/redeemCodesStore';
import { FailureFeedbackButton } from './FailureFeedbackButton';
import { RedeemCodesPanel } from './RedeemCodesPanel';
import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  GripVertical,
  ChevronRight,
  ChevronDown,
  X,
  Loader2,
  FileText,
  Link,
  AlertCircle,
  Play,
  ChevronsDown,
  CircleDot,
  Check,
  Gift,
  CalendarCheck,
  Compass,
  BookOpen,
  ExternalLink,
  Store,
  Ticket,
  Sparkles,
  Power,
  Fish,
  ChefHat,
  Sprout,
  Wrench,
  Timer,
  Clock,
  MessageSquare,
  Bell,
  XCircle,
  MoreHorizontal,
  Copy,
  Trash2,
  SlidersHorizontal,
  Pencil,
} from 'lucide-react';
import { ItemIcon } from './ui/ItemIcon';
import { GAME_ICONS } from '@/assets/gameIcons';
import { useIsMobile } from '@/hooks/useIsMobile';
import { MobileSheet } from './shell/MobileSheet';
import { useAppStore, type TaskRunStatus } from '@/stores/appStore';
import {
  isBackgroundModeEnabled,
  isControllerAllowed,
  isResourceAllowed,
  isTaskBackgroundAllowed,
} from '@/stores/helpers';
import { useShallow } from 'zustand/react/shallow';
import { maaService } from '@/services/maaService';
import { useResolvedContent } from '@/services/contentResolver';
import { generateTaskPipelineOverride } from '@/utils';
import { validateInstanceInputOptions } from '@/utils/inputOptionValidation';
import { movementStepsSummary } from '@/utils/movementSteps';
import { OptionEditor, SwitchGrid, switchHasNestedOptions } from './OptionEditor';
import {
  isOptionModifiedFromDefault,
  splitPrimaryAndAdvancedOptions,
} from '@/utils/optionHelpers';
import { ContextMenu, useContextMenu } from './ContextMenu';
import { Tooltip } from './ui/Tooltip';
import { ConfirmDialog } from './ConfirmDialog';
import { buildListItemMenuItems, InlineNameEditor } from './listItemShared';
import { TriStateCheckbox, getTaskCheckboxState } from './ui/TriStateCheckbox';
import { taskStartService } from '@/services/taskStartService';
import type { MenuItem } from './ContextMenu';
import type { SelectedTask, CaseItem } from '@/types/interface';
import { isMxuSpecialTask, getMxuSpecialTask, findMxuOptionByKey } from '@/types/specialTasks';
import { isPretaskName, getPretaskItem, buildPretaskDef } from '@/types/pretasks';
import { getInterfaceLangKey } from '@/i18n';
import { stripInlineRichText } from '@/utils/richText';
import { getTaskDocsPath, openDocsPage } from '@/utils/docsLinks';
import clsx from 'clsx';
import { loggers } from '@/utils/logger';
import { isPasswordInput } from '@/utils/passwordOptionValues';
import { isSealedSecretValue } from '@/utils/lockedSecrets';

/** Artideck circular medallion / system icon badge for desktop queue rows, add-task catalog, and detail header */
export function TaskMedallion({
  taskName,
  size = 'sm',
  dimmed = false,
}: {
  taskName: string;
  size?: 'sm' | 'lg';
  dimmed?: boolean;
}) {
  const lower = taskName.toLowerCase();
  const iconPx = size === 'lg' ? 24 : 18;
  const lucideCls = size === 'lg' ? 'w-5 h-5' : 'w-4 h-4';
  const isLg = size === 'lg';

  if (lower.includes('close_game') || lower.includes('shutdown') || lower.includes('__mxu_power__')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <Power className={lucideCls} />
      </span>
    );
  }

  if (lower.includes('killproc')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <XCircle className={lucideCls} />
      </span>
    );
  }

  if (lower.includes('__mxu_sleep__')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <Timer className={lucideCls} />
      </span>
    );
  }

  if (lower.includes('__mxu_waituntil__')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <Clock className={lucideCls} />
      </span>
    );
  }

  if (lower.includes('__mxu_notify__')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <MessageSquare className={lucideCls} />
      </span>
    );
  }

  if (lower.includes('__mxu_webhook__')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <Bell className={lucideCls} />
      </span>
    );
  }

  if (lower.includes('__pre_action__') || lower.includes('launch') || lower.includes('__mxu_')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <Play className={lucideCls} />
      </span>
    );
  }

  if (lower.includes('inspect') || lower.includes('test') || lower.includes('dev')) {
    return (
      <span className={clsx('mp-sys-badge', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
        <Wrench className={lucideCls} />
      </span>
    );
  }

  let bundledIconSrc: string | null = null;
  let itemIconName: string | null = null;
  let fallback = <Sparkles className={clsx(lucideCls, 'text-accent')} />;

  if (lower.includes('fish')) {
    bundledIconSrc = GAME_ICONS.fish;
    fallback = <Fish className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('cook')) {
    bundledIconSrc = GAME_ICONS.dish;
    fallback = <ChefHat className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('market')) {
    itemIconName = '番茄';
    bundledIconSrc = GAME_ICONS.wheat;
    fallback = <Sprout className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('crop') || lower.includes('plant')) {
    bundledIconSrc = GAME_ICONS.wheat;
    fallback = <Sprout className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('flower')) {
    bundledIconSrc = GAME_ICONS.flower;
    fallback = <Sparkles className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('mail')) {
    bundledIconSrc = GAME_ICONS.gift;
    fallback = <Gift className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('event') || lower.includes('daily') || lower.includes('sign')) {
    bundledIconSrc = GAME_ICONS.trophy;
    fallback = <CalendarCheck className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('bazaar') || lower.includes('shop')) {
    bundledIconSrc = GAME_ICONS.starsea;
    fallback = <Store className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('encyclopedia')) {
    bundledIconSrc = GAME_ICONS.cards;
    fallback = <BookOpen className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('footprint')) {
    bundledIconSrc = GAME_ICONS.ticket;
    fallback = <BookOpen className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('navigate')) {
    fallback = <Compass className={clsx(lucideCls, 'text-accent')} />;
  } else if (lower.includes('redeem')) {
    bundledIconSrc = GAME_ICONS.ticket;
    fallback = <Ticket className={clsx(lucideCls, 'text-accent')} />;
  }

  return (
    <span className={clsx('mp-medallion', isLg && 'mp-medallion-lg', dimmed && 'opacity-55')}>
      {itemIconName ? (
        <ItemIcon
          name={itemIconName}
          size={iconPx}
          fallback={
            bundledIconSrc ? (
              <img
                src={bundledIconSrc}
                alt=""
                aria-hidden="true"
                width={iconPx}
                height={iconPx}
                style={{ width: iconPx, height: iconPx }}
                className="inline-block shrink-0 object-contain select-none mp-sprite-shadow"
              />
            ) : (
              fallback
            )
          }
        />
      ) : bundledIconSrc ? (
        <img
          src={bundledIconSrc}
          alt=""
          aria-hidden="true"
          width={iconPx}
          height={iconPx}
          style={{ width: iconPx, height: iconPx }}
          className="inline-block shrink-0 object-contain select-none mp-sprite-shadow"
        />
      ) : (
        fallback
      )}
    </span>
  );
}

/** 选项预览标签组件 */
function OptionPreviewTag({
  label,
  value,
  type,
}: {
  label: string;
  value: string;
  type: 'select' | 'checkbox' | 'switch' | 'input';
}) {
  // 摘要保留完整文字；空间不足时按项换行。
  const plainLabel = stripInlineRichText(label);
  const plainValue = stripInlineRichText(value);

  return (
    <span
      className={clsx(
        'inline-flex min-w-0 max-w-full shrink-0 items-center gap-1 px-1.5 py-0.5 text-xs rounded-lg',
        'text-text-tertiary',
      )}
      title={`${plainLabel}: ${plainValue}`}
    >
      {type === 'switch' ? (
        // Switch 类型：显示选项名 + 状态圆点
        <>
          <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{plainLabel}</span>
          <span
            className={clsx(
              'w-1.5 h-1.5 rounded-full flex-shrink-0',
              value === 'ON' ? 'bg-success/70' : 'bg-text-muted/50',
            )}
          />
        </>
      ) : (
        // 名称和值作为完整的一项排布，较长内容可在本项内换行。
        <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
          {plainLabel}: {plainValue}
        </span>
      )}
    </span>
  );
}

interface TaskItemProps {
  instanceId: string;
  task: SelectedTask;
  /** Desktop split workspace: clicking row focuses the right-side TaskDetailPanel instead of inline accordion. */
  desktopMode?: boolean;
  isSelected?: boolean;
  onSelect?: () => void;
}

/** 描述内容组件：显示从文件/URL/直接文本解析的内容 */
function DescriptionContent({
  html,
  loading,
  type,
  loaded,
  error,
}: {
  html: string;
  loading: boolean;
  type: 'url' | 'file' | 'text';
  loaded: boolean;
  error?: string;
}) {
  const { t } = useTranslation();

  if (loading) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-text-muted">
        <Loader2 className="w-3 h-3 animate-spin" />
        <span>{t('taskItem.loadingDescription')}</span>
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {/* 来源提示 */}
      {loaded && type !== 'text' && (
        <div className="flex items-center gap-1 text-[10px] text-text-muted">
          {type === 'file' ? <FileText className="w-3 h-3" /> : <Link className="w-3 h-3" />}
          <span>{t(type === 'file' ? 'taskItem.loadedFromFile' : 'taskItem.loadedFromUrl')}</span>
        </div>
      )}
      {/* 加载错误提示 */}
      {error && type !== 'text' && (
        <div className="flex items-center gap-1 text-[10px] text-warning">
          <AlertCircle className="w-3 h-3" />
          <span>
            {t('taskItem.loadDescriptionFailed')}: {error}
          </span>
        </div>
      )}
      {/* 内容 */}
      {html && (
        <div
          className="text-xs leading-relaxed break-words text-text-secondary [&_p]:my-0.5 [&_a]:text-accent [&_a]:hover:underline [&_img]:max-w-full"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
    </div>
  );
}

/** 选项分组项类型 */
type OptionGroup =
  | { type: 'single'; optionKey: string }
  | { type: 'switchGrid'; optionKeys: string[] };

/** 检查选项是否与当前控制器不兼容（未选择时不标记） */
function isOptionControllerIncompatible(
  optionDef: import('@/types/interface').OptionDefinition | null | undefined,
  currentControllerName: string | undefined,
): boolean {
  return !isControllerAllowed(optionDef, currentControllerName, 'allow');
}

/** v2.3.0: 检查选项是否与当前资源不兼容（未选择时不标记） */
function isOptionResourceIncompatible(
  optionDef: import('@/types/interface').OptionDefinition | null | undefined,
  currentResourceName: string | undefined,
): boolean {
  return !isResourceAllowed(optionDef, currentResourceName, 'allow');
}

/** 选项列表渲染器：自动将连续的无子选项 switch 分组为网格 */
function OptionListRenderer({
  instanceId,
  taskId,
  optionKeys,
  optionValues,
  disabled,
  currentControllerName,
  currentResourceName,
}: {
  instanceId: string;
  taskId: string;
  optionKeys: string[];
  optionValues: Record<string, import('@/types/interface').OptionValue>;
  disabled: boolean;
  currentControllerName: string | undefined;
  currentResourceName: string | undefined;
}) {
  // interfaceTranslations 仅用于订阅：resolveI18nText 读取它，翻译加载后需要重新渲染
  const { projectInterface, resolveI18nText, language } = useAppStore(
    useShallow((state) => ({
      projectInterface: state.projectInterface,
      resolveI18nText: state.resolveI18nText,
      language: state.language,
      interfaceTranslations: state.interfaceTranslations,
    })),
  );
  const { t } = useTranslation();
  const langKey = getInterfaceLangKey(language);

  const [advancedExpanded, setAdvancedExpanded] = useState(false);

  // 获取选项定义（支持 MXU 特殊任务）
  const getOptionDef = useCallback(
    (optionKey: string) => {
      const isMxuOption = optionKey.startsWith('__MXU_');
      return isMxuOption ? findMxuOptionByKey(optionKey) : projectInterface?.option?.[optionKey];
    },
    [projectInterface?.option],
  );

  // 按 advanced 标记拆分常用项与高级项
  const { primaryKeys, advancedKeys } = useMemo(
    () => splitPrimaryAndAdvancedOptions(optionKeys, getOptionDef),
    [optionKeys, getOptionDef],
  );

  // 将选项分组：连续 5 个以上无子选项的 switch 合并为网格
  const buildGroups = useCallback(
    (keys: string[]): OptionGroup[] => {
      const result: OptionGroup[] = [];
      let currentSwitchGroup: string[] = [];

      const flushSwitchGroup = () => {
        if (currentSwitchGroup.length > 4) {
          result.push({ type: 'switchGrid', optionKeys: [...currentSwitchGroup] });
        } else {
          for (const key of currentSwitchGroup) {
            result.push({ type: 'single', optionKey: key });
          }
        }
        currentSwitchGroup = [];
      };

      for (const optionKey of keys) {
        const optionDef = getOptionDef(optionKey);
        const isSimpleSwitch = optionDef?.type === 'switch' && !switchHasNestedOptions(optionDef);

        if (isSimpleSwitch) {
          currentSwitchGroup.push(optionKey);
        } else {
          flushSwitchGroup();
          result.push({ type: 'single', optionKey });
        }
      }

      flushSwitchGroup();
      return result;
    },
    [getOptionDef],
  );

  const primaryGroups = useMemo(() => buildGroups(primaryKeys), [buildGroups, primaryKeys]);
  const advancedGroups = useMemo(() => buildGroups(advancedKeys), [buildGroups, advancedKeys]);

  const advancedModifiedCount = useMemo(
    () =>
      advancedKeys.reduce(
        (count, key) =>
          count + (isOptionModifiedFromDefault(getOptionDef(key), optionValues[key]) ? 1 : 0),
        0,
      ),
    [advancedKeys, getOptionDef, optionValues],
  );

  // 构建 SwitchGrid 的数据
  const buildSwitchGridItems = (keys: string[]) => {
    return keys.map((optionKey) => {
      const optionDef = getOptionDef(optionKey);
      const value = optionValues[optionKey];
      const isChecked = value?.type === 'switch' ? value.value : false;
      const isMxuOption = optionKey.startsWith('__MXU_');

      // 对于 MXU 内置选项，使用 t() 翻译；否则使用 resolveI18nText
      const label = isMxuOption
        ? t(optionDef?.label || optionKey)
        : resolveI18nText(optionDef?.label, langKey) || optionKey;
      const description = isMxuOption
        ? optionDef?.description
          ? t(optionDef.description)
          : undefined
        : resolveI18nText(optionDef?.description, langKey);

      const controllerIncompatible = isOptionControllerIncompatible(
        optionDef,
        currentControllerName,
      );
      const resourceIncompatible = isOptionResourceIncompatible(optionDef, currentResourceName);

      return {
        optionKey,
        label,
        description,
        isChecked,
        controllerIncompatible: controllerIncompatible || resourceIncompatible,
      };
    });
  };

  const renderGroupList = (groupList: OptionGroup[], keyPrefix: string) =>
    groupList.map((group, index) => {
      if (group.type === 'switchGrid') {
        return (
          <SwitchGrid
            key={`${keyPrefix}-grid-${index}`}
            instanceId={instanceId}
            taskId={taskId}
            items={buildSwitchGridItems(group.optionKeys)}
            disabled={disabled}
          />
        );
      }
      const optionDef = getOptionDef(group.optionKey);
      const optionControllerIncompatible = isOptionControllerIncompatible(
        optionDef,
        currentControllerName,
      );
      const optionResourceIncompatible = isOptionResourceIncompatible(
        optionDef,
        currentResourceName,
      );
      const optionIncompatible = optionControllerIncompatible || optionResourceIncompatible;
      const parentIncompatibilityReason = optionControllerIncompatible
        ? 'controller'
        : optionResourceIncompatible
          ? 'resource'
          : undefined;
      const customStopOverrideKey =
        group.optionKey === 'CoastalFishing_MaxCatches'
          ? 'CoastalFishing_CustomStop'
          : group.optionKey === 'InlandLakeFishing_MaxCatches'
            ? 'InlandLakeFishing_CustomStop'
            : null;
      const customStopVal = customStopOverrideKey ? optionValues[customStopOverrideKey] : undefined;
      const isOverriddenByCustomStop =
        customStopVal?.type === 'switch' && customStopVal.value === true;
      const inactiveHint = isOverriddenByCustomStop
        ? {
            label: t('optionEditor.overriddenByCustomStopLabel'),
            description: t('optionEditor.overriddenByCustomStopDesc'),
          }
        : undefined;
      return (
        <OptionEditor
          key={group.optionKey}
          instanceId={instanceId}
          taskId={taskId}
          optionKey={group.optionKey}
          value={optionValues[group.optionKey]}
          disabled={disabled || optionIncompatible}
          controllerIncompatible={optionIncompatible}
          parentIncompatibilityReason={parentIncompatibilityReason}
          inactiveHint={inactiveHint}
        />
      );
    });

  return (
    <div className="divide-y divide-border [&>*]:py-3 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0">
      {renderGroupList(primaryGroups, 'primary')}
      {advancedKeys.length > 0 && (
        <div className="pt-3">
          <button
            type="button"
            onClick={() => setAdvancedExpanded((prev) => !prev)}
            aria-expanded={advancedExpanded}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-border/80 bg-bg-secondary/50 hover:bg-bg-hover/70 text-text-secondary hover:text-text-primary transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-[12px] font-medium">
              <SlidersHorizontal className="w-3.5 h-3.5 text-text-muted" />
              <span>{t('optionEditor.advancedOptions')}</span>
              <span className="text-[11px] font-normal text-text-muted">
                ({advancedKeys.length})
              </span>
              {advancedModifiedCount > 0 && (
                <span className="ml-1 px-1.5 py-0.5 rounded-full text-[11px] font-medium bg-accent/15 text-accent">
                  {t('optionEditor.advancedModifiedCount', { count: advancedModifiedCount })}
                </span>
              )}
            </span>
            {advancedExpanded ? (
              <ChevronDown className="w-4 h-4 text-text-muted shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-text-muted shrink-0" />
            )}
          </button>
          {advancedExpanded && (
            <div className="mt-3 pl-2.5 border-l-2 border-border/70 divide-y divide-border [&>*]:py-3 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0">
              {renderGroupList(advancedGroups, 'advanced')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function TaskItem({
  instanceId,
  task,
  desktopMode = false,
  isSelected = false,
  onSelect,
}: TaskItemProps) {
  const account = useAccountStateStore((s) => s.data);
  const accountError = useAccountStateStore((s) => s.error);
  const crownTarget = crownTargetStars(task.optionValues);
  const { t } = useTranslation();
  const completedPeriod = periodCompleted(account, task.taskName, crownTarget);
  const progress = task.taskName === 'crown' ? crownProgress(account) : null;
  const crownStatus = completedPeriod
    ? t('taskItem.crownCompleted')
    : task.enabled || task.runOnce
      ? progress && progress.stars >= crownTarget
        ? t('taskItem.crownClaimable')
        : t('taskItem.crownPending')
      : t('taskItem.crownDisabled');
  const periodLabel = progress
    ? t('taskItem.crownSummary', { stars: progress.stars, total: progress.total, status: crownStatus })
    : periodTaskLabel(task.taskName, completedPeriod, Boolean(task.enabled || task.runOnce));
  const isRedeemTask = task.taskName === 'redeem_codes';
  const redeemData = useRedeemCodesStore((s) => (isRedeemTask ? s.data : null));
  const redeemInitialized = useRedeemCodesStore((s) => s.initialized);
  const fetchRedeemState = useRedeemCodesStore((s) => s.fetchState);
  useEffect(() => {
    if (isRedeemTask && !redeemInitialized) {
      void fetchRedeemState({ silent: true });
    }
  }, [isRedeemTask, redeemInitialized, fetchRedeemState]);
  const redeemSummary = isRedeemTask ? redeemData?.summary : null;
  const redeemCustomCodesText = useMemo(() => {
    if (!isRedeemTask) return '';
    const opt = task.optionValues?.Redeem_Codes;
    return opt?.type === 'input' ? String(opt.values?.codes ?? '') : '';
  }, [isRedeemTask, task.optionValues]);
  const redeemBadge = useMemo(() => {
    if (!isRedeemTask || !redeemSummary || redeemSummary.activeTotal === 0) return null;
    const selectedAcc = redeemData?.accounts.find((a) => a.key === redeemData.selected_key);
    const accName =
      !selectedAcc || selectedAcc.key === 'default'
        ? t('redeemCodes.defaultAccount')
        : selectedAcc.label;
    const done = redeemSummary.redeemed + redeemSummary.invalid;
    const tooltip = t('redeemCodes.taskBadgeTooltip', {
      account: accName,
      done,
      total: redeemSummary.activeTotal,
    });
    if (redeemSummary.available > 0) {
      return {
        label: t('redeemCodes.pendingBadge', { count: redeemSummary.available }),
        pending: true,
        tooltip,
      };
    }
    return {
      label: t('redeemCodes.allDoneBadge'),
      pending: false,
      tooltip,
    };
  }, [isRedeemTask, redeemSummary, redeemData, t]);
  const [isEditing, setIsEditing] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [editName, setEditName] = useState('');

  const {
    projectInterface,
    toggleTaskEnabled,
    setTaskRunOnce,
    toggleTaskExpanded,
    removeTaskFromInstance,
    confirmBeforeDelete,
    renameTask,
    duplicateTask,
    moveTaskUp,
    moveTaskDown,
    moveTaskToTop,
    moveTaskToBottom,
    resolveI18nText,
    language,
    getActiveInstance,
    showOptionPreview,
    instanceTaskRunStatus,
    instances,
    findMaaTaskIdBySelectedTaskId,
    basePath,
    interfaceTranslations,
    animatingTaskIds,
    removeAnimatingTaskId,
    globalOptionValues,
  } = useAppStore(
    useShallow((state) => ({
      projectInterface: state.projectInterface,
      toggleTaskEnabled: state.toggleTaskEnabled,
      setTaskRunOnce: state.setTaskRunOnce,
      toggleTaskExpanded: state.toggleTaskExpanded,
      removeTaskFromInstance: state.removeTaskFromInstance,
      confirmBeforeDelete: state.confirmBeforeDelete,
      renameTask: state.renameTask,
      duplicateTask: state.duplicateTask,
      moveTaskUp: state.moveTaskUp,
      moveTaskDown: state.moveTaskDown,
      moveTaskToTop: state.moveTaskToTop,
      moveTaskToBottom: state.moveTaskToBottom,
      resolveI18nText: state.resolveI18nText,
      language: state.language,
      getActiveInstance: state.getActiveInstance,
      showOptionPreview: state.showOptionPreview,
      instanceTaskRunStatus: state.instanceTaskRunStatus,
      instances: state.instances,
      findMaaTaskIdBySelectedTaskId: state.findMaaTaskIdBySelectedTaskId,
      basePath: state.basePath,
      interfaceTranslations: state.interfaceTranslations,
      animatingTaskIds: state.animatingTaskIds,
      removeAnimatingTaskId: state.removeAnimatingTaskId,
      globalOptionValues: state.globalOptionValues,
    })),
  );

  // 获取任务运行状态
  const taskRunStatus: TaskRunStatus = instanceTaskRunStatus[instanceId]?.[task.id] || 'idle';

  // 获取实例运行状态（含单流互斥）
  const instance = instances.find((i) => i.id === instanceId);
  const isInstanceRunning = instance?.isRunning || false;
  const isOtherInstanceRunning = instances.some((i) => i.id !== instanceId && i.isRunning);

  // 获取任务定义 - 支持 MXU 内置特殊任务与 pretask 前置任务
  const isMxuTask = isMxuSpecialTask(task.taskName);
  const isPretask = isPretaskName(task.taskName);
  const mxuSpecialTask = isMxuTask ? getMxuSpecialTask(task.taskName) : null;
  const pretaskItem = isPretask ? getPretaskItem(projectInterface, task.taskName) : undefined;
  const taskDef = isMxuTask
    ? mxuSpecialTask?.taskDef
    : isPretask
      ? pretaskItem
        ? buildPretaskDef(pretaskItem)
        : undefined
      : projectInterface?.task.find((t) => t.name === task.taskName);

  // 检查任务是否与当前控制器/资源兼容
  // 未选择时，使用第一个控制器/资源作为默认值判断兼容性
  const currentControllerName = instance?.controllerName || projectInterface?.controller[0]?.name;
  const currentResourceName = instance?.resourceName || projectInterface?.resource[0]?.name;
  const langKey = getInterfaceLangKey(language);

  const isControllerIncompatible = useMemo(
    () => !isControllerAllowed(taskDef, currentControllerName, 'allow'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [taskDef?.controller, currentControllerName],
  );

  const isResourceIncompatible = useMemo(
    () => !isResourceAllowed(taskDef, currentResourceName, 'allow'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [taskDef?.resource, currentResourceName],
  );

  const isBackgroundMode = isBackgroundModeEnabled(globalOptionValues, projectInterface);
  const isBackgroundIncompatible = !isTaskBackgroundAllowed(task.taskName, isBackgroundMode);

  const isIncompatible =
    isControllerIncompatible || isResourceIncompatible || isBackgroundIncompatible;
  const isRunBlocked = isInstanceRunning || isOtherInstanceRunning || isIncompatible;

  // 生成不兼容提示信息
  const incompatibleReason = useMemo(() => {
    if (!isIncompatible) return '';
    const reasons: string[] = [];
    if (isControllerIncompatible) {
      reasons.push(t('taskItem.incompatibleController'));
    }
    if (isResourceIncompatible) {
      reasons.push(t('taskItem.incompatibleResource'));
    }
    if (isBackgroundIncompatible) {
      reasons.push(t('taskRuntime.foregroundOnly'));
    }
    return reasons.join(', ');
  }, [
    isIncompatible,
    isControllerIncompatible,
    isResourceIncompatible,
    isBackgroundIncompatible,
    t,
  ]);

  // 生成不兼容详情提示（用于 Tooltip hover 显示）
  const supportedControllerHint = useMemo(() => {
    const hints: string[] = [];
    if (isControllerIncompatible && taskDef?.controller && taskDef.controller.length > 0) {
      const labels = taskDef.controller.map((name) => {
        const ctrl = projectInterface?.controller.find((c) => c.name === name);
        return ctrl ? resolveI18nText(ctrl.label, langKey) || ctrl.name : name;
      });
      hints.push(t('taskItem.supportedControllers', { controllers: labels.join(', ') }));
    }
    if (isBackgroundIncompatible) {
      hints.push(t('taskRuntime.foregroundOnlyDetailHint'));
    }
    return hints.join('；');
  }, [
    isControllerIncompatible,
    isBackgroundIncompatible,
    taskDef?.controller,
    projectInterface?.controller,
    resolveI18nText,
    langKey,
    t,
  ]);

  // 紧凑模式：实例运行时，未参与运行的任务显示为紧凑样式
  const isCompact = isInstanceRunning && !task.enabled && !task.runOnce && taskRunStatus === 'idle';

  // 判断是否可以编辑选项：实例未运行时始终可以编辑，运行中只有 pending 或 idle 状态的任务可以编辑
  const canEditOptions =
    !isInstanceRunning || taskRunStatus === 'idle' || taskRunStatus === 'pending';

  // 判断是否可以调整顺序/删除（实例运行时禁用）
  const canReorder = !isInstanceRunning;
  const canDelete = !isInstanceRunning;

  // 用于追踪选项值变化的 ref（避免首次渲染时触发）
  const prevOptionValuesRef = useRef<string | null>(null);

  // 入场动画状态
  const isAnimating = animatingTaskIds.includes(task.id);
  const animationElementRef = useRef<HTMLDivElement | null>(null);

  // 当选项值变化且任务状态为 pending 时，调用 overridePipeline 更新任务配置
  useEffect(() => {
    const currentOptionValues = JSON.stringify(task.optionValues);

    // 首次渲染时只记录当前值，不触发 override
    if (prevOptionValuesRef.current === null) {
      prevOptionValuesRef.current = currentOptionValues;
      return;
    }

    // 如果选项值没有变化，不处理
    if (prevOptionValuesRef.current === currentOptionValues) {
      return;
    }

    // 更新 ref
    prevOptionValuesRef.current = currentOptionValues;

    // 只有 pending 状态的任务才需要调用 overridePipeline
    if (taskRunStatus !== 'pending') {
      return;
    }

    // 获取对应的 maaTaskId
    const maaTaskId = findMaaTaskIdBySelectedTaskId(instanceId, task.id);
    if (maaTaskId === null) {
      return;
    }

    const inputViolations = validateInstanceInputOptions(
      [task],
      projectInterface,
      currentControllerName,
      currentResourceName,
      useAppStore.getState().globalOptionValues,
    );
    if (inputViolations.length > 0) {
      loggers.task.warn('Skipped live pipeline override because input options are invalid:', inputViolations);
      return;
    }

    // 生成新的 pipeline override 并调用后端
    const pipelineOverride = generateTaskPipelineOverride(
      task,
      projectInterface,
      currentControllerName,
      currentResourceName,
      useAppStore.getState().globalOptionValues,
    );
    maaService.overridePipeline(instanceId, maaTaskId, pipelineOverride).catch((err) => {
      loggers.task.error('Failed to override pipeline:', err);
    });
  }, [
    task.optionValues,
    taskRunStatus,
    instanceId,
    task.id,
    projectInterface,
    currentControllerName,
    currentResourceName,
  ]);

  const isMobile = useIsMobile();
  const [mobileActionOpen, setMobileActionOpen] = useState(false);

  useEffect(() => {
    if (!isMobile && mobileActionOpen) {
      setMobileActionOpen(false);
    }
  }, [isMobile, mobileActionOpen]);
  const { state: menuState, show: showMenu, hide: hideMenu } = useContextMenu();

  // 获取翻译表
  const translations = interfaceTranslations[langKey];

  // 使用新的 Hook 解析任务描述（支持文件/URL/直接文本）
  const resolvedDescription = useResolvedContent(
    taskDef?.description ? resolveI18nText(taskDef.description, langKey) : undefined,
    basePath,
    translations,
  );

  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    disabled: !canReorder,
  });

  // 禁止 X 方向位移，仅允许垂直拖动；同时忽略 dnd-kit 的缩放分量，
  // 避免拖拽中的半透明项在高度变化时把文本一起纵向拉伸。
  const constrainedTransform = transform
    ? {
        ...transform,
        x: 0,
        scaleX: 1,
        scaleY: 1,
      }
    : null;

  const style = {
    transform: CSS.Transform.toString(constrainedTransform),
    transition,
  };

  // 合并 sortable ref 和动画 ref
  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node);
      animationElementRef.current = node;
    },
    [setNodeRef],
  );

  // 动画结束后移除动画状态
  useEffect(() => {
    if (!isAnimating || !animationElementRef.current) return;

    const element = animationElementRef.current;
    const handleAnimationEnd = () => {
      removeAnimatingTaskId(task.id);
    };

    element.addEventListener('animationend', handleAnimationEnd);
    return () => element.removeEventListener('animationend', handleAnimationEnd);
  }, [isAnimating, task.id, removeAnimatingTaskId]);

  // 对于 MXU 内置任务，使用 t() 翻译，否则使用 resolveI18nText
  const originalLabel = taskDef
    ? isMxuTask
      ? t(taskDef.label || taskDef.name)
      : resolveI18nText(taskDef.label, langKey) || taskDef.name
    : '';
  const displayName = task.customName || originalLabel;
  const hasOptions = !!taskDef?.option && taskDef.option.length > 0;
  // 判断是否有描述内容（包括正在加载的情况）
  const hasDescription = !!resolvedDescription.html || resolvedDescription.loading || !!resolvedDescription.error;
  // 任务说明直接展示在展开面板；选项说明仍通过各自的小问号展示。
  const canExpand = hasOptions || hasDescription;

  // 生成选项预览信息（最多显示3个）
  const optionPreviews = useMemo(() => {
    if (!hasOptions) return [];
    if (!projectInterface?.option && !isMxuTask) return [];

    const previews: {
      key: string;
      label: string;
      value: string;
      type: 'select' | 'checkbox' | 'switch' | 'input';
    }[] = [];
    const maxPreviews = 3;

    for (const optionKey of taskDef.option || []) {
      if (previews.length >= maxPreviews) break;

      // 优先从 projectInterface 查找，MXU 特殊任务从注册表查找
      const isMxuOption = optionKey.startsWith('__MXU_');
      const optionDef = isMxuOption
        ? findMxuOptionByKey(optionKey)
        : projectInterface?.option?.[optionKey];
      if (!optionDef) continue;

      // MXU 特殊任务的 label 是 i18n key，需要用 t() 翻译
      const optionLabel = isMxuOption
        ? t(optionDef.label || optionKey)
        : resolveI18nText(optionDef.label, langKey) || optionKey;
      const optionValue = task.optionValues[optionKey];

      if (optionDef.type === 'switch') {
        const isOn = optionValue?.type === 'switch' ? optionValue.value : false;
        previews.push({
          key: optionKey,
          label: optionLabel,
          value: isOn ? 'ON' : 'OFF',
          type: 'switch',
        });
      } else if (optionDef.type === 'input') {
        const inputValues = optionValue?.type === 'input' ? optionValue.values : {};
        // 获取第一个有值的输入项
        const firstInput = optionDef.inputs[0];
        if (firstInput) {
          const inputValue = inputValues[firstInput.name] || firstInput.default || '';
          if (inputValue) {
            let previewValue = inputValue;
            if (firstInput.input_type === 'movement_steps') {
              const summary = movementStepsSummary(inputValue);
              previewValue = summary
                ? t('movementSteps.summary', summary)
                : t('optionEditor.inputFormatError');
            }
            previews.push({
              key: optionKey,
              label: optionLabel,
              value:
                isPasswordInput(firstInput) || isSealedSecretValue(inputValue)
                  ? '••••'
                  : previewValue,
              type: 'input',
            });
          }
        }
      } else if (optionDef.type === 'checkbox') {
        const caseNames =
          optionValue?.type === 'checkbox' ? optionValue.caseNames : optionDef.default_case || [];
        previews.push({
          key: optionKey,
          label: optionLabel,
          value: `${caseNames.length}/${optionDef.cases.length}`,
          type: 'checkbox',
        });
      } else if (optionDef.type === 'select' || optionDef.type === undefined) {
        const caseName =
          optionValue?.type === 'select'
            ? optionValue.caseName
            : optionDef.default_case || optionDef.cases?.[0]?.name || '';
        const selectedCase =
          optionDef.cases?.find((c: CaseItem) => c.name === caseName) ||
          optionDef.cases?.find((c: CaseItem) => c.name === optionDef.default_case) ||
          optionDef.cases?.[0];
        const caseLabel = selectedCase
          ? isMxuOption
            ? t(selectedCase.label || selectedCase.name)
            : resolveI18nText(selectedCase.label, langKey) || selectedCase.name
          : caseName;
        previews.push({
          key: optionKey,
          label: optionLabel,
          value: caseLabel,
          type: 'select',
        });
      }
    }

    return previews;
  }, [
    account?.rotation,
    task.taskName,
    hasOptions,
    projectInterface?.option,
    taskDef?.option,
    task.optionValues,
    langKey,
    resolveI18nText,
    isMxuTask,
    t,
  ]);

  const checkboxState = getTaskCheckboxState(task.enabled, Boolean(task.runOnce));

  const handleCheckboxClick = () => {
    if (isInstanceRunning || isIncompatible) return;
    toggleTaskEnabled(instanceId, task.id);
  };

  const handleCheckboxContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (isInstanceRunning || isIncompatible) return;

      const menuItems: MenuItem[] = [
        {
          id: 'run-once',
          label: t('contextMenu.runOnceTask'),
          icon: CircleDot,
          checked: Boolean(task.runOnce),
          onClick: () => setTaskRunOnce(instanceId, task.id, !task.runOnce),
        },
        {
          id: 'clear-run-once',
          label: t('contextMenu.clearRunOnceTask'),
          disabled: !task.runOnce,
          onClick: () => setTaskRunOnce(instanceId, task.id, false),
        },
      ];

      showMenu(e, menuItems);
    },
    [
      t,
      task.runOnce,
      instanceId,
      task.id,
      isInstanceRunning,
      isIncompatible,
      setTaskRunOnce,
      showMenu,
    ],
  );

  const handleRunFromHere = useCallback(async () => {
    if (!instance || isRunBlocked) return;
    await taskStartService.start(instance, { startFromTaskId: task.id });
  }, [instance, isRunBlocked, task.id]);

  const handleRunSingle = useCallback(async () => {
    if (!instance || isRunBlocked) return;
    await taskStartService.start(instance, { singleTaskId: task.id });
  }, [instance, isRunBlocked, task.id]);

  const handleNameClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (desktopMode) {
      onSelect?.();
      return;
    }
    if (isInstanceRunning || isIncompatible) return;
    toggleTaskEnabled(instanceId, task.id);
  };

  const handleSaveEdit = () => {
    renameTask(instanceId, task.id, editName.trim());
    setIsEditing(false);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditName('');
  };

  // 右键菜单处理
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const instance = getActiveInstance();
      if (!instance) return;

      const tasks = instance.selectedTasks;
      const taskIndex = tasks.findIndex((t) => t.id === task.id);

      const menuItems: MenuItem[] = [
        {
          id: 'run-from-here',
          label: t('contextMenu.runFromHere'),
          icon: Play,
          disabled: isRunBlocked,
          onClick: () => void handleRunFromHere(),
        },
        {
          id: 'run-single',
          label: t('contextMenu.runSingleTask'),
          icon: Play,
          disabled: isRunBlocked,
          onClick: () => void handleRunSingle(),
        },
        { id: 'divider-run', label: '', divider: true },
        ...buildListItemMenuItems({
          labels: {
            duplicate: t('contextMenu.duplicateTask'),
            rename: t('contextMenu.renameTask'),
            enable: t('contextMenu.enableTask'),
            disable: t('contextMenu.disableTask'),
            expand: t('contextMenu.expandOptions'),
            collapse: t('contextMenu.collapseOptions'),
            moveUp: t('contextMenu.moveUp'),
            moveDown: t('contextMenu.moveDown'),
            moveToTop: t('contextMenu.moveToTop'),
            moveToBottom: t('contextMenu.moveToBottom'),
            delete: t('contextMenu.deleteTask'),
          },
          isEnabled: task.enabled,
          isExpanded: !!task.expanded,
          canExpand: desktopMode ? false : canExpand,
          isFirst: taskIndex === 0,
          isLast: taskIndex === tasks.length - 1,
          isLocked: isInstanceRunning,
          onDuplicate: () => duplicateTask(instanceId, task.id),
          onRename: () => {
            setEditName(task.customName || '');
            setIsEditing(true);
          },
          onToggle: () => {
            if (!isIncompatible) toggleTaskEnabled(instanceId, task.id);
          },
          onExpand: () => toggleTaskExpanded(instanceId, task.id),
          onMoveUp: () => moveTaskUp(instanceId, task.id),
          onMoveDown: () => moveTaskDown(instanceId, task.id),
          onMoveToTop: () => moveTaskToTop(instanceId, task.id),
          onMoveToBottom: () => moveTaskToBottom(instanceId, task.id),
          onDelete: () => {
            if (!confirmBeforeDelete) {
              removeTaskFromInstance(instanceId, task.id);
              return;
            }
            setShowDeleteConfirm(true);
          },
        }),
      ];

      showMenu(e, menuItems);
    },
    [
      t,
      task,
      instanceId,
      canExpand,
      desktopMode,
      getActiveInstance,
      duplicateTask,
      toggleTaskEnabled,
      toggleTaskExpanded,
      moveTaskUp,
      moveTaskDown,
      moveTaskToTop,
      moveTaskToBottom,
      removeTaskFromInstance,
      confirmBeforeDelete,
      showMenu,
      isInstanceRunning,
      isIncompatible,
      handleRunFromHere,
      handleRunSingle,
    ],
  );

  if (!taskDef) return null;

  // 状态指示器颜色
  const getStatusIndicatorClass = (): string => {
    switch (taskRunStatus) {
      case 'pending':
        return 'bg-text-muted';
      case 'running':
        return 'bg-accent task-running-indicator';
      case 'succeeded':
        return 'bg-success';
      case 'failed':
        return 'bg-error';
      default:
        return 'bg-transparent';
    }
  };

  // 紧凑模式：只显示最简化的任务项（桌面模式仍支持点击与键盘选择右侧详情）
  if (isCompact) {
    return (
      <div
        ref={setRefs}
        style={style}
        onClick={desktopMode ? () => onSelect?.() : undefined}
        onContextMenu={handleContextMenu}
        className={clsx(
          'group rounded-xl border overflow-hidden transition-all duration-200',
          desktopMode && isSelected
            ? 'mp-row-selected border-transparent'
            : 'bg-bg-secondary/50 border-border/50',
          desktopMode && 'cursor-pointer',
          isDragging && 'shadow-lg opacity-50',
          completedPeriod && 'opacity-60',
          isAnimating && 'animate-task-slide-in',
        )}
      >
        <div className="flex items-center gap-2 px-3 py-1.5">
          {/* 复选框 - 紧凑模式下禁用 */}
          <label
            onClick={(e) => e.stopPropagation()}
            className="flex items-center cursor-not-allowed opacity-40"
          >
            <input
              type="checkbox"
              checked={false}
              disabled
              className="w-3.5 h-3.5 rounded border-border-strong accent-accent cursor-not-allowed"
            />
          </label>

          {/* 任务名称 - 紧凑显示 */}
          {desktopMode ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSelect?.();
              }}
              className="flex-1 min-w-0 text-left text-xs text-text-muted/80 hover:text-text-primary truncate"
            >
              {displayName}
            </button>
          ) : (
            <span className="text-xs text-text-muted/70 truncate">{displayName}</span>
          )}
          {periodLabel && <span className="ml-auto text-[11px] text-text-muted shrink-0">{periodLabel}</span>}
        </div>

        {/* 右键菜单 */}
        {menuState.isOpen && (
          <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
        )}
      </div>
    );
  }

  // Desktop Artideck flat borderless .q-row (02a-idle / 02b-running)
  if (desktopMode) {
    const isDimmed = !task.enabled && !task.runOnce && taskRunStatus === 'idle';
    const desktopSummary = optionPreviews
      .slice(0, 3)
      .map((p) =>
        p.type === 'switch'
          ? `${stripInlineRichText(p.label)}: ${p.value}`
          : stripInlineRichText(p.value),
      )
      .join(' · ');

    return (
      <>
      <div
        ref={setRefs}
        style={style}
        {...(canReorder && !isEditing ? attributes : {})}
        {...(canReorder && !isEditing ? listeners : {})}
        onClick={() => onSelect?.()}
        onContextMenu={handleContextMenu}
        className={clsx(
          'group relative min-h-[56px] px-2.5 py-2 rounded-[8px] flex items-center gap-2.5 transition-colors select-none mp-touch-no-callout',
          canReorder && !isEditing ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer',
          isSelected ? 'mp-row-selected' : 'hover:bg-bg-hover',
          isDragging && 'shadow-lg ring-2 ring-accent/60 bg-bg-elevated z-10',
          (completedPeriod || isIncompatible) && 'opacity-60',
          isAnimating && 'animate-task-slide-in',
        )}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          className={clsx(
            'flex items-center relative shrink-0',
            (isInstanceRunning || isIncompatible) && 'opacity-55',
          )}
          title={
            isIncompatible
              ? incompatibleReason
              : checkboxState === 'once'
                ? t('taskItem.runOnceHint')
                : undefined
          }
        >
          {taskRunStatus === 'running' ? (
            <span className="w-4 h-4 inline-flex items-center justify-center">
              <span className="w-2.5 h-2.5 rounded-full bg-accent task-running-indicator" />
            </span>
          ) : taskRunStatus === 'succeeded' ? (
            <span className="w-4 h-4 rounded-full bg-success/15 text-success inline-flex items-center justify-center">
              <Check className="w-3 h-3 stroke-[2.5]" />
            </span>
          ) : (
            <TriStateCheckbox
              state={checkboxState}
              disabled={isInstanceRunning || isIncompatible}
              onClick={handleCheckboxClick}
              onContextMenu={handleCheckboxContextMenu}
            />
          )}
          {isIncompatible && (
            <AlertCircle className="w-3 h-3 text-warning absolute -top-1 -right-1 pointer-events-none" />
          )}
        </div>

        <TaskMedallion taskName={task.taskName} size="sm" dimmed={isDimmed} />

        <div className={clsx('flex-1 min-w-0 flex flex-col justify-center', isDimmed && 'opacity-65')}>
          {isEditing ? (
            <div onClick={(e) => e.stopPropagation()}>
              <InlineNameEditor
                value={editName}
                onChange={setEditName}
                onSave={handleSaveEdit}
                onCancel={handleCancelEdit}
                placeholder={originalLabel}
              />
            </div>
          ) : (
            <>
              <div className="flex items-center gap-1.5 min-w-0">
                <button
                  type="button"
                  onClick={handleNameClick}
                  title={isIncompatible ? incompatibleReason : displayName}
                  className={clsx(
                    'min-w-0 text-left text-[14px] leading-5 truncate rounded focus-visible:outline-2 focus-visible:outline-accent',
                    isSelected ? 'font-semibold text-text-primary' : 'font-medium',
                    completedPeriod || isIncompatible
                      ? 'text-text-muted'
                      : task.enabled
                        ? 'text-text-primary'
                        : task.runOnce
                          ? 'text-accent'
                          : 'text-text-secondary font-normal',
                  )}
                >
                  {displayName}
                </button>
                {periodLabel && (
                  <span
                    className="shrink-0 text-[11px] text-text-muted rounded-md bg-bg-panel px-1.5 py-0.5"
                    title={
                      accountError
                        ? t('taskItem.accountStateFailed', { error: accountError })
                        : completedPeriod
                          ? t('taskItem.accountSkipHint')
                          : t('taskItem.accountRecheckHint')
                    }
                  >
                    {accountError ? t('taskItem.accountStateFailedShort') : periodLabel}
                  </span>
                )}
                {redeemBadge && (
                  <span
                    className={clsx(
                      'shrink-0 text-[11px] rounded-md px-1.5 py-0.5 tabular-nums',
                      redeemBadge.pending
                        ? 'bg-accent/15 text-accent font-medium'
                        : 'bg-bg-panel text-text-muted',
                    )}
                    title={redeemBadge.tooltip}
                  >
                    {redeemBadge.label}
                  </span>
                )}
              </div>
              {isIncompatible ? (
                <span className="inline-flex items-center gap-1 text-[12px] text-warning truncate mt-0.5">
                  <AlertCircle className="w-3 h-3 shrink-0" />
                  <span className="truncate">{incompatibleReason}</span>
                </span>
              ) : (
                showOptionPreview &&
                desktopSummary && (
                  <p className="text-[12px] leading-4 text-text-muted truncate mt-0.5">
                    {desktopSummary}
                  </p>
                )
              )}
            </>
          )}
        </div>

        {!isEditing && (
          <div
            className="shrink-0 flex items-center gap-1"
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          >
            {taskRunStatus !== 'idle' ? (
              <span
                className={clsx(
                  'text-[12px] font-medium whitespace-nowrap',
                  !isMobile && 'group-hover:hidden',
                  taskRunStatus === 'running'
                    ? 'text-accent font-semibold'
                    : taskRunStatus === 'succeeded'
                      ? 'text-success'
                      : taskRunStatus === 'failed'
                        ? 'text-error'
                        : 'text-text-muted',
                )}
              >
                {t(`taskItem.status.${taskRunStatus}`)}
              </span>
            ) : (
              !task.enabled &&
              !task.runOnce && (
                <span
                  className={clsx(
                    'text-[12px] text-text-muted/80 whitespace-nowrap',
                    !isMobile && 'group-hover:hidden',
                  )}
                >
                  {t('redesign.mobile.disabled', '未启用')}
                </span>
              )
            )}
            {isMobile ? (
              <button
                type="button"
                aria-label={t('redesign.mobile.taskActions', '任务操作')}
                title={t('redesign.mobile.taskActions', '任务操作')}
                onClick={(e) => {
                  e.stopPropagation();
                  setMobileActionOpen(true);
                }}
                className="w-7 h-7 rounded-[6px] border border-border bg-bg-panel/70 text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex items-center justify-center shrink-0 transition-colors"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            ) : (
              <div className="hidden group-hover:flex items-center gap-0.5">
                {([[Play, t('contextMenu.runSingleTask'), handleRunSingle], [ChevronsDown, t('contextMenu.runFromHere'), handleRunFromHere]] as const).map(([Icon, label, run]) => (
                  <Tooltip key={label} content={label}>
                    <button
                      type="button"
                      aria-label={label}
                      disabled={isRunBlocked}
                      onClick={(event) => {
                        event.stopPropagation();
                        void run();
                      }}
                      className="rounded-md p-1 text-text-muted transition-colors hover:bg-accent/10 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                ))}
                {canDelete && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!confirmBeforeDelete) {
                        removeTaskFromInstance(instanceId, task.id);
                        return;
                      }
                      setShowDeleteConfirm(true);
                    }}
                    className="p-1 rounded-md text-text-muted hover:bg-error/10 hover:text-error transition-colors"
                    title={t('taskItem.remove')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        </div>

        {isMobile && mobileActionOpen && (
          <MobileSheet
            open={mobileActionOpen}
            onClose={() => setMobileActionOpen(false)}
            title={displayName}
            subtitle={
              task.enabled
                ? t('redesign.mobile.enabled', '已启用')
                : t('redesign.mobile.disabled', '未启用')
            }
            maxHeight="72dvh"
          >
            <div className="divide-y divide-border py-1">
              <button
                type="button"
                disabled={isRunBlocked}
                onClick={() => {
                  setMobileActionOpen(false);
                  void handleRunSingle();
                }}
                className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed text-left"
              >
                <Play className="w-4 h-4 text-accent shrink-0" />
                <span>{t('contextMenu.runSingleTask')}</span>
              </button>
              <button
                type="button"
                disabled={isRunBlocked}
                onClick={() => {
                  setMobileActionOpen(false);
                  void handleRunFromHere();
                }}
                className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed text-left"
              >
                <ChevronsDown className="w-4 h-4 text-accent shrink-0" />
                <span>{t('contextMenu.runFromHere')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileActionOpen(false);
                  onSelect?.();
                }}
                className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover text-left"
              >
                <SlidersHorizontal className="w-4 h-4 text-text-secondary shrink-0" />
                <span>{t('taskItem.options', '查看与编辑参数')}</span>
              </button>
              <button
                type="button"
                disabled={isInstanceRunning}
                onClick={() => {
                  setMobileActionOpen(false);
                  duplicateTask(instanceId, task.id);
                }}
                className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed text-left"
              >
                <Copy className="w-4 h-4 text-text-secondary shrink-0" />
                <span>{t('contextMenu.duplicateTask')}</span>
              </button>
              <button
                type="button"
                disabled={isInstanceRunning}
                onClick={() => {
                  setMobileActionOpen(false);
                  setEditName(task.customName || '');
                  setIsEditing(true);
                }}
                className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-45 disabled:cursor-not-allowed text-left"
              >
                <Pencil className="w-4 h-4 text-text-secondary shrink-0" />
                <span>{t('contextMenu.renameTask')}</span>
              </button>
              {canDelete && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileActionOpen(false);
                    if (!confirmBeforeDelete) {
                      removeTaskFromInstance(instanceId, task.id);
                      return;
                    }
                    setShowDeleteConfirm(true);
                  }}
                  className="w-full h-11 px-4 flex items-center gap-3 text-[13px] font-medium text-error hover:bg-error/10 text-left"
                >
                  <Trash2 className="w-4 h-4 shrink-0" />
                  <span>{t('contextMenu.deleteTask')}</span>
                </button>
              )}
            </div>
          </MobileSheet>
        )}

        {menuState.isOpen && (
          <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
        )}

        <ConfirmDialog
          open={showDeleteConfirm}
          title={t('taskItem.removeConfirmTitle')}
          message={t('taskItem.removeConfirmMessage')}
          cancelText={t('common.cancel')}
          confirmText={t('common.delete')}
          destructive
          onCancel={() => setShowDeleteConfirm(false)}
          onConfirm={() => {
            setShowDeleteConfirm(false);
            removeTaskFromInstance(instanceId, task.id);
          }}
        />
      </>
    );
  }

  return (
    <div
      ref={setRefs}
      style={style}
      onClick={desktopMode ? () => onSelect?.() : undefined}
      onContextMenu={handleContextMenu}
      className={clsx(
        'group rounded-xl border transition-all relative overflow-hidden',
        desktopMode && isSelected
          ? 'mp-row-selected border-transparent'
          : 'bg-bg-elevated border-border hover:border-border-strong',
        desktopMode && 'cursor-pointer',
        isDragging && 'shadow-lg opacity-50',
        (completedPeriod || isIncompatible) && 'opacity-55',
        taskRunStatus === 'running' && 'task-item-running',
        isAnimating && 'animate-task-slide-in',
      )}
    >
      {/* 任务状态指示器（左侧竖条） */}
      {taskRunStatus !== 'idle' && (
        <div
          className={clsx(
            'absolute left-0 top-0 bottom-0 w-1.5 transition-colors',
            getStatusIndicatorClass(),
          )}
          title={t(`taskItem.status.${taskRunStatus}`)}
        />
      )}

      {/* 任务头部 */}
      <div className="flex items-center gap-2 p-3">
        {/* 拖拽手柄 */}
        <div
          {...attributes}
          {...(canReorder ? listeners : {})}
          className={clsx(
            'p-1 rounded-lg',
            canReorder
              ? 'cursor-grab active:cursor-grabbing hover:bg-bg-hover'
              : 'cursor-not-allowed opacity-30',
          )}
        >
          <GripVertical className="w-4 h-4 text-text-muted" />
        </div>

        {/* 启用复选框 - 运行时或不兼容时禁用 */}
        <div
          onClick={(e) => e.stopPropagation()}
          className={clsx(
            'flex items-center relative',
            isInstanceRunning || isIncompatible ? 'opacity-50' : '',
          )}
          title={
            isIncompatible
              ? incompatibleReason
              : checkboxState === 'once'
                ? t('taskItem.runOnceHint')
                : undefined
          }
        >
          <TriStateCheckbox
            state={checkboxState}
            disabled={isInstanceRunning || isIncompatible}
            onClick={handleCheckboxClick}
            onContextMenu={handleCheckboxContextMenu}
          />
          {/* 不兼容警告图标 */}
          {isIncompatible && (
            <AlertCircle className="w-3.5 h-3.5 text-warning absolute -top-1 -right-1 pointer-events-none" />
          )}
        </div>

        {/* 任务名称 + 展开/摘要区域容器 */}
        <div
          className={clsx(
            'flex-1 min-w-0',
            desktopMode ? 'flex flex-col justify-center gap-0.5' : 'flex items-center',
          )}
        >
          {isEditing ? (
            <InlineNameEditor
              value={editName}
              onChange={setEditName}
              onSave={handleSaveEdit}
              onCancel={handleCancelEdit}
              placeholder={originalLabel}
            />
          ) : desktopMode ? (
            <>
              <div className="flex items-center gap-1.5 min-w-0">
                <button
                  type="button"
                  onClick={handleNameClick}
                  title={isIncompatible ? incompatibleReason : displayName}
                  className={clsx(
                    'min-w-0 text-left text-sm font-medium truncate rounded focus-visible:outline-2 focus-visible:outline-accent',
                    completedPeriod || isIncompatible
                      ? 'text-text-muted'
                      : task.enabled
                        ? 'text-text-primary'
                        : task.runOnce
                          ? 'text-accent'
                          : 'text-text-muted',
                  )}
                >
                  {displayName}
                </button>
                {periodLabel && (
                  <span
                    className="shrink-0 text-[11px] text-text-muted rounded-md bg-bg-panel px-1.5 py-0.5"
                    title={
                      accountError
                        ? t('taskItem.accountStateFailed', { error: accountError })
                        : completedPeriod
                          ? t('taskItem.accountSkipHint')
                          : t('taskItem.accountRecheckHint')
                    }
                  >
                    {accountError ? t('taskItem.accountStateFailedShort') : periodLabel}
                  </span>
                )}
                {redeemBadge && (
                  <span
                    className={clsx(
                      'shrink-0 text-[11px] rounded-md px-1.5 py-0.5 tabular-nums',
                      redeemBadge.pending
                        ? 'bg-accent/15 text-accent font-medium'
                        : 'bg-bg-panel text-text-muted',
                    )}
                    title={redeemBadge.tooltip}
                  >
                    {redeemBadge.label}
                  </span>
                )}
              </div>
              {isIncompatible ? (
                <span className="inline-flex items-center gap-1 text-xs text-warning truncate">
                  <AlertCircle className="w-3 h-3 shrink-0" />
                  <span className="truncate">{incompatibleReason}</span>
                </span>
              ) : (
                showOptionPreview &&
                optionPreviews.length > 0 && (
                  <p className="text-xs text-text-muted truncate">
                    {optionPreviews
                      .slice(0, 2)
                      .map((p) =>
                        p.type === 'switch'
                          ? `${stripInlineRichText(p.label)}: ${p.value}`
                          : `${stripInlineRichText(p.label)}: ${stripInlineRichText(p.value)}`,
                      )
                      .join(' · ')}
                  </p>
                )
              )}
            </>
          ) : (
            <>
              {/* 任务名称：桌面端单击聚焦右侧详情，移动端单击切换选中 */}
              <div
                className={clsx(
                  'flex items-center gap-1 min-w-0 overflow-hidden',
                  canExpand && !desktopMode && 'max-w-[45%] shrink-0',
                  !desktopMode && (isInstanceRunning || isIncompatible)
                    ? 'cursor-not-allowed'
                    : 'cursor-pointer',
                )}
                onClick={handleNameClick}
                title={
                  isIncompatible
                    ? incompatibleReason
                    : desktopMode
                      ? displayName
                      : t('taskItem.clickToToggle')
                }
              >
                <span
                  className={clsx(
                    'min-w-0 text-sm font-medium truncate',
                    completedPeriod || isIncompatible ? 'text-text-muted' : task.enabled
                      ? 'text-text-primary'
                      : task.runOnce
                        ? 'text-accent'
                        : 'text-text-muted',
                  )}
                >
                  {displayName}
                </span>
                {periodLabel && (
                  <span className="shrink-0 text-[11px] text-text-muted rounded-lg bg-bg-tertiary px-1.5 py-0.5"
                    title={accountError ? t('taskItem.accountStateFailed', { error: accountError }) : completedPeriod ? t('taskItem.accountSkipHint') : t('taskItem.accountRecheckHint')}>
                    {accountError ? t('taskItem.accountStateFailedShort') : periodLabel}
                  </span>
                )}
                {redeemBadge && (
                  <span
                    className={clsx(
                      'shrink-0 text-[11px] rounded-lg px-1.5 py-0.5 tabular-nums',
                      redeemBadge.pending
                        ? 'bg-accent/15 text-accent font-medium'
                        : 'bg-bg-tertiary text-text-muted',
                    )}
                    title={redeemBadge.tooltip}
                  >
                    {redeemBadge.label}
                  </span>
                )}
                {task.customName && (
                  <span className="min-w-0 truncate text-xs text-text-muted">
                    ({originalLabel})
                  </span>
                )}
              </div>

              {/* 不带选项的任务：直接显示不兼容警告 */}
              {!canExpand && isIncompatible && (
                <div className="flex-1 flex items-center gap-1.5 mx-2 overflow-hidden">
                  <Tooltip content={supportedControllerHint || undefined}>
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs text-warning">
                      <AlertCircle className="w-3 h-3" />
                      {incompatibleReason}
                    </span>
                  </Tooltip>
                </div>
              )}

              {/* 展开/折叠点击区域（桌面端仅做摘要展示与选中引导，不展开行内手风琴） */}
              {canExpand && (
                <div
                  onClick={(e) => {
                    if (desktopMode) {
                      e.stopPropagation();
                      onSelect?.();
                    } else {
                      toggleTaskExpanded(instanceId, task.id);
                    }
                  }}
                  className="flex-1 min-w-0 flex items-center self-stretch min-h-[28px] cursor-pointer"
                  title={
                    desktopMode
                      ? undefined
                      : task.expanded
                        ? t('taskItem.collapse')
                        : t('taskItem.expand')
                  }
                >
                  {/* 选项预览标签 */}
                  {(desktopMode || !task.expanded) && (
                    <div className="flex-1 min-w-0 flex flex-wrap items-center gap-x-1.5 gap-y-1 mx-2 py-0.5">
                      {isIncompatible ? (
                        <Tooltip content={supportedControllerHint || undefined}>
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs text-warning">
                            <AlertCircle className="w-3 h-3" />
                            {incompatibleReason}
                          </span>
                        </Tooltip>
                      ) : (
                        showOptionPreview &&
                        optionPreviews.length > 0 &&
                        optionPreviews.slice(0, desktopMode ? 2 : optionPreviews.length).map((preview) => (
                          <OptionPreviewTag
                            key={preview.key}
                            label={preview.label}
                            value={preview.value}
                            type={preview.type}
                          />
                        ))
                      )}
                    </div>
                  )}
                  {/* 展开/折叠箭头 */}
                  {!desktopMode && (
                    <div className="flex shrink-0 items-center justify-end pl-2 ml-auto">
                      <ChevronRight
                        className={clsx(
                          'w-4 h-4 text-text-secondary transition-transform duration-150 ease-out',
                          task.expanded && 'rotate-90',
                        )}
                      />
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* 单独运行与从此处运行 */}
        {!isEditing && (
          <div className="flex shrink-0 items-center gap-0.5">
            {([[Play, t('contextMenu.runSingleTask'), handleRunSingle], [ChevronsDown, t('contextMenu.runFromHere'), handleRunFromHere]] as const).map(([Icon, label, run]) =>
              <Tooltip key={label} content={label}>
                <button type="button" aria-label={label} disabled={isInstanceRunning || isIncompatible}
                  onClick={(event) => { event.stopPropagation(); void run(); }}
                  className="rounded-lg p-1 text-text-muted transition-colors hover:bg-accent/10 hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-muted">
                  <Icon className="h-4 w-4" />
                </button>
              </Tooltip>)}
          </div>
        )}

        {/* 删除按钮 - hover 时显示，运行时隐藏 */}
        {!isEditing && canDelete && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              if (!confirmBeforeDelete) {
                removeTaskFromInstance(instanceId, task.id);
                return;
              }
              setShowDeleteConfirm(true);
            }}
            className={clsx(
              'p-1 rounded-lg opacity-0 group-hover:opacity-100 transition-all',
              'text-text-muted hover:bg-error/10 hover:text-error',
            )}
            title={t('taskItem.remove')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* 展开面板（描述和/或选项）- 桌面分栏模式下移至右侧 TaskDetailPanel */}
      {canExpand && !desktopMode && (
        <div
          className="grid transition-[grid-template-rows] duration-150 ease-out"
          style={{ gridTemplateRows: task.expanded ? '1fr' : '0fr' }}
        >
          <div className={clsx('min-h-0', task.expanded ? 'overflow-visible' : 'overflow-hidden')}>
            <div className="border-t border-border bg-bg-primary px-4 py-3 rounded-b-xl">
              {hasDescription && (
                <div className={clsx((hasOptions || isIncompatible) && 'mb-3')}>
                  <DescriptionContent
                    html={resolvedDescription.html}
                    loading={resolvedDescription.loading}
                    type={resolvedDescription.type}
                    loaded={resolvedDescription.loaded}
                    error={resolvedDescription.error}
                  />
                </div>
              )}
              {/* 不兼容提示 - 独立于选项列表显示 */}
              {isIncompatible && (
                <Tooltip content={supportedControllerHint || undefined}>
                  <div
                    className={clsx(
                      'flex items-center gap-1.5 px-2 py-1.5 rounded-lg bg-warning/10 text-warning text-xs',
                      hasOptions && 'mb-3',
                    )}
                  >
                    <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                    <span>{incompatibleReason}</span>
                  </div>
                </Tooltip>
              )}
              {/* 选项列表 - 仅在有选项时显示 */}
              {hasOptions && (
                <OptionListRenderer
                  instanceId={instanceId}
                  taskId={task.id}
                  optionKeys={taskDef.option || []}
                  optionValues={task.optionValues}
                  disabled={!canEditOptions || isIncompatible}
                  currentControllerName={currentControllerName}
                  currentResourceName={currentResourceName}
                />
              )}
              {isRedeemTask && (
                <RedeemCodesPanel
                  compact
                  customCodesText={redeemCustomCodesText}
                  disabled={!canEditOptions || isIncompatible}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* 右键菜单 */}
      {menuState.isOpen && (
        <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
      )}

      {/* 删除确认弹窗 */}
      <ConfirmDialog
        open={showDeleteConfirm}
        title={t('taskItem.removeConfirmTitle')}
        message={t('taskItem.removeConfirmMessage')}
        cancelText={t('common.cancel')}
        confirmText={t('common.delete')}
        destructive
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={() => {
          setShowDeleteConfirm(false);
          removeTaskFromInstance(instanceId, task.id);
        }}
      />
    </div>
  );
}

/**
 * 桌面端右侧内联任务详情面板（与 TaskItem 共用 OptionListRenderer / DescriptionContent，
 * 而 pending 热更新监听仍稳定留在 TaskItem 行内，切换焦点不影响下发）。
 */
export function TaskDetailPanel({
  instanceId,
  task,
  runElapsedSec = 0,
  runProgress = null,
}: {
  instanceId: string;
  task: SelectedTask | null;
  runElapsedSec?: number;
  runProgress?: { currentIndex: number; completed: number; total: number } | null;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [descOpen, setDescOpen] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const {
    projectInterface,
    resolveI18nText,
    language,
    instanceTaskRunStatus,
    instances,
    basePath,
    interfaceTranslations,
    globalOptionValues,
    instanceLogs,
    removeTaskFromInstance,
    confirmBeforeDelete,
  } = useAppStore(
    useShallow((state) => ({
      projectInterface: state.projectInterface,
      resolveI18nText: state.resolveI18nText,
      language: state.language,
      instanceTaskRunStatus: state.instanceTaskRunStatus,
      instances: state.instances,
      basePath: state.basePath,
      interfaceTranslations: state.interfaceTranslations,
      globalOptionValues: state.globalOptionValues,
      instanceLogs: state.instanceLogs,
      removeTaskFromInstance: state.removeTaskFromInstance,
      confirmBeforeDelete: state.confirmBeforeDelete,
    })),
  );

  // Reset inline description disclosure when switching focused task
  useEffect(() => {
    setDescOpen(false);
  }, [task?.id]);

  const langKey = getInterfaceLangKey(language);
  const translations = interfaceTranslations[langKey];
  const instance = instances.find((i) => i.id === instanceId);
  const isInstanceRunning = instance?.isRunning || false;
  const taskRunStatus: TaskRunStatus = task
    ? instanceTaskRunStatus[instanceId]?.[task.id] || 'idle'
    : 'idle';

  const isMxuTask = task ? isMxuSpecialTask(task.taskName) : false;
  const isPretask = task ? isPretaskName(task.taskName) : false;
  const mxuSpecialTask = task && isMxuTask ? getMxuSpecialTask(task.taskName) : null;
  const pretaskItem =
    task && isPretask ? getPretaskItem(projectInterface, task.taskName) : undefined;
  const taskDef = !task
    ? undefined
    : isMxuTask
      ? mxuSpecialTask?.taskDef
      : isPretask
        ? pretaskItem
          ? buildPretaskDef(pretaskItem)
          : undefined
        : projectInterface?.task.find((item) => item.name === task.taskName);

  const rawDescription = isMxuTask
    ? taskDef?.description
      ? t(taskDef.description)
      : undefined
    : taskDef?.description;
  const resolvedDescription = useResolvedContent(rawDescription, basePath, translations);
  const plainDescription = useMemo(() => {
    if (!resolvedDescription.html) return '';
    return resolvedDescription.html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }, [resolvedDescription.html]);
  const latestLogMessage = useMemo(() => {
    const logs = instanceLogs[instanceId] || [];
    for (let i = logs.length - 1; i >= 0; i--) {
      const msg = logs[i]?.message?.trim();
      if (msg) return msg;
    }
    return '';
  }, [instanceLogs, instanceId]);

  if (!task) {
    return (
      <div className="flex-1 min-h-0 flex flex-col items-center justify-center px-8 text-center text-text-muted">
        <p className="text-sm">{t('redesign.task.selectHint')}</p>
      </div>
    );
  }

  const currentControllerName = instance?.controllerName || projectInterface?.controller[0]?.name;
  const currentResourceName = instance?.resourceName || projectInterface?.resource[0]?.name;
  const isControllerIncompatible = !isControllerAllowed(taskDef, currentControllerName, 'allow');
  const isResourceIncompatible = !isResourceAllowed(taskDef, currentResourceName, 'allow');
  const isBackgroundMode = isBackgroundModeEnabled(globalOptionValues, projectInterface);
  const isBackgroundIncompatible = !isTaskBackgroundAllowed(task.taskName, isBackgroundMode);
  const isIncompatible =
    isControllerIncompatible || isResourceIncompatible || isBackgroundIncompatible;

  const incompatibleReasons: string[] = [];
  if (isControllerIncompatible) incompatibleReasons.push(t('taskItem.incompatibleController'));
  if (isResourceIncompatible) incompatibleReasons.push(t('taskItem.incompatibleResource'));
  if (isBackgroundIncompatible) incompatibleReasons.push(t('taskRuntime.foregroundOnly'));

  const originalLabel = isMxuTask
    ? t(taskDef?.label || task.taskName)
    : resolveI18nText(taskDef?.label, langKey) || task.taskName;
  const displayName = task.customName || originalLabel;
  const taskDocsPath = getTaskDocsPath(task.taskName);
  const hasOptions = Boolean(taskDef?.option && taskDef.option.length > 0);
  const hasDescription = Boolean(rawDescription);
  const canEditOptions =
    !isInstanceRunning || taskRunStatus === 'idle' || taskRunStatus === 'pending';
  const elapsedLabel = `${String(Math.floor(runElapsedSec / 60)).padStart(2, '0')}:${String(runElapsedSec % 60).padStart(2, '0')}`;
  const isDetailRunBlocked =
    isInstanceRunning ||
    isIncompatible ||
    instances.some((i) => i.id !== instanceId && i.isRunning);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-3 py-4 md:px-5 md:py-5 lg:px-8 lg:py-6 @container">
      <div className="w-full flex flex-col gap-4 md:gap-5">
        {isMobile && (
          <div className="grid grid-cols-[1fr_1fr_auto] gap-1.5 p-1.5 rounded-[10px] border border-border bg-bg-panel/70">
            <button
              type="button"
              disabled={isDetailRunBlocked}
              onClick={() => instance && void taskStartService.start(instance, { singleTaskId: task.id })}
              className="h-8 px-2.5 rounded-[6px] border border-border-strong bg-bg-elevated text-xs font-semibold text-text-primary inline-flex items-center justify-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed hover:bg-bg-hover transition-colors"
            >
              <Play className="w-3.5 h-3.5 text-accent shrink-0" />
              <span className="truncate">{t('contextMenu.runSingleTask')}</span>
            </button>
            <button
              type="button"
              disabled={isDetailRunBlocked}
              onClick={() => instance && void taskStartService.start(instance, { startFromTaskId: task.id })}
              className="h-8 px-2.5 rounded-[6px] border border-border-strong bg-bg-elevated text-xs font-semibold text-text-primary inline-flex items-center justify-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed hover:bg-bg-hover transition-colors"
            >
              <ChevronsDown className="w-3.5 h-3.5 text-accent shrink-0" />
              <span className="truncate">{t('contextMenu.runFromHere')}</span>
            </button>
            <button
              type="button"
              disabled={isInstanceRunning}
              onClick={() => {
                if (!confirmBeforeDelete) {
                  removeTaskFromInstance(instanceId, task.id);
                  return;
                }
                setShowDeleteConfirm(true);
              }}
              aria-label={t('taskItem.remove')}
              title={t('taskItem.remove')}
              className="w-8 h-8 rounded-[6px] border border-error/30 bg-bg-elevated text-error inline-flex items-center justify-center disabled:opacity-45 disabled:cursor-not-allowed hover:bg-error/10 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
        {/* Artideck 02a / 02b flat task header with 42px medallion + collapsible description */}
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <TaskMedallion taskName={task.taskName} size="lg" />
            <div className="min-w-0">
              <div className={clsx('flex items-center gap-2 min-w-0', taskRunStatus === 'failed' && 'flex-wrap')}>
                <h2 className="text-[18px] font-semibold leading-6 tracking-[-0.01em] text-text-primary truncate">
                  {displayName}
                </h2>
                {taskRunStatus !== 'idle' && (
                  <span
                    className={clsx(
                      'mp-pill shrink-0',
                      taskRunStatus === 'running'
                        ? 'mp-pill-accent'
                        : taskRunStatus === 'succeeded'
                          ? 'mp-pill-ok'
                          : taskRunStatus === 'failed'
                            ? 'mp-pill-danger'
                            : 'mp-pill-neutral',
                    )}
                  >
                    {t(`taskItem.status.${taskRunStatus}`)}
                  </span>
                )}
                {taskRunStatus === 'failed' && (
                  <FailureFeedbackButton
                    instanceId={instanceId}
                    source={{ selectedTaskId: task.id, taskName: task.taskName }}
                  />
                )}
              </div>
              <p className="text-[13px] text-text-secondary truncate mt-0.5 max-w-[64ch]">
                {!canEditOptions
                  ? t('taskItem.readonlyWhileRunning')
                  : plainDescription ||
                    (task.customName
                      ? originalLabel
                      : hasOptions
                        ? t('taskItem.options', '任务参数')
                        : t('redesign.task.noOptions'))}
              </p>
            </div>
          </div>

          <div className="shrink-0 flex items-center gap-1">
            <button
              type="button"
              data-testid="task-detail-docs-link"
              onClick={() => void openDocsPage(taskDocsPath, language)}
              title={t('docs.openTutorialHint', '在文档中心查看对应教程')}
              className="inline-flex items-center gap-1 text-[13px] font-medium text-text-secondary hover:text-text-primary px-2 py-1 rounded-[6px] hover:bg-bg-hover transition-colors"
            >
              <BookOpen className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{t('docs.tutorial', '教程文档')}</span>
              <ExternalLink className="w-3 h-3 opacity-70 shrink-0" aria-hidden="true" />
            </button>
            {hasDescription && (
              <button
                type="button"
                onClick={() => setDescOpen((prev) => !prev)}
                aria-expanded={descOpen}
                className="inline-flex items-center gap-1 text-[13px] font-medium text-text-secondary hover:text-text-primary px-2 py-1 rounded-[6px] hover:bg-bg-hover transition-colors"
              >
                <span>{t('taskItem.usageGuide', '使用说明')}</span>
                <ChevronDown
                  className={clsx(
                    'w-3.5 h-3.5 transition-transform duration-150',
                    descOpen && 'rotate-180',
                  )}
                />
              </button>
            )}
          </div>
        </div>

        {/* Collapsible description disclosure */}
        {hasDescription && descOpen && (
          <div className="rounded-[10px] border border-border bg-bg-panel/70 px-4 py-3">
            <DescriptionContent
              html={resolvedDescription.html}
              loading={resolvedDescription.loading}
              type={resolvedDescription.type}
              loaded={resolvedDescription.loaded}
              error={resolvedDescription.error}
            />
          </div>
        )}

        {/* Artideck 02b live running telemetry strip between hairlines (Mobile deduplicates progress/elapsed already in subbar) */}
        {isInstanceRunning && runProgress && (
          isMobile ? (
            <div className="py-2.5 border-y border-border min-w-0">
              <div className="text-[12px] text-text-muted">{t('taskItem.currentStep')}</div>
              <div className="text-[14px] font-semibold text-text-primary truncate mt-1">
                {latestLogMessage ||
                  (taskRunStatus !== 'idle' ? t(`taskItem.status.${taskRunStatus}`) : displayName)}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 @[440px]:grid-cols-3 gap-4 py-3.5 border-y border-border">
              <div className="min-w-0">
                <div className="text-[12px] text-text-muted">{t('taskItem.currentStep')}</div>
                <div className="text-[14px] font-semibold text-text-primary truncate mt-1">
                  {latestLogMessage ||
                    (taskRunStatus !== 'idle' ? t(`taskItem.status.${taskRunStatus}`) : displayName)}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[12px] text-text-muted">{t('taskItem.queueProgress')}</div>
                <div className="text-[15px] font-semibold text-text-primary tabular-nums mt-1">
                  {t('taskItem.queueProgressValue', { current: runProgress.currentIndex, total: runProgress.total })}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[12px] text-text-muted">{t('taskItem.elapsedDuration')}</div>
                <div className="text-[15px] font-semibold font-mono text-text-primary tabular-nums mt-1">
                  {elapsedLabel}
                </div>
              </div>
            </div>
          )
        )}

        {isIncompatible && (
          <div className="flex items-center gap-2 px-3 py-2 rounded-[8px] bg-warning/10 border border-warning/30 text-warning text-xs">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{incompatibleReasons.join(', ')}</span>
          </div>
        )}

        {/* Chapter 8 Mode 1: Zero-indent elevated white option card (.mp-card) */}
        {hasOptions ? (
          <div
            className={clsx(
              'mp-card px-4 py-2 [&_select]:max-w-full [&_input]:max-w-full',
              !canEditOptions && 'opacity-75',
            )}
          >
            <OptionListRenderer
              instanceId={instanceId}
              taskId={task.id}
              optionKeys={taskDef?.option || []}
              optionValues={task.optionValues}
              disabled={!canEditOptions || isIncompatible}
              currentControllerName={currentControllerName}
              currentResourceName={currentResourceName}
            />
          </div>
        ) : (
          !hasDescription && (
            <div className="rounded-[8px] border border-border bg-bg-elevated px-4 py-5 text-center space-y-1">
              <p className="text-[13px] font-semibold text-text-primary">
                {t('taskItem.noExtraParams', { name: displayName })}
              </p>
              <p className="text-xs text-text-muted">{t('redesign.task.noOptions')}</p>
            </div>
          )
        )}

        {task.taskName === 'redeem_codes' && (
          <RedeemCodesPanel
            customCodesText={
              task.optionValues?.Redeem_Codes?.type === 'input'
                ? String(task.optionValues.Redeem_Codes.values?.codes ?? '')
                : ''
            }
            disabled={!canEditOptions || isIncompatible}
          />
        )}
      </div>
      <ConfirmDialog
        open={showDeleteConfirm}
        title={t('taskItem.removeConfirmTitle')}
        message={t('taskItem.removeConfirmMessage')}
        cancelText={t('common.cancel')}
        confirmText={t('common.delete')}
        destructive
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={() => {
          setShowDeleteConfirm(false);
          removeTaskFromInstance(instanceId, task.id);
        }}
      />
    </div>
  );
}
