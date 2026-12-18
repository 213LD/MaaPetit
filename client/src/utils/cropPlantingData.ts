/**
 * 《星布谷地》（Petit Planet）农作物种植、68 种焕彩果王诱变、12 级种植路线、
 * 肥料桶 N-P-K 配比与格连菜市行情数据（核验自客户端官方配置表 ed.obb）。
 */
import type { FlowerColorId, FlowerFamilyId } from './flowerHybrid';

export type MutantColorTag = '变异红' | '变异黄' | '变异绿' | '变异青' | '变异蓝' | '变异紫';

export interface CropFruitEntry {
  id: number;
  name: string;
  price: number;
}

export interface CropMutantDef {
  fruitId: number;
  name: string;
  baseWeight: number;
  tagBoostWeight: number;
  tagThreshold: number;
  colorTags: MutantColorTag[];
  isMaterial: boolean;
  price: number;
}

export interface CropDef {
  seedId: number;
  name: string;
  stages: number;
  rounds: number;
  singleDay: boolean;
  basePrice: number;
  kingPrice: number;
  radiantPrice: number;
  materialPrice: number;
  inCropMarket: boolean;
  marketFactor: number | null;
  fruits: CropFruitEntry[];
  mutants: CropMutantDef[];
}

export interface MutantColorTagInfo {
  tag: MutantColorTag;
  enLabel: string;
  viLabel: string;
  bg: string;
  fg: string;
  flowers: string[];
  treesAndBushes: string[];
  crops: string[];
  flowerLinks: Array<{ family: FlowerFamilyId; color: FlowerColorId }>;
}

