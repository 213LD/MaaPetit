# Interface 与任务配置

MaaPetit 采用 MaaFramework ProjectInterface v2 规范（`interface_version: 2`）描述控制器、资源目录、Python Agent 进程、任务分组、任务队列与可调选项。主清单位于仓库根目录 `interface.json`，具体任务与选项按职责拆分在 `tasks/*.json` 与 `options/*.json` 中。

> [!NOTE]
> `interface.json`、`tasks/` 与 `options/` 均位于仓库根目录（打包后位于运行包根目录），不在 `resource/` 子目录下。修改或新增分片文件后，运行 `python scripts/release.py check` 可校验所有导入路径、语言文件与 JSON 语法。

## 文件分层结构

客户端与 `ai/mcp_server.py` 启动时先读取 `interface.json`，再按 `import` 数组的声明顺序依次读取分片文件并合并顶层字段：

- **列表型字段**（`task`、`pretask`、`preset`、`global_option`、`setting`）：按 `import` 顺序追加拼接。
- **字典型字段**（`option`）：按选项键名合并到同一命名空间，后导入的同名键会覆盖先导入的定义，因此所有分片中的选项键名须保持全局唯一。

当前 `interface.json` 导入的 17 个分片文件如下：

| 路径 | 包含顶层键 | 职责说明 |
| --- | --- | --- |
| `options/GameKeys.json` | `global_option`, `setting`, `option` | 游戏内手机、地图、背包、交互、对话推进键位，以及自动对话分支策略 |
| `options/Runtime.json` | `global_option`, `setting`, `option` | 游戏窗口失焦行为（`FocusLostBehavior`）、任务运行期间防止自动睡眠（`TaskKeepAwake`）、画面比例配置（`GameDisplayProfile`）与鼠标/镜头移动风格（`MouseMotionSpeed`） |
| `options/Gathering.json` | `option` | 采集相关选项 |
| `options/MacOSHost.json` | `option` | macOS 宿主相关选项 |
| `tasks/StartGame.json` | `pretask`, `option` | 队列前置预任务 `start_game`（启动官方启动器并进入主界面） |
| `tasks/Routine.json` | `option`, `task` | 飞件箱、活动中心、足迹手册、万象收藏、星空街市交游、自动寻路、兑换码共 7 项日常任务 |
| `tasks/Fishing.json` | `option`, `task` | 鱼塘自动钓鱼、海岸巡逻钓鱼、星空街市绕桥钓鱼，以及开发任务 `coastal_patrol_test` 与 `inspect_daily_ui` |
| `tasks/Cooking.json` | `option`, `task` | 自动做菜 `auto_cook`、商店批量购买食材 `shop_bulk_buy` 及其品质范围、轮数与购买参数选项 |
| `tasks/TreeChopping.json` | `option`, `task` | 自动砍树任务 `tree_chopping` 及路线选项 |
| `tasks/CloseGame.json` | `option`, `task` | 队列收尾关闭游戏任务 `close_game` |
| `tasks/Daily.json` | `option`, `task` | 开发中占位任务（`daily_routine`、`crop_market_check`、`galactic_bazaar_daily`）及其子模块选项 |
| `tasks/Exploration.json` | `global_option`, `setting`, `option` | 11 项常驻辅助开关与自动拾取过滤规则（通过设置项与 `MaaPetit_Exploration` 会话生效，不含队列 `task`） |
| `tasks/Gathering.json` | `option`, `task` | 采集相关任务及选项 |
| `tasks/Navigation.json` | `option`, `task` | 自动寻路相关任务及选项 |
| `tasks/Presets.json` | `preset` | 新建配置页时可选的 6 套内置任务预设 |
| `tasks/AutoRecovery.json` | `option`, `task` | 独立自动复位任务，通过友呼或指定星空码拜访星球，确认回家加载完成后按配置移动或等待 |
| `tasks/CustomMovement.json` | `option`, `task` | 独立自定义移动任务，按配置顺序模拟移动或等待按键 |

## interface.json 顶层字段

### 基础元数据与更新标识

