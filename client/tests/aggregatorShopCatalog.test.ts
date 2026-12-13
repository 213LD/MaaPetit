import { describe, expect, it, vi } from 'vitest';
import {
  createAggregatorDevClient,
  normalizeAggregatorRequest,
} from '../src/services/aggregatorService';
import {
  appendShopItemName,
  checkShopItemNames,
  evaluateCatalogMatch,
  formatShortcutFromKeyEvent,
  getShopOcrErrorKey,
  replaceShopItemName,
  type CatalogItemCheckResult,
} from '../src/components/aggregator/shopCatalogValidation';

describe('shop_item_catalog endpoint contract', () => {
  it('normalizes search query, clamps limit, and rejects blank keywords', () => {
    expect(() =>
      normalizeAggregatorRequest({ endpoint: 'shop_item_catalog', search: '   ' }),
    ).toThrow('Search keyword required');

    const normalized = normalizeAggregatorRequest({
      endpoint: 'shop_item_catalog',
      search: '  贝雷帽  ',
      limit: 99,
    });
    expect(normalized.path).toBe('/shop/item-catalog/search');
    expect(normalized.query).toEqual({ limit: '20', q: '贝雷帽' });
    expect(normalized.ttl).toBe(300_000);
  });

  it('caches catalog search responses in dev client', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            items: [
              { id: '1', itemName: '棕色贝雷帽', usageCount: 1 },
              { id: '2', itemName: '白色贝雷帽', usageCount: 1 },
            ],
          },
        }),
        { status: 200 },
      ),
    );
    const client = createAggregatorDevClient(fetcher);
    const first = await client.fetch({ endpoint: 'shop_item_catalog', search: '贝雷帽', limit: 5 });
    const second = await client.fetch({ endpoint: 'shop_item_catalog', search: '贝雷帽', limit: 5 });
    expect(first.source).toBe('network_fresh');
    expect(second.source).toBe('memory_cache');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0])).toContain('/shop/item-catalog/search?');
    expect(String(fetcher.mock.calls[0][0])).toContain('limit=5');
  });

  it('caps catalog entries at 32 without evicting feed entries or triggering global backoff on 500', async () => {
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (String(url).includes('q=fail500')) {
        return new Response('server error', { status: 500 });
      }
      return new Response(
        JSON.stringify({ success: true, data: { items: [{ id: '1', itemName: 'item' }], pagination: { total: 1 } } }),
        { status: 200 },
      );
    });
    const client = createAggregatorDevClient(fetcher);
    await client.fetch({ endpoint: 'shop_items' });
    for (let i = 0; i < 40; i++) {
      await client.fetch({ endpoint: 'shop_item_catalog', search: `kw-${i}` });
    }
    // 1 shop_items + 32 capped shop_item_catalog = 33 entries
    expect(client.status().memoryEntries).toBe(33);
    expect((await client.fetch({ endpoint: 'shop_items' })).source).toBe('memory_cache');

    await expect(client.fetch({ endpoint: 'shop_item_catalog', search: 'fail500' })).rejects.toThrow('500');
    expect(client.status().backoffUntil).toBeNull();
  });
});

