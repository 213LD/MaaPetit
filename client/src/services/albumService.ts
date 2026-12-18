import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { randomUUID } from '@/utils/randomUUID';
import {
  AlbumMismatchError,
  commitAlbumSync,
  CREATURE_TABS,
  readCreatureCounts,
  type CreatureTab,
  planAlbumSync,
  type AlbumResults,
  type AlbumSectionKey,
  type AlbumSyncPlan,
  type AlbumSuggestion,
  type AlbumTabSummary,
} from '@/utils/albumProgress';
import { recallChoices, rememberChoices } from '@/utils/albumCorrections';
import { apiGet } from '@/utils/backendApi';
import i18n from '@/i18n';
import { isTauri } from '@/utils/paths';

const INSTANCE_ID = 'maapetit-album-sync';
const LAST_SESSION_KEY = 'maapetit-album-session-v1';

export type AlbumSyncReport = {
  session?: string;
  status?: 'running' | 'succeeded' | 'failed' | 'stopped';
  sections?: AlbumSectionKey[];
  lines: string[];
  results: AlbumResults | null;
  skipped?: Partial<Record<CreatureTab, number>>;
};

export interface AlbumReview {
  report: AlbumSyncReport;
  overwrite: boolean;
  rows: AlbumSuggestion[];
}

type AlbumState = {
  busy: boolean;
  stopping: boolean;
  speed: number;
  overwrite: boolean;
  sections: AlbumSectionKey[];
  creatureTabs: CreatureTab[];
  skipUnchanged: boolean;
  lines: string[];
  lastPlan: AlbumSyncPlan | null;
  pendingPlan: AlbumSyncPlan | null;
  review: AlbumReview | null;
};

export const useAlbum = create<AlbumState>(() => ({
  busy: false,
  stopping: false,
  speed: 1,
  overwrite: false,
  sections: ['creature', 'plant', 'dishes'],
  creatureTabs: [...CREATURE_TABS],
  skipUnchanged: false,
  lines: [],
  lastPlan: null,
  pendingPlan: null,
  review: null,
}));

let cancellation: AbortController | null = null;

function notifyToast(kind: 'success' | 'error' | 'warning', message: string): void {
  void import('sonner').then(({ toast }) => {
    toast[kind](message);
  });
}

async function readAlbumReport(session: string): Promise<AlbumSyncReport | null> {
  if (isTauri()) {
    return invoke<AlbumSyncReport | null>('read_album_sync', { session });
  }
  return apiGet<AlbumSyncReport | null>(`/album-sync?session=${encodeURIComponent(session)}`);
}

export function toggleAlbumSection(section: AlbumSectionKey): void {
  const { sections, busy } = useAlbum.getState();
  if (busy) return;
  const exists = sections.includes(section);
  if (exists && sections.length <= 1) return;
  const next = exists ? sections.filter((item) => item !== section) : [...sections, section];
  useAlbum.setState({ sections: next });
}

export function toggleCreatureTab(tab: CreatureTab): void {
  const { creatureTabs, busy } = useAlbum.getState();
  if (busy || (creatureTabs.includes(tab) && creatureTabs.length === 1)) return;
  useAlbum.setState({
    creatureTabs: creatureTabs.includes(tab)
      ? creatureTabs.filter((key) => key !== tab)
      : [...creatureTabs, tab],
  });
}

// A failed task may have cached complete earlier tabs. Only present suggestions;
// do not commit a partially scanned batch or use it to replace existing progress.
function reviewFailedScan(report: AlbumSyncReport, overwrite: boolean): void {
  if (report.status !== 'failed' || !report.results) return;
  try {
    planAlbumSync(report.results, true);
  } catch (error) {
    if (!(error instanceof AlbumMismatchError)) return;
    const rows = error.mismatches.flatMap((summary) => summary.suggestions);
    if (rows.length) useAlbum.setState({ review: { report, overwrite, rows } });
  }
}

