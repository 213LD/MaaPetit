import { migrateSharedTab } from '@/utils/spotFishingMigration';
import { useCallback, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  DragEndEvent,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import {
  ListTodo,
  Plus,
  CheckSquare,
  Square,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Loader2,
  Share2,
  ClipboardPaste,
  Copy,
  FileText,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { isTaskAvailable } from '@/utils/developerTasks';
import { TaskItem } from './TaskItem';
import { ActionItem } from './ActionItem';
import { ContextMenu, useContextMenu, type MenuItem } from './ContextMenu';
import type { SavedTask } from '@/types/config';
import type { PresetItem } from '@/types/interface';
import { getInterfaceLangKey } from '@/i18n';
import { useResolvedContent } from '@/services/contentResolver';
import {
  exportWithToast,
  exportFileWithToast,
  importTabConfigFromClipboard,
  importTabConfigFromFile,
  getImportErrorType,
} from '@/utils/tabExportImport';
import { generateId, initializeAllOptionValues, sanitizeOptionValues } from '@/stores/helpers';
import { decryptPasswordOptionValues } from '@/utils/passwordOptionValues';
import {
  hasLegacyUnidentifiedLockedPreAction,
  stripPlaintextSecretsForDegradedImport,
} from '@/utils/lockedSecrets';
import { isPretaskName } from '@/types/pretasks';
import { loggers } from '@/utils/logger';
import { toast } from 'sonner';
import clsx from 'clsx';
import { getAllMxuSpecialTasks, getAllMxuSpecialTasksOptions } from '@/types/specialTasks.ts';

const DEFAULT_INSTANCE_PREFIXES = ['配置', '設定', 'Config', '구성'] as const;

/**
 * 仅当实例仍为系统默认编号名（如「配置 1」「Config 2」）且目标预设名未与其他实例冲突时，
 * 才在套用预设时自动重命名，避免覆盖用户自定义名称或产生重名标签页。
 */
export function shouldAutoRenameInstanceOnPreset(params: {
  currentName: string;
  targetName: string;
  defaultPrefixes: readonly string[];
  otherInstanceNames: readonly string[];
}): boolean {
  const { currentName, targetName, defaultPrefixes, otherInstanceNames } = params;
  const trimmedCurrent = currentName.trim();
  const trimmedTarget = targetName.trim();
  if (!trimmedCurrent || !trimmedTarget || trimmedCurrent === trimmedTarget) return false;

  const isDefaultName = defaultPrefixes.some((prefix) => {
    const escaped = prefix.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escaped) return false;
    return new RegExp(`^${escaped}\\s+\\d+$`).test(trimmedCurrent);
  });
  if (!isDefaultName) return false;

  return !otherInstanceNames.some((name) => name.trim() === trimmedTarget);
}

/** 单个预设卡片 */
function PresetCard({
  preset,
  disabled = false,
  onApply,
}: {
  preset: PresetItem;
  disabled?: boolean;
  onApply: () => void;
}) {
  const { resolveI18nText, language, basePath, interfaceTranslations } = useAppStore(
    useShallow((state) => ({
      resolveI18nText: state.resolveI18nText,
      language: state.language,
      basePath: state.basePath,
      interfaceTranslations: state.interfaceTranslations,
    })),
  );
  const { t } = useTranslation();
  const langKey = getInterfaceLangKey(language);
  const translations = interfaceTranslations[langKey];

  const label = resolveI18nText(preset.label, langKey) || preset.name;
  const resolvedDescription = useResolvedContent(
    preset.description ? resolveI18nText(preset.description, langKey) : undefined,
    basePath,
    translations,
  );

  const enabledCount = preset.task.filter((t) => t.enabled !== false).length;
  const totalCount = preset.task.length;

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onApply}
      className={clsx(
        'w-full h-full text-left p-3.5 rounded-[10px] border border-border flex flex-col justify-start',
        'bg-bg-elevated transition-colors group',
        disabled
          ? 'opacity-50 cursor-not-allowed'
          : 'hover:bg-bg-hover hover:border-accent/60 cursor-pointer',
      )}
    >
      <div className="w-full flex items-center gap-2 mb-1.5">
        <Sparkles className="w-3.5 h-3.5 text-accent shrink-0" />
        <span className="text-[13.5px] font-medium text-text-primary truncate">{label}</span>
        <span className="text-[11.5px] text-text-muted ml-auto shrink-0 tabular-nums">
          {enabledCount}/{totalCount} {t('preset.taskCount')}
        </span>
      </div>
      {resolvedDescription.html ? (
        <div
          className="text-xs leading-5 text-text-secondary line-clamp-2 [&_p]:my-0"
          dangerouslySetInnerHTML={{ __html: resolvedDescription.html }}
        />
      ) : resolvedDescription.loading ? (
        <div className="flex items-center gap-1 text-xs text-text-muted">
          <Loader2 className="w-3 h-3 animate-spin" />
        </div>
      ) : null}
    </button>
  );
}

