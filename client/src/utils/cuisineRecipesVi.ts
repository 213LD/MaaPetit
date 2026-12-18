/**
 * Vietnamese labels for the cooking data (community-maintained language).
 *
 * Game terms (dish books, buffs, cookware, ingredients and the Premium/Prime quality
 * suffixes "Cao Cấp"/"Đặc Biệt") follow the official Vietnamese names shown on the
 * gameta.gg Petit Planet wiki. Missing entries fall back to the English tables.
 */
import type {
  BuffFamilyId,
  CookingApplianceId,
  DishCategoryId,
  DishQuality,
  IngredientId,
  PantryGroupId,
} from './cuisineRecipes';

export const VI_APPLIANCE_LABELS: Record<CookingApplianceId, string> = {
  pot: 'Nồi',
  oven: 'Lò Nướng',
  juicer: 'Máy Ép Trái Cây',
  any: 'Mọi dụng cụ nấu',
};

export const VI_CATEGORY_LABELS: Record<DishCategoryId, { label: string; hint: string }> = {
  simple: { label: 'Món Đơn Giản', hint: '2 nguyên liệu; chi phí thấp, hợp để hồi thể lực hằng ngày' },
  signature: { label: 'Món Chủ Đạo', hint: '3 nguyên liệu; hồi thể lực khá, kèm hiệu ứng Bậc 1–3' },
  banquet: { label: 'Món Đãi Khách', hint: '4 nguyên liệu; hồi nhiều thể lực, hiệu ứng Bậc 2–3 mạnh' },
  free: { label: 'Nấu tự do', hint: '2 nguyên liệu Đồ Chay/Món Thịt bất kỳ; dễ tự cung cấp đồ ăn treo máy' },
  secret: { label: 'Bí Quyết', hint: 'Công thức độc quyền, mở qua độ thân thiết với Hàng Xóm, sinh nhật hoặc nhiệm vụ' },
  miracle: { label: 'Đại Tiệc Kỳ Tích', hint: 'Từ cấp nấu ăn 4, nấu món cùng loại có thể may mắn nâng cấp (+180 thể lực)' },
  mysterious: { label: 'Món Ăn Bí Ẩn', hint: 'Không cố định nguyên liệu; tạo ra từ kết hợp lạ hoặc nấu hỏng' },
};

export const VI_QUALITY_LABELS: Record<DishQuality, { label: string; short: string }> = {
  normal: { label: 'Thường', short: 'Thường' },
  purple: { label: 'Cao Cấp (Tím)', short: 'Cao Cấp' },
  gold: { label: 'Đặc Biệt (Vàng)', short: 'Đặc Biệt' },
};

export const VI_BUFF_FAMILIES: Record<BuffFamilyId, { label: string; summary: string }> = {
  fishing: {
    label: 'Sức Mạnh Câu Cá',
    summary: 'Cải thiện cảm giác câu và sức chịu khi cá cắn/kéo; hợp câu cá ven biển và ở Chợ',
  },
  stealth: {
    label: 'Bước Chân Nhẹ Nhàng',
    summary: 'Khó làm sinh vật giật mình khi rón rén; hợp nhặt đồ bờ biển và bắt côn trùng',
  },
  chop: {
    label: 'Chặt Phá Mạnh Tay',
    summary: 'Tăng hiệu suất chặt cây, đập đá và thu thập',
  },
  sow: {
    label: 'Gieo Rắc Mạnh Mẽ',
    summary: 'Tăng hiệu suất gieo hạt, tưới nước và chăm sóc cây trồng',
  },
  till: {
    label: 'Xới Đất Nhanh',
    summary: 'Xới đất nhanh hơn cho các mảnh ruộng lớn',
  },
  happy: {
    label: 'Lan Tỏa Niềm Vui',
    summary: 'Chia sẻ món vui với người khác để cùng hồi thể lực và hưởng hiệu ứng món ăn',
  },
  mystery: {
    label: 'Hương Vị Bí Ẩn',
    summary: 'Hương vị khó tả từ món bí ẩn (180 giây; ghé nhà vệ sinh sẽ đỡ hơn)',
  },
  none: {
    label: 'Chỉ hồi thể lực',
    summary: 'Chỉ hồi thể lực, thường dùng làm đồ ăn tự động khi treo máy',
  },
};

