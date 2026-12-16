import iconPaths from '@/data/aggregatorWikiIcons.json';
import { buildAggregatorIconUrl, WIKI_ICON_BASE, WIKI_ICON_PATH, type AggregatorItemIcon } from '@/components/aggregator/aggregatorIcons';
import * as backendApi from '@/utils/backendApi';

const paths: Readonly<Record<string, string>> = iconPaths;
const plantNames = new Set([
  '银杏树', '栀子花丛', '杜鹃花丛', '龙血树', '仙人掌', '迎客松', '沙漠玫瑰丛', '鹤望兰丛', '南天竹丛',
]);

function safeIconApiBase(): string {
  if (typeof window === 'undefined' || !window.location) return '/api';
  return typeof backendApi.getApiBase === 'function' ? backendApi.getApiBase() : '/api';
}

export function resolveHandbookIcon(name: string): AggregatorItemIcon | null {
  const normalized = name.normalize('NFKC').trim();
  if (!normalized) return null;
  const alias = normalized === '紫紫罗兰' ? '紫罗兰'
    : /^(?:白|紫|嫣红|炽橙|奶桃|霞粉|绮霞|黄)马齿苋$/.test(normalized)
      ? normalized.replace('马齿苋', '大花马齿苋')
      : plantNames.has(normalized) ? `${normalized}种子` : normalized;

  for (const label of [normalized, alias, normalized.replaceAll('色', ''), `${normalized}种子`]) {
    const path = Object.prototype.hasOwnProperty.call(paths, label) ? paths[label] : '';
    if (WIKI_ICON_PATH.test(path)) {
      const base = safeIconApiBase();
      return { label, url: buildAggregatorIconUrl(base, label, path), fallbackUrl: WIKI_ICON_BASE + path };
    }
  }
  return null;
}
