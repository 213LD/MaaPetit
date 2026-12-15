import { useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, rectSortingStrategy } from '@dnd-kit/sortable';

import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { getAccentInfoList, type AccentColor, type CustomAccent } from '@/themes';
import { SortableAccentTile } from './SortableAccentTile';
import { isTauri } from '@/utils/windowUtils';
import { getApiBase } from '@/utils/backendApi';

interface AppearanceSectionProps {
  onOpenCreateAccentModal: () => void;
  onOpenEditAccentModal: (accent: CustomAccent) => void;
  onDeleteAccent: (id: string) => void;
}

export function AppearanceSection({
  onOpenCreateAccentModal,
  onOpenEditAccentModal,
  onDeleteAccent,
}: AppearanceSectionProps) {
  const { t } = useTranslation();
  const {
    theme,
    setTheme,
    accentColor,
    setAccentColor,
    customAccents,
    reorderCustomAccents,
    language,
    setLanguage,
    backgroundImage,
    setBackgroundImage,
    backgroundOpacity,
    setBackgroundOpacity,
  } = useAppStore(
    useShallow((state) => ({
      theme: state.theme,
      setTheme: state.setTheme,
      accentColor: state.accentColor,
      setAccentColor: state.setAccentColor,
      customAccents: state.customAccents,
      reorderCustomAccents: state.reorderCustomAccents,
      language: state.language,
      setLanguage: state.setLanguage,
      backgroundImage: state.backgroundImage,
      setBackgroundImage: state.setBackgroundImage,
      backgroundOpacity: state.backgroundOpacity,
      setBackgroundOpacity: state.setBackgroundOpacity,
    })),
  );

  // 获取强调色列表（包含自定义强调色）
  const accentColors = useMemo(
    () => getAccentInfoList(language, customAccents),
    [language, customAccents],
  );

  const customAccentIds = useMemo(() => customAccents.map((a) => a.id), [customAccents]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const handleAccentDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const oldIndex = customAccentIds.indexOf(String(active.id));
      const newIndex = customAccentIds.indexOf(String(over.id));
      if (oldIndex === -1 || newIndex === -1) return;
      reorderCustomAccents(oldIndex, newIndex);
    },
    [customAccentIds, reorderCustomAccents],
  );

  const handleLanguageChange = (
    lang: 'system' | 'zh-CN' | 'zh-TW' | 'en-US' | 'ja-JP' | 'ko-KR' | 'vi-VN',
  ) => {
    setLanguage(lang);
  };

  return (
    <section id="section-appearance" className="space-y-4">
      <h2 className="text-base font-bold text-text-primary">{t('settings.appearance')}</h2>

      {/* 语言（3 列网格） */}
      <div className="mp-card">
        <div className="mp-card-head">
          <h3 className="mp-card-title">{t('settings.language')}</h3>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 p-4">
          {(
            [
              { value: 'system', label: t('settings.languageSystem') },
              { value: 'zh-CN', label: '简体中文' },
              { value: 'zh-TW', label: '繁體中文' },
              { value: 'en-US', label: 'English' },
              { value: 'ja-JP', label: '日本語' },
              { value: 'ko-KR', label: '한국어' },
              { value: 'vi-VN', label: 'Tiếng Việt' },
            ] as const
          ).map((opt) => {
            const active = language === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => handleLanguageChange(opt.value)}
                className={clsx(
                  'h-9 px-3 rounded-[8px] border text-[13px] transition-colors flex items-center justify-center',
                  active
                    ? 'border-accent bg-[var(--mp-selected-bg)] text-accent font-semibold'
                    : 'border-border bg-bg-canvas text-text-secondary hover:border-border-strong hover:text-text-primary font-medium',
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 主题（三段式浅色/深色/系统） */}
      <div className="mp-card">
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">{t('settings.theme')}</div>
          </div>
          <div className="mp-set-row-right">
            <div className="mp-segmented" role="group" aria-label={t('settings.theme')}>
              {(['light', 'dark', 'system'] as const).map((t_) => {
                const active = theme === t_;
                return (
                  <button
                    key={t_}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTheme(t_)}
                    className={clsx('mp-segmented-item', active && 'is-active')}
                  >
                    {t(`settings.theme${t_.charAt(0).toUpperCase() + t_.slice(1)}`)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* 强调色（3 列命名双色圆点网格 + 虚线添加位） */}
      <div className="mp-card">
        <div className="mp-card-head">
          <h3 className="mp-card-title">{t('settings.accentColor')}</h3>
        </div>
        <div className="p-4">
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleAccentDragEnd}
          >
            <SortableContext items={customAccentIds} strategy={rectSortingStrategy}>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {accentColors.map((accent) => {
                  const isSelected = accentColor === accent.name;
                  if (accent.isCustom) {
                    const customAccent = customAccents.find((a) => a.name === accent.name);
                    if (!customAccent) return null;
                    return (
                      <SortableAccentTile
                        key={customAccent.id}
                        accent={accent}
                        customAccent={customAccent}
                        isSelected={isSelected}
                        onSelect={() => setAccentColor(accent.name as AccentColor)}
                        onEdit={() => onOpenEditAccentModal(customAccent)}
                        onDelete={() => onDeleteAccent(customAccent.id)}
                      />
                    );
                  }

                  return (
                    <button
                      key={accent.name}
                      type="button"
                      onClick={() => setAccentColor(accent.name as AccentColor)}
                      className={clsx(
                        'h-10 relative flex items-center gap-2 px-3 rounded-[8px] text-[13px] transition-colors border',
                        isSelected
                          ? 'border-accent bg-[var(--mp-selected-bg)] text-accent font-semibold'
                          : 'border-border bg-bg-elevated text-text-secondary hover:border-border-strong hover:text-text-primary font-medium',
                      )}
                      aria-pressed={isSelected}
                    >
                      <span
                        className="w-5 h-5 rounded-full flex-shrink-0 border border-border"
                        style={{
                          background: `linear-gradient(135deg, ${accent.color} 50%, ${accent.secondary ?? accent.color} 50%)`,
                        }}
                      />
                      <span className="truncate">{accent.label}</span>
                    </button>
                  );
                })}

                {/* + 新增自定义强调色 */}
                <button
                  type="button"
                  onClick={onOpenCreateAccentModal}
                  className="h-10 flex items-center justify-center px-3 rounded-[8px] text-[13px] font-medium bg-bg-canvas border border-dashed border-border-strong hover:border-accent hover:text-accent text-text-muted transition-colors"
                  title={t('settings.addCustomAccent')}
                >
                  <span>+ {t('common.add', '添加')}</span>
                </button>
              </div>
            </SortableContext>
          </DndContext>
        </div>
      </div>

      {/* 背景图片与不透明度 */}
      <div className="mp-card">
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">{t('settings.backgroundImage')}</div>
            {backgroundImage && (
              <div className="text-xs text-text-muted truncate">{backgroundImage}</div>
            )}
          </div>
          <div className="mp-set-row-right">
            <button
              type="button"
              onClick={async () => {
                if (!isTauri()) {
                  const picker = document.createElement('input');
                  picker.type = 'file';
                  picker.accept = 'image/png,image/jpeg,image/webp';
                  picker.onchange = async () => {
                    const file = picker.files?.[0];
                    if (!file) return;
                    try {
                      const response = await fetch(`${getApiBase()}/background-image`, { method: 'POST', body: file });
                      if (!response.ok) throw new Error(String(response.status));
                      setBackgroundImage(await response.json());
                    } catch (error) {
                      window.alert(t('settings.backgroundImage') + ' · ' + String(error));
                    }
                  };
                  picker.click();
                  return;
                }
                try {
                  const { open } = await import('@tauri-apps/plugin-dialog');
                  const file = await open({
                    multiple: false,
                    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
                  });
                  const path = Array.isArray(file) ? file[0] : file;
                  if (path) {
                    const { invoke } = await import('@tauri-apps/api/core');
                    setBackgroundImage(await invoke<string>('import_background', { path }));
                  }
                } catch (err) {
                  console.error('Failed to select background image:', err);
                }
              }}
              className="mp-btn mp-btn-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('settings.selectBackgroundImage')}
            </button>
            <button
              type="button"
              disabled={!backgroundImage}
              onClick={() => setBackgroundImage(undefined)}
              className="mp-btn mp-btn-sm mp-btn-ghost disabled:opacity-45"
            >
              {t('settings.removeBackgroundImage')}
            </button>
          </div>
        </div>
        <div className={clsx('mp-set-row', !backgroundImage && 'opacity-50')}>
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">{t('settings.backgroundOpacity')}</div>
          </div>
          <div className="mp-set-row-right">
            <input
              type="range"
              min="0"
              max="100"
              disabled={!backgroundImage}
              value={backgroundOpacity}
              onChange={(e) => setBackgroundOpacity(Number(e.target.value))}
              className="w-[180px] accent-accent cursor-pointer disabled:cursor-not-allowed"
            />
            <span className="w-9 text-right text-xs font-mono font-semibold text-text-secondary tabular-nums">
              {backgroundOpacity}%
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