export const VI_PANTRY_GROUPS: Record<PantryGroupId, string> = {
  fish: 'Cá (câu cá)',
  seafood: 'Hải Sản (nhặt bờ biển)',
  grain_dairy: 'Ngũ Cốc, Sữa & Thịt',
  vegetable: 'Rau Củ & Nấm',
  fruit_flower: 'Trái Cây & Hoa',
};

export const VI_PANTRY_OPTION_LABELS: Partial<Record<IngredientId, string>> = {
  any_fish: 'Cá',
  freshwater_fish: 'Cá Nước Ngọt',
  sea_fish: 'Cá Biển',
  any_seafood: 'Hải Sản',
  shrimp: 'Tôm',
  crab: 'Cua',
  shellfish: 'Sò Ốc',
  lobster: 'Tôm Hùm',
  sea_urchin: 'Nhum Biển',
  any_grain: 'Ngũ Cốc',
  wheat: 'Lúa Mì',
  rice: 'Lúa Gạo',
  milk: 'Sữa',
  egg: 'Trứng',
  meat: 'Thịt',
  any_veg: 'Rau Củ',
  red_veg: 'Rau Củ Đỏ',
  green_veg: 'Rau Củ Xanh',
  yellow_veg: 'Rau Củ Vàng',
  tomato: 'Cà Chua',
  carrot: 'Cà Rốt',
  potato: 'Khoai Tây',
  cucumber: 'Dưa Chuột',
  cabbage: 'Bắp Cải',
  chili: 'Ớt',
  garlic: 'Tỏi',
  eggplant: 'Cà Tím',
  corn: 'Ngô',
  bamboo_shoot: 'Măng Tre',
  mushroom: 'Nấm',
  any_fruit: 'Trái Cây',
  red_fruit: 'Trái Cây Đỏ',
  green_fruit: 'Trái Cây Xanh',
  yellow_fruit: 'Trái Cây Vàng',
  blue_fruit: 'Trái Cây Xanh Lam',
  apple: 'Táo',
  strawberry: 'Dâu Tây',
  melon: 'Dưa Lưới',
  pineapple: 'Dứa',
  mango: 'Xoài',
  avocado: 'Bơ',
  cactus_fruit: 'Quả Xương Rồng',
  plum: 'Mận',
  blueberry: 'Việt Quất',
  dragon_fruit: 'Thanh Long',
  passion_fruit: 'Chanh Dây',
  flower: 'Hoa',
};

export const VI_PANTRY_PRESETS: Record<string, { label: string; description: string }> = {
  fishing_loop: {
    label: 'Tự cung cấp bằng câu cá',
    description: 'Món hồi thể lực treo máy chỉ dùng cá thường câu được (không cần nguyên liệu hiếm)',
  },
  beachcombing_loop: {
    label: 'Tự cung cấp bằng nhặt bờ biển',
    description: 'Món hồi thể lực chỉ dùng hải sản / tôm / cua / sò ốc thường',
  },
  fishing_plus_farm: {
    label: 'Cá + nông sản',
    description: 'Kết hợp cá với lúa mì, lúa gạo và cà chua để có Sức Mạnh Câu Cá và món chính hiệu quả',
  },
  farm_basics: {
    label: 'Nông sản cơ bản',
    description: 'Món thường ngày chỉ dùng ngũ cốc, rau củ/trái cây phổ biến và nấm loại thường',
  },
};

