import { useState, useEffect, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { X, History, RotateCcw, Trash2, Gamepad2, Package, ListChecks } from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import type { RecentlyClosedInstance } from '@/types/config';
import type { ProjectInterface } from '@/types/interface';
import clsx from 'clsx';
import { getInterfaceLangKey } from '@/i18n';
import { ConfirmDialog } from './ConfirmDialog';
import { ModalPortal } from './ui/Modal';
import { computeAnchoredPopoverStyle } from './shell/popoverPosition';
import { useIsMobile } from '@/hooks/useIsMobile';
import { MobileSheet } from './shell/MobileSheet';

interface RecentlyClosedPanelProps {
  onClose: () => void;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
}

// 格式化相对时间
function formatRelativeTime(timestamp: number, t: (key: string) => string): string {
  const now = Date.now();
  const diff = now - timestamp;

  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) {
    return t('recentlyClosed.daysAgo').replace('{{count}}', String(days));
  }
  if (hours > 0) {
    return t('recentlyClosed.hoursAgo').replace('{{count}}', String(hours));
  }
  if (minutes > 0) {
    return t('recentlyClosed.minutesAgo').replace('{{count}}', String(minutes));
  }
  return t('recentlyClosed.justNow');
}

// 格式化完整时间
function formatFullTime(timestamp: number): string {
  const date = new Date(timestamp);
  return date.toLocaleString();
}

// 获取控制器显示名称（优先 label，回退到 name）
function getControllerLabel(
  controllerName: string | undefined,
  projectInterface: ProjectInterface | null,
  langKey: string,
  resolveI18nText: (text: string | undefined, lang: string) => string,
): string {
  if (!controllerName) return '';
  const controller = projectInterface?.controller.find((c) => c.name === controllerName);
  if (!controller) return controllerName;
  return resolveI18nText(controller.label, langKey) || controller.name;
}

// 获取资源显示名称（优先 label，回退到 name）
function getResourceLabel(
  resourceName: string | undefined,
  projectInterface: ProjectInterface | null,
  langKey: string,
  resolveI18nText: (text: string | undefined, lang: string) => string,
): string {
  if (!resourceName) return '';
  const resource = projectInterface?.resource.find((r) => r.name === resourceName);
  if (!resource) return resourceName;
  return resolveI18nText(resource.label, langKey) || resource.name;
}

// 格式化任务摘要
function formatTasksSummary(
  item: RecentlyClosedInstance,
  t: (key: string) => string,
  projectInterface: ProjectInterface | null,
  langKey: string,
  resolveI18nText: (text: string | undefined, lang: string) => string,
): string {
  const taskCount = item.tasks.length;
  if (taskCount === 0) {
    return t('recentlyClosed.noTasks');
  }

  // 优先使用 customName，其次通过 taskName 查找对应的 label，最后回退到 taskName
  const firstTask = item.tasks[0];
  const taskDef = projectInterface?.task.find((task) => task.name === firstTask.taskName);
  const firstTaskLabel =
    firstTask.customName ||
    (taskDef
      ? resolveI18nText(taskDef.label, langKey) || taskDef.name || firstTask.taskName
      : firstTask.taskName);

  if (taskCount === 1) {
    return firstTaskLabel;
  }

  return t('recentlyClosed.tasksCount')
    .replace('{{first}}', firstTaskLabel)
    .replace('{{count}}', String(taskCount));
}

