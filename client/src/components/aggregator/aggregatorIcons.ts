import iconPaths from '@/data/aggregatorWikiIcons.json';
import type { AggregatorChannel } from '@/types/aggregator';
import { getApiBase } from '@/utils/backendApi';
import { isTauri } from '@/utils/paths';
import { invoke } from '@tauri-apps/api/core';

export interface AggregatorItemIcon { label: string; url: string; fallbackUrl: string }
export type AggregatorIconInput = string | {
  item_name?: string;
  flower?: string;
  crops?: readonly { crop: string }[];
};

export const WIKI_ICON_BASE = 'https://patchwiki.biligame.com/images/xbgd/';
export const WIKI_ICON_PATH = /^[0-9a-f]\/[0-9a-f]{2}\/[A-Za-z0-9_-]+\.(?:png|webp|jpe?g)$/;
export function iconPathVersion(path: string): string {
  const file = path.slice(path.lastIndexOf('/') + 1);
  return file.split('.')[0].slice(0, 8);
}
export function buildAggregatorIconUrl(base: string, label: string, path: string): string {
  return `${base}/aggregator/icon?name=${encodeURIComponent(label)}&v=${iconPathVersion(path)}`;
}
const paths: Readonly<Record<string, string>> = iconPaths;
const genericNames = new Set(['种子', '家具', '服饰', '物品', '围栏', '连衣裙', '连体裤', '材料', '菜品', '菜谱', '秘方', '图纸', '商品', '食物']);
const aliases: Readonly<Record<string, string>> = {
  '雏菊': '黄雏菊', '月季': '粉月季', '百合': '白百合', '帝王花': '红帝王花', '向日葵': '黄向日葵', '朱顶红': '红朱顶红',
};
/** Explicit representative icon mappings for structured non-aggregator UI surfaces (no substring fallback). */
export const STRUCTURED_ITEM_ALIASES: Readonly<Record<string, string>> = {
  '海鱼': '蓝鳍金枪鱼',
  '淡水鱼': '虹鳟',
  '任意鱼类': '红月雷龙',
  '虾类': '天使红虾',
  '贝类': '油画海扇蛤',
  '龙虾': '波纹龙虾',
  '蘑菇': '平菇',
  '水果类': '草莓',
  '鲜花': '黄雏菊',
  '香槟雏菊': '淡粉雏菊',
  '小丽花': '淡粉小丽花',
  '风铃草': '淡蓝风铃草',
  '美人蕉': '红美人蕉',
  '大花马齿苋': '白大花马齿苋',
  '百子莲': '紫百子莲',
  '冰凌花': '浅蓝冰凌花',
};
const cache = new Map<string, readonly AggregatorItemIcon[]>();
const normalize = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ');
const socialOnly = (name: string) => /^(?:互刷|互赞|互访|交友|求好友|加好友|求赞|帮刷|求帮刷|蹲好友)/.test(name);
function exact(name: string): AggregatorItemIcon | undefined {
  if (!name || genericNames.has(name) || socialOnly(name)) return;
  const label = Object.prototype.hasOwnProperty.call(paths, name) ? name : Object.prototype.hasOwnProperty.call(aliases, name) ? aliases[name] : name.replace(/色(?=雏菊|月季|百合|帝王花|向日葵|朱顶红)/g, '');
  const path = Object.prototype.hasOwnProperty.call(paths, label) ? paths[label] : '';
  return WIKI_ICON_PATH.test(path) ? { label, url: buildAggregatorIconUrl(typeof window === 'undefined' ? '/api' : getApiBase(), label, path), fallbackUrl: WIKI_ICON_BASE + path } : undefined;
}
/** Strict exact-match + explicit structured alias lookup for crops, flowers, recipes and fishing UI. */
export function resolveExactItemIcon(rawName: string): AggregatorItemIcon | undefined {
  const name = normalize(rawName).slice(0, 128);
  if (!name) return undefined;
  const direct = exact(name);
  if (direct) return { ...direct };
  if (Object.prototype.hasOwnProperty.call(STRUCTURED_ITEM_ALIASES, name)) {
    const mapped = exact(STRUCTURED_ITEM_ALIASES[name]);
    if (mapped) return { ...mapped };
  }
  return undefined;
}
/** Invoked only after the local HTTP image fails. No work happens during matching. */
export async function aggregatorIconFallback(icon: AggregatorItemIcon): Promise<string> {
  if (isTauri()) {
    const result = await invoke<{ mimeType: string; dataBase64: string }>('aggregator_get_icon', { name: icon.label });
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(result.mimeType) || !/^[A-Za-z0-9+/=]+$/.test(result.dataBase64) || result.dataBase64.length > 2_800_000) throw new Error('Invalid icon response');
    return `data:${result.mimeType};base64,${result.dataBase64}`;
  }
  return icon.fallbackUrl;
}
function clean(name: string): string {
  return name
    .replace(/\([^)]*\)|（[^）]*）|【[^】]*】|\[[^\]]*\]/g, '')
    .replace(/\s*(?:[¥￥]|售价[:：]?|价格[:：]?|单价[:：]?)\s*\d+(?:\.\d+)?\s*(?:元|碎钱|币)?\s*$/i, '')
    .replace(/\s*\d+(?:\.\d+)?\s*(?:r|元|碎钱|钱|币)(?:\s*\/\s*(?:个|件|份|组))?\s*$/i, '')
    .replace(/\s*[*×x]\s*\d+\s*(?:个|件|份|组)?\s*$/i, '')
    .replace(/\s+\d+(?:\.\d+)?\s*(?:个|件|份|组)?\s*$/, '')
    .replace(/^(?:求购|收购|出售|求|收|出|卖|换)\s*/, '').trim();
}

