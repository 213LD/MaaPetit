"""Verified 《星布谷地》(Petit Planet) daily task constants from ed.obb."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ModuleResult:
    label: str
    status: str  # "done" | "skipped" | "not_found" | "failed"
    summary: str


# Daily limits & price reset clocks (BStoreGoodsPriceCfg, BCropTradingLimitCfg, etc.)
STAR_ANCHOR_DAILY_LIMIT = 3
CROP_MARKET_DAILY_LIMIT = 200       # BCropTradingLimitCfg (slot 154)
CROP_MARKET_PRICE_RESET_HOURS = (12, 20)  # CROP_MARKET_CONST_TYPE_DAILY_PRICE_RESET_TIME (slot 155)
REBEL_OPEN_STONE_DAILY_LIMIT = 3    # 热贝尔开石每日 3 块

# All 14 Crop Market crops (slot 153): name -> (item_id, normal_pct, max_pct)
CROP_MARKET_CROPS: dict[str, tuple[int, int, int]] = {
    "小麦": (30215, 100, 300),
    "番茄": (30220, 100, 300),
    "甜瓜": (120008, 100, 300),
    "水稻": (120027, 100, 300),
    "百香果": (30261, 100, 300),
    "土豆": (120040, 100, 300),
    "菠萝": (120054, 100, 300),
    "卷心菜": (120068, 100, 300),
    "辣椒": (120082, 100, 300),
    "玉米": (0, 100, 300),
    "草莓": (120110, 100, 300),
    "黄瓜": (120124, 100, 300),
    "胡萝卜": (120138, 100, 300),
    "茄子": (120152, 100, 300),
}

# StarExpress resident recipients (slot 640) & Rider daily limits (slot 598)
STAR_EXPRESS_NPCS: tuple[str, ...] = (
    "蛮蛮",
    "绵朵莉",
    "热贝尔",
    "伊佐奇",
    "云果",
    "多杰朗",
    "萨飞里",
    "纳蕾娜",
    "哈佩诺",
    "缇卡",
    "鹤玉",
)
STAR_EXPRESS_DAILY_LOCAL_LIMIT = 3

# Verified resident gift preferences (slots 502 & 505) for low-cost NPC gifting
NPC_GIFT_PREFERENCES: dict[str, dict[str, tuple[str, ...]]] = {
    "绵朵莉": {"like": ("玩偶", "蓝色", "白色", "连衣裙"), "dislike": ("金属",)},
    "幻雪": {"like": ("书架", "书桌", "紫色", "连衣裙"), "dislike": ()},
    "伊佐奇": {"like": ("黄色", "木制", "野营装饰", "运动"), "dislike": ()},
    "云果": {"like": ("竹制", "农牧装饰", "红色", "绿色"), "dislike": ("塑料", "黑色")},
    "多杰朗": {"like": ("红色", "橙色", "藤草", "帽子"), "dislike": ("金属",)},
    "巴彦": {"like": ("石头", "青绿色", "户外爱好者"), "dislike": ("塑料",)},
    "萨飞里": {"like": ("藤草", "棕色", "手套"), "dislike": ("浴缸",)},
}

# Official phone app labels (BMobilePhoneCfg slot 397 + BOpenStateCfg slot 525)
PHONE_APPS: dict[str, tuple[str, ...]] = {
    "lemi_footprints": ("络米足迹", "每日足迹"),
    "activity_center": ("活动中心", "活动"),
    "little_corner": ("小街角",),
    "star_express": ("星订单",),
    "curio_shop": ("奇物商城", "商城"),
    "curio_gacha": ("奇物礼盒",),
    "map": ("地图",),
    "stellar_bay": ("星湾",),
    "friend_social": ("友呼",),
    "memo": ("备忘录",),
    "camera": ("相机",),
    "photo_album": ("相册",),
    "planet_build": ("星球建设",),
    "appearance": ("穿搭盒子",),
    "diy_handbook": ("创想卡集",),
    "codex": ("拾光收藏",),
    "homi_decor": ("米友家装",),
    "life_guide": ("生活指南",),
    "unstuck": ("脱离",),
}

# Known daily/sign-in activity tabs (BActivityUICfg, slot 16)
ACTIVITY_DAILY_TABS: tuple[str, ...] = (
    "暖冬集雪签",
    "树下七日七盏茶",
    "种星成长礼",
    "冬天送温暖",
    "新春年货铺",
    "野咖啡代理店长",
    "新春节·暖洋欢聚",
    "叮铃！星礼节来临",
    "烟火迎新年",
    "牵星日，相遇星光",
    "致种星人的一封信",
)

# 78 rotating daily footprint missions (BDailyMissionGroupCfg, slot 161)
# grouped by MaaPetit automation tier:
#   A: pure UI / single shop / wheel / photo
#   B: home fixed station (StarExpress / cooking / crafting / flower garden)
#   C: NPC & Galactic Bazaar social
#   D: open-world random collection / StarSea travel
DAILY_MISSION_TIERS: dict[str, tuple[str, ...]] = {
    "A": (
        "好运转盘",
        "种子购物",
        "家具购置",
        "积极靠岸",
        "摄影达人",
        "发型染色",
        "生物出售",
    ),
    "B": (
        "送货达人",
        "送货生涯",
        "烹饪佳肴",
        "鱼的菜肴",
        "海的佳肴",
        "创想制造",
        "盆景园艺",
        "装饰家园",
        "种植鲜花",
        "鲜花收获",
        "收获鲜花",
        "建桥专家",
        "通达之路",
        "海景微观",
        "虫景微观",
        "鱼景微观",
    ),
    "C": (
        "友邻赠礼",
        "友邻闲聊",
        "友邻合拍",
        "友邻农展",
        "友邻鱼展",
        "友邻虫展",
        "街市巡展",
        "街市鱼秀",
        "街市海秀",
        "赠花余香",
        "街乐果冻",
    ),
    "D": (
        "钓鱼生涯",
        "捕虫生涯",
        "稀有的虫",
        "赶海生涯",
        "伐木生涯",
        "挖矿生涯",
        "工匠收集",
        "贝壳收获",
        "惊喜土包",
        "飞的流星",
        "漂流的星",
        "星海登陆",
        "星海钓鱼",
        "拜访星球",
        "拜访惊喜",
    ),
}

# Route map from rotating daily mission title -> automated handler hint
DAILY_MISSION_ROUTES: dict[str, str] = {
    "好运转盘": "galactic_bazaar",
    "积极靠岸": "daily_shop",
    "摄影达人": "quick_photo",
    "送货达人": "star_express",
    "送货生涯": "star_express",
    "种子购物": "crop_market",
    "街乐果冻": "galactic_bazaar",
}


def classify_daily_mission(title: str) -> str | None:
    """Return automation tier ('A'/'B'/'C'/'D') if title matches a known daily mission."""
    for tier, names in DAILY_MISSION_TIERS.items():
        for name in names:
            if name in title:
                return tier
    return None


def route_for_daily_mission(title: str) -> str | None:
    """Return target MaaPetit handler key for an automatable rotating daily mission."""
    for name, route in DAILY_MISSION_ROUTES.items():
        if name in title:
            return route
    return None
