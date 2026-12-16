# Pipeline 与模型约定

MaaPetit 的流水线文件与推理模型存放在 `resource/` 目录下。与以纯 JSON 状态机驱动的传统项目不同，MaaPetit 用 JSON 节点承担三项职责：声明任务入口与超时、承载 `pipeline_override` 配置参数、编排启动期与通用 HUD 的 OCR 识别；复杂的 3D 寻路、钓鱼控竿和灶台防紫金校验则下沉到 Python Agent 自定义动作中执行。

## Pipeline 目录组织

`resource/pipeline/` 共包含 5 个 JSON 文件（合计 62 个节点），MaaFramework 加载 `default` 资源集时会将它们合并到同一节点命名空间：

| 文件路径 | 节点数 | 关键节点示例 | 职责说明 |
| --- | --- | --- | --- |
| `resource/pipeline/common.json` | 24 | `MaaPetit_ClaimMail`, `MaaPetit_CoastalFishing`, `MaaPetit_CoastalPatrolTest`, `MaaPetit_AutoCook`, `MaaPetit_Daily_Message`, `MaaPetit_UITemplate` | 全部日常、钓鱼、做菜、关闭游戏与开发调试任务的 `entry` 入口节点，外加通用消息回传、全屏 OCR 与主界面/奖励层检测节点 |
| `resource/pipeline/exploration.json` | 14 | `MaaPetit_Exploration`, `MaaPetit_Assist_Dialogue`, `MaaPetit_Assist_DialogueChoice`, `MaaPetit_Assist_Pickup`, `MaaPetit_Assist_PickupFilter` | 常驻辅助主循环入口节点，以及 11 项辅助开关和过滤参数的载体节点 |
| `resource/pipeline/start_game.json` | 14 | `MaaPetit_StartGame`, `MaaPetit_StartGame_Enter`, `MaaPetit_StartGame_UpdateConfirm`, `MaaPetit_StartGame_Login` | 预任务启动器拉起、热更新弹窗确认（`And` / `Or` 组合识别）、登录点击与主界面就绪检测 |
| `resource/pipeline/game_keys.json` | 7 | `MaaPetit_Key_Phone`, `MaaPetit_Key_Map`, `MaaPetit_Key_Backpack`, `MaaPetit_Key_Menu`, `MaaPetit_Key_Interact`, `MaaPetit_Key_Jump`, `MaaPetit_Key_Skip` | 逻辑按键动作节点，默认绑定 `PressConfiguredKeyAction`，接收全局键位选项的覆盖参数 |
| `resource/pipeline/runtime_options.json` | 3 | `MaaPetit_FocusLost`, `MaaPetit_DisplayProfile`, `MaaPetit_MouseMotion` | 窗口失焦行为、画面比例配置与鼠标/镜头移动风格载体节点，由 `agent/task_control.py`、`agent/game_view.py` 和 `agent/navigation/controller.py` 在运行期读取 |

## 节点编写与坐标约定

### 逻辑坐标系（`1280x720`）

`interface.json` 将 `petit_windows` 控制器的 `display_short_side` 固定为 `720`。在默认的 16:9 窗口模式（`Windowed16x9`）下，无论游戏实际窗口是 `1920x1080` 还是 `2560x1440`，传入流水线和 Python Agent 的图像都会按短边等比缩放到 `1280x720`。

- Pipeline 节点中的所有 `roi`（格式为 `[x, y, width, height]`，4 个非负整数）均以 `1280x720` 为基准填写。
- 当用户切换为 `Fullscreen16x10`（如 `1920x1200` 或 `2560x1600`）时，控制器保留原生截图尺寸，由 Python 侧 `agent/game_view.py` 验证比例并完成 HUD 锚点重映射。

### 三类常见节点形态