export function RecentlyClosedPanel({ onClose, anchorRef }: RecentlyClosedPanelProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({ top: 0, right: 0 });
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  const {
    recentlyClosed,
    reopenRecentlyClosed,
    removeFromRecentlyClosed,
    clearRecentlyClosed,
    confirmBeforeDelete,
    projectInterface,
    language,
    resolveI18nText,
  } = useAppStore(
    useShallow((state) => ({
      recentlyClosed: state.recentlyClosed,
      reopenRecentlyClosed: state.reopenRecentlyClosed,
      removeFromRecentlyClosed: state.removeFromRecentlyClosed,
      clearRecentlyClosed: state.clearRecentlyClosed,
      confirmBeforeDelete: state.confirmBeforeDelete,
      projectInterface: state.projectInterface,
      language: state.language,
      resolveI18nText: state.resolveI18nText,
      interfaceTranslations: state.interfaceTranslations,
    })),
  );

  const isMobile = useIsMobile();
  const langKey = getInterfaceLangKey(language);

  // 计算面板位置（兼容左侧栏、底栏与右上角定位，自动防越界）
  useEffect(() => {
    if (isMobile) return;
    const updatePosition = () => {
      if (anchorRef.current) {
        const rect = anchorRef.current.getBoundingClientRect();
        setPositionStyle(computeAnchoredPopoverStyle(rect, { panelWidth: 320, estimatedHeight: 340 }));
      }
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [anchorRef, isMobile]);

  // 点击外部关闭（确认弹窗打开时暂停监听，避免先于确认按钮 click 触发卸载）
  useEffect(() => {
    if (showClearConfirm || isMobile) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        panelRef.current &&
        !panelRef.current.contains(e.target as Node) &&
        (!anchorRef.current || !anchorRef.current.contains(e.target as Node))
      ) {
        onClose();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [onClose, anchorRef, showClearConfirm, isMobile]);

  // ESC 键关闭
  useEffect(() => {
    if (showClearConfirm || isMobile) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        onClose();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, showClearConfirm, isMobile]);

  const handleReopen = (id: string) => {
    reopenRecentlyClosed(id);
    onClose();
  };

  const handleRemove = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    removeFromRecentlyClosed(id);
  };

  const handleClearAll = () => {
    if (!confirmBeforeDelete) {
      clearRecentlyClosed();
      return;
    }
    setShowClearConfirm(true);
  };

  const listBody = (
    <div className={clsx(isMobile ? 'overflow-y-auto' : 'max-h-80 overflow-y-auto')}>
      {recentlyClosed.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-text-muted">
              <History className="w-8 h-8 mb-2 opacity-50" />
              <span className="text-sm">{t('recentlyClosed.empty')}</span>
            </div>
          ) : (
            <div className="py-1">
              {recentlyClosed.map((item) => (
                <div
                  key={item.id}
                  onClick={() => handleReopen(item.id)}
                  className={clsx(
                    'group px-4 py-2.5 cursor-pointer',
                    'hover:bg-bg-hover transition-colors',
                  )}
                >
                  {/* 第一行：名称 + 操作按钮 */}
                  <div className="flex items-center gap-2">
                    <div
                      className="flex-1 text-sm font-medium text-text-primary truncate"
                      title={item.name}
                    >
                      {item.name}
                    </div>
                    <div
                      className={clsx(
                        'flex items-center gap-1 transition-opacity shrink-0',
                        isMobile
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 [@media(any-hover:none)]:opacity-100',
                      )}
                    >
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleReopen(item.id);
                        }}
                        className="p-1 rounded-lg hover:bg-accent/10 text-accent transition-colors"
                        title={t('recentlyClosed.reopen')}
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => handleRemove(e, item.id)}
                        className="p-1 rounded-lg hover:bg-error/10 text-text-muted hover:text-error transition-colors"
                        title={t('recentlyClosed.remove')}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* 第二行：控制器 · 资源 · 任务 */}
                  <div className="flex items-center gap-2 mt-1 text-xs text-text-muted">
                    {item.controllerName && (
                      <span
                        className="flex items-center gap-1 shrink-0"
                        title={t('controller.title')}
                      >
                        <Gamepad2 className="w-3 h-3" />
                        <span className="max-w-[80px] truncate">
                          {getControllerLabel(
                            item.controllerName,
                            projectInterface,
                            langKey,
                            resolveI18nText,
                          )}
                        </span>
                      </span>
                    )}
                    {item.controllerName && item.resourceName && (
                      <span className="text-text-muted/50">·</span>
                    )}
                    {item.resourceName && (
                      <span
                        className="flex items-center gap-1 shrink-0"
                        title={t('resource.title')}
                      >
                        <Package className="w-3 h-3" />
                        <span className="max-w-[80px] truncate">
                          {getResourceLabel(
                            item.resourceName,
                            projectInterface,
                            langKey,
                            resolveI18nText,
                          )}
                        </span>
                      </span>
                    )}
                    {(item.controllerName || item.resourceName) && item.tasks.length > 0 && (
                      <span className="text-text-muted/50">·</span>
                    )}
                    {item.tasks.length > 0 && (
                      <span
                        className="flex items-center gap-1 truncate"
                        title={formatTasksSummary(
                          item,
                          t,
                          projectInterface,
                          langKey,
                          resolveI18nText,
                        )}
                      >
                        <ListChecks className="w-3 h-3 shrink-0" />
                        <span className="truncate">
                          {formatTasksSummary(item, t, projectInterface, langKey, resolveI18nText)}
                        </span>
                      </span>
                    )}
                  </div>

                  {/* 第三行：时间 */}
                  <div className="text-xs text-text-muted/70 mt-1">
                    <span>{formatRelativeTime(item.closedAt, t)}</span>
                    <span className="mx-1">·</span>
                    <span>{formatFullTime(item.closedAt)}</span>
                  </div>
                </div>
              ))}
            </div>
      )}
    </div>
  );

  return (
    <>
      {isMobile ? (
        <MobileSheet
          open
          onClose={onClose}
          title={
            <>
              <History className="w-4 h-4 text-text-secondary shrink-0" />
              <span>{t('recentlyClosed.title')}</span>
              {recentlyClosed.length > 0 && (
                <span className="px-1.5 py-0.5 bg-bg-active text-text-muted text-xs rounded-lg">
                  {recentlyClosed.length}
                </span>
              )}
            </>
          }
          headerRight={
            recentlyClosed.length > 0 ? (
              <button
                type="button"
                onClick={handleClearAll}
                className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center hover:bg-bg-hover transition-colors text-text-muted hover:text-error"
                title={t('recentlyClosed.clearAll')}
                aria-label={t('recentlyClosed.clearAll')}
              >
                <Trash2 className="w-4 h-4" />
              </button>
            ) : undefined
          }
          maxHeight="75dvh"
        >
          {listBody}
        </MobileSheet>
      ) : (
        <ModalPortal>
          <div
            ref={panelRef}
            className="mxu-overlay-surface fixed z-[145] w-80 bg-bg-elevated rounded-xl shadow-[var(--mp-shadow-popover)] border border-border-strong overflow-hidden animate-in"
            style={positionStyle}
          >
            {/* 标题栏 */}
            <div className="flex items-center justify-between px-4 py-3 bg-bg-tertiary border-b border-border">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-text-secondary" />
                <span className="text-sm font-medium text-text-primary">
                  {t('recentlyClosed.title')}
                </span>
                {recentlyClosed.length > 0 && (
                  <span className="px-1.5 py-0.5 bg-bg-active text-text-muted text-xs rounded-lg">
                    {recentlyClosed.length}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1">
                {recentlyClosed.length > 0 && (
                  <button
                    onClick={handleClearAll}
                    className="p-1 rounded-lg hover:bg-bg-hover transition-colors text-text-muted hover:text-error"
                    title={t('recentlyClosed.clearAll')}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
                <button
                  onClick={onClose}
                  className="p-1 rounded-lg hover:bg-bg-hover transition-colors"
                >
                  <X className="w-4 h-4 text-text-muted" />
                </button>
              </div>
            </div>

            {/* 内容区 */}
            {listBody}
          </div>
        </ModalPortal>
      )}

      <ConfirmDialog
        open={showClearConfirm}
        title={t('recentlyClosed.clearAllConfirmTitle')}
        message={t('recentlyClosed.clearAllConfirmMessage')}
        cancelText={t('common.cancel')}
        confirmText={t('recentlyClosed.clearAll')}
        destructive
        onCancel={() => setShowClearConfirm(false)}
        onConfirm={() => {
          clearRecentlyClosed();
          setShowClearConfirm(false);
        }}
      />
    </>
  );
}
