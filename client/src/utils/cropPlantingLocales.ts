/**
 * Traditional Chinese (zh-TW), Japanese (ja-JP), and Korean (ko-KR) localization
 * tables for the Crop Planting, Compost N-P-K, Market Profit, and Lv.1–12 Roadmap
 * workbench. Simplified Chinese (zh-CN), English (en-US), and Vietnamese (vi-VN)
 * live directly in cropPlanting.ts / cropPlantingData.ts.
 */
import type { FertilizerId, MutantColorTag } from './cropPlanting';

export type ExtraCropLocale = 'zh-TW' | 'ja' | 'ko';

export function resolveExtraCropLocale(language: string): ExtraCropLocale | null {
  const lower = (language || '').toLowerCase();
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') return 'zh-TW';
  if (lower.startsWith('ja')) return 'ja';
  if (lower.startsWith('ko')) return 'ko';
  return null;
}

export const EXTRA_COLOR_TAG_LABELS: Record<ExtraCropLocale, Record<MutantColorTag, string>> = {
  'zh-TW': {
    变异红: '變異紅',
    变异黄: '變異黃',
    变异绿: '變異綠',
    变异青: '變異青',
    变异蓝: '變異藍',
    变异紫: '變異紫',
  },
  ja: {
    变异红: '変異レッド',
    变异黄: '変異イエロー',
    变异绿: '変異グリーン',
    变异青: '変異シアン',
    变异蓝: '変異ブルー',
    变异紫: '変異パープル',
  },
  ko: {
    变异红: '변이 레드',
    变异黄: '변이 옐로우',
    变异绿: '변이 그린',
    变异青: '변이 시안',
    变异蓝: '변이 블루',
    变异紫: '변이 퍼플',
  },
};

