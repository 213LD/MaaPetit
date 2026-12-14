import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import {
  formatPhotoDateOnly,
  isForbiddenExportTarget,
  maskUidInPath,
  type PhotoAlbumEntry,
  type PhotoExportQuality,
} from '@/utils/photoAlbum';
import {
  autoDetectGameDir,
  exportLocalPhotos,
  getDefaultExportDir,
  loadSavedPhotoAlbumPrefs,
  pickAlbumDirectory,
  savePhotoAlbumPref,
  scanLocalPhotoAlbum,
  type PhotoAlbumAccount,
  type PhotoAlbumExportResult,
} from '@/services/photoAlbumService';
import { usePhotoThumbCache } from './usePhotoThumbCache';

export interface ExportProgressState {
  done: number;
  total: number;
  currentName: string;
}

function collectConfiguredGameHints(): string[] {
  const hints: string[] = [];
  const state = useAppStore.getState();
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      seen.add(trimmed.toLowerCase());
      hints.push(trimmed);
    }
  };

  for (const inst of state.instances ?? []) {
    if (inst.savedDevice?.connectedProgramPath) {
      push(inst.savedDevice.connectedProgramPath);
    }
    for (const task of inst.selectedTasks ?? []) {
      for (const opt of Object.values(task.optionValues ?? {})) {
        if (opt && opt.type === 'input' && opt.values) {
          for (const val of Object.values(opt.values)) {
            if (typeof val === 'string' && /petitplanet|launcher\.exe/i.test(val)) {
              push(val);
            }
          }
        }
      }
    }
  }
  for (const opt of Object.values(state.globalOptionValues ?? {})) {
    if (opt && opt.type === 'input' && opt.values) {
      for (const val of Object.values(opt.values)) {
        if (typeof val === 'string' && /petitplanet|launcher\.exe/i.test(val)) {
          push(val);
        }
      }
    }
  }
  return hints;
}

