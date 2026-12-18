import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WORKBENCH_PROGRESS_RELOAD_EVENT } from '@/hooks/useSaveWorkbenchProgress';
import { getRecipeName, LEGACY_RECIPE_ID_MAP } from '@/utils/cuisineRecipes';
import { CROP_CATALOG, type CropDef } from '@/utils/cropPlanting';
import { cropDetails, dreamcrownNotes, recipesForCrop } from '@/utils/handbookCrops';
import { isVietnameseLanguage, localizedItemName, readKnownProgress } from '@/utils/handbook';
import { cuisineById } from '@/utils/handbookCooking';
import { localizeFlowerText } from '@/utils/handbookFlowers';
import { HandbookItemIcon } from './HandbookItemIcon';
import { HandbookHero, HandbookLink, HandbookSection, handbookControl } from './HandbookUI';

const recipeIds = new Set([...cuisineById.keys(), ...Object.keys(LEGACY_RECIPE_ID_MAP)]);

function PlantingGrid({ names, label }: { names: string[]; label: string }) {
  return (
    <figure className="w-fit space-y-2 rounded-lg bg-bg-secondary p-3">
      <figcaption className="text-xs font-semibold">{label}</figcaption>
      <div className="grid grid-cols-3 gap-1" role="img" aria-label={names.join(' · ')}>
        {names.map((name, index) => <HandbookItemIcon key={index} name={name} size={39} />)}
      </div>
    </figure>
  );
}

interface Props {
  crop: CropDef;
  owned: ReadonlySet<number>;
  onToggle: (id: number) => void;
  onRadiant: () => void;
  onRecipe?: (id: string) => void;
}

type NoteLocale = 'zh-TW' | 'en' | 'ja' | 'ko' | 'vi';