/** Fallback localized names for generic shrubs/saplings referenced in inducing plant lists. */
export const PLANT_NAME_FALLBACKS: Record<'en' | 'zh-TW' | 'ja' | 'ko' | 'vi', Readonly<Record<string, string>>> = {
  en: {
    中灌木丛: 'Medium Bush',
    南天竹丛: 'Nandina Bush',
    南天竹丛苗: 'Nandina Bush Sapling',
    塔法花树: 'Taffeh Blossom Tree',
    大灌木丛: 'Large Bush',
    奇异卷心菜丛: 'Strange Cabbage Bush',
    小南天竹丛: 'Small Nandina Bush',
    小栀子花丛: 'Small Gardenia Bush',
    小灌木丛: 'Small Bush',
    山莓丛: 'Raspberry Bush',
    杉树: 'Cedar Tree',
    杜鹃花丛: 'Azalea Bush',
    栀子花丛苗: 'Gardenia Bush Sapling',
    沙漠玫瑰丛: 'Desert Rose Bush',
    灌木丛: 'Bush',
    禾夏花树: 'Hexia Blossom Tree',
    苹果树: 'Apple Tree',
    超大灌木丛: 'Giant Bush',
    银杏树: 'Ginkgo Tree',
    鹤望兰丛: 'Bird of Paradise Bush',
  },
  'zh-TW': {
    中灌木丛: '中灌木叢',
    南天竹丛: '南天竹叢',
    南天竹丛苗: '南天竹叢苗',
    塔法花树: '塔法花樹',
    大灌木丛: '大灌木叢',
    奇异卷心菜丛: '奇異高麗菜叢',
    小南天竹丛: '小南天竹叢',
    小栀子花丛: '小梔子花叢',
    小灌木丛: '小灌木叢',
    山莓丛: '山莓叢',
    杉树: '杉樹',
    杜鹃花丛: '杜鵑花叢',
    栀子花丛苗: '梔子花叢苗',
    沙漠玫瑰丛: '沙漠玫瑰叢',
    灌木丛: '灌木叢',
    禾夏花树: '禾夏花樹',
    苹果树: '蘋果樹',
    超大灌木丛: '超大灌木叢',
    银杏树: '銀杏樹',
    鹤望兰丛: '天堂鳥叢',
  },
  ja: {
    中灌木丛: '中くらいの低木',
    南天竹丛: 'ナンテンの茂み',
    南天竹丛苗: 'ナンテンの苗木',
    塔法花树: 'タッファの花木',
    大灌木丛: '大きな低木',
    奇异卷心菜丛: '変わったキャベツの茂み',
    小南天竹丛: '小さなナンテンの茂み',
    小栀子花丛: '小さなクチナシの茂み',
    小灌木丛: '小さな低木',
    山莓丛: 'キイチゴの茂み',
    杉树: 'スギの木',
    杜鹃花丛: 'ツツジの茂み',
    栀子花丛苗: 'クチナシの苗木',
    沙漠玫瑰丛: '砂漠のバラの茂み',
    灌木丛: '低木',
    禾夏花树: 'ヘシャの花木',
    苹果树: 'リンゴの木',
    超大灌木丛: '特大の低木',
    银杏树: 'イチョウの木',
    鹤望兰丛: 'ゴクラクチョウカの茂み',
  },
  ko: {
    中灌木丛: '중형 관목',
    南天竹丛: '남천 덤불',
    南天竹丛苗: '남천 덤불 묘목',
    塔法花树: '타파 꽃나무',
    大灌木丛: '대형 관목',
    奇异卷心菜丛: '특이한 양배추 덤불',
    小南天竹丛: '작은 남천 덤불',
    小栀子花丛: '작은 치자나무 덤불',
    小灌木丛: '소형 관목',
    山莓丛: '산딸기 덤불',
    杉树: '삼나무',
    杜鹃花丛: '진달래 덤불',
    栀子花丛苗: '치자나무 덤불 묘목',
    沙漠玫瑰丛: '사막장미 덤불',
    灌木丛: '관목',
    禾夏花树: '헤샤 꽃나무',
    苹果树: '사과나무',
    超大灌木丛: '초대형 관목',
    银杏树: '은행나무',
    鹤望兰丛: '극락조화 덤불',
  },
  vi: {
    中灌木丛: 'Bụi cây vừa',
    南天竹丛: 'Bụi Nam Thiên Trúc',
    南天竹丛苗: 'Cây giống Nam Thiên Trúc',
    塔法花树: 'Cây hoa Taffeh',
    大灌木丛: 'Bụi cây lớn',
    奇异卷心菜丛: 'Bụi Bắp Cải Kỳ Dị',
    小南天竹丛: 'Bụi Nam Thiên Trúc nhỏ',
    小栀子花丛: 'Bụi Hoa Dành Dành nhỏ',
    小灌木丛: 'Bụi cây nhỏ',
    山莓丛: 'Bụi Mâm Xôi',
    杉树: 'Cây Sam',
    杜鹃花丛: 'Bụi Hoa Đỗ Quyên',
    栀子花丛苗: 'Cây giống Hoa Dành Dành',
    沙漠玫瑰丛: 'Bụi Hồng Sa Mạc',
    灌木丛: 'Bụi cây',
    禾夏花树: 'Cây hoa Hexia',
    苹果树: 'Cây Táo',
    超大灌木丛: 'Bụi cây đại',
    银杏树: 'Cây Ngân Hạnh',
    鹤望兰丛: 'Bụi Thiên Điểu',
  },
};

export interface ExtraFertilizerTypeText {
  name: string;
  condSummary: string;
  effect: string;
  pitfall: string;
}

