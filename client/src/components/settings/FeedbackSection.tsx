import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, BookOpen, ExternalLink, RefreshCw } from 'lucide-react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { collectRuntimeDiagnosticContext } from '@/utils/diagnosticContext';
import { captureFeedback, feedbackUrl, formatFeedback, type FeedbackDraft, type FeedbackNode } from '@/utils/feedbackReport';
import { apiGet } from '@/utils/backendApi';
import { invoke } from '@tauri-apps/api/core';
import { archiveRadius, type FailureFeedback } from '@/utils/taskFailureFeedback';
import { isTauri } from '@/utils/paths';
import { openDocsPage } from '@/utils/docsLinks';
import { useExportLogs } from '@/utils/useExportLogs';
import { IntegritySupportNotice } from '@/components/shell/IntegrityNotice';
import { ExportLogsModal } from './ExportLogsModal';
import { FeedbackScreenshots } from './FeedbackScreenshots';

async function readFailureNodes(failure?: FailureFeedback): Promise<FeedbackNode[]> {
  if (!failure?.startedAt || !failure.failedAt || !failure.taskId || !failure.phase) return [];
  if (failure.logs.findIndex((item) => item.taskEvent?.kind === 'failed') >= archiveRadius) return [];
  const query = {
    taskId: failure.taskId, node: failure.phase.node,
    startedAt: failure.startedAt.getTime(), failedAt: failure.failedAt.getTime(),
  };
  if (isTauri()) return invoke('feedback_nodes', { query });
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) params.set(key, String(value));
  return apiGet('/feedback-nodes?' + params);
}

