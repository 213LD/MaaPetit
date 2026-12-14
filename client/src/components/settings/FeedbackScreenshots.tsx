import { memo, useEffect, useEffectEvent, useRef, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, Copy, Download, ImagePlus, Images, X } from 'lucide-react';
import { toast } from 'sonner';
import { DialogFrame } from '@/components/ui/DialogFrame';
import { exportDiagnosticLogs } from '@/utils/useExportLogs';
import { formatLocalDateTime } from '@/utils/logFormatter';
import { isTauri } from '@/utils/paths';
import {
  feedbackArchive, maxShotBytes, maxShots, png, readShot, renderShot, reportImage,
  type Mask, type Shot,
} from '@/utils/feedbackImages';

async function droppedFile(path: string) {
  if (!/\.(png|jpe?g|webp)$/i.test(path)) throw new Error('Unsupported image');
  const { stat, readFile } = await import('@tauri-apps/plugin-fs');
  const info = await stat(path);
  if (!info.isFile || info.size > maxShotBytes) throw new Error('Invalid image file');
  return new Blob([await readFile(path)]);
}

async function saveFile(extension: 'png' | 'zip', create: () => Promise<Blob>) {
  const timestamp = formatLocalDateTime(new Date()).replace(/[-:]/g, '').replace(' ', '-');
  const name = timestamp + '.' + extension;
  if (isTauri()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({ defaultPath: name });
    if (!path) return;
    const blob = await create();
    const { writeFile } = await import('@tauri-apps/plugin-fs');
    await writeFile(path, new Uint8Array(await blob.arrayBuffer()));
    return blob.size;
  }
  const blob = await create();
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  return blob.size;
}

const Thumbnail = /* @__PURE__ */ memo(function Thumbnail({ shot }: { shot: Shot }) {
  const { width, height } = shot.source;
  const scale = Math.min(1, 320 / Math.max(width, height));
  return (
    <canvas width={Math.max(1, Math.round(width * scale))} height={Math.max(1, Math.round(height * scale))}
      ref={(node) => {
        if (node) node.getContext('2d')?.drawImage(renderShot(shot), 0, 0, node.width, node.height);
      }}
      className="block w-full aspect-video object-contain bg-bg-canvas" />
  );
});

function ShotEditor({ shot, change }: { shot: Shot; change: (shot: Shot) => void }) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const [pending, setPending] = useState<Mask>();
  const point = (event: PointerEvent<HTMLCanvasElement>) => {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    return {
      x: canvas.width * clamp((event.clientX - rect.left) / rect.width),
      y: canvas.height * clamp((event.clientY - rect.top) / rect.height),
    };
  };
  const selection = (event: PointerEvent<HTMLCanvasElement>) => {
    const a = start.current!;
    const b = point(event);
    const x = Math.floor(Math.min(a.x, b.x)), y = Math.floor(Math.min(a.y, b.y));
    return { x, y, width: Math.ceil(Math.max(a.x, b.x)) - x, height: Math.ceil(Math.max(a.y, b.y)) - y };
  };
  return (
    <canvas width={shot.source.width} height={shot.source.height}
      className="mx-auto block max-w-full h-auto cursor-crosshair touch-none"
      ref={(node) => {
        if (node) renderShot(pending ? { ...shot, masks: [...shot.masks, pending] } : shot, node);
      }}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = point(event);
      }}
      onPointerMove={(event) => {
        if (start.current && event.isPrimary) setPending(selection(event));
      }}
      onPointerUp={(event) => {
        if (!start.current || !event.isPrimary) return;
        const rect = selection(event);
        if (rect.width && rect.height) change({ ...shot, masks: [...shot.masks, rect] });
      }}
      onLostPointerCapture={() => { start.current = null; setPending(undefined); }}
    />
  );
}