export const EXTRA_FERTILIZER_TYPES: Record<ExtraCropLocale, Record<FertilizerId, ExtraFertilizerTypeText>> = {
  'zh-TW': {
    PROLIFIC: {
      name: '碩果累累肥',
      condSummary: '基礎權重 50%（未觸發提質或速生條件時佔比最高）',
      effect: '產量分 +60，顯著提升單株結出多顆果實的機率',
      pitfall: '對「豐碩作物」與「夢幻／煥彩果王」無效（固定僅產出 1 顆）',
    },
    SUPERIOR: {
      name: '精品提質肥',
      condSummary: '隱藏門檻：氮 N ≥ 8 且 鉀 K ≥ 2 → 額外 +20%（優先級最高）',
      effect: '品質分 +100，滿澆水時將金色 3 星機率從 4% 翻倍至 8%',
      pitfall: '每茬作物全生長週期僅能施 1 次肥，衝金星／果王首選',
    },
    FASTER: {
      name: '速生促根肥',
      condSummary: '隱藏門檻：磷 P ≥ 6 且 鉀 K ≥ 2 → 額外 +20%（僅未觸發提質時生效）',
      effect: '縮短 1 天成熟週期，並自動補齊跳過那一天的 1000 品質分',
      pitfall: '對 5 種單日成熟作物（小麥／水稻／辣椒／大蒜／火龍果）完全無效',
    },
  },
  ja: {
    PROLIFIC: {
      name: '豊作肥料',
      condSummary: '基本ウェイト 50%（品質向上・速成の条件を満たさない場合に最大）',
      effect: '収穫量スコア +60、1 株から複数の実がなる確率を大幅アップ',
      pitfall: '「大きな作物」および「夢幻・輝く王様作物」には無効（常に 1 個のみ収穫）',
    },
    SUPERIOR: {
      name: '上質肥料',
      condSummary: '隠し条件：N ≥ 8 かつ K ≥ 2 → 追加 +20%（最優先）',
      effect: '品質スコア +100、毎日水やり時の金★3 確率を 4% から 8% へ倍増',
      pitfall: '1 回の栽培につき施肥は 1 回のみ。金品質・王様狙いの最有力候補',
    },
    FASTER: {
      name: '速成肥料',
      condSummary: '隠し条件：P ≥ 6 かつ K ≥ 2 → 追加 +20%（上質条件未達成時のみ発動）',
      effect: '成熟日数を 1 日短縮し、短縮分の品質スコア +1000 を自動補填',
      pitfall: '1 日成熟の 5 作物（小麦・米・トウガラシ・ニンニク・ドラゴンフルーツ）には無効',
    },
  },
  ko: {
    PROLIFIC: {
      name: '풍작 비료',
      condSummary: '기본 가중치 50%(고급·속성 조건 미충족 시 가장 높은 비중)',
      effect: '수확량 점수 +60, 한 그루에서 여러 열매가 맺힐 확률 크게 증가',
      pitfall: '「풍성한 작물」과 「환상·빛나는 대왕 작물」에는 효과 없음(항상 1개 수확)',
    },
    SUPERIOR: {
      name: '고급 비료',
      condSummary: '숨은 조건: N ≥ 8 및 K ≥ 2 → 추가 +20%(최우선 적용)',
      effect: '품질 점수 +100, 충분한 물주기 시 금색 3성 확률을 4%에서 8%로 2배 상승',
      pitfall: '작물 1회 재배당 1번만 시비 가능. 금별·대왕 작물 노릴 때 최우선 추천',
    },
    FASTER: {
      name: '속성 비료',
      condSummary: '숨은 조건: P ≥ 6 및 K ≥ 2 → 추가 +20%(고급 조건 미발동 시에만 적용)',
      effect: '성장 기간 1일 단축 및 단축된 하루치 품질 점수 +1000 자동 보정',
      pitfall: '단일 성숙 작물 5종(밀·벼·고추·마늘·용과)에는 효과 없음',
    },
  },
};

export interface ExtraFertilizerMaterialText {
  name: string;
  examples: string;
}