| 字段 | 当前值 / 类型 | 说明 |
| --- | --- | --- |
| `interface_version` | `2` | MaaFramework ProjectInterface 协议主版本 |
| `name` / `label` | `"MaaPetit"` | 项目内部标识与显示名称 |
| `version` | `"0.1.19-beta.1"`（随发版递增） | 项目业务版本号，也是运行包、源码包、增量补丁与 Git 标签 `v<version>` 的唯一基准 |
| `welcome` / `description` / `contact` | `"$interface.*"` | 走多语言字典解析的欢迎语、简介与反馈渠道说明 |
| `license` | `"AGPL-3.0-only AND LGPL-3.0-only AND Apache-2.0 AND MIT"` | 聚合运行包涉及的代码、框架与模型 SPDX 许可表达式 |
| `github` | `"https://github.com/architect9331/MaaPetit"` | 上游仓库地址 |
| `mirrorchyan_rid` | `"MaaPetit"` | Mirror酱分发资源 ID，`mirrorchyan_multiplatform` 设为 `true` |
| `auto_update_ui` / `auto_update_maafw` | `true` / `true` | 允许客户端托管界面与底层框架更新检查 |
| `icon` | `"resource/icon.png"` | 应用图标相对路径 |
| `agent_OS` | `["win", "linux"]` | 当前支持的目标操作系统标识 |

### 多语言映射与 `$i18n_key` 解析

`languages` 字段将区域代码映射到语言包文件：

```json
"languages": {
  "zh_cn": "resource/i18n/zh_cn.json",
  "zh_tw": "resource/i18n/zh_cn.json",
  "en_us": "resource/i18n/en_us.json",
  "ja_jp": "resource/i18n/en_us.json",
  "ko_kr": "resource/i18n/en_us.json",
  "vi_vn": "resource/i18n/vi_vn.json"
}
```

在 `interface.json`、`tasks/*.json` 与 `options/*.json` 中，凡是 `label`、`description`、`pattern_msg` 字段以 `$` 开头（例如 `"$task.claim_mail.label"`），解析器会去掉前导 `$`，在当前语言 JSON 的扁平键值表中查找对应译文；若键名缺失则回退为去掉 `$` 后的原始键名字符串。`tests/test_i18n_integrity.py` 会在 CI 中校验中英语言包与所有 `$` 引用键的完整性；`vi_vn.json` 为社区维护语言包，CI 只校验其键名均被引用且不含中文，缺失的越南语键不会阻断构建。

### 控制器声明（`controller`）

MaaPetit 在 `interface.json` 中声明 1 个 Windows 控制器与 2 个 Linux 控制器（前端会根据后端操作系统自动过滤不可用的类型）：

| 字段 | `petit_windows` | `petit_linux_gamescope` | `petit_linux_portal` | 说明 |
| --- | --- | --- | --- | --- |
| `type` | `"Win32"` | `"Linux"` | `"Linux"` | 底层控制器类型 |
| `display_short_side` | `720` | `720` | `720` | 截图短边缩放基准；16:9 窗口统一归一化到 `1280x720` 逻辑坐标系 |
| 截图方式 | `FramePool`（回退 `DXGI_DesktopDup_Window` → `ScreenDC` → `PrintWindow`） | `PipeWire`（`pipewire_source: "Gamescope"`） | `PipeWire`（`pipewire_source: "Portal"`） | Windows 走桌面窗口帧池；Linux 走 PipeWire 节点或 ScreenCast 门户 |
| 输入方式 | `mouse: "Seize"`, `keyboard: "Seize"` | `input: "Libei"`（`use_win32_vk_code: true`） | `input: "UInput"`（`use_win32_vk_code: true`） | Linux 启用 `use_win32_vk_code: true`，自动将 Win32 VK 键码映射为 Linux evdev 码 |
| 其他关键字段 | `permission_required: true`，`class_regex` / `window_regex` | 运行时自动发现 Gamescope 节点与 EIS socket | 连接时弹出 ScreenCast 门户并由桌面输入屏幕像素尺寸 | Windows 端开启 HDR 兼容时还会外挂 `CustomController` 代理 |

当桌面端 `hdrCaptureMode` 处于 `auto`（默认）或 `force` 时，Rust 宿主会在 `Win32Controller` 外层透明挂载零 PNG 编解码的 `CustomController` 完成 FP16 GPU 色调映射，外层同样按 `display_short_side: 720` 输出 `CV_8UC3` 图像（16:10 全屏模式下改由 `set_screenshot_use_raw_size(true)` 保留原生尺寸并交由 Python `game_view.py` 换算）。

