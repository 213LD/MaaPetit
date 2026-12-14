import { useCallback, useEffect, useRef, useState } from 'react';
import {
  pickPreviewSourceFile,
  pickThumbSourceFile,
  type PhotoAlbumEntry,
} from '@/utils/photoAlbum';
import {
  loadPhotoPreviewUrl,
  type DecodedPreviewBlob,
  type PhotoAlbumAccount,
} from '@/services/photoAlbumService';

interface ThumbQueueJob {
  gen: number;
  cacheKey: string;
  uid: string;
  uidDir: string;
  fileName: string;
}

const MAX_THUMB_CONCURRENCY = 5;

/**
 * Manages bounded-concurrency in-memory thumbnail decoding (`.tn`) and on-demand lightbox preview
 * decoding (`.up` / `.cache`) with automatic `URL.revokeObjectURL` cleanup.
 */
export function usePhotoThumbCache(options: {
  open: boolean;
  activeAccount: PhotoAlbumAccount | null;
  previewEntry: PhotoAlbumEntry | null;
  previewQuality: 'preview' | 'original';
}) {
  const { open, activeAccount, previewEntry, previewQuality } = options;

  const [thumbMap, setThumbMap] = useState<Record<string, string>>({});
  const [thumbFailedMap, setThumbFailedMap] = useState<Record<string, boolean>>({});
  const thumbUrlsRef = useRef<Map<string, string>>(new Map());
  const thumbQueuedKeysRef = useRef<Set<string>>(new Set());
  const thumbQueueRef = useRef<ThumbQueueJob[]>([]);
  const thumbActiveCountRef = useRef(0);
  const thumbGenRef = useRef(0);

  const [previewBlob, setPreviewBlob] = useState<DecodedPreviewBlob | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewUrlRef = useRef<string | null>(null);

  const revokeAllThumbs = useCallback(() => {
    thumbGenRef.current += 1;
    thumbQueueRef.current.length = 0;
    thumbQueuedKeysRef.current.clear();
    for (const url of thumbUrlsRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    thumbUrlsRef.current.clear();
    setThumbMap({});
    setThumbFailedMap({});
  }, []);

  const revokePreviewUrl = useCallback(() => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewBlob(null);
  }, []);

  useEffect(() => {
    return () => {
      revokeAllThumbs();
      revokePreviewUrl();
    };
  }, [revokeAllThumbs, revokePreviewUrl]);

  const pumpThumbQueue = useCallback(() => {
    while (
      thumbActiveCountRef.current < MAX_THUMB_CONCURRENCY &&
      thumbQueueRef.current.length > 0
    ) {
      const job = thumbQueueRef.current.shift()!;
      if (job.gen !== thumbGenRef.current) {
        thumbQueuedKeysRef.current.delete(job.cacheKey);
        continue;
      }
      thumbActiveCountRef.current += 1;
      void loadPhotoPreviewUrl(job.uidDir, job.fileName, job.uid)
        .then((decoded) => {
          if (job.gen !== thumbGenRef.current) {
            if (decoded) URL.revokeObjectURL(decoded.url);
            return;
          }
          if (decoded) {
            thumbUrlsRef.current.set(job.cacheKey, decoded.url);
            setThumbMap((prev) => ({ ...prev, [job.cacheKey]: decoded.url }));
          } else {
            setThumbFailedMap((prev) => ({ ...prev, [job.cacheKey]: true }));
          }
        })
        .catch(() => {
          if (job.gen === thumbGenRef.current) {
            setThumbFailedMap((prev) => ({ ...prev, [job.cacheKey]: true }));
          }
        })
        .finally(() => {
          thumbQueuedKeysRef.current.delete(job.cacheKey);
          thumbActiveCountRef.current -= 1;
          pumpThumbQueue();
        });
    }
  }, []);

  const ensureThumb = useCallback(
    (entry: PhotoAlbumEntry) => {
      if (!activeAccount) return;
      const cacheKey = `${activeAccount.uid}:${entry.id}`;
      if (thumbUrlsRef.current.has(cacheKey) || thumbQueuedKeysRef.current.has(cacheKey)) return;
      const fileName = pickThumbSourceFile(entry);
      if (!fileName) {
        setThumbFailedMap((prev) => ({ ...prev, [cacheKey]: true }));
        return;
      }
      thumbQueuedKeysRef.current.add(cacheKey);
      thumbQueueRef.current.push({
        gen: thumbGenRef.current,
        cacheKey,
        uid: activeAccount.uid,
        uidDir: activeAccount.uidDir,
        fileName,
      });
      pumpThumbQueue();
    },
    [activeAccount, pumpThumbQueue],
  );

  // Decode lightbox preview on demand and release immediately when closed or navigated away.
  useEffect(() => {
    if (!open || !previewEntry || !activeAccount) {
      revokePreviewUrl();
      setPreviewLoading(false);
      return;
    }
    const fileName =
      previewQuality === 'original'
        ? (previewEntry.cacheFile ?? pickPreviewSourceFile(previewEntry))
        : pickPreviewSourceFile(previewEntry);
    if (!fileName) {
      revokePreviewUrl();
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    void loadPhotoPreviewUrl(activeAccount.uidDir, fileName, activeAccount.uid)
      .then((decoded) => {
        if (cancelled) {
          if (decoded) URL.revokeObjectURL(decoded.url);
          return;
        }
        revokePreviewUrl();
        if (decoded) {
          previewUrlRef.current = decoded.url;
          setPreviewBlob(decoded);
        }
      })
      .catch(() => {
        if (!cancelled) revokePreviewUrl();
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, previewEntry, previewQuality, activeAccount, revokePreviewUrl]);

  return {
    thumbMap,
    thumbFailedMap,
    previewBlob,
    previewLoading,
    ensureThumb,
    revokeAllThumbs,
    revokePreviewUrl,
  };
}