export const EXTRA_FERTILIZER_MATERIALS: Record<ExtraCropLocale, Record<string, ExtraFertilizerMaterialText>> = {
  'zh-TW': {
    withered: { name: '枯萎苗 / 神祕菜餚', examples: '多茬作物收 3 茬後的枯萎苗（N/P/K 全 +5 萬能素材！）' },
    grass: { name: '雜草 / 野草', examples: '星球雜草、緹卡除草箱每日領草（補鉀 K 最划算！）' },
    bush: { name: '灌木', examples: '各類灌木植株（提供鉀 K，且數量分比雜草高 4 倍）' },
    tree: { name: '樹木', examples: '普通果樹／樹苗（高鉀 K 原料）' },
    crop_fruit: { name: '作物果實 / 水果', examples: '瘦小／普通作物、樹上搖下的蘋果／李子／芒果（高氮 N）' },
    mushroom: { name: '蘑菇', examples: '野外採集的各類蘑菇（高氮 N）' },
    wood_flower_ore: { name: '木材 / 花朵 / 礦產', examples: '碎木、多餘普通花朵、常見石料（低氮 N 補分）' },
    resin: { name: '樹膠', examples: '敲樹掉落的樹膠（低氮 N 但數量分極高）' },
    fish_bug_sea: { name: '魚類 / 昆蟲 / 趕海生物', examples: '多餘低星魚、昆蟲、螃蟹貝類（最高磷 P + 高數量分）' },
    beach_shell: { name: '沙灘拾取物（貝殼等）', examples: '海邊隨手撿的貝殼／海星（零成本補磷 P）' },
  },
  ja: {
    withered: { name: '枯れた苗 / 謎の料理', examples: '連作 3 回収穫後の枯れた苗（N/P/K すべて +5 の万能素材！）' },
    grass: { name: '雑草 / 野草', examples: '惑星の雑草・ティカの除草ボックス（K 補充が最安！）' },
    bush: { name: '低木', examples: '各種低木（K を供給し、量スコアが雑草の 4 倍）' },
    tree: { name: '木', examples: '通常の果樹・苗木（高 K 素材）' },
    crop_fruit: { name: '作物 / 果物', examples: '小さな／通常の作物、リンゴ・スモモ・マンゴー（高 N）' },
    mushroom: { name: 'キノコ', examples: 'フィールド採集の各種キノコ（高 N）' },
    wood_flower_ore: { name: '木材 / 花 / 鉱石', examples: '木片、余った通常の花、石材（低 N のスコア調整用）' },
    resin: { name: '樹液', examples: '木を叩いて落ちる樹液（低 N だが量スコアが非常に高い）' },
    fish_bug_sea: { name: '魚 / 虫 / 潮干狩りの生き物', examples: '余った低レア魚・虫・カニや貝（最高 P + 高量スコア）' },
    beach_shell: { name: '砂浜の拾い物（貝殻など）', examples: '浜辺で拾える貝殻・ヒトデ（コスト 0 の P 補充）' },
  },
  ko: {
    withered: { name: '시든 모종 / 수수께끼 요리', examples: '3회 수확 후 시든 모종(N/P/K 모두 +5 만능 재료!)' },
    grass: { name: '잡초 / 들풀', examples: '플래닛 잡초, 티카 제초 상자(가장 저렴한 K 공급원!)' },
    bush: { name: '관목', examples: '각종 관목(K 공급, 수량 점수가 잡초의 4배)' },
    tree: { name: '나무', examples: '일반 과일나무·묘목(고 K 재료)' },
    crop_fruit: { name: '작물 열매 / 과일', examples: '비실한·일반 작물, 사과·자두·망고(고 N)' },
    mushroom: { name: '버섯', examples: '야외 채집 버섯류(고 N)' },
    wood_flower_ore: { name: '목재 / 꽃 / 광석', examples: '나무 조각, 남는 일반 꽃, 돌(저 N 점수 채우기)' },
    resin: { name: '수액', examples: '나무를 두드려 얻는 수액(저 N이지만 수량 점수 매우 높음)' },
    fish_bug_sea: { name: '물고기 / 곤충 / 갯벌 생물', examples: '남는 저성급 물고기·곤충·게·조개(최고 P + 높은 수량 점수)' },
    beach_shell: { name: '해변 채집물(조개껍데기 등)', examples: '해변에서 줍는 조개·불가사리(무비용 P 보충)' },
  },
};

export interface ExtraComboText {
  title: string;
  note: string;
}