export function FeedbackScreenshots({ report, logs, onCopyText, onPacking }: {
  report: string;
  logs: string[] | null;
  onCopyText: () => void;
  onPacking: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const [shots, setShots] = useState<Shot[]>([]);
  const [editing, setEditing] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);
  useEffect(() => {
    if (logs === null) setDiagnostics(false);
  }, [logs]);
  const input = useRef<HTMLInputElement>(null);
  const zone = useRef<HTMLDivElement>(null);
  const shot = shots[editing];

  const add = async (files: (File | string)[]) => {
    if (busy || shot || !files.length) return;
    if (files.length + shots.length > maxShots) {
      toast.error(t('feedback.limit'));
      return;
    }
    setBusy(true);
    try {
      const next = [...shots];
      for (const file of files) {
        next.push(await readShot(typeof file === 'string' ? await droppedFile(file) : file));
      }
      setShots(next);
    } catch {
      toast.error(t('feedback.invalidImage'));
    } finally {
      setBusy(false);
    }
  };

  const addFromEvent = useEffectEvent(add);
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      const images = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'));
      if (!images.length || document.querySelector('[data-mp-blocking-modal]')) return;
      event.preventDefault();
      void addFromEvent(images);
    };
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  }, []);

  // Windows WebView 由 Tauri 接管拖放，只读取明确投到截图区的文件。
  useEffect(() => {
    if (!isTauri()) return;
    const listen = async () => {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      return getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (payload.type !== 'drop') return;
        const { x, y } = payload.position;
        const target = document.elementFromPoint(x / window.devicePixelRatio, y / window.devicePixelRatio);
        if (zone.current?.contains(target)) void addFromEvent(payload.paths);
      });
    };
    const listener = listen().catch(() => undefined);
    return () => { void listener.then((stop) => stop?.()); };
  }, []);

  const buildArchive = async () => {
    let extra: Uint8Array | undefined;
    if (isTauri() && diagnostics && logs !== null) {
      const { readFile } = await import('@tauri-apps/plugin-fs');
      extra = await readFile(await exportDiagnosticLogs());
      if (!extra.length) throw new Error('Empty diagnostics archive');
    }
    return feedbackArchive(report, logs ?? [], shots, extra);
  };

  const output = async (kind: 'copy' | 'save' | 'zip' | 'single') => {
    setBusy(true);
    try {
      if (kind === 'zip') {
        onPacking(true);
        const size = await saveFile('zip', buildArchive);
        if (size) setDiagnostics(false);
        if (size && size > 25_000_000) toast.warning(t('feedback.largeZip'));
      } else if (kind === 'single') {
        await saveFile('png', () => png(renderShot(shot)));
      } else {
        const image = reportImage(report, shots);
        if (!image) {
          toast.error(t('feedback.imageTooTall'), { position: 'top-center' });
          return;
        }
        if (kind === 'save') {
          await saveFile('png', () => png(image));
        } else {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(image) })]);
          toast.success(t('aiAssistantSection.copied'));
        }
      }
    } catch {
      toast.error(t(kind === 'copy' ? 'feedback.copyImageFailed'
        : kind === 'zip' && diagnostics ? 'feedback.diagnosticsFailed' : 'feedback.saveFailed'));
    } finally {
      if (kind === 'zip') onPacking(false);
      setBusy(false);
    }
  };
  const update = (next: Shot) => setShots(shots.map((item, i) => i === editing ? next : item));
  return (
    <div ref={zone} className="space-y-2" onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); void add(Array.from(e.dataTransfer.files)); }}>
      <input ref={input} type="file" hidden multiple accept="image/png,image/jpeg,image/webp"
        onChange={(e) => {
          void add(Array.from(e.target.files ?? []));
          e.target.value = '';
        }} />
      <button type="button" className="flex w-full flex-wrap items-center justify-center gap-2 rounded-lg border border-dashed border-border-strong p-3 text-xs hover:bg-bg-hover"
        disabled={busy || shots.length === maxShots} onClick={() => input.current?.click()}>
        <ImagePlus size={16} className="text-accent" />
        <span className="font-medium text-text-primary">{t('feedback.addImage')} ({shots.length}/{maxShots})</span>
        <span className="text-text-secondary">{t('feedback.drop')}</span>
      </button>
      {shots.length > 0 && <>
        <div className="grid grid-cols-3 gap-2">
          {shots.map((item, i) => (
            <div key={i} className="relative">
              <button type="button" disabled={busy} onClick={() => setEditing(i)}
                className="block w-full overflow-hidden rounded-lg border border-border hover:border-accent"
                aria-label={t('feedback.mask') + ' ' + (i + 1)}>
                <Thumbnail shot={item} />
              </button>
              <button type="button" aria-label={t('common.delete') + ' ' + (i + 1)}
                className="absolute right-1 top-1 rounded-full bg-black/70 p-1 text-white"
                disabled={busy} onClick={() => setShots(shots.filter((_, j) => i !== j))}>
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
        <p className="text-xs leading-5 text-text-secondary">{t('feedback.maskHint')}</p>
      </>}
      {isTauri() && logs !== null && (
        <div className="space-y-1 text-xs leading-5">
          <label className="inline-flex items-center gap-2 text-text-primary">
            <input type="checkbox" className="accent-accent" disabled={busy} checked={diagnostics}
              onChange={(e) => setDiagnostics(e.target.checked)} />
            {t('feedback.diagnostics')}
          </label>
          <p className={diagnostics ? 'text-warning' : 'text-text-secondary'}>{t('feedback.diagnosticsHint')}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy || !report} className="mp-btn mp-btn-sm mp-btn-primary px-2"
          onClick={() => output('save')}><Download size={15} />{t('feedback.saveImage')}</button>
        <button type="button" disabled={busy || !report} className="mp-btn mp-btn-sm px-2"
          onClick={onCopyText}><Copy size={15} />{t('feedback.copy')}</button>
        <button type="button" disabled={busy || !report} className="mp-btn mp-btn-sm px-2"
          onClick={() => output('zip')}><Archive size={15} />{t('feedback.zip')}</button>
        <button type="button" disabled={busy || !report}
          className="inline-flex h-8 items-center gap-1 text-[13px] text-accent hover:underline disabled:opacity-50"
          onClick={() => output('copy')}><Images size={15} />{t('feedback.copyImage')}</button>
      </div>
      {shot && (
        <DialogFrame open width={960} title={t('feedback.mask')} description={t('feedback.draw')}
          onClose={() => setEditing(-1)} busy={busy} closeLabel={t('common.close')}
          footer={<div className="flex flex-wrap gap-2">
            <button type="button" className="mp-btn mp-btn-sm" disabled={!shot.masks.length || busy}
              onClick={() => update({ ...shot, masks: shot.masks.slice(0, -1) })}>{t('common.undo')}</button>
            <button type="button" className="mp-btn mp-btn-sm" disabled={busy}
              onClick={() => output('single')}>{t('feedback.saveShot')}</button>
            <button type="button" className="mp-btn mp-btn-sm mp-btn-primary" disabled={busy}
              onClick={() => setEditing(-1)}>{t('common.done')}</button>
          </div>}>
          <ShotEditor shot={shot} change={update} />
        </DialogFrame>
      )}
    </div>
  );
}
