import examples from './reportExamples.json';

export interface ReportPreviewExample {
  title: string;
  content: string;
  markdown?: string;
}

export function reportPreview(
  language: string | undefined,
  detailLevel: 'compact' | 'detailed',
  includeFishingStats: boolean,
  event: 'progress' | 'failure' = 'failure',
): ReportPreviewExample {
  const locale = !language || ['system', 'zh-CN', 'zh-TW'].includes(language) ? 'zh-CN' : 'en-US';
  const key = `${event}/${locale}/${detailLevel}/${includeFishingStats ? 'with' : 'without'}` as const;
  return examples[key];
}

// The catch event has a different language table from scheduled reports.
export function catchPreviewLanguage(language: string) {
  return ['en-US', 'zh-TW', 'ja-JP', 'ko-KR'].includes(language) ? language : 'zh-CN';
}

// Mirrors maapetit_notification::markdown_escape: inline markers are always escaped,
// while block markers (#, +, -, >) are only escaped at the start of a line.
function escapeMarkdown(text: string): string {
  let result = '';
  let lineStart = true;
  for (const ch of text) {
    if ((lineStart && '#+->'.includes(ch)) || '\\*_{}[]!|<`~'.includes(ch)) {
      result += '\\';
    }
    result += ch;
    lineStart = ch === '\n' || (lineStart && ch === ' ');
  }
  return result;
}

export function reportMarkdownPreview({ title, content, markdown }: ReportPreviewExample) {
  if (markdown !== undefined) return markdown;
  return `**${escapeMarkdown(title)}**\n\n${escapeMarkdown(content)}`;
}
