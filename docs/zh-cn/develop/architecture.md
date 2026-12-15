# 系统架构

MaaPetit 运行期由四个层次协同工作：前端界面负责配置管理、实时日志与离线规划工作台；Tauri Rust 宿主管理原生控制器生命周期、HDR GPU 色调映射、鼠标钩子与局域网 Web 服务；MaaFramework 负责窗口截图分发、OCR 与流水线调度；Python Agent 子进程承载具体的游戏视觉识别、3D 寻路与输入控制。

## 四层协作拓扑

```text
+-------------------------------------------------------------------------+
|                    React 19 + Zustand 前端 (client/src/)                |
|   任务队列 / 常驻辅助 / 钓鱼统计 / 离线规划工作台     / 8 套强调色主题   |
+------------------------+------------------------------+-----------------+
                         | Tauri IPC (桌面端)           | HTTP + /ws (浏览器远程端)
                         v                              v
+-------------------------------------------------------------------------+
|                 Tauri 2 Rust 宿主 mxu (client/src-tauri/)               |
|  +---------------------------+  +------------------+  +---------------+ |
|  | maapetit-core/commands/   |  | hdr/ (7 个模块)  |  | web_server.rs | |
|  | 实例生命周期 / 在线增量更新|  | WGC FP16 + D3D11 |  | Axum :12701   | |
|  | Sentry 匿名遥测 / 统计读写 |  | CustomController |  | events.rs     | |
|  +-------------+-------------+  +--------+---------+  +---------------+ |
|                |                         |                              |
|                +------------+------------+    +-----------------------+ |
|                             |                 | mouse_guard.rs        | |
|                             v                 | WH_MOUSE_LL 共享内存  | |
+-----------------------------+-----------------+-----------+-----------+
                              | FFI (maa-framework 1.22.0)  ^
                              v                             | 命名共享内存 (MPMG)
+-----------------------------------------------------------+-------------+
|                        MaaFramework 5.14.2 核心                         |
|   Win32Controller (FramePool / Seize) | PP-OCRv6 small | AgentClient    |
+---------------------------------------+-------------------+-------------+
                                        | Agent IPC (socket_id)
                                        v
+-------------------------------------------------------------------------+
|                Python 3.12.10 Agent (maapetit.agent)                    |
|  registration.py -> task_control.py (前后台协同) + mouse_guard.py       |
|  action/* (自定义动作   ) | recognition/ui_template.py                  |
|  navigation/* (5 模块)    | ort_ctypes.py -> maafw/onnxruntime_maa.dll  |
+-------------------------------------------------------------------------+
```

独立配置工具 `python -m maapetit.mcp`（`src/maapetit/mcp.py`）通过标准输入输出与 AI 客户端通信。默认只读；写入配置须传入 `--allow-write` 并关闭桌面客户端。

## 前端层（`client/src/`）

前端基于 React 19、TypeScript 5.8、Vite 7、Tailwind CSS 4 与 Zustand 5 构建，支持桌面与浏览器双通道通信：

- **桌面与远程同源**：在 Tauri 窗口（Windows 使用 WebView2，Linux 使用 WebKitGTK）内运行时直接调用 `@tauri-apps/api` IPC 命令；在外部浏览器打开局域网地址时，自动切换为请求 Rust Axum 暴露的 REST 接口与 `/ws` WebSocket 实时流，两套入口共用同一份前端组件与状态机。
- **纯前端离线规划工作台**：农作物与堆肥（`cropPlantingData.ts`，17 种作物、153 种果实条目、5 档保底表、12 级路线）、花朵杂交（`flowerHybrid.ts`，14 个花系：常驻 7、星海 6、赛季限定 1）和料理食谱（`cuisineRecipes.ts`，165 道料理、4 类厨具、8 类 Buff）全部在前端本地解算，无需连接游戏即可独立使用。
- **其余工作台**：生物、邻居与星海分别由 `CreatureWorkbenchModal.tsx`、`NeighborWorkbenchModal.tsx` 和 `StarseaWorkbenchModal.tsx` 实现。工作台组件位于 `client/src/components/`。
- **移动端布局**：`hooks/useIsMobile.ts` 监听视口变化，在宽度小于 768 px 时切换为窄屏布局。导航入口与抽屉见 `components/shell/` 下的 `MobileNavTrigger.tsx` 和 `MobileSheet.tsx`。
- **主题系统**：`client/src/themes/` 内置 8 套强调色预设（默认 `quece`，以及 `petit`、`starlight`、`sakura`、`terracotta`、`violet`、`twilight`、`crimson`），统一适配亮色与暗色高对比度色板。

