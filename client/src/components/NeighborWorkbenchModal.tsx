import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { Check } from 'lucide-react';
import { useHandbookProgress } from '@/hooks/useHandbookProgress';
import { daysUntilBirthday, handbookName, hasNeighborText, neighborBondUnlock, neighborText } from '@/utils/handbook';
import { cuisineByName } from '@/utils/handbookCooking';
import { filterNeighbors, neighborById, neighbors } from '@/utils/handbookNeighbors';
import { isletById } from '@/utils/handbookStarsea';
import { DialogFrame } from './ui/DialogFrame';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import { RecipePeekCard } from './handbook/RecipePeekCard';
import {
  HandbookChoice,
  HandbookHero,
  HandbookLayoutToggle,
  HandbookLink,
  HandbookModal,
  HandbookProgressPill,
  HandbookSearch,
  HandbookSection,
  handbookControl,
  type HandbookLayout,
  type ProgressFilter,
} from './handbook/HandbookUI';

const neighborIds = new Set(neighborById.keys());

type NeighborItem = (typeof neighbors)[number];

interface NeighborCollectionViewProps {
  items: readonly NeighborItem[];
  owned: ReadonlySet<string>;
  language: string;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
}

function NeighborMetButton({
  checked,
  label,
  onToggle,
  className,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className={clsx(
        className,
        'w-[26px] h-[26px] rounded-full inline-flex items-center justify-center shrink-0 transition-colors cursor-pointer',
        checked
          ? 'bg-accent text-on-accent shadow-[0_2px_6px_rgba(0,0,0,0.22)]'
          : 'bg-bg-elevated border border-border text-text-muted hover:border-accent hover:text-text-primary shadow-[0_1px_3px_rgba(15,23,42,0.08)] dark:border-border-strong dark:shadow-[0_2px_6px_rgba(0,0,0,0.35)]',
      )}
    >
      <Check size={14} strokeWidth={2.6} />
    </button>
  );
}

