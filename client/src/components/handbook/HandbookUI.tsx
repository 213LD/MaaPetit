import { useEffect, useId, useRef, type ReactNode, type Ref } from 'react';
import { ArrowLeft, Check, Grid2X2, List, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { ModalPortal, useModalFocusTrap } from '../ui/Modal';
import { MobileNavTrigger } from '../shell/MobileNavTrigger';
import { HandbookItemIcon } from './HandbookItemIcon';

export type HandbookLayout = 'grid' | 'list';
export type ProgressFilter = 'all' | 'missing' | 'owned';

export const handbookControl =
  'rounded-[8px] border border-border bg-bg-elevated px-3 py-1.5 text-[13px] text-text-primary hover:border-border-strong transition-colors';
export const handbookSelected =
  'border-accent! bg-accent/15! text-text-primary font-semibold ring-1 ring-accent/35';
export const handbookGrid = 'grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4';

export function WorkbenchBackPill({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button type="button" onClick={onClick} className="mp-dex-crumb">
      <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
      <span>{t('handbook.backTo', { label })}</span>
    </button>
  );
}

export function WorkbenchNavigationBack({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const label = t('handbook.backToPreviousWorkbench');
  return (
    <button
      type="button"
      onClick={onBack}
      className={clsx(handbookControl, 'inline-flex shrink-0 items-center gap-1.5 px-2')}
      aria-label={label}
      title={label}
    >
      <ArrowLeft className="h-4 w-4" />
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}

export function HandbookProgressPill({
  label,
  current,
  total,
  tone = 'accent',
}: {
  label: string;
  current: number;
  total: number;
  tone?: 'accent' | 'ok';
}) {
  const pct = Math.min(100, Math.round((current / Math.max(1, total)) * 100));
  return (
    <div className="mp-dex-prog" aria-label={`${label} ${current}/${total}`}>
      <span className="hidden md:inline">{label}</span>
      <span className="text-text-primary">
        {current} / {total}
      </span>
      <span className="mp-dex-prog-bar hidden md:inline-block" aria-hidden="true">
        <span
          className={clsx('mp-dex-prog-fill', (tone === 'ok' || pct === 100) && 'ok')}
          style={{ width: `${pct}%` }}
        />
      </span>
    </div>
  );
}

export function HandbookModal({
  open,
  onClose,
  onBack,
  navigationBack,
  title,
  children,
  saveFailed,
  variant = 'modal',
  headerLeft,
  headerExtra,
  backBanner,
  noBodyPadding = false,
}: {
  open: boolean;
  onClose: () => void;
  onBack?: () => void;
  navigationBack?: () => void;
  title: string;
  children: ReactNode;
  saveFailed?: boolean;
  variant?: 'modal' | 'page';
  headerLeft?: ReactNode;
  headerExtra?: ReactNode;
  backBanner?: ReactNode;
  noBodyPadding?: boolean;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const isPage = variant === 'page';

  useModalFocusTrap({
    active: open && !isPage,
    containerRef: dialog,
    onEscape: onBack ?? navigationBack ?? onClose,
  });
  if (!open) return null;

  if (isPage) {
    return (
      <div className="flex-1 min-h-0 flex flex-col bg-bg-canvas text-text-primary overflow-hidden">
        <header className="mp-page-header">
          <div className="mp-page-header-left">
            <MobileNavTrigger />
            {backBanner && <span className="hidden md:inline-flex shrink-0">{backBanner}</span>}
            {headerLeft ? (
              headerLeft
            ) : (
              <h1 id={titleId} className="mp-page-title">
                {title}
              </h1>
            )}
          </div>
          {headerExtra && <div className="mp-page-header-right">{headerExtra}</div>}
        </header>
        {backBanner && (
          <div className="md:hidden shrink-0 h-[34px] px-3 border-b border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] flex items-center">
            {backBanner}
          </div>
        )}
        {saveFailed && (
          <p
            role="alert"
            className="shrink-0 border-b border-warning/30 bg-warning/10 px-3 md:px-6 py-2 text-xs text-text-primary"
          >
            {t('common.workbenchSaveFailed')}
          </p>
        )}
        <div
          className={clsx(
            'flex-1 min-h-0 flex flex-col',
            noBodyPadding ? 'overflow-hidden' : 'overflow-y-auto px-3 py-3 md:px-6 md:py-5',
          )}
        >
          {children}
        </div>
      </div>
    );
  }

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[130] grid place-items-center bg-black/60 p-4 sm:p-6"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="flex max-h-[92vh] w-full max-w-6xl min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary text-text-primary shadow-2xl"
        >
          <header className="flex items-center justify-between gap-3 border-b border-border p-4 sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              {navigationBack && <WorkbenchNavigationBack onBack={navigationBack} />}
              <h2 id={titleId} className="min-w-0 text-lg font-bold">
                {title}
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              className={handbookControl}
              aria-label={t('handbook.close')}
            >
              <X size={18} />
            </button>
          </header>
          {saveFailed && (
            <p
              role="alert"
              className="border-b border-warning/30 bg-warning/10 px-6 py-2 text-sm text-text-primary"
            >
              {t('common.workbenchSaveFailed')}
            </p>
          )}
          <div className="min-h-0 overflow-y-auto p-4 sm:p-6">
            {onBack && <HandbookBack onBack={onBack} />}
            {children}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

export function HandbookBack({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => back.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <button
      ref={back}
      type="button"
      className={clsx(handbookControl, 'mb-4 inline-flex items-center gap-2')}
      onClick={onBack}
    >
      <ArrowLeft size={16} /> {t('handbook.back')}
    </button>
  );
}

export function HandbookSearch({
  value,
  onChange,
  placeholder,
  className,
}: {
  value: string;
  onChange: (query: string) => void;
  placeholder?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const label = placeholder ?? t('handbook.search');
  return (
    <div
      className={clsx(
        'relative flex items-center h-8 min-w-[180px] flex-1 max-w-[280px] rounded-[8px] border border-border bg-bg-elevated px-2.5 gap-2 focus-within:border-accent transition-colors',
        className,
      )}
    >
      <Search className="w-3.5 h-3.5 text-text-muted shrink-0 pointer-events-none" aria-hidden="true" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        className="w-full min-w-0 bg-transparent text-[13px] text-text-primary placeholder:text-text-secondary placeholder:opacity-100 focus:outline-none"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

export function HandbookChoice<T extends string>({
  value,
  options,
  onChange,
  label,
  ref,
}: {
  ref?: Ref<HTMLDivElement>;
  value: T;
  options: ReadonlyArray<{ id: T; label: string }>;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div ref={ref} role="group" aria-label={label} className="mp-segmented">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={option.id === value}
          onClick={() => onChange(option.id)}
          className={clsx('mp-segmented-item', option.id === value && 'is-active')}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function HandbookLayoutToggle({
  value,
  onChange,
}: {
  value: HandbookLayout;
  onChange: (layout: HandbookLayout) => void;
}) {
  const { t } = useTranslation();
  return (
    <div role="group" aria-label={t('handbook.layout')} className="mp-segmented">
      {(
        [
          ['grid', Grid2X2],
          ['list', List],
        ] as const
      ).map(([mode, Icon]) => (
        <button
          key={mode}
          type="button"
          aria-label={t(`handbook.${mode}`)}
          aria-pressed={value === mode}
          className={clsx('mp-segmented-item !px-2', value === mode && 'is-active')}
          onClick={() => onChange(mode)}
        >
          <Icon size={14} />
        </button>
      ))}
    </div>
  );
}

export function HandbookMark({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      onClick={onToggle}
      title={label}
      aria-label={label}
      className={clsx('mp-dex-check', checked && 'on')}
    >
      <Check size={14} strokeWidth={2.5} />
    </button>
  );
}

export function HandbookCard({
  name,
  icon,
  subtitle,
  badge,
  layout = 'grid',
  onOpen,
  mark,
}: {
  name: string;
  icon: string;
  subtitle?: ReactNode;
  badge?: ReactNode;
  layout?: HandbookLayout;
  onOpen: () => void;
  mark?: { checked: boolean; label: string; onToggle: () => void };
}) {
  return (
    <article className="relative min-w-0 rounded-[8px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors">
      <button
        type="button"
        onClick={onOpen}
        className={clsx(
          'flex w-full min-w-0 items-center gap-3 rounded-[8px] text-left',
          layout === 'grid' ? 'p-3.5 pr-11' : 'px-3.5 py-2.5 pr-12',
        )}
      >
        <span
          className={clsx(
            'shrink-0 grid place-items-center rounded-[8px] bg-bg-panel border border-border/60 overflow-hidden',
            layout === 'grid' ? 'w-12 h-12' : 'w-10 h-10',
          )}
        >
          <HandbookItemIcon name={icon} size={layout === 'grid' ? 42 : 34} rounded />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span className="break-words text-sm font-semibold text-text-primary leading-5">
              {name}
            </span>
            {badge && (
              <span className="mp-pill mp-pill-neutral border-accent/35 text-text-primary">
                {badge}
              </span>
            )}
          </span>
          {subtitle && (
            <span className="break-words text-xs text-text-secondary leading-4">{subtitle}</span>
          )}
        </span>
      </button>
      {mark && (
        <div className="absolute right-3 top-3">
          <HandbookMark {...mark} />
        </div>
      )}
    </article>
  );
}

export function HandbookSection({
  title,
  children,
  id,
}: {
  title: string;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section
      id={id}
      className="min-w-0 space-y-3 rounded-[8px] border border-border bg-bg-elevated p-4"
    >
      <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
      {children}
    </section>
  );
}

export function HandbookHero({
  name,
  icon,
  caption,
  tone = 'accent',
  children,
}: {
  name: string;
  icon: string;
  caption?: string;
  tone?: 'accent' | 'success' | 'warning';
  children?: ReactNode;
}) {
  return (
    <section
      className={clsx(
        'flex flex-wrap items-center gap-4 rounded-[8px] border border-border bg-bg-elevated p-4',
        {
          accent: 'border-border',
          success: 'border-success/35',
          warning: 'border-warning/35',
        }[tone],
      )}
    >
      <HandbookItemIcon name={icon} size={80} rounded />
      <div className="min-w-0 flex-1 space-y-2">
        <h3 className="break-words text-xl font-bold text-text-primary">{name}</h3>
        {caption && <p className="text-xs text-text-secondary">{caption}</p>}
        {children}
      </div>
    </section>
  );
}

export function HandbookLink({
  icon,
  children,
  onClick,
  active = false,
}: {
  icon?: string;
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
}) {
  const content = (
    <>
      {icon && <HandbookItemIcon name={icon} size={28} />}
      <span className="min-w-0">{children}</span>
    </>
  );
  const className = clsx(
    handbookControl,
    'inline-flex min-w-0 max-w-full items-center gap-2 [overflow-wrap:anywhere] text-left',
    active && 'border-accent bg-[var(--mp-accent-soft)]',
  );
  return onClick ? (
    <button type="button" className={className} onClick={onClick}>
      {content}
    </button>
  ) : (
    <span className={className}>{content}</span>
  );
}
