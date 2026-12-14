import policy from '@resource-data/diagnostic_images.json';

export const maxShots = 3;
export const maxShotBytes = 10 * 1024 * 1024;
export type Mask = { x: number; y: number; width: number; height: number };
export type Shot = { source: HTMLCanvasElement; masks: Mask[] };

// 与 Agent 使用相同的参考画面，以右下角为锚点。向外取整，避免缩放后边缘漏出。
export function uidMask(width: number, height: number): Mask {
  const [w, h] = policy.reference_size;
  const [x, y, rw, rh] = policy.uid_roi;
  const scale = Math.min(width / w, height / h);
  const left = width - Math.ceil((w - x) * scale);
  const top = height - Math.ceil((h - y) * scale);
  return {
    x: left, y: top,
    width: width - Math.floor((w - x - rw) * scale) - left,
    height: height - Math.floor((h - y - rh) * scale) - top,
  };
}

function surface(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  return ctx;
}

function cover(ctx: CanvasRenderingContext2D, rect: Mask) {
  ctx.fillStyle = '#000';
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
}

// 先从文件头读取尺寸，避免小文件在完整解码时占用过多内存。
function dimensions(data: DataView): [number, number] {
  const tag = (at: number) => data.getUint32(at);
  if (tag(0) === 0x89504e47 && tag(4) === 0x0d0a1a0a && tag(12) === 0x49484452) {
    return [tag(16), tag(20)]; // PNG IHDR
  }
  if (data.getUint16(0) === 0xffd8) {
    // JPEG 段长度含长度字段本身。跳过 EXIF 等数据段，读取帧头。
    for (let i = 2; i < data.byteLength && data.getUint8(i) === 0xff;) {
      while (data.getUint8(i) === 0xff) i++;
      const marker = data.getUint8(i++);
      if (marker >= 0xc0 && marker <= 0xc3) return [data.getUint16(i + 5), data.getUint16(i + 3)];
      const length = data.getUint16(i);
      if (marker === 0xda || marker === 0xd9 || length < 2) break;
      i += length;
    }
  }
  if (tag(0) === 0x52494646 && tag(8) === 0x57454250) { // RIFF WEBP
    switch (tag(12)) {
      case 0x56503820: // VP8
        return [data.getUint16(26, true) & 0x3fff, data.getUint16(28, true) & 0x3fff];
      case 0x5650384c: { // VP8L
        const bits = data.getUint32(21, true);
        return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
      }
      case 0x56503858: // VP8X
        return [(data.getUint32(23, true) >>> 8) + 1, (data.getUint32(26, true) >>> 8) + 1];
    }
  }
  throw new Error('Unsupported image');
}

function checkSize(width: number, height: number) {
  if (!width || !height || width * height > 32_000_000) throw new Error('Invalid dimensions');
}

export async function readShot(file: Blob): Promise<Shot> {
  if (file.size > maxShotBytes) throw new Error('File too large');
  const header = new DataView(await file.slice(0, 30).arrayBuffer());
  if (header.byteLength < 24) throw new Error('Unsupported image');
  // JPEG 帧头位置可变，可能在多个元数据段之后。
  checkSize(...dimensions(header.getUint16(0) === 0xffd8 ? new DataView(await file.arrayBuffer()) : header));
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const w = image.naturalWidth, h = image.naturalHeight;
    checkSize(w, h);
    const scale = Math.min(1, 1920 / Math.max(w, h));
    const width = Math.max(1, Math.round(w * scale));
    const height = Math.max(1, Math.round(h * scale));
    const ctx = surface(width, height);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    cover(ctx, uidMask(width, height));
    return { source: ctx.canvas, masks: [] };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 预览、单图、长图和反馈包共用这一份遮挡结果，原文件名和元数据不参与导出。
export function renderShot({ source, masks }: Shot, target?: HTMLCanvasElement) {
  if (!target && !masks.length) return source;
  const ctx = target ? target.getContext('2d')! : surface(source.width, source.height);
  ctx.drawImage(source, 0, 0);
  for (const mask of masks) cover(ctx, mask);
  return ctx.canvas;
}

export function png(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(
    (blob) => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png',
  ));
}

export function wrapReport(report: string, fits: (text: string) => boolean) {
  const lines: string[] = [];
  for (const paragraph of report.split('\n')) {
    let line = '';
    // 优先保留完整的英文单词、版本号和时间，超长标识符再按字符折行。
    for (const token of paragraph.match(/[a-zA-Z0-9_./:-]+|./gsu) ?? []) {
      if (line && !fits(line + token)) {
        lines.push(line);
        line = '';
      }
      if (token.length === 1 || fits(token)) {
        line += token;
        continue;
      }
      for (const char of token) {
        if (line && !fits(line + char)) {
          lines.push(line);
          line = '';
        }
        line += char;
      }
    }
    lines.push(line);
  }
  return lines;
}

/** 合成高度超限时返回 null，复制和保存共用这一判断。 */
export function reportImage(report: string, shots: Shot[]): HTMLCanvasElement | null {
  const ctx = surface(1120, 1);
  const font = '24px system-ui, sans-serif';
  ctx.font = font;
  const lines = wrapReport(report, (line) => ctx.measureText(line).width <= 1024);
  const images = shots.map(({ source }) => {
    const ratio = Math.min(1024 / source.width, 1920 / source.height);
    return { w: Math.round(source.width * ratio), h: Math.round(source.height * ratio) };
  });
  const height = 152 + lines.length * 36 + images.reduce((sum, img) => sum + img.h + 32, 0);
  if (height > 14000) return null;
  ctx.canvas.height = height;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 1120, height);
  ctx.fillStyle = '#17675e';
  ctx.font = 'bold 32px system-ui, sans-serif';
  ctx.fillText('MaaPetit', 48, 68);
  ctx.font = font;
  let y = 120;
  for (const line of lines) {
    const label = line.match(/^\[[^\]]+\]/)?.[0] ?? '';
    ctx.fillStyle = '#17675e';
    ctx.fillText(label, 48, y);
    ctx.fillStyle = '#172b39';
    ctx.fillText(line.slice(label.length), 48 + ctx.measureText(label).width, y);
    y += 36;
  }
  shots.forEach((shot, index) => {
    const { w, h } = images[index];
    ctx.drawImage(renderShot(shot), (1120 - w) / 2, y, w, h);
    y += h + 32;
  });
  return ctx.canvas;
}

export async function feedbackArchive(report: string, logs: string[], shots: Shot[], diagnostics?: Uint8Array) {
  const { zipSync, strToU8 } = await import('fflate');
  const files: Record<string, Uint8Array> = { 'report.txt': strToU8(report) };
  if (logs.length) files['logs.txt'] = strToU8(logs.join('\n'));
  for (const [i, shot] of shots.entries()) {
    const blob = await png(renderShot(shot));
    files['screenshots/' + (i + 1) + '.png'] = new Uint8Array(await blob.arrayBuffer());
  }
  if (diagnostics) files['diagnostics.zip'] = diagnostics;
  return new Blob([zipSync(files, { level: 0 })], { type: 'application/zip' });
}