### 资源与 Agent 进程（`resource` / `agent`）

- `resource`：固定声明 `"default"` 资源集，`path` 为 `["./resource"]`，绑定 `controller: ["petit_windows", "petit_linux_gamescope", "petit_linux_portal"]`。MaaFramework 从 `./resource/pipeline/` 与 `./resource/model/ocr/` 加载流水线和 OCR 模型。
- `agent`：`child_exec` 保留 `"./python/python.exe"`，`child_args` 为 `["-u", "-m", "maapetit.agent"]`。MaaFramework 启动 AgentClient 后，会自动把生成的 `AgentIdentifier`（`socket_id`）追加到 `child_args` 末尾拉起子进程。在非 Windows 平台上，若 `./python/python.exe` 不存在，Rust 端 `maa_agent.rs` 会按 `MAAPETIT_PYTHON` → `./python/bin/python3` → `./python/bin/python` → `./.venv/bin/python3` → `./venv/bin/python3` → `PATH` 中的 `python3` 自动解析解释器，既不破坏 Windows 便携包与 HTTP 白名单校验，也兼容 Linux venv/系统 Python。

### 任务分组与开发隐藏组（`group` / `HIDDEN_GROUPS`）

`interface.json` 共定义 6 个任务分组：

| 分组 `name` | 中文名称 | 图标 | 可见性规则 |
| --- | --- | --- | --- |
| `routine` | 日常领取 | `Gift` | 默认面向所有用户可见 |
| `game_control` | 游戏启停 | `Power` | 默认面向所有用户可见 |
| `periodic` | 自动钓鱼、做菜与砍树 | `Compass` | 默认面向所有用户可见 |
| `experimental` | 实验性任务 | `FlaskConical` | 默认面向所有用户可见 |
| `daily` | 日常（开发中） | `Calendar` | 任务带 `"developer_only": true`，仅客户端开启开发者模式时在界面显示，且会被 MCP 屏蔽 |
| `developer` | 开发与调试 | `Wrench` | 任务带 `"developer_only": true`，且被 MCP 列入 `HIDDEN_GROUPS` 强制屏蔽 |

在 `src/maapetit/mcp.py` 中，`visible()` 同时拦截命中 `HIDDEN_GROUPS`（`{"developer", "developer_zhaoxi", "developer_xinghai"}`）、带 `"developer_only": true` 或入口为 `MaaPetit_RouteTest` 的任务，确保其不会暴露在 `get_setup_status`、`list_tasks`、`get_task_options` 中，且会被 `add_task`、`set_task_enabled`、`set_task_option` 拒绝写入。

### 遥测端点配置（`telemetry`）

`telemetry.sentry` 声明正式发行版的崩溃与诊断上报参数：

- `dsn`：Sentry 采集地址。
- `environment`：`"production"`（前端在 `import.meta.env.DEV` 或调试构建下会直接阻断遥测初始化）。
- `tracing`：`true`，`traces_sample_rate: 1.0`，`node_trace_sample_rate: 0.1`，`failure_attachments_sample_rate: 1.0`。
- `failure_upload_endpoint`：失败现场诊断包上传地址。
- `coastal_sample_endpoint`：海岸巡逻困难帧（已预先遮黑右下角 UID）上传地址。

## 任务与预任务全表

### 预任务（`pretask`）

`pretask` 在任务队列正式启动前独立运行。客户端在 `config/mxu-MaaPetit.json` 中将其持久化为虚拟任务名 `__MXU_PRETASK__start_game`。

| 名称 | 中文标签 | 定义文件 | 分组 | 默认勾选 | 入口节点 `entry` | 执行脚本与特殊属性 | 关联选项 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `start_game` | 启动游戏 | `tasks/StartGame.json` | `game_control` | `true` | `MaaPetit_StartGame` | `./python/python.exe -m maapetit.agent.start_game`；`required: true`, `cancel_on_stop: true` | `StartGameProgram`, `StartGameTimeout` |

### 正式任务与开发任务（`task`）

仓库当前共声明 19 个 `task`（其中 14 个面向普通用户，5 个标记 `"developer_only": true`）：

