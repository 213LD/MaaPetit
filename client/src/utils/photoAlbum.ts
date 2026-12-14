/**
 * Pure utilities for read-only decoding & organizing of Petit Planet's local album (`PhData/<UID>`).
 *
 * Strictly read-only design: this module only decodes encrypted `.cache` / `.up` / `.tn` photo bytes,
 * validates export path boundaries, and derives readable export names; it never writes into game dirs.
 */

export type PhotoExportQuality = 'original' | 'compressed';

export interface DecodedImageFormat {
  ext: '.png' | '.jpg' | '.webp';
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
}

export interface DecodedPhotoResult extends DecodedImageFormat {
  bytes: Uint8Array<ArrayBuffer>;
  wasEncrypted: boolean;
}

export interface PhotoAlbumEntry {
  /** Filename stem without extension (typically a 13-digit ms Unix timestamp). */
  id: string;
  /** Parsed capture time in ms since Unix epoch, or null when stem is non-timestamp. */
  timestampMs: number | null;
  /** Original lossless `.cache` filename if present. */
  cacheFile: string | null;
  /** High-res compressed `.up` filename if present. */
  upFile: string | null;
  /** List thumbnail `.tn` filename if present. */
  tnFile: string | null;
}

export interface PhDataCandidate {
  phDataDir: string;
  fixedUid?: string;
  /** True when this candidate is the raw fallback directory itself (not under a named PhData path). */
  isDirectFallback?: boolean;
}

export interface ResolvePhDataOptions {
  /** Include the input path itself as a last-resort fallback candidate (for renamed PhData copies). */
  includeDirectFallback?: boolean;
}

export interface ForbiddenExportGuardPaths {
  phDataDir?: string | null;
  uidDir?: string | null;
  sourceDir?: string | null;
}

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ALBUM_EXT_RE = /\.(?:cache|up|tn)$/i;

/**
 * Derive the 4-byte little-endian cyclic XOR key from a numeric player UID.
 * Uses BigInt masking to match Unity C#'s `BitConverter.GetBytes((uint)uid)` without float precision loss.
 */
