import i18n from '@/i18n';

export function RadiantBadge({ count }: { count?: number }) {
  if (count !== undefined && count <= 0) return null;
  return (
    <span
      title={
        count && count > 1
          ? i18n.t('stats.fishing.radiant.titleCount', { n: count })
          : i18n.t('stats.fishing.radiant.title')
      }
      className="mp-pill mp-pill-radiant shrink-0"
    >
      {count && count > 1
        ? i18n.t('stats.fishing.radiant.badgeCount', { n: count })
        : i18n.t('stats.fishing.radiant.badge')}
    </span>
  );
}
