# MCP Tool Protocol

`src/maapetit/mcp.py` (`python -m maapetit.mcp`) implements a self-contained Model Context Protocol (MCP) server using only the Python 3.12 standard library. It enables a user's own AI client to inspect first-time setup status, read the user manual, and edit task queues or options in `config/mxu-MaaPetit.json`. (A deprecated shim remains at `ai/mcp_server.py` until `v0.4.0`.)

> [!IMPORTANT]
> `ai/mcp_server.py` exposes **8 tools over `stdio` and zero `resources/*` or `prompts/*` endpoints**. It never starts tasks, manipulates the game window, or makes network requests.

## Transport & Protocol Metadata

- **Transport**: Line-delimited JSON-RPC 2.0 over `stdin` and `stdout` (`UTF-8` encoding, `\n` line endings). The server skips blank lines, malformed JSON, non-object JSON values, and notifications without an `"id"` field.
- **Request parameters**: Top-level `params` must be an object. The server treats missing or `null` parameters as an empty object. For other types, it returns JSON-RPC error `-32602` with the original request ID and continues reading requests.
- **Protocol version**: `PROTOCOL_VERSION = "2025-06-18"`
- **Server info**: `{"name": "maapetit", "version": "<interface.json version>"}`
- **Capabilities**: `{"tools": {}}`
- **Supported JSON-RPC methods**:
  - `initialize`: returns `protocolVersion`, `capabilities`, `serverInfo`, and onboarding `instructions`.
  - `ping`: returns `{}`.
  - `tools/list`: returns `{"tools": [...]}` (4 tools in read-only mode, 8 tools with `--allow-write`).
  - `tools/call`: executes `params.name` with `params.arguments` (defaults to `{}`) and returns `{"content": [{"type": "text", "text": "..."}], "isError": false|true}`.
  - Any other method returns JSON-RPC error `{"code": -32601, "message": "Method not found: <method>"}`.

## Launch Modes

| Mode | Command | Exposed Tools | Config Mutation |
| --- | --- | --- | --- |
| Read-only (default) | `./python/python.exe -m maapetit.mcp` (`./python/bin/python3` on Linux) | 4 read tools (`READ_TOOLS`) | Blocked (`WRITE_TOOLS` omitted from `tools/list` and rejected by `writable_config()`) |
| Write-enabled | `./python/python.exe -m maapetit.mcp --allow-write` (`./python/bin/python3` on Linux) | 4 read tools + 4 write tools (8 total) | Allowed only when the client (`MaaPetit.exe` on Windows, `MaaPetit`/`mxu` on Linux) is not running and `config/mxu-MaaPetit.json` already exists |

## Tool Reference (All 8 Tools)

All successful `tools/call` responses serialize their payload as pretty-printed UTF-8 JSON inside `content[0].text` with `isError: false`. Domain validation failures (`ToolError`), missing required keys (`KeyError`), or file errors (`OSError`, `ValueError`) return human-readable explanation text in `content[0].text` with `isError: true`.

### Read Tools (Always Available)

#### 1. `get_setup_status`

Call first before inspecting or modifying tasks.

- **Arguments**: `{}` (no properties)
- **Returns**:
  - `version` (`string`): project version from `interface.json`.
  - `app_running` (`boolean`): `true` if the client (`MaaPetit.exe` on Windows or `MaaPetit`/`mxu` on Linux) is running, or if detection fails / platform is unsupported.
  - `config_exists` (`boolean`): whether `config/mxu-MaaPetit.json` exists.
  - `write_enabled` (`boolean`): whether `--allow-write` was passed on startup.
  - `can_write` (`boolean`): `write_enabled and not app_running and config_exists`.
  - `first_run_notice_confirmed` (`boolean`): `bool(config["settings"]["setupVersion"])`.
  - `pages` (`array`): `[{"name": "<instance name>", "tasks": [{"task": "<taskName>", "enabled": true|false}]}]`.
  - `requirements` (`string[]`): four pre-flight checks to confirm with the user (`16:9` windowed display, matching Administrator elevation, game keybinds in settings, and unlocked in-game menus).

#### 2. `list_tasks`

Lists all user-visible tasks and pretasks after filtering out `HIDDEN_GROUPS` (`{"developer", "developer_zhaoxi", "developer_xinghai"}`), `developer_only: true` tasks, and `MaaPetit_RouteTest`.

- **Arguments**: `{}`
- **Returns**: array of task descriptors:
  - `name` (`string`): task key (for example `"claim_mail"`, `"fishing_coastal"`, or `"__MXU_PRETASK__start_game"`).
  - `label` (`string`): localized task title (`zh_cn` preferred, `en_us` fallback).
  - `description` (`string | null`): localized task summary.
  - `group` (`string[]`): group identifiers.
  - `default_enabled` (`boolean`): `default_check` from task definition.
  - `options` (`string[]`): top-level option keys attached to the task.

#### 3. `get_task_options`

Returns the recursive option tree (including child options nested under `cases[].option`) for one visible task, plus current saved values when `page` is supplied.

- **Arguments**:
  - `task` (`string`, **required**): task name from `list_tasks`.
  - `page` (`string`, optional): config page `name` or `id` from `get_setup_status`.
- **Returns**:
  - `options` (`array`): each item includes `key`, `type` (`select`, `switch`, `checkbox`, `input`, or `hotkey`), `label`, `description`, plus `cases` and `default` (for `select`/`checkbox`), `default` (for `switch`), or `fields` (`name`, `label`, `default`, `format` for `input`/`hotkey`).
  - `current` (`object`, present when `page` is passed): saved `optionValues` entries for this task on that page.
- **Errors**: unknown or hidden `task`; missing config file, missing `page`, or `task` not yet added to `page` when `page` is provided.