describe('shopCatalogValidation helpers', () => {
  it('marks exact matches valid and partial names invalid with suggestions', () => {
    const entries = [
      { id: '1', itemName: '棕色贝雷帽' },
      { id: '2', itemName: '白色贝雷帽' },
      { id: '3', itemName: '红色贝雷帽' },
      { id: '4', itemName: '棕色贝雷帽' },
    ];
    expect(evaluateCatalogMatch('贝雷帽', entries)).toEqual({
      input: '贝雷帽',
      status: 'invalid',
      suggestions: ['棕色贝雷帽', '白色贝雷帽', '红色贝雷帽'],
    });
    expect(evaluateCatalogMatch('棕色贝雷帽', entries)).toEqual({
      input: '棕色贝雷帽',
      status: 'valid',
      suggestions: [],
    });
    expect(evaluateCatalogMatch('不存在的物品', [])).toEqual({
      input: '不存在的物品',
      status: 'invalid',
      suggestions: [],
    });
  });

  it('replaces only the exact target token and deduplicates if replacement already exists', () => {
    expect(replaceShopItemName('红色贝雷帽\n贝雷帽\n蓝白条纹袜', '贝雷帽', '棕色贝雷帽')).toBe(
      '红色贝雷帽\n棕色贝雷帽\n蓝白条纹袜',
    );
    expect(replaceShopItemName('棕色贝雷帽\n贝雷帽', '贝雷帽', '棕色贝雷帽')).toBe('棕色贝雷帽');
    expect(replaceShopItemName('蓝白条纹袜，贝雷帽，黑色西装裤', '贝雷帽', '白色贝雷帽')).toBe(
      '蓝白条纹袜，白色贝雷帽，黑色西装裤',
    );
  });

  it('uses cache for resolved names and degrades gracefully on network errors', async () => {
    const cache = new Map<string, CatalogItemCheckResult>();
    const searcher = vi.fn(async (keyword: string) => {
      if (keyword === '断网词') throw new Error('network failed');
      if (keyword === '贝雷帽') return [{ id: '1', itemName: '棕色贝雷帽' }];
      return [{ id: '2', itemName: keyword }];
    });

    const first = await checkShopItemNames(['棕色贝雷帽', '贝雷帽', '断网词'], searcher, { cache });
    expect(first).toEqual([
      { input: '棕色贝雷帽', status: 'valid', suggestions: [] },
      { input: '贝雷帽', status: 'invalid', suggestions: ['棕色贝雷帽'] },
      { input: '断网词', status: 'error', suggestions: [] },
    ]);
    expect(searcher).toHaveBeenCalledTimes(3);

    // Valid & invalid results are cached; transient errors are retried.
    await checkShopItemNames(['棕色贝雷帽', '贝雷帽', '断网词'], searcher, { cache });
    expect(searcher).toHaveBeenCalledTimes(4);
  });

  it('appends captured shop items on new lines and skips duplicates', () => {
    expect(appendShopItemName('', '优雅紫色连衣裙')).toEqual({
      next: '优雅紫色连衣裙',
      added: true,
    });
    expect(appendShopItemName('优雅紫色连衣裙', '棕色贝雷帽')).toEqual({
      next: '优雅紫色连衣裙\n棕色贝雷帽',
      added: true,
    });
    expect(appendShopItemName('优雅紫色连衣裙\n', '棕色贝雷帽')).toEqual({
      next: '优雅紫色连衣裙\n棕色贝雷帽',
      added: true,
    });
    expect(appendShopItemName('优雅紫色连衣裙\n棕色贝雷帽', '优雅紫色连衣裙')).toEqual({
      next: '优雅紫色连衣裙\n棕色贝雷帽',
      added: false,
    });
  });

  it('formats keyboard events into global shortcut accelerators', () => {
    expect(
      formatShortcutFromKeyEvent({ key: 'f8', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }),
    ).toBe('F8');
    expect(
      formatShortcutFromKeyEvent({ key: 'c', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }),
    ).toBe('Ctrl+Shift+C');
    expect(
      formatShortcutFromKeyEvent({ key: 'Control', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }),
    ).toBeNull();
  });

  it('maps structured shop OCR error codes to i18n keys', () => {
    expect(getShopOcrErrorKey('SHOP_OCR_WINDOW_NOT_FOUND')).toBe('aggregator.ocr.errors.windowNotFound');
    expect(getShopOcrErrorKey(new Error('SHOP_OCR_RESOURCE_NOT_FOUND'))).toBe('aggregator.ocr.errors.resourceNotFound');
    expect(getShopOcrErrorKey('unknown error')).toBe('aggregator.ocr.failed');
  });
});