const DREAMCROWN_NOTES_LOCALES: Readonly<Record<NoteLocale, Readonly<Record<string, { title: string; body: string }>>>> = {
  'zh-TW': {
    bountiful: {
      title: '同種相鄰 → 豐碩',
      body: '周圍種植同種作物更容易長出豐碩作物。每日澆水的同種作物田在成熟時，有機會結出體型巨大的豐碩果實。',
    },
    odd: {
      title: '混種相鄰 → 奇異',
      body: '周圍混種不同作物更容易長出奇異作物。每日澆水的混種田在成熟時，有機會結出外型或顏色奇特的奇異果實。',
    },
    'community-dig': {
      title: '用鏟子挖起突變植株',
      body: '豐碩與奇異植株需用鏟子挖起收進背包再移植拼擺；直接採摘只會獲得果實而失去植株。',
    },
    'community-dreamcrown': {
      title: '夢幻果王種植方法',
      body: '將 1 株同種豐碩與 1 株同種奇異相鄰擺放，周圍補種普通同種幼苗並每日澆水，即有機會長出夢幻果王。成功時佔據 4 格（2×2）並消耗原本的豐碩與奇異植株（部分攻略記載需 2×2 或 2×3 佈局與種植 6 級）。',
    },
    'community-stunted': {
      title: '瘦小作物來源',
      body: '依玩家社群經驗，缺乏澆水可能使作物退化為瘦小形態。遊戲內亦提示：適時澆水能讓作物更具活力。',
    },
  },
  en: {
    bountiful: {
      title: 'Same-crop planting → Plump',
      body: 'Planting the same crop in adjacent tiles raises the chance of Plump crops. Watering a same-crop patch daily can yield oversized Plump fruits at harvest.',
    },
    odd: {
      title: 'Mixed-crop planting → Strange',
      body: 'Mixing different crops in adjacent tiles raises the chance of Strange crops. Watering a mixed patch daily can yield unusual colors or shapes at harvest.',
    },
    'community-dig': {
      title: 'Dig up mutant plants with a shovel',
      body: 'Dig up Plump and Strange plants with a shovel to store them before arranging a Dreamcrown layout; harvesting directly collects the fruit and removes the plant.',
    },
    'community-dreamcrown': {
      title: 'Growing Dreamcrown crops',
      body: 'Place one Plump plant and one Strange plant of the same crop side by side, surround them with normal seedlings of that crop, and water daily for a chance to grow a Dreamcrown crop. It occupies a 2×2 (4-tile) space and consumes the parent Plump and Strange plants (requires Planting Lv. 6; guides note 2×2 or 2×3 layouts).',
    },
    'community-stunted': {
      title: 'How Stunted crops occur',
      body: 'Community testing indicates skipping watering can downgrade crops into Stunted variants. The game also reminds you that regular watering keeps crops vigorous.',
    },
  },
  ja: {
    bountiful: {
      title: '同種隣接 → 大きな作物',
      body: '同じ作物を隣接して植えると「大きな作物」が出やすくなります。毎日水やりした同種畑では、収穫時に大きな実がなることがあります。',
    },
    odd: {
      title: '混植隣接 → 変わった作物',
      body: '異なる作物を混ぜて隣接させると「変わった作物」が出やすくなります。毎日水やりした混植畑では、色や形が珍しい実がなることがあります。',
    },
    'community-dig': {
      title: '変異株はスコップで掘り起こす',
      body: '大きな株・変わった株はそのまま収穫せず、スコップで掘り起こしてバッグに保管してから配置しましょう。直接収穫すると実だけになり株が失われます。',
    },
    'community-dreamcrown': {
      title: '夢幻の王様作物の育て方',
      body: '同種の「大きな株」と「変わった株」を隣り合わせに配置し、周囲に同じ作物の通常苗を植えて毎日水やりすると、夢幻の王様作物に育つことがあります。成功すると 2×2（4 マス）を占有し元の変異株を消費します（栽培 Lv.6 が必要）。',
    },
    'community-stunted': {
      title: '小さな作物の発生条件',
      body: 'コミュニティ検証によると、水やり不足で「小さな作物」に劣化する場合があります。ゲーム内でもこまめな水やりが推奨されています。',
    },
  },
  ko: {
    bountiful: {
      title: '동종 인접 → 풍성한 작물',
      body: '같은 작물을 나란히 심으면 풍성한 작물이 나올 확률이 높아집니다. 매일 물을 준 동종 밭에서 수확 시 큼직한 풍성한 열매가 열릴 수 있습니다.',
    },
    odd: {
      title: '혼합 재배 → 특이한 작물',
      body: '서로 다른 작물을 섞어 심으면 특이한 작물이 나올 확률이 높아집니다. 매일 물을 준 혼합 밭에서 독특한 색이나 모양의 열매가 열릴 수 있습니다.',
    },
    'community-dig': {
      title: '변이 작물은 삽으로 캐내기',
      body: '풍성한·특이한 작물은 바로 수확하지 말고 삽으로 캐내 가방에 보관한 뒤 배치하세요. 직접 수확하면 열매만 얻고 작물이 사라집니다.',
    },
    'community-dreamcrown': {
      title: '환상 대왕 작물 재배법',
      body: '같은 작물의 풍성한·특이한 그루를 나란히 두고 주변에 일반 모종을 심어 매일 물을 주면 환상 대왕 작물로 자랄 수 있습니다. 성공 시 2×2(4칸)를 차지하며 기존 변이 그루를 소모합니다(재배 Lv.6 필요).',
    },
    'community-stunted': {
      title: '비실한 작물 발생 원인',
      body: '커뮤니티 경험상 물주기가 부족하면 비실한 작물로 퇴화할 수 있습니다. 게임 내에서도 꾸준한 물주기를 권장합니다.',
    },
  },
  vi: {
    bountiful: {
      title: 'Trồng cùng loại → Tươi Tốt',
      body: 'Trồng cùng một loại cây xung quanh sẽ dễ ra cây Tươi Tốt hơn. Ruộng trồng cùng loại được tưới nước mỗi ngày khi chín có khả năng mọc ra quả Tươi Tốt kích thước lớn.',
    },
    odd: {
      title: 'Trồng xen kẽ → Kỳ Dị',
      body: 'Trồng xen kẽ nhiều loại cây khác nhau xung quanh sẽ dễ ra cây Kỳ Dị hơn. Ruộng trồng xen kẽ được tưới nước mỗi ngày khi chín có khả năng ra quả Kỳ Dị có màu sắc hoặc hình dáng lạ.',
    },
    'community-dig': {
      title: 'Dùng xẻng đào cây đột biến',
      body: 'Cây Tươi Tốt và Kỳ Dị cần dùng xẻng đào cất vào túi rồi mới mang đi trồng ghép; nếu hái trực tiếp sẽ chỉ nhận quả và mất cây.',
    },
    'community-dreamcrown': {
      title: 'Cách trồng Vua Mộng Ảo',
      body: 'Ghép 1 cây Tươi Tốt và 1 cây Kỳ Dị cùng loại ở hai ô kề nhau, trồng bổ sung cây giống thường cùng loại xung quanh và tưới nước mỗi ngày để có cơ hội mọc Vua Mộng Ảo. Khi thành công, Vua Mộng Ảo chiếm 4 ô (2×2) và tiêu hao cây Tươi Tốt, Kỳ Dị ban đầu (một số hướng dẫn ghi nhận bố cục 2×2 hoặc 2×3 và yêu cầu Trồng trọt cấp 6).',
    },
    'community-stunted': {
      title: 'Nguồn gốc cây Nhỏ Còm',
      body: 'Theo kinh nghiệm cộng đồng, thiếu nước tưới có thể khiến cây thoái hóa thành dạng Nhỏ Còm. Trong game cũng nhắc: tưới nước hợp lý giúp cây trồng tràn đầy sức sống hơn.',
    },
  },
};