/** 导入按钮 */
function useImportConfigActions(instanceId: string) {
  const {
    projectInterface,
    updateInstance,
    renameInstance,
    setSelectedController,
    setSelectedResource,
  } = useAppStore(
    useShallow((state) => ({
      projectInterface: state.projectInterface,
      updateInstance: state.updateInstance,
      renameInstance: state.renameInstance,
      setSelectedController: state.setSelectedController,
      setSelectedResource: state.setSelectedResource,
    })),
  );
  const { t } = useTranslation();

  const handleImport = async (source: 'clipboard' | 'file') => {
    const projectName = projectInterface?.name;
    if (!projectName || !projectInterface || !instanceId) return;

    try {
      const result =
        source === 'file'
          ? await importTabConfigFromFile(projectName)
          : await importTabConfigFromClipboard(projectName);
      if (!result) return;

      const { tabName } = result;
      const migration = migrateSharedTab(result.payload, useAppStore.getState(), instanceId);
      const { payload } = migration;

      const specialTaskDefs = getAllMxuSpecialTasks().map((t) => t.taskDef);
      const specialTaskOptions = getAllMxuSpecialTasksOptions();
      const mergedDefs = [...projectInterface.task, ...specialTaskDefs];
      const mergedOptions = { ...projectInterface.option, ...specialTaskOptions };

      const importedTasks = payload.selectedTasks
        .map((task) => {
          const taskDef = mergedDefs.find((t) => t.name === task.taskName);
          if (!taskDef) {
            loggers.config.warn(
              `导入标签页配置时，任务 "${task.taskName}" 在当前 Project Interface 中不存在，已跳过`,
            );
            return null;
          }

          const cleanedValues = mergedOptions
            ? decryptPasswordOptionValues(
                sanitizeOptionValues(task.optionValues, mergedOptions),
                mergedOptions,
                projectName,
              )
            : {};
          const mergedValues =
            taskDef.option && mergedOptions
              ? initializeAllOptionValues(taskDef.option, mergedOptions, { ...cleanedValues })
              : cleanedValues;

          return {
            ...task,
            id: generateId(),
            optionValues: mergedValues,
            expanded: true,
          };
        })
        .filter((task): task is SavedTask & { expanded: boolean } => task !== null);

      const degradedImport =
        useAppStore.getState().lockedSecrets.length > 0
          ? stripPlaintextSecretsForDegradedImport(importedTasks, payload.preActions, mergedOptions)
          : { tasks: importedTasks, preActions: payload.preActions, stripped: false };

      // 任务写入后 PresetSelector 自动消失，无需调用 skipPreset（避免触发 showAddTaskPanel）
      updateInstance(instanceId, {
        selectedTasks: degradedImport.tasks,
        ...(payload.controllerName !== undefined && {
          controllerName: payload.controllerName,
        }),
        ...(payload.resourceName !== undefined && {
          resourceName: payload.resourceName,
        }),
        preActions: degradedImport.preActions,
        ...(migration.migrated && { schedulePolicies: migration.schedulePolicies }),
      });
      if (degradedImport.stripped) {
        toast.warning(t('config.lockedImportSecretsStripped'));
      }

      if (payload.controllerName) {
        setSelectedController(instanceId, payload.controllerName);
      }
      if (payload.resourceName) {
        setSelectedResource(instanceId, payload.resourceName);
      }

      const displayName = tabName || t('instance.defaultName');
      renameInstance(instanceId, tabName);
      if (migration.migrated) {
        toast.warning(t('config.spotFishingRetired', { names: displayName }));
      } else {
        toast.success(t('preset.importSuccess'));
      }
    } catch (err) {
      const errorType = getImportErrorType(err);
      if (errorType === 'project_mismatch') {
        toast.error(t('preset.importProjectMismatch'));
      } else if (errorType === 'unsupported_version') {
        toast.error(t('preset.importVersionUnsupported', { projectName }));
      } else {
        toast.error(t('preset.importFailed'));
      }
    }
  };

  return {
    importFromClipboard: () => handleImport('clipboard'),
    importFromFile: () => handleImport('file'),
  };
}