export function makePhotoXorKey(uid: string | number): Uint8Array {
  const text = String(uid).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid numeric UID: "${text}"`);
  }
  const u32 = Number(BigInt(text) & 0xffffffffn);
  return new Uint8Array([
    u32 & 0xff,
    (u32 >>> 8) & 0xff,
    (u32 >>> 16) & 0xff,
    (u32 >>> 24) & 0xff,
  ]);
}

/**
 * Apply 4-byte cyclic XOR to a byte buffer and return a fresh ArrayBuffer-backed Uint8Array.
 */
export function xorPhotoBytes(raw: Uint8Array, key: Uint8Array): Uint8Array<ArrayBuffer> {
  if (key.length !== 4) {
    throw new Error(`Expected 4-byte XOR key, got ${key.length}`);
  }
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  const k0 = key[0];
  const k1 = key[1];
  const k2 = key[2];
  const k3 = key[3];
  const len = raw.length;
  let i = 0;
  const aligned = len & ~3;
  for (; i < aligned; i += 4) {
    out[i] = raw[i] ^ k0;
    out[i + 1] = raw[i + 1] ^ k1;
    out[i + 2] = raw[i + 2] ^ k2;
    out[i + 3] = raw[i + 3] ^ k3;
  }
  for (; i < len; i += 1) {
    out[i] = raw[i] ^ key[i & 3];
  }
  return out;
}

/**
 * Detect standard image format from leading magic bytes.
 */
export function detectImageFormat(bytes: Uint8Array): DecodedImageFormat | null {
  if (bytes.length >= 8) {
    let isPng = true;
    for (let i = 0; i < 8; i += 1) {
      if (bytes[i] !== PNG_MAGIC[i]) {
        isPng = false;
        break;
      }
    }
    if (isPng) {
      return { ext: '.png', mime: 'image/png' };
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

/** Return an ArrayBuffer-backed Uint8Array without copying when already ArrayBuffer-backed. */
function ensureArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

/**
 * Decode a local album file (`.cache` / `.up` / `.tn`) using UID 4-byte LE XOR,
 * falling back to zero-copy passthrough if the file is already a plaintext image.
 * Returns null if neither plaintext nor XOR-decrypted bytes start with a known image header.
 */
export function decodePhotoBytes(raw: Uint8Array, uid: string | number): DecodedPhotoResult | null {
  if (raw.length < 12) return null;

  const plainFmt = detectImageFormat(raw);
  if (plainFmt) {
    return { bytes: ensureArrayBufferView(raw), ...plainFmt, wasEncrypted: false };
  }

  const key = makePhotoXorKey(uid);
  const head = xorPhotoBytes(raw.subarray(0, 12), key);
  const decFmt = detectImageFormat(head);
  if (!decFmt) return null;

  return {
    bytes: xorPhotoBytes(raw, key),
    ...decFmt,
    wasEncrypted: true,
  };
}

/** Check whether a filename is one of the local album file types (`.cache` / `.up` / `.tn`). */
export function isAlbumPhotoFileName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && ALBUM_EXT_RE.test(name.slice(dot));
}

/**
 * Parse a 13-digit millisecond Unix timestamp stem (e.g. `1796357089579`).
 * Accepts plausible calendar years (2020..2100) so arbitrary hash IDs don't misparse as dates.
 */
export function parsePhotoTimestampMs(stem: string): number | null {
  if (!/^\d{13}$/.test(stem)) return null;
  const ms = Number(stem);
  if (!Number.isSafeInteger(ms)) return null;
  // 2020-01-01T00:00:00Z .. 2100-01-01T00:00:00Z
  if (ms < 1577836800000 || ms > 4102444800000) return null;
  return ms;
}

/**
 * Group `.cache`, `.up`, and `.tn` filenames under a single `<UID>` directory into photo entries.
 * Unrelated files are ignored. Returns newest-first ordering by default.
 */
export function groupPhDataEntries(
  fileNames: readonly string[],
  sortOrder: 'newest' | 'oldest' = 'newest',
): PhotoAlbumEntry[] {
  const byStem = new Map<string, PhotoAlbumEntry>();

  for (const name of fileNames) {
    const dot = name.lastIndexOf('.');
    if (dot <= 0) continue;
    const stem = name.slice(0, dot);
    const ext = name.slice(dot).toLowerCase();
    if (ext !== '.cache' && ext !== '.up' && ext !== '.tn') continue;

    let entry = byStem.get(stem);
    if (!entry) {
      entry = {
        id: stem,
        timestampMs: parsePhotoTimestampMs(stem),
        cacheFile: null,
        upFile: null,
        tnFile: null,
      };
      byStem.set(stem, entry);
    }
    if (ext === '.cache') entry.cacheFile = name;
    else if (ext === '.up') entry.upFile = name;
    else if (ext === '.tn') entry.tnFile = name;
  }

  const list = Array.from(byStem.values());
  const dir = sortOrder === 'newest' ? -1 : 1;
  list.sort((a, b) => {
    const ta = a.timestampMs;
    const tb = b.timestampMs;
    if (ta !== null && tb !== null && ta !== tb) {
      return (ta - tb) * dir;
    }
    if (ta !== null && tb === null) return -1;
    if (ta === null && tb !== null) return 1;
    return a.id.localeCompare(b.id) * dir;
  });
  return list;
}

/** Pick the best source file for a given export quality with graceful fallback. */
export function pickExportSourceFile(
  entry: PhotoAlbumEntry,
  quality: PhotoExportQuality,
): string | null {
  if (quality === 'compressed') {
    return entry.upFile ?? entry.cacheFile ?? entry.tnFile;
  }
  return entry.cacheFile ?? entry.upFile ?? entry.tnFile;
}

/** Pick the fastest thumbnail file for the gallery grid. */
export function pickThumbSourceFile(entry: PhotoAlbumEntry): string | null {
  return entry.tnFile ?? entry.upFile ?? entry.cacheFile;
}

/** Pick the crispest preview file for the lightbox modal (prefers `.up` ~300KB for fast open). */
export function pickPreviewSourceFile(entry: PhotoAlbumEntry): string | null {
  return entry.upFile ?? entry.cacheFile ?? entry.tnFile;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

/** Format a capture timestamp for display (`YYYY-MM-DD HH:mm:ss`). */
export function formatPhotoDateTime(timestampMs: number | null): string {
  if (timestampMs === null) return '';
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Format a short date group label (`YYYY-MM-DD`). */
export function formatPhotoDateOnly(timestampMs: number | null): string {
  if (timestampMs === null) return '';
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Build a clean, sortable export filename (e.g. `20261204_120449_579.png`). */
export function buildExportFileName(entry: PhotoAlbumEntry, ext: string): string {
  const safeExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  if (entry.timestampMs !== null) {
    const d = new Date(entry.timestampMs);
    if (!Number.isNaN(d.getTime())) {
      const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}_${pad3(d.getMilliseconds())}`;
      return `${stamp}${safeExt}`;
    }
  }
  const safeStem = entry.id.replace(/[^A-Za-z0-9_-]/g, '_') || 'photo';
  return `${safeStem}${safeExt}`;
}

