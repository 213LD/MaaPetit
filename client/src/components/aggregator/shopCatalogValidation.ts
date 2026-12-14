import { searchShopItemCatalog, splitShopItemNames } from '@/services/aggregatorService';
import type { ShopItemCatalogEntry } from '@/types/aggregator';

export interface CatalogItemCheckResult {
  input: string;
  status: 'valid' | 'invalid' | 'error';
  suggestions: string[];
}

export type ShopCatalogSearcher = (
  keyword: string,
  limit?: number,
) => Promise<ShopItemCatalogEntry[]>;

const DEFAULT_SUGGESTION_LIMIT = 5;
const DEFAULT_CONCURRENCY = 3;

/** Evaluate whether an item name exactly matches the upstream shop catalog. */
export function evaluateCatalogMatch(
  rawInput: string,
  entries: readonly ShopItemCatalogEntry[],
  maxSuggestions = DEFAULT_SUGGESTION_LIMIT,
): CatalogItemCheckResult {
  const input = rawInput.trim();
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of entries) {
    const name = typeof entry?.itemName === 'string' ? entry.itemName.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  if (input && seen.has(input)) {
    return { input, status: 'valid', suggestions: [] };
  }
  return {
    input,
    status: 'invalid',
    suggestions: names.slice(0, Math.max(1, maxSuggestions)),
  };
}

/**
 * Replace one exact item token inside a newline/comma-separated shop item list
 * while preserving unrelated lines and avoiding duplicate items.
 */
export function replaceShopItemName(
  rawText: string,
  targetName: string,
  replacementName: string,
): string {
  const target = targetName.trim();
  const replacement = replacementName.trim();
  if (!target || !replacement) return rawText;

  const parts = rawText.split(/([\n,，]+)/);
  const existing = new Set<string>();
  for (let i = 0; i < parts.length; i += 2) {
    const token = parts[i].trim();
    if (token && token !== target) existing.add(token);
  }

  let insertedReplacement = existing.has(replacement);
  const nextParts: string[] = [];

  for (let i = 0; i < parts.length; i += 2) {
    const segment = parts[i];
    const separator = parts[i + 1] ?? '';
    const trimmed = segment.trim();

    if (trimmed === target) {
      if (!insertedReplacement) {
        const leading = segment.match(/^\s*/)?.[0] ?? '';
        const trailing = segment.match(/\s*$/)?.[0] ?? '';
        nextParts.push(`${leading}${replacement}${trailing}`, separator);
        insertedReplacement = true;
      } else {
        // Replacement already exists elsewhere in the list; drop the duplicate token.
        if (!separator && nextParts.length > 0) {
          nextParts.pop();
        }
      }
    } else {
      nextParts.push(segment, separator);
    }
  }

  return nextParts.join('');
}

/**
 * Validate a batch of item names against the upstream shop catalog with bounded
 * concurrency and optional per-session caching. Network failures degrade to
 * `status: 'error'` rather than falsely marking names invalid.
 */
export async function checkShopItemNames(
  names: readonly string[],
  searcher: ShopCatalogSearcher = searchShopItemCatalog,
  options: {
    cache?: Map<string, CatalogItemCheckResult>;
    concurrency?: number;
    limit?: number;
  } = {},
): Promise<CatalogItemCheckResult[]> {
  const uniqueNames = [...new Set(names.map(name => name.trim()).filter(Boolean))];
  if (uniqueNames.length === 0) return [];

  const cache = options.cache;
  const limit = options.limit ?? 8;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, uniqueNames.length));
  const results = new Array<CatalogItemCheckResult>(uniqueNames.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < uniqueNames.length) {
      const index = cursor++;
      const name = uniqueNames[index];
      const cached = cache?.get(name);
      if (cached && cached.status !== 'error') {
        results[index] = cached;
        continue;
      }
      try {
        const entries = await searcher(name, limit);
        const evaluated = evaluateCatalogMatch(name, entries);
        cache?.set(name, evaluated);
        results[index] = evaluated;
      } catch {
        results[index] = { input: name, status: 'error', suggestions: [] };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

/**
 * Append a newly captured shop item name on a new line while automatically
 * skipping duplicates that already exist in the draft list.
 */
export function appendShopItemName(
  rawText: string,
  capturedName: string,
): { next: string; added: boolean } {
  const name = capturedName.trim();
  if (!name) return { next: rawText, added: false };
  const existing = splitShopItemNames(rawText);
  if (existing.includes(name)) {
    return { next: rawText, added: false };
  }
  if (!rawText.trim()) {
    return { next: name, added: true };
  }
  if (/\r?\n\s*$/.test(rawText)) {
    return { next: `${rawText.replace(/[ \t]+$/, '')}${name}`, added: true };
  }
  return { next: `${rawText.replace(/[ \t]+$/, '')}\n${name}`, added: true };
}

/** Convert a keyboard event into a Tauri global-shortcut compatible accelerator string. */
export function formatShortcutFromKeyEvent(event: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}): string | null {
  const rawKey = event.key;
  if (!rawKey || ['Control', 'Shift', 'Alt', 'Meta', 'Dead', 'Process', 'Unidentified'].includes(rawKey)) {
    return null;
  }
  let normalizedKey = rawKey;
  if (/^F([1-9]|1[0-2])$/i.test(rawKey)) {
    normalizedKey = rawKey.toUpperCase();
  } else if (rawKey.length === 1 && /[a-z0-9]/i.test(rawKey)) {
    normalizedKey = rawKey.toUpperCase();
  } else if (rawKey === ' ') {
    normalizedKey = 'Space';
  } else if (['Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(rawKey)) {
    normalizedKey = rawKey;
  } else {
    return null;
  }

  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(normalizedKey);
  return parts.join('+');
}

const SHOP_OCR_ERROR_KEYS: Readonly<Record<string, string>> = {
  SHOP_OCR_MAA_UNAVAILABLE: 'aggregator.ocr.errors.maaUnavailable',
  SHOP_OCR_TOOLKIT_UNAVAILABLE: 'aggregator.ocr.errors.toolkitUnavailable',
  SHOP_OCR_WINDOW_NOT_FOUND: 'aggregator.ocr.errors.windowNotFound',
  SHOP_OCR_CAPTURE_FAILED: 'aggregator.ocr.errors.captureFailed',
  SHOP_OCR_RESOURCE_NOT_FOUND: 'aggregator.ocr.errors.resourceNotFound',
  SHOP_OCR_RECOGNITION_FAILED: 'aggregator.ocr.errors.recognitionFailed',
};

/** Map structured backend shop OCR error codes to localized i18n keys. */
export function getShopOcrErrorKey(error: unknown): string {
  const raw = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').trim();
  if (Object.prototype.hasOwnProperty.call(SHOP_OCR_ERROR_KEYS, raw)) {
    return SHOP_OCR_ERROR_KEYS[raw];
  }
  return 'aggregator.ocr.failed';
}
