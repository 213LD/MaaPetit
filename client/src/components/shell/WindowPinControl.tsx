import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertTriangle, Pin, PinOff } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';

import { useAppStore } from '@/stores/appStore';
import { ModalPortal } from '@/components/ui/Modal';
import { SwitchTrack } from '@/components/ui/SwitchTrack';

/**
 * 状态栏「窗口置顶（Pin）」入口。
 *
 * 置顶且开启「点击穿透」后整窗收不到鼠标事件，因此弹层里必须把「按住 Alt 才能操作窗口」
 * 写得足够显眼——这是玩家解除穿透的唯一入口，藏起来等于把人锁在点不动的窗口里。
 *
 * 穿透与透明度是 Windows 专属能力（Rust 侧 `CLICK_THROUGH_SUPPORTED` 在其它平台为 false），
 * 非 Windows 后端只保留置顶开关，不渲染用不了的控件。
 */
export function WindowPinControl() {
  const { t } = useTranslation();
  const { windowPin, setWindowPin, backendOS } = useAppStore(
    useShallow((state) => ({
      windowPin: state.windowPin,
      setWindowPin: state.setWindowPin,
      backendOS: state.backendOS,
    })),
  );

  // 后端 OS 未知（纯前端 dev 预览）时回退到浏览器判断，与 ActionItem 保持同一套约定。
  const isWindowsBackend = backendOS
    ? backendOS === 'windows'
    : navigator.userAgent.toLowerCase().includes('win');

  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ right: number; bottom: number }>({
    right: 8,
    bottom: 40,
  });

  const updatePosition = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPosition({
      right: Math.max(8, window.innerWidth - rect.right),
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const handleResize = () => updatePosition();
    // 置顶 + 穿透时点击会直接落到下面的游戏，`mousedown` 根本到不了本窗口，
    // 弹层就会一直浮在屏幕上。窗口失焦是唯一能稳定拿到的信号，靠它自动收起。
    const handleBlur = () => setOpen(false);

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    window.addEventListener('blur', handleBlur);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('blur', handleBlur);
    };
  }, [open, updatePosition]);

  const pinned = windowPin.enabled;
  const clickThroughActive = pinned && windowPin.clickThrough && isWindowsBackend;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-testid="statusbar-window-pin"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        title={pinned ? t('windowPin.pinned') : t('windowPin.title')}
        aria-label={pinned ? t('windowPin.pinned') : t('windowPin.title')}
        className={clsx(
          'w-6 h-6 rounded-[4px] inline-flex items-center justify-center transition-colors',
          pinned
            ? 'text-accent bg-[var(--mp-accent-soft)]'
            : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
        )}
      >
        {pinned ? <Pin className="w-3.5 h-3.5" /> : <PinOff className="w-3.5 h-3.5" />}
      </button>

      {open && (
        <ModalPortal>
          <div
            ref={panelRef}
            role="dialog"
            aria-label={t('windowPin.title')}
            style={{ right: position.right, bottom: position.bottom }}
            className="fixed z-[300] w-[19rem] rounded-lg border border-border-strong bg-bg-elevated shadow-xl p-3 space-y-3 text-xs text-text-secondary"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-text-primary">{t('windowPin.title')}</span>
              <button
                type="button"
                role="switch"
                aria-checked={pinned}
                onClick={() => setWindowPin({ enabled: !pinned })}
                className="inline-flex items-center"
                title={t('windowPin.enable')}
              >
                <SwitchTrack checked={pinned} compact />
              </button>
            </div>

            <p className="leading-relaxed text-text-muted">{t('windowPin.hint')}</p>

            {isWindowsBackend && (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span>{t('windowPin.clickThrough')}</span>
                  {/* 穿透是持久化偏好，未置顶时也允许提前设置——否则不想开穿透的用户
                      必须先置顶（窗口立刻点不动）再按住 Alt 一手去关，纯属自找麻烦。 */}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={windowPin.clickThrough}
                    onClick={() => setWindowPin({ clickThrough: !windowPin.clickThrough })}
                    className="inline-flex items-center"
                    title={t('windowPin.clickThrough')}
                  >
                    <SwitchTrack checked={windowPin.clickThrough} compact />
                  </button>
                </div>
                <p className="leading-relaxed text-text-muted">
                  {t('windowPin.clickThroughHint')}
                </p>
              </div>
            )}

            {/* 穿透期间整窗收不到鼠标事件，Alt 是唯一的解除入口，必须一眼能看到。
                只在穿透真正生效时出现：没置顶或关掉穿透时提示「按住 Alt」反而会误导。 */}
            {clickThroughActive && (
              <div className="rounded-md border border-warning/60 bg-warning/15 px-2.5 py-2 space-y-1 text-warning">
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('windowPin.altTitle')}</span>
                </div>
                <p className="leading-relaxed text-text-secondary">
                  {t('windowPin.altHintBefore')}
                  <kbd className="mp-kbd mx-1 !h-5 !px-1.5 !rounded-[4px] align-middle">Alt</kbd>
                  {t('windowPin.altHintAfter')}
                </p>
              </div>
            )}

            {isWindowsBackend && (
              <div className={clsx('space-y-1', !pinned && 'opacity-50')}>
                <div className="flex items-center justify-between">
                  <span>{t('windowPin.opacity')}</span>
                  <span className="font-mono tabular-nums text-text-primary">
                    {windowPin.opacity}%
                  </span>
                </div>
                <input
                  type="range"
                  min={40}
                  max={100}
                  step={1}
                  value={windowPin.opacity}
                  disabled={!pinned}
                  onChange={(event) => setWindowPin({ opacity: Number(event.target.value) })}
                  className="w-full accent-[var(--color-accent)] cursor-pointer disabled:cursor-not-allowed"
                />
              </div>
            )}

            <p className="leading-relaxed text-text-muted">
              {t('windowPin.noPersistHint')}
              {isWindowsBackend && ` ${t('windowPin.clickThroughRemembered')}`}
            </p>
          </div>
        </ModalPortal>
      )}
    </>
  );
}