/** Mask middle digits of a UID for screenshot/stream privacy (`102***275`). */
export function maskUid(uid: string): string {
  const text = uid.trim();
  if (text.length <= 4) return text;
  if (text.length <= 6) return `${text.slice(0, 2)}***${text.slice(-1)}`;
  return `${text.slice(0, 3)}***${text.slice(-3)}`;
}

/**
 * Mask numeric UID path segments (e.g. `...\PhData\100123456` -> `...\PhData\100***456`)
 * so path labels/tooltips never leak raw UIDs when UID masking is enabled.
 */
export function maskUidInPath(inputPath: string, knownUids: readonly string[] = []): string {
  if (!inputPath) return '';
  const knownSet = new Set(knownUids.map((u) => u.trim()).filter((u) => /^\d+$/.test(u)));
  const tokens = inputPath.split(/([\\/]+)/);
  let prevDir = '';

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || /^[\\/]+$/.test(token)) continue;
    const isAfterPhData = prevDir.toLowerCase() === 'phdata' && /^\d{5,}$/.test(token);
    const isKnownUid = knownSet.has(token);
    if (isAfterPhData || isKnownUid) {
      tokens[i] = maskUid(token);
    }
    prevDir = token;
  }

  return tokens.join('');
}

/** Format byte sizes cleanly (`23.3 KB`, `4.6 MB`). */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Normalize a directory path for cross-platform string operations. */
export function cleanDirPath(input: string): string {
  return input.trim().replace(/^["']+|["']+$/g, '').replace(/[\\/]+$/, '');
}

/**
 * Normalize a filesystem path into a canonical comparable key (resolving `.` and `..`,
 * unifying separators, and normalizing case for Windows drive/UNC paths).
 */
export function normalizePathForCompare(input: string): string {
  const cleaned = cleanDirPath(input).replace(/\\/g, '/');
  if (!cleaned) return '';

  const isUnc = cleaned.startsWith('//');
  const driveMatch = cleaned.match(/^([a-zA-Z]:)(?:\/(.*))?$/);
  const isPosixAbs = !isUnc && !driveMatch && cleaned.startsWith('/');
  const prefix = isUnc ? '//' : driveMatch ? `${driveMatch[1].toLowerCase()}/` : isPosixAbs ? '/' : '';
  const body = isUnc ? cleaned.slice(2) : driveMatch ? (driveMatch[2] ?? '') : isPosixAbs ? cleaned.slice(1) : cleaned;

  const stack: string[] = [];
  for (const seg of body.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!prefix) {
        stack.push('..');
      }
      continue;
    }
    stack.push(seg);
  }

  const caseInsensitive = Boolean(driveMatch) || isUnc || input.includes('\\');
  const joined = stack.join('/');
  const full = prefix ? (joined ? `${prefix}${joined}` : prefix.replace(/\/$/, '')) : joined;
  return caseInsensitive ? full.toLowerCase() : full;
}

/** Return true if `candidate` equals `ancestor` or lies strictly inside `ancestor`. */
export function isSameOrSubPath(candidate: string, ancestor: string): boolean {
  const cand = normalizePathForCompare(candidate);
  const anc = normalizePathForCompare(ancestor);
  if (!cand || !anc) return false;
  if (cand === anc) return true;
  const ancWithSlash = anc.endsWith('/') ? anc : `${anc}/`;
  return cand.startsWith(ancWithSlash);
}

/**
 * Derive the game root directory (`PetitPlanet Game`) or `PetitPlanet_Data` from a resolved `PhData` path
 * so export guards protect the entire game installation tree, not only `PhData` itself.
 */