export const VI_BUFF_LABELS: Record<string, string> = {
  '大力播洒一阶': 'Gieo Rắc Mạnh Mẽ Bậc 1',
  '大力播洒二阶': 'Gieo Rắc Mạnh Mẽ Bậc 2',
  '大力播洒三阶': 'Gieo Rắc Mạnh Mẽ Bậc 3',
  '大力敲伐一阶': 'Chặt Phá Mạnh Tay Bậc 1',
  '大力敲伐二阶': 'Chặt Phá Mạnh Tay Bậc 2',
  '大力敲伐三阶': 'Chặt Phá Mạnh Tay Bậc 3',
  '快速翻土一阶': 'Xới Đất Nhanh Bậc 1',
  '快速翻土二阶': 'Xới Đất Nhanh Bậc 2',
  '快速翻土三阶': 'Xới Đất Nhanh Bậc 3',
  '轻盈潜行一阶': 'Bước Chân Nhẹ Nhàng Bậc 1',
  '轻盈潜行二阶': 'Bước Chân Nhẹ Nhàng Bậc 2',
  '轻盈潜行三阶': 'Bước Chân Nhẹ Nhàng Bậc 3',
  '钓鱼之力一阶': 'Sức Mạnh Câu Cá Bậc 1',
  '钓鱼之力二阶': 'Sức Mạnh Câu Cá Bậc 2',
  '钓鱼之力三阶': 'Sức Mạnh Câu Cá Bậc 3',
  '快乐传递一阶': 'Lan Tỏa Niềm Vui Bậc 1',
  '快乐传递二阶': 'Lan Tỏa Niềm Vui Bậc 2',
  '神秘的味道': 'Hương Vị Bí Ẩn',
};

export const VI_TAG_LABELS: Record<string, string> = {
  '主食': 'Món chính',
  '汤羹': 'Canh Súp',
  '炒菜': 'Món Xào',
  '炖菜': 'Món Hầm',
  '炸物': 'Đồ Chiên',
  '烧烤': 'Xiên Nướng',
  '烤焙': 'Lò nướng',
  '甜点': 'Tráng Miệng',
  '素菜': 'Đồ Chay',
  '荤素菜': 'Chay Mặn',
  '荤菜': 'Món Thịt',
  '饮品': 'Đồ Uống',
};

export const VI_SLOT_LABELS: Record<string, string> = {
  '仙人掌果': 'Quả Xương Rồng',
  '卷心菜': 'Bắp Cải',
  '土豆': 'Khoai Tây',
  '大蒜': 'Tỏi',
  '奶': 'Sữa',
  '小麦': 'Lúa Mì',
  '李子': 'Mận',
  '水果类': 'Trái Cây',
  '水果类/鲜花': 'Trái Cây hoặc Hoa',
  '水稻': 'Lúa Gạo',
  '海胆': 'Nhum Biển',
  '海鱼': 'Cá Biển',
  '海鲜': 'Hải Sản',
  '淡水鱼': 'Cá Nước Ngọt',
  '火龙果': 'Thanh Long',
  '牛油果': 'Bơ',
  '玉米': 'Ngô',
  '甜瓜': 'Dưa Lưới',
  '番茄': 'Cà Chua',
  '百香果': 'Chanh Dây',
  '竹笋': 'Măng Tre',
  '素菜/荤菜': 'Đồ Chay hoặc Món Thịt',
  '红色水果': 'Trái Cây Đỏ',
  '红色蔬菜': 'Rau Củ Đỏ',
  '绿色水果': 'Trái Cây Xanh',
  '绿色蔬菜': 'Rau Củ Xanh',
  '蓝色水果': 'Trái Cây Xanh Lam',
  '肉': 'Thịt',
  '胡萝卜': 'Cà Rốt',
  '芒果': 'Xoài',
  '苹果': 'Táo',
  '茄子': 'Cà Tím',
  '草莓': 'Dâu Tây',
  '荤菜': 'Món Thịt',
  '菠萝': 'Dứa',
  '蓝莓': 'Việt Quất',
  '蔬菜类': 'Rau Củ',
  '蘑菇': 'Nấm',
  '虾类': 'Tôm',
  '蛋': 'Trứng',
  '蟹类': 'Cua',
  '谷物类': 'Ngũ Cốc',
  '贝类': 'Sò Ốc',
  '辣椒': 'Ớt',
  '鱼类': 'Cá',
  '鲜花': 'Hoa',
  '黄瓜': 'Dưa Chuột',
  '黄色水果': 'Trái Cây Vàng',
  '黄色蔬菜': 'Rau Củ Vàng',
  '龙虾': 'Tôm Hùm',
};

