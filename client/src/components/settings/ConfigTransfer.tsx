import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { command, query } from '@/services/hostClient';
import { importConfiguration } from '@/services/configService';
import { flushSaveConfigAsync } from '@/stores/appStore';

const catalog = () => query<string[]>('config_backups', '/config/backups');
const backup = () => command<string>('config_backup', '/config/backups');
const snapshot = (backup: string | null) => command<unknown>('config_export', '/config/export', { backup });

export function ConfigTransfer() {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [copies, setCopies] = useState<string[]>([]);
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, show] = useState('');

  useEffect(() => {
    catalog().then(setCopies).catch(error => show(String(error)));
  }, []);

  async function perform(action: () => Promise<unknown>) {
    setBusy(true);
    show('');
    try {
      await flushSaveConfigAsync();
      await action();
      setCopies(await catalog());
      select('');
      show(t('transfer.done'));
    } catch (error) {
      show(error instanceof Error ? error.message : JSON.stringify(error));
    } finally {
      setBusy(false);
    }
  }

  function restore(source: () => Promise<unknown>) {
    if (!window.confirm(t('transfer.confirm'))) return;
    void perform(async () => {
      const config = await source();
      await backup();
      await importConfiguration(config);
    });
  }

  async function download() {
    const data = JSON.stringify(await snapshot(null), null, 2);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    link.download = 'MaaPetit.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  return (
    <fieldset disabled={busy} className="mp-card flex flex-wrap items-center gap-3 p-3 text-sm">
      <span className="font-medium">{t('transfer.title')}</span>
      <button type="button" onClick={() => void perform(backup)}>{t('transfer.backup')}</button>
      {copies.length > 0 && <>
        <select className="max-w-48 bg-transparent" aria-label={t('transfer.restore')}
          value={selected || copies[0]} onChange={e => select(e.target.value)}>
          {copies.map(name => <option key={name}>{name}</option>)}
        </select>
        <button type="button" onClick={() => restore(() => snapshot(selected || copies[0]))}>{t('transfer.restore')}</button>
      </>}
      <input ref={input} hidden type="file" accept=".json,application/json" onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) restore(async () => JSON.parse(await file.text()));
      }} />
      <button type="button" onClick={() => input.current?.click()}>{t('transfer.import')}</button>
      <button type="button" onClick={() => void perform(download)}>{t('transfer.export')}</button>
      <output className="break-all">{message}</output>
    </fieldset>
  );
}