export const EXTRA_FERTILIZER_COMBOS: Record<ExtraCropLocale, Record<string, ExtraComboText>> = {
  'zh-TW': {
    'sup-withered': {
      title: '枯萎苗萬能省心法',
      note: '2 棵枯萎苗直接拉滿 N=10 & K=10（觸發提質 +20%），再用普通作物補分。',
    },
    'sup-crop-weed': {
      title: '普通果實 + 雜草（零稀有料）',
      note: '8 個普通作物／水果湊齊 N=8，配 4 棵雜草（緹卡除草箱免費領）湊齊 K=2，剛好 10 分起手！',
    },
    'sup-rank1': {
      title: '良品質果實少次湊大檔',
      note: '良品質果實每顆給 N=2 且計 5 分，4 顆即可達標 N=8，搭配 4 棵雜草迅速湊齊高檔位。',
    },
    'fast-fish-weed': {
      title: '普通魚／蟲 + 雜草（釣魚順手產肥）',
      note: '3 條普通魚／昆蟲／趕海生物湊齊 P=6，配 4 棵雜草湊齊 K=2（避免投入高氮果實搶走提質優先權）。',
    },
    'fast-withered-fish': {
      title: '1 枯萎苗 + 普通魚精準卡閾',
      note: '利用 1 棵枯萎苗提供 N=5/P=5/K=5（低於 N=8 不誤觸提質），再補 1 條普通魚達 P=7 觸發速生 +20%！',
    },
    'fast-beach': {
      title: '海邊拾取貝殼 + 雜草（零成本）',
      note: '12 個海灘貝殼（P=6）配 4 棵雜草（K=2），全程免費拾取即可觸發速生 +20%。',
    },
    'prolific-wood': {
      title: '木材／普通花朵純湊分法',
      note: '不混入 K≥2 的草木，直接用碎木、多餘花朵或普通石料湊滿分數，穩享 50% 碩果基礎佔比。',
    },
    'prolific-resin': {
      title: '普通樹膠 + 碎木少件省心法',
      note: '普通樹膠每份計 3 分且 K=0，全程純普通料即可用不到 30 個材料輕鬆湊滿高檔位，穩享 50% 碩果佔比。',
    },
    'prolific-weed-only': {
      title: '純雜草清空除草箱法',
      note: '純投入雜草（N=0, P=0）不會觸發另外兩種肥料加權，順手消耗緹卡除草箱存貨。',
    },
  },
  ja: {
    'sup-withered': {
      title: '枯れた苗 万能コンボ',
      note: '枯れた苗 2 本で N=10 & K=10（上質 +20%）を満たし、残りのスコアを通常作物で補います。',
    },
    'sup-crop-weed': {
      title: '通常作物 + 雑草（レア素材なし）',
      note: '通常作物・果物 8 個（N=8）+ 雑草 4 本（K=2）でスコア 10 ちょうどから上質 +20% を発動できます。',
    },
    'sup-rank1': {
      title: '良品質作物で高ティア速成',
      note: '良品質の果実は 1 個で N=2・スコア 5。4 個 + 雑草 4 本で高袋数ティアを素早く満たせます。',
    },
    'fast-fish-weed': {
      title: '通常魚・虫 + 雑草',
      note: '通常の魚・虫・潮干狩りの生き物 3 匹（P=6）+ 雑草 4 本（K=2）。高 N 素材を避けて速成 +20% を発動します。',
    },
    'fast-withered-fish': {
      title: '枯れた苗 1 + 通常魚（しきい値調整）',
      note: '枯れた苗 1 本（N=5/P=5/K=5、N<8 で上質を回避）+ 通常魚 1 匹で P=7 に到達し速成 +20% を発動します。',
    },
    'fast-beach': {
      title: '砂浜の貝殻 + 雑草（コスト 0）',
      note: '貝殻 12 個（P=6）+ 雑草 4 本（K=2）で完全無料のまま速成 +20% を発動できます。',
    },
    'prolific-wood': {
      title: '木材・花のみ（K なし）',
      note: 'K≥2 にならないよう木材や余った花だけでスコアを稼ぎ、豊作の基本割合 50% を維持します。',
    },
    'prolific-resin': {
      title: '通常樹液 + 木材（少数投入）',
      note: '通常の樹液は K=0 で 3 点分になるため、30 個未満の通常素材だけで高ティアを達成しつつ豊作 50% を維持できます。',
    },
    'prolific-weed-only': {
      title: '雑草のみ（除草ボックス消化）',
      note: '雑草のみ（N=0, P=0）で他ボーナスを発動させず、ティカの除草ボックス在庫を消化します。',
    },
  },
  ko: {
    'sup-withered': {
      title: '시든 모종 만능 조합',
      note: '시든 모종 2개로 N=10 & K=10(고급 +20%)을 바로 채우고 일반 작물로 점수를 보충합니다.',
    },
    'sup-crop-weed': {
      title: '일반 열매 + 잡초(희귀 재료 0)',
      note: '일반 작물·과일 8개(N=8) + 잡초 4개(K=2)로 정확히 10점에서 고급 +20%를 발동합니다.',
    },
    'sup-rank1': {
      title: '양호 등급 열매 대량 조합',
      note: '양호 등급 열매는 1개당 N=2, 점수 5를 제공해 4개 + 잡초 4개로 높은 티어를 빠르게 채웁니다.',
    },
    'fast-fish-weed': {
      title: '일반 물고기·곤충 + 잡초',
      note: '일반 물고기·곤충·갯벌 생물 3마리(P=6) + 잡초 4개(K=2). 고 N 재료를 피해 속성 +20%를 발동합니다.',
    },
    'fast-withered-fish': {
      title: '시든 모종 1 + 일반 물고기 정밀 조합',
      note: '시든 모종 1개(N=5/P=5/K=5, N<8 유지) + 일반 물고기 1마리로 P=7을 채워 속성 +20%를 발동합니다.',
    },
    'fast-beach': {
      title: '해변 조개껍데기 + 잡초(무비용)',
      note: '해변 조개껍데기 12개(P=6) + 잡초 4개(K=2)로 비용 없이 속성 +20%를 발동합니다.',
    },
    'prolific-wood': {
      title: '목재·일반 꽃 전용(K 제외)',
      note: 'K≥2를 피해 다른 보너스가 풍작 50% 기본 비중을 희석하지 않도록 목재·꽃으로 점수를 채웁니다.',
    },
    'prolific-resin': {
      title: '일반 수지 + 목재(소량 투입)',
      note: '일반 수지는 개당 3점(K=0)으로 일반 재료 30개 미만만으로도 높은 구간을 달성하며 풍작 50% 비중을 유지합니다.',
    },
    'prolific-weed-only': {
      title: '순수 잡초(제초 상자 정리)',
      note: '잡초만 넣어(N=0, P=0) 풍작 50% 비중을 유지하면서 티카 제초 상자 재고를 소진합니다.',
    },
  },
};

