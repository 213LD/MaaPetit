import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { SwitchButton } from '@/components/FormControls';
import { HelpTip } from '@/components/ui/HelpTip';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { formatStorageBytes } from '@/utils/storagePolicy';
import { detectPlatform, isTauri, openDirectory } from '@/utils/paths';

type RecordingUsage = {
  movies: string[];
  bytes: number;
  freed: number;
};

type VideoSettings = {
  preview: boolean;
  record: boolean;
  clips: number;
  minutes: number;
};

function VideoLimit({ label, unit, value, max, onSave }: {
  label: string;
  unit: string;
  value: number;
  max: number;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  return (
    <label className="inline-flex items-center gap-2 text-sm text-text-secondary">
      {label}
      <input
        type="number"
        aria-label={label}
        min={1}
        max={max}
        step={1}
        value={draft}
        className="w-20 rounded-lg border border-border-chrome bg-bg-primary px-2 py-1.5 text-center text-text-primary tabular-nums focus:border-accent focus:outline-none"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') setDraft(String(value));
        }}
        onBlur={() => {
          const next = /^\d+$/.test(draft) ? Math.min(max, Math.max(1, Number(draft))) : value;
          setDraft(String(next));
          if (next !== value) onSave(next);
        }}
      />
      {unit}
    </label>
  );
}

export function TaskVideoSettings({ devMode }: { devMode: boolean }) {
  const desktop = isTauri() && detectPlatform() === 'windows';
  useEffect(() => {
    if (desktop && !devMode) {
      void invoke('task_video_settings', { devMode: false }).catch((error) => toast.error(String(error)));
    }
  }, [desktop, devMode]);
  return desktop && devMode ? <VideoControls /> : null;
}

function VideoControls() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<VideoSettings>();
  const mounted = useRef(false);
  const pending = useRef(Promise.resolve());
  const [usage, setUsage] = useState<RecordingUsage>();
  const [confirm, setConfirm] = useState<RecordingUsage | null>(null);
  const [clearing, setClearing] = useState(false);
  const requestId = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    try {
      const result = await invoke<RecordingUsage>('task_recordings');
      if (requestId.current === id) setUsage(result);
    } catch {
      if (requestId.current === id) setUsage(undefined);
    }
  }, []);

  useEffect(() => {
    if (clearing) return;
    const onVisible = () => { if (!document.hidden) void refresh(); };
    void refresh();
    const timer = window.setInterval(onVisible, 10000);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      requestId.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [clearing, refresh]);

  async function clearFiles() {
    if (!confirm || clearing) return;
    setClearing(true);
    try {
      const result = await invoke<RecordingUsage>('task_recordings', { clear: confirm.movies });
      setUsage(result);
      toast.success(t('debug.videosCleared', { size: formatStorageBytes(result.freed) }));
    } catch (error) {
      toast.error(String(error));
    } finally {
      setClearing(false);
      setConfirm(null);
    }
  }

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    const read = (initial = false) => {
      pending.current = pending.current.then(async () => {
        if (disposed) return;
        try {
          const value = await invoke<VideoSettings>('task_video_settings', initial ? { devMode: true } : {});
          if (!disposed) setSettings(value);
        } catch (error) {
          if (!disposed) toast.error(String(error));
        }
      });
    };
    const unlisten = listen('task-video-preview-closed', () => read());
    void unlisten.catch((error) => { if (!disposed) toast.error(String(error)); }).then(() => read(true));
    return () => {
      void unlisten.then((off) => off()).catch(() => {});
      mounted.current = false;
      disposed = true;
    };
  }, []);

  if (!settings) return null;
  function save(change: Partial<VideoSettings>) {
    // A field blur can be followed immediately by another switch or field edit.
    pending.current = pending.current.then(async () => {
      if (!mounted.current) return;
      try {
        setSettings(await invoke<VideoSettings>('task_video_settings', { change }));
      } catch (error) {
        if (!mounted.current) return;
        toast.error(String(error));
        setSettings(await invoke<VideoSettings>('task_video_settings').catch(() => settings));
      }
    });
  }

  const videoActions = (
    <>
      <button
        type="button"
        disabled={!usage}
        className="mp-btn mp-btn-sm disabled:opacity-45 disabled:cursor-not-allowed"
        onClick={() => {
          void invoke<string>('task_recording_directory')
            .then(openDirectory)
            .catch((error) => toast.error(String(error)));
        }}
      >
        {t('debug.openVideos')}
      </button>
      <button
        type="button"
        disabled={clearing || !usage?.movies.length}
        className="mp-btn mp-btn-sm mp-btn-ghost text-error hover:text-error disabled:opacity-45"
        onClick={() => { if (usage) setConfirm(usage); }}
      >
        {t('debug.clearVideos')}
      </button>
    </>
  );

  function toggle(key: 'preview' | 'record', value: boolean, label: string, hint: string) {
    return (
      <div className="mp-set-row">
        <div className="mp-set-row-left">
          <div className="flex flex-wrap items-center gap-2">
            <div className="mp-set-row-label">
              <span>{label}</span>
              <HelpTip alwaysVisible content={hint} />
            </div>
            {key === 'record' && (
              <span className="mp-pill mp-pill-neutral font-mono tabular-nums">
                {usage ? formatStorageBytes(usage.bytes) : '—'}
              </span>
            )}
          </div>
        </div>
        <div className="mp-set-row-right">
          {key === 'record' && !value && videoActions}
          <SwitchButton ariaLabel={label} value={value} onChange={(v) => save({ [key]: v })} />
        </div>
      </div>
    );
  }

  return (
    <>
      {toggle('preview', settings.preview, t('debug.videoPreview'), t('debug.videoPreviewHint'))}
      {toggle('record', settings.record, t('debug.saveReplay'), t('debug.saveReplayHint'))}
      {settings.record && (
        <div className="mp-set-row flex-wrap">
          <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
            <VideoLimit label={t('debug.clipCount')} unit={t('debug.clipUnit')}
              value={settings.clips} max={20} onSave={(clips) => save({ clips })} />
            <VideoLimit label={t('debug.clipLength')} unit={t('debug.minuteUnit')}
              value={settings.minutes} max={30} onSave={(minutes) => save({ minutes })} />
          </div>
          <div className="mp-set-row-right ml-auto">{videoActions}</div>
        </div>
      )}
      <ConfirmDialog
        open={confirm !== null}
        title={t('debug.clearVideos')}
        message={t('debug.clearVideosConfirm', {
          count: confirm?.movies.length ?? 0,
          size: formatStorageBytes(confirm?.bytes ?? 0),
        })}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        confirmDisabled={clearing}
        onConfirm={clearFiles}
        onCancel={() => setConfirm(null)}
      />
    </>
  );
}
