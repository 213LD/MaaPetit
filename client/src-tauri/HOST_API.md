# 桌面和浏览器的业务能力

入口清单来自 [Tauri 注册表](src/lib.rs)、[HTTP 路由表](crates/maapetit-web/src/lib.rs) 和 [前端服务](../src/services)。当前列出 155 个 IPC 命令、72 个 HTTP 方法与路径组合以及 23 个服务模块。HTTP 路径省略 `/api` 前缀。每行按能力分组，同一行中的调用并不逐项对应。桌面可以把一项操作拆成多个系统调用，浏览器提交业务参数，由宿主决定路径和进程。

| 功能 | 客户端服务 | 宿主行为 |
| --- | --- | --- |
| [聚合数据](#聚合数据) | `aggregatorService` | 共享查询、缓存和变更规则。 |
| [账号与统计](#账号与统计) | `fishingService`、`cuisineCustomService`、`explorationService` | 账号筛选由订阅方保留，修改后广播刷新信号。 |
| [项目与媒体](#项目与媒体) | `interfaceLoader`、`contentResolver`、`cacheService` | 浏览器读取项目声明和允许的媒体。原始文件读取、工作目录查询留在宿主。 |
| [配置与迁移](#配置与迁移) | `configService`、`hostClient` | 共享版本冲突处理。恢复和导入均通过受限配置视图。 |
| [外观](#外观) | `appearanceStorage` | 浏览器主题、布局、当前页独立保存。上传文件按内容寻址。 |
| [凭据](#凭据) | `credentialService` | 客户端只能设置、删除和查看脱敏状态。 |
| [服务与会话](#服务与会话) | `wsService` | 终端或本机签发配对码。浏览器可管理会话。 |
| [设备与运行环境](#设备与运行环境) | `maaService` | 宿主负责加载库和诊断安装。客户端按宿主平台列出可用设备。 |
| [实例与资源](#实例与资源) | `idleReleaseService` | 浏览器用实例快照读取状态。切换资源前先释放旧包。 |
| [截图与输入](#截图与输入) | `maaService` | 订阅随连接清理。HDR 从共享配置加载。 |
| [启动准备](#启动准备) | `taskStartService` | 浏览器只能选择已登记的程序和项目声明的启动任务。 |
| [任务与历史](#任务与历史) | `taskStartService`、`taskStopService` | 配置保存计划，宿主时钟认领触发时段，提交后按原始原生任务组结算。 |
| [通知](#通知) | `radiantCatchEventService` | 结果由宿主发送。测试与 QQ 绑定有单独接口。 |
| [存储与日志](#存储与日志) | `maaService` | 浏览器导出可见日志。完整诊断 ZIP 和 WebView 运行时清理留在本机。 |
| [更新](#更新) | `proxyService`、`silentUpdater`、`updateService` | Web 可查询官方版本、替换代理和安装符合平台与摘要要求的便携包。补丁、下载位置和解压参数由宿主控制。 |
| [桌面集成](#桌面集成) | `telemetryService` | 悬浮窗、托盘、系统自启、全局快捷键注册、提权、可执行文件设置和遥测授权在本机操作。 |
| [路线编辑器](#路线编辑器) | `routeDocument`、`routeStudioService` | 本地文件编辑接口。当前主界面没有挂载路线编辑页。 |

## 配置、事件与任务

- `read_config` 和 `GET /config` 返回 `{revision, config}`。提交带上读到的版本以及可选的 `change`。普通保存返回本次提交的 `revision`、`lockedSecrets` 和 `storeError`。客户端用同一份回执更新版本和锁定状态。凭据恢复后需要重新读取完整配置时，只有本地没有更新编辑并且成功应用快照，才能采用读到的版本。HTTP 的 409、422、500 分别对应 `CommitError` 的 conflict、invalid、persistence。冲突后提示用户并重新拉取，禁止把旧内容套上新版本重试。
- 配对码单次有效。配对会话与本地操作员处于同一信任级别。任务使用宿主进程的系统权限执行，包括以管理员身份运行的宿主。只允许受信任的设备配对。桌面专用功能仍依赖本地接口，配置快照继续隐藏凭据。两种进程在恢复配置前都取得数据目录写锁。
- 配置、实例、Agent、统计和兑换码事件通过 `EventBus` 分发。WebSocket 只发送增量信号。断线或消息积压后重新连接并重读配置、实例和日志。代理与通知密钥不通过快照返回。
- 手动启动可以在客户端进行交互式设备选择和运行前确认。定时与自启动由 Rust 根据项目声明和已保存的实例解析。宿主保留任务组、原生任务 ID 和停止标志，结算后将最近 200 条记录原子写入 `config/runs.json`。主动停止与执行失败使用不同的通知条件。已提交的任务在网页关闭后继续运行。
- 手动启动先调用 `tasks/begin`，宿主返回本轮 `run_id`。准备期间 `connect` 和 `DELETE resource` 通过查询参数传入 `run_id`，`resource/load` 在请求体中传入。空闲时允许独立连接和切换资源。旧连接完成时不能替换当前控制器。
- Win32 和 Gamescope 的项目任务在保存配置后调用 `POST /maa/instances/:id/prepare`，传入 `{kind:"saved", run, revision, selected}`。其中 `selected` 是选中任务的 ID 数组。宿主检查权限和锁屏状态，执行已登记的前置操作，等待设备就绪并连接。桌面端使用 `maa_prepare_saved`。
- 识别画面比例并保存后，`tasks/start` 携带 `saved_revision`。宿主按该版本重新生成任务参数，核对选中 ID、顺序和入口。未指定版本的自定义任务仍使用原提交格式。
- 指定 `saved_revision` 时，省略 `agent_configs` 或传入 `null` 会使用项目声明的 Agent，与定时执行一致。显式传入的 Agent 必须匹配项目声明。空数组表示不启动 Agent，依赖自定义动作的任务需要相应的 Agent。
- 运行计时使用 `active_run.startedAt`（Unix 毫秒）。运行历史以 `outcome` 判断整轮结果。主动停止时，配合退出的底层任务也可能返回 `Succeeded`。
- Web 发起会话每 20 秒调用 `tasks/renew`，请求体为 `{run_id}`。准备期间撤销会话、会话到期或 90 秒未续期，宿主取消准备。`tasks/start` 提交后由宿主接管。
- `tasks/run` 用 `{run_id, tasks}` 追加任务，追加的原生任务 ID 纳入本轮记录和通知。`tasks/stop` 用 `{run_id}` 停止指定轮次。准备阶段的清理请求另带 `reason`（`preparationFailed` 或 `preparationCancelled`），仅在宿主尚未接收任务时生效。原生自停动作由宿主核对触发任务的 ID，桌面端结算后退出，daemon 继续服务。
- 现有 IPC 包含桌面专属的窗口、文件与进程参数。直接批量生成它们的 HTTP 映射会扩大浏览器权限。协议类型生成应以 Rust 的可序列化业务类型为输入，先覆盖配置变更、提交错误和事件，再考虑其余接口。当前保留手写适配，配置以外部分旧命令仍各自返回字符串错误。修改公开字段时需要同时验证两端。

## 调用清单

### 聚合数据

- IPC　`aggregator_fetch`、`aggregator_mutate`、`aggregator_get_icon`、`aggregator_cache_status`、`aggregator_clear_cache`
- HTTP　`POST /aggregator/fetch`、`GET /aggregator/icon`、`POST /aggregator/mutate`、`GET /aggregator/status`、`POST /aggregator/cache/clear`

### 账号与统计

- IPC　`get_account_state`、`get_redeem_codes_state`、`set_redeem_code_status`、`get_fishing_stats`、`clear_fishing_stats`、`get_harvest_stats`、`clear_harvest_stats`
- HTTP　`GET /account-state`、`GET /redeem-codes`、`POST /redeem-codes/status`、`GET /fishing-stats`、`POST /fishing-stats/clear`、`GET /harvest-stats`、`POST /harvest-stats/clear`

### 项目与媒体

- IPC　`read_local_file`、`read_local_file_base64`、`get_exe_dir`、`get_data_dir`、`get_cwd`、`get_arch`、`get_os`、`get_system_info`
- HTTP　`GET /interface`、`GET /assets/project`

### 配置与迁移

- IPC　`config_backups`、`config_backup`、`config_export`、`config_import`、`read_config`、`save_config`、`take_config_recovery_notice`
- HTTP　`GET /config/backups`、`POST /config/backups`、`POST /config/export`、`GET /config`、`PUT /config`、`POST /config`

### 外观

- IPC　`import_background`、`read_background`
- HTTP　`POST /background-image`、`GET /background-image`

### 凭据

- IPC　`set_credential`、`delete_credential`、`credential_status`
- HTTP　`GET /credentials`、`POST /credentials/set`、`POST /credentials/remove`

### 服务与会话

- IPC　`pair_web`、`render_pairing_qr`、`web_sessions`、`revoke_session`、`get_web_server_port`、`get_web_server_info`
- HTTP　`GET /ws`、`GET /heartbeat`、`GET /sessions`、`POST /sessions/revoke`、`DELETE /session`、`POST /session/pair`

### 设备与运行环境

- IPC　`maa_init`、`maa_set_resource_dir`、`maa_get_version`、`maa_check_version`、`maa_find_adb_devices`、`maa_find_win32_windows`、`maa_diagnose_win32_windows`、`maa_find_wlroots_sockets`、`maa_find_gamescope_instances`、`is_elevated`、`is_workstation_locked`、`retry_load_maa_library`、`check_vcredist_missing`、`get_maa_library_failure`
- HTTP　`GET /maa/initialized`、`GET /maa/devices`、`GET /maa/windows`、`GET /maa/wlroots-sockets`、`GET /maa/gamescope-instances`、`GET /system/locked`、`GET /system/is-elevated`

### 实例与资源

- IPC　`maa_create_instance`、`maa_destroy_instance`、`maa_release_controller`、`maa_acquire_window_hold`、`maa_release_window_hold`、`maa_connect_controller`、`maa_get_connection_status`、`maa_load_resource`、`maa_is_resource_loaded`、`maa_get_resource_hash`、`maa_destroy_resource`、`maa_get_instance_state`、`maa_get_all_states`
- HTTP　`GET /maa/state`、`PUT /maa/instances/:id`、`DELETE /maa/instances/:id`、`POST /maa/instances/:id/connect`、`POST /maa/instances/:id/disconnect`、`POST /maa/instances/:id/window-hold`、`DELETE /maa/instances/:id/window-hold/:hold_id`、`DELETE /maa/instances/:id/resource`、`POST /maa/instances/:id/resource/load`

### 截图与输入

- IPC　`maa_post_click`、`maa_post_screencap`、`maa_get_cached_image`、`maa_screenshot_subscribe`、`maa_screenshot_unsubscribe`、`set_hdr_capture_settings`
- HTTP　`POST /maa/instances/:id/click`、`POST /maa/instances/:id/screenshot`、`POST /maa/instances/:id/screenshot/subscribe`、`POST /maa/instances/:id/screenshot/unsubscribe`

### 启动准备

- IPC　`preflight`、`run_and_wait`、`run_action`、`run_pretask`、`is_process_running`、`get_process_path_from_hwnd`
- HTTP　`POST /preflight`、`POST /maa/instances/:id/prepare`

### 任务与历史

- IPC　`maa_begin_manual`、`maa_prepare_saved`、`maa_run_task`、`maa_get_task_status`、`maa_stop_task`、`maa_override_pipeline`、`maa_is_running`、`maa_start_tasks`、`run_history`
- HTTP　`GET /runs`、`POST /maa/instances/:id/tasks/begin`、`POST /maa/instances/:id/tasks/renew`、`POST /maa/instances/:id/tasks/run`、`POST /maa/instances/:id/tasks/start`、`POST /maa/instances/:id/tasks/stop`、`POST /maa/instances/:id/tasks/:task_id/pipeline`

### 通知

桌面主窗口通过 `notification_delivery_history` 读取历史，已授权 Web 使用 `GET /notifications/history`。两者读取同一份进程内快照，含 `automatic` 和 `tests`。渠道回执使用脱敏 ID，每笔最多列出 64 个渠道，另以 `omittedChannels` 标明省略数量。查询不发起投递，宿主重启后历史清空。

- IPC　`send_external_notifications`、`send_external_notifications_v2`、`test_external_notification`、`test_external_notification_v2`、`qq_bind_start`、`qq_bind_poll`
- HTTP　`GET /notifications/history`、`POST /notifications/test`、`POST /notifications/qq/start`、`POST /notifications/qq/poll`

### 完整性校验

- IPC　get_integrity_status、recheck_integrity
- HTTP　GET /diagnostics/integrity、POST /diagnostics/integrity/recheck
- 事件　integrity-changed（Fast/Full 结果语义变化时推送；前端通过 get_integrity_status 拉取最新报告）

### 存储与日志

浏览器打开或刷新时读取宿主已有的日志。手动清空实例日志会影响共享缓冲区，其他客户端已经显示的记录可能保留到下次刷新。

- IPC　`clear_log_files`、`cleanup_expired_logs`、`trim_log_budgets`、`get_storage_usage`、`cleanup_cache_artifacts`、`clear_unused_webview2_runtime`、`export_logs`、`log_to_stdout`、`push_log`、`get_all_logs`、`clear_instance_logs`、`maa_set_save_draw`
- HTTP　`POST /storage/usage`、`POST /storage/cleanup`、`POST /storage/logs`、`POST /maa/save-draw`、`GET /logs`、`POST /logs/:id`、`DELETE /logs/:id`

### 更新

- IPC　`check_mirrorchyan_update`、`install_mac_update`、`cancel_mac_update`、`begin_update_install`、`end_update_install`、`extract_zip`、`check_changes_json`、`apply_incremental_update`、`apply_project_patch`、`apply_full_update`、`cleanup_extract_dir`、`fallback_update`、`move_file_to_old`、`cleanup_update_artifacts`、`get_github_release_by_version`、`get_github_releases`、`download_file`、`cancel_download`
- HTTP　`GET /updates`、`POST /updates/proxy`、`POST /updates/install`

### 桌面集成

- IPC　`sync_fishing_overlay`、`get_fishing_overlay_config`、`fishing_overlay_set_size`、`fishing_overlay_begin_drag`、`fishing_overlay_finish_drag`、`fishing_overlay_focus_game`、`sync_debug_overlay`、`set_debug_overlay_size`、`debug_overlay_drag_start`、`debug_overlay_drag_end`、`get_debug_overlay_options`、`get_debug_overlay_snapshot`、`push_debug_overlay_ui_log`、`clear_debug_overlay_logs`、`check_exe_path`、`set_executable`、`set_mouse_hotkeys`、`is_autostart`、`get_start_instance`、`has_quit_after_run_flag`、`restart_app`、`restart_as_admin`、`autostart_enable`、`autostart_disable`、`autostart_is_enabled`、`get_webview2_dir`、`set_minimize_to_tray`、`update_tray_icon`、`update_tray_tooltip`、`update_tray_menu`、`telemetry_init`、`telemetry_set_enabled`
- HTTP　—

### 路线编辑器

- IPC　`list_routes`、`save_user_route`、`delete_user_route`
- HTTP　—
