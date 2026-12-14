import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FeedbackScreenshots } from '@/components/settings/FeedbackScreenshots';
import { describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { feedbackArchive, maxShotBytes, readShot, reportImage, uidMask, wrapReport } from '@/utils/feedbackImages';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/utils/useExportLogs', () => ({ exportDiagnosticLogs: vi.fn() }));
vi.mock('@/utils/paths', () => ({ isTauri: () => false }));

describe('feedback screenshots', () => {
  it('offers all report actions before any screenshot is added or copied', () => {
    const html = renderToStaticMarkup(createElement(FeedbackScreenshots, {
      report: 'report', logs: [], onCopyText: vi.fn(), onPacking: vi.fn(),
    }));
    for (const key of ['saveImage', 'copy', 'zip', 'copyImage']) {
      expect(html).toContain('feedback.' + key + '</button>');
    }
  });

  it.each([
    [1280, 720, 140, 20], [1920, 1200, 210, 30], [2560, 1080, 210, 30],
    [641, 361, 71, 11],
  ])('covers the bottom right of %i x %i', (width, height, w, h) => {
    expect(uidMask(width, height)).toEqual({ x: width - w, y: height - h, width: w, height: h });
  });

  it('wraps mixed text without dropping newlines or splitting surrogate pairs', () => {
    expect(wrapReport('故障🧪A\n\n1234', (text) => Array.from(text).length <= 2))
      .toEqual(['故障', '🧪A', '', '12', '34']);
    expect(wrapReport('HDR auto', (text) => text.length <= 5)).toEqual(['HDR ', 'auto']);
  });

  it('checks the wrapped height before drawing an oversized report', () => {
    const ctx = { canvas: { height: 1 }, measureText: () => ({ width: 1 }), fillRect: vi.fn(), fillText: vi.fn() };
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => ctx }) });
    try {
      expect(reportImage(Array(384).fill('x').join('\n'), [])?.height).toBe(13976);
      expect(reportImage(Array(385).fill('x').join('\n'), [])).toBeNull();
      expect(ctx.fillRect).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects disguised SVGs and oversized files before decoding', async () => {
    await expect(readShot(new Blob(['<svg/>'], { type: 'image/png' }))).rejects.toThrow('Unsupported');
    await expect(readShot(new Blob([new Uint8Array(maxShotBytes + 1)]))).rejects.toThrow('too large');
  });

  it('checks compressed image dimensions before creating a decoder', async () => {
    const png = new DataView(new ArrayBuffer(24));
    png.setUint32(0, 0x89504e47);
    png.setUint32(4, 0x0d0a1a0a);
    png.setUint32(8, 13);
    png.setUint32(12, 0x49484452);
    png.setUint32(16, 8000);
    png.setUint32(20, 8000);
    const jpeg = new Uint8Array(30);
    jpeg.set([0xff, 0xd8, 0xff, 0xe1, 0, 4, 0, 0, 0xff, 0xc2, 0, 17, 8, 32, 0, 32, 0]);
    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode('RIFF0000WEBPVP8X'));
    webp.fill(255, 24);
    for (const header of [png, jpeg, webp]) {
      await expect(readShot(new Blob([header]))).rejects.toThrow('Invalid dimensions');
    }
  });

  it('includes the intact diagnostic ZIP only on request, even with no screenshots', async () => {
    const diagnostics = zipSync({ 'export-manifest.txt': new Uint8Array([1, 2, 3]) });
    const zip = await feedbackArchive('preview', ['extra context'], [], diagnostics);
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(files['diagnostics.zip']).toEqual(diagnostics);
    expect(strFromU8(files['logs.txt'])).toBe('extra context');
    expect(strFromU8(files['report.txt'])).toBe('preview');
  });

  it('keeps the exact preview and omits unselected logs', async () => {
    const archive = async (logs: string[]) => {
      const zip = await feedbackArchive('反馈\n任务一', logs, []);
      return unzipSync(new Uint8Array(await zip.arrayBuffer()));
    };
    const files = await archive([]);
    expect(Object.keys(files)).toEqual(['report.txt']);
    expect(strFromU8(files['report.txt'])).toBe('反馈\n任务一');
    expect(strFromU8((await archive(['错误', '警告']))['logs.txt'])).toBe('错误\n警告');
  });
});
