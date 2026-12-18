import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ChevronRight,
} from 'lucide-react';
import clsx from 'clsx';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useOptionalShell } from '@/components/shell/ShellContext';

import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import type { FailureFeedback } from '@/utils/taskFailureFeedback';
import { getInterfaceLangKey } from '@/i18n';
import type { CustomAccent } from '@/themes';
import type { InterfaceSettingSection, ProjectInterface } from '@/types/interface';
import { isTauri, isWindowsOS } from '@/utils/paths';
import { playInterfaceEntry } from '@/utils/interfaceMotion';
import { HelpTip } from '@/components/ui/HelpTip';
import { SelectionIndicator } from '@/components/ui/SelectionIndicator';
import { ConfirmDialog } from './ConfirmDialog';
import { OptionEditor } from './OptionEditor';
import {
  AppearanceSection,
  AggregatorSection,
  HotkeySection,
  GeneralSection,
  NotificationSection,
  UpdateSection,
  DebugSection,
  FeedbackSection,
  AboutSection,
  CustomAccentModal,
  WebServerSection,
  AiAssistantSection,
} from './settings';

interface SettingsPageProps {
  onClose?: () => void;
}

interface RenderSettingsSection extends InterfaceSettingSection {
  resolvedLabel: string;
  resolvedDescription?: string;
}

function resolveSettingsText(
  text: string | undefined,
  fallback: string | undefined,
  translations: Record<string, string>,
): string {
  if (!text) return fallback || '';
  if (!text.startsWith('$')) return text;
  const key = text.slice(1);
  return translations[key] || key;
}

function TaskOptionCard({ optionKey }: { optionKey: string }) {
  return (
    <div className="px-4 py-3 border-t border-border first:border-t-0">
      <OptionEditor optionKey={optionKey} globalScope />
    </div>
  );
}