export function FeedbackSection({ failure }: { failure?: FailureFeedback }) {
  const { t } = useTranslation();
  const language = useAppStore((state) => state.language);
  const desktop = isTauri();
  const { exportModal, handleExportLogs, closeExportModal, openExportedFile } = useExportLogs();
  const [draft, setDraft] = useState<FeedbackDraft>(() => ({
    problem: '', steps: '', expected: '',
    display: failure?.display ? t('feedback.capturedSize', { size: failure.display }) : '',
    phase: failure?.phase ? t(`feedback.${failure.phase.stage}`, { node: failure.phase.node }) : '',
  }));
  const [includeLogs, setIncludeLogs] = useState(true);
  const [packing, setPacking] = useState(false);
  const [snapshot, setSnapshot] = useState<ReturnType<typeof captureFeedback> | null>(null);
  const preview = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (snapshot) return;
    let cancelled = false;
    const state = useAppStore.getState();
    void Promise.all([
      collectRuntimeDiagnosticContext().catch(() => ({ entries: [] })),
      readFailureNodes(failure).catch(() => []),
    ]).then(([context, nodes]) => {
      if (!cancelled) setSnapshot(captureFeedback(state, context, failure, nodes));
    });
    return () => { cancelled = true; };
  }, [snapshot, failure]);

  const report = snapshot ? formatFeedback(draft, snapshot, includeLogs, t) : '';
  const copyReport = async () => {
    try {
      await navigator.clipboard.writeText(report);
      toast.success(t('aiAssistantSection.copied'));
      return;
    } catch {
      // 局域网 HTTP 页面可能没有 Clipboard API。直接选中可见预览，失败时保留手动复制入口。
      preview.current?.focus();
      preview.current?.select();
    }
    try {
      if (preview.current && document.execCommand('copy')) {
        toast.success(t('aiAssistantSection.copied'));
        return;
      }
    } catch {
      // 浏览器也可能禁止旧版剪贴板接口。
    }
    toast.error(t('aiAssistantSection.copyFailed'));
  };

  return (
    <section id="section-feedback" className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-bold text-text-primary">{t('feedback.title')}</h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="feedback-faq-docs-link"
            className="mp-btn mp-btn-sm"
            title={t('docs.openFaqHint', '在文档中心查看常见问题与排查指南')}
            onClick={() => void openDocsPage('manual/faq/', language)}
          >
            <BookOpen size={14} aria-hidden="true" />
            <span>{t('docs.faq', '常见问题')}</span>
            <ExternalLink size={12} className="opacity-70" aria-hidden="true" />
          </button>
          {!failure && (
            <button type="button" className="mp-btn mp-btn-sm" disabled={!snapshot}
              onClick={() => setSnapshot(null)}>
              <RefreshCw size={14} />{t('feedback.refresh')}
            </button>
          )}
        </div>
      </div>
      <IntegritySupportNotice />
      {failure && (
        <div className="mp-card p-3 text-[13px] leading-5">
          <strong className={failure.startedAt ? 'text-text-primary' : 'text-warning'}>
            {failure.startedAt ? t('feedback.linked') : t('feedback.incomplete')}
          </strong>
          <span className="ml-2 text-text-secondary">{t('feedback.scope')}</span>
        </div>
      )}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="mp-card p-4 space-y-3">
          {(['problem', 'steps', 'expected', 'phase', 'display'] as const).map((key) => {
            const field = {
              value: draft[key],
              placeholder: t(failure && key === 'problem' ? 'feedback.symptomHint' : `feedback.${key}Hint`),
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
                setDraft({ ...draft, [key]: e.target.value }),
            };
            return (
              <label key={key} className="block space-y-1.5 text-[13px] font-medium text-text-primary">
                <span>{t(`feedback.${key}`)}</span>
                {key === 'problem' || key === 'steps' ? (
                  <textarea {...field} rows={3} maxLength={2000}
                    className="block w-full resize-y rounded-lg border border-border-strong bg-bg-elevated px-3 py-2 font-normal focus:border-accent focus:outline-none" />
                ) : (
                  <input {...field} className="mp-input block w-full font-normal" maxLength={300} />
                )}
              </label>
            );
          })}
          {includeLogs && snapshot && snapshot.archiveLogs.length > snapshot.logs.length && (
            <details className="text-xs text-text-secondary">
              <summary className="cursor-pointer leading-5">
                {t('feedback.moreLogs', { report: snapshot.logs.length, total: snapshot.archiveLogs.length })}
              </summary>
              <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-bg-canvas p-2 leading-5">
                {snapshot.archiveLogs.join('\n')}
              </pre>
            </details>
          )}
          <FeedbackScreenshots report={report} logs={includeLogs ? snapshot?.archiveLogs ?? [] : null}
            onCopyText={copyReport} onPacking={setPacking} />
        </div>
        <div className="mp-card flex flex-col">
          <div className="mp-card-head flex-wrap">
            <h3 className="mp-card-title">{t('feedback.preview')}</h3>
            <label className="inline-flex items-center gap-2 text-xs text-text-secondary">
              <input type="checkbox" className="accent-accent" checked={includeLogs} disabled={packing}
                onChange={(e) => setIncludeLogs(e.target.checked)} />
              {t(failure ? 'feedback.includeFailure' : 'feedback.includeLogs')}
            </label>
          </div>
          <textarea readOnly ref={preview} aria-label={t('feedback.preview')}
            className="w-full flex-1 min-h-80 lg:min-h-96 resize-none bg-bg-canvas p-4 font-mono text-[13px] leading-5 text-text-primary focus:outline-accent"
            value={snapshot ? report : t('common.loading')} />
          <div className="border-t border-border p-4 space-y-3">
            <p className="text-xs leading-5 text-text-secondary">{t('feedback.privacy')}</p>
            <div className="flex flex-wrap gap-2">
              {desktop && (
                <button type="button" className="mp-btn" onClick={handleExportLogs}
                  disabled={packing || exportModal.status === 'exporting'}>
                  <Archive size={15} />{t('debug.exportLogs')}
                </button>
              )}
              <a className="mp-btn" href={feedbackUrl} target="_blank" rel="noopener noreferrer"
                onClick={(e) => {
                  if (!desktop) return;
                  e.preventDefault();
                  void openUrl(feedbackUrl).catch(() => toast.error(t('feedback.openFailed')));
                }}>
                {t('feedback.github')}<ExternalLink size={14} />
              </a>
            </div>
          </div>
        </div>
      </div>
      <ExportLogsModal
        show={exportModal.show}
        status={exportModal.status === 'idle' ? 'exporting' : exportModal.status}
        zipPath={exportModal.zipPath}
        error={exportModal.error}
        onClose={closeExportModal}
        onOpen={openExportedFile}
      />
    </section>
  );
}