/** Quest titles have no official Vietnamese names yet, so they keep the English titles. */
export const VI_NOTES: Record<string, string> = {
  '云果最爱料理': 'Món yêu thích của Yunguo',
  '任务「大年初四，起灶来」获得': 'Nhận từ nhiệm vụ Spring Revel Day 4: Fire Up the Stove',
  '任务「星球团圆宴」获得': 'Nhận từ nhiệm vụ Planet Reunion Dinner',
  '任务「最重要的消费者」获得': 'Nhận từ nhiệm vụ The Most Important Customer',
  '任务「花灯寄福」获得': 'Nhận từ nhiệm vụ Lantern Blessings',
  '无固定食材，异常或特殊搭配产出': 'Không cố định nguyên liệu; tạo ra từ kết hợp lạ hoặc nấu hỏng',
  '星礼节任务获得': 'Nhận từ nhiệm vụ Starry Surprise Day',
  '格连生日赠礼获得': 'Quà sinh nhật từ Glenn',
  '烹饪 Lv.4 后制作任意主食概率触发': 'Bất kỳ món chính nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '烹饪 Lv.4 后制作任意汤羹概率触发': 'Bất kỳ món Canh Súp nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '烹饪 Lv.4 后制作任意炒菜概率触发': 'Bất kỳ Món Xào nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '烹饪 Lv.4 后制作任意炖菜概率触发': 'Bất kỳ Món Hầm nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '烹饪 Lv.4 后制作任意炸物概率触发': 'Bất kỳ món Đồ Chiên nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '烹饪 Lv.4 后制作任意烧烤概率触发': 'Bất kỳ món Xiên Nướng nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '烹饪 Lv.4 后制作任意甜点概率触发': 'Bất kỳ món Tráng Miệng nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '烹饪 Lv.4 后制作任意饮品概率触发': 'Bất kỳ Đồ Uống nào bạn nấu, nếu may mắn, có thể trở thành món này từ cấp nấu ăn 4.',
  '艾莎莎尼生日赠礼获得': 'Quà sinh nhật từ Elsasani',
  '莫白生日赠礼获得': 'Quà sinh nhật từ Mobai',
  '通过云果获得食谱': 'Học công thức từ Yunguo',
  '通过伊佐奇获得食谱': 'Học công thức từ Isaki',
  '通过哈佩诺获得食谱；荤菜可用特优(紫)虾、蟹或鱼类': 'Học công thức từ Harpeno; ô Món Thịt nhận Tôm, Cua hoặc Cá Cao Cấp (Tím)',
  '通过多杰朗获得食谱': 'Học công thức từ Dorjelang',
  '通过热贝尔获得食谱': 'Học công thức từ Rebella',
  '通过纳蕾娜获得食谱': 'Học công thức từ Nerina',
  '通过绵朵莉获得食谱': 'Học công thức từ Medowlyn',
  '通过缇卡获得食谱': 'Học công thức từ Tika',
  '通过萨飞里获得食谱': 'Học công thức từ Msafiri',
  '通过蛮蛮获得食谱': 'Học công thức từ Manna',
  '通过鹤玉获得食谱': 'Học công thức từ Heyu',
};

/** Handbook detail notes (cookingDetails.json `notes`), keyed by the Chinese text. */
export const VI_DETAIL_NOTES: Record<string, string> = {
  '斜杠两侧食材任选其一。': 'Chọn một trong các nguyên liệu hai bên dấu gạch chéo.',
  '1.0 新增；游戏资料没有单条菜谱的解锁等级，待实机核实。':
    'Mới từ bản 1.0; dữ liệu game chưa có cấp mở khóa của từng công thức, cần kiểm tra trong game.',
  '见于 1.0 正式版配置；单条解锁条件尚未确认。':
    'Có trong cấu hình bản chính thức 1.0; điều kiện mở khóa của từng công thức chưa được xác nhận.',
};

/** Fallback Vietnamese names for cookable materials not listed in viNames.json. */
export const VI_MATERIAL_FALLBACK_NAMES: Readonly<Record<string, string>> = {
  苹果: 'Táo',
  李子: 'Mận',
  牛油果: 'Bơ',
  芒果: 'Xoài',
  仙人掌果: 'Quả Xương Rồng',
  竹笋: 'Măng Tre',
  香菇: 'Nấm Hương',
  金针菇: 'Nấm Kim Châm',
  平菇: 'Nấm Sò',
  杏鲍菇: 'Nấm Đùi Gà',
  肉: 'Thịt',
  蛋: 'Trứng',
  奶: 'Sữa',
};