function applyReport(report: AlbumSyncReport, overwrite: boolean) {
  if (!report.results) throw new Error(i18n.t('album.noCache'));
  if (!Object.keys(report.results).length && report.status === 'succeeded' &&
      Object.keys(report.skipped ?? {}).length) {
    const message = i18n.t('album.skippedAll');
    useAlbum.setState({ lines: [...report.lines, message], lastPlan: null });
    notifyToast('success', message);
    return;
  }
  const offerReview = (summaries: AlbumTabSummary[]) => {
    const rows = summaries.flatMap((summary) => summary.suggestions);
    useAlbum.setState({ review: rows.length ? { report, overwrite, rows } : null });
  };
  try {
    let plan = planAlbumSync(report.results, overwrite);
    if (!overwrite && report.status === 'succeeded' && plan.totalUnmatched) {
      const hits = recallChoices(report.results, plan.summaries.flatMap((s) => s.suggestions));
      if (hits.length) {
        const results = { ...report.results };
        for (const { tab, index, label } of hits) {
          const source = results[tab]!;
          const names = [...source.names];
          names[index] = label;
          results[tab] = { ...source, names };
        }
        plan = planAlbumSync(results, false);
        const message = i18n.t('album.recalled', { count: hits.length });
        report = { ...report, results, lines: [...report.lines, message] };
      }
    }
    applyAlbumPlan(plan, report.lines);
    if (!overwrite) offerReview(plan.summaries);
  } catch (error) {
    if (error instanceof AlbumMismatchError) {
      offerReview(error.mismatches);
      // Keep the toast short, but show every blocked tab in the scan/replay log.
      const details = error.mismatches.map(({ tab, matched, expected, unmatched }) => {
        const counts = `${i18n.t(`album.${tab}`)} ${matched}/${expected}`;
        if (!unmatched.length) return counts;
        const names = unmatched.slice(0, 20).map((name) => name.replace(/\s+/g, ' ').slice(0, 64));
        if (unmatched.length > names.length) names.push('…');
        return `${counts} · ${i18n.t('album.blockedUnmatched')}: ${names.join('、')}`;
      });
      useAlbum.setState({ lines: [...report.lines, details.join('\n')], lastPlan: null });
    }
    throw error;
  }
}

export function applyAlbumChoices(
  review: AlbumReview,
  choices: ReadonlyMap<number, string>,
  remember = false,
): void {
  const state = useAlbum.getState();
  if (state.busy || state.review !== review || review.overwrite !== state.overwrite || !choices.size) return;
  // Copy only edited tabs. Never alter the cached scan or bypass count/deletion checks.
  const results = { ...review.report.results };
  const selected: AlbumResults = {};
  const used = new Set<string>();
  for (const [rowIndex, label] of choices) {
    const row = review.rows[rowIndex];
    if (!row?.candidates.includes(label)) return;
    const key = `${row.tab}:${label}`;
    if (used.has(key)) return;
    used.add(key);
    const tab = results[row.tab];
    if (!tab || tab.names[row.index] !== row.raw) return;
    if (review.report.status === 'failed') {
      const picked = selected[row.tab] ??= { count: 0, names: [] };
      picked.names.push(label);
      picked.count++;
      continue;
    }
    const names = [...tab.names];
    names[row.index] = label;
    results[row.tab] = { ...tab, names };
  }
  try {
    if (review.report.status === 'failed') {
      applyAlbumPlan(planAlbumSync(selected, false));
      const rows = review.rows.filter((_, index) => !choices.has(index));
      useAlbum.setState({ review: rows.length ? { ...review, rows } : null });
      return;
    }
    applyReport({ ...review.report, results }, review.overwrite);
    if (remember && !review.overwrite && review.report.status === 'succeeded' && review.report.results) {
      try {
        rememberChoices(review.report.results, review.rows, choices);
      } catch {
        notifyToast('warning', i18n.t('album.memoryFailed'));
      }
    }
    if (useAlbum.getState().review === review) useAlbum.setState({ review: null });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    useAlbum.setState((current) => ({ lines: [...current.lines, message] }));
    notifyToast('error', message);
  }
}

export function applyAlbumPlan(plan: AlbumSyncPlan, reportLines?: string[]): void {
  if (plan.totalRemoved > 0) {
    const notice = i18n.t('album.pendingOverwriteToast', { removed: plan.totalRemoved });
    useAlbum.setState((state) => ({
      lines: [...(reportLines ?? state.lines), notice],
      pendingPlan: plan,
    }));
    notifyToast('warning', notice);
    return;
  }
  const message = commitAlbumSync(plan);
  useAlbum.setState((state) => ({
    lines: [...(reportLines ?? state.lines), message],
    lastPlan: plan,
    pendingPlan: null,
  }));
  notifyToast('success', message);
}