export interface ExtraPlantingLevelText {
  requirements: string[];
  unlocks: string[];
}

export const EXTRA_PLANTING_LEVELS: Record<ExtraCropLocale, Record<number, ExtraPlantingLevelText>> = {
  'zh-TW': {
    1: { requirements: ['初始解鎖'], unlocks: ['解鎖基礎耕地與水稻種子', '單次堆肥上限 15 袋'] },
    2: { requirements: ['累計收穫作物 8 株'], unlocks: ['解鎖小麥、番茄、馬鈴薯種子', '單次堆肥上限 20 袋'] },
    3: { requirements: ['累計收穫作物 15 株'], unlocks: ['解鎖精品提質肥', '堆肥 10 袋門檻由 10 分降至 7 分', '單次堆肥上限 25 袋'] },
    4: { requirements: ['累計收穫作物 25 株'], unlocks: ['解鎖玉米、辣椒、胡蘿蔔種子', '單次堆肥上限 30 袋'] },
    5: { requirements: ['累計收穫作物 40 株', '收穫豐碩作物 2 株'], unlocks: ['解鎖速生促根肥', '解鎖高麗菜、茄子種子', '單次堆肥上限 35→40 袋'] },
    6: { requirements: ['累計收穫作物 60 株'], unlocks: ['解鎖夢幻果王（2×2 豐碩+奇異）', '解鎖小黃瓜、草莓種子', '單次堆肥上限 40→45 袋'] },
    7: { requirements: ['累計收穫作物 180 株'], unlocks: ['單次堆肥上限 45→50 袋'] },
    8: { requirements: ['累計收穫作物 180 株', '收穫奇異作物 5 株'], unlocks: ['單次堆肥上限 50→55 袋'] },
    9: { requirements: ['累計收穫作物 250 株', '累計施肥 80 次'], unlocks: ['單次堆肥上限 55→60 袋'] },
    10: { requirements: ['累計收穫作物 300 株', '累計施肥 100 次'], unlocks: ['單次堆肥上限 60→65 袋'] },
    11: { requirements: ['收穫奇異作物 10 株', '收穫豐碩作物 10 株'], unlocks: ['單次堆肥上限 65→70 袋'] },
    12: { requirements: ['累計收穫作物 350 株', '收穫金色／果王作物 1 株'], unlocks: ['解鎖 68 種煥彩果王（含 17 種稀有材質）', '稱號：田下老農', '單次堆肥上限 70→75 袋'] },
  },
  ja: {
    1: { requirements: ['初期解放'], unlocks: ['基本畑と米の種を解放', '堆肥 1 回の上限 15 袋'] },
    2: { requirements: ['作物を累計 8 株収穫'], unlocks: ['小麦・トマト・ジャガイモの種を解放', '堆肥 1 回の上限 20 袋'] },
    3: { requirements: ['作物を累計 15 株収穫'], unlocks: ['上質肥料を解放', '10 袋ティア必要スコア 10 → 7', '堆肥 1 回の上限 25 袋'] },
    4: { requirements: ['作物を累計 25 株収穫'], unlocks: ['トウモロコシ・トウガラシ・ニンジンの種を解放', '堆肥 1 回の上限 30 袋'] },
    5: { requirements: ['作物を累計 40 株収穫', '大きな作物を 2 株収穫'], unlocks: ['速成肥料を解放', 'キャベツ・ナスの種を解放', '堆肥 1 回の上限 35→40 袋'] },
    6: { requirements: ['作物を累計 60 株収穫'], unlocks: ['夢幻の王様作物を解放（2×2 大きな＋変わった）', 'キュウリ・イチゴの種を解放', '堆肥 1 回の上限 40→45 袋'] },
    7: { requirements: ['作物を累計 180 株収穫'], unlocks: ['堆肥 1 回の上限 45→50 袋'] },
    8: { requirements: ['作物を累計 180 株収穫', '変わった作物を 5 株収穫'], unlocks: ['堆肥 1 回の上限 50→55 袋'] },
    9: { requirements: ['作物を累計 250 株収穫', '累計 80 回施肥'], unlocks: ['堆肥 1 回の上限 55→60 袋'] },
    10: { requirements: ['作物を累計 300 株収穫', '累計 100 回施肥'], unlocks: ['堆肥 1 回の上限 60→65 袋'] },
    11: { requirements: ['変わった作物を 10 株収穫', '大きな作物を 10 株収穫'], unlocks: ['堆肥 1 回の上限 65→70 袋'] },
    12: { requirements: ['作物を累計 350 株収穫', '金品質・王様作物を 1 株収穫'], unlocks: ['全 68 種の輝く王様作物を解放（レア素材 17 種含む）', '称号：ベテラン農家', '堆肥 1 回の上限 70→75 袋'] },
  },
  ko: {
    1: { requirements: ['기본 해금'], unlocks: ['기본 경작지 및 벼 씨앗 해금', '1회 퇴비 상한 15포대'] },
    2: { requirements: ['작물 누적 8그루 수확'], unlocks: ['밀·토마토·감자 씨앗 해금', '1회 퇴비 상한 20포대'] },
    3: { requirements: ['작물 누적 15그루 수확'], unlocks: ['고급 비료 해금', '10포대 기준 점수 10 → 7 하향', '1회 퇴비 상한 25포대'] },
    4: { requirements: ['작물 누적 25그루 수확'], unlocks: ['옥수수·고추·당근 씨앗 해금', '1회 퇴비 상한 30포대'] },
    5: { requirements: ['작물 누적 40그루 수확', '풍성한 작물 2그루 수확'], unlocks: ['속성 비료 해금', '양배추·가지 씨앗 해금', '1회 퇴비 상한 35→40포대'] },
    6: { requirements: ['작물 누적 60그루 수확'], unlocks: ['환상 대왕 작물 해금(2×2 풍성+특이)', '오이·딸기 씨앗 해금', '1회 퇴비 상한 40→45포대'] },
    7: { requirements: ['작물 누적 180그루 수확'], unlocks: ['1회 퇴비 상한 45→50포대'] },
    8: { requirements: ['작물 누적 180그루 수확', '특이한 작물 5그루 수확'], unlocks: ['1회 퇴비 상한 50→55포대'] },
    9: { requirements: ['작물 누적 250그루 수확', '누적 80회 시비'], unlocks: ['1회 퇴비 상한 55→60포대'] },
    10: { requirements: ['작물 누적 300그루 수확', '누적 100회 시비'], unlocks: ['1회 퇴비 상한 60→65포대'] },
    11: { requirements: ['특이한 작물 10그루 수확', '풍성한 작물 10그루 수확'], unlocks: ['1회 퇴비 상한 65→70포대'] },
    12: { requirements: ['작물 누적 350그루 수확', '금색·대왕 작물 1그루 수확'], unlocks: ['빛나는 대왕 작물 68종 전체 해금(희귀 재질 17종 포함)', '칭호: 베테랑 농부', '1회 퇴비 상한 70→75포대'] },
  },
};

