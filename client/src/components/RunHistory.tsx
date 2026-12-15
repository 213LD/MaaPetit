import { useState } from 'react';
import { History } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { query } from '@/services/hostClient';
import { DialogFrame } from './ui/DialogFrame';

interface RunRecord {
  id: string;
  instance: string;
  startedAt: number;
  finishedAt: number;
  trigger: 'startup' | 'manual' | 'schedule';
  outcome: 'completed' | 'failed' | 'stopped' | 'rejected' | 'skipped';
  tasks: [number, string][];
  expected: number;
}

/** A fresh snapshot on each open, shared by the drawer and mobile sheet. */
export function RunHistory({ instance }: { instance?: string | null }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<RunRecord[]>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const title = t('runHistory.title');
  return <>
    <button type="button" className="p-1 text-text-secondary hover:text-text-primary"
      title={title} aria-label={title} disabled={loading} onClick={async event => {
        event.stopPropagation();
        setLoading(true);
        setError(false);
        try {
          const records = await query<RunRecord[]>('run_history', '/runs');
          setRows(records.filter(row => !instance || row.instance === instance));
        } catch {
          setError(true);
          setRows([]);
        } finally { setLoading(false); }
      }}>
      <History className="w-4 h-4" />
    </button>
    {rows && <DialogFrame open width={600} onClose={() => setRows(undefined)}
      closeLabel={t('common.close')} title={title}>
      <ol className="max-h-[60vh] overflow-y-auto divide-y divide-border">
        {!rows.length && <li className="py-3 text-text-muted">{t(error ? 'runHistory.error' : 'runHistory.empty')}</li>}
        {rows.map(row => <li key={row.id} className="flex items-center justify-between gap-3 py-2 text-sm">
          <div>
            <time>{new Date(row.startedAt).toLocaleString()}</time>
            <div className="text-xs text-text-muted">{t(`runHistory.${row.trigger}`)} · {Math.max(0, Math.round((row.finishedAt - row.startedAt) / 1000))} s</div>
          </div>
          <div className="text-right">
            <span className={row.outcome === 'completed' ? 'text-success' : 'text-text-primary'}>{t(`runHistory.${row.outcome}`)}</span>
            {/* Cooperative cancellation can return Succeeded without reaching the user's target. */}
            {row.expected > 0 && row.outcome !== 'stopped' && (
              <div className="text-xs text-text-muted">{row.tasks.filter(([, status]) => status === 'Succeeded').length} / {row.expected}</div>
            )}
          </div>
        </li>)}
      </ol>
    </DialogFrame>}
  </>;
}