export function confirmPendingAlbumOverwrite(): void {
  const { pendingPlan } = useAlbum.getState();
  if (!pendingPlan) return;
  try {
    const message = commitAlbumSync(pendingPlan);
    useAlbum.setState((state) => ({
      lines: [...state.lines, message],
      lastPlan: pendingPlan,
      pendingPlan: null,
    }));
    notifyToast('success', message);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    useAlbum.setState((state) => ({ lines: [...state.lines, message], pendingPlan: null }));
    notifyToast('error', message);
  }
}

export function cancelPendingAlbumOverwrite(): void {
  useAlbum.setState((state) => ({
    lines: [...state.lines, i18n.t('album.cancelled')],
    pendingPlan: null,
  }));
}

export async function retryAlbum(): Promise<void> {
  if (useAlbum.getState().busy) return;
  useAlbum.setState({ busy: true, pendingPlan: null, review: null, lastPlan: null });
  try {
    const session = localStorage.getItem(LAST_SESSION_KEY);
    const report = session ? await readAlbumReport(session) : null;
    if (!report?.results) throw new Error(i18n.t('album.noCache'));
    const { overwrite } = useAlbum.getState();
    if (report.status === 'running' || (overwrite && report.status !== 'succeeded')) {
      reviewFailedScan(report, overwrite);
      throw new Error(i18n.t('album.failed'));
    }
    applyReport(report, overwrite);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    useAlbum.setState((state) => ({ lines: [...state.lines, message] }));
    notifyToast('error', message);
  } finally {
    useAlbum.setState({ busy: false });
  }
}

export function stopAlbum(): void {
  if (!cancellation) return;
  useAlbum.setState({ stopping: true });
  cancellation.abort();
}

export async function startAlbum(): Promise<void> {
  if (cancellation || useAlbum.getState().busy) return;
  const { speed, sections, creatureTabs, skipUnchanged, overwrite } = useAlbum.getState();
  if (!sections.length || (sections.includes('creature') && !creatureTabs.length)) return;
  const creatureOptions = sections.includes('creature') ? {
    creature_tabs: creatureTabs,
    ...(skipUnchanged && !overwrite ? { creature_counts: readCreatureCounts() } : {}),
  } : {};

  const session = randomUUID().replace(/-/g, '');
  cancellation = new AbortController();
  const signal = cancellation.signal;
  useAlbum.setState({
    busy: true,
    stopping: false,
    review: null,
    lastPlan: null,
    pendingPlan: null,
    lines: [i18n.t('album.connecting')],
  });

  let reading = false;
  let finished = false;
  const pollStatus = async () => {
    if (reading || finished || signal.aborted) return;
    reading = true;
    try {
      const report = await readAlbumReport(session);
      if (report && !finished && !signal.aborted) {
        useAlbum.setState({ lines: report.lines });
      }
    } catch {
      /* Next poll or final read will retry. */
    } finally {
      reading = false;
    }
  };

  try {
    const { runWorkbenchTask } = await import('./workbenchTask');
    await runWorkbenchTask({
      instanceId: INSTANCE_ID,
      taskName: 'album_sync',
      label: i18n.t('album.task'),
      entry: 'MaaPetit_AlbumSync',
      params: { session, speed, sections, ...creatureOptions },
      signal,
      allowWeb: true,
      pollIntervalMs: 750,
      onStarted: () => {
        localStorage.setItem(LAST_SESSION_KEY, session);
      },
      poll: pollStatus,
      failureDetail: async () => {
        finished = true;
        const report = await readAlbumReport(session).catch(() => null);
        if (report && !signal.aborted) reviewFailedScan(report, overwrite);
        if (report?.lines?.length) {
          useAlbum.setState({ lines: report.lines });
          if (report.status === 'failed') return report.lines[report.lines.length - 1] || i18n.t('album.failed');
        }
        return i18n.t('album.failed');
      },
      onSuccess: async () => {
        finished = true;
        const report = await readAlbumReport(session);
        if (signal.aborted) return;
        if (report) useAlbum.setState({ lines: report.lines });
        if (!report?.results || report.status !== 'succeeded') throw new Error(i18n.t('album.failed'));
        applyReport(report, overwrite);
      },
      onError: (message, aborted) => {
        finished = true;
        const line = aborted ? i18n.t('album.stopped') : message;
        useAlbum.setState((state) => ({
          lines: state.lines[state.lines.length - 1] === line ? state.lines : [...state.lines, line],
        }));
      },
    });
  } finally {
    finished = true;
    cancellation = null;
    useAlbum.setState({ busy: false, stopping: false });
  }
}