| 任务 `name` | 中文标签 | 定义文件 | 分组 | 默认勾选 | 开发者专属 | 入口节点 `entry` | 关联选项 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `claim_mail` | 领取飞件箱 | `tasks/Routine.json` | `routine` | `true` | 否 | `MaaPetit_ClaimMail` | `Mail_DeleteRead` |
| `claim_events` | 活动中心签到与领奖 | `tasks/Routine.json` | `routine` | `true` | 否 | `MaaPetit_ClaimEvents` | 无 |
| `claim_footprints` | 领取足迹手册 | `tasks/Routine.json` | `routine` | `true` | 否 | `MaaPetit_ClaimFootprints` | 无 |
| `claim_encyclopedia` | 领取万象收藏 | `tasks/Routine.json` | `routine` | `true` | 否 | `MaaPetit_ClaimEncyclopedia` | 无 |
| `claim_bazaar_daily` | 星空街市 · 每日交游领奖 | `tasks/Routine.json` | `routine` | `false` | 否 | `MaaPetit_ClaimBazaarDaily` | 无 |
| `auto_navigate` | 自动寻路（前往星空街市 / 找友邻） | `tasks/Routine.json` | `routine` | `false` | 否 | `MaaPetit_AutoNavigate` | `Nav_Mode`, `Nav_CustomNpc` |
| `redeem_codes` | 兑换码兑换 | `tasks/Routine.json` | `routine` | `false` | 否 | `MaaPetit_RedeemCodes` | `Redeem_UseBuiltin`, `Redeem_Codes` |
| `fishing_coastal` | 海岸巡逻自动钓鱼 | `tasks/Fishing.json` | `periodic` | `false` | 否 | `MaaPetit_CoastalFishing` | `CoastalFishing_MaxCatches`, `CoastalFishing_CustomStop`, `CoastalFishing_AutoRecover`, `CoastalFishing_TargetQuality`, `CoastalFishing_AutoEat`, `CoastalFishing_RecordHarvest` |
| `fishing_bazaar_bridge` | 星空街市绕桥自动钓鱼 | `tasks/Fishing.json` | `periodic` | `false` | 否 | `MaaPetit_BazaarBridgeFishing` | `BazaarFishing_MaxCatches`, `BazaarFishing_AvoidCompetition`, `BazaarFishing_AutoEat`, `BazaarFishing_RecordHarvest` |
| `auto_cook` | 自动做菜 | `tasks/Cooking.json` | `periodic` | `false` | 否 | `MaaPetit_AutoCook` | `AutoCook_MaxQuality`, `AutoCook_MaxRounds` |
| `shop_bulk_buy` | 商店批量购买食材 | `tasks/Cooking.json` | `periodic` | `false` | 否 | `MaaPetit_ShopBulkBuy` | `ShopBuy_Items`, `ShopBuy_Loops`, `ShopBuy_CustomLoops` |
| `close_game` | 关闭游戏 | `tasks/CloseGame.json` | `game_control` | `false` | 否 | `MaaPetit_CloseGame` | `CloseGame_Mode` |
| `coastal_patrol_test` | 海岸巡逻跑图测试（不钓鱼） | `tasks/Fishing.json` | `developer` | `false` | 是 | `MaaPetit_CoastalPatrolTest` | 无 |
| `inspect_daily_ui` | 一键采图与 OCR 校准导出 | `tasks/Fishing.json` | `developer` | `false` | 是 | `MaaPetit_InspectUI` | `Inspect_Tag` |
| `auto_recovery` | 自动复位 | `tasks/AutoRecovery.json` | `experimental` | `false` | 否 | `MaaPetit_AutoRecovery` | `AutoRecovery_UseStarCode` 默认关闭，开启后使用 `AutoRecovery_StarCode`（仅 Windows）；`AutoRecovery_CustomMovement` 开关，子选项 `AutoRecovery_Movements` 保存按顺序排列的移动步骤 |
| `custom_movement` | 自定义移动 | `tasks/CustomMovement.json` | `experimental` | `false` | 否 | `MaaPetit_CustomMovement` | `CustomMovement_Movements` 保存按顺序排列的移动或等待步骤 |
| `daily_routine` | 日常一条龙（开发中占位） | `tasks/Daily.json` | `daily` | `false` | 是 | `MaaPetit_DailyRoutine` | `Daily_Modules`, `Daily_T1_Modules`, `Daily_T2_Modules`, `Daily_BuyStarAnchors`, `Daily_CropMarketMinRatio`, `Daily_StarExpressMaxOrders`, `Daily_ReturnHome`, `Daily_SkipCompletedToday`, `Daily_LittleCornerBrowseCount`, `Daily_DeleteReadMail`, `GameKey_Phone`, `GameKey_Map`, `GameKey_Backpack`, `GameKey_Interact` |
| `crop_market_check` | 格连菜市查价与出货（开发中占位） | `tasks/Daily.json` | `daily` | `false` | 是 | `MaaPetit_CropMarket` | `Daily_CropMarketMinRatio`, `GameKey_Map`, `GameKey_Interact` |
| `galactic_bazaar_daily` | 星空街市每日交游（开发中占位） | `tasks/Daily.json` | `daily` | `false` | 是 | `MaaPetit_GalacticBazaar` | `GameKey_Map`, `GameKey_Phone` |

