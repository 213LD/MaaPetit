import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CircleHelp, Crosshair, Play, ScanSearch, Square } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { create } from 'zustand';
import { FLOWER_INSTANCE_ID, trackFlowerProgress } from '@/services/flowerPlacementProgress';
import { runWorkbenchTask } from '@/services/workbenchTask';
import { isTauri, isWindowsOS } from '@/utils/paths';
import { mergeFlowerScan, type FlowerInventory } from '@/utils/flowerBoard';
import { exceedsPlacementLimit, MAX_PLACEMENT_SIDE, placementCells } from '@/utils/flowerPlan';
import type { FlowerPlantCell } from '@/utils/flowerHybrid';
import { DialogFrame } from './ui/DialogFrame';
import { Tooltip } from './ui/Tooltip';

interface Layout {
  rows: number;
  cols: number;
  cells: ReadonlyArray<FlowerPlantCell | null>;
  obstacles: ReadonlyArray<boolean>;
  computing: boolean;
}

const usePlacement = create<{
  active: AbortController | null;
  message: string;
  scan: Record<string, unknown> | null;
}>(() => ({ active: null, message: '', scan: null }));

// Apply the completed scan to the latest board, even if the user switched tabs during the task.
export function useFlowerScan(open: boolean, inventory: FlowerInventory, apply: (next: FlowerInventory) => void) {
  const { t, i18n } = useTranslation();
  const scan = usePlacement(state => state.scan);
  useEffect(() => {
    if (!open || !scan) return;
    const { next, matched, capped } = mergeFlowerScan(inventory, scan);
    usePlacement.setState({ scan: null });
    if (!matched) {
      toast.error(t('flowerWorkbench.placement.noResult'));
      return;
    }
    apply(next);
    const message = t('flowerWorkbench.placement.synced', { count: matched });
    usePlacement.setState({ message });
    toast.success(message);
    if (capped.length) {
      const names = new Intl.ListFormat(i18n.language, { type: 'unit' }).format(capped);
      toast.warning(t('flowerWorkbench.placement.capped', { names }));
    }
  }, [open, inventory, apply, scan, t, i18n.language]);
}

async function startTask(label: string, params: Record<string, unknown>, onSuccess?: () => Promise<void>) {
  if (usePlacement.getState().active) return;
  const active = new AbortController();
  const stop = () => active.abort();
  usePlacement.setState({ active, message: '' });
  const { unsubscribe, failureDetail } = trackFlowerProgress(message => usePlacement.setState({ message }));
  document.addEventListener('mxu-stop-tasks', stop);
  try {
    await runWorkbenchTask({
      instanceId: FLOWER_INSTANCE_ID, taskName: 'flower_placement', label,
      entry: 'MaaPetit_FlowerPlacement', signal: active.signal, params, onSuccess,
      failureDetail,
    });
  } finally {
    document.removeEventListener('mxu-stop-tasks', stop);
    unsubscribe();
    usePlacement.setState({ active: null, ...(active.signal.aborted ? { message: '' } : {}) });
  }
}

const button = 'inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors disabled:opacity-50';

export function FlowerScanButton() {
  const { t } = useTranslation();
  const active = usePlacement(state => state.active);
  const available = isTauri() && isWindowsOS();
  const scan = () => {
    const id = String(Date.now());
    void startTask(t('flowerWorkbench.placement.check'), { mode: 'scan', scan_id: id }, async () => {
      const raw = await invoke<string>('read_local_file', { filename: 'config/flower_scan.json' });
      const data = JSON.parse(raw);
      if (data?.id !== id || !data.counts || typeof data.counts !== 'object') {
        throw new Error(t('flowerWorkbench.placement.noResult'));
      }
      if (!usePlacement.getState().active?.signal.aborted) usePlacement.setState({ scan: data.counts });
    });
  };
  if (active) return (
    <button type="button" onClick={() => active.abort()} className={`${button} border-error/30 bg-error/10 text-error`}>
      <Square className="size-3.5" />{t('flowerWorkbench.placement.stop')}
    </button>
  );
  return (
    <button type="button" disabled={!available} onClick={scan}
      title={t(available ? 'flowerWorkbench.placement.scanHint' : 'flowerWorkbench.placement.desktop')}
      className={`${button} border-border bg-bg-primary text-text-primary hover:border-accent`}>
      <ScanSearch className="size-3.5" />{t('flowerWorkbench.placement.check')}
    </button>
  );
}

