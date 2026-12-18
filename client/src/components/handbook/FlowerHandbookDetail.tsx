import { useTranslation } from 'react-i18next';
import { handbookName } from '@/utils/handbook';
import { flowerGuide, flowerIsletName, getFlowerDetails, localizeFlowerText, readsFlowerDataText } from '@/utils/handbookFlowers';
import { neighborById } from '@/utils/handbookNeighbors';
import {
  getFamilyRecipes, getFlowerIconName, WATER_BONUS_INFO,
  type FlowerFamilyId, type FlowerColorId, type FlowerRecipe,
} from '@/utils/flowerHybrid';
import { getFamilyName, getFlowerDisplayName } from '@/utils/flowerLabels';
import { HandbookHero, HandbookLink, HandbookSection, handbookControl } from './HandbookUI';

export function FlowerFormula({ recipe, onFlower }: { recipe: FlowerRecipe; onFlower: (color: FlowerColorId) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {([recipe.parentA, recipe.parentB, recipe.result] as const).map((color, index) => (
        <span className="inline-flex items-center gap-1.5" key={index}>
          {index === 1 && <span aria-hidden="true">+</span>}
          {index === 2 && <span aria-hidden="true">→</span>}
          <HandbookLink icon={getFlowerIconName(recipe.family, color)} onClick={() => onFlower(color)}>
            {getFlowerDisplayName(recipe.family, color)}
          </HandbookLink>
        </span>
      ))}
    </div>
  );
}

interface Props {
  family: FlowerFamilyId;
  color: FlowerColorId;
  owned: boolean;
  onToggle: () => void;
  onFlower: (color: FlowerColorId) => void;
  onSimulate: (recipe: FlowerRecipe) => void;
  onNeighbor?: (id: string) => void;
  onStarsea?: (id: string) => void;
}

export function FlowerHandbookDetail({ family, color, owned, onToggle, onFlower, onSimulate, onNeighbor, onStarsea }: Props) {
  const { t, i18n } = useTranslation();
  const details = getFlowerDetails(family, color);
  const familyRecipes = getFamilyRecipes(family);
  const recipes = familyRecipes.filter((recipe) => recipe.result === color);
  const downstream = familyRecipes.filter((recipe) => recipe.parentA === color || recipe.parentB === color);
  // Descriptions, DIY items, rule notes and guide entries only exist in Chinese.
  const readsChinese = readsFlowerDataText(i18n.language);
  const text = (value: string) => localizeFlowerText(value, t, i18n.language);
  const seedSources = (details?.seed?.sources ?? []).map(text).filter((value): value is string => !!value);
  return (
    <div className="space-y-4">
      <HandbookHero name={getFlowerDisplayName(family, color)} icon={getFlowerIconName(family, color)} caption={getFamilyName(family)}>
        {details && <p className="text-sm">{t(`handbook.labels.${details.quality}`)} · {t('handbook.price', { price: details.price })}</p>}
        {readsChinese && details?.description && <p className="whitespace-pre-line text-sm text-text-secondary">{details.description}</p>}
        <button type="button" className={handbookControl} aria-pressed={owned} onClick={onToggle}>
          {t(owned ? 'handbook.labels.owned' : 'handbook.markOwned')}
        </button>
      </HandbookHero>
      <HandbookSection title={t('handbook.flowerSource')}>
        {details?.seed?.shops?.map((shop) => <p key={shop.name} className="text-sm">
          {[text(shop.name), [shop.prices.join(' / '), text(shop.currency)].filter(Boolean).join(' ')].filter(Boolean).join(' · ')}
        </p>)}
        {seedSources.map((source) => <p key={source} className="text-sm">{source}</p>)}
        {details?.acquisition.length ? <div className="flex flex-wrap gap-2">
          {details.acquisition.map((islet) => <HandbookLink key={islet.id} onClick={onStarsea && (() => onStarsea(islet.id))}>{flowerIsletName(islet, i18n.language)} ›</HandbookLink>)}
        </div> : null}
        {recipes.map((recipe) => <div key={recipe.id} className="flex flex-wrap items-center gap-2">
          <FlowerFormula recipe={recipe} onFlower={onFlower} />
          <button type="button" className={handbookControl} onClick={() => onSimulate(recipe)}>{t('handbook.useLayout')}</button>
        </div>)}
        {details?.ruleMeta.map((rule, index) => <p key={index} className="text-xs text-text-secondary">
          {rule.parents === null ? t('handbook.pendingFormula') : [
            rule.confidence === 'candidate' && t('handbook.candidateFormula'),
            readsChinese && rule.sources?.join(' · '),
            readsChinese && rule.dispute,
            readsChinese && rule.alternatives?.map((parents) => parents.join(' + ')).join(' / '),
          ].filter(Boolean).join(' · ')}
        </p>)}
      </HandbookSection>
      <HandbookSection title={t('handbook.flowerGuide')}>
        {readsChinese && <div className="grid gap-2 sm:grid-cols-2">
          {flowerGuide.map((entry) => <article key={entry.id} className="rounded-lg bg-bg-secondary p-3 text-sm">
            <h4 className="font-semibold">{entry.title}</h4>
            <p className="text-xs text-text-secondary">{t(entry.source === 'game' ? 'handbook.gameNotes' : 'handbook.communityNotes')}</p>
            <p className="whitespace-pre-line text-text-secondary">{entry.body}</p>
          </article>)}
        </div>}
        <p className="text-sm text-text-secondary">{t('handbook.communityNotes')} · {t('handbook.flowerLayout')}</p>
        {(['guest', 'npc'] as const).map((kind) => <p key={kind} className="text-sm">
          {t(`handbook.${kind}Water`)} · {WATER_BONUS_INFO[kind].map(({ count, percent }) => `${count} × +${percent}%`).join(' / ')}
        </p>)}
      </HandbookSection>
      <HandbookSection title={t('handbook.uses')}>
        {(['love', 'like'] as const).map((kind) => {
          const gifts = details?.uses.gifts[kind] ?? [];
          return gifts.length > 0 && <div key={kind} className="space-y-2">
            <h4 className="text-xs font-semibold text-text-secondary">{t(`handbook.${kind}`)}</h4>
            <div className="flex flex-wrap gap-2">{gifts.map((id) => {
              const neighbor = neighborById.get(id);
              return neighbor && <HandbookLink key={id} icon={neighbor.names['zh-CN']} onClick={onNeighbor && (() => onNeighbor(id))}>
                {handbookName(neighbor.names, i18n.language)} ›
              </HandbookLink>;
            })}</div>
          </div>;
        })}
        {readsChinese && details?.uses.diy.length ? <p className="text-sm">DIY · {details.uses.diy.join(' · ')}</p> : null}
        <p className="text-sm text-text-secondary">{t('handbook.hairDye')}</p>
      </HandbookSection>
      {downstream.length > 0 && <HandbookSection title={t('handbook.downstream')}>
        {downstream.map((recipe) => <FlowerFormula key={recipe.id} recipe={recipe} onFlower={onFlower} />)}
      </HandbookSection>}
    </div>
  );
}