## 内置预设全表

`tasks/Presets.json` 定义了新建配置页时的 6 套预设模板（前置 `start_game` 会由客户端按默认规则自动挂载）：

| 预设 `name` | 中文标签 | 图标 | 默认启用的任务（`enabled: true`） | 默认附带但未勾选的任务（`enabled: false`） |
| --- | --- | --- | --- | --- |
| `DailyClaims` | 日常领奖 | `Gift` | `claim_mail`, `claim_events`, `claim_footprints`, `claim_encyclopedia` | `close_game` |
| `InlandLakeFishing` | 鱼塘自动钓鱼 | `Compass` | `fishing_inland_lake` | `close_game` |
| `AutoCook` | 自动做菜 | `ChefHat` | `auto_cook` | `close_game` |
| `TreeChopping` | 自动砍树 | `TreePine` | `tree_chopping` | `close_game` |
| `CoastalFishing` | 海岸巡逻自动钓鱼 | `Compass` | `fishing_coastal` | `close_game` |
| `BazaarBridgeFishing` | 星空街市绕桥自动钓鱼 | `Compass` | `fishing_bazaar_bridge` | `close_game` |

## 选项类型与持久化结构

### 四种选项类型契约

任务与全局设置共使用 `select`、`switch`、`checkbox`、`input` 四种选项类型（客户端与 MCP 校验器另兼容 `hotkey` 结构）。清单定义、MCP 简写传参与 `config/mxu-MaaPetit.json` 落盘格式的对应关系如下：

| 类型 `type` | 清单定义关键字段 | `pipeline_override` 生效方式 | MCP 调用传参示例 | `mxu-MaaPetit.json` 存储形态 |
| --- | --- | --- | --- | --- |
| `select` | `cases: [{name, label, pipeline_override, option?}]`, `default_case: "<name>"` | 命中单个 `case.name` 后注入其 `pipeline_override`；若该 `case` 含嵌套 `option` 数组则激活子选项 | `"gold_priority"` | `{"type": "select", "caseName": "gold_priority"}` |
| `switch` | `cases: [{name: "Yes", ...}, {name: "No", ...}]`, `default_case: "Yes" \| "No"` | 清单层面采用 `Yes` / `No` 二元 `cases` 声明各自的 `pipeline_override`；界面渲染为布尔开关 | `true` 或 `false` | `{"type": "switch", "value": true}`（运行时由客户端映射回 `"Yes"` / `"No"` 分支） |
| `checkbox` | `cases: [{name, label, pipeline_override}]`, `default_case: ["..."]` | 按勾选的多个 `case.name` 依次深度合并各自的 `pipeline_override`（常用于拼接 `modules` 布尔字典） | `["vip_card", "letter_box"]` | `{"type": "checkbox", "caseNames": ["vip_card", "letter_box"]}` |
| `input` | `inputs: [{name, label?, default, input_type?, pipeline_type?, verify?, pattern_msg?}]`, `min_filled?`, `min_filled_msg?`, `pipeline_override` | 将 `pipeline_override` 中的 `"{field_name}"` 占位符替换为用户输入文本；若声明 `pipeline_type: "int"` 则转为整数（空值回退 `0`）；`verify` 校验非空值，`min_filled` 要求至少填写指定数量字段 | `{"seconds": "600"}` | `{"type": "input", "values": {"seconds": "600"}}` |