function PlacementHelp({ instructions }: { instructions: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const returningFocus = useRef(false);
  const title = t('flowerWorkbench.placement.help');
  const content = (
    <div className="space-y-3 text-sm leading-relaxed text-text-secondary">
      <section className="space-y-1">
        <h3 className="font-semibold text-text-primary">{t('flowerWorkbench.placement.start')}</h3>
        <p>{t('flowerWorkbench.placement.stock')}</p>
        <p>{instructions}</p>
      </section>
      <section className="space-y-1">
        <h3 className="font-semibold text-text-primary">{t('flowerWorkbench.placement.check')}</h3>
        <p>{t('flowerWorkbench.placement.scanHint')}</p>
      </section>
      <p className="border-t border-border pt-2 text-xs">{t('flowerWorkbench.placement.desktop')}</p>
    </div>
  );
  return (
    <>
      <Tooltip content={content} align="start" maxWidth="max-w-[min(24rem,calc(100vw-2rem))]">
        <button type="button" aria-label={title} aria-haspopup="dialog" onClick={() => setOpen(true)}
          onFocus={(event) => {
            // Closing the dialog restores focus here. Avoid reopening the preview over the layout.
            if (returningFocus.current) event.preventDefault();
            returningFocus.current = false;
          }}
          className="rounded p-1 text-text-muted hover:text-accent focus-visible:ring-2 focus-visible:ring-accent/50">
          <CircleHelp className="size-4" />
        </button>
      </Tooltip>
      <DialogFrame open={open} title={title} closeLabel={t('common.close')}
        onClose={() => { returningFocus.current = true; setOpen(false); }}>
        {content}
      </DialogFrame>
    </>
  );
}

export function FlowerPlacementPanel({ rows, cols, cells, obstacles, computing }: Layout) {
  const { t } = useTranslation();
  const { active, message } = usePlacement();
  const available = isTauri() && isWindowsOS();
  const label = t('flowerWorkbench.placement.title');
  const warningId = useId();
  const oversized = exceedsPlacementLimit(rows, cols);
  const instructions = oversized
    ? t('flowerWorkbench.placement.sizeLimit', { rows, cols, limit: MAX_PLACEMENT_SIDE })
    : t('flowerWorkbench.placement.autoLocate', { rows, cols });
  const place = () => void startTask(label, {
    mode: 'place', rows, cols, cells: placementCells(cells, obstacles), obstacles,
  });

  return (
    <div className="space-y-2 border-t border-border pt-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 font-semibold text-text-primary">
          <Crosshair className="mr-0.5 size-4 text-accent" />
          {label}
          <PlacementHelp instructions={instructions} />
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <FlowerScanButton />
          {!active && (
            <button type="button" disabled={!available || computing || oversized || !cells.some((c, i) => c && !obstacles[i])}
              aria-describedby={oversized ? warningId : undefined}
              onClick={place} className={`${button} border-accent bg-accent text-white hover:opacity-90`}>
              <Play className="size-3.5" />{t('flowerWorkbench.placement.start')}
            </button>
          )}
        </div>
      </div>
      {oversized && (
        <p id={warningId} role="status" className="flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 leading-relaxed text-text-primary">
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-warning" />
          {instructions}
        </p>
      )}
      {(active || message) && (
        <p role="status" className="rounded-lg bg-bg-secondary p-2 leading-relaxed text-text-primary">
          {message || t('flowerWorkbench.placement.starting')}
        </p>
      )}
    </div>
  );
}
