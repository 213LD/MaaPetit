/**
 * Tauri desktop service for read-only scanning, in-memory thumbnail/preview decoding,
 * and atomic batch export of Petit Planet's local album (`PhData/<UID>`).
 *
 * Security & safety invariant:
 * - Game directory (`PetitPlanet Game` / `PhData`) is NEVER written to, renamed, or deleted.
 * - `exportLocalPhotos` enforces a code-level guard rejecting any target inside the game directory.
 * - Export only writes to the user-selected destination directory via `.tmp` + atomic rename.
 */

import { isTauri, getDataPath, openDirectory } from '@/utils/paths';
import {
  buildExportFileName,
  cleanDirPath,
  decodePhotoBytes,
  groupPhDataEntries,
  isAlbumPhotoFileName,
  isForbiddenExportTarget,
  parseLauncherGameInstallDir,
  pickExportSourceFile,
  resolvePhDataCandidates,
  type PhDataCandidate,
  type PhotoAlbumEntry,
  type PhotoExportQuality,
} from '@/utils/photoAlbum';

const STORAGE_GAME_DIR_KEY = 'maapetit.photoAlbum.gameDir';
const STORAGE_EXPORT_DIR_KEY = 'maapetit.photoAlbum.exportDir';
const STORAGE_QUALITY_KEY = 'maapetit.photoAlbum.quality';
const STORAGE_INCREMENTAL_KEY = 'maapetit.photoAlbum.incremental';
const STORAGE_UID_SUBFOLDER_KEY = 'maapetit.photoAlbum.uidSubfolder';

export interface PhotoAlbumAccount {
  uid: string;
  uidDir: string;
  entries: PhotoAlbumEntry[];
  photoCount: number;
  latestTimestampMs: number | null;
  earliestTimestampMs: number | null;
}

export interface PhotoAlbumScanResult {
  /** Resolved `PhData` directory path. */
  phDataDir: string;
  /** User-facing game root or selected directory path. */
  sourceDir: string;
  accounts: PhotoAlbumAccount[];
}

export interface PhotoAlbumExportOptions {
  uid: string;
  uidDir: string;
  phDataDir: string;
  sourceDir?: string;
  entries: readonly PhotoAlbumEntry[];
  outputDir: string;
  quality: PhotoExportQuality;
  incremental: boolean;
  createUidSubfolder: boolean;
  onProgress?: (done: number, total: number, currentFileName: string) => void;
  signal?: AbortSignal;
}

export interface PhotoAlbumExportError {
  photoId: string;
  reason: string;
}

export interface PhotoAlbumExportResult {
  exported: number;
  skipped: number;
  failed: number;
  cancelled: boolean;
  totalBytes: number;
  targetDir: string;
  errors: PhotoAlbumExportError[];
}

export interface DecodedPreviewBlob {
  url: string;
  ext: '.png' | '.jpg' | '.webp';
  byteLength: number;
}

export interface PhDataProbeFs {
  exists: (path: string) => Promise<boolean>;
  readDir: (path: string) => Promise<Array<{ name: string; isDirectory: boolean; isFile: boolean }>>;
}

function joinNative(base: string, ...parts: string[]): string {
  const head = base.replace(/[\\/]+$/, '');
  const sep = head.includes('\\') && !head.includes('/') ? '\\' : '/';
  const cleaned = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean);
  return [head, ...cleaned].filter(Boolean).join(sep);
}

/**
 * Shared PhData directory validator used by BOTH `autoDetectGameDir` and `scanLocalPhotoAlbum`.
 *
 * Prevents false positives on arbitrary existing folders:
 * - Named `PhData` paths (`.../PhData`) are accepted when readable (even if empty before first photo),
 *   preferring candidates that already contain numeric `<UID>` subdirectories.
 * - Direct fallback paths (renamed folders) are accepted ONLY when they contain a numeric `<UID>`
 *   subdirectory that actually holds `.cache`/`.up`/`.tn` album files.
 */
