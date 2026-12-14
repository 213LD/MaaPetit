# MCP 工具协议

`src/maapetit/mcp.py`（通过 `python -m maapetit.mcp` 启动）是 MaaPetit 随包附带的本地 Model Context Protocol（MCP）服务器，供用户使用自有 AI 客户端（如 Codex、Claude Code、Cursor 等）查询任务说明并辅助完成首次配置（`ai/mcp_server.py` 保留弃用兼容垫片至 `v0.4.0`）。

该服务仅依赖 Python 标准库，直接由运行包内置的 `./python/python.exe`（Windows）或 `./python/bin/python3`（Linux）启动，不发起任何网络请求，不暴露 `resources/*`、`prompts/*` 或 `sampling/*` 接口，仅声明 `tools` 能力（共 8 个工具）。任何模式下均无法启动任务、操控游戏窗口或读取账号凭据。

## 传输层与 JSON-RPC 2.0 握手

### stdio 帧格式

- **编码与分隔**：标准输入（`stdin`）与标准输出（`stdout`）在启动时强制重配置为 `UTF-8` 与 `\n` 换行（`newline="\n"`），防止 Windows 控制台管道破坏中文字符或混入 `\r\n`。每条 JSON-RPC 2.0 消息占单行。
- **协议版本**：`PROTOCOL_VERSION = "2025-06-18"`。
- **输入处理**：服务会忽略空行、非法 JSON 行、非对象的 JSON 值和不含 `"id"` 的通知（如 `notifications/initialized`），继续读取下一行。

### 支持的顶层方法

| JSON-RPC `method` | 行为与返回 `result` |
| --- | --- |
| `initialize` | 返回 `protocolVersion`（`"2025-06-18"`）、`capabilities: {"tools": {}}`、`serverInfo: {"name": "maapetit", "version": "<interface.json 版本>"}` 以及中文操作守则 `instructions` |
| `ping` | 返回空对象 `{}` |
| `tools/list` | 返回当前权限模式下可用的工具数组 `{"tools": [...]}`（只读模式 4 个，`--allow-write` 模式 8 个）；每个工具的 `inputSchema` 均带 `"additionalProperties": false` |
| `tools/call` | 按 `params.name` 与 `params.arguments` 执行工具，返回 `{"content": [{"type": "text", "text": "..."}], "isError": false \| true}` |
| 其他未知方法 | 返回 JSON-RPC 标准错误 `"error": {"code": -32601, "message": "Method not found: <method>"}` |

### 错误返回语义

顶层 `params` 应为对象，省略或传入 `null` 时按空对象处理。传入其他类型时，服务返回带有原请求 `id` 的 JSON-RPC 错误 `-32602`，并继续处理后续请求。