### 全局选项与设置面板分组

跨任务共享的选项通过顶层 `global_option` 声明，在 `config/mxu-MaaPetit.json` 中保存在根级 `globalOptionValues` 下，并由 `setting` 数组组织到客户端设置面板中：

| 设置组 `setting.name` | 中文名称 | 默认展开 | 包含的 `global_option` 键 |
| --- | --- | --- | --- |
| `game_keys` | 游戏键位与对话辅助 | `true` | `GameKey_Skip`, `AssistDialogueChoice`, `AssistDialogueChoiceSkipNpc`, `AssistDialogueChoiceBlacklist` |
| `runtime_behavior` | 运行行为 | `true` | `FocusLostBehavior`, `TaskKeepAwake`, `GameDisplayProfile`, `MouseMotionSpeed`, `DirectMLAcceleration`, `NetworkReconnect` |
| `pickup_assist` | 自动拾取过滤 | `false` | `AssistPickupAllowPick`, `AssistPickupAllowHarvest`, `AssistPickupAllowSnowball`, `AssistPickupAllowOpen`, `AssistPickupWhitelist`, `AssistPickupBlacklist` |

### 选项参考表

#### 1. 全局运行、游戏键位与对话辅助（12 项）

| 选项键名 | 中文标签 | 类型 | 默认值 | 可选 `cases` 或 `inputs` 字段（含校验规则） |
| --- | --- | --- | --- | --- |
| `FocusLostBehavior` | 游戏离开前台时 | `select` | `"Pause"` | `Pause`（暂停等待）、`Return`（自动切回）、`Background`（后台继续） |
| `TaskKeepAwake` | 任务运行期间防止自动睡眠（Windows） | `select` | `"System"` | `Off`（遵循系统电源设置）、`System`（允许息屏）、`Display`（屏幕常亮） |
| `GameDisplayProfile` | 游戏画面配置 | `select` | `"Windowed16x9"` | `Windowed16x9`（16:9 窗口模式）、`Fullscreen16x10`（16:10 全屏模式） |
| `MouseMotionSpeed` | 鼠标/镜头移动风格 | `select` | `"Instant"` | `Instant`（瞬时，默认，原始速度不做平滑）、`Brisk`（轻快）、`Natural`（自然）、`Relaxed`（舒缓） |
| `GameKey_Skip` | 自动对话推进键 | `select` | `"f"` | `f`, `space`, `mouse_left`（对应 `MouseLeft`） |
| `GameKey_Phone` | 手机键 | `select` | `"esc"` | `esc`, `tab`, `p`, `f1` |
| `GameKey_Map` | 地图键 | `select` | `"m"` | `m`, `tab`, `g` |
| `GameKey_Backpack` | 背包键 | `select` | `"e"` | `e`, `b`, `i`, `tab` |
| `GameKey_Interact` | 交互键 | `select` | `"f"` | `f`, `e` |
| `AssistDialogueChoice` | 自动对话选项策略 | `select` | `"first"` | `first`（选第一项）、`single`（仅单选项推进）、`pause`（遇选项暂停） |
| `AssistDialogueChoiceSkipNpc` | 对话选项默认避开友邻与功能菜单 | `switch` | `"Yes"` | `Yes`, `No` |
| `AssistDialogueChoiceBlacklist` | 对话选项自定义排除关键词（黑名单） | `input` | `""` | 字段 `keywords` |

#### 2. 游戏启停与日常寻路（8 项）