export async function findValidPhDataCandidate(
  inputDir: string,
  fsOps: PhDataProbeFs,
  options: { includeDirectFallback?: boolean } = {},
): Promise<PhDataCandidate | null> {
  const candidates = resolvePhDataCandidates(inputDir, {
    includeDirectFallback: options.includeDirectFallback,
  });

  let emptyNamedPhData: PhDataCandidate | null = null;

  for (const cand of candidates) {
    if (!(await fsOps.exists(cand.phDataDir).catch(() => false))) {
      continue;
    }

    if (cand.fixedUid) {
      const uidDir = joinNative(cand.phDataDir, cand.fixedUid);
      const uidEntries = await fsOps.readDir(uidDir).catch(() => null);
      if (uidEntries !== null) {
        return cand;
      }
      continue;
    }

    const children = await fsOps.readDir(cand.phDataDir).catch(() => null);
    if (children === null) continue;

    const uidDirs = children.filter((c) => c.isDirectory && /^\d+$/.test(c.name));
    if (cand.isDirectFallback) {
      // Never accept an arbitrary existing folder unless a numeric child actually contains album files.
      for (const uidItem of uidDirs) {
        const subFiles = await fsOps.readDir(joinNative(cand.phDataDir, uidItem.name)).catch(() => []);
        if (subFiles.some((f) => f.isFile && isAlbumPhotoFileName(f.name))) {
          return cand;
        }
      }
      continue;
    }

    if (uidDirs.length > 0) {
      return cand;
    }
    if (!emptyNamedPhData && /[\\/]phdata$/i.test(cand.phDataDir)) {
      emptyNamedPhData = cand;
    }
  }

  return emptyNamedPhData;
}

export function loadSavedPhotoAlbumPrefs(): {
  gameDir: string;
  exportDir: string;
  quality: PhotoExportQuality;
  incremental: boolean;
  createUidSubfolder: boolean;
} {
  try {
    const qualityRaw = localStorage.getItem(STORAGE_QUALITY_KEY);
    return {
      gameDir: localStorage.getItem(STORAGE_GAME_DIR_KEY) || '',
      exportDir: localStorage.getItem(STORAGE_EXPORT_DIR_KEY) || '',
      quality: qualityRaw === 'compressed' ? 'compressed' : 'original',
      incremental: localStorage.getItem(STORAGE_INCREMENTAL_KEY) !== 'false',
      createUidSubfolder: localStorage.getItem(STORAGE_UID_SUBFOLDER_KEY) === 'true',
    };
  } catch {
    return {
      gameDir: '',
      exportDir: '',
      quality: 'original',
      incremental: true,
      createUidSubfolder: false,
    };
  }
}