`tools/call` 内部发生的参数缺失、校验失败、软件正在运行或未知工具名，均通过 MCP 工具结果层的 `"isError": true` 返回可读中文提示，而不抛出 JSON-RPC 协议层 `error`。外部 AI 可直接将 `content[0].text` 转述给用户或据此修正调用参数。

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "result": {
    "content": [
      {
        "type": "text",
        "text": "MaaPetit 正在运行，它保存时会覆盖修改。请让用户先关闭软件，然后重试。"
      }
    ],
    "isError": true
  }
}
```

## 启动参数与权限模式

| 模式 | 启动命令示例 | 暴露工具数 | 权限边界 |
| --- | --- | --- | --- |
| 只读模式（默认） | `./python/python.exe -m maapetit.mcp`（Linux 为 `./python/bin/python3`） | 4 个只读工具 | 仅读取版本、运行状态、`config/mxu-MaaPetit.json`、任务/选项定义与用户手册 |
| 写入模式 | `./python/python.exe -m maapetit.mcp --allow-write`（Linux 为 `./python/bin/python3`） | 4 个只读 + 4 个写入工具 | 允许切换任务启用状态、向配置页追加任务、修改任务选项与全局 `GameKey*` 键位 |

桌面客户端「设置 → AI 助手」页面会根据用户是否勾选允许写入，自动生成带本机绝对路径的接入命令。

## 写入前置检查与原子备份

所有 4 个写入工具在落盘前都会依次执行 `writable_config()`、`checked_value()` 与 `save_config()` 三道保护：

1. **写入开关检查**：未传入 `--allow-write` 时，写入工具不会在 `tools/list` 中注册；即使客户端强行通过 `tools/call` 调用，也会因找不到工具或 `ALLOW_WRITE == False` 被拦截。
2. **主程序互斥检测（Fail-Closed）**：因为 MaaPetit 客户端在运行期将配置保留在内存中，退出或保存时会覆盖外部写入，服务器在 Windows 下会执行 `tasklist /FI "IMAGENAME eq MaaPetit.exe" /NH` 检查进程（校验退出码为 0），在 Linux 下会扫描 `/proc` 检查 `MaaPetit` / `mxu` 进程。若检测到客户端正在运行、在不支持自动检测的其他平台运行，或检测过程异常，一律按「正在运行」处理并拒绝写入。
3. **已有配置文件检查**：`config/mxu-MaaPetit.json` 必须已存在。若用户尚未打开过客户端，工具会提示先启动一次 MaaPetit 完成首次初始化并关闭后再继续，避免生成残缺的顶层配置结构。
4. **选项定义严格校验**：对照 `interface.json` 及其 `import` 分片合并后的选项定义验证类型与取值：
   - `switch`：只接受布尔值 `true` / `false`，转换为 `{"type": "switch", "value": <bool>}`。
   - `select`：只接受 `cases` 中声明的 `name` 字符串，转换为 `{"type": "select", "caseName": "<name>"}`。
   - `checkbox`：只接受由合法 `case.name` 组成的字符串数组，转换为 `{"type": "checkbox", "caseNames": [...]}`。
   - `input` / `hotkey`：只接受 `{字段名: 字符串}` 对象，逐字段校验字段名存在且满足 `verify` 正则表达式（如 `StartGameTimeout.seconds` 要求 `30` 至 `900`），未传入的同组字段自动补齐 `default` 值，转换为 `{"type": "input", "values": {...}}`。
5. **备份轮转与原子替换**：每次写入前先将原 `config/mxu-MaaPetit.json` 原样复制到 `config/ai-backups/mxu-MaaPetit-<YYYYMMDD-HHMMSS>-<6位hex>.json`，按文件名排序清理超出 `MAX_BACKUPS = 20` 的旧备份；随后在同一目录下写入临时文件 `.mxu-ai-*.json` 并调用 `os.replace()` 原子替换目标文件，写入中途异常时自动清理临时文件，原配置不受损。

## 全部 8 个工具定义

### 1. `get_setup_status`（只读）

建议在会话开始时首先调用，一次性获取软件版本、主程序运行状态、写入就绪状态、现有配置页以及需向用户核实的准备事项。

- **请求参数**：`{}`（无参数）
- **返回字段**：
  - `version`（`string`）：`interface.json` 中的项目版本号。
  - `app_running`（`bool`）：客户端进程（Windows `MaaPetit.exe` / Linux `MaaPetit`、`mxu`）是否正在运行。
  - `config_exists`（`bool`）：`config/mxu-MaaPetit.json` 是否已生成。
  - `write_enabled`（`bool`）：本次 MCP 进程是否带 `--allow-write` 启动。
  - `can_write`（`bool`）：当且仅当 `write_enabled && !app_running && config_exists` 时为 `true`。
  - `first_run_notice_confirmed`（`bool`）：配置中 `settings.setupVersion` 是否非空（使用须知仅能由用户在软件界面亲自确认）。
  - `pages`（`array`）：`config.instances` 中的配置页列表，每项含 `name` 与 `tasks: [{"task": "<taskName>", "enabled": <bool>}]`。
  - `requirements`（`string[]`）：4 条需提醒用户人工确认的前置条件（画面比例、管理员权限一致性、游戏键位与游戏内功能解锁状态）。

### 2. `list_tasks`（只读）

列出所有面向普通用户的可见任务与预任务（自动过滤 `HIDDEN_GROUPS`、`"developer_only": true` 及 `MaaPetit_RouteTest` 开发者任务）。

- **请求参数**：`{}`（无参数）
- **返回结构**：对象数组，每项包含：
  - `name`（`string`）：任务标识（预任务 `start_game` 在此导出为 `"__MXU_PRETASK__start_game"`）。
  - `label` / `description`（`string`）：已按 `zh_cn`（回退 `en_us`）解析后的多语言标题与说明。
  - `group`（`string[]`）：所属分组列表。
  - `default_enabled`（`bool`）：对应清单中的 `default_check`。
  - `options`（`string[]`）：该任务直接关联的顶层选项键名列表。

### 3. `get_task_options`（只读）

查询指定任务的全部可调选项（会自动递归展开 `cases[].option` 下的嵌套子选项），提供 `page` 时一并返回该配置页中已保存的值。

- **请求参数**：
  - `task`（`string`，必填）：来自 `list_tasks` 的任务名。
  - `page`（`string`，可选）：来自 `get_setup_status` 的配置页名称（或配置页 `id`）。
- **返回字段**：
  - `options`（`array`）：每项含 `key`、`type`、`label`、`description`；`select` / `checkbox` 附带 `cases: [{name, label}]` 与 `default`；`switch` 附带 `default`（`"Yes"` 或 `"No"`）；`input` / `hotkey` 附带 `fields: [{name, label, default, format}]`。
  - `current`（`object`，仅传入 `page` 时返回）：该配置页下此任务当前已显式保存的 `optionValues` 子集。
- **常见报错**：任务不存在或属于隐藏开发组、指定的 `page` 不存在、该配置页尚未包含此任务。

### 4. `read_manual`（只读）

按页面或章节读取中文用户手册。该工具已升级支持多文件 `docs/zh-cn/manual/` 目录结构（优先按 `docs/nav.json` 中 `manual` 分组的阅读顺序加载），当 `docs/zh-cn/manual/` 不存在时自动回退读取旧版单文件 `docs/manual.md`。

- **请求参数**：
  - `section`（`string`，可选）：要查询的页面 `slug`、文件名、页面标题或二级标题名称。
- **返回结构**：
  - **不传 `section` 时**：返回可用章节目录。多文件模式下同时包含向后兼容的扁平 `sections` 列表与结构化 `pages` 清单（每页含 `slug`、`title` 及页内 `## ` 二级标题列表 `sections`）；单文件回退模式下返回 `{"sections": [...]}`。
  - **传入 `section` 时**：依次按以下优先级做精确或前缀匹配：① 页面 `slug` 或文件名（如 `"manual/features/fishing"` 或 `"fishing"`）；② 页面导航标题或 `# ` 一级标题（如 `"自动钓鱼"`、`"快速开始"`、`"常见问题"`）；③ 任意页面内的 `## ` 二级标题（命中时返回该二级小节正文及 `source` 来源路径）。
