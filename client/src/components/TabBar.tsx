import { useState, useCallback, useRef, useEffect, Suspense, lazy, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  horizontalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { resolveThemeMode } from '@/themes';
import {
  Plus,
  X,
  Settings,
  Sun,
  Moon,
  Check,
  Copy,
  Edit3,
  XCircle,
  GripVertical,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  PanelRightClose,
  History,
  Share2,
  FileText,
  BarChart3,
  Store,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { ContextMenu, useContextMenu, type MenuItem } from './ContextMenu';
import { ConfirmDialog } from './ConfirmDialog';
import { AccountStatusActions } from './AccountStatusActions';
import { useIsMobile } from '@/hooks/useIsMobile';
import { exportFileWithToast, exportWithToast } from '@/utils/tabExportImport';
import clsx from 'clsx';
import { TopBarUpdateIndicator } from './TopBarUpdateIndicator';

type CloseConfirmData =
  | { type: 'single'; ids: string[]; name: string }
  | { type: 'multi'; ids: string[] }
  | null;

const LazyRecentlyClosedPanel = lazy(async () => {
  const module = await import('./RecentlyClosedPanel');
  return { default: module.RecentlyClosedPanel };
});

const restrictToHorizontalAxis: Modifier = ({ transform }) => ({ ...transform, y: 0 });

interface SortableTabItemProps {
  instanceId: string;
  name: string;
  isRunning: boolean;
  isActive: boolean;
  isAnimatingIn: boolean;
  isClosing: boolean;
  isEditing: boolean;
  canReorder: boolean;
  canClose: boolean;
  editName: string;
  onEditNameChange: (val: string) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onSelect: () => void;
  onDoubleClick: (e: React.MouseEvent) => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onAnimationEnd: () => void;
  onClose: (e: React.MouseEvent) => void;
  dragHint?: string;
  renameHint: string;
  closeHint?: string;
}

function SortableTabItem({
  instanceId,
  name,
  isRunning,
  isActive,
  isAnimatingIn,
  isClosing,
  isEditing,
  canReorder,
  canClose,
  editName,
  onEditNameChange,
  onKeyDown,
  onSaveEdit,
  onCancelEdit,
  onSelect,
  onDoubleClick,
  onContextMenu,
  onAnimationEnd,
  onClose,
  dragHint,
  renameHint,
  closeHint,
}: SortableTabItemProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: instanceId,
    disabled: !canReorder || isEditing,
  });

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={onSelect}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onAnimationEnd={onAnimationEnd}
      className={clsx(
        'group relative flex items-center gap-1 h-full px-2 cursor-pointer border-r border-border min-w-[120px] max-w-[200px]',
        isActive
          ? 'bg-bg-primary text-accent border-b-2 border-b-accent'
          : 'bg-bg-tertiary text-text-secondary hover:bg-bg-hover border-b-2 border-b-transparent',
        isDragging && 'z-20 opacity-90 shadow-md',
        isAnimatingIn && 'tab-fade-in',
        isClosing && 'tab-fade-out',
        !isAnimatingIn && !isClosing && !isDragging && 'transition-colors',
      )}
    >
      {/* 拖拽手柄 - 单标签时禁用 */}
      {!isEditing && (
        <button
          type="button"
          {...(canReorder ? attributes : {})}
          {...(canReorder ? listeners : {})}
          disabled={!canReorder}
          onClick={(e) => e.stopPropagation()}
          className={clsx(
            'drag-handle p-0.5 transition-opacity',
            canReorder
              ? 'cursor-grab active:cursor-grabbing opacity-0 group-hover:opacity-60 hover:!opacity-100 focus-visible:opacity-100'
              : 'cursor-not-allowed opacity-30',
          )}
          title={dragHint}
          aria-label={dragHint}
        >
          <GripVertical className="w-3 h-3" />
        </button>
      )}

      {isEditing ? (
        <div
          className="flex-1 flex items-center gap-1"
          onClick={(e) => e.stopPropagation()}
        >
          <input
            type="text"
            value={editName}
            onChange={(e) => onEditNameChange(e.target.value)}
            onKeyDown={onKeyDown}
            onBlur={onSaveEdit}
            autoFocus
            className={clsx(
              'flex-1 w-full px-1 py-0.5 text-sm rounded-lg border border-accent',
              'bg-bg-primary text-text-primary',
              'focus:outline-none',
            )}
          />
          <button
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onSaveEdit();
            }}
            className="p-0.5 rounded-lg hover:bg-success/10 text-success"
          >
            <Check className="w-3 h-3" />
          </button>
          <button
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onCancelEdit();
            }}
            className="p-0.5 rounded-lg hover:bg-error/10 text-error"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      ) : (
        <>
          {isRunning && (
            <span className="w-2 h-2 rounded-full bg-accent task-running-indicator flex-shrink-0" />
          )}
          <span className="flex-1 truncate text-[15px]" title={renameHint}>
            {name}
          </span>
          {!isClosing && (
            <button
              onClick={onClose}
              disabled={!canClose}
              className={clsx(
                'p-0.5 rounded-lg transition-all',
                canClose
                  ? 'opacity-0 group-hover:opacity-100 text-text-muted hover:bg-error/10 hover:text-error'
                  : 'opacity-30 cursor-not-allowed',
              )}
              title={closeHint}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </>
      )}
    </div>
  );
}