function resolveNoteLocale(language: string): NoteLocale | null {
  const lower = language.toLowerCase();
  if (lower === 'zh-cn') return null;
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') return 'zh-TW';
  if (lower.startsWith('zh')) return null;
  if (isVietnameseLanguage(language)) return 'vi';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  return 'en';
}

export function CropHandbookDetail({ crop, owned, onToggle, onRadiant, onRecipe }: Props) {
  const { t, i18n } = useTranslation();
  const [, setRecipeRev] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onReload = (event: Event) => {
      if ((event as CustomEvent<string>).detail === 'maapetit-cuisine-owned-v1') {
        setRecipeRev((rev) => rev + 1);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === 'maapetit-cuisine-owned-v1') {
        setRecipeRev((rev) => rev + 1);
      }
    };
    window.addEventListener(WORKBENCH_PROGRESS_RELOAD_EVENT, onReload);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(WORKBENCH_PROGRESS_RELOAD_EVENT, onReload);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  const lang = i18n.language || 'zh-CN';
  const isZh = lang.toLowerCase().startsWith('zh');
  const noteLocale = resolveNoteLocale(lang);
  const detail = cropDetails[crop.seedId];
  const knownRecipes = readKnownProgress('maapetit-cuisine-owned-v1', recipeIds);
  for (const [oldId, id] of Object.entries(LEGACY_RECIPE_ID_MAP)) {
    if (knownRecipes.has(oldId)) knownRecipes.add(id);
  }
  const recipes = recipesForCrop(crop.seedId);
  if (!detail) return null;
  const seedName = localizedItemName(detail.seedName, detail.seedEnName, i18n.language);
  const getFruit = (tier: string) => crop.fruits.find((fruit) => fruit.id === detail.fruits[tier]);
  const normal = getFruit('normal');
  const dream = getFruit('dreamcrown');
  const odd = getFruit('odd');
  const bountiful = getFruit('bountiful');
  const mixed = CROP_CATALOG.filter((entry) => entry.seedId !== crop.seedId).slice(0, 8)
    .map((entry) => cropDetails[entry.seedId]?.seedName ?? entry.name);
  mixed.splice(4, 0, detail.seedName);
  const guideIds = ['bountiful', 'odd', 'community-dig', 'community-dreamcrown', 'community-stunted'];
  return (
    <div className="space-y-4">
      <HandbookHero name={localizedItemName(crop.name, detail.enName, lang)} icon={crop.name}
        caption={isZh ? [crop.name, detail.twName, detail.enName].filter(Boolean).join(' · ') : undefined}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {dream && <HandbookItemIcon name={dream.name} size={38} />}
          <span>{detail.seasonRaw === '1,12' ? t('handbook.labels.yearRound') : detail.seasonRaw} · {t('handbook.harvestRounds', { count: crop.rounds })}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {normal && <button type="button" className={handbookControl} aria-pressed={owned.has(normal.id)} onClick={() => onToggle(normal.id)}>
            {t(owned.has(normal.id) ? 'handbook.planted' : 'handbook.markPlanted')}
          </button>}
          {dream && <button type="button" className={handbookControl} aria-pressed={owned.has(dream.id)} onClick={() => onToggle(dream.id)}>
            {t(owned.has(dream.id) ? 'handbook.dreamOwned' : 'handbook.markDream')}
          </button>}
          <button type="button" className={handbookControl} onClick={onRadiant}>{t('handbook.toRadiant')}</button>
        </div>
      </HandbookHero>
      <HandbookSection title={t('handbook.dreamGuide')}>
        <ol className="space-y-4 text-sm">
          <li>
            <h4 className="font-semibold">1. {t('handbook.dreamStepOne')}</h4>
            <div className="mt-2 flex flex-wrap gap-3">
              <PlantingGrid label={t('handbook.sameCrop')} names={Array<string>(9).fill(detail.seedName)} />
              <PlantingGrid label={t('handbook.mixedCrop')} names={mixed} />
            </div>
          </li>
          <li>
            <h4 className="font-semibold">2. {t('handbook.dreamStepTwo')}</h4>
            <PlantingGrid label={t('handbook.adjacent')} names={[
              detail.seedName, bountiful?.name ?? crop.name, detail.seedName,
              detail.seedName, odd?.name ?? crop.name, detail.seedName,
            ]} />
          </li>
          <li>
            <h4 className="font-semibold">3. {t('handbook.dreamStepThree')}</h4>
            <p className="flex flex-wrap items-center gap-2 text-text-secondary">
              {dream && <HandbookItemIcon name={dream.name} size={42} />}
              {t('handbook.dreamSpace', { price: crop.kingPrice })}
            </p>
          </li>
        </ol>
        <details>
          <summary className="cursor-pointer text-sm font-medium">{t('handbook.guideSources')}</summary>
          {dreamcrownNotes.filter((entry) => guideIds.includes(entry.id)).map((entry) => {
            const locNote = noteLocale ? DREAMCROWN_NOTES_LOCALES[noteLocale][entry.id] : undefined;
            return (
              <p className="mt-2 text-xs text-text-secondary" key={entry.id}>
                {locNote ? `${locNote.title} · ${locNote.body}` : `${entry.title} · ${entry.body}`}
              </p>
            );
          })}
        </details>
      </HandbookSection>
      <HandbookSection title={t('handbook.cropInfo')}>
        <HandbookLink icon={detail.seedName}>
          {seedName}
          {isZh && seedName !== detail.seedEnName ? ` · ${detail.seedEnName}` : ''}
        </HandbookLink>
        {detail.seedShop.map((shop) => (
          <p className="text-sm" key={shop.name}>
            {localizeFlowerText(shop.name, t, i18n.language) ?? shop.name} · {shop.prices.join(' / ')}{' '}
            {localizeFlowerText(shop.currency, t, i18n.language) ?? shop.currency}
          </p>
        ))}
        <p className="text-sm text-text-secondary">{t('handbook.cropMetrics', { stages: crop.stages, rounds: crop.rounds, fruits: detail.maxFruits })}</p>
        <p className="text-xs text-text-secondary">{t('handbook.stagesHint')}</p>
      </HandbookSection>
      <HandbookSection title={`${t('handbook.cropRecipes')} · ${recipes.length}`}>
        <div className="flex flex-wrap gap-2">
          {recipes.map((recipe) => <HandbookLink key={recipe.id} icon={recipe.name} onClick={onRecipe && (() => onRecipe(recipe.id))}>
            {getRecipeName(recipe)} {knownRecipes.has(recipe.id) && '✓'}
          </HandbookLink>)}
        </div>
      </HandbookSection>
    </div>
  );
}
