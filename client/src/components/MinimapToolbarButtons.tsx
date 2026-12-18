/** 工具栏紧凑悬浮小地图开关与编辑/锁定切换按钮（仅 Tauri 桌面端显示）。 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { AppWindow, Layers, Lock, Map as MapIcon, Pencil } from 'lucide-react';
import clsx from 'clsx';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { ButtonGroup } from './ui/ButtonGroup';
import { Tooltip } from './ui/Tooltip';

function formatInvokeError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err.trim()) return err.trim();
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function MinimapToolbarButtons({ placement = 'toolbar' }: { placement?: 'toolbar' | 'header' | 'status' }) {
  const desktopHeaderMode = placement === 'header';
  const { t, i18n } = useTranslation();
  const minimap = useAppStore((state) => state.minimapSettings);
  const updateMinimapSettings = useAppStore((state) => state.updateMinimapSettings);
  const [visible, setVisible] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const lastOpenedAtRef = useRef(0);

  const reportError = (action: string, err: unknown) => {
    const detail = formatInvokeError(err);
    const message = `${action}: ${detail}`;
    console.error('[minimap]', message, err);
    setLastError(message);
    const store = useAppStore.getState();
    const targetId = store.activeInstanceId || store.instances[0]?.id;
    if (targetId) {
      store.addLog(targetId, { type: 'error', message });
    }
  };

  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    const unsubs: Array<() => void> = [];

    void (async () => {
      try {
        const [em, vis] = await Promise.all([
          invoke<boolean>('get_minimap_edit_mode'),
          invoke<boolean>('get_minimap_visible').catch(() => false),
        ]);
        if (alive) {
          setEditing(Boolean(em));
          setVisible(Boolean(vis));
          if (vis) lastOpenedAtRef.current = Date.now();
        }
      } catch (err) {
        console.warn('[minimap] failed to query initial minimap state:', err);
      }
      const u1 = await listen<boolean>('minimap:visibility', (ev) => {
        if (!alive) return;
        const next = Boolean(ev.payload);
        if (next) lastOpenedAtRef.current = Date.now();
        setVisible(next);
        updateMinimapSettings({ enabled: next });
      });
      const u2 = await listen<boolean>('minimap:edit-mode', (ev) => {
        if (alive) setEditing(Boolean(ev.payload));
      });
      if (alive) {
        unsubs.push(u1, u2);
      } else {
        u1();
        u2();
      }
    })();

    return () => {
      alive = false;
      for (const fn of unsubs) fn();
    };
  }, [updateMinimapSettings]);

  if (!isTauri()) return null;

  const pushSettingsToBackend = () =>
    invoke('sync_minimap_settings', {
      settings: {
        autoShow: Boolean(minimap.autoShow),
        x: minimap.x ?? null,
        y: minimap.y ?? null,
        width: minimap.width,
        height: minimap.height,
        opacity: minimap.opacity,
        viewMode: minimap.viewMode,
        zoom: minimap.zoom,
        language: i18n.resolvedLanguage || i18n.language,
        windowMode: minimap.windowMode ?? 'overlay',
        allowCapture: minimap.allowCapture ?? false,
      },
      broadcast: true,
    }).catch((err) => {
      console.warn('[minimap] sync_minimap_settings failed:', err);
    });

  const handleToggleWindow = async () => {
    if (busyRef.current) return;
    if (visible && Date.now() - lastOpenedAtRef.current < 350) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      if (visible) {
        await invoke('close_minimap_window');
        setVisible(false);
        setEditing(false);
        setLastError(null);
        updateMinimapSettings({ enabled: false });
      } else {
        await pushSettingsToBackend();
        await invoke('open_minimap_window', {
          x: minimap.x ?? null,
          y: minimap.y ?? null,
          width: minimap.width,
          height: minimap.height,
          editMode: false,
        });
        lastOpenedAtRef.current = Date.now();
        setVisible(true);
        setLastError(null);
        updateMinimapSettings({ enabled: true });
      }
    } catch (err) {
      reportError(visible ? t('minimap.close') : t('minimap.open'), err);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleToggleEdit = async () => {
    if (busyRef.current || !visible) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const next = !editing;
      await invoke('set_minimap_edit_mode', { editing: next });
      setEditing(next);
      setLastError(null);
    } catch (err) {
      reportError(t('minimap.editMode'), err);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const isWindowed = (minimap.windowMode ?? 'overlay') === 'windowed';

  const handleToggleWindowMode = async () => {
    if (busyRef.current || !visible) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const next = isWindowed ? 'overlay' : 'windowed';
      const applied = await invoke<'overlay' | 'windowed'>('set_minimap_window_mode', { windowMode: next });
      updateMinimapSettings({ windowMode: applied });
      setLastError(null);
    } catch (err) {
      reportError(isWindowed ? t('minimap.switchToOverlay') : t('minimap.switchToWindowed'), err);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const toggleTitle = lastError
    ? `${visible ? t('minimap.close') : t('minimap.open')} (${lastError})`
    : visible
      ? t('minimap.close')
      : t('minimap.open');

  const editTitle = `${editing ? t('minimap.lockDone') : t('minimap.editMode')} (${minimap.editHotkey})`;
  const modeTitle = isWindowed ? t('minimap.switchToOverlay') : t('minimap.switchToWindowed');

  if (placement === 'status') {
    const action = (label: string, active: boolean, onClick: () => Promise<void>, Icon: typeof MapIcon) => (
      <Tooltip content={label}>
        <button
          type="button"
          aria-label={label}
          aria-pressed={active}
          aria-disabled={busy}
          onClick={() => void onClick()}
          className={clsx(
            'size-6 rounded-[4px] inline-flex items-center justify-center transition-colors',
            active
              ? 'text-accent bg-[var(--mp-accent-soft)]'
              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
            busy && 'opacity-60',
          )}
        >
          <Icon className="size-3.5" aria-hidden="true" />
        </button>
      </Tooltip>
    );
    return (
      <div role="group" aria-label={t('minimap.toggleTitle')} className="inline-flex shrink-0 items-center gap-1">
        {action(toggleTitle, visible, handleToggleWindow, MapIcon)}
        {visible && action(editTitle, editing, handleToggleEdit, editing ? Lock : Pencil)}
        {visible && action(modeTitle, isWindowed, handleToggleWindowMode, isWindowed ? Layers : AppWindow)}
      </div>
    );
  }

  return (
    <ButtonGroup ariaLabel={t('minimap.toggleTitle')}>
      <button
        type="button"
        aria-disabled={busy}
        onClick={() => void handleToggleWindow()}
        className={clsx(
          desktopHeaderMode
            ? 'mp-btn mp-btn-sm mp-header-action whitespace-nowrap'
            : 'flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-sm transition-colors',
          busy && 'opacity-60',
          visible
            ? desktopHeaderMode
              ? '!border-accent !text-accent bg-[var(--mp-selected-bg)]'
              : 'bg-accent/10 text-accent'
            : lastError
              ? 'text-red-500 hover:bg-red-500/10'
              : !desktopHeaderMode && 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
        )}
        title={toggleTitle}
      >
        <MapIcon className="w-4 h-4" />
        <span className={desktopHeaderMode ? 'mp-header-action-label' : 'hidden md:inline'}>
          {t('minimap.toggleTitle')}
        </span>
      </button>
      <button
        type="button"
        disabled={!visible}
        aria-disabled={busy || !visible}
        onClick={() => void handleToggleEdit()}
        className={clsx(
          desktopHeaderMode ? 'mp-btn mp-btn-sm mp-header-icon-action' : 'p-1.5 rounded-lg text-sm transition-colors',
          !visible ? 'opacity-45 cursor-not-allowed' : busy ? 'opacity-60' : '',
          editing
            ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
            : !desktopHeaderMode && 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
        )}
        title={visible ? editTitle : t('minimap.requiresVisible')}
      >
        {editing ? <Lock className="w-3.5 h-3.5" /> : <Pencil className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        disabled={!visible}
        aria-disabled={busy || !visible}
        onClick={() => void handleToggleWindowMode()}
        className={clsx(
          desktopHeaderMode ? 'mp-btn mp-btn-sm mp-header-icon-action' : 'p-1.5 rounded-lg text-sm transition-colors',
          !visible ? 'opacity-45 cursor-not-allowed' : busy ? 'opacity-60' : '',
          isWindowed
            ? 'bg-indigo-500/20 text-indigo-600 dark:text-indigo-300'
            : !desktopHeaderMode && 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
        )}
        title={visible ? modeTitle : t('minimap.requiresVisible')}
      >
        {isWindowed ? <Layers className="w-3.5 h-3.5" /> : <AppWindow className="w-3.5 h-3.5" />}
      </button>
    </ButtonGroup>
  );
}