## Rust 宿主与 HDR 色调映射管线（`client/src-tauri/`）

`client/src-tauri/` 采用 3-crate Cargo workspace：桌面壳 `mxu`（`src/`，发布包重命名为 `MaaPetit.exe`）、共享核心库 `crates/maapetit-core/` 与无头守护进程 `crates/maapetit-daemon/`。除各 crate 入口文件外，主要模块包括：

- `crates/maapetit-core/src/commands/`：封装 MaaFramework 实例管理（`maa_core.rs`、`maa_agent.rs`）、在线增量更新与多线路测速（`update.rs`、`update_mirrors.rs`）、钓鱼统计（`fishing_stats.rs`）、失败现场打包上传（`task_diagnostics.rs`、`diagnostic_upload.rs`）和匿名遥测（`telemetry.rs`）；桌面壳专用窗口/托盘/悬浮窗命令位于 `src/commands/`。
- `commands/aggregator.rs` 在 IPC 与 HTTP 入口间共享进程内缓存；`user_routes.rs` 管理路线文件，Agent 使用前再次校验。`debug_overlay.rs` 管理调试悬浮窗与本地 UDP 接收，`storage_cleanup.rs` 按时间与容量清理缓存和日志。
- `crates/maapetit-core/src/single_instance.rs`：目录级单实例锁。作用域为规范化后的数据目录与当前用户标识联合计算的 SHA-256 哈希；Windows 以命名管道（`FILE_FLAG_FIRST_PIPE_INSTANCE` + 当前用户 SID DACL + Medium 完整性标签）同时承担互斥与唤醒通道，普通权限双击可直接唤醒并置顶管理员实例且不重复触发 UAC；Unix 用 `flock` + 每用户运行目录下的 Unix socket + `poll` 自管道退出。启动探测位于 UAC 自提权与 WebView2 检测之前，应用内重启通过 `--replace-pid` / `MAAPETIT_REPLACE_PID` 等待旧进程退出后交接。
- `crates/maapetit-core/src/mouse_guard.rs`：在独立线程维护 Windows `WH_MOUSE_LL` 低级鼠标钩子，通过共享内存与 Python Agent 协同保护点击瞬间不被物理手部移动带偏。
- `webview2/`（`detection.rs`、`dialog.rs`、`install.rs`、`mod.rs`）：启动前探测系统 WebView2 Runtime，缺失时弹窗引导下载。
- **受限环境兼容细节**：`Cargo.toml` 中 `tauri-plugin-http` 显式关闭默认 `cookies` 特性，避免插件初始化时在 `%LOCALAPPDATA%\org.maapetit.desktop\.cookies` 触发权限异常（`os error 5`）导致客户端启动崩溃。

### HDR WGC FP16 + GPU 色调映射管线（`crates/maapetit-core/src/hdr/`）

Windows 开启系统 HDR 后，传统 8-bit 截图路径会出现高光裁切、UI 发白或偏色，导致模板匹配和鱼影/火焰颜色识别失效。`client/src-tauri/crates/maapetit-core/src/hdr/` 用 7 个文件实现了零额外第三方 crate 的 GPU 色调映射控制器：