export const CROP_CATALOG: readonly CropDef[] = [
  {
    "seedId": 30212,
    "name": "小麦",
    "stages": 1,
    "rounds": 1,
    "singleDay": true,
    "basePrice": 12,
    "kingPrice": 150,
    "radiantPrice": 225,
    "materialPrice": 270,
    "inCropMarket": true,
    "marketFactor": 2.0,
    "fruits": [
      {
        "id": 30214,
        "name": "瘦小小麦",
        "price": 6
      },
      {
        "id": 30215,
        "name": "小麦",
        "price": 12
      },
      {
        "id": 30216,
        "name": "奇异小麦",
        "price": 25
      },
      {
        "id": 30217,
        "name": "丰硕小麦",
        "price": 25
      },
      {
        "id": 30218,
        "name": "梦幻果王小麦",
        "price": 150
      },
      {
        "id": 121057,
        "name": "湖青果王小麦",
        "price": 225
      },
      {
        "id": 121058,
        "name": "芝粉果王小麦",
        "price": 225
      },
      {
        "id": 121059,
        "name": "春翠果王小麦",
        "price": 225
      },
      {
        "id": 121060,
        "name": "青云果王小麦",
        "price": 270
      }
    ],
    "mutants": [
      {
        "fruitId": 121057,
        "name": "湖青果王小麦",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121058,
        "name": "芝粉果王小麦",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121059,
        "name": "春翠果王小麦",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121060,
        "name": "青云果王小麦",
        "baseWeight": 1000,
        "tagBoostWeight": 3000,
        "tagThreshold": 4,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": true,
        "price": 270
      }
    ]
  },
  {
    "seedId": 30213,
    "name": "番茄",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 30219,
        "name": "瘦小番茄",
        "price": 12
      },
      {
        "id": 30220,
        "name": "番茄",
        "price": 24
      },
      {
        "id": 30221,
        "name": "奇异番茄",
        "price": 50
      },
      {
        "id": 30222,
        "name": "丰硕番茄",
        "price": 50
      },
      {
        "id": 30223,
        "name": "梦幻果王番茄",
        "price": 300
      },
      {
        "id": 121061,
        "name": "芝粉果王番茄",
        "price": 450
      },
      {
        "id": 121062,
        "name": "瑰黄果王番茄",
        "price": 450
      },
      {
        "id": 121063,
        "name": "春翠果王番茄",
        "price": 450
      },
      {
        "id": 121064,
        "name": "紫霓果王番茄",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121061,
        "name": "芝粉果王番茄",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 4,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121062,
        "name": "瑰黄果王番茄",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121063,
        "name": "春翠果王番茄",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121064,
        "name": "紫霓果王番茄",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 30259,
    "name": "百香果",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 30260,
        "name": "瘦小百香果",
        "price": 12
      },
      {
        "id": 30261,
        "name": "百香果",
        "price": 24
      },
      {
        "id": 30262,
        "name": "奇异百香果",
        "price": 50
      },
      {
        "id": 30263,
        "name": "丰硕百香果",
        "price": 50
      },
      {
        "id": 30264,
        "name": "梦幻果王百香果",
        "price": 300
      },
      {
        "id": 121065,
        "name": "芝粉果王百香果",
        "price": 450
      },
      {
        "id": 121066,
        "name": "春翠果王百香果",
        "price": 450
      },
      {
        "id": 121067,
        "name": "晴蓝果王百香果",
        "price": 450
      },
      {
        "id": 121068,
        "name": "翠雨果王百香果",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121065,
        "name": "芝粉果王百香果",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121066,
        "name": "春翠果王百香果",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121067,
        "name": "晴蓝果王百香果",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121068,
        "name": "翠雨果王百香果",
        "baseWeight": 1000,
        "tagBoostWeight": 3000,
        "tagThreshold": 4,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120006,
    "name": "甜瓜",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120007,
        "name": "瘦小甜瓜",
        "price": 12
      },
      {
        "id": 120008,
        "name": "甜瓜",
        "price": 24
      },
      {
        "id": 120009,
        "name": "奇异甜瓜",
        "price": 50
      },
      {
        "id": 120010,
        "name": "丰硕甜瓜",
        "price": 50
      },
      {
        "id": 120011,
        "name": "梦幻果王甜瓜",
        "price": 300
      },
      {
        "id": 121001,
        "name": "芝粉果王甜瓜",
        "price": 450
      },
      {
        "id": 121002,
        "name": "湖青果王甜瓜",
        "price": 450
      },
      {
        "id": 121003,
        "name": "莲紫果王甜瓜",
        "price": 450
      },
      {
        "id": 121004,
        "name": "蓝霜果王甜瓜",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121001,
        "name": "芝粉果王甜瓜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121002,
        "name": "湖青果王甜瓜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121003,
        "name": "莲紫果王甜瓜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121004,
        "name": "蓝霜果王甜瓜",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120025,
    "name": "水稻",
    "stages": 1,
    "rounds": 1,
    "singleDay": true,
    "basePrice": 12,
    "kingPrice": 150,
    "radiantPrice": 225,
    "materialPrice": 270,
    "inCropMarket": true,
    "marketFactor": 2.0,
    "fruits": [
      {
        "id": 120026,
        "name": "瘦小水稻",
        "price": 6
      },
      {
        "id": 120027,
        "name": "水稻",
        "price": 12
      },
      {
        "id": 120028,
        "name": "奇异水稻",
        "price": 25
      },
      {
        "id": 120029,
        "name": "丰硕水稻",
        "price": 25
      },
      {
        "id": 120030,
        "name": "梦幻果王水稻",
        "price": 150
      },
      {
        "id": 121005,
        "name": "莲紫果王水稻",
        "price": 225
      },
      {
        "id": 121006,
        "name": "芝粉果王水稻",
        "price": 225
      },
      {
        "id": 121007,
        "name": "春翠果王水稻",
        "price": 225
      },
      {
        "id": 121008,
        "name": "青云果王水稻",
        "price": 270
      }
    ],
    "mutants": [
      {
        "fruitId": 121005,
        "name": "莲紫果王水稻",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121006,
        "name": "芝粉果王水稻",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121007,
        "name": "春翠果王水稻",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121008,
        "name": "青云果王水稻",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": true,
        "price": 270
      }
    ]
  },
  {
    "seedId": 120038,
    "name": "土豆",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120039,
        "name": "瘦小土豆",
        "price": 12
      },
      {
        "id": 120040,
        "name": "土豆",
        "price": 24
      },
      {
        "id": 120041,
        "name": "奇异土豆",
        "price": 50
      },
      {
        "id": 120042,
        "name": "丰硕土豆",
        "price": 50
      },
      {
        "id": 120043,
        "name": "梦幻果王土豆",
        "price": 300
      },
      {
        "id": 121009,
        "name": "芝粉果王土豆",
        "price": 450
      },
      {
        "id": 121010,
        "name": "瑰黄果王土豆",
        "price": 450
      },
      {
        "id": 121011,
        "name": "春翠果王土豆",
        "price": 450
      },
      {
        "id": 121012,
        "name": "紫霓果王土豆",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121009,
        "name": "芝粉果王土豆",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121010,
        "name": "瑰黄果王土豆",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 4,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121011,
        "name": "春翠果王土豆",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121012,
        "name": "紫霓果王土豆",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120052,
    "name": "菠萝",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120053,
        "name": "瘦小菠萝",
        "price": 12
      },
      {
        "id": 120054,
        "name": "菠萝",
        "price": 24
      },
      {
        "id": 120055,
        "name": "奇异菠萝",
        "price": 50
      },
      {
        "id": 120056,
        "name": "丰硕菠萝",
        "price": 50
      },
      {
        "id": 120057,
        "name": "梦幻果王菠萝",
        "price": 300
      },
      {
        "id": 121013,
        "name": "芝粉果王菠萝",
        "price": 450
      },
      {
        "id": 121014,
        "name": "晴蓝果王菠萝",
        "price": 450
      },
      {
        "id": 121015,
        "name": "春翠果王菠萝",
        "price": 450
      },
      {
        "id": 121016,
        "name": "翠雨果王菠萝",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121013,
        "name": "芝粉果王菠萝",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121014,
        "name": "晴蓝果王菠萝",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121015,
        "name": "春翠果王菠萝",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121016,
        "name": "翠雨果王菠萝",
        "baseWeight": 1000,
        "tagBoostWeight": 3000,
        "tagThreshold": 4,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120066,
    "name": "卷心菜",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120067,
        "name": "瘦小卷心菜",
        "price": 12
      },
      {
        "id": 120068,
        "name": "卷心菜",
        "price": 24
      },
      {
        "id": 120069,
        "name": "奇异卷心菜",
        "price": 50
      },
      {
        "id": 120070,
        "name": "丰硕卷心菜",
        "price": 50
      },
      {
        "id": 120071,
        "name": "梦幻果王卷心菜",
        "price": 300
      },
      {
        "id": 121017,
        "name": "芝粉果王卷心菜",
        "price": 450
      },
      {
        "id": 121018,
        "name": "瑰黄果王卷心菜",
        "price": 450
      },
      {
        "id": 121019,
        "name": "晴蓝果王卷心菜",
        "price": 450
      },
      {
        "id": 121020,
        "name": "黄雾果王卷心菜",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121017,
        "name": "芝粉果王卷心菜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121018,
        "name": "瑰黄果王卷心菜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121019,
        "name": "晴蓝果王卷心菜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121020,
        "name": "黄雾果王卷心菜",
        "baseWeight": 1000,
        "tagBoostWeight": 3000,
        "tagThreshold": 4,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120080,
    "name": "辣椒",
    "stages": 1,
    "rounds": 1,
    "singleDay": true,
    "basePrice": 12,
    "kingPrice": 150,
    "radiantPrice": 225,
    "materialPrice": 270,
    "inCropMarket": true,
    "marketFactor": 2.0,
    "fruits": [
      {
        "id": 120081,
        "name": "瘦小辣椒",
        "price": 6
      },
      {
        "id": 120082,
        "name": "辣椒",
        "price": 12
      },
      {
        "id": 120083,
        "name": "奇异辣椒",
        "price": 25
      },
      {
        "id": 120084,
        "name": "丰硕辣椒",
        "price": 25
      },
      {
        "id": 120085,
        "name": "梦幻果王辣椒",
        "price": 150
      },
      {
        "id": 121021,
        "name": "莲紫果王辣椒",
        "price": 225
      },
      {
        "id": 121022,
        "name": "春翠果王辣椒",
        "price": 225
      },
      {
        "id": 121023,
        "name": "芝粉果王辣椒",
        "price": 225
      },
      {
        "id": 121024,
        "name": "蓝霜果王辣椒",
        "price": 270
      }
    ],
    "mutants": [
      {
        "fruitId": 121021,
        "name": "莲紫果王辣椒",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121022,
        "name": "春翠果王辣椒",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121023,
        "name": "芝粉果王辣椒",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 4,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121024,
        "name": "蓝霜果王辣椒",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": true,
        "price": 270
      }
    ]
  },
  {
    "seedId": 120094,
    "name": "玉米",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120095,
        "name": "瘦小玉米",
        "price": 12
      },
      {
        "id": 120096,
        "name": "玉米",
        "price": 24
      },
      {
        "id": 120097,
        "name": "奇异玉米",
        "price": 50
      },
      {
        "id": 120098,
        "name": "丰硕玉米",
        "price": 50
      },
      {
        "id": 120099,
        "name": "梦幻果王玉米",
        "price": 300
      },
      {
        "id": 121025,
        "name": "莲紫果王玉米",
        "price": 450
      },
      {
        "id": 121026,
        "name": "晴蓝果王玉米",
        "price": 450
      },
      {
        "id": 121027,
        "name": "春翠果王玉米",
        "price": 450
      },
      {
        "id": 121028,
        "name": "青云果王玉米",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121025,
        "name": "莲紫果王玉米",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121026,
        "name": "晴蓝果王玉米",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121027,
        "name": "春翠果王玉米",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121028,
        "name": "青云果王玉米",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120108,
    "name": "草莓",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120109,
        "name": "瘦小草莓",
        "price": 12
      },
      {
        "id": 120110,
        "name": "草莓",
        "price": 24
      },
      {
        "id": 120111,
        "name": "奇异草莓",
        "price": 50
      },
      {
        "id": 120112,
        "name": "丰硕草莓",
        "price": 50
      },
      {
        "id": 120113,
        "name": "梦幻果王草莓",
        "price": 300
      },
      {
        "id": 121029,
        "name": "瑰黄果王草莓",
        "price": 450
      },
      {
        "id": 121030,
        "name": "晴蓝果王草莓",
        "price": 450
      },
      {
        "id": 121031,
        "name": "莲紫果王草莓",
        "price": 450
      },
      {
        "id": 121032,
        "name": "蓝霜果王草莓",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121029,
        "name": "瑰黄果王草莓",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121030,
        "name": "晴蓝果王草莓",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121031,
        "name": "莲紫果王草莓",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121032,
        "name": "蓝霜果王草莓",
        "baseWeight": 1000,
        "tagBoostWeight": 3000,
        "tagThreshold": 4,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120122,
    "name": "黄瓜",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120123,
        "name": "瘦小黄瓜",
        "price": 12
      },
      {
        "id": 120124,
        "name": "黄瓜",
        "price": 24
      },
      {
        "id": 120125,
        "name": "奇异黄瓜",
        "price": 50
      },
      {
        "id": 120126,
        "name": "丰硕黄瓜",
        "price": 50
      },
      {
        "id": 120127,
        "name": "梦幻果王黄瓜",
        "price": 300
      },
      {
        "id": 121033,
        "name": "晴蓝果王黄瓜",
        "price": 450
      },
      {
        "id": 121034,
        "name": "芝粉果王黄瓜",
        "price": 450
      },
      {
        "id": 121035,
        "name": "瑰黄果王黄瓜",
        "price": 450
      },
      {
        "id": 121036,
        "name": "炽阳果王黄瓜",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121033,
        "name": "晴蓝果王黄瓜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121034,
        "name": "芝粉果王黄瓜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121035,
        "name": "瑰黄果王黄瓜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121036,
        "name": "炽阳果王黄瓜",
        "baseWeight": 1000,
        "tagBoostWeight": 3000,
        "tagThreshold": 4,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120136,
    "name": "胡萝卜",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120137,
        "name": "瘦小胡萝卜",
        "price": 12
      },
      {
        "id": 120138,
        "name": "胡萝卜",
        "price": 24
      },
      {
        "id": 120139,
        "name": "奇异胡萝卜",
        "price": 50
      },
      {
        "id": 120140,
        "name": "丰硕胡萝卜",
        "price": 50
      },
      {
        "id": 120141,
        "name": "梦幻果王胡萝卜",
        "price": 300
      },
      {
        "id": 121037,
        "name": "湖青果王胡萝卜",
        "price": 450
      },
      {
        "id": 121038,
        "name": "春翠果王胡萝卜",
        "price": 450
      },
      {
        "id": 121039,
        "name": "莲紫果王胡萝卜",
        "price": 450
      },
      {
        "id": 121040,
        "name": "黄雾果王胡萝卜",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121037,
        "name": "湖青果王胡萝卜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121038,
        "name": "春翠果王胡萝卜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121039,
        "name": "莲紫果王胡萝卜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121040,
        "name": "黄雾果王胡萝卜",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 6,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120150,
    "name": "茄子",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": true,
    "marketFactor": 2.5,
    "fruits": [
      {
        "id": 120151,
        "name": "瘦小茄子",
        "price": 12
      },
      {
        "id": 120152,
        "name": "茄子",
        "price": 24
      },
      {
        "id": 120153,
        "name": "奇异茄子",
        "price": 50
      },
      {
        "id": 120154,
        "name": "丰硕茄子",
        "price": 50
      },
      {
        "id": 120155,
        "name": "梦幻果王茄子",
        "price": 300
      },
      {
        "id": 121041,
        "name": "瑰黄果王茄子",
        "price": 450
      },
      {
        "id": 121042,
        "name": "湖青果王茄子",
        "price": 450
      },
      {
        "id": 121043,
        "name": "春翠果王茄子",
        "price": 450
      },
      {
        "id": 121044,
        "name": "炽阳果王茄子",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121041,
        "name": "瑰黄果王茄子",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121042,
        "name": "湖青果王茄子",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121043,
        "name": "春翠果王茄子",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121044,
        "name": "炽阳果王茄子",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异红"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  },
  {
    "seedId": 120164,
    "name": "大蒜",
    "stages": 1,
    "rounds": 1,
    "singleDay": true,
    "basePrice": 12,
    "kingPrice": 150,
    "radiantPrice": 225,
    "materialPrice": 270,
    "inCropMarket": false,
    "marketFactor": null,
    "fruits": [
      {
        "id": 120165,
        "name": "瘦小大蒜",
        "price": 6
      },
      {
        "id": 120166,
        "name": "大蒜",
        "price": 12
      },
      {
        "id": 120167,
        "name": "奇异大蒜",
        "price": 25
      },
      {
        "id": 120168,
        "name": "丰硕大蒜",
        "price": 25
      },
      {
        "id": 120169,
        "name": "梦幻果王大蒜",
        "price": 150
      },
      {
        "id": 121045,
        "name": "春翠果王大蒜",
        "price": 225
      },
      {
        "id": 121046,
        "name": "湖青果王大蒜",
        "price": 225
      },
      {
        "id": 121047,
        "name": "莲紫果王大蒜",
        "price": 225
      },
      {
        "id": 121048,
        "name": "黄雾果王大蒜",
        "price": 270
      }
    ],
    "mutants": [
      {
        "fruitId": 121045,
        "name": "春翠果王大蒜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121046,
        "name": "湖青果王大蒜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121047,
        "name": "莲紫果王大蒜",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121048,
        "name": "黄雾果王大蒜",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 6,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": true,
        "price": 270
      }
    ]
  },
  {
    "seedId": 120178,
    "name": "火龙果",
    "stages": 1,
    "rounds": 1,
    "singleDay": true,
    "basePrice": 12,
    "kingPrice": 150,
    "radiantPrice": 225,
    "materialPrice": 270,
    "inCropMarket": false,
    "marketFactor": null,
    "fruits": [
      {
        "id": 120179,
        "name": "瘦小火龙果",
        "price": 6
      },
      {
        "id": 120180,
        "name": "火龙果",
        "price": 12
      },
      {
        "id": 120181,
        "name": "奇异火龙果",
        "price": 25
      },
      {
        "id": 120182,
        "name": "丰硕火龙果",
        "price": 25
      },
      {
        "id": 120183,
        "name": "梦幻果王火龙果",
        "price": 150
      },
      {
        "id": 121049,
        "name": "莲紫果王火龙果",
        "price": 225
      },
      {
        "id": 121050,
        "name": "晴蓝果王火龙果",
        "price": 225
      },
      {
        "id": 121051,
        "name": "春翠果王火龙果",
        "price": 225
      },
      {
        "id": 121052,
        "name": "紫霓果王火龙果",
        "price": 270
      }
    ],
    "mutants": [
      {
        "fruitId": 121049,
        "name": "莲紫果王火龙果",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121050,
        "name": "晴蓝果王火龙果",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异蓝"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121051,
        "name": "春翠果王火龙果",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 225
      },
      {
        "fruitId": 121052,
        "name": "紫霓果王火龙果",
        "baseWeight": 1000,
        "tagBoostWeight": 3000,
        "tagThreshold": 4,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": true,
        "price": 270
      }
    ]
  },
  {
    "seedId": 120206,
    "name": "蓝莓",
    "stages": 2,
    "rounds": 3,
    "singleDay": false,
    "basePrice": 24,
    "kingPrice": 300,
    "radiantPrice": 450,
    "materialPrice": 540,
    "inCropMarket": false,
    "marketFactor": null,
    "fruits": [
      {
        "id": 120207,
        "name": "瘦小蓝莓",
        "price": 12
      },
      {
        "id": 120208,
        "name": "蓝莓",
        "price": 24
      },
      {
        "id": 120209,
        "name": "奇异蓝莓",
        "price": 50
      },
      {
        "id": 120210,
        "name": "丰硕蓝莓",
        "price": 50
      },
      {
        "id": 120211,
        "name": "梦幻果王蓝莓",
        "price": 300
      },
      {
        "id": 121053,
        "name": "湖青果王蓝莓",
        "price": 450
      },
      {
        "id": 121054,
        "name": "瑰黄果王蓝莓",
        "price": 450
      },
      {
        "id": 121055,
        "name": "莲紫果王蓝莓",
        "price": 450
      },
      {
        "id": 121056,
        "name": "翠雨果王蓝莓",
        "price": 540
      }
    ],
    "mutants": [
      {
        "fruitId": 121053,
        "name": "湖青果王蓝莓",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121054,
        "name": "瑰黄果王蓝莓",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异黄"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121055,
        "name": "莲紫果王蓝莓",
        "baseWeight": 3000,
        "tagBoostWeight": 4000,
        "tagThreshold": 2,
        "colorTags": [
          "变异紫"
        ],
        "isMaterial": false,
        "price": 450
      },
      {
        "fruitId": 121056,
        "name": "翠雨果王蓝莓",
        "baseWeight": 1000,
        "tagBoostWeight": 2000,
        "tagThreshold": 4,
        "colorTags": [
          "变异绿",
          "变异青"
        ],
        "isMaterial": true,
        "price": 540
      }
    ]
  }
];

export const MUTANT_COLOR_TAGS: readonly MutantColorTagInfo[] = [
  {
    "tag": "变异红",
    "enLabel": "Mutant Red",
    "viLabel": "Đột biến Đỏ",
    "bg": "#dc4545",
    "fg": "#ffffff",
    "flowers": [
      "粉月季",
      "粉紫罗兰",
      "红向日葵",
      "红帝王花",
      "红朱顶红",
      "红美人蕉",
      "红冰凌花",
      "红矮牵牛",
      "黑绒百合",
      "淡粉雏菊",
      "黑绒月季",
      "淡粉小丽花",
      "嫣紫小丽花",
      "奶桃小丽花"
    ],
    "treesAndBushes": [
      "杜鹃花丛",
      "禾夏花树",
      "沙漠玫瑰丛",
      "南天竹丛"
    ],
    "crops": [
      "奇异小麦",
      "番茄",
      "奇异番茄",
      "丰硕番茄",
      "奇异水稻",
      "奇异土豆",
      "奇异菠萝",
      "辣椒",
      "丰硕辣椒",
      "草莓"
    ],
    "flowerLinks": [
      {
        "family": "moon_rose",
        "color": "pink"
      },
      {
        "family": "violet",
        "color": "pink"
      },
      {
        "family": "sunflower",
        "color": "red"
      },
      {
        "family": "king_protea",
        "color": "red"
      },
      {
        "family": "amaryllis",
        "color": "red"
      },
      {
        "family": "canna",
        "color": "red"
      },
      {
        "family": "daisy",
        "color": "pastel_pink"
      }
    ]
  },
  {
    "tag": "变异黄",
    "enLabel": "Mutant Yellow",
    "viLabel": "Đột biến Vàng",
    "bg": "#f5c842",
    "fg": "#3d2d06",
    "flowers": [
      "黄百合",
      "黄雏菊",
      "黄小丽花",
      "橙小丽花",
      "黄向日葵",
      "橘朱顶红",
      "橙美人蕉",
      "黄美人蕉",
      "黄大花马齿苋",
      "黄风铃草",
      "橙冰凌花",
      "灿黄百合",
      "奶黄月季",
      "奶黄小丽花"
    ],
    "treesAndBushes": [
      "银杏树",
      "塔法花树",
      "鹤望兰丛",
      "南天竹丛苗",
      "小南天竹丛",
      "南天竹丛"
    ],
    "crops": [
      "小麦",
      "丰硕小麦",
      "奇异百香果",
      "甜瓜",
      "奇异甜瓜",
      "丰硕甜瓜",
      "水稻",
      "丰硕水稻",
      "土豆",
      "丰硕土豆"
    ],
    "flowerLinks": [
      {
        "family": "lily",
        "color": "yellow"
      },
      {
        "family": "daisy",
        "color": "yellow"
      },
      {
        "family": "dahlia",
        "color": "yellow"
      },
      {
        "family": "sunflower",
        "color": "yellow"
      },
      {
        "family": "amaryllis",
        "color": "orange"
      },
      {
        "family": "canna",
        "color": "yellow"
      }
    ]
  },
  {
    "tag": "变异绿",
    "enLabel": "Mutant Green",
    "viLabel": "Đột biến Xanh lá",
    "bg": "#46a662",
    "fg": "#ffffff",
    "flowers": [
      "绿向日葵",
      "青夏雏菊",
      "青夏朱顶红"
    ],
    "treesAndBushes": [
      "山莓丛",
      "杉树",
      "中灌木丛",
      "大灌木丛",
      "超大灌木丛",
      "灌木丛",
      "苹果树",
      "小灌木丛",
      "栀子花丛苗",
      "小栀子花丛"
    ],
    "crops": [
      "甜瓜",
      "奇异甜瓜",
      "丰硕甜瓜",
      "黄瓜",
      "丰硕黄瓜"
    ],
    "flowerLinks": [
      {
        "family": "sunflower",
        "color": "green"
      },
      {
        "family": "daisy",
        "color": "lime"
      },
      {
        "family": "amaryllis",
        "color": "lime"
      }
    ]
  },
  {
    "tag": "变异青",
    "enLabel": "Mutant Teal",
    "viLabel": "Đột biến Xanh ngọc",
    "bg": "#2faea0",
    "fg": "#ffffff",
    "flowers": [
      "青风铃草",
      "青百合",
      "青雏菊",
      "青月季",
      "青小丽花",
      "青紫罗兰"
    ],
    "treesAndBushes": [],
    "crops": [],
    "flowerLinks": [
      {
        "family": "bellflower",
        "color": "teal"
      },
      {
        "family": "lily",
        "color": "teal"
      },
      {
        "family": "daisy",
        "color": "teal"
      },
      {
        "family": "moon_rose",
        "color": "teal"
      },
      {
        "family": "dahlia",
        "color": "teal"
      },
      {
        "family": "violet",
        "color": "teal"
      }
    ]
  },
  {
    "tag": "变异蓝",
    "enLabel": "Mutant Blue",
    "viLabel": "Đột biến Xanh lam",
    "bg": "#3d82e3",
    "fg": "#ffffff",
    "flowers": [
      "蓝月季",
      "蓝百子莲",
      "堇紫雏菊",
      "淡蓝风铃草",
      "嫣夜紫罗兰",
      "蓝白百子莲",
      "摇蓝百子莲",
      "浅蓝冰凌花",
      "寒霜冰凌花",
      "浅蓝矮牵牛"
    ],
    "treesAndBushes": [],
    "crops": [
      "蓝莓",
      "丰硕蓝莓"
    ],
    "flowerLinks": [
      {
        "family": "moon_rose",
        "color": "blue"
      },
      {
        "family": "agapanthus",
        "color": "blue"
      },
      {
        "family": "daisy",
        "color": "deep_violet"
      },
      {
        "family": "bellflower",
        "color": "sky_blue"
      },
      {
        "family": "violet",
        "color": "twilight"
      },
      {
        "family": "agapanthus",
        "color": "blue_and_white"
      },
      {
        "family": "winter_adonis",
        "color": "sky_blue"
      }
    ]
  },
  {
    "tag": "变异紫",
    "enLabel": "Mutant Purple",
    "viLabel": "Đột biến Tím",
    "bg": "#8854cc",
    "fg": "#ffffff",
    "flowers": [
      "紫罗兰",
      "紫帝王花",
      "紫大花马齿苋",
      "紫百子莲",
      "紫矮牵牛",
      "紫霞百合",
      "堇紫雏菊",
      "紫霞月季",
      "嫣紫小丽花",
      "星漫风铃草",
      "嫣夜紫罗兰",
      "星什紫罗兰",
      "黑绒百子莲",
      "浅紫矮牵牛"
    ],
    "treesAndBushes": [
      "奇异卷心菜丛"
    ],
    "crops": [
      "百香果",
      "丰硕百香果",
      "奇异玉米",
      "茄子",
      "奇异茄子",
      "丰硕茄子",
      "奇异大蒜"
    ],
    "flowerLinks": [
      {
        "family": "violet",
        "color": "purple"
      },
      {
        "family": "king_protea",
        "color": "purple"
      },
      {
        "family": "portulaca",
        "color": "purple"
      },
      {
        "family": "agapanthus",
        "color": "purple"
      },
      {
        "family": "lily",
        "color": "mauve"
      },
      {
        "family": "moon_rose",
        "color": "mauve"
      }
    ]
  }
];

/** 普通梦幻果王连续出货次数 -> 下一次进化为焕彩果王的概率（核验自 BCropMutantCheckCfg） */
export const RADIANT_PITY_TABLE: ReadonlyArray<{ commonCount: number; radiantPct: number }> = [
  { commonCount: 0, radiantPct: 10 },
  { commonCount: 1, radiantPct: 20 },
  { commonCount: 2, radiantPct: 50 },
  { commonCount: 3, radiantPct: 60 },
  { commonCount: 4, radiantPct: 100 },
];

export interface PlantingLevelDef {
  level: number;
  requirements: string[];
  enRequirements: string[];
  viRequirements: string[];
  unlocks: string[];
  enUnlocks: string[];
  viUnlocks: string[];
  maxFertilizerBags: number;
}

/** 种植能力 1~12 级成长路线（核验自 BCropPlantLevelCfg / BCropPlantIssueCfg / BCropPlantRightsCfg） */
export const PLANTING_LEVELS: readonly PlantingLevelDef[] = [
  {
    level: 1,
    requirements: ['露卡树升至 2 级'],
    enRequirements: ['Upgrade Luca Tree to Lv.2'],
    viRequirements: ['Nâng Cây Luca lên cấp 2'],
    unlocks: ['解锁奇异 / 丰硕果苗', '解锁水稻、辣椒种子', '单次堆肥上限 15→20 袋'],
    enUnlocks: ['Unlock Alien & Giant crops', 'Unlock Rice & Chili seeds', 'Compost cap 15→20 bags'],
    viUnlocks: ['Mở khóa cây Kỳ Dị / Tươi Tốt', 'Mở khóa hạt Lúa Nước, Ớt', 'Giới hạn ủ phân 15→20 bao'],
    maxFertilizerBags: 15,
  },
  {
    level: 2,
    requirements: ['累计收获作物 20 株'],
    enRequirements: ['Harvest 20 crops'],
    viRequirements: ['Thu hoạch tích lũy 20 cây trồng'],
    unlocks: ['解锁肥料桶 & 硕果累累肥', '解锁小麦、番茄种子', '单次堆肥上限 20→25 袋'],
    enUnlocks: ['Unlock Fertilizer Bin & Prolific Fertilizer', 'Unlock Wheat & Tomato seeds', 'Compost cap 20→25 bags'],
    viUnlocks: ['Mở khóa Thùng ủ phân & Phân Năng Suất', 'Mở khóa hạt Lúa Mì, Cà Chua', 'Giới hạn ủ phân 20→25 bao'],
    maxFertilizerBags: 20,
  },
  {
    level: 3,
    requirements: ['累计收获作物 40 株'],
    enRequirements: ['Harvest 40 crops'],
    viRequirements: ['Thu hoạch tích lũy 40 cây trồng'],
    unlocks: ['解锁精品提质肥', '解锁土豆、胡萝卜、菠萝种子', '单次堆肥上限 25→30 袋'],
    enUnlocks: ['Unlock Superior Fertilizer', 'Unlock Potato, Carrot & Pineapple seeds', 'Compost cap 25→30 bags'],
    viUnlocks: ['Mở khóa Phân Thượng Hạng', 'Mở khóa hạt Khoai Tây, Cà Rốt, Dứa', 'Giới hạn ủ phân 25→30 bao'],
    maxFertilizerBags: 25,
  },
  {
    level: 4,
    requirements: ['累计收获作物 40 株', '收获奇异作物 2 株'],
    enRequirements: ['Harvest 40 crops', 'Harvest 2 Alien crops'],
    viRequirements: ['Thu hoạch 40 cây trồng', 'Thu hoạch 2 cây Kỳ Dị'],
    unlocks: ['解锁甜瓜、玉米种子', '单次堆肥上限 30→35 袋'],
    enUnlocks: ['Unlock Melon & Corn seeds', 'Compost cap 30→35 bags'],
    viUnlocks: ['Mở khóa hạt Dưa Lưới, Ngô', 'Giới hạn ủ phân 30→35 bao'],
    maxFertilizerBags: 30,
  },
  {
    level: 5,
    requirements: ['累计收获作物 40 株', '收获丰硕作物 2 株'],
    enRequirements: ['Harvest 40 crops', 'Harvest 2 Giant crops'],
    viRequirements: ['Thu hoạch 40 cây trồng', 'Thu hoạch 2 cây Tươi Tốt'],
    unlocks: ['解锁速生促根肥', '解锁卷心菜、茄子种子', '单次堆肥上限 35→40 袋'],
    enUnlocks: ['Unlock Fast-Grow Fertilizer', 'Unlock Cabbage & Eggplant seeds', 'Compost cap 35→40 bags'],
    viUnlocks: ['Mở khóa Phân Mau Lớn', 'Mở khóa hạt Bắp Cải, Cà Tím', 'Giới hạn ủ phân 35→40 bao'],
    maxFertilizerBags: 35,
  },
  {
    level: 6,
    requirements: ['累计收获作物 60 株'],
    enRequirements: ['Harvest 60 crops'],
    viRequirements: ['Thu hoạch tích lũy 60 cây trồng'],
    unlocks: ['解锁梦幻果王（2×2 丰硕+奇异）', '解锁黄瓜、草莓种子', '单次堆肥上限 40→45 袋'],
    enUnlocks: ['Unlock Dream King crops (2×2 Giant + Alien)', 'Unlock Cucumber & Strawberry seeds', 'Compost cap 40→45 bags'],
    viUnlocks: ['Mở khóa Vua Mộng Ảo (2×2 Tươi Tốt + Kỳ Dị)', 'Mở khóa hạt Dưa Chuột, Dâu Tây', 'Giới hạn ủ phân 40→45 bao'],
    maxFertilizerBags: 40,
  },
  {
    level: 7,
    requirements: ['累计收获作物 180 株'],
    enRequirements: ['Harvest 180 crops'],
    viRequirements: ['Thu hoạch tích lũy 180 cây trồng'],
    unlocks: ['单次堆肥上限 45→50 袋'],
    enUnlocks: ['Compost cap 45→50 bags'],
    viUnlocks: ['Giới hạn ủ phân 45→50 bao'],
    maxFertilizerBags: 45,
  },
  {
    level: 8,
    requirements: ['累计收获作物 180 株', '收获奇异作物 5 株'],
    enRequirements: ['Harvest 180 crops', 'Harvest 5 Alien crops'],
    viRequirements: ['Thu hoạch 180 cây trồng', 'Thu hoạch 5 cây Kỳ Dị'],
    unlocks: ['单次堆肥上限 50→55 袋'],
    enUnlocks: ['Compost cap 50→55 bags'],
    viUnlocks: ['Giới hạn ủ phân 50→55 bao'],
    maxFertilizerBags: 50,
  },
  {
    level: 9,
    requirements: ['累计收获作物 250 株', '累计施肥 80 次'],
    enRequirements: ['Harvest 250 crops', 'Fertilize 80 times'],
    viRequirements: ['Thu hoạch 250 cây trồng', 'Bón phân 80 lần'],
    unlocks: ['单次堆肥上限 55→60 袋'],
    enUnlocks: ['Compost cap 55→60 bags'],
    viUnlocks: ['Giới hạn ủ phân 55→60 bao'],
    maxFertilizerBags: 55,
  },
  {
    level: 10,
    requirements: ['累计收获作物 300 株', '累计施肥 100 次'],
    enRequirements: ['Harvest 300 crops', 'Fertilize 100 times'],
    viRequirements: ['Thu hoạch 300 cây trồng', 'Bón phân 100 lần'],
    unlocks: ['单次堆肥上限 60→65 袋'],
    enUnlocks: ['Compost cap 60→65 bags'],
    viUnlocks: ['Giới hạn ủ phân 60→65 bao'],
    maxFertilizerBags: 60,
  },
  {
    level: 11,
    requirements: ['收获奇异作物 10 株', '收获丰硕作物 10 株'],
    enRequirements: ['Harvest 10 Alien crops', 'Harvest 10 Giant crops'],
    viRequirements: ['Thu hoạch 10 cây Kỳ Dị', 'Thu hoạch 10 cây Tươi Tốt'],
    unlocks: ['单次堆肥上限 65→70 袋'],
    enUnlocks: ['Compost cap 65→70 bags'],
    viUnlocks: ['Giới hạn ủ phân 65→70 bao'],
    maxFertilizerBags: 65,
  },
  {
    level: 12,
    requirements: ['累计收获作物 350 株', '收获金色/果王作物 1 株'],
    enRequirements: ['Harvest 350 crops', 'Harvest 1 Gold / King crop'],
    viRequirements: ['Thu hoạch 350 cây trồng', 'Thu hoạch 1 cây Vàng / Quả Vua'],
    unlocks: ['解锁 68 种焕彩果王（含 17 种稀有材质）', '称号：田下老农', '单次堆肥上限 70→75 袋'],
    enUnlocks: ['Unlock all 68 Radiant King crops (incl. 17 Material variants)', 'Title: Master Farmer', 'Compost cap 70→75 bags'],
    viUnlocks: ['Mở khóa 68 Vua Rực Rỡ (gồm 17 chất liệu hiếm)', 'Danh hiệu: Lão Nông Kinh Nghiệm', 'Giới hạn ủ phân 70→75 bao'],
    maxFertilizerBags: 75,
  },
];