export function TabBar() {
  const { t } = useTranslation();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [closeConfirm, setCloseConfirm] = useState<CloseConfirmData>(null);
  const [showRecentlyClosedPanel, setShowRecentlyClosedPanel] = useState(false);
  const recentlyClosedButtonRef = useRef<HTMLButtonElement>(null);

  const dndSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const {
    instances,
    activeInstanceId,
    createInstance,
    setActiveInstance,
    renameInstance,
    reorderInstances,
    duplicateInstance,
    theme,
    setTheme,
    setCurrentPage,
    currentPage,
    projectInterface,
    recentlyClosed,
    animatingTabIds,
    closingTabIds,
    removeAnimatingTabId,
    startTabCloseAnimation,
    confirmBeforeDelete,
    rightPanelCollapsed,
  } = useAppStore(
    useShallow((state) => ({
      instances: state.instances,
      activeInstanceId: state.activeInstanceId,
      createInstance: state.createInstance,
      setActiveInstance: state.setActiveInstance,
      renameInstance: state.renameInstance,
      reorderInstances: state.reorderInstances,
      duplicateInstance: state.duplicateInstance,
      theme: state.theme,
      setTheme: state.setTheme,
      setCurrentPage: state.setCurrentPage,
      currentPage: state.currentPage,
      projectInterface: state.projectInterface,
      recentlyClosed: state.recentlyClosed,
      animatingTabIds: state.animatingTabIds,
      closingTabIds: state.closingTabIds,
      removeAnimatingTabId: state.removeAnimatingTabId,
      startTabCloseAnimation: state.startTabCloseAnimation,
      confirmBeforeDelete: state.confirmBeforeDelete,
      rightPanelCollapsed: state.rightPanelCollapsed,
    })),
  );
  const isMobile = useIsMobile();

  // 使用全局状态控制更新面板显示

  const { state: menuState, showAt: showMenuAt, hide: hideMenu } = useContextMenu();

  // 当最近关闭列表为空时，自动关闭面板
  useEffect(() => {
    if (recentlyClosed.length === 0) {
      setShowRecentlyClosedPanel(false);
    }
  }, [recentlyClosed.length]);

  const handleNewTab = () => {
    setCurrentPage('main');
    createInstance(t('instance.defaultName'), false, { blank: true });
  };

  const requestCloseTabs = (ids: string[], name?: string) => {
    if (confirmBeforeDelete) {
      if (name !== undefined) {
        setCloseConfirm({ type: 'single', ids, name });
      } else {
        setCloseConfirm({ type: 'multi', ids });
      }
    } else {
      ids.forEach((id) => startTabCloseAnimation(id));
    }
  };

  const handleCloseTab = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (instances.length > 1) {
      const instance = instances.find((inst) => inst.id === id);
      if (instance) {
        requestCloseTabs([id], instance.name);
      }
    }
  };

  const handleConfirmClose = () => {
    if (closeConfirm) {
      closeConfirm.ids.forEach((id) => {
        startTabCloseAnimation(id);
      });
      setCloseConfirm(null);
    }
  };

  const handleCancelClose = () => {
    setCloseConfirm(null);
  };

  const handleDoubleClick = (e: React.MouseEvent, id: string, name: string) => {
    e.stopPropagation();
    setEditingId(id);
    setEditName(name);
  };

  const handleSaveEdit = () => {
    if (editingId && editName.trim()) {
      renameInstance(editingId, editName.trim());
    }
    setEditingId(null);
    setEditName('');
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setEditName('');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSaveEdit();
    } else if (e.key === 'Escape') {
      handleCancelEdit();
    }
  };

  const toggleTheme = () => {
    const currentMode = resolveThemeMode(theme);
    setTheme(currentMode === 'light' ? 'dark' : 'light');
  };


  // 右键菜单处理
  const handleTabContextMenu = useCallback(
    async (e: React.MouseEvent, instanceId: string, instanceName: string) => {
      e.preventDefault();
      e.stopPropagation();
      const position = { x: e.clientX, y: e.clientY };
      const instanceIndex = instances.findIndex((i) => i.id === instanceId);
      const isFirst = instanceIndex === 0;
      const isLast = instanceIndex === instances.length - 1;
      const inst = instances.find((i) => i.id === instanceId);
      const projectName = projectInterface?.name;
      const exportHint =
        inst && projectName ? t('preset.exportShareHint', { projectName, tabName: inst.name }) : '';
      const exportFooter = projectName ? t('preset.exportShareFooter', { projectName }) : '';

      const menuItems: MenuItem[] = [
        {
          id: 'new',
          label: t('contextMenu.newTab'),
          icon: Plus,
          onClick: () => { setCurrentPage('main'); createInstance(t('instance.defaultName'), false, { blank: true }); },
        },
        {
          id: 'duplicate',
          label: t('contextMenu.duplicateTab'),
          icon: Copy,
          onClick: () => duplicateInstance(instanceId),
        },
        {
          id: 'export',
          label: t('contextMenu.exportConfig'),
          icon: Share2,
          disabled: !inst || !projectName,
          children: [
            {
              id: 'export-clipboard',
              label: t('contextMenu.exportToClipboard'),
              icon: Copy,
              onClick: () => {
                if (inst && projectName) {
                  exportWithToast(inst, projectName, exportHint, exportFooter, {
                    success: t('preset.exportSuccess'),
                    failed: t('preset.exportFailed'),
                  });
                }
              },
            },
            {
              id: 'export-file',
              label: t('contextMenu.exportToTxt'),
              icon: FileText,
              onClick: () => {
                if (inst && projectName) {
                  exportFileWithToast(inst, projectName, exportHint, exportFooter, {
                    success: t('preset.exportFileSuccess'),
                    failed: t('preset.exportFileFailed'),
                  });
                }
              },
            },
          ],
        },
        {
          id: 'rename',
          label: t('contextMenu.renameTab'),
          icon: Edit3,
          onClick: () => {
            setEditingId(instanceId);
            setEditName(instanceName);
          },
        },
        { id: 'divider-1', label: '', divider: true },
        {
          id: 'move-left',
          label: t('contextMenu.moveLeft'),
          icon: ChevronLeft,
          disabled: isFirst,
          onClick: () => reorderInstances(instanceIndex, instanceIndex - 1),
        },
        {
          id: 'move-right',
          label: t('contextMenu.moveRight'),
          icon: ChevronRight,
          disabled: isLast,
          onClick: () => reorderInstances(instanceIndex, instanceIndex + 1),
        },
        {
          id: 'move-first',
          label: t('contextMenu.moveToFirst'),
          icon: ChevronsLeft,
          disabled: isFirst,
          onClick: () => reorderInstances(instanceIndex, 0),
        },
        {
          id: 'move-last',
          label: t('contextMenu.moveToLast'),
          icon: ChevronsRight,
          disabled: isLast,
          onClick: () => reorderInstances(instanceIndex, instances.length - 1),
        },
        { id: 'divider-2', label: '', divider: true },
        {
          id: 'close',
          label: t('contextMenu.closeTab'),
          icon: X,
          disabled: instances.length <= 1,
          onClick: () => {
            const inst = instances.find((i) => i.id === instanceId);
            if (inst) requestCloseTabs([instanceId], inst.name);
          },
        },
        {
          id: 'close-others',
          label: t('contextMenu.closeOtherTabs'),
          icon: XCircle,
          disabled: instances.length <= 1,
          onClick: () => {
            const instanceIdsWithoutCurrent = instances
              .map((inst) => inst.id)
              .filter((id) => id !== instanceId);
            requestCloseTabs(instanceIdsWithoutCurrent);
          },
        },
        {
          id: 'close-right',
          label: t('contextMenu.closeTabsToRight'),
          icon: PanelRightClose,
          disabled: instanceIndex >= instances.length - 1,
          onClick: () => {
            const rightInstanceIds = instances.slice(instanceIndex + 1).map((inst) => inst.id);
            requestCloseTabs(rightInstanceIds);
          },
        },
      ];

      showMenuAt(position, menuItems);
    },
    [
      instances,
      t,
      createInstance,
      duplicateInstance,
      reorderInstances,
      showMenuAt,
      projectInterface,
      confirmBeforeDelete,
      startTabCloseAnimation,
    ],
  );

  const handleTabDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const oldIndex = instances.findIndex((inst) => inst.id === active.id);
      const newIndex = instances.findIndex((inst) => inst.id === over.id);
      if (oldIndex !== -1 && newIndex !== -1 && oldIndex !== newIndex) {
        reorderInstances(oldIndex, newIndex);
      }
    },
    [instances, reorderInstances],
  );

  return (
    <div className="flex shrink-0 items-center h-12 bg-bg-secondary border-b border-border select-none">
      {/* 标签页区域 */}
      <div id="tab-bar-area" className="min-w-0 flex-1 flex items-center h-full overflow-x-auto overflow-y-hidden overscroll-contain">
        <DndContext
          sensors={dndSensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToHorizontalAxis]}
          onDragEnd={handleTabDragEnd}
        >
          <SortableContext
            items={instances.map((i) => i.id)}
            strategy={horizontalListSortingStrategy}
          >
            {instances.map((instance) => {
              const isAnimatingIn = animatingTabIds.includes(instance.id);
              const isClosing = closingTabIds.includes(instance.id);

              return (
                <SortableTabItem
                  key={instance.id}
                  instanceId={instance.id}
                  name={instance.name}
                  isRunning={instance.isRunning}
                  isActive={instance.id === activeInstanceId && currentPage === 'main'}
                  isAnimatingIn={isAnimatingIn}
                  isClosing={isClosing}
                  isEditing={editingId === instance.id}
                  canReorder={instances.length > 1}
                  canClose={instances.length > 1}
                  editName={editName}
                  onEditNameChange={setEditName}
                  onKeyDown={handleKeyDown}
                  onSaveEdit={handleSaveEdit}
                  onCancelEdit={handleCancelEdit}
                  onSelect={() => {
                    if (!isClosing) {
                      setCurrentPage('main');
                      setActiveInstance(instance.id);
                    }
                  }}
                  onDoubleClick={(e) => handleDoubleClick(e, instance.id, instance.name)}
                  onContextMenu={(e) => handleTabContextMenu(e, instance.id, instance.name)}
                  onAnimationEnd={() => {
                    if (isAnimatingIn) {
                      removeAnimatingTabId(instance.id);
                    }
                  }}
                  onClose={(e) => handleCloseTab(e, instance.id)}
                  dragHint={instances.length > 1 ? t('titleBar.dragToReorder') : undefined}
                  renameHint={t('titleBar.renameInstance')}
                  closeHint={instances.length > 1 ? t('titleBar.closeTab') : undefined}
                />
              );
            })}
          </SortableContext>
        </DndContext>

        {/* 新建标签按钮 */}
        <button
          onClick={handleNewTab}
          className="flex shrink-0 items-center justify-center w-10 h-full hover:bg-bg-hover transition-colors"
          title={t('titleBar.newTab')}
        >
          <Plus className="w-5 h-5 text-text-secondary" />
        </button>
      </div>

      <button type="button" onClick={() => setCurrentPage('aggregator')} aria-pressed={currentPage === 'aggregator'}
        className={clsx('shrink-0 h-full flex items-center gap-2 px-3 border-x border-border border-b-2 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-[-3px]', currentPage === 'aggregator' ? 'bg-bg-primary text-accent border-b-accent' : 'bg-bg-tertiary text-text-secondary border-b-transparent hover:bg-bg-hover')}>
        <Store className="w-4 h-4" aria-hidden="true" />{t('aggregator.tabTitle')}
      </button>
      {/* 工具按钮 */}
      <div className="flex shrink-0 items-center gap-1.5 px-3">
        {/* 功能入口平时在右侧面板；面板收起时显示为图标 */}
        {rightPanelCollapsed && !isMobile && <AccountStatusActions compact />}
        {/* 运行统计与渔获日报入口（右上角主题/设置图标左侧） */}
        <button
          onClick={() => setCurrentPage('statistics')}
          className="p-2 rounded-lg hover:bg-bg-hover transition-colors text-text-secondary"
          title={t('titleBar.statistics')}
          aria-label={t('titleBar.statistics')}
        >
          <BarChart3 className="w-5 h-5" />
        </button>
        <TopBarUpdateIndicator placement="tabbar" />
        {/* 最近关闭按钮 - 仅在有记录时显示 */}
        {recentlyClosed.length > 0 && (
          <button
            ref={recentlyClosedButtonRef}
            onClick={() => setShowRecentlyClosedPanel(!showRecentlyClosedPanel)}
            className={clsx(
              'p-2 rounded-lg transition-colors',
              showRecentlyClosedPanel
                ? 'bg-accent/10 text-accent'
                : 'hover:bg-bg-hover text-text-secondary',
            )}
            title={t('recentlyClosed.title')}
          >
            <History className="w-5 h-5" />
          </button>
        )}
        <button
          onClick={toggleTheme}
          className="p-2 rounded-lg hover:bg-bg-hover transition-colors"
          title={
            resolveThemeMode(theme) === 'light' ? t('settings.themeDark') : t('settings.themeLight')
          }
        >
          {resolveThemeMode(theme) === 'light' ? (
            <Moon className="w-5 h-5 text-text-secondary" />
          ) : (
            <Sun className="w-5 h-5 text-text-secondary" />
          )}
        </button>
        <button
          onClick={() => setCurrentPage('settings')}
          className="p-2 rounded-lg hover:bg-bg-hover transition-colors"
          title={t('titleBar.settings')}
        >
          <Settings className="w-5 h-5 text-text-secondary" />
        </button>
      </div>

      {/* 右键菜单 */}
      {menuState.isOpen && (
        <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
      )}

      {/* 更新面板 */}


      {/* 最近关闭面板 */}
      {showRecentlyClosedPanel && (
        <Suspense fallback={null}>
          <LazyRecentlyClosedPanel
            onClose={() => setShowRecentlyClosedPanel(false)}
            anchorRef={recentlyClosedButtonRef}
          />
        </Suspense>
      )}

      {/* 关闭标签确认弹窗 */}
      <ConfirmDialog
        open={closeConfirm !== null}
        title={
          closeConfirm?.type === 'multi'
            ? t('titleBar.closeMultiTabConfirmTitle')
            : t('titleBar.closeTabConfirmTitle')
        }
        message={
          closeConfirm?.type === 'multi'
            ? t('titleBar.closeMultiTabConfirmMessage', { count: closeConfirm.ids.length })
            : t('titleBar.closeTabConfirmMessage', { name: closeConfirm?.name ?? '' })
        }
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={handleConfirmClose}
        onCancel={handleCancelClose}
      />
    </div>
  );
}