export function savePhotoAlbumPref(
  key: 'gameDir' | 'exportDir' | 'quality' | 'incremental' | 'createUidSubfolder',
  value: string | boolean,
): void {
  try {
    const map = {
      gameDir: STORAGE_GAME_DIR_KEY,
      exportDir: STORAGE_EXPORT_DIR_KEY,
      quality: STORAGE_QUALITY_KEY,
      incremental: STORAGE_INCREMENTAL_KEY,
      createUidSubfolder: STORAGE_UID_SUBFOLDER_KEY,
    } as const;
    localStorage.setItem(map[key], String(value));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

/**
 * Default export directory (`<Pictures>/MaaPetit_Photos`, falling back to `<AppData>/exports/photos`).
 */
export async function getDefaultExportDir(): Promise<string> {
  if (!isTauri()) return '';
  try {
    const { pictureDir } = await import('@tauri-apps/api/path');
    const pic = await pictureDir();
    if (pic) {
      return joinNative(pic, 'MaaPetit_Photos');
    }
  } catch {
    // Fallback below.
  }
  const dataPath = await getDataPath();
  return joinNative(dataPath, 'exports', 'photos');
}

/**
 * Best-effort read-only auto-detection of `PetitPlanet Game` directory on Windows.
 * Uses the exact same PhData validity check as `scanLocalPhotoAlbum` (without loose direct fallback),
 * so an invalid previously-selected or launcher-only folder never short-circuits detection.
 */
export async function autoDetectGameDir(hintPaths: readonly string[] = []): Promise<string | null> {
  if (!isTauri()) return null;
  const { exists, readDir, readTextFile } = await import('@tauri-apps/plugin-fs');

  const probes: string[] = [];
  const pushProbe = (dir: string | null | undefined) => {
    const clean = cleanDirPath(dir || '');
    if (clean && !probes.some((p) => p.toLowerCase() === clean.toLowerCase())) {
      probes.push(clean);
    }
  };

  // 1. User-provided hints (saved dir, StartGame launcher/exe path, connectedProgramPath)
  for (const hint of hintPaths) {
    const clean = cleanDirPath(hint);
    if (!clean) continue;
    if (/\.exe$/i.test(clean)) {
      const parent = clean.replace(/[\\/][^\\/]+$/, '');
      pushProbe(parent);
      pushProbe(joinNative(parent, 'games', 'PetitPlanet Game'));
    } else {
      pushProbe(clean);
    }
  }

  // 2. Launcher config.ini in %LOCALAPPDATA%
  try {
    const { localDataDir } = await import('@tauri-apps/api/path');
    const localData = await localDataDir();
    if (localData) {
      for (const rel of [
        ['PetitPlanet Launcher', 'config.ini'],
        ['miHoYo', 'HYP', 'config.ini'],
      ]) {
        const cfgPath = joinNative(localData, ...rel);
        if (await exists(cfgPath).catch(() => false)) {
          const content = await readTextFile(cfgPath).catch(() => '');
          const parsed = parseLauncherGameInstallDir(content);
          if (parsed) pushProbe(parsed);
        }
      }
    }
  } catch {
    // Non-fatal.
  }

  // 3. Common install roots across drive letters C..G
  for (const drive of ['C:', 'D:', 'E:', 'F:', 'G:']) {
    pushProbe(`${drive}\\miHoYo Launcher\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\HoYoPlay\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\Program Files\\HoYoPlay\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\Program Files\\miHoYo Launcher\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\PetitPlanet Game`);
  }

  const fsOps: PhDataProbeFs = { exists, readDir };
  for (const probe of probes) {
    const valid = await findValidPhDataCandidate(probe, fsOps, { includeDirectFallback: false });
    if (valid) {
      return probe;
    }
  }

  return null;
}

/** Open a native folder picker dialog (Tauri desktop only). */
export async function pickAlbumDirectory(
  title: string,
  defaultPath?: string,
): Promise<string | null> {
  if (!isTauri()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: true,
    multiple: false,
    title,
    defaultPath: cleanDirPath(defaultPath || '') || undefined,
  });
  if (typeof selected === 'string' && selected.trim()) {
    return cleanDirPath(selected);
  }
  return null;
}

/**
 * Scan `PetitPlanet_Data/Persistent/PhData` (strictly read-only) and return discovered accounts & photos.
 */
export async function scanLocalPhotoAlbum(
  inputDir: string,
  sortOrder: 'newest' | 'oldest' = 'newest',
): Promise<PhotoAlbumScanResult> {
  if (!isTauri()) {
    throw new Error('PHOTO_ALBUM_DESKTOP_ONLY');
  }
  const clean = cleanDirPath(inputDir);
  if (!clean) {
    throw new Error('PHOTO_ALBUM_DIR_EMPTY');
  }

  const { exists, readDir } = await import('@tauri-apps/plugin-fs');
  const matched = await findValidPhDataCandidate(clean, { exists, readDir }, { includeDirectFallback: true });
  if (!matched) {
    throw new Error('PHOTO_ALBUM_PHDATA_NOT_FOUND');
  }

  const uidNames: string[] = [];
  if (matched.fixedUid) {
    uidNames.push(matched.fixedUid);
  } else {
    const dirEntries = await readDir(matched.phDataDir);
    for (const item of dirEntries) {
      if (item.isDirectory && /^\d+$/.test(item.name)) {
        uidNames.push(item.name);
      }
    }
    uidNames.sort();
  }

  const accounts: PhotoAlbumAccount[] = [];
  for (const uid of uidNames) {
    const uidDir = joinNative(matched.phDataDir, uid);
    const rawFiles = await readDir(uidDir).catch(() => []);
    const fileNames = rawFiles.filter((f) => f.isFile).map((f) => f.name);
    const entries = groupPhDataEntries(fileNames, sortOrder);
    let latestTimestampMs: number | null = null;
    let earliestTimestampMs: number | null = null;
    for (const entry of entries) {
      if (entry.timestampMs !== null) {
        if (latestTimestampMs === null || entry.timestampMs > latestTimestampMs) {
          latestTimestampMs = entry.timestampMs;
        }
        if (earliestTimestampMs === null || entry.timestampMs < earliestTimestampMs) {
          earliestTimestampMs = entry.timestampMs;
        }
      }
    }
    accounts.push({
      uid,
      uidDir,
      entries,
      photoCount: entries.length,
      latestTimestampMs,
      earliestTimestampMs,
    });
  }

  // Put accounts with the latest photo (or most photos) first.
  accounts.sort(
    (a, b) => (b.latestTimestampMs ?? 0) - (a.latestTimestampMs ?? 0) || b.photoCount - a.photoCount,
  );

  return {
    phDataDir: matched.phDataDir,
    sourceDir: clean,
    accounts,
  };
}

/**
 * Read and decrypt a single photo file in memory into an Object URL (zero extra buffer copy;
 * caller must revoke when done).
 */
export async function loadPhotoPreviewUrl(
  uidDir: string,
  fileName: string,
  uid: string,
): Promise<DecodedPreviewBlob | null> {
  if (!isTauri()) return null;
  const { readFile } = await import('@tauri-apps/plugin-fs');
  const fullPath = joinNative(uidDir, fileName);
  const raw = await readFile(fullPath);
  const decoded = decodePhotoBytes(raw, uid);
  if (!decoded) return null;

  const blob = new Blob([decoded.bytes], { type: decoded.mime });
  const url = URL.createObjectURL(blob);
  return {
    url,
    ext: decoded.ext,
    byteLength: decoded.bytes.byteLength,
  };
}

/**
 * Batch export selected local album photos into `outputDir` using atomic `.tmp` + rename writes.
 * Never writes or alters anything inside the game directory or `PhData`.
 */
export async function exportLocalPhotos(
  options: PhotoAlbumExportOptions,
): Promise<PhotoAlbumExportResult> {
  if (!isTauri()) {
    throw new Error('PHOTO_ALBUM_DESKTOP_ONLY');
  }

  const baseOut = cleanDirPath(options.outputDir);
  if (!baseOut) {
    throw new Error('PHOTO_ALBUM_EXPORT_DIR_EMPTY');
  }

  const targetDir = options.createUidSubfolder ? joinNative(baseOut, options.uid) : baseOut;
  const guardPaths = {
    phDataDir: options.phDataDir,
    uidDir: options.uidDir,
    sourceDir: options.sourceDir,
  };
  if (
    isForbiddenExportTarget(baseOut, guardPaths) ||
    isForbiddenExportTarget(targetDir, guardPaths)
  ) {
    throw new Error('PHOTO_ALBUM_EXPORT_INSIDE_GAME_DIR');
  }

  const { mkdir, readDir, readFile, remove, rename, writeFile } = await import(
    '@tauri-apps/plugin-fs'
  );
  await mkdir(targetDir, { recursive: true });

  const existingNames = new Set<string>();
  if (options.incremental) {
    const existing = await readDir(targetDir).catch(() => []);
    for (const item of existing) {
      if (item.isFile) {
        existingNames.add(item.name.toLowerCase());
      }
    }
  }

  let exported = 0;
  let skipped = 0;
  let failed = 0;
  let totalBytes = 0;
  let cancelled = false;
  const errors: PhotoAlbumExportError[] = [];
  const total = options.entries.length;

  for (let index = 0; index < total; index += 1) {
    if (options.signal?.aborted) {
      cancelled = true;
      break;
    }

    const entry = options.entries[index];
    const sourceFile = pickExportSourceFile(entry, options.quality);
    if (!sourceFile) {
      failed += 1;
      errors.push({ photoId: entry.id, reason: 'missing_source' });
      options.onProgress?.(index + 1, total, entry.id);
      continue;
    }

    try {
      if (options.incremental) {
        const expectedExt = sourceFile.toLowerCase().endsWith('.cache') ? '.png' : '.jpg';
        const predictedName = buildExportFileName(entry, expectedExt);
        if (existingNames.has(predictedName.toLowerCase())) {
          skipped += 1;
          options.onProgress?.(index + 1, total, predictedName);
          continue;
        }
      }

      const raw = await readFile(joinNative(options.uidDir, sourceFile));
      const decoded = decodePhotoBytes(raw, options.uid);
      if (!decoded) {
        failed += 1;
        errors.push({ photoId: entry.id, reason: 'invalid_image_header' });
        options.onProgress?.(index + 1, total, sourceFile);
        continue;
      }

      const fileName = buildExportFileName(entry, decoded.ext);
      if (options.incremental && existingNames.has(fileName.toLowerCase())) {
        skipped += 1;
        options.onProgress?.(index + 1, total, fileName);
        continue;
      }

      const finalPath = joinNative(targetDir, fileName);
      const tmpPath = joinNative(targetDir, `.${fileName}.maapetit.tmp`);
      try {
        await writeFile(tmpPath, decoded.bytes);
        await rename(tmpPath, finalPath);
      } catch (writeErr) {
        await remove(tmpPath).catch(() => {});
        throw writeErr;
      }

      existingNames.add(fileName.toLowerCase());
      exported += 1;
      totalBytes += decoded.bytes.byteLength;
      options.onProgress?.(index + 1, total, fileName);
    } catch (err) {
      failed += 1;
      errors.push({
        photoId: entry.id,
        reason: err instanceof Error ? err.message : String(err),
      });
      options.onProgress?.(index + 1, total, sourceFile);
    }
  }

  return {
    exported,
    skipped,
    failed,
    cancelled,
    totalBytes,
    targetDir,
    errors,
  };
}

/** Open an existing directory in the OS file explorer (creating it first if requested). */
export async function openExportDirectory(dirPath: string, ensureExists = false): Promise<void> {
  if (!isTauri()) return;
  const clean = cleanDirPath(dirPath);
  if (!clean) return;
  if (ensureExists) {
    const { mkdir } = await import('@tauri-apps/plugin-fs');
    await mkdir(clean, { recursive: true });
  }
  await openDirectory(clean);
}