export function formatExtraMarketAdvice(
  locale: ExtraCropLocale,
  kind: 'limit' | 'off_period' | 'high_friend' | 'high_own' | 'mid' | 'low',
  params: { friendPricePct: number; ownPricePct: number; sellFriendCount: number; sellOwnCount: number; friendExtraGain: number },
): string {
  if (locale === 'zh-TW') {
    switch (kind) {
      case 'limit':
        return '今日菜市出貨額度已用完，剩餘作物可留待額度重新整理後再出售。';
      case 'off_period':
        return '非當期收穫作物會直接打 5 折，不建議現在賣給菜市（留作烹飪／堆肥原料更划算）。';
      case 'high_friend':
        return `好友／街市報價已達高利潤區（${params.friendPricePct}%），建議優先串門出貨 ${params.sellFriendCount} 顆，比本星多賺 ${params.friendExtraGain} 碎錢！`;
      case 'high_own':
        return `本星報價已達高利潤區（${params.ownPricePct}%），直接在本星出貨 ${params.sellOwnCount} 顆落袋為安！`;
      case 'mid':
        return '目前屬於中等偏高價位，可按需出貨，或順手去星空街市公共菜價板看看有沒有 200%+ 高價星。';
      case 'low':
        return '目前報價偏低（<150%），建議留著等 12:00 / 20:00 刷價，或去星空街市公共菜價板找高價星出貨。';
    }
  }
  if (locale === 'ja') {
    switch (kind) {
      case 'limit':
        return '本日の青果市売却上限に達しました。残りの作物は上限リセット後に売却しましょう。';
      case 'off_period':
        return '今期以外の収穫作物は 50% 減額されるため、売却せず料理や堆肥の素材にするのがお得です。';
      case 'high_friend':
        return `フレンド／広場の買値が高収益圏（${params.friendPricePct}%）です！先に ${params.sellFriendCount} 個売却すると自星より +${params.friendExtraGain} コインお得です。`;
      case 'high_own':
        return `自星の買値が高収益圏（${params.ownPricePct}%）です！このまま自星で ${params.sellOwnCount} 個売却して利益確定しましょう。`;
      case 'mid':
        return '中〜高めの相場です。必要に応じて売却するか、星海マーケットの価格板で 200%+ の星を探してみましょう。';
      case 'low':
        return '相場が低め（<150%）です。12:00 / 20:00 の更新を待つか、マーケットで高価買取の星を探すのがおすすめです。';
    }
  }
  switch (kind) {
    case 'limit':
      return '오늘 채소 시장 판매 한도를 모두 사용했습니다. 남은 작물은 한도 초기화 후 판매하세요.';
    case 'off_period':
      return '비당기 수확 작물은 50% 감액되므로 지금 판매하기보다 요리나 퇴비 재료로 쓰는 편이 유리합니다.';
    case 'high_friend':
      return `친구·광장 시세가 고수익 구간(${params.friendPricePct}%)입니다! 먼저 ${params.sellFriendCount}개를 판매하면 내 플래닛보다 +${params.friendExtraGain} 코인 더 얻습니다.`;
    case 'high_own':
      return `내 플래닛 시세가 고수익 구간(${params.ownPricePct}%)입니다! 바로 ${params.sellOwnCount}개를 판매해 수익을 확정하세요.`;
    case 'mid':
      return '중상위 시세입니다. 필요에 따라 판매하거나 은하 바자르 시세판에서 200%+ 플래닛을 찾아보세요.';
    case 'low':
      return '시세가 낮습니다(<150%). 12:00 / 20:00 시세 갱신을 기다리거나 바자르에서 고가 매입 플래닛을 찾아보세요.';
  }
}