| 文件 | 核心职责与实现机制 |
| --- | --- |
| `mod.rs` | 定义跨平台 `HdrCaptureMode`（`auto` 默认 / `force` / `off`）、无锁原子配置 `HdrRuntimeConfig`（亮度补偿 `50%` 至 `150%`，步进 `5%`，默认 `100%`；运行期拖动滑块或在 `auto` 与 `force` 间切换均免重连即时生效），以及 `SDRWhiteLevel` 到 nit 的换算函数（参考白默认 `203.0` nit，高光压缩拐点 `TONEMAP_KNEE = 0.6`）。 |
| `display.rs` | 调用 `DisplayConfig` API 探测目标游戏窗口所在显示器的 HDR 激活状态与系统 SDR 参考白亮度，排除 Windows 11 自动色彩管理（ACM）下的假阳性。 |
| `wgc_capture.rs` | 建立 `R16G16B16A16Float`（scRGB FP16）格式的 Windows Graphics Capture 帧池，计算客户区精确裁剪矩形 `ClientCrop`（容忍 2 像素 DPI/DWM 取整误差），并在 GPU 上调度 D3D11 Compute Shader 完成曝光缩放、Max-RGB 肩部压缩与 sRGB 转换后回读 `BGR8`。 |
| `shader.rs` | 通过 `libloading` 在运行时动态加载系统自带的 `d3dcompiler_47.dll`，将内嵌的 `hdr_tonemap.hlsl` 编译为 `cs_5_0` DXBC 字节码并存入 `OnceLock` 进程级缓存。构建主机无需安装 `fxc.exe`，`Cargo.lock` 零新增依赖；精简版系统若缺失该 DLL 也不会崩溃，仅返回错误并透明回退 8-bit 截图。 |
| `controller_proxy.rs` | 直接调用 `maa_framework::sys::MaaCustomControllerCreate` 构建代理控制器，使用 `MaaImageBufferSetRawData(..., CV_8UC3=16)` 直写裸像素内存，绕过高层回调封装的强制 PNG 编码与解码往返。内层 `Win32Controller` 强制 `set_screenshot_use_raw_size(true)` 保持 1:1 客户区坐标，仅在外层设置 `display_short_side: 720` 避免二次缩放。内置 `Transient`（连续 5 次重建帧池）、`WindowUnavailable`、`DeviceLost`（冷却 5 秒）与 `Fatal`（30 秒 -> 60 秒 -> 暂停直至模式或显示器句柄变更）四级退避状态机。 |
| `ffi.rs` | 提供 `MaaCustomControllerCallbacks` 的 `extern "C"` 跳板函数，所有跨 FFI 回调入口均包裹 `catch_unwind`，杜绝 panic 跨越 C ABI 造成未定义行为。 |
| `managed.rs` | 定义按字段声明顺序析构的 `ControllerBound<H, ManagedController>` RAII 守卫，导出 `BoundTasker` 与 `BoundAgentClient`。Rust 保证字段 `handle`（C++ `Tasker` 或 `AgentClient`）严格先于 `_controller` 析构，随后 `HdrControllerHandle::drop` 按 `ClearSinks -> 释放回调 -> MaaControllerDestroy -> 释放上下文` 顺序清理，避免悬空指针（UAF）。 |

## Axum 局域网 Web 服务（`crates/maapetit-core/src/web_server.rs` / `events.rs`）

Rust 宿主在独立的 Tokio 异步任务中启动基于 Axum 0.7 的 HTTP 与 WebSocket 服务，不阻塞桌面主窗口启动：

- **绑定地址与端口**：默认端口 `DEFAULT_PORT = 12701`；若端口已被占用，自动顺延尝试 `12702`、`12703` 直至绑定成功。`allowLanAccess` 关闭（默认）时仅绑定 `127.0.0.1`；开启后绑定 `0.0.0.0`，允许同一局域网内的手机或平板浏览器访问。修改端口或局域网开关后需重启客户端生效。
- **核心路由**：
  - 配置与业务数据：`GET /interface`、`GET|PUT|POST /config`、`GET /account-state`、`GET /fishing-stats`、`POST /fishing-stats/clear`、`GET /background-image` 以及日志与心跳查询接口。
  - MaaFramework 控制：`GET /maa/state`、`GET /maa/initialized`、`GET /maa/devices`、`GET /maa/windows`、`PUT|DELETE /maa/instances/:id`，以及实例级子路由 `/maa/instances/:id/connect`、`/resource/load`、`/tasks/run`、`/tasks/start`、`/tasks/stop` 和截图预览接口。
  - 实时广播：`GET /ws` 升级为 WebSocket 连接，由 `web_server.rs` 订阅 `events.rs` 推送任务状态变更、焦点步骤消息与运行日志；其余静态路径回退托管前端构建产物。