interface TrieNode { children: Map<string, TrieNode>; name?: string }
let trie: TrieNode | undefined;
function substringMatches(text: string): AggregatorItemIcon[] {
  if (socialOnly(text)) return [];
  if (!trie) {
    trie = { children: new Map() };
    for (const name of Object.keys(paths)) {
      if (name.length < 2 || genericNames.has(name)) continue;
      let node = trie;
      for (const character of name) {
        if (!node.children.has(character)) node.children.set(character, { children: new Map() });
        node = node.children.get(character)!;
      }
      node.name = name;
    }
  }
  const candidates: { start: number; end: number; name: string }[] = [];
  for (let start = 0; start < text.length; start++) {
    let node = trie;
    for (let end = start; end < text.length; end++) {
      const child = node.children.get(text[end]); if (!child) break; node = child;
      if (node.name) candidates.push({ start, end: end + 1, name: node.name });
    }
  }
  candidates.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const chosen: typeof candidates = [];
  for (const candidate of candidates) if (!chosen.some(other => candidate.start < other.end && candidate.end > other.start)) chosen.push(candidate);
  return chosen.sort((a, b) => a.start - b.start).flatMap(match => { const icon = exact(match.name); return icon ? [icon] : []; });
}

/** Four stages are kept local: no Wiki search/API request is made while typing. */
export function resolveAggregatorItemIcons(channel: AggregatorChannel, input: AggregatorIconInput): AggregatorItemIcon[] {
  const names = channel === 'vegetable_price' && typeof input !== 'string'
    ? (input.crops ?? []).map(crop => normalize(crop.crop)).filter(Boolean)
    : [normalize(typeof input === 'string' ? input : channel === 'featured_flower' ? input.flower ?? '' : input.item_name ?? '')];
  const key = JSON.stringify([channel, names, typeof window === 'undefined' ? '/api' : getApiBase()]);
  const cached = cache.get(key); if (cached) return cached.map(icon => ({ ...icon }));
  const resolved: AggregatorItemIcon[] = [];
  for (const raw of names) {
    const text = raw.slice(0, 512);
    const direct = exact(text); if (direct) { resolved.push(direct); continue; }
    if (channel === 'vegetable_price' || channel === 'featured_flower') continue;
    const cleaned = clean(text), cleanedIcon = exact(cleaned);
    if (cleanedIcon) { resolved.push(cleanedIcon); continue; }
    // A separator divides independently named items; each part gets the same
    // longest/non-overlapping fallback without guessing a generic category.
    for (const part of cleaned.split(/[,，、;；\n|/+]+/).map(value => clean(value.trim())).filter(Boolean)) {
      const icon = exact(part); resolved.push(...(icon ? [icon] : substringMatches(part)));
    }
  }
  const seen = new Set<string>();
  const result = resolved.filter(icon => { if (seen.has(icon.url)) return false; seen.add(icon.url); return true; });
  cache.set(key, result);
  if (cache.size > 512) cache.delete(cache.keys().next().value!);
  return result.map(icon => ({ ...icon }));
}