function TaskSettingsSection({
  section,
  projectInterface,
}: {
  section: RenderSettingsSection;
  projectInterface: ProjectInterface | null;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(section.default_expand ?? true);
  const optionKeys = section.option || [];
  const backendOS = useAppStore((state) => state.backendOS);
  const availableOptionKeys = optionKeys.filter(
    (key) => !!projectInterface?.option?.[key] && (key !== 'TaskKeepAwake' || isWindowsOS(backendOS)),
  );

  return (
    <details
      id={`section-${section.name}`}
      open={expanded}
      onToggle={(e) => setExpanded((e.currentTarget as HTMLDetailsElement).open)}
      className="mp-card"
    >
      <summary className="list-none cursor-pointer select-none px-4 py-3 flex items-center justify-between gap-3 hover:bg-bg-hover/50 transition-colors">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-sm font-semibold text-text-primary truncate">
            {section.resolvedLabel}
          </span>
          {section.resolvedDescription && (
            <HelpTip alwaysVisible content={section.resolvedDescription} />
          )}
        </div>
        <span
          className={clsx(
            'flex-shrink-0 text-text-muted transition-transform duration-150',
            expanded ? 'rotate-90' : 'rotate-0',
          )}
        >
          <ChevronRight className="w-4 h-4" />
        </span>
      </summary>
      <div className="border-t border-border">
        {availableOptionKeys.length === 0 ? (
          <div className="px-4 py-3 text-xs text-text-muted">{t('settings.taskSettingsEmpty')}</div>
        ) : (
          availableOptionKeys.map((optionKey) => (
            <TaskOptionCard key={optionKey} optionKey={optionKey} />
          ))
        )}
      </div>
    </details>
  );
}

export function SettingsPage({ onClose }: SettingsPageProps) {
  const { t } = useTranslation();
  const isDesktopShell = Boolean(useOptionalShell());
  const tauriRuntime = isTauri();
  const {
    setCurrentPage,
    projectInterface,
    customAccents,
    addCustomAccent,
    updateCustomAccent,
    removeCustomAccent,
    confirmBeforeDelete,
    interfaceTranslations,
    language,
    interfaceMotionEnabled,
    settingsTargetSection,
    setSettingsTargetSection,
  } = useAppStore(
    useShallow((state) => ({
      setCurrentPage: state.setCurrentPage,
      projectInterface: state.projectInterface,
      customAccents: state.customAccents,
      addCustomAccent: state.addCustomAccent,
      updateCustomAccent: state.updateCustomAccent,
      removeCustomAccent: state.removeCustomAccent,
      confirmBeforeDelete: state.confirmBeforeDelete,
      interfaceTranslations: state.interfaceTranslations,
      language: state.language,
      interfaceMotionEnabled: state.interfaceMotionEnabled,
      settingsTargetSection: state.settingsTargetSection,
      setSettingsTargetSection: state.setSettingsTargetSection,
    })),
  );

  // 自定义强调色编辑状态
  const [isAccentModalOpen, setIsAccentModalOpen] = useState(false);
  const [editingAccent, setEditingAccent] = useState<CustomAccent | null>(null);
  const [pendingDeleteAccentId, setPendingDeleteAccentId] = useState<string | null>(null);
  const [undoDeletedAccent, setUndoDeletedAccent] = useState<CustomAccent | null>(null);
  const undoTimerRef = useRef<number | null>(null);

  // 打开创建模态框
  const openCreateAccentModal = useCallback(() => {
    setEditingAccent(null);
    setIsAccentModalOpen(true);
  }, []);

  // 打开编辑模态框
  const openEditAccentModal = useCallback((accent: CustomAccent) => {
    setEditingAccent(accent);
    setIsAccentModalOpen(true);
  }, []);

  // 关闭模态框
  const handleCloseAccentModal = useCallback(() => {
    setIsAccentModalOpen(false);
    setEditingAccent(null);
  }, []);

  // 保存强调色
  const handleSaveAccent = useCallback(
    (accent: CustomAccent) => {
      if (editingAccent) {
        updateCustomAccent(editingAccent.id, accent);
      } else {
        addCustomAccent(accent);
      }
    },
    [editingAccent, addCustomAccent, updateCustomAccent],
  );

  // 执行删除
  const performDeleteCustomAccent = useCallback(
    (id: string) => {
      const accent = customAccents.find((a) => a.id === id);
      if (!accent) return;

      if (undoTimerRef.current) {
        window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }

      removeCustomAccent(id);
      setUndoDeletedAccent(accent);
      undoTimerRef.current = window.setTimeout(() => {
        setUndoDeletedAccent(null);
        undoTimerRef.current = null;
      }, 5000);
    },
    [customAccents, removeCustomAccent],
  );

  // 处理删除（可能需要确认）
  const handleDeleteAccent = useCallback(
    (id: string) => {
      if (confirmBeforeDelete) {
        setPendingDeleteAccentId(id);
      } else {
        performDeleteCustomAccent(id);
      }
    },
    [confirmBeforeDelete, performDeleteCustomAccent],
  );

  // 撤销删除
  const handleUndoDeleteAccent = useCallback(() => {
    if (!undoDeletedAccent) return;
    if (undoTimerRef.current) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    addCustomAccent(undoDeletedAccent);
    setUndoDeletedAccent(null);
  }, [undoDeletedAccent, addCustomAccent]);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
    };
  }, []);

  const langKey = getInterfaceLangKey(language);
  const settingsSections = useMemo<RenderSettingsSection[]>(() => {
    const sections = projectInterface?.setting || [];
    const langMap = interfaceTranslations[langKey] || {};

    return sections.map((section) => ({
      ...section,
      resolvedLabel: resolveSettingsText(section.label, section.name, langMap),
      resolvedDescription: resolveSettingsText(section.description, undefined, langMap),
    }));
  }, [projectInterface?.setting, interfaceTranslations, langKey]);

  // 目录索引配置（纯文本分组；Web UI 严格隐藏通知、AI 助手与更新分区，避免外部跳转到空组）
  const tocItems = useMemo(() => {
    const items: Array<{ id: string; labelKey: string }> = [
      { id: 'appearance', labelKey: 'settings.appearance' },
    ];
    if (settingsSections.length > 0) {
      items.push({ id: 'task-settings', labelKey: 'settings.taskSettings' });
    }
    items.push({ id: 'general', labelKey: 'settings.general' });
    items.push({ id: 'aggregator', labelKey: 'settings.aggregatorSource.navLabel' });
    items.push({ id: 'notification', labelKey: 'notification.title' });
    items.push({ id: 'hotkeys', labelKey: 'settings.hotkeys' });
    if (tauriRuntime) {
      items.push({ id: 'ai-assistant', labelKey: 'settings.aiAssistant' });
    }
    items.push({ id: 'webserver', labelKey: 'webserver.title' });
    if (projectInterface?.mirrorchyan_rid || projectInterface?.github) {
      items.push({ id: 'update', labelKey: 'mirrorChyan.title' });
    }
    items.push(
      { id: 'debug', labelKey: 'debug.title' },
      { id: 'feedback', labelKey: 'feedback.title' },
      { id: 'about', labelKey: 'about.title' },
    );
    return items;
  }, [projectInterface?.mirrorchyan_rid, projectInterface?.github, settingsSections.length, tauriRuntime]);

  const settingsNavLayoutKey = `${language}|${tocItems
    .map((item) => `${item.id}:${t(item.labelKey)}`)
    .join('|')}`;

  // 当前选中的单分组（左侧点击直接切换右侧渲染分组）
  const [failure, setFailure] = useState<FailureFeedback>();
  const [activeSection, setActiveSection] = useState('appearance');
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const settingsNavRef = useRef<HTMLElement>(null);
  const isMobile = useIsMobile();

  const effectiveSection = useMemo(() => {
    if (tocItems.some((item) => item.id === activeSection)) return activeSection;
    return tocItems[0]?.id ?? 'appearance';
  }, [tocItems, activeSection]);
  const previousSectionRef = useRef(effectiveSection);

  useEffect(() => {
    if (previousSectionRef.current === effectiveSection) return;
    previousSectionRef.current = effectiveSection;
    const animation = playInterfaceEntry(scrollContainerRef.current, interfaceMotionEnabled);
    return () => animation?.cancel();
  }, [effectiveSection, interfaceMotionEnabled]);

  const selectSection = useCallback((sectionId: string) => {
    if (sectionId !== 'feedback') setFailure(undefined);
    setActiveSection(sectionId);
    scrollContainerRef.current?.scrollTo({ top: 0 });
  }, []);

  // 由外部（如更新气泡里的加速下载入口）指定的目标分区，进入设置页后直接切换过去
  useEffect(() => {
    if (!settingsTargetSection) return;
    const isDeferredSection =
      !projectInterface &&
      (settingsTargetSection === 'update' || settingsTargetSection === 'task-settings');
    const target = typeof settingsTargetSection === 'string' ? settingsTargetSection : 'feedback';
    if (tocItems.some((item) => item.id === target)) {
      setFailure(typeof settingsTargetSection === 'string' ? undefined : settingsTargetSection.failure);
      setActiveSection(target);
      scrollContainerRef.current?.scrollTo({ top: 0 });
      setSettingsTargetSection(null);
      return;
    }
    if (!isDeferredSection) {
      setSettingsTargetSection(null);
    }
  }, [projectInterface, settingsTargetSection, setSettingsTargetSection, tocItems]);

  return (
    <div className="mp-motion-scope flex-1 min-h-0 flex flex-col bg-bg-canvas">
      {/* 顶部导航 */}
      <header className="mp-page-header">
        <div className="mp-page-header-left">
          {!isDesktopShell && (
            <button
              onClick={onClose ?? (() => setCurrentPage('main'))}
              className="p-2 rounded-lg hover:bg-bg-hover transition-colors"
            >
              <ArrowLeft className="w-5 h-5 text-text-secondary" />
            </button>
          )}
          <h1 className="mp-page-title">{t('settings.title')}</h1>
        </div>
        <div className="mp-page-header-right">
          <span className="text-xs text-text-muted whitespace-nowrap">
            {effectiveSection === 'feedback'
              ? t('feedback.temporary')
              : isMobile
                ? t('redesign.mobile.autoSaveShort', '自动保存')
                : t('settings.autoSaveHint', '所有修改自动保存')}
          </span>
        </div>
      </header>

      {/* 移动端：顶部横向可滚动分组条 */}
      {isMobile && (
        <nav
          aria-label={t('settings.title')}
          className="shrink-0 border-b border-border bg-bg-canvas px-3"
        >
          <div className="mp-tabs">
            {tocItems.map((item) => {
              const isActive = effectiveSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => selectSection(item.id)}
                  className={clsx('mp-tab', isActive && 'active')}
                >
                  <span>{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      {/* 主体区域：左侧纯文本目录 + 右侧单分组全宽内容 */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {/* 桌面端：左侧固定目录索引 */}
        {!isMobile && (
          <nav
            ref={settingsNavRef}
            aria-label={t('settings.title')}
            className="relative w-[184px] flex-shrink-0 bg-bg-canvas border-r border-border p-3 space-y-0.5 overflow-y-auto"
          >
            <SelectionIndicator
              containerRef={settingsNavRef}
              activeKey={effectiveSection}
              variant="nav"
              layoutKey={settingsNavLayoutKey}
              traverseOrdered
            />
            {tocItems.map((item) => {
              const isActive = effectiveSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => selectSection(item.id)}
                  data-selection-key={item.id}
                  className={clsx(
                    'relative z-[1] w-full h-8 flex items-center px-3 rounded-[8px] text-[13px] transition-colors text-left',
                    isActive
                      ? 'text-accent font-semibold'
                      : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                  )}
                >
                  <span className="truncate">{t(item.labelKey)}</span>
                </button>
              );
            })}
          </nav>
        )}

        {/* 右侧单分组全宽内容 */}
        <div className="flex-1 min-w-0 overflow-y-auto" ref={scrollContainerRef}>
          <div className="w-full min-h-full flex flex-col px-3 py-4 md:px-6 md:py-5">
            {effectiveSection === 'appearance' && (
              <AppearanceSection
                onOpenCreateAccentModal={openCreateAccentModal}
                onOpenEditAccentModal={openEditAccentModal}
                onDeleteAccent={handleDeleteAccent}
              />
            )}

            {effectiveSection === 'task-settings' && settingsSections.length > 0 && (
              <section id="section-task-settings" className="space-y-4">
                <h2 className="text-base font-bold text-text-primary">
                  {t('settings.taskSettings')}
                </h2>
                <div className="space-y-3">
                  {settingsSections.map((section) => (
                    <TaskSettingsSection
                      key={section.name}
                      section={section}
                      projectInterface={projectInterface}
                    />
                  ))}
                </div>
              </section>
            )}

            {effectiveSection === 'general' && <GeneralSection />}

            {effectiveSection === 'aggregator' && <AggregatorSection />}

            {effectiveSection === 'notification' && <NotificationSection />}

            {effectiveSection === 'hotkeys' && <HotkeySection />}

            {effectiveSection === 'ai-assistant' && tauriRuntime && <AiAssistantSection />}

            {effectiveSection === 'webserver' && <WebServerSection />}

            {effectiveSection === 'update' && <UpdateSection />}

            {effectiveSection === 'debug' && <DebugSection />}

            {effectiveSection === 'feedback' && <FeedbackSection failure={failure} />}

            {effectiveSection === 'about' && <AboutSection />}
          </div>
        </div>
      </div>

      {/* 自定义强调色编辑模态框 */}
      <CustomAccentModal
        isOpen={isAccentModalOpen}
        editingAccent={editingAccent}
        onClose={handleCloseAccentModal}
        onSave={handleSaveAccent}
      />

      {/* 删除自定义强调色确认框 */}
      <ConfirmDialog
        open={pendingDeleteAccentId !== null}
        title={t('settings.deleteCustomAccent')}
        message={t('settings.deleteCustomAccentConfirm')}
        cancelText={t('common.cancel')}
        confirmText={t('common.confirm')}
        destructive
        onCancel={() => setPendingDeleteAccentId(null)}
        onConfirm={() => {
          if (pendingDeleteAccentId) performDeleteCustomAccent(pendingDeleteAccentId);
          setPendingDeleteAccentId(null);
        }}
      />

      {/* Undo 删除提示 */}
      {undoDeletedAccent && (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50">
          <div className="mxu-overlay-surface flex items-center gap-3 px-4 py-3 rounded-xl border border-border bg-bg-secondary shadow-2xl">
            <span className="text-sm text-text-secondary">
              {t('settings.customAccentDeleted', { name: undoDeletedAccent.name })}
            </span>
            <button
              type="button"
              onClick={handleUndoDeleteAccent}
              className="px-3 py-1.5 rounded-lg text-sm font-medium bg-bg-tertiary hover:bg-bg-hover text-text-secondary transition-colors"
            >
              {t('common.undo')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