## Python Agent 核心基础设施（`maapetit.agent`）

Python Agent 运行在独立子进程 `./python/python.exe -u -m maapetit.agent <socket_id>` 中，与 `maapetit.paths` / `maapetit.mcp` 同属 `maapetit` 包：

### 1. 注册装饰器与本地启动会话（`registration.py`）

`main.py` 通过导入 `action/` 和 `recognition/` 下的模块注册动作与识别器。

- `@agent_action(name, stop_on_failure=False)` 与 `@agent_recognition(name)` 包装所有扩展类，统一接入性能剖析（`performance.py`）、节点日志作用域（`message_log.py`）、前后台会话（`task_control.py`）、失败截图与堆栈留证（`diagnostics.py`）以及非静默动作的耗时统计。
- `local_registration(resource)` 上下文管理器供独立预任务进程（`start_game.py`）在本地 Maa 会话中复用同一批受保护的动作类，每次游戏重启时绑定全新实例并用 `Event` 等待 Python 回调彻底结束后再释放 `Tasker`。

### 2. 协同前后台暂停与帧校验（`task_control.py`）

`ForegroundSession` 解决用户切出游戏窗口时的误操作与超时误判问题：

- 读取 `MaaPetit_FocusLost` 载体节点的 `mode` 参数（`pause` / `return` / `background`）。在默认的 `pause` 模式下，一旦检测到游戏离开前台，会话在安全检查点挂起等待，并将挂起时长计入 `paused_seconds`，使任务的有效超时（active-time deadline）自动顺延；恢复前台后递增 `generation` 并强制重新截帧，丢弃暂停前的陈旧图像。会话还通过锁保护暂停起止，并以 `active_seconds()` 无阻塞返回「单调时间减去已结算暂停与当前暂停」的有效时间快照，供定点、海岸巡逻与街市绕桥的钓鱼统计结算 `duration_secs`（常驻辅助仍沿用普通单调时钟），可安全用于嵌套回调与跨线程共享。
- 首帧到达时调用 `validate_frame()` 配合 `game_view.py` 校验图像比例是否匹配当前 `GameDisplayProfile`（16:9 或 16:10），不兼容时立即释放所有按键、通知用户并调用 `post_stop()`，避免在错误坐标系下胡乱点击。
- 在单个根任务作用域内缓存 `context.tasker.controller` 代理对象，防止重复查询底层属性导致输入适配器已持有的原生控制器句柄失效。

### 3. 低级鼠标守护与位移补偿（`mouse_guard.py`）

为降低模拟点击对用户日常使用电脑的干扰，`mouse_guard.py` 通过 Windows 命名文件映射（魔数 `0x4D504D47` `"MPMG"`）与客户端 `WH_MOUSE_LL` 钩子进程通信：

- **主动礼让**：提交点击前检查物理按键状态与光标静止采样，若用户正按住鼠标键或快速扫动光标，Agent 会短暂退让等待空闲窗口，绝不强抢系统前台焦点。
- **借用锁定与位移回放**：瞬时借用光标点击游戏坐标期间，向共享内存发送 `ARM` 租约（默认 `450ms`），钩子拦截物理鼠标移动以防点击偏移，同时在共享内存中累加用户手部的真实物理位移 `(accum_dx, accum_dy)`；点击完成后立即恢复光标至 `借用前位置 + 累加位移`（钳制在虚拟桌面范围内）并 `DISARM`。

### 4. 零额外依赖的 ONNX 推理封装（`ort_ctypes.py` v2）