/** 轻量导入配置按钮组（用于窄队列栏或无预设兜底） */
function ImportConfigButton({
  instanceId,
  disabled = false,
}: {
  instanceId: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const { importFromClipboard, importFromFile } = useImportConfigActions(instanceId);

  return (
    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
      <button
        type="button"
        disabled={disabled}
        onClick={importFromClipboard}
        className="inline-flex items-center gap-1.5 text-xs text-text-muted hover:text-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
      >
        <ClipboardPaste className="w-3.5 h-3.5 shrink-0" />
        <span>{t('preset.importConfig')}</span>
      </button>
      <button
        type="button"
        disabled={disabled}
        onClick={importFromFile}
        className="inline-flex items-center gap-1.5 text-xs text-text-muted hover:text-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
      >
        <FileText className="w-3.5 h-3.5 shrink-0" />
        <span>{t('preset.importConfigFromFile')}</span>
      </button>
    </div>
  );
}

/** 空白实例引导页：桌面端渲染于右侧宽画布，移动端单列内联渲染 */
export function EmptyInstanceGuide({
  instanceId,
  variant = 'pane',
  disabled = false,
  onAddTask,
}: {
  instanceId: string;
  variant?: 'pane' | 'inline';
  disabled?: boolean;
  onAddTask: () => void;
}) {
  const { projectInterface, instances, applyPreset, renameInstance, resolveI18nText, language } =
    useAppStore(
      useShallow((state) => ({
        projectInterface: state.projectInterface,
        instances: state.instances,
        applyPreset: state.applyPreset,
        renameInstance: state.renameInstance,
        resolveI18nText: state.resolveI18nText,
        language: state.language,
      })),
    );
  const { t } = useTranslation();
  const { importFromClipboard, importFromFile } = useImportConfigActions(instanceId);
  const langKey = getInterfaceLangKey(language);

  const presets = projectInterface?.preset ?? [];
  const hasPresets = presets.length > 0;
  const currentInstance = instances.find((i) => i.id === instanceId);

  const handleApplyPreset = (preset: PresetItem) => {
    if (disabled) return;
    applyPreset(instanceId, preset.name);
    const presetDisplayName = resolveI18nText(preset.label, langKey) || preset.name;
    if (
      currentInstance &&
      shouldAutoRenameInstanceOnPreset({
        currentName: currentInstance.name,
        targetName: presetDisplayName,
        defaultPrefixes: [t('instance.defaultName'), ...DEFAULT_INSTANCE_PREFIXES],
        otherInstanceNames: instances
          .filter((i) => i.id !== instanceId)
          .map((i) => i.name),
      })
    ) {
      renameInstance(instanceId, presetDisplayName);
    }
  };

  const innerContent = (
    <div
      className={clsx(
        'w-full flex flex-col items-center gap-5',
        variant === 'pane' ? 'my-auto mx-auto max-w-[600px]' : 'max-w-md mx-auto',
      )}
    >
      <div className="flex flex-col items-center text-center gap-1.5">
        <div className="w-11 h-11 rounded-[12px] bg-[var(--mp-accent-soft)] text-accent inline-flex items-center justify-center mb-1">
          <ListTodo className="w-5 h-5" />
        </div>
        <h2 className="text-[16px] font-semibold text-text-primary">{t('preset.emptyTitle')}</h2>
        <p className="text-[13px] text-text-secondary max-w-[42ch] leading-5">
          {hasPresets ? t('preset.emptySubtitle') : t('preset.emptySubtitleNoPreset')}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2.5">
        <button
          type="button"
          disabled={disabled}
          onClick={onAddTask}
          className="mp-btn mp-btn-primary whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4 shrink-0" />
          <span>{t('taskList.addTask')}</span>
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={importFromClipboard}
          className="mp-btn whitespace-nowrap shrink-0"
        >
          <ClipboardPaste className="w-3.5 h-3.5 shrink-0 text-text-secondary" />
          <span>{t('preset.importConfig')}</span>
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={importFromFile}
          className="mp-btn whitespace-nowrap shrink-0"
        >
          <FileText className="w-3.5 h-3.5 shrink-0 text-text-secondary" />
          <span>{t('preset.importConfigFromFile')}</span>
        </button>
      </div>

      {hasPresets && (
        <div className="w-full space-y-3 pt-1">
          <div className="flex items-center gap-3">
            <div className="h-px flex-1 bg-border" />
            <span className="text-[12px] font-medium text-text-muted whitespace-nowrap">
              {t('preset.applyPresetDivider')}
            </span>
            <div className="h-px flex-1 bg-border" />
          </div>
          <div
            className={clsx(
              'grid gap-2.5',
              variant === 'pane' ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1',
            )}
          >
            {presets.map((preset) => (
              <PresetCard
                key={preset.name}
                preset={preset}
                disabled={disabled}
                onApply={() => handleApplyPreset(preset)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );

  if (variant === 'pane') {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto px-6 py-6 flex flex-col">
        {innerContent}
      </div>
    );
  }

  return <div className="w-full px-3 py-5 flex flex-col">{innerContent}</div>;
}

export interface TaskListProps {
  desktopMode?: boolean;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
}

export function TaskList({
  desktopMode = false,
  selectedTaskId = null,
  onSelectTask,
}: TaskListProps = {}) {
  const { t } = useTranslation();
  const {
    instance,
    reorderTasks,
    reorderPreActions,
    selectAllTasks,
    collapseAllTasks,
    setShowAddTaskPanel,
    showAddTaskPanel,
    lastAddedTaskId,
    clearLastAddedTaskId,
    projectInterface,
    devMode,
  } = useAppStore(
    useShallow((state) => ({
      // 直接派生当前实例，保证实例切换或实例内容变化时重新渲染
      instance: state.instances.find((i) => i.id === state.activeInstanceId) || null,
      reorderTasks: state.reorderTasks,
      reorderPreActions: state.reorderPreActions,
      selectAllTasks: state.selectAllTasks,
      collapseAllTasks: state.collapseAllTasks,
      setShowAddTaskPanel: state.setShowAddTaskPanel,
      showAddTaskPanel: state.showAddTaskPanel,
      lastAddedTaskId: state.lastAddedTaskId,
      clearLastAddedTaskId: state.clearLastAddedTaskId,
      projectInterface: state.projectInterface,
      devMode: state.devMode,
    })),
  );

  const isInstanceRunning = instance?.isRunning || false;
  const { state: menuState, showAt: showMenuAt, hide: hideMenu } = useContextMenu();
  const { importFromClipboard, importFromFile } = useImportConfigActions(instance?.id ?? '');

  // 滚动容器引用
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // 当添加新任务后自动滚动到底部
  useEffect(() => {
    if (lastAddedTaskId && scrollContainerRef.current) {
      // 使用 requestAnimationFrame 确保 DOM 已更新
      requestAnimationFrame(() => {
        // 使用 instant 避免与任务入场动画冲突产生视觉跳动
        scrollContainerRef.current?.scrollTo({
          top: scrollContainerRef.current.scrollHeight,
          behavior: 'instant',
        });
      });
      // 清除标记，避免重复触发
      clearLastAddedTaskId();
    }
  }, [lastAddedTaskId, clearLastAddedTaskId]);

  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(TouchSensor, {
      activationConstraint: {
        delay: 250,
        tolerance: 6,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  // 禁止 X 方向拖动，仅允许垂直排序
  const restrictHorizontalMovement: Modifier = ({ transform }) => ({
    ...transform,
    x: 0,
  });

  const handleDragEnd = (event: DragEndEvent) => {
    if (isInstanceRunning) return;
    const { active, over } = event;
    if (over && active.id !== over.id && instance) {
      const oldIndex = instance.selectedTasks.findIndex((t) => t.id === active.id);
      const newIndex = instance.selectedTasks.findIndex((t) => t.id === over.id);
      if (oldIndex < 0 || newIndex < 0) return;
      reorderTasks(instance.id, oldIndex, newIndex);
    }
  };

  const handlePreActionDragEnd = (event: DragEndEvent) => {
    if (isInstanceRunning) return;
    if (
      instance &&
      hasLegacyUnidentifiedLockedPreAction(useAppStore.getState().lockedSecrets, instance.id)
    ) {
      return;
    }
    const { active, over } = event;
    if (over && active.id !== over.id && instance?.preActions) {
      const oldIndex = instance.preActions.findIndex((a) => a.id === active.id);
      const newIndex = instance.preActions.findIndex((a) => a.id === over.id);
      if (oldIndex < 0 || newIndex < 0) return;
      reorderPreActions(instance.id, oldIndex, newIndex);
    }
  };

  // 任务列表区域右键菜单
  const handleListContextMenu = useCallback(
    async (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!instance) return;
      const position = { x: e.clientX, y: e.clientY };

      const tasks = instance.selectedTasks;
      const hasEnabledTasks = tasks.some((t) => t.enabled || t.runOnce);
      const hasExpandedTasks = tasks.some((t) => t.expanded);
      const hasTasks = tasks.length > 0;
      const projectName = projectInterface?.name;
      const exportHint = projectName
        ? t('preset.exportShareHint', { projectName, tabName: instance.name })
        : '';
      const exportFooter = projectName ? t('preset.exportShareFooter', { projectName }) : '';
      const exportOptions = projectInterface?.option;

      const menuItems: MenuItem[] = [
        {
          id: 'add',
          label: t('contextMenu.addTask'),
          icon: Plus,
          onClick: () => setShowAddTaskPanel(!showAddTaskPanel),
        },
        ...(hasTasks
          ? [
              { id: 'divider-1', label: '', divider: true },
              {
                id: 'select-all',
                label: hasEnabledTasks ? t('contextMenu.deselectAll') : t('contextMenu.selectAll'),
                icon: hasEnabledTasks ? Square : CheckSquare,
                onClick: () => selectAllTasks(instance.id, !hasEnabledTasks),
              },
              ...(!desktopMode
                ? [
                    {
                      id: 'collapse-all',
                      label: hasExpandedTasks
                        ? t('contextMenu.collapseAllTasks')
                        : t('contextMenu.expandAllTasks'),
                      icon: hasExpandedTasks ? ChevronUp : ChevronDown,
                      onClick: () => collapseAllTasks(instance.id, !hasExpandedTasks),
                    },
                  ]
                : []),
            ]
          : []),
        { id: 'divider-export', label: '', divider: true },
        {
          id: 'import',
          label: t('contextMenu.importConfig'),
          icon: ClipboardPaste,
          disabled: !projectName,
          children: [
            {
              id: 'import-clipboard',
              label: t('contextMenu.importFromClipboard'),
              icon: ClipboardPaste,
              onClick: importFromClipboard,
            },
            {
              id: 'import-file',
              label: t('contextMenu.importFromTxt'),
              icon: FileText,
              onClick: importFromFile,
            },
          ],
        },
        {
          id: 'export',
          label: t('contextMenu.exportConfig'),
          icon: Share2,
          disabled: !hasTasks || !projectName,
          children: [
            {
              id: 'export-clipboard',
              label: t('contextMenu.exportToClipboard'),
              icon: Copy,
              onClick: () => {
                if (projectName) {
                  exportWithToast(
                    instance,
                    projectName,
                    exportHint,
                    exportFooter,
                    {
                      success: t('preset.exportSuccess'),
                      failed: t('preset.exportFailed'),
                    },
                    exportOptions,
                  );
                }
              },
            },
            {
              id: 'export-file',
              label: t('contextMenu.exportToTxt'),
              icon: FileText,
              onClick: () => {
                if (projectName) {
                  exportFileWithToast(
                    instance,
                    projectName,
                    exportHint,
                    exportFooter,
                    {
                      success: t('preset.exportFileSuccess'),
                      failed: t('preset.exportFileFailed'),
                    },
                    exportOptions,
                  );
                }
              },
            },
          ],
        },
      ];

      showMenuAt(position, menuItems);
    },
    [
      t,
      instance,
      showAddTaskPanel,
      setShowAddTaskPanel,
      selectAllTasks,
      collapseAllTasks,
      showMenuAt,
      projectInterface,
      importFromClipboard,
      importFromFile,
    ],
  );

  if (!instance) {
    return (
      <div className="flex-1 flex items-center justify-center text-text-muted">
        {t('taskList.noTasks')}
      </div>
    );
  }

  const tasks = instance.selectedTasks.filter((task) =>
    isTaskAvailable(projectInterface?.task.find((def) => def.name === task.taskName), devMode),
  );
  // pretask 伪任务作为卡片置于前置程序之上，其余任务保持在下方
  const pretaskTasks = tasks.filter((t) => isPretaskName(t.taskName));
  const normalTasks = tasks.filter((t) => !isPretaskName(t.taskName));

  const preActions = instance.preActions ?? [];
  const showPreActions = preActions.length > 0;
  const canReorderPreActions = !isInstanceRunning && preActions.length > 1;

  if (tasks.length === 0) {
    const emptyBody = desktopMode ? (
      <div className="flex-1 flex flex-col items-center justify-center text-center px-5 py-8 gap-2.5 min-h-[140px]">
        <ListTodo className="w-8 h-8 text-text-muted opacity-30" />
        <p className="text-[13px] font-medium text-text-secondary">{t('taskList.noTasks')}</p>
        <p className="text-[12px] text-text-muted leading-5 max-w-[26ch]">
          {showAddTaskPanel ? t('preset.queueAddingHint') : t('preset.queueEmptyHint')}
        </p>
        {showAddTaskPanel && (
          <div className="pt-2">
            <ImportConfigButton instanceId={instance.id} disabled={isInstanceRunning} />
          </div>
        )}
      </div>
    ) : (
      <EmptyInstanceGuide
        instanceId={instance.id}
        variant="inline"
        disabled={isInstanceRunning}
        onAddTask={() => setShowAddTaskPanel(true)}
      />
    );

    return (
      <>
        <div
          className={clsx(
            'flex-1 flex flex-col overflow-y-auto',
            showPreActions && 'p-3 gap-2',
          )}
          onContextMenu={handleListContextMenu}
        >
          {showPreActions && (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handlePreActionDragEnd}
              modifiers={[restrictHorizontalMovement]}
            >
              <SortableContext
                items={preActions.map((a) => a.id)}
                strategy={verticalListSortingStrategy}
              >
                <div className="space-y-2">
                  {preActions.map((action, idx) => (
                    <ActionItem
                      key={action.id}
                      instanceId={instance.id}
                      action={action}
                      disabled={isInstanceRunning}
                      canReorder={canReorderPreActions}
                      index={idx}
                      total={preActions.length}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          )}
          {emptyBody}
        </div>
        {menuState.isOpen && (
          <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
        )}
      </>
    );
  }

  return (
    <>
      <div
        ref={scrollContainerRef}
        className={clsx(
          'flex-1 overflow-y-auto overflow-x-hidden',
          desktopMode ? 'p-2.5' : 'p-3',
        )}
        onClick={() => !desktopMode && showAddTaskPanel && setShowAddTaskPanel(false)}
        onContextMenu={handleListContextMenu}
      >
        <div className={desktopMode ? 'space-y-1' : 'space-y-2'}>
          {/* 前置任务（pretask）卡片：位于前置程序之上 */}
          {pretaskTasks.length > 0 && (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
              modifiers={[restrictHorizontalMovement]}
            >
              <SortableContext
                items={pretaskTasks.map((t) => t.id)}
                strategy={verticalListSortingStrategy}
              >
                <div className={desktopMode ? 'space-y-1' : 'space-y-2'}>
                  {pretaskTasks.map((task) => (
                    <TaskItem
                      key={task.id}
                      instanceId={instance.id}
                      task={task}
                      desktopMode={desktopMode}
                      isSelected={desktopMode && selectedTaskId === task.id}
                      onSelect={desktopMode ? () => onSelectTask?.(task.id) : undefined}
                    />
                  ))}
                </div>
              </SortableContext>
            </DndContext>
          )}

          {/* 前置动作列表（支持拖拽排序） */}
          {showPreActions && (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handlePreActionDragEnd}
              modifiers={[restrictHorizontalMovement]}
            >
              <SortableContext
                items={preActions.map((a) => a.id)}
                strategy={verticalListSortingStrategy}
              >
                {preActions.map((action, idx) => (
                  <ActionItem
                    key={action.id}
                    instanceId={instance.id}
                    action={action}
                    disabled={isInstanceRunning}
                    canReorder={canReorderPreActions}
                    index={idx}
                    total={preActions.length}
                  />
                ))}
              </SortableContext>
            </DndContext>
          )}

          {/* 任务列表 */}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
            modifiers={[restrictHorizontalMovement]}
          >
            <SortableContext
              items={normalTasks.map((t) => t.id)}
              strategy={verticalListSortingStrategy}
            >
              <div className={desktopMode ? 'space-y-1' : 'space-y-2'}>
                {normalTasks.map((task) => (
                  <TaskItem
                    key={task.id}
                    instanceId={instance.id}
                    task={task}
                    desktopMode={desktopMode}
                    isSelected={desktopMode && selectedTaskId === task.id}
                    onSelect={desktopMode ? () => onSelectTask?.(task.id) : undefined}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </div>
      </div>
      {menuState.isOpen && (
        <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
      )}
    </>
  );
}
