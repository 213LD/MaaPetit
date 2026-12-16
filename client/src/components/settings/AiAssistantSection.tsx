import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpen, Check, Copy, ExternalLink } from 'lucide-react';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { SwitchButton } from '@/components/FormControls';
import { HelpTip } from '@/components/ui/HelpTip';
import { isTauri } from '@/utils/paths';
import { openDocsPage } from '@/utils/docsLinks';

export function buildAiAssistantPaths(
  basePath: string,
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '',
) {
  const isPosix =
    basePath.startsWith('/') ||
    (!/windows|win32|win64/i.test(userAgent) && /linux|mac/i.test(userAgent));
  const root = isPosix
    ? basePath.replace(/\/+$/, '')
    : basePath.replace(/[\\/]+$/, '').replace(/\//g, '\\');
  const python = isPosix ? `${root}/python/bin/python3` : `${root}\\python\\python.exe`;
  const skillPath = isPosix
    ? `${root}/ai/skills/maapetit-setup`
    : `${root}\\ai\\skills\\maapetit-setup`;
  return { isPosix, root, python, skillPath };
}

function CopyBlock({
  title,
  text,
  prose = false,
}: {
  title: string;
  text: string;
  prose?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => toast.error(t('aiAssistantSection.copyFailed')));

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-text-secondary">{title}</span>
        <button
          type="button"
          onClick={copy}
          aria-label={t('aiAssistantSection.copyAria', { title })}
          className="h-6 px-2 rounded-[4px] border border-border bg-bg-elevated hover:bg-bg-hover inline-flex items-center gap-1 text-xs font-medium text-text-secondary transition-colors"
        >
          {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? t('aiAssistantSection.copied') : t('aiAssistantSection.copy')}</span>
        </button>
      </div>
      <pre
        className={
          prose
            ? 'whitespace-pre-wrap break-words rounded-[8px] border border-border bg-bg-canvas p-3 font-sans text-[13px] leading-5 text-text-primary'
            : 'overflow-x-auto whitespace-pre-wrap break-all rounded-[8px] border border-border bg-bg-canvas p-3 font-mono text-xs leading-5 text-text-primary'
        }
      >
        {text}
      </pre>
    </div>
  );
}

/** Connection details for the user's own AI tool; this app never calls a model. */
export function AiAssistantSection() {
  const { t } = useTranslation();
  const basePath = useAppStore((state) => state.basePath);
  const language = useAppStore((state) => state.language);
  const [allowWrite, setAllowWrite] = useState(false);
  if (!isTauri()) return null;

  const { python, skillPath } = buildAiAssistantPaths(basePath);
  const flag = allowWrite ? ' --allow-write' : '';
  const toml = (value: string) => value.replace(/\\/g, '\\\\');
  const codex = [
    `[mcp_servers.maapetit]`,
    `command = "${toml(python)}"`,
    `args = ["-m", "maapetit.mcp"${allowWrite ? ', "--allow-write"' : ''}]`,
  ].join('\n');

  return (
    <section id="section-ai-assistant" className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="inline-flex items-center gap-1">
          <h2 className="text-base font-bold text-text-primary">{t('aiAssistantSection.title')}</h2>
          <HelpTip alwaysVisible content={t('aiAssistantSection.description')} />
        </div>
        <button
          type="button"
          data-testid="ai-assistant-docs-link"
          onClick={() => void openDocsPage('manual/ai-assistant/', language)}
          title={t('docs.openTutorialHint', '在文档中心查看对应教程')}
          className="mp-btn mp-btn-sm shrink-0"
        >
          <BookOpen className="w-3.5 h-3.5" aria-hidden="true" />
          <span>{t('docs.tutorial', '教程文档')}</span>
          <ExternalLink className="w-3 h-3 opacity-70" aria-hidden="true" />
        </button>
      </div>

      <div className="mp-card">
        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('aiAssistantSection.allowWrite')}</span>
              <HelpTip alwaysVisible content={t('aiAssistantSection.allowWriteHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton value={allowWrite} onChange={setAllowWrite} />
          </div>
        </div>

        <div className="p-4 border-t border-border space-y-4">
          <CopyBlock
            title="Claude Code"
            text={`claude mcp add maapetit -- "${python}" -m maapetit.mcp${flag}`}
          />
          <CopyBlock title={t('aiAssistantSection.codexTitle')} text={codex} />
          <CopyBlock title={t('aiAssistantSection.skillTitle')} text={skillPath} />
          <CopyBlock
            title={t('aiAssistantSection.promptTitle')}
            text={t('aiAssistantSection.promptSample')}
            prose
          />
        </div>
      </div>
    </section>
  );
}