为避免在运行包中重复打包体积庞大的 `onnxruntime` Python wheel，`ort_ctypes.py` 直接用标准库 `ctypes` 调用 MaaFramework SDK 已随附的 `onnxruntime_maa.dll`（兼容 ORT C API v17 / v14 / v10）：

- `find_onnxruntime_dll()` 按优先级依次探测：显式路径 -> 环境变量 `MAAFW_BINARY_PATH` -> 仓库或工作目录下的 `maafw/onnxruntime_maa.dll` -> `sys.executable` 上级 `maafw/` -> `importlib.util.find_spec("maa")` 定位到的 `bin/onnxruntime_maa.dll`。
- 所有通过 C API 分配的 `OrtSessionOptions`、`OrtSession`、`OrtValue`、`OrtTensorTypeAndShapeInfo` 与 `OrtStatus` 在正常与异常分支均确定性释放。
- 上层调用方（如 `coastal_ai.py`）在推理互斥锁内额外执行 `net is None` 防护；当非 Windows 环境或 DLL 缺失时，自动回退至 OpenCV `cv2.dnn`。

### 5. 3D 寻路与海岸巡逻伺服（`navigation/`）

`navigation/` 目录固定由 5 个模块构成：

- `models.py`：定义导航目标、姿态结果及 `NavigationError`、`GameWindowClosed` 等结构化异常。
- `controller.py`：封装角色前后左右移动、疾跑与相机水平/俯仰视角控制原语。
- `beacon_nav.py`：识别屏幕上的游戏追踪信标与距离读数，实时修正转向以接近目标 NPC 或街市入口。
- `map_return.py`：处理海岸巡逻在内陆启动或中途跑偏的场景。自动按地图键打开 `M` 地图执行多环 2D 模板定位，解算 360 度环海方位角引导角色返回海岸线并清除临时追踪信标；若识别到角色位于主城内部或淡水区域，则在原地给出明确提示并停止，避免无效乱跑。
- `smooth_turn.py`：不依赖 `cv2` 与 `numpy` 的纯 Python S-curve 加减速相机伺服模块，用于在海岸礁石尽头执行平滑 180 度转镜掉头，消除瞬时大步长鼠标位移引起的视角卡顿或过冲。

### 6. 钓鱼视觉与焕彩个体解析（`fishing_vision.py` / `fish_rarity.py` / `food_vision.py`）

- `fishing_vision.py` 结合 `fish_det.onnx` 与色彩形态特征完成鱼影品质筛选、咬钩判定和拉鱼张力环跟踪；起竿结算阶段通过 `recognize_catch_info` 解析普通结算卡、首次上钩弹窗以及「焕彩个体」描述性对话气泡中的真实鱼名。
- `fish_rarity.py` 将 `ACTIVE_FISH_NAMES` 和 `EXTRA_FISH_NAMES` 合并为已知鱼名集合 `ALL_KNOWN_FISH_NAMES`，并维护蓝/紫/金稀有度映射，供 `fishing_stats.py` 落盘统计并在客户端报表中支持焕彩标记与筛选。
- `food_vision.py` 在饥饿值为 0 触发自动进食前，先做界面无遮挡确认，防止残留弹窗吞掉快捷进食 `Z` 键。

### 林区地图与路线规划

- `orchard.py` 在 1280×720 归一化截图上用 `GameViewport` 区分边缘控件和居中的地图。名牌靠近边缘、过短或过长时，复用 `navigation/map_player_locator.py` 确认同一名牌的橙色箭头。离屏白箭头只提示拖图方向。开关地图、找回视野等需要输入的操作由任务层协调现有 `navigation/map_return.py`。
- `orchard_map.py` 的 `Atlas` 在拼接前遮挡 UID 和名牌。配准也避开固定界面和遮罩边界。首帧定位失败时只用边缘选点缩小搜索范围，各视野必须给出一致的实测位置。选树码包含两张参考图的摘要、树冠点与禁行点，摘要只检查版本。未扫描区域、水面和禁行区不可通行。
- 手动选树和禁行标注面向同层、不规则林区。规则树阵沿用已有盲砍和白线方案。离线页只展示地图、选点与调用方提供的图例，任务入口和回执含义留给调用方。地图可能漏显植物，候选数不能衡量全林覆盖率。
- `orchard_navigation.py` 的 `Route.approach` 按实际落点分段规划。目标子集只决定去哪里，完整树位与原始树距始终参与避障和站位选择。折返不生成朝向动作，也不消耗待砍队列。规划器不读取窗口、不发送输入，无法从平面图确认高度或树龄。