export function deriveProtectedGameRoots(guards: ForbiddenExportGuardPaths): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | null | undefined) => {
    const clean = cleanDirPath(dir || '');
    if (!clean) return;
    const key = normalizePathForCompare(clean);
    if (key && !seen.has(key)) {
      seen.add(key);
      roots.push(clean);
    }
  };

  if (guards.phDataDir) {
    add(guards.phDataDir);
    const normalized = cleanDirPath(guards.phDataDir).replace(/\\/g, '/');
    const gameRootMatch = normalized.match(/^(.+?)\/petitplanet_data\/persistent\/phdata$/i);
    if (gameRootMatch?.[1]) {
      add(gameRootMatch[1]);
    } else {
      const dataMatch = normalized.match(/^(.+?)\/persistent\/phdata$/i);
      if (dataMatch?.[1]) {
        add(dataMatch[1]);
      }
    }
  }
  if (guards.uidDir) {
    add(guards.uidDir);
  }
  if (guards.sourceDir) {
    // Only guard sourceDir itself when it is at or below the game directory (not a broad drive root).
    const parts = cleanDirPath(guards.sourceDir).split(/[\\/]+/).filter(Boolean);
    if (parts.length >= 2) {
      add(guards.sourceDir);
    }
  }
  return roots;
}

/**
 * Enforce read-only safety invariant: reject exporting into the game directory,
 * `PetitPlanet_Data`, `Persistent`, `PhData`, `PhData/<UID>`, or any subfolder thereof.
 */
export function isForbiddenExportTarget(
  targetDir: string,
  guards: ForbiddenExportGuardPaths,
): boolean {
  const cleanTarget = cleanDirPath(targetDir);
  if (!cleanTarget) return false;
  const protectedRoots = deriveProtectedGameRoots(guards);
  return protectedRoots.some((root) => isSameOrSubPath(cleanTarget, root));
}

function joinSlashes(base: string, ...parts: string[]): string {
  const head = base.replace(/[\\/]+$/, '');
  const tail = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean);
  const sep = head.includes('\\') && !head.includes('/') ? '\\' : '/';
  return [head, ...tail].filter(Boolean).join(sep);
}

/**
 * Given any user-selected path (launcher dir, `PetitPlanet Game`, `PetitPlanet_Data`,
 * `Persistent`, `PhData`, or `PhData/<UID>`), return ordered candidate `PhData` locations.
 */
export function resolvePhDataCandidates(
  selectedDir: string,
  options: ResolvePhDataOptions = {},
): PhDataCandidate[] {
  const clean = cleanDirPath(selectedDir);
  if (!clean) return [];

  const includeDirectFallback = options.includeDirectFallback !== false;
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  const prev = parts[parts.length - 2] ?? '';
  const lowerLast = last.toLowerCase();
  const lowerPrev = prev.toLowerCase();

  const candidates: PhDataCandidate[] = [];
  const seen = new Set<string>();
  const add = (phDataDir: string, fixedUid?: string, isDirectFallback?: boolean) => {
    const key = `${phDataDir.toLowerCase()}::${fixedUid ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      const item: PhDataCandidate = { phDataDir };
      if (fixedUid) item.fixedUid = fixedUid;
      if (isDirectFallback) item.isDirectFallback = true;
      candidates.push(item);
    }
  };

  if (/^\d+$/.test(last) && lowerPrev === 'phdata') {
    const parent = clean.slice(0, clean.length - last.length).replace(/[\\/]+$/, '');
    add(parent, last);
  }
  if (lowerLast === 'phdata') {
    add(clean);
  } else if (lowerLast === 'persistent') {
    add(joinSlashes(clean, 'PhData'));
  } else if (lowerLast === 'petitplanet_data') {
    add(joinSlashes(clean, 'Persistent', 'PhData'));
  } else {
    // Direct game dir (`PetitPlanet Game`)
    add(joinSlashes(clean, 'PetitPlanet_Data', 'Persistent', 'PhData'));
    // Launcher root (`miHoYo Launcher` / `HoYoPlay`)
    add(joinSlashes(clean, 'games', 'PetitPlanet Game', 'PetitPlanet_Data', 'Persistent', 'PhData'));
    add(joinSlashes(clean, 'PetitPlanet Game', 'PetitPlanet_Data', 'Persistent', 'PhData'));
    // Optional fallback for a custom-renamed copy of PhData (requires UID subdir + album files check)
    if (includeDirectFallback) {
      add(clean, undefined, true);
    }
  }

  return candidates;
}

/**
 * Extract `game_install_path` (or `PetitPlanet Game` path) from a launcher `config.ini` text.
 */
export function parseLauncherGameInstallDir(iniText: string): string | null {
  for (const rawLine of iniText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = cleanDirPath(line.slice(eq + 1));
    if (!val) continue;
    if (
      key === 'game_install_path' ||
      key === 'install_path' ||
      key === 'game_dir' ||
      key === 'game_root'
    ) {
      return val;
    }
  }
  return null;
}
