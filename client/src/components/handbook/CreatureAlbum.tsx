import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { albumKindLabel, filterCreatureAlbum } from '@/utils/creatureAlbum';
import { handbookName } from '@/utils/handbook';
import type { Creature } from '@/utils/handbookCreatures';
import { HandbookItemIcon } from './HandbookItemIcon';
import { HandbookMark } from './HandbookUI';

interface Props {
  visible: readonly Creature[];
  owned: ReadonlySet<string>;
  onOpen: (id: string) => void;
  onToggle: (id: string) => void;
}

export function CreatureAlbum({ visible, owned, onOpen, onToggle }: Props) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const groups = filterCreatureAlbum(visible, owned);
  return (
    <div className="@container flex flex-col gap-4">
      {groups.map(({ id, kind, names, collected, total, slots }) => (
        <details
          key={`${kind}:${id}`}
          open
          className="group rounded-[10px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)]"
        >
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-3 text-sm [&::-webkit-details-marker]:hidden">
            <ChevronDown size={16} className="shrink-0 -rotate-90 group-open:rotate-0 text-text-secondary" />
            <span className="shrink-0 rounded bg-[var(--mp-accent-soft)] px-1.5 py-0.5 text-xs font-semibold text-accent">
              {t(albumKindLabel[kind])}
            </span>
            <span className="min-w-0 font-semibold text-text-primary [overflow-wrap:anywhere]">
              {names ? handbookName(names, language) : (id ?? t('handbook.otherCreatures'))}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-2 text-xs font-semibold tabular-nums text-text-secondary">
              <span aria-hidden="true" className="mp-dex-prog-bar">
                <span
                  className={collected === total ? 'mp-dex-prog-fill ok' : 'mp-dex-prog-fill'}
                  style={{ width: `${(collected / total) * 100}%` }}
                />
              </span>
              {collected} / {total}
            </span>
          </summary>
          <div className="grid grid-cols-2 @[420px]:grid-cols-3 @[780px]:grid-cols-6 gap-2 px-2 pb-2 @[520px]:px-3 @[520px]:pb-3">
            {slots.map(({ item, number }) => {
              const name = handbookName(item.names, language);
              const checked = owned.has(item.id);
              return (
                <article key={item.id} className="relative flex min-w-0 rounded-lg border border-border bg-bg-canvas hover:border-accent/60">
                  <button
                    type="button"
                    onClick={() => onOpen(item.id)}
                    className="flex min-w-0 flex-1 flex-col items-center gap-1 rounded-lg px-2 pt-6 pb-2.5 text-center hover:bg-[var(--mp-accent-soft)]"
                  >
                    <span className="absolute left-2 top-1.5 text-xs font-semibold tabular-nums text-text-secondary">
                      {String(number).padStart(2, '0')}
                    </span>
                    <HandbookItemIcon name={item.names['zh-CN']} size={64} className="!bg-transparent" />
                    <span className="max-w-full text-sm font-semibold leading-5 text-text-primary [overflow-wrap:anywhere]">{name}</span>
                    <span className="text-xs text-text-secondary">{t(`handbook.labels.${item.habitat}`)}</span>
                  </button>
                  <div className="absolute right-1.5 top-1.5 flex">
                    <HandbookMark checked={checked} label={`${t('handbook.markOwned')} · ${name}`} onToggle={() => onToggle(item.id)} />
                  </div>
                </article>
              );
            })}
          </div>
        </details>
      ))}
    </div>
  );
}
