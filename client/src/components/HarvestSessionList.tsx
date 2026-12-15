import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import i18n from '@/i18n';
import { localizedCreatureName } from '@/utils/handbookCreatures';
import { Clock, Sparkles } from 'lucide-react';
import { formatDuration } from './FishingReportPanel';
import { type FishRarity } from '@/utils/fishRarity';
import {
  getHarvestSpeciesRarity,
  type HarvestKind,
  type HarvestKindMeta,
  type HarvestSessionEntry,
} from '@/utils/harvestStats';

function formatClock(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16) || iso;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatSessionClockRange(sess: HarvestSessionEntry): string {
  const startText = formatClock(sess.started_at);
  const endIso = sess.ended_at || (sess.status !== 'running' ? sess.updated_at : null);
  if (endIso) {
    return `${startText} — ${formatClock(endIso)}`;
  }
  return sess.status === 'running' ? i18n.t('stats.harvest.sessions.clockRunning', { start: startText }) : startText;
}

export interface HarvestSessionListProps {
  kind: HarvestKind;
  meta: HarvestKindMeta;
  sessions: HarvestSessionEntry[];
  knownRarity: Record<string, string>;
}

export function HarvestSessionList({
  kind,
  meta,
  sessions,
  knownRarity,
}: HarvestSessionListProps) {
  const { t, i18n: i18nInstance } = useTranslation();
  if (sessions.length === 0) return null;

  return (
    <section className="mp-card">
      <div className="mp-card-head">
        <h2 className="mp-card-title">{t('stats.harvest.sessions.title', { n: sessions.length })}</h2>
      </div>
      <div className="divide-y divide-border">
        {sessions.map((sess) => {
          const statusLabel =
            sess.status === 'running'
              ? t('stats.harvest.sessions.running')
              : sess.status === 'interrupted'
                ? t('stats.harvest.sessions.interrupted')
                : t('stats.harvest.sessions.completed');
          const statusClass =
            sess.status === 'running'
              ? 'mp-pill-accent'
              : sess.status === 'interrupted'
                ? 'mp-pill-neutral text-warning'
                : 'mp-pill-neutral';
          const speciesList = Object.entries(sess.species ?? {})
            .filter(([, q]) => q > 0)
            .sort((a, b) => b[1] - a[1]);

          return (
            <div key={sess.session_id} className="px-4 py-3 text-xs space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mp-pill mp-pill-accent">{t('stats.harvest.sessions.tag')}</span>
                  <span className={clsx('mp-pill', statusClass)}>{statusLabel}</span>
                  <span className="inline-flex items-center gap-1 font-mono text-text-muted tabular-nums">
                    <Clock className="h-3 w-3" />
                    {formatSessionClockRange(sess)}
                  </span>
                  <span className="text-text-muted tabular-nums">
                    {t('stats.harvest.sessions.elapsed', { duration: formatDuration(sess.duration_secs) })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 tabular-nums text-text-secondary">
                  <span className="font-semibold text-text-primary">
                    {sess.catches} {meta.unit}
                  </span>
                  {(sess.gold_rarity_catches ?? 0) > 0 && (
                    <span className="font-semibold text-[#b45309] dark:text-amber-300">
                      {t('stats.harvest.common.goldShort', { n: sess.gold_rarity_catches })}
                    </span>
                  )}
                  {(sess.purple_catches ?? 0) > 0 && (
                    <span className="font-semibold text-[#7c3aed] dark:text-purple-300">
                      {t('stats.harvest.common.purpleShort', { n: sess.purple_catches })}
                    </span>
                  )}
                  {(sess.radiant_catches ?? 0) > 0 && (
                    <span className="inline-flex items-center gap-0.5 font-semibold text-[#c026d3] dark:text-fuchsia-300">
                      <Sparkles className="h-3 w-3" />
                      {t('stats.harvest.common.radiantCount', { n: sess.radiant_catches })}
                    </span>
                  )}
                  {(sess.new_catches ?? 0) > 0 && <span>{t('stats.harvest.common.newCount', { n: sess.new_catches })}</span>}
                </div>
              </div>
              {speciesList.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {speciesList.slice(0, 12).map(([name, qty]) => {
                    const r: FishRarity = getHarvestSpeciesRarity(
                      name,
                      kind,
                      sess.species_rarity?.[name] ?? knownRarity[name],
                    );
                    return (
                      <span
                        key={name}
                        className={clsx(
                          'mp-pill tabular-nums',
                          r === 'gold'
                            ? 'mp-pill-gold'
                            : r === 'purple'
                              ? 'mp-pill-purple'
                              : 'mp-pill-neutral',
                        )}
                      >
                        {localizedCreatureName(name, i18nInstance.language)} ×{qty}
                      </span>
                    );
                  })}
                  {speciesList.length > 12 && (
                    <span className="mp-pill mp-pill-neutral">{t('stats.harvest.sessions.more', { n: speciesList.length - 12 })}</span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