| 选项键名 | 中文标签 | 类型 | 默认值 | 可选 `cases` 或 `inputs` 字段（含校验规则） |
| --- | --- | --- | --- | --- |
| `StartGameProgram` | 官方启动器路径 | `input` | `""` | 字段 `path`（`input_type: "file"`） |
| `StartGameTimeout` | 启动等待上限（秒） | `input` | `"900"` | 字段 `seconds`（`pipeline_type: "int"`，正则 `^(?:[3-9][0-9]\|[1-8][0-9]{2}\|900)$`，即 `30` 至 `900`） |
| `CloseGame_Mode` | 关闭方式 | `select` | `"graceful_then_force"` | `graceful_then_force`（等待 6 秒后强退）、`graceful_only`（仅发送关闭信号等待 8 秒） |
| `Mail_DeleteRead` | 领完后删除已读飞件 | `select` | `"keep"` | `keep`, `delete` |
| `Redeem_UseBuiltin` | 使用内置公测兑换码 | `switch` | `"Yes"` | `Yes`, `No` |
| `Redeem_Codes` | 自定义补充兑换码 | `input` | `""` | 字段 `codes` |
| `Nav_Mode` | 寻路目标 | `select` | `"bazaar"` | `bazaar`（星空街市入口）、`aisashani`（找艾莎莎尼）、`custom`（指定友邻） |
| `Nav_CustomNpc` | 指定友邻名称 | `input` | `"艾莎莎尼"` | 字段 `npc_name` |

#### 3. 自动钓鱼、自动做菜与开发采图（17 项）

| 选项键名 | 中文标签 | 类型 | 默认值 | 可选 `cases` 或 `inputs` 字段 |
| --- | --- | --- | --- | --- |
| `CoastalFishing_MaxCatches` | 计划钓获条数 | `select` | `"unlimited"` | `unlimited`（映射 `0`）、`20`, `50`, `100` |
| `CoastalFishing_CustomStop` | 自定义停止条件 | `switch` | `"No"` | `Yes`（激活 `CoastalFishing_CustomStopLimits`）, `No` |
| `CoastalFishing_CustomStopLimits` | 停止条件数值（至少填一项） | `input` | `""` / `""` | 字段 `target_catches`, `max_duration_minutes`（均要求 `^[1-9][0-9]*$`，`min_filled: 1`） |
| `CoastalFishing_AutoRecover` | 寻岸失败或无鱼获超时自动复位 | `switch` | `"No"` | `Yes`（激活 `CoastalFishing_UseStarCode`，开启后填写 `CoastalFishing_StarCode`，仅 Windows）, `No` |
| `CoastalFishing_TargetQuality` | 鱼影目标策略 | `select` | `"all"` | `all`, `gold_priority`, `gold_only` |
| `CoastalFishing_AutoEat` | 饥饿值为 0 时自动吃食物 | `switch` | `"Yes"` | `Yes`, `No` |
| `CoastalFishing_RecordHarvest` | 统计钓获鱼类名称 | `switch` | `"Yes"` | `Yes`, `No` |
| `BazaarFishing_MaxCatches` | 计划钓获条数 | `select` | `"unlimited"` | `unlimited`（映射 `0`）、`20`, `50`, `100` |
| `BazaarFishing_AvoidCompetition` | 抢鱼回避 | `switch` | `"Yes"` | `Yes`, `No` |
| `BazaarFishing_AutoEat` | 饥饿值为 0 时自动吃食物 | `switch` | `"Yes"` | `Yes`, `No` |
| `BazaarFishing_RecordHarvest` | 统计钓获鱼类名称 | `switch` | `"Yes"` | `Yes`, `No` |
| `AutoCook_MaxQuality` | 食材品质范围 | `select` | `"blue"` | `blue`（蓝色及以下）、`purple`（紫色及以下）、`gold`（金色及以下） |
| `AutoCook_MaxRounds` | 最大烹饪轮数 | `select` | `"unlimited"` | `unlimited`（映射 `0`）、`5`, `10`, `20`, `50` |
| `ShopBuy_Items` | 购买食材种类 | `checkbox` | `["meat", "egg", "milk"]` | `meat`（肉）、`egg`（蛋）、`milk`（奶） |
| `ShopBuy_Loops` | 每种食材循环购买次数 | `select` | `"10"` | `5`, `10`, `20`, `30`, `50`, `custom`（激活 `ShopBuy_CustomLoops`） |
| `ShopBuy_CustomLoops` | 自定义循环次数（1~999） | `input` | `"15"` | 字段 `custom_loops`（`pipeline_type: "int"`，正则 `^[1-9][0-9]{0,2}$`） |
| `Inspect_Tag` | 采样标签 | `input` | `"fishing"` | 字段 `tag` |