function NeighborListView({ items, owned, language, onSelect, onToggle }: NeighborCollectionViewProps) {
  const { t } = useTranslation();
  return (
    <div className="@container w-full" data-neighbor-list-stage="true">
      <div className="hidden @[940px]:grid @[940px]:grid-cols-[240px_minmax(0,1fr)_200px_116px_38px] @[1120px]:grid-cols-[268px_minmax(0,1fr)_224px_128px_40px] @[1400px]:grid-cols-[300px_minmax(0,1fr)_252px_142px_44px] items-center gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5 px-3.5 @[1120px]:px-4 @[1400px]:px-5 pt-0.5 pb-1.5 text-[11px] font-semibold text-text-muted">
        <span>{t('handbook.neighborColNeighbor')}</span>
        <span>{t('handbook.neighborColHobbies')}</span>
        <span>{t('handbook.signatureRecipe')}</span>
        <span className="text-right">{t('handbook.neighborColBirthday')}</span>
        <span className="text-center">{t('handbook.met')}</span>
      </div>
      <div className="flex flex-col gap-3.5 @[940px]:gap-2 pt-2 pr-2 @[940px]:pt-0 @[940px]:pr-0">
        {items.map((item) => {
          const displayName = handbookName(item.names, language);
          const recipeName = handbookName(item.recipe.names, language);
          const hobbiesText = item.hobbies.slice(0, 2).map((hobby) => neighborText(hobby, language)).join(' · ');
          const isMet = owned.has(item.id);
          const daysLeft = daysUntilBirthday(item.birthday.month, item.birthday.day);
          const metLabel = `${t('handbook.markMet')} · ${displayName}`;
          return (
            <article
              key={item.id}
              data-neighbor-list-row={item.id}
              className="relative min-w-0 rounded-[10px] border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors py-3.5 px-4 @[940px]:py-2.5 @[940px]:px-3.5 @[1120px]:px-4 @[1400px]:px-5 flex flex-col gap-3 @[940px]:grid @[940px]:grid-cols-[240px_minmax(0,1fr)_200px_116px_38px] @[1120px]:grid-cols-[268px_minmax(0,1fr)_224px_128px_40px] @[1400px]:grid-cols-[300px_minmax(0,1fr)_252px_142px_44px] @[940px]:items-center @[940px]:gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5"
            >
              <NeighborMetButton
                checked={isMet}
                label={metLabel}
                onToggle={() => onToggle(item.id)}
                className="absolute -top-[7px] -right-[7px] z-10 @[940px]:hidden"
              />

              <div className="flex items-start gap-4 @[940px]:gap-3 min-w-0">
                <div className="w-[72px] h-[72px] p-1 @[940px]:w-[50px] @[940px]:h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] @[940px]:p-[3px] rounded-full shrink-0 bg-bg-panel border border-border/70 inline-flex items-center justify-center overflow-hidden">
                  <HandbookItemIcon name={item.names['zh-CN']} size={64} rounded className="!w-full !h-full" />
                </div>
                <div className="flex-1 min-w-0 pt-[1px] flex flex-col gap-[5px]">
                  <button
                    type="button"
                    onClick={() => onSelect(item.id)}
                    className="text-[16px] @[940px]:text-[15px] font-bold leading-[22px] @[940px]:leading-5 text-text-primary pr-3.5 @[940px]:pr-0 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                  >
                    {displayName}
                  </button>
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary">
                      {neighborText(item.nickname, language)}
                    </span>
                    <span className="inline-flex @[940px]:hidden items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary tabular-nums">
                      {t('handbook.birthday', item.birthday)}
                    </span>
                    <span
                      data-neighbor-l2-countdown={item.id}
                      className="inline-flex @[940px]:hidden items-center px-[5px] py-[1.5px] rounded-[4px] bg-[var(--mp-accent-soft)] text-[11px] leading-[15px] font-medium text-accent tabular-nums"
                    >
                      {daysLeft ? t('handbook.daysUntil', { count: daysLeft }) : t('handbook.today')}
                    </span>
                  </div>
                </div>
              </div>

              <div className="hidden @[940px]:flex items-center min-w-0">
                <span className="mp-pill neutral !rounded-[4px] !h-6 !px-2 !text-[11.5px] truncate max-w-full">
                  {hobbiesText}
                </span>
              </div>

              <div className="hidden @[940px]:flex items-center gap-1.5 min-w-0">
                <span className="inline-flex items-center gap-1.5 h-6 px-2 rounded-[4px] border border-border bg-bg-canvas text-[11.5px] font-medium text-text-primary max-w-full">
                  <HandbookItemIcon name={item.recipe.names['zh-CN']} size={16} />
                  <span className="truncate">{recipeName}</span>
                </span>
              </div>

              <div className="hidden @[940px]:flex flex-col items-end gap-0.5 tabular-nums whitespace-nowrap">
                <span className="text-[12px] font-semibold text-text-primary">{t('handbook.birthday', item.birthday)}</span>
                <span className="text-[11px] text-text-muted">
                  {daysLeft ? t('handbook.daysUntil', { count: daysLeft }) : t('handbook.today')}
                </span>
              </div>

              <div className="hidden @[940px]:flex items-center justify-center relative z-10">
                <NeighborMetButton
                  checked={isMet}
                  label={metLabel}
                  onToggle={() => onToggle(item.id)}
                />
              </div>

              <div className="mt-auto pt-[9px] border-t border-border/60 flex @[940px]:hidden items-center justify-between gap-2 text-[11.5px] leading-4 text-text-muted">
                <span className="inline-flex items-center gap-1.5 min-w-0 text-text-primary font-medium">
                  <HandbookItemIcon name={item.recipe.names['zh-CN']} size={16} />
                  <span className="truncate">{recipeName}</span>
                </span>
                <span className="mp-pill neutral !rounded-[4px] !h-6 !px-2 !text-[11px] truncate max-w-[55%]">
                  {hobbiesText}
                </span>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

function NeighborGridView({ items, owned, language, onSelect, onToggle }: NeighborCollectionViewProps) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2 items-stretch" data-neighbor-grid="true">
      {items.map((item) => {
        const displayName = handbookName(item.names, language);
        const recipeName = handbookName(item.recipe.names, language);
        const hobbiesText = item.hobbies.slice(0, 2).map((hobby) => neighborText(hobby, language)).join(' · ');
        const isMet = owned.has(item.id);
        const daysLeft = daysUntilBirthday(item.birthday.month, item.birthday.day);
        return (
          <article
            key={item.id}
            data-neighbor-card={item.id}
            className="relative @container min-w-0 rounded-[10px] border border-border bg-bg-elevated py-3.5 px-[clamp(14px,5cqi,18px)] shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors flex flex-col gap-3"
          >
            <NeighborMetButton
              checked={isMet}
              label={`${t('handbook.markMet')} · ${displayName}`}
              onToggle={() => onToggle(item.id)}
              className="absolute -top-[7px] -right-[7px] z-10"
            />

            <div className="flex items-start gap-[clamp(16px,5.5cqi,20px)] min-w-0">
              <div className="w-[72px] h-[72px] rounded-full p-1 bg-bg-panel border border-border/70 shrink-0 inline-flex items-center justify-center overflow-hidden">
                <HandbookItemIcon name={item.names['zh-CN']} size={64} rounded />
              </div>
              <div className="flex-1 min-w-0 min-h-[72px] pt-[1px] flex flex-col gap-[5px]">
                <button
                  type="button"
                  onClick={() => onSelect(item.id)}
                  className="text-[16px] font-bold leading-[22px] text-text-primary pr-3.5 truncate text-left after:absolute after:inset-0 after:rounded-[10px]"
                >
                  {displayName}
                </button>
                <div className="flex items-center gap-1 whitespace-nowrap overflow-hidden min-w-0">
                  <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary min-w-0 truncate">
                    {neighborText(item.nickname, language)}
                  </span>
                  <span className="inline-flex items-center px-[5px] py-[1.5px] rounded-[4px] bg-bg-panel text-[11px] leading-[15px] font-medium text-text-secondary shrink-0 tabular-nums">
                    {t('handbook.birthday', item.birthday)}
                  </span>
                </div>
                <div className="flex items-center min-h-[22px]">
                  <span className="mp-pill neutral !h-[22px] !rounded-[4px] !px-2 !text-[11px] truncate max-w-full">
                    {hobbiesText}
                  </span>
                </div>
              </div>
            </div>

            <div className="mt-auto pt-[9px] border-t border-border/60 flex items-center justify-between gap-2 text-[11.5px] leading-4 text-text-muted">
              <span className="inline-flex items-center gap-1.5 min-w-0 text-text-primary font-medium">
                <HandbookItemIcon name={item.recipe.names['zh-CN']} size={18} />
                <span className="truncate">{recipeName}</span>
              </span>
              <span className="shrink-0 tabular-nums whitespace-nowrap">
                {daysLeft ? t('handbook.daysUntil', { count: daysLeft }) : t('handbook.today')}
              </span>
            </div>
          </article>
        );
      })}
    </div>
  );
}

interface Props {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  backBanner?: ReactNode;
  initialNeighborId?: string | null;
  jumpSeq?: number;
  onJumpToRecipe?: (recipeId: string) => void;
  onJumpToStarsea?: (isletId: string) => void;
}

export function NeighborWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  backBanner,
  initialNeighborId,
  jumpSeq,
  onJumpToRecipe,
  onJumpToStarsea,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const isPage = variant === 'page';
  const [id, setId] = useState(initialNeighborId);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<ProgressFilter>('all');
  const [layout, setLayout] = useState<HandbookLayout>('grid');
  const [peekRecipeId, setPeekRecipeId] = useState<string | null>(null);
  const { owned, saveFailed, toggle, mark } = useHandbookProgress(
    'maapetit-neighbor-met-v1',
    neighborIds,
    open,
  );

  const lastAppliedJumpSeqRef = useRef<number>(0);
  const initializedModalRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    if (isPage && jumpSeq !== undefined) {
      if (jumpSeq === 0 || jumpSeq === lastAppliedJumpSeqRef.current) return;
      lastAppliedJumpSeqRef.current = jumpSeq;
    } else if (!isPage) {
      if (initializedModalRef.current) return;
      initializedModalRef.current = true;
    }
    if (initialNeighborId !== undefined) {
      setId(initialNeighborId);
    }
  }, [open, isPage, jumpSeq, initialNeighborId]);

  const neighbor = id ? neighborById.get(id) : undefined;
  const visible = filterNeighbors(query, mode, owned);
  const name = neighbor && handbookName(neighbor.names, language);
  const nt = (text: string) => neighborText(text, language);
  const isZh = language.toLowerCase().startsWith('zh');
  // Player nicknames have no official non-Chinese source; show only translated ones for non-zh locales.
  const playerNicknames = neighbor ? (isZh ? neighbor.playerNicknames : neighbor.playerNicknames.filter((nick) => hasNeighborText(nick, language))).map(nt) : [];
  const recipe = neighbor && cuisineByName.get(neighbor.recipe.names['zh-CN']);
  const friend = neighbor?.friendId ? neighborById.get(neighbor.friendId) : undefined;
  const birthday = neighbor ? daysUntilBirthday(neighbor.birthday.month, neighbor.birthday.day) : 0;

  const detailContent = neighbor && name && (
    <div key={neighbor.id} className="space-y-4">
      <HandbookHero
        name={name}
        icon={neighbor.names['zh-CN']}
        caption={
          isZh
            ? `${neighbor.names.en} · ${neighbor.names['zh-TW']} · ${nt(neighbor.nickname)}`
            : nt(neighbor.nickname)
        }
      >
        <p className="text-sm">
          {neighbor.hobbies
            .map((hobby) => (hobby.endsWith('高手') ? `☆ ${nt(hobby)}` : nt(hobby)))
            .join(' · ')}
        </p>
        {playerNicknames.length > 0 && <p className="text-sm text-text-secondary">{playerNicknames.join(' · ')}</p>}
        <button
          type="button"
          onClick={() => toggle(neighbor.id)}
          aria-pressed={owned.has(neighbor.id)}
          className={handbookControl}
        >
          {t(owned.has(neighbor.id) ? 'handbook.met' : 'handbook.markMet')}
        </button>
      </HandbookHero>

      <HandbookSection title={t('handbook.gifts')}>
        <div className="grid gap-3 md:grid-cols-3">
          {(['love', 'like', 'dislike'] as const).map((kind) => (
            <div
              key={kind}
              className="min-w-0 space-y-2 rounded-[8px] border border-border bg-bg-canvas p-3"
            >
              <h4 className="text-sm font-semibold">{t(`handbook.${kind}`)}</h4>
              {neighbor.gifts[kind]?.map((gift) =>
                gift.kind === 'tag' ? (
                  <div
                    key={gift.name}
                    className="rounded-[6px] border border-border bg-bg-elevated p-2 text-xs"
                  >
                    <p>
                      <strong>{nt(gift.name.replace(/^#/, ''))}</strong> ·{' '}
                      {t('handbook.itemCount', { count: gift.itemCount ?? 0 })}
                    </p>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {gift.preview?.map((itemName, index) => (
                        <span key={`${itemName}-${index}`} title={nt(itemName)}>
                          <HandbookItemIcon name={itemName} size={24} />
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (
                  (() => {
                    // 礼物里本身就可能是可烹饪的料理（如外婆菜饭、竹香苹果冰），
                    // 命中料理库时点一下弹「轻量食谱浮层」，不销毁友邻手册上下文；
                    // 查不到的材料/装饰（苹果、竹子）保持纯展示，不制造假链接。
                    const giftRecipe = cuisineByName.get(gift.name);
                    return (
                      <HandbookLink
                        key={gift.name}
                        icon={gift.name}
                        onClick={giftRecipe ? () => setPeekRecipeId(giftRecipe.id) : undefined}
                      >
                        {nt(gift.name.replace(/^#/, ''))}
                        {giftRecipe ? ` · ${t('handbook.viewRecipe')} ›` : ''}
                      </HandbookLink>
                    );
                  })()
                ),
              )}
            </div>
          ))}
        </div>
        <p className="text-xs text-text-secondary">{t('handbook.giftTags')}</p>
      </HandbookSection>

      <HandbookSection title={t('handbook.signatureRecipe')}>
        <HandbookLink
          icon={neighbor.recipe.names['zh-CN']}
          onClick={recipe ? () => setPeekRecipeId(recipe.id) : undefined}
        >
          {handbookName(neighbor.recipe.names, language)}
          {isZh ? ` · ${neighbor.recipe.names.en}` : ''}
          {recipe ? ` · ${t('handbook.viewRecipe')} ›` : ''}
        </HandbookLink>
      </HandbookSection>

      <HandbookSection title={t('handbook.birthdaySchedule')}>
        <div className="flex flex-wrap gap-3 text-sm">
          <span>
            {t('handbook.birthday', neighbor.birthday)} ·{' '}
            {birthday ? t('handbook.daysUntil', { count: birthday }) : t('handbook.today')}
          </span>
          {neighbor.schedule ? (
            <>
              <span>{t('handbook.out', { time: neighbor.schedule.out })}</span>
              <span>{t('handbook.home', { time: neighbor.schedule.home })}</span>
            </>
          ) : (
            <span className="text-text-secondary">{t('handbook.scheduleUnknown')}</span>
          )}
        </div>
        {neighbor.bestieOutfit && (
          <HandbookLink icon={neighbor.bestieOutfit.names['zh-CN']}>
            {handbookName(neighbor.bestieOutfit.names, language)}
            {isZh ? ` · ${neighbor.bestieOutfit.names.en}` : ''}
          </HandbookLink>
        )}
      </HandbookSection>

      <HandbookSection title={t('handbook.abilities')}>
        <ul className="grid gap-2 sm:grid-cols-2">
          {neighbor.abilities.map((ability) => (
            <li
              key={ability.name}
              className={`rounded-[8px] border p-2.5 text-sm ${ability.common ? 'border-border bg-bg-canvas' : 'border-accent/40 bg-[var(--mp-accent-soft)]'}`}
            >
              <strong>
                Lv.{ability.level} · {nt(ability.name)}
              </strong>
              <p className="mt-0.5 text-xs text-text-secondary">{nt(ability.desc)}</p>
            </li>
          ))}
        </ul>
      </HandbookSection>

      <HandbookSection title={t('handbook.bond')}>
        <ul className="divide-y divide-border rounded-[8px] border border-border bg-bg-canvas">
          {neighbor.bond.map(({ level, unlock }) => {
            const reward = neighbor.rewards.find((r) => r.level === level);
            return (
              <li
                key={level}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="inline-flex w-11 shrink-0 font-semibold tabular-nums text-accent">
                    Lv.{level}
                  </span>
                  <span className="text-text-primary">{neighborBondUnlock(unlock, t, language)}</span>
                </div>
                {reward && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-text-secondary shrink-0">
                    <HandbookItemIcon name={reward.name} size={22} />
                    <span>{nt(reward.name)}</span>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
        {friend && (
          <HandbookLink icon={friend.names['zh-CN']} onClick={() => setId(friend.id)}>
            {t('handbook.friend')} · {handbookName(friend.names, language)} ›
          </HandbookLink>
        )}
      </HandbookSection>

      <HandbookSection title={t('handbook.encounters')}>
        <div className="flex flex-wrap gap-2">
          {neighbor.encounterIsletIds.length ? (
            neighbor.encounterIsletIds.map((isletId) => {
              const islet = isletById.get(isletId);
              return (
                islet && (
                  <HandbookLink
                    key={isletId}
                    onClick={onJumpToStarsea && (() => onJumpToStarsea(isletId))}
                  >
                    {handbookName(islet.names, language)} ›
                  </HandbookLink>
                )
              );
            })
          ) : (
            <p className="text-sm text-text-secondary">{t('handbook.noResults')}</p>
          )}
        </div>
      </HandbookSection>
    </div>
  );

  return (
    <HandbookModal
      open={open}
      onClose={onClose}
      variant={variant}
      backBanner={backBanner}
      navigationBack={navigationBack}
      onBack={!isPage && neighbor ? () => setId(null) : undefined}
      title={isPage ? t('handbook.neighbors', '友邻手册') : t('handbook.neighborsTitle')}
      saveFailed={saveFailed}
      headerExtra={
        isPage ? (
          <HandbookProgressPill
            label={t('handbook.met')}
            current={owned.size}
            total={neighbors.length}
            tone="ok"
          />
        ) : undefined
      }
    >
      {!isPage && detailContent ? (
        detailContent
      ) : (
        <div className="space-y-3">
          <div className="rounded-[10px] border border-border bg-bg-elevated px-3.5 py-3 shadow-[var(--mp-card-shadow)] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
              <HandbookSearch
                value={query}
                onChange={setQuery}
                placeholder={isPage ? t('handbook.neighborSearchPlaceholder') : undefined}
              />
              <HandbookChoice
                value={mode}
                label={t('handbook.progress')}
                onChange={setMode}
                options={[
                  { id: 'all', label: `${t('handbook.all')} ${neighbors.length}` },
                  { id: 'missing', label: `${t('handbook.unmet')} ${neighbors.length - owned.size}` },
                  { id: 'owned', label: `${t('handbook.met')} ${owned.size}` },
                ]}
              />
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {visible.length > 0 && (
                <button
                  type="button"
                  className="mp-btn mp-btn-sm"
                  onClick={() =>
                    mark(
                      visible.map((item) => item.id),
                      visible.some((item) => !owned.has(item.id)),
                    )
                  }
                >
                  {t(
                    visible.every((item) => owned.has(item.id))
                      ? 'handbook.unmarkAll'
                      : 'handbook.markAll',
                  )}
                </button>
              )}
              <HandbookLayoutToggle value={layout} onChange={setLayout} />
            </div>
          </div>

          {visible.length ? (
            layout === 'list' ? (
              <NeighborListView
                items={visible}
                owned={owned}
                language={language}
                onSelect={setId}
                onToggle={toggle}
              />
            ) : (
              <NeighborGridView
                items={visible}
                owned={owned}
                language={language}
                onSelect={setId}
                onToggle={toggle}
              />
            )
          ) : (
            <p className="py-10 text-center text-sm text-text-secondary">{t('handbook.noResults')}</p>
          )}
        </div>
      )}

      {isPage && detailContent && name && (
        <DialogFrame
          open
          onClose={() => setId(null)}
          title={name}
          width={760}
          closeLabel={t('common.close')}
        >
          {detailContent}
        </DialogFrame>
      )}
      <RecipePeekCard
        recipeId={peekRecipeId}
        onClose={() => setPeekRecipeId(null)}
        onOpenWorkbench={
          onJumpToRecipe
            ? (recipeId) => {
                setPeekRecipeId(null);
                onJumpToRecipe(recipeId);
              }
            : undefined
        }
      />
    </HandbookModal>
  );
}