export function usePhotoAlbum(open: boolean) {
  const { t } = useTranslation();
  const tauriRuntime = isTauri();
  const initialPrefs = useMemo(() => loadSavedPhotoAlbumPrefs(), []);

  const [gameDir, setGameDir] = useState(initialPrefs.gameDir);
  const [phDataDir, setPhDataDir] = useState('');
  const [exportDir, setExportDir] = useState(initialPrefs.exportDir);
  const [quality, setQuality] = useState<PhotoExportQuality>(initialPrefs.quality);
  const [incremental, setIncremental] = useState<boolean>(initialPrefs.incremental);
  const [createUidSubfolder, setCreateUidSubfolder] = useState<boolean>(
    initialPrefs.createUidSubfolder,
  );
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [dateFilter, setDateFilter] = useState<string>('all');
  const [revealUid, setRevealUid] = useState(false);

  const [scanning, setScanning] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<PhotoAlbumAccount[]>([]);
  const [activeUid, setActiveUid] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const lastClickedIdRef = useRef<string | null>(null);
  const scanSeqRef = useRef(0);

  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgressState | null>(null);
  const [lastExportResult, setLastExportResult] = useState<PhotoAlbumExportResult | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  const [previewEntryId, setPreviewEntryId] = useState<string | null>(null);
  const [previewQuality, setPreviewQuality] = useState<'preview' | 'original'>('preview');

  useEffect(() => () => exportAbortRef.current?.abort(), []);

  // Close lightbox when user switches away from the album page.
  useEffect(() => {
    if (!open) {
      setPreviewEntryId(null);
      setPreviewQuality('preview');
    }
  }, [open]);

  // Initialize default export dir once in desktop runtime.
  useEffect(() => {
    if (!tauriRuntime || exportDir) return;
    let cancelled = false;
    void getDefaultExportDir().then((dir) => {
      if (!cancelled && dir) setExportDir(dir);
    });
    return () => {
      cancelled = true;
    };
  }, [tauriRuntime, exportDir]);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.uid === activeUid) ?? accounts[0] ?? null,
    [accounts, activeUid],
  );

  const knownUids = useMemo(() => accounts.map((a) => a.uid), [accounts]);
  const displayGameDir = useMemo(
    () => (revealUid ? gameDir : maskUidInPath(gameDir, knownUids)),
    [revealUid, gameDir, knownUids],
  );

  const sortedEntries = useMemo(() => {
    if (!activeAccount) return [] as PhotoAlbumEntry[];
    const list = [...activeAccount.entries];
    const dir = sortOrder === 'newest' ? -1 : 1;
    list.sort((a, b) => {
      if (a.timestampMs !== null && b.timestampMs !== null && a.timestampMs !== b.timestampMs) {
        return (a.timestampMs - b.timestampMs) * dir;
      }
      if (a.timestampMs !== null && b.timestampMs === null) return -1;
      if (a.timestampMs === null && b.timestampMs !== null) return 1;
      return a.id.localeCompare(b.id) * dir;
    });
    return list;
  }, [activeAccount, sortOrder]);

  const dateBuckets = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of sortedEntries) {
      const key = formatPhotoDateOnly(entry.timestampMs);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [sortedEntries]);

  const visibleEntries = useMemo(() => {
    if (dateFilter === 'all') return sortedEntries;
    return sortedEntries.filter((entry) => formatPhotoDateOnly(entry.timestampMs) === dateFilter);
  }, [sortedEntries, dateFilter]);

  const previewIndex = useMemo(
    () => (previewEntryId ? visibleEntries.findIndex((e) => e.id === previewEntryId) : -1),
    [visibleEntries, previewEntryId],
  );
  const previewEntry = previewIndex >= 0 ? visibleEntries[previewIndex] : null;

  const {
    thumbMap,
    thumbFailedMap,
    previewBlob,
    previewLoading,
    ensureThumb: handleEnsureThumb,
    revokeAllThumbs,
    revokePreviewUrl,
  } = usePhotoThumbCache({ open, activeAccount, previewEntry, previewQuality });

  const runScan = useCallback(
    async (targetDir: string, order: 'newest' | 'oldest' = sortOrder) => {
      if (!tauriRuntime || !targetDir.trim()) return;
      const seq = ++scanSeqRef.current;
      setScanning(true);
      setScanError(null);
      try {
        const result = await scanLocalPhotoAlbum(targetDir, order);
        if (seq !== scanSeqRef.current) return;
        revokeAllThumbs();
        revokePreviewUrl();
        setPreviewEntryId(null);
        setPhDataDir(result.phDataDir);
        setAccounts(result.accounts);
        setActiveUid((prev) =>
          result.accounts.some((a) => a.uid === prev) ? prev : (result.accounts[0]?.uid ?? ''),
        );
        setSelectedIds(new Set());
        setDateFilter('all');
        lastClickedIdRef.current = null;
        savePhotoAlbumPref('gameDir', targetDir);
      } catch (err) {
        if (seq !== scanSeqRef.current) return;
        const code = err instanceof Error ? err.message : String(err);
        if (code === 'PHOTO_ALBUM_PHDATA_NOT_FOUND') {
          setScanError(t('photoAlbum.errorPhDataNotFound'));
        } else if (code === 'PHOTO_ALBUM_DIR_EMPTY') {
          setScanError(t('photoAlbum.errorDirEmpty'));
        } else {
          setScanError(t('photoAlbum.errorScanFailed', { error: code }));
        }
        setPhDataDir('');
        setAccounts([]);
        setActiveUid('');
      } finally {
        if (seq === scanSeqRef.current) setScanning(false);
      }
    },
    [tauriRuntime, sortOrder, revokeAllThumbs, revokePreviewUrl, t],
  );

  // Auto-detect game dir on first open if not configured yet; otherwise scan saved game dir.
  const initializedRef = useRef(false);
  useEffect(() => {
    if (!open || !tauriRuntime || initializedRef.current) return;
    initializedRef.current = true;
    if (gameDir.trim()) {
      void runScan(gameDir, sortOrder);
      return;
    }
    setDetecting(true);
    void autoDetectGameDir(collectConfiguredGameHints())
      .then((detected) => {
        if (detected) {
          setGameDir(detected);
          savePhotoAlbumPref('gameDir', detected);
          return runScan(detected, sortOrder);
        }
        return undefined;
      })
      .finally(() => setDetecting(false));
  }, [open, tauriRuntime, gameDir, sortOrder, runScan]);

  const closePreview = useCallback(() => {
    setPreviewEntryId(null);
    setPreviewQuality('preview');
  }, []);

  const openPreview = useCallback((entry: PhotoAlbumEntry) => {
    setPreviewQuality('preview');
    setPreviewEntryId(entry.id);
  }, []);

  const stepPreview = useCallback(
    (delta: number) => {
      if (previewIndex < 0 || visibleEntries.length === 0) return;
      const nextIdx = (previewIndex + delta + visibleEntries.length) % visibleEntries.length;
      setPreviewQuality('preview');
      setPreviewEntryId(visibleEntries[nextIdx].id);
    },
    [previewIndex, visibleEntries],
  );

  const handleSelectAccount = useCallback(
    (uid: string) => {
      if (uid === activeUid) return;
      revokeAllThumbs();
      revokePreviewUrl();
      setActiveUid(uid);
      setSelectedIds(new Set());
      setDateFilter('all');
      setPreviewEntryId(null);
      lastClickedIdRef.current = null;
    },
    [activeUid, revokeAllThumbs, revokePreviewUrl],
  );

  const handleToggleSelect = useCallback(
    (entry: PhotoAlbumEntry, shiftKey: boolean) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastClickedIdRef.current) {
          const startIdx = visibleEntries.findIndex((e) => e.id === lastClickedIdRef.current);
          const endIdx = visibleEntries.findIndex((e) => e.id === entry.id);
          if (startIdx >= 0 && endIdx >= 0) {
            const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
            const shouldSelect = !prev.has(entry.id);
            for (let i = lo; i <= hi; i += 1) {
              if (shouldSelect) next.add(visibleEntries[i].id);
              else next.delete(visibleEntries[i].id);
            }
            return next;
          }
        }
        if (next.has(entry.id)) next.delete(entry.id);
        else next.add(entry.id);
        return next;
      });
      lastClickedIdRef.current = entry.id;
    },
    [visibleEntries],
  );

  const handleSelectAllVisible = useCallback(() => {
    setSelectedIds(new Set(visibleEntries.map((e) => e.id)));
  }, [visibleEntries]);

  const handleInvertSelection = useCallback(() => {
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const entry of visibleEntries) {
        if (!prev.has(entry.id)) next.add(entry.id);
      }
      return next;
    });
  }, [visibleEntries]);

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handlePickGameDir = useCallback(async () => {
    const picked = await pickAlbumDirectory(t('photoAlbum.pickGameDirTitle'), gameDir);
    if (!picked) return;
    setGameDir(picked);
    savePhotoAlbumPref('gameDir', picked);
    await runScan(picked, sortOrder);
  }, [gameDir, sortOrder, runScan, t]);

  const handleAutoDetectGameDir = useCallback(async () => {
    setDetecting(true);
    setScanError(null);
    try {
      const detected = await autoDetectGameDir([gameDir, ...collectConfiguredGameHints()]);
      if (detected) {
        setGameDir(detected);
        savePhotoAlbumPref('gameDir', detected);
        toast.success(t('photoAlbum.autoDetectedToast'));
        await runScan(detected, sortOrder);
      } else {
        setScanError(t('photoAlbum.autoDetectNotFound'));
        toast.info(t('photoAlbum.autoDetectNotFound'));
      }
    } finally {
      setDetecting(false);
    }
  }, [gameDir, sortOrder, runScan, t]);

  const handlePickExportDir = useCallback(async () => {
    const picked = await pickAlbumDirectory(t('photoAlbum.pickExportDirTitle'), exportDir);
    if (!picked) return;
    if (
      activeAccount &&
      isForbiddenExportTarget(picked, { phDataDir, uidDir: activeAccount.uidDir, sourceDir: gameDir })
    ) {
      toast.error(t('photoAlbum.errorExportInsideGameDir'));
      return;
    }
    setExportDir(picked);
    savePhotoAlbumPref('exportDir', picked);
  }, [exportDir, activeAccount, phDataDir, gameDir, t]);

  const handleQualityChange = useCallback((next: PhotoExportQuality) => {
    setQuality(next);
    savePhotoAlbumPref('quality', next);
  }, []);

  const handleToggleIncremental = useCallback(() => {
    setIncremental((prev) => {
      const next = !prev;
      savePhotoAlbumPref('incremental', next);
      return next;
    });
  }, []);

  const handleToggleUidSubfolder = useCallback(() => {
    setCreateUidSubfolder((prev) => {
      const next = !prev;
      savePhotoAlbumPref('createUidSubfolder', next);
      return next;
    });
  }, []);

  const executeExport = useCallback(
    async (entriesToExport: readonly PhotoAlbumEntry[]) => {
      if (!activeAccount || entriesToExport.length === 0 || exporting) return;
      let targetDir = exportDir.trim();
      if (!targetDir) {
        targetDir = await getDefaultExportDir();
        if (targetDir) {
          setExportDir(targetDir);
          savePhotoAlbumPref('exportDir', targetDir);
        }
      }
      if (!targetDir) {
        const picked = await pickAlbumDirectory(t('photoAlbum.pickExportDirTitle'));
        if (!picked) return;
        targetDir = picked;
        setExportDir(picked);
        savePhotoAlbumPref('exportDir', picked);
      }

      const guardPaths = { phDataDir, uidDir: activeAccount.uidDir, sourceDir: gameDir };
      if (isForbiddenExportTarget(targetDir, guardPaths)) {
        toast.error(t('photoAlbum.errorExportInsideGameDir'));
        return;
      }

      const controller = new AbortController();
      exportAbortRef.current = controller;
      setExporting(true);
      setLastExportResult(null);
      setExportProgress({ done: 0, total: entriesToExport.length, currentName: '' });

      try {
        const result = await exportLocalPhotos({
          uid: activeAccount.uid,
          uidDir: activeAccount.uidDir,
          phDataDir,
          sourceDir: gameDir,
          entries: entriesToExport,
          outputDir: targetDir,
          quality,
          incremental,
          createUidSubfolder,
          signal: controller.signal,
          onProgress: (done, total, currentName) => setExportProgress({ done, total, currentName }),
        });
        setLastExportResult(result);
        if (result.cancelled) {
          toast.info(t('photoAlbum.exportCancelledToast', { exported: result.exported, skipped: result.skipped }));
        } else if (result.failed > 0) {
          toast.warning(
            t('photoAlbum.exportPartialToast', {
              exported: result.exported,
              skipped: result.skipped,
              failed: result.failed,
            }),
          );
        } else if (result.exported === 0 && result.skipped > 0) {
          toast.info(t('photoAlbum.exportAllSkippedToast', { skipped: result.skipped }));
        } else {
          toast.success(t('photoAlbum.exportSuccessToast', { exported: result.exported, skipped: result.skipped }));
        }
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        if (code === 'PHOTO_ALBUM_EXPORT_INSIDE_GAME_DIR') {
          toast.error(t('photoAlbum.errorExportInsideGameDir'));
        } else {
          toast.error(t('photoAlbum.exportFailedToast', { error: code }));
        }
      } finally {
        exportAbortRef.current = null;
        setExporting(false);
        setExportProgress(null);
      }
    },
    [
      activeAccount,
      exporting,
      exportDir,
      phDataDir,
      gameDir,
      quality,
      incremental,
      createUidSubfolder,
      t,
    ],
  );

  const cancelExport = useCallback(() => exportAbortRef.current?.abort(), []);

  const selectedEntries = useMemo(
    () => visibleEntries.filter((entry) => selectedIds.has(entry.id)),
    [visibleEntries, selectedIds],
  );
  const exportTargets = selectedEntries.length > 0 ? selectedEntries : visibleEntries;

  return {
    tauriRuntime,
    gameDir,
    displayGameDir,
    exportDir,
    quality,
    incremental,
    createUidSubfolder,
    sortOrder,
    setSortOrder,
    dateFilter,
    setDateFilter,
    revealUid,
    setRevealUid,
    scanning,
    detecting,
    scanError,
    accounts,
    activeAccount,
    sortedEntries,
    dateBuckets,
    visibleEntries,
    selectedIds,
    selectedEntries,
    exportTargets,
    thumbMap,
    thumbFailedMap,
    exporting,
    exportProgress,
    lastExportResult,
    setLastExportResult,
    previewEntry,
    previewIndex,
    previewQuality,
    setPreviewQuality,
    previewBlob,
    previewLoading,
    runScan,
    handleEnsureThumb,
    handleSelectAccount,
    handleToggleSelect,
    handleSelectAllVisible,
    handleInvertSelection,
    handleClearSelection,
    handlePickGameDir,
    handleAutoDetectGameDir,
    handlePickExportDir,
    handleQualityChange,
    handleToggleIncremental,
    handleToggleUidSubfolder,
    executeExport,
    cancelExport,
    openPreview,
    closePreview,
    stepPreview,
  };
}