#### 4. 常驻辅助与自动拾取过滤（19 项）

| 选项键名 | 中文标签 | 类型 | 默认值 | 可选 `cases` 或 `inputs` 字段 |
| --- | --- | --- | --- | --- |
| `AssistDialogue` | 自动对话 | `switch` | `"Yes"` | `Yes`, `No` |
| `AssistPickup` | 自动拾取 | `switch` | `"No"` | `Yes`, `No` |
| `AssistFishing` | 自动提竿 | `switch` | `"No"` | `Yes`, `No` |
| `AssistAutoEat` | 自动吃食物 | `switch` | `"No"` | `Yes`, `No` |
| `AssistAutoJump` | 自动跳跃 | `switch` | `"No"` | `Yes`, `No` |
| `AssistAutoCatch` | 自动赶海 | `switch` | `"No"` | `Yes`, `No` |
| `AssistAutoBug` | 自动捕虫 | `switch` | `"No"` | `Yes`, `No` |
| `AssistHarvestStats` | 常驻收获统计 | `switch` | `"Yes"` | `Yes`, `No` |
| `AssistRhythm` | 自动节奏挑战 | `switch` | `"No"` | `Yes`, `No` |
| `AssistCooking` | 辅助做菜 | `switch` | `"No"` | `Yes`, `No` |
| `AssistCrafting` | 辅助制作 | `switch` | `"No"` | `Yes`, `No` |
| `AssistFootprints` | 足迹手册自动领取 | `switch` | `"No"` | `Yes`, `No` |
| `AssistEncyclopedia` | 万象收藏自动领取 | `switch` | `"No"` | `Yes`, `No` |
| `AssistPickupAllowPick` | 常规拾取（[F] 拾取） | `switch` | `"Yes"` | `Yes`, `No` |
| `AssistPickupAllowHarvest` | 成熟作物采摘（[F] 采摘） | `switch` | `"No"` | `Yes`, `No` |
| `AssistPickupAllowSnowball` | 雪球拾取（[F] 拾取雪球） | `switch` | `"No"` | `Yes`, `No` |
| `AssistPickupAllowOpen` | 宝箱打开（[F] 打开） | `switch` | `"No"` | `Yes`, `No` |
| `AssistPickupWhitelist` | 自动拾取补充触发词（白名单） | `input` | `""` | 字段 `keywords` |
| `AssistPickupBlacklist` | 自动拾取排除关键词（黑名单） | `input` | `""` | 字段 `keywords` |

#### 5. 开发中日常占位选项（10 项，`tasks/Daily.json`）

| 选项键名 | 中文标签 | 类型 | 默认值 | 可选 `cases` |
| --- | --- | --- | --- | --- |
| `Daily_Modules` | T0 基础打卡（纯 UI） | `checkbox` | `["vip_card", "activity_center", "daily_shop", "little_corner", "letter_box", "lemi_footprints"]` | 同默认值 6 项 |
| `Daily_T1_Modules` | T1 省精力进阶日常 | `checkbox` | `["scarecrow_farm", "star_express", "crop_market", "galactic_bazaar", "footprint_router"]` | 同默认值 5 项 |
| `Daily_T2_Modules` | T2 可选定点扩展 | `checkbox` | `[]` | `rebel_stone`, `npc_social`, `luca_tree` |
| `Daily_BuyStarAnchors` | 每日星锚阶梯限购 | `select` | `"0"` | `0`, `1`, `3` |
| `Daily_CropMarketMinRatio` | 格连菜市出货涨价阈值 | `select` | `"0"` | `0`, `150`, `200` |
| `Daily_StarExpressMaxOrders` | 星订单本星接单上限 | `select` | `"3"` | `1`, `2`, `3` |
| `Daily_ReturnHome` | 执行前确认主界面 | `switch` | `"Yes"` | `Yes`, `No` |
| `Daily_SkipCompletedToday` | 跳过今日已完成项 | `switch` | `"No"` | `Yes`, `No` |
| `Daily_LittleCornerBrowseCount` | 小街角浏览次数 | `select` | `"5"` | `3`, `5`, `8` |
| `Daily_DeleteReadMail` | 飞件箱领取后删除已读 | `switch` | `"No"` | `Yes`, `No` |