### DirectML 与拟人鼠标

- **DirectML**：推理默认使用 CPU。启用 `MaaPetit_DirectMLAcceleration` 后，`ort_ctypes.py` 依次尝试 DirectML 设备；设备不可用或首次推理失败时回退到 CPU 会话。
- **拟人鼠标**：`options/Runtime.json` 的 `MouseMotionSpeed` 通过 `MaaPetit_MouseMotion` 控制 `navigation/controller.py` 的分步移动。默认 `instant` 不拆分位移；`brisk`、`natural`、`relaxed` 调整步数和间隔。逐帧纠偏的闭环可调用 `relative_camera(..., humanize=False)`，避免叠加延迟。

### 类型化状态机、网络恢复与配额

- `food_vision.py` 的 `_SafeEatSession` 封装单次安全进食的状态。处理网络中断时，按 `network_recovery.py` 的返回类型区分正常、已恢复、停止、交还控制和失败，不能只判断真假。重连受次数和等待时间限制，遇到登录或验证码时不能继续自动重试。
- `daily_quota.py` 的 `DailyQuotaStore` 按日期和应用版本维护 `QuotaState`。原子写入避免 JSON 残缺，但锁只在进程内有效。

### 兑换码

`RedeemCodesPanel.tsx` 与 `redeemCodesStore.ts` 负责展示和状态管理。Rust 的 `commands/redeem_codes.rs` 与 Agent 的 `redeem_codes.py` 处理在线目录、缓存和按 UID 隔离的兑换记录。修改 `action/claim_tasks.py` 时须保持两端账号键一致（`CN:<uid>` 或 `default`）。

## 遥测与隐私边界

MaaPetit 的诊断与遥测设计遵循最小化与默认脱敏原则，代码层面的硬边界分布在 `interface.json`、`client/src/services/telemetryService.ts`、`client/src-tauri/crates/maapetit-core/src/commands/telemetry.rs` 与 `coastal_samples.py` 中：

1. **开发构建强制熔断**：前端 `isTelemetryBlockedByBuild()` 在 `import.meta.env.DEV` 或非正式发行构建下直接禁用遥测通道，本地开发调试不会向线上端点发送杂音数据。
2. **剔除系统身份信息**：Rust 端初始化 Sentry 时固定设置 `send_default_pii(false)`，仅使用由本机硬件标识单向哈希生成的匿名 `MACHINE_ID`，不采集操作系统登录名、计算机名、IP 或账号信息。
3. **三项独立用户开关**：用户在设置中可随时分别开关 `helpImproveSoftware`（错误与崩溃诊断，含失败日志与遮罩 UID 的失败现场截图包）、`helpImproveUsageTelemetry`（匿名功能与性能统计，每日最多 24 条结构化 JSON，不含 UID 与路径）和 `helpImproveCoastalSamples`（视觉场景采样，覆盖钓鱼与白线路线任务，每日最多 8 张，优先异常与暗光场景）。
4. **自由文本折叠脱敏**：前端 `summarizeInputValue` 在上报任务配置摘要时，会将所有自由文本输入字段（如官方启动器本地路径、自定义兑换码、过滤关键词、Webhook 地址）统一脱敏为 `'filled'` 或 `'empty'` 两个枚举状态，原始字符串绝不出本机。
5. **游戏截图遮黑 UID**：无论是开发者采图（`InspectUIAction`）、失败现场诊断附件，还是 `coastal_samples.py` 的钓鱼与白线路线视觉采样，都会在编码 JPEG/PNG 前先调用 `diagnostics.diagnostic_image(frame, full_frame=True)` 将画面右下角玩家 UID 区域涂黑遮挡。
