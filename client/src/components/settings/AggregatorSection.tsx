import { useTranslation } from 'react-i18next';
import { Globe, Check, ExternalLink } from 'lucide-react';
import clsx from 'clsx';
import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { AGGREGATOR_SOURCES, type AggregatorSource } from '@/types/config';

const SOURCE_META: Readonly<
  Record<
    AggregatorSource,
    {
      host: string;
      badge: string;
      externalPublish: boolean;
    }
  >
> = {
  cn: { host: 'xbgd.sanha2333.cn', badge: 'CN', externalPublish: false },
  gameta_asia: { host: 'gameta.gg · Asia', badge: 'ASIA', externalPublish: true },
  gameta_us: { host: 'gameta.gg · America', badge: 'US', externalPublish: true },
  gameta_eu: { host: 'gameta.gg · Europe', badge: 'EU', externalPublish: true },
  gameta_cht: { host: 'gameta.gg · TW / HK / MO', badge: 'CHT', externalPublish: true },
};

export function AggregatorSection() {
  const { t } = useTranslation();
  const { aggregatorSource, setAggregatorSource } = useAppStore(
    useShallow((state) => ({
      aggregatorSource: state.aggregatorSource,
      setAggregatorSource: state.setAggregatorSource,
    })),
  );

  const handleSelect = (source: AggregatorSource) => {
    if (source === aggregatorSource) return;
    setAggregatorSource(source);
  };

  return (
    <section id="section-aggregator" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-base font-bold text-text-primary">
            {t('settings.aggregatorSource.title')}
          </h2>
          <p className="text-xs text-text-secondary">
            {t('settings.aggregatorSource.subtitle')}
          </p>
        </div>
      </div>

      <div className="mp-card divide-y divide-border">
        <div className="p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-text-primary">
            <Globe className="w-4 h-4 text-accent shrink-0" aria-hidden="true" />
            <span>{t('settings.aggregatorSource.serverLabel')}</span>
          </div>

          <div
            role="radiogroup"
            aria-label={t('settings.aggregatorSource.serverLabel')}
            className="grid grid-cols-1 sm:grid-cols-2 gap-2.5"
          >
            {AGGREGATOR_SOURCES.map((source) => {
              const selected = aggregatorSource === source;
              const meta = SOURCE_META[source];
              return (
                <button
                  key={source}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => handleSelect(source)}
                  className={clsx(
                    'flex items-start justify-between gap-3 rounded-[10px] border p-3 text-left transition-all',
                    selected
                      ? 'border-accent bg-[var(--mp-selected-bg)] ring-1 ring-accent/30'
                      : 'border-border bg-bg-canvas hover:border-border-strong hover:bg-bg-hover/60',
                  )}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-text-primary">
                        {t(`settings.aggregatorSource.options.${source}.name`)}
                      </span>
                      <span
                        className={clsx(
                          'inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wide',
                          selected
                            ? 'bg-accent text-on-accent'
                            : 'bg-bg-tertiary text-text-secondary',
                        )}
                      >
                        {meta.badge}
                      </span>
                    </div>
                    <p className="text-xs text-text-secondary leading-relaxed">
                      {t(`settings.aggregatorSource.options.${source}.desc`)}
                    </p>
                    <div className="flex items-center gap-1.5 text-[11px] font-mono text-text-muted">
                      <span>{meta.host}</span>
                      {meta.externalPublish && (
                        <span className="inline-flex items-center gap-0.5 text-accent">
                          · <ExternalLink className="w-3 h-3" aria-hidden="true" />
                        </span>
                      )}
                    </div>
                  </div>
                  <span
                    className={clsx(
                      'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border',
                      selected
                        ? 'border-accent bg-accent text-on-accent'
                        : 'border-border-strong bg-bg-elevated',
                    )}
                  >
                    {selected && <Check className="w-3 h-3" aria-hidden="true" />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="px-4 py-3 text-xs leading-relaxed text-text-secondary bg-bg-secondary/40">
          {t('settings.aggregatorSource.publishHint')}
        </div>
      </div>
    </section>
  );
}
