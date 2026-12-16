import examples from './reportExamples.json';

export function reportPreview(
  language: string | undefined,
  detailLevel: 'compact' | 'detailed',
  includeFishingStats: boolean,
  event: 'progress' | 'failure' = 'failure',
) {
  const locale = !language || ['system', 'zh-CN', 'zh-TW'].includes(language) ? 'zh-CN' : 'en-US';
  const key = `${event}/${locale}/${detailLevel}/${includeFishingStats ? 'with' : 'without'}` as const;
  return examples[key];
}

// The catch event has a different language table from scheduled reports.
export function catchPreviewLanguage(language: string) {
  return ['en-US', 'zh-TW', 'ja-JP', 'ko-KR'].includes(language) ? language : 'zh-CN';
}

export function reportMarkdownPreview({ title, content }: { title: string; content: string }) {
  const escape = (text: string) => text.replace(/[\\*_{}\[\]()#+!|<>]/g, character => '\\' + character);
  return `**${escape(title)}**\n\n${escape(content)}`;
}