- **常见报错**：未命中任何页面或二级标题时返回 `isError: true`，并在错误信息中列出当前可用的章节列表。

### 5. `set_task_enabled`（写入）

在指定配置页中勾选或取消勾选已存在的任务。调用前须先向用户说明并取得同意。

- **请求参数**：
  - `page`（`string`，必填）：配置页名称（或 `id`）。
  - `task`（`string`，必填）：任务名（如 `"claim_mail"` 或 `"__MXU_PRETASK__start_game"`）。
  - `enabled`（`boolean`，必填）：`true` 为勾选，`false` 为取消。
- **返回字段**：`{"task": "<task>", "enabled": <bool>, "backup": "config/ai-backups/mxu-MaaPetit-...json"}`。
- **常见报错**：软件正在运行、配置页无此任务（需先调 `add_task`）、`enabled` 非布尔类型。

### 6. `add_task`（写入）

将任务追加到指定配置页队列末尾，并默认设为启用（`enabled: true`）与空选项覆盖（`optionValues: {}`）。

- **请求参数**：
  - `page`（`string`，必填）：配置页名称（或 `id`）。
  - `task`（`string`，必填）：来自 `list_tasks` 的可见任务名。
- **返回字段**：`{"task": "<task>", "backup": "config/ai-backups/mxu-MaaPetit-...json"}`。
- **常见报错**：任务不存在或属于隐藏/开发者任务、目标配置页中已存在同名任务。

### 7. `set_task_option`（写入）

修改指定配置页中某个任务的选项值。

- **请求参数**：
  - `page`（`string`，必填）：配置页名称（或 `id`）。
  - `task`（`string`，必填）：任务名。
  - `option`（`string`，必填）：该任务（含嵌套子选项）关联的选项键名，如 `"CoastalFishing_TargetQuality"`。
  - `value`（`boolean | string | string[] | object`，必填）：普通 JSON 值（`switch` 传布尔值，`select` 传 `case` 名，`checkbox` 传 `case` 名数组，`input` 传 `{字段名: 字符串}` 对象）。
- **返回字段**：`{"option": "<option>", "stored": <转换后的落盘对象>, "backup": "config/ai-backups/mxu-MaaPetit-...json"}`。
- **常见报错**：选项不属于该任务、枚举值不在 `cases` 中、输入文本未通过 `verify` 正则校验。

### 8. `set_game_keys`（写入）

修改根级 `globalOptionValues` 中的全局游戏键位选项。

- **请求参数**：
  - `option`（`string`，必填）：仅限 `global_option` 中以 `"GameKey"` 开头的键（当前在 `options/GameKeys.json` 的 `global_option` 中注册为 `"GameKey_Skip"`；其余任务级键位如 `GameKey_Phone`、`GameKey_Map` 如挂载在任务 `option` 下则通过 `set_task_option` 修改）。
  - `value`（任意 JSON，可选）或 `values`（`object`，可选）：二选一传入；`select` 类型传 `case` 名到 `value`（如 `"space"`），`input` / `hotkey` 类型可传字段对象到 `value` 或 `values`。
- **返回字段**：`{"option": "<option>", "stored": <转换后的落盘对象>, "backup": "config/ai-backups/mxu-MaaPetit-...json"}`。
- **常见报错**：`option` 不是以 `"GameKey"` 开头的全局选项，或取值不在允许的按键枚举内。