1. **任务入口节点**：采用 `"recognition": "DirectHit"` 与 `"action": "Custom"`，显式声明毫秒级 `"timeout"`（如日常领奖 `90000` 至 `180000`，海岸巡逻与绕桥钓鱼 `7200000`）。`custom_action_param` 提供默认字典，运行期与用户选项的 `pipeline_override` 深度合并。
2. **参数载体节点**：如 `MaaPetit_FocusLost` 或 `MaaPetit_Assist_PickupFilter`，动作指向 `"maapetit.feature_settings"`（执行体直接返回成功）。Python 代码无需真正调度该节点，而是调用 `client_config.node_action_params(context, "MaaPetit_FocusLost")` 直接提取合并后的 `custom_action_param` JSON。
3. **前端状态回传节点**：`MaaPetit_Daily_Message` 绑定 `"LogMessageAction"`。Python 动作在执行中可通过 `context.run_task("MaaPetit_Daily_Message", {"MaaPetit_Daily_Message": {"focus": {"Node.Action.Starting": "提示文本"}}})` 向桌面客户端与 WebSocket 实时推送步骤提示。

## 自定义 Action 与 Recognition 注册表

所有 Python 扩展均通过 `agent/registration.py` 中的 `@agent_action` 和 `@agent_recognition` 装饰器注册，并在 `agent/main.py` 启动时集中导入。装饰器统一接管以下横切逻辑：

- 进入 `task_session(context, task_id)`，自动响应窗口失焦暂停、恢复重截帧与首帧分辨率校验。
- 捕获 `TaskStopped` 及一切未处理异常并转换为明确的失败返回值（`False` 或 `None`），防止异常穿透 ctypes 布尔回调产生未定义行为。
- 动作返回失败或抛出异常时，自动通过 `session.evidence.save()` 保存现场帧与堆栈尾部，并推送 `MaaPetit_Daily_Message` 提示。
- 统计节点耗时与业务指标，对非静默动作发送匿名 `task_summary` 事件；若装饰器声明了 `stop_on_failure=True`，失败后会立即调用 `context.tasker.post_stop()` 终止后续队列。

### Custom Action 全表（18 个 `maapetit.*` 动作 + 4 个内部/调试动作）

仓库当前在 12 个模块中共注册 22 个 `@agent_action` 名称，包含 18 个 `maapetit.*` 标准命名空间动作与 4 个 `PascalCase` 内部辅助或开发占位动作：