#### 4. `read_manual`

Reads user manual pages or sections without scraping external websites.

- **Arguments**:
  - `section` (`string`, optional): page slug, filename, page title, `# ` H1 title, or `## ` H2 heading prefix.
- **Resolution & fallback behavior**:
  - **Multi-file manual (`docs/zh-cn/manual/`)**: enumerates manual pages following the `manual` section order in `docs/nav.json` (or sorted paths if `nav.json` is absent).
    - Without `section`: returns `{"sections": [...], "pages": [{"slug": "...", "title": "...", "sections": [...]}]}` so both legacy flat-list callers and multi-page callers work without breaking.
    - With `section`: matches in order by (1) exact or prefix match on page `slug` or filename (such as `"manual/features/fishing"` or `"fishing"`), (2) exact or prefix match on page `title` or `# ` H1 heading (such as `"自动钓鱼"` or `"快速开始"`), or (3) exact or prefix match on any `## ` H2 heading across manual pages (returning that section's Markdown body and `source` relative path).
  - **Legacy single-file fallback (`docs/manual.md`)**: if `docs/zh-cn/manual/` is absent, splits `docs/manual.md` on `^## ` headings, returning `{"sections": [...]}` when `section` is omitted or `{"content": "..."}` on heading prefix match.
- **Errors**: `ToolError` listing available chapters when `section` matches nothing.

### Write Tools (Require `--allow-write` & Closed App)

Every write tool requires user confirmation in conversation before calling, validates all inputs before touching disk, creates a backup in `config/ai-backups/`, and returns the relative `backup` file path.

#### 5. `set_task_enabled`

Enables or disables an existing task entry on a configuration page.

- **Arguments**:
  - `page` (`string`, **required**): page `name` or `id`.
  - `task` (`string`, **required**): `taskName` already present on `page`.
  - `enabled` (`boolean`, **required**): `true` or `false` (non-booleans raise `ToolError`).
- **Returns**: `{"task": "<task>", "enabled": true|false, "backup": "config/ai-backups/mxu-MaaPetit-...json"}`

#### 6. `add_task`

Appends a visible task to the end of a configuration page with `enabled: true` and empty `optionValues`.

- **Arguments**:
  - `page` (`string`, **required**): page `name` or `id`.
  - `task` (`string`, **required**): visible task name from `list_tasks`.
- **Returns**: `{"task": "<task>", "backup": "config/ai-backups/mxu-MaaPetit-...json"}`
- **Errors**: rejects unknown tasks, hidden developer tasks, or tasks already present on `page`.

#### 7. `set_task_option`

Updates one option value on a task within a configuration page.

- **Arguments**:
  - `page` (`string`, **required**): page `name` or `id`.
  - `task` (`string`, **required**): task name on `page`.
  - `option` (`string`, **required**): option key belonging to `task` (including nested `cases[].option` keys).
  - `value` (`boolean | string | string[] | object`, **required**): plain JSON value converted by `checked_value()`:
    - `switch`: `true` or `false` -> stored as `{"type": "switch", "value": bool}`.
    - `select`: valid `case["name"]` string -> stored as `{"type": "select", "caseName": str}`.
    - `checkbox`: array of valid `case["name"]` strings -> stored as `{"type": "checkbox", "caseNames": [...]}`.
    - `input` / `hotkey`: `{field_name: string}` object verified against each field's `verify` regex and merged over field defaults -> stored as `{"type": "input"|"hotkey", "values": {...}}`.
- **Returns**: `{"option": "<option>", "stored": {...}, "backup": "config/ai-backups/mxu-MaaPetit-...json"}`

#### 8. `set_game_keys`

Updates global game keybind options in `config["globalOptionValues"]`.

- **Arguments**:
  - `option` (`string`, **required**): must be a key in `interface["global_options"]` starting with `"GameKey"` (currently `"GameKey_Skip"`).
  - `value` (any) or `values` (`object`): plain value validated by `checked_value()` (`"f"`, `"space"`, or `"mouse_left"` for `GameKey_Skip`).
- **Returns**: `{"option": "<option>", "stored": {...}, "backup": "config/ai-backups/mxu-MaaPetit-...json"}`

## Write Safeguards & Atomic Backups

`writable_config()` and `save_config()` enforce four sequential guards on every write call:

1. **Permission gate**: `ALLOW_WRITE` must be `True` (`--allow-write` CLI flag). Otherwise the tool aborts and instructs the user to enable write access under `Settings -> AI Assistant`.
2. **Process lock check**: `running()` executes `tasklist /FI "IMAGENAME eq MaaPetit.exe" /NH` (requiring exit code 0) on Windows and inspects `/proc` for `MaaPetit` / `mxu` on Linux. Because the desktop client holds configuration in memory and flushes on exit, any running client instance (or any unsupported platform / detection error where state cannot be proven stopped) blocks writes immediately.
3. **Initialized config check**: `config/mxu-MaaPetit.json` must already exist from at least one normal app launch so first-run defaults and instance IDs are intact.
4. **Rolling backup + atomic replace**:
   - Copies the exact bytes of `config/mxu-MaaPetit.json` to `config/ai-backups/mxu-MaaPetit-YYYYMMDD-HHMMSS-<6-hex>.json`.
   - Prunes older `mxu-MaaPetit-*.json` files in `config/ai-backups/` so at most `MAX_BACKUPS = 20` snapshots are retained.
   - Writes the updated JSON (`indent=2`, `ensure_ascii=False`, UTF-8) to a temporary `.mxu-ai-*.json` file in `config/` and commits via `os.replace(temp, CONFIG)`, cleaning up the temp file on any exception.
