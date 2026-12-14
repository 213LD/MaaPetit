import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { History, Loader2, RefreshCw, ScrollText, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { openUrl } from '@tauri-apps/plugin-opener';
import clsx from 'clsx';

import { useAppStore } from '@/stores/appStore';
import { simpleMarkdownToHtml } from '@/services/contentResolver';
import {
  findChangelogEntryForVersion,
  isDebugVersion,
  loadLocalChangelog,
  normalizeChangelogVersion,
  parseChangelogEntries,
  type ChangelogEntry,
} from '@/services/updateService';
import { isTauri, loggers } from '@/utils';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';

export type ChangelogTab = 'current' | 'history';

export interface ChangelogSelection {
  currentEntry: ChangelogEntry | null;
  displayEntry: ChangelogEntry | null;
  unmatchedCurrentVersion: boolean;
}

/**
 * Pure selector for choosing the active changelog entry for the current tab or history view.
 * Falls back to the newest entry when the running build version has no dedicated section yet.
 */
export function resolveChangelogSelection(
  entries: readonly ChangelogEntry[],
  currentVersion: string | undefined | null,
  tab: ChangelogTab,
  selectedHistoryVersion: string,
): ChangelogSelection {
  const normalizedCurrent = normalizeChangelogVersion(currentVersion);
  const currentEntry = findChangelogEntryForVersion(entries, normalizedCurrent);
  if (tab === 'history') {
    const matchedHistory =
      entries.find((entry) => entry.version === selectedHistoryVersion)
      ?? currentEntry
      ?? entries[0]
      ?? null;
    return {
      currentEntry,
      displayEntry: matchedHistory,
      unmatchedCurrentVersion: false,
    };
  }
  const hasRealCurrentVersion = Boolean(normalizedCurrent) && !isDebugVersion(normalizedCurrent);
  return {
    currentEntry,
    displayEntry: currentEntry ?? entries[0] ?? null,
    unmatchedCurrentVersion: hasRealCurrentVersion && !currentEntry && entries.length > 0,
  };
}

interface ChangelogModalProps {
  onClose: () => void;
  initialTab?: ChangelogTab;
}

type LoadState =
  | { status: 'loading'; entries: ChangelogEntry[] }
  | { status: 'ready'; entries: ChangelogEntry[] }
  | { status: 'error'; entries: ChangelogEntry[] };

export function ChangelogModal({ onClose, initialTab = 'current' }: ChangelogModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const currentVersion = useAppStore((state) => state.projectInterface?.version || '');
  const normalizedCurrent = normalizeChangelogVersion(currentVersion);

  const [tab, setTab] = useState<ChangelogTab>(initialTab);
  const [selectedHistoryVersion, setSelectedHistoryVersion] = useState('');
  const [loadState, setLoadState] = useState<LoadState>({ status: 'loading', entries: [] });
  const [reloadNonce, setReloadNonce] = useState(0);

  useModalFocusTrap({
    containerRef: panelRef,
    initialFocusRef: closeButtonRef,
    onEscape: onClose,
  });

  useEffect(() => {
    let cancelled = false;
    setLoadState({ status: 'loading', entries: [] });

    void loadLocalChangelog()
      .then((markdown) => {
        if (cancelled) return;
        const parsed = parseChangelogEntries(markdown);
        setLoadState({ status: 'ready', entries: parsed });
        const matched = findChangelogEntryForVersion(parsed, currentVersion);
        setSelectedHistoryVersion(matched?.version ?? parsed[0]?.version ?? '');
      })
      .catch((err) => {
        if (cancelled) return;
        loggers.ui.warn('读取本地 CHANGELOG.md 失败:', err);
        setLoadState({ status: 'error', entries: [] });
      });

    return () => {
      cancelled = true;
    };
  }, [currentVersion, reloadNonce]);

  const selection = useMemo(
    () => resolveChangelogSelection(loadState.entries, currentVersion, tab, selectedHistoryVersion),
    [loadState.entries, currentVersion, tab, selectedHistoryVersion],
  );

  const handleLinkClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!isTauri()) return;
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest('a');
    const href = anchor?.getAttribute('href');
    if (href && /^https?:\/\//i.test(href)) {
      event.preventDefault();
      void openUrl(href).catch((err) => {
        loggers.ui.error('打开更新日志链接失败:', err);
      });
    }
  }, []);

  const displayVersionLabel = normalizedCurrent
    ? `v${normalizedCurrent}`
    : '';

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-testid="changelog-modal"
          className="mxu-overlay-surface relative w-full max-w-3xl max-h-[82vh] flex flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary text-text-primary shadow-2xl animate-in fade-in zoom-in-95 duration-200"
        >
          {/* 标题栏 */}
          <header className="px-5 py-4 border-b border-border flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <ScrollText className="w-5 h-5 text-accent shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 id={titleId} className="text-base font-semibold text-text-primary">
                    {t('changelog.title')}
                  </h2>
                  {displayVersionLabel && !isDebugVersion(normalizedCurrent) && (
                    <span className="px-2 py-0.5 rounded-md bg-accent/15 text-accent font-mono text-xs font-medium">
                      {displayVersionLabel}
                    </span>
                  )}
                </div>
                {loadState.status === 'ready' && loadState.entries.length > 0 && (
                  <p className="text-xs text-text-muted mt-0.5">
                    {t('changelog.versionCount', { count: loadState.entries.length })}
                  </p>
                )}
              </div>
            </div>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              className="p-1.5 rounded-lg hover:bg-bg-hover transition-colors text-text-secondary"
            >
              <X className="w-4 h-4" />
            </button>
          </header>

          {/* 当前版本 / 历史版本切换栏 */}
          {loadState.status === 'ready' && loadState.entries.length > 0 && (
            <div
              role="tablist"
              aria-label={t('changelog.title')}
              className="px-5 py-2.5 border-b border-border bg-bg-primary/40 flex items-center gap-2 shrink-0"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'current'}
                onClick={() => setTab('current')}
                className={clsx(
                  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors',
                  tab === 'current'
                    ? 'bg-accent text-on-accent'
                    : 'bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                <ScrollText className="w-3.5 h-3.5" aria-hidden="true" />
                {t('changelog.currentTab')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'history'}
                onClick={() => setTab('history')}
                className={clsx(
                  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors',
                  tab === 'history'
                    ? 'bg-accent text-on-accent'
                    : 'bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                )}
              >
                <History className="w-3.5 h-3.5" aria-hidden="true" />
                {t('changelog.historyTab', { count: loadState.entries.length })}
              </button>
            </div>
          )}

          {/* 主体内容 */}
          <div className="flex-1 min-h-0 flex flex-col sm:flex-row overflow-hidden">
            {loadState.status === 'loading' ? (
              <div className="flex-1 min-h-48 flex items-center justify-center gap-2 text-text-secondary p-6">
                <Loader2 className="w-5 h-5 animate-spin text-accent" />
                <span className="text-sm">{t('common.loading')}</span>
              </div>
            ) : loadState.status === 'error' ? (
              <div className="flex-1 min-h-48 flex flex-col items-center justify-center gap-3 text-center p-6">
                <p className="text-sm text-text-secondary">{t('changelog.loadFailed')}</p>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-bg-tertiary hover:bg-bg-hover text-xs font-medium text-text-primary transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  {t('changelog.retry')}
                </button>
              </div>
            ) : loadState.entries.length === 0 || !selection.displayEntry ? (
              <div className="flex-1 min-h-48 flex items-center justify-center p-6">
                <p className="text-sm text-text-muted">{t('changelog.empty')}</p>
              </div>
            ) : (
              <>
                {tab === 'history' && (
                  <nav
                    aria-label={t('changelog.historyTab', { count: loadState.entries.length })}
                    className="sm:w-52 shrink-0 border-b sm:border-b-0 sm:border-r border-border bg-bg-primary/30 overflow-x-auto sm:overflow-y-auto p-2 flex sm:flex-col gap-1"
                  >
                    {loadState.entries.map((entry) => {
                      const isSelected = selection.displayEntry?.version === entry.version;
                      const isCurrent =
                        Boolean(normalizedCurrent)
                        && entry.version.toLowerCase() === normalizedCurrent.toLowerCase();
                      return (
                        <button
                          key={entry.version}
                          type="button"
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={() => setSelectedHistoryVersion(entry.version)}
                          className={clsx(
                            'shrink-0 sm:w-full text-left px-3 py-2 rounded-lg transition-colors flex flex-col gap-0.5',
                            isSelected
                              ? 'bg-accent/15 text-accent font-medium'
                              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="font-mono text-xs truncate">v{entry.version}</span>
                            {isCurrent && (
                              <span className="px-1.5 py-0.5 rounded bg-accent/20 text-accent text-[10px] font-medium shrink-0">
                                {t('changelog.currentBadge')}
                              </span>
                            )}
                          </div>
                          {entry.date && (
                            <span className="text-[11px] text-text-muted tabular-nums">
                              {entry.date}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </nav>
                )}

                <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-3">
                  {selection.unmatchedCurrentVersion && (
                    <p
                      role="status"
                      className="rounded-lg border border-border bg-bg-tertiary/70 px-3 py-2 text-xs text-text-secondary"
                    >
                      {t('changelog.unmatchedVersionHint', { version: displayVersionLabel })}
                    </p>
                  )}

                  <div className="flex items-baseline justify-between gap-2 pb-2 border-b border-border/70">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-accent">
                        v{selection.displayEntry.version}
                      </span>
                      {Boolean(normalizedCurrent)
                        && selection.displayEntry.version.toLowerCase() === normalizedCurrent.toLowerCase() && (
                        <span className="px-1.5 py-0.5 rounded bg-accent/15 text-accent text-[11px] font-medium">
                          {t('changelog.currentBadge')}
                        </span>
                      )}
                    </div>
                    {selection.displayEntry.date && (
                      <time className="text-xs text-text-muted tabular-nums">
                        {selection.displayEntry.date}
                      </time>
                    )}
                  </div>

                  <div
                    className="prose prose-sm max-w-none text-text-secondary leading-relaxed"
                    onClick={handleLinkClick}
                    dangerouslySetInnerHTML={{
                      __html: simpleMarkdownToHtml(selection.displayEntry.body),
                    }}
                  />
                </div>
              </>
            )}
          </div>

          {/* 底部栏 */}
          <footer className="px-5 py-3 border-t border-border shrink-0 flex justify-end">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg bg-accent text-on-accent hover:bg-accent-hover text-sm font-medium transition-colors"
            >
              {t('common.close')}
            </button>
          </footer>
        </div>
      </div>
    </ModalPortal>
  );
}