| 注册名 | 入口文件与位置 | `stop_on_failure` | 绑定节点示例 | 职责说明 |
| --- | --- | --- | --- | --- |
| `maapetit.start_game` | `agent/action/start_game.py:86` | `True` | `MaaPetit_StartGame` | 拉起官方启动器或附着已有窗口，处理更新确认并等待进入游戏主界面 |
| `maapetit.close_game` | `agent/action/close_game.py:61` | `False` | `MaaPetit_CloseGame` | 按 `graceful_wait` 发送优雅关闭信号，超时后按 `force_kill` 结束当前连接的游戏进程 |
| `maapetit.claim_mail` | `agent/action/claim_tasks.py:309` | `False` | `MaaPetit_ClaimMail` | 打开手机飞件箱一键领取附件，可选清理已读飞件 |
| `maapetit.claim_events` | `agent/action/claim_tasks.py:360` | `False` | `MaaPetit_ClaimEvents` | 巡检活动中心红点分页，执行每日签到与活动奖励领取 |
| `maapetit.claim_bazaar_daily` | `agent/action/claim_tasks.py:478` | `False` | `MaaPetit_ClaimBazaarDaily` | 前往或打开星空街市活动页，领取每日交游进度奖励 |
| `maapetit.claim_footprints` | `agent/action/claim_tasks.py:592` | `False` | `MaaPetit_ClaimFootprints` | 打开络米足迹手册，领取每日里程与阶段奖励 |
| `maapetit.redeem_codes` | `agent/action/claim_tasks.py:1073` | `False` | `MaaPetit_RedeemCodes` | 依次填入内置公测兑换码与用户自定义补充码并记录已兑换状态 |
| `maapetit.claim_encyclopedia` | `agent/action/claim_tasks.py:1329` | `False` | `MaaPetit_ClaimEncyclopedia` | 巡检万象收藏各生物与图鉴分类，批量领取新解锁图鉴奖励 |
| `maapetit.auto_navigate` | `agent/action/claim_tasks.py:1449` | `False` | `MaaPetit_AutoNavigate` | 基于地图信标追踪与 3D 视角伺服，自动跑向星空街市传送口或指定友邻 |
| `maapetit.coastal_fishing` | `agent/action/coastal_fishing.py:302` | `False` | `MaaPetit_CoastalFishing`, `MaaPetit_CoastalPatrolTest` | 海岸巡逻钓鱼：水岸分割沿线奔跑、礁石尽头平滑掉头、`M` 图内陆定位返海与品质筛选（支持 `patrol_only: true` 纯巡逻测试） |
| `maapetit.bazaar_bridge_fishing` | `agent/action/bazaar_bridge_fishing.py:120` | `False` | `MaaPetit_BazaarBridgeFishing` | 星空街市 H 形双桥面巡回寻鱼、多人抢鱼回避与连续垂钓 |
| `maapetit.auto_cook` | `agent/action/cooking.py` | `False` | `MaaPetit_AutoCook` | 灶台连续烹饪，内置槽位双帧品质范围校验（蓝色/紫色/金色及以下）与高品质食材确认弹窗自动取消/确认 |
| `maapetit.exploration` | `agent/action/exploration.py:9` | `False` | `MaaPetit_Exploration` | 手操探索期间的常驻后台轮询入口，按开关调度 11 项轻量辅助 |
| `maapetit.feature_settings` | `agent/action/daily_config.py:19` | `False` | `MaaPetit_FocusLost`, `MaaPetit_Assist_*` | 静态遥测豁免的配置载体动作，供运行时查询 `pipeline_override` 参数 |
| `maapetit.daily_module` | `agent/action/daily_tasks.py:116` | `False` | `MaaPetit_CropMarket`, `MaaPetit_GalacticBazaar` | 单独运行 `MODULE_REGISTRY` 中的指定开发中日常子模块 |
| `maapetit.shop_item_scan` | `agent/action/shop_item_scan.py` | `False` | `MaaPetit_ShopItemScan` | 执行格连商店识别按键流水线：标题与商品 OCR、卡片扫描和聚合站自动发布 |
| `maapetit.game_key` | `agent/action/game_key.py:28` | `False` | 自定义按键节点 | 按逻辑动作名或键名执行单击/长按（与 `PressConfiguredKeyAction` 共用实现） |
| `PressConfiguredKeyAction` | `agent/action/game_key.py:34` | `False` | `MaaPetit_Key_*` | `resource/pipeline/game_keys.json` 使用的按键派发注册名（静态遥测豁免） |
| `LogMessageAction` | `agent/action/daily_config.py:10` | `False` | `MaaPetit_Daily_Message` | 将消息写入运行日志与客户端焦点提示流（静态遥测豁免） |
| `DailyRoutineAction` | `agent/action/daily_tasks.py:39` | `True` | `MaaPetit_DailyRoutine` | 按游戏日（`06:00` 刷新）编排开发中日常一条龙子模块并汇总完成状态 |
| `InspectUIAction` | `agent/action/daily_tasks.py:137` | `False` | `MaaPetit_InspectUI` | 开发者采图动作：导出遮黑右下角 UID 后的 `1280x720` 截图与全屏 OCR 框 JSON |

> [!NOTE]
> `agent/registration.py` 中的 `_TELEMETRY_SILENT_ACTIONS` 集合包含 `LogMessageAction`、`InspectUIAction`、`PressConfiguredKeyAction`、`maapetit.daily_config`、`maapetit.feature_settings` 与 `maapetit.game_key`，这些高频辅助动作执行完毕后不会触发 `task_summary` 遥测事件。`maapetit.shop_item_scan` 作为正式用户任务不在静默名单中。

### Custom Recognition（1 个）

MaaPetit 注册了 1 个自定义识别器 `maapetit.ui_template`（位于 `agent/recognition/ui_template.py:14`，对应基础节点 `MaaPetit_UITemplate`），用于解决游戏半透明 HUD 背景变化导致的常规 RGB 模板匹配漂移问题。

`custom_recognition_param` 支持以下字段：

| 参数名 | 类型 | 默认值 | 校验约束与行为 |
| --- | --- | --- | --- |
| `template` | `string \| string[]` | 必填 | 相对于 `resource/image/` 的模板路径（禁止路径穿越 `..`）；传入数组时按顺序匹配 |
| `roi` | `[int, int, int, int]` | 全图 `[0, 0, W, H]` | 截图内的裁剪区域 `[x, y, width, height]`，越界或非整数时返回错误详情 |
| `threshold` | `float \| float[]` | `0.8` | 归一化相关匹配（`cv2.TM_CCORR_NORMED`）阈值，范围 `[0, 1]`；若为数组须与 `template` 等长 |
| `gray_limit` | `[int, int]` | `[210, 255]` | 未设置 `color` 时生效，对灰度图做二值化高亮提取（要求 `0 <= low < high <= 255`） |
| `color` | `[[int,int,int], [int,int,int]]` | `null` | 可选 HSV 颜色过滤上下界 `[[H_low, S_low, V_low], [H_high, S_high, V_high]]`，上界不超过 `(180, 255, 255)` |
| `mask` | `bool` | `false` | 为 `true` 时提取模板 PNG 的 Alpha 通道作为 `matchTemplate` 掩码 |

命中时返回 `AnalyzeResult(box=[x, y, w, h], detail={"score": ..., "template": ..., "method": 3, ...})`；未命中或参数异常时 `box` 为 `None`，并在 `detail` 中附带最高得分或 `"error"` 原因。

## 模型文件清单与校验规则

`resource/model/` 下共存放 7 个模型与字典文件（6 个 ONNX 模型均统一为 Opset >= 13 且经 `scripts/optimize_onnx_models.py` 转换为 FP16-B 权重存储，计算与 I/O 保持 FP32）：

| 路径 | 大小（字节） | 用途 | 加载与推理后端 |
| --- | --- | --- | --- |
| `resource/model/ocr/det.onnx` | `5,000,578` | PP-OCRv6 small 文本区域检测 | MaaFramework 内置 OCR 引擎 |
| `resource/model/ocr/rec.onnx` | `10,627,354` | PP-OCRv6 small 中英文本行识别 | MaaFramework 内置 OCR 引擎 |
| `resource/model/ocr/keys.txt` | `93,655` | PP-OCRv6 识别字符表 | MaaFramework 内置 OCR 引擎 |
| `resource/model/fish/fish_det.onnx` | `6,390,551` | 钓鱼水面鱼影定位与形态检测 | `agent/ort_ctypes.py` 直调 `onnxruntime_maa.dll`（缺失时回退 `cv2.dnn`） |
| `resource/model/coastal/coastal_seg.onnx` | `3,869,965` | 海岸巡逻水岸线、沙滩与障碍物语义分割 | `agent/coastal_ai.py` 通过 `ort_ctypes.py` 推理（缺失时回退 `cv2.dnn`） |
| `resource/model/coastal/reticle_cls.onnx` | `114,742` | 海岸抛竿水花/准星状态分类 | `agent/coastal_ai.py` 通过 `ort_ctypes.py` 推理（缺失时回退 `cv2.dnn`） |
| `resource/model/inland/inland_seg.onnx` | `3,829,480` | 内陆湖泊、鱼塘水面、白线与耕种土路四类语义分割 | `agent/inland_ai.py` 通过 `ort_ctypes.py` 推理（缺失时回退 `cv2.dnn`） |

### `build/resource-models.lock.json` 锁定机制

OCR 三件套（`det.onnx`、`rec.onnx`、`keys.txt`）来自 `MaaXYZ/MaaCommonAssets` 仓库的 `OCR/ppocr_v6/small`（固定修订号 `dabcd4681ac990dc4361de26416d986abd80e4aa`，上游为 PaddleOCR，采用 `MIT` 与 `Apache-2.0` 许可；两个 `.onnx` 文件经 `scripts/optimize_onnx_models.py` 转换为 FP16-B）。`build/resource-models.lock.json` 记录了这 3 个文件的精确字节数与 SHA-256：

- `resource/model/ocr/det.onnx`：`d5608df1f49e7bce2373266127c0171cfb55bcd97d2937ef46db17eeabf5c2f6`
- `resource/model/ocr/keys.txt`：`769e7fa79bb297b5f18d8dbd149e364a45bc61f2b3f574e5ea836f0b261c23a6`
- `resource/model/ocr/rec.onnx`：`3095a0b67a50723faaa977eda5694e1c560fa472d3f4972787dff6943986fdd9`

`python scripts/release.py check` 会逐一比对文件大小与 SHA-256，不匹配时直接中断构建。若升级或替换 OCR 模型，必须同步更新 `build/resource-models.lock.json` 中的 `source`、`size`、`sha256` 以及根目录 `THIRD_PARTY_NOTICES.md`。鱼影与海岸模型随源码仓库直接纳入打包校验（单文件须小于 GitHub 的 `100 MiB` 上限）。
