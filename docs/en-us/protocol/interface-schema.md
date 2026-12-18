# Interface & Task Schema

MaaPetit implements the MaaFramework ProjectInterface v2 contract split across a root `interface.json` manifest and ten modular fragments under `options/` and `tasks/` at the repository root.

> [!IMPORTANT]
> `tasks/*.json` and `options/*.json` sit at the repository root alongside `interface.json`, not inside `resource/`. Only `resource/i18n/*.json`, `resource/pipeline/*.json`, `resource/model/**`, and `resource/image/**` live under `resource/`.

## Root `interface.json` Structure

`interface.json` declares global metadata, controller bindings, resource bundles, the Python Agent process command, task groups, telemetry endpoints, and the `import` merge list.

| Field | Type | Value in `interface.json` | Purpose |
| --- | --- | --- | --- |
| `interface_version` | `number` | `2` | ProjectInterface schema version |
| `name` / `label` | `string` | `"MaaPetit"` | Project identifier and display name |
| `version` | `string` | `"0.1.19-beta.1"` (or current release) | Project & resource version used for release packages and delta patches |
| `welcome` / `description` / `contact` | `string` | `"$interface.welcome"`, etc. | Localized onboarding strings resolved from `languages` |
| `license` | `string` | `"AGPL-3.0-only AND LGPL-3.0-only AND Apache-2.0 AND MIT"` | Combined SPDX expression for bundled components |
| `github` | `string` | `"https://github.com/architect9331/MaaPetit"` | Upstream repository URL |
| `mirrorchyan_rid` | `string` | `"MaaPetit"` | MirrorChyan project identifier (`mirrorchyan_multiplatform: true`) |
| `auto_update_ui` / `auto_update_maafw` | `boolean` | `true` | Enables client UI and MaaFramework update checks |
| `icon` | `string` | `"resource/icon.png"` | Application icon relative to repository root |
| `agent_OS` | `string[]` | `["win", "linux"]` | Supported operating system targets |
| `languages` | `object` | `zh_cn`, `zh_tw`, `en_us`, `ja_jp`, `ko_kr`, `vi_vn` | Maps locale codes to translation JSON files |
| `controller` | `object[]` | `[petit_windows, petit_linux_gamescope, petit_linux_portal]` | Win32 and Linux controller definitions (filtered by backend OS) |
| `resource` | `object[]` | `[default]` | Points MaaFramework at `./resource` for Windows and Linux controllers |
| `agent` | `object` | `child_exec`, `child_args` | Spawns `./python/python.exe -u ./agent/main.py <socket_id>` (auto-resolved on Linux) |
| `group` | `object[]` | 6 task groups | UI grouping metadata (`routine`, `game_control`, `periodic`, `experimental`, `daily`, `developer`) |
| `telemetry` | `object` | `sentry` config | Production crash/trace DSN and diagnostic upload endpoints |
| `import` | `string[]` | 17 relative paths | Ordered list of `options/*.json` and `tasks/*.json` fragments |
| `task` | `object[]` | `[]` | Empty in root manifest; populated from `import` files |

### Controller Contracts (`petit_windows`, `petit_linux_gamescope`, `petit_linux_portal`)

`interface.json` declares one Windows controller and two Linux controllers (the frontend removes incompatible controller types based on the backend OS):

```json
[
  {
    "name": "petit_windows",
    "label": "$controller.petit_windows.label",
    "description": "$controller.petit_windows.description",
    "type": "Win32",
    "display_short_side": 720,
    "permission_required": true,
    "win32": {
      "class_regex": "^(UnityWndClass|UnrealWindow)$",
      "window_regex": "^\\s*(Petit\\s*Planet|星布谷地)\\s*$",
      "screencap": "FramePool",
      "screencap_fallbacks": ["DXGI_DesktopDup_Window", "ScreenDC", "PrintWindow"],
      "mouse": "Seize",
      "keyboard": "Seize"
    }
  },
  {
    "name": "petit_linux_gamescope",
    "label": "$controller.petit_linux_gamescope.label",
    "description": "$controller.petit_linux_gamescope.description",
    "type": "Linux",
    "display_short_side": 720,
    "linux": {
      "screencap": "PipeWire",
      "pipewire_source": "Gamescope",
      "input": "Libei",
      "use_win32_vk_code": true
    }
  },
  {
    "name": "petit_linux_portal",
    "label": "$controller.petit_linux_portal.label",
    "description": "$controller.petit_linux_portal.description",
    "type": "Linux",
    "display_short_side": 720,
    "linux": {
      "screencap": "PipeWire",
      "pipewire_source": "Portal",
      "input": "UInput",
      "use_win32_vk_code": true
    }
  }
]
```

- `display_short_side: 720` instructs MaaFramework to scale captured frames so the shorter dimension equals `720` pixels (`1280x720` on `16:9` windows).
- On Windows, `permission_required: true` prompts elevation checks when the game runs as Administrator. When HDR capture (`hdrCaptureMode = auto` on an active HDR display, or `force`) is enabled in the desktop client, Rust wraps the underlying `Win32` controller with a `MaaCustomControllerCreate` proxy that replaces 8-bit `FramePool` capture with WGC FP16 + GPU tone mapping while forwarding `Seize` mouse and keyboard calls unchanged.
- On Linux, both controllers set `use_win32_vk_code: true` so MaaFramework translates Win32 virtual-key codes to Linux `evdev` keycodes; `petit_linux_gamescope` discovers Gamescope PipeWire + `libei` EIS sockets automatically, while `petit_linux_portal` opens an `xdg-desktop-portal` ScreenCast stream and sends input via `/dev/uinput`.
- On non-Windows hosts, when `agent.child_exec` (`"./python/python.exe"`) does not exist on disk, `maa_agent.rs` resolves the interpreter in order: `MAAPETIT_PYTHON` -> `./python/bin/python3` -> `./python/bin/python` -> `./.venv/bin/python3` -> `./venv/bin/python3` -> `python3` on `PATH`, preserving the Windows portable layout and HTTP trusted-agent allowlist.

### Localization (`$i18n_key`) Resolution

`languages` maps six locale codes to three translation dictionaries:

- `zh_cn` and `zh_tw` -> `resource/i18n/zh_cn.json`
- `en_us`, `ja_jp`, and `ko_kr` -> `resource/i18n/en_us.json`
- `vi_vn` -> `resource/i18n/vi_vn.json`

Any UI text field (`label`, `description`, `welcome`, `contact`, or `pattern_msg`) beginning with `$` is looked up by stripping the leading `$` and matching the exact key in the active locale file (for example, `"$task.claim_mail.label"` -> `"Claim Mailbox"` in `en_us.json`). If a key is missing in the dictionary, resolvers fall back to the stripped key literal, and `tests/test_i18n_integrity.py` fails CI on missing or orphan keys. `vi_vn.json` is community-maintained: CI only checks that its keys are referenced and that it contains no Chinese text, so missing Vietnamese keys fall back to the stripped key instead of failing the build.

## Task Groups & `HIDDEN_GROUPS`

`interface.json` defines six groups:

| Group `name` | English Label | Icon | Visibility |
| --- | --- | --- | --- |
| `routine` | Daily Claims & Navigation | `Gift` | User-visible |
| `periodic` | Fishing, Cooking & Chopping | `Compass` | User-visible |
| `game_control` | Game Launch & Exit | `Power` | User-visible |
| `experimental` | Experimental Tasks | `FlaskConical` | Visible to all users |
| `daily` | Daily Placeholders | `Calendar` | Development placeholders (`tasks/Daily.json`) |
| `developer` | Developer Diagnostics | `Wrench` | Hidden (`HIDDEN_GROUPS`) |

Both the client task picker and `src/maapetit/mcp.py` exclude tasks marked `developer_only: true`, `entry == "MaaPetit_RouteTest"`, or whose `group` intersects:

```python
HIDDEN_GROUPS = {"developer", "developer_zhaoxi", "developer_xinghai"}
```

Hidden/developer tasks exist for developer testing and manual UI snapshot calibration (such as `coastal_patrol_test`, `inspect_daily_ui`, and in-development `tasks/Daily.json` entries) and are excluded from `get_setup_status`, `list_tasks`, `get_task_options`, `add_task`, `set_task_enabled`, and `set_task_option`.

## Fragment Merge Order

`interface.json` imports fragments in the exact order below, concatenating `task`, `preset`, `pretask`, `setting`, and `global_option` arrays while merging `option` maps:

1. `options/GameKeys.json`
2. `options/Runtime.json`
3. `options/Gathering.json`
4. `options/MacOSHost.json`
5. `tasks/StartGame.json`
6. `tasks/Routine.json`
7. `tasks/Fishing.json`
8. `tasks/Cooking.json`
9. `tasks/TreeChopping.json`
10. `tasks/CloseGame.json`
11. `tasks/Daily.json`
12. `tasks/Exploration.json`
13. `tasks/Gathering.json`
14. `tasks/Navigation.json`
15. `tasks/Presets.json`
16. `tasks/AutoRecovery.json`
17. `tasks/CustomMovement.json`

## Presets Reference (`tasks/Presets.json`)

| Preset `name` | English Label | Icon | Default Queue (`enabled`) |
| --- | --- | --- | --- |
| `DailyClaims` | Daily Claims | `Gift` | `claim_mail` (`true`), `claim_events` (`true`), `claim_footprints` (`true`), `claim_encyclopedia` (`true`), `close_game` (`false`) |
| `InlandLakeFishing` | Pond Auto-Fishing | `Compass` | `fishing_inland_lake` (`true`), `close_game` (`false`) |
| `AutoCook` | Auto-Cooking | `ChefHat` | `auto_cook` (`true`), `close_game` (`false`) |
| `TreeChopping` | Auto Tree Chopping | `TreePine` | `tree_chopping` (`true`), `close_game` (`false`) |
| `CoastalFishing` | Coastal Patrol Fishing | `Compass` | `fishing_coastal` (`true`), `close_game` (`false`) |
| `BazaarBridgeFishing` | Bazaar Bridge Fishing | `Compass` | `fishing_bazaar_bridge` (`true`), `close_game` (`false`) |

## Pretasks & Tasks Reference

> [!NOTE]
> `start_game` is declared under `pretask` in `tasks/StartGame.json` rather than `task`. On Windows it runs `./python/python.exe -m maapetit.agent.start_game`. In `config/mxu-MaaPetit.json` and `ai/mcp_server.py`, its task identifier is prefixed as `__MXU_PRETASK__start_game`. Resident Assist (`MaaPetit_Exploration`) runs from its dedicated sidebar toggle rather than a queue `task` entry, reading its 13 switches from `tasks/Exploration.json`.

| Name | Source File | Pipeline `entry` | Group | Default Check | Options |
| --- | --- | --- | --- | --- | --- |
| `start_game` (`pretask`) | `tasks/StartGame.json` | `MaaPetit_StartGame` | Pretask | `true` | `StartGameProgram`, `StartGameTimeout` |
| `claim_mail` | `tasks/Routine.json` | `MaaPetit_ClaimMail` | `routine` | `true` | `Mail_DeleteRead` |
| `claim_events` | `tasks/Routine.json` | `MaaPetit_ClaimEvents` | `routine` | `true` | None |
| `claim_footprints` | `tasks/Routine.json` | `MaaPetit_ClaimFootprints` | `routine` | `true` | None |
| `claim_encyclopedia` | `tasks/Routine.json` | `MaaPetit_ClaimEncyclopedia` | `routine` | `true` | None |
| `claim_bazaar_daily` | `tasks/Routine.json` | `MaaPetit_ClaimBazaarDaily` | `routine` | `false` | None |
| `auto_navigate` | `tasks/Routine.json` | `MaaPetit_AutoNavigate` | `routine` | `false` | `Nav_Mode`, `Nav_CustomNpc` |
| `redeem_codes` | `tasks/Routine.json` | `MaaPetit_RedeemCodes` | `routine` | `false` | `Redeem_UseBuiltin`, `Redeem_Codes` |
| `fishing_coastal` | `tasks/Fishing.json` | `MaaPetit_CoastalFishing` | `periodic` | `false` | `CoastalFishing_MaxCatches`, `CoastalFishing_CustomStop`, `CoastalFishing_AutoRecover`, `CoastalFishing_TargetQuality`, `CoastalFishing_AutoEat`, `CoastalFishing_RecordHarvest` |
| `fishing_bazaar_bridge` | `tasks/Fishing.json` | `MaaPetit_BazaarBridgeFishing` | `periodic` | `false` | `BazaarFishing_MaxCatches`, `BazaarFishing_AvoidCompetition`, `BazaarFishing_AutoEat`, `BazaarFishing_RecordHarvest` |
| `auto_cook` | `tasks/Cooking.json` | `MaaPetit_AutoCook` | `periodic` | `false` | `AutoCook_MaxQuality`, `AutoCook_MaxRounds` |
| `shop_bulk_buy` | `tasks/Cooking.json` | `MaaPetit_ShopBulkBuy` | `periodic` | `false` | `ShopBuy_Items`, `ShopBuy_Loops`, `ShopBuy_CustomLoops` |
| `close_game` | `tasks/CloseGame.json` | `MaaPetit_CloseGame` | `game_control` | `false` | `CloseGame_Mode` |
| `coastal_patrol_test` | `tasks/Fishing.json` | `MaaPetit_CoastalPatrolTest` | `developer` (hidden) | `false` | None |
| `inspect_daily_ui` | `tasks/Fishing.json` | `MaaPetit_InspectUI` | `developer` (hidden) | `false` | `Inspect_Tag` |
| `auto_recovery` | `tasks/AutoRecovery.json` | `MaaPetit_AutoRecovery` | `experimental` | `false` | `AutoRecovery_UseStarCode` (off by default) enables `AutoRecovery_StarCode` on Windows; `AutoRecovery_CustomMovement` switch with an ordered list of steps in `AutoRecovery_Movements` |
| `custom_movement` | `tasks/CustomMovement.json` | `MaaPetit_CustomMovement` | `experimental` | `false` | `CustomMovement_Movements` with an ordered list of movement or wait steps |
| `daily_routine` | `tasks/Daily.json` | `MaaPetit_DailyRoutine` | `daily` (dev placeholder) | `false` | `Daily_Modules`, `Daily_T1_Modules`, `Daily_T2_Modules`, `Daily_BuyStarAnchors`, `Daily_CropMarketMinRatio`, `Daily_StarExpressMaxOrders`, `Daily_ReturnHome`, `Daily_SkipCompletedToday`, `Daily_LittleCornerBrowseCount`, `Daily_DeleteReadMail`, `GameKey_Phone`, `GameKey_Map`, `GameKey_Backpack`, `GameKey_Interact` |
| `crop_market_check` | `tasks/Daily.json` | `MaaPetit_CropMarket` | `daily` (dev placeholder) | `false` | `Daily_CropMarketMinRatio`, `GameKey_Map`, `GameKey_Interact` |
| `galactic_bazaar_daily` | `tasks/Daily.json` | `MaaPetit_GalacticBazaar` | `daily` (dev placeholder) | `false` | `GameKey_Map`, `GameKey_Phone` |

## Option Types & Stored Config Representation

Each entry in an `option` map uses one of four schema types (`select` is assumed if `type` is omitted; `ai/mcp_server.py` also accepts `hotkey` objects following the `input` field layout):

| Schema `type` | Schema Fields | Stored Shape in `config/mxu-MaaPetit.json` | `pipeline_override` Mechanism |
| --- | --- | --- | --- |
| `select` | `default_case` (`string`), `cases[]` (`name`, `label`, optional child `option[]`, `pipeline_override`) | `{"type": "select", "caseName": "<case>"}` | Applies the selected case's `pipeline_override` |
| `switch` | `default_case` (`"Yes"` or `"No"`), `cases[]` (`Yes` / `No` with `pipeline_override`) | `{"type": "switch", "value": true \| false}` | UI & MCP store boolean `value` and map `true -> "Yes"`, `false -> "No"` when applying case overrides |
| `checkbox` | `default_case` (`string[]`), `cases[]` (`name`, `label`, `pipeline_override`) | `{"type": "checkbox", "caseNames": ["..."]}` | Merges `pipeline_override` blocks from every checked case in order |
| `input` | `inputs[]` (`name`, `label`, `default`, optional `pipeline_type`, regex `verify`, `pattern_msg`), optional `min_filled`, `min_filled_msg`, `pipeline_override` | `{"type": "input", "values": {"<field>": "<text>"}}` | Interpolates `{field_name}` placeholders inside the option's `pipeline_override` (`pipeline_type: "int"` falls back to `0` when empty; `verify` checks non-empty values when `min_filled > 0`) |

Cases on `select` and `switch` options can declare nested `option: ["ChildOptionKey"]` arrays (for example, `Nav_Mode` case `custom` reveals `Nav_CustomNpc`, and `CoastalFishing_CustomStop` case `Yes` reveals `CoastalFishing_CustomStopLimits`). Resolvers traverse nested `cases[].option` recursively when collecting a task's valid option keys.

## Global, Setting & Resident Assist Options

### Global Settings Panels (`global_option` & `setting`)

| Option Key | File & Setting Panel | Type | Allowed Values / Fields | Default | Target Override Node |
| --- | --- | --- | --- | --- | --- |
| `GameKey_Skip` | `options/GameKeys.json` (`game_keys`) | `select` | `f`, `space`, `mouse_left` | `"f"` | `MaaPetit_Key_Skip` |
| `AssistDialogueChoice` | `options/GameKeys.json` (`game_keys`) | `select` | `first`, `single`, `pause` | `"first"` | `MaaPetit_Assist_DialogueChoice` |
| `AssistDialogueChoiceSkipNpc` | `options/GameKeys.json` (`game_keys`) | `switch` | `Yes`, `No` | `"Yes"` | `MaaPetit_Assist_DialogueChoice` |
| `AssistDialogueChoiceBlacklist` | `options/GameKeys.json` (`game_keys`) | `input` | `keywords` (string) | `""` | `MaaPetit_Assist_DialogueChoice` |
| `FocusLostBehavior` | `options/Runtime.json` (`runtime_behavior`) | `select` | `Pause`, `Return`, `Background` | `"Pause"` | `MaaPetit_FocusLost` |
| `TaskKeepAwake` | `options/Runtime.json` (`runtime_behavior`, Windows only) | `select` | `Off`, `System`, `Display` | `"System"` | — |
| `GameDisplayProfile` | `options/Runtime.json` (`runtime_behavior`) | `select` | `Windowed16x9`, `Fullscreen16x10` | `"Windowed16x9"` | `MaaPetit_DisplayProfile` |
| `MouseMotionSpeed` | `options/Runtime.json` (`runtime_behavior`) | `select` | `Instant`, `Brisk`, `Natural`, `Relaxed` | `"Instant"` | `MaaPetit_MouseMotion` |
| `AssistPickupAllowPick` | `tasks/Exploration.json` (`pickup_assist`) | `switch` | `Yes`, `No` | `"Yes"` | `MaaPetit_Assist_PickupFilter` |
| `AssistPickupAllowHarvest` | `tasks/Exploration.json` (`pickup_assist`) | `switch` | `Yes`, `No` | `"No"` | `MaaPetit_Assist_PickupFilter` |
| `AssistPickupAllowSnowball` | `tasks/Exploration.json` (`pickup_assist`) | `switch` | `Yes`, `No` | `"No"` | `MaaPetit_Assist_PickupFilter` |
| `AssistPickupAllowOpen` | `tasks/Exploration.json` (`pickup_assist`) | `switch` | `Yes`, `No` | `"No"` | `MaaPetit_Assist_PickupFilter` |
| `AssistPickupWhitelist` | `tasks/Exploration.json` (`pickup_assist`) | `input` | `keywords` (string) | `""` | `MaaPetit_Assist_PickupFilter` |
| `AssistPickupBlacklist` | `tasks/Exploration.json` (`pickup_assist`) | `input` | `keywords` (string) | `""` | `MaaPetit_Assist_PickupFilter` |

`options/GameKeys.json` also defines four per-task keybind selectors (`GameKey_Phone` default `"esc"` with `esc|tab|p|f1`; `GameKey_Map` default `"m"` with `m|tab|g`; `GameKey_Backpack` default `"e"` with `e|b|i|tab`; `GameKey_Interact` default `"f"` with `f|e`). Note that `set_game_keys` in `ai/mcp_server.py` only modifies keys present in `global_option` that start with `GameKey` (currently `GameKey_Skip`).

### Resident Assist Switches (`tasks/Exploration.json`)

All 13 Resident Assist items are `switch` options (`Yes` / `No`) overriding their corresponding `MaaPetit_Assist_*` settings carrier node in `resource/pipeline/exploration.json`:

| Option Key | English Label | Default | Target Override Node |
| --- | --- | --- | --- |
| `AssistDialogue` | Auto-Dialogue | `"Yes"` | `MaaPetit_Assist_Dialogue` |
| `AssistPickup` | Auto-Pickup | `"No"` | `MaaPetit_Assist_Pickup` |
| `AssistFishing` | Auto-Reel Fishing | `"No"` | `MaaPetit_Assist_Fishing` |
| `AssistAutoEat` | Auto-Eat Food | `"No"` | `MaaPetit_Assist_AutoEat` |
| `AssistAutoJump` | Auto-Jump | `"No"` | `MaaPetit_Assist_AutoJump` |
| `AssistAutoCatch` | Auto-Clamming | `"No"` | `MaaPetit_Assist_AutoCatch` |
| `AssistAutoBug` | Auto-Bug Catching | `"No"` | `MaaPetit_Assist_AutoBug` |
| `AssistHarvestStats` | Resident Harvest Stats | `"Yes"` | `MaaPetit_Assist_HarvestStats` |
| `AssistRhythm` | Auto-Rhythm Challenge | `"No"` | `MaaPetit_Assist_Rhythm` |
| `AssistCooking` | Cooking Assist | `"No"` | `MaaPetit_Assist_Cooking` |
| `AssistCrafting` | Crafting Assist | `"No"` | `MaaPetit_Assist_Crafting` |
| `AssistFootprints` | Footprints Auto-Claim | `"No"` | `MaaPetit_Assist_Footprints` |
| `AssistEncyclopedia` | Encyclopedia Auto-Claim | `"No"` | `MaaPetit_Assist_Encyclopedia` |

## Task-Specific Options Reference

### Production Tasks

| Option Key | Task(s) | Type | Cases / Input Fields (`verify`) | Default |
| --- | --- | --- | --- | --- |
| `StartGameProgram` | `start_game` | `input` | `path` | `""` |
| `StartGameTimeout` | `start_game` | `input` | `seconds` (`^(?:[3-9][0-9]\|[1-8][0-9]{2}\|900)$`, 30-900 s) | `"900"` |
| `Mail_DeleteRead` | `claim_mail` | `select` | `keep`, `delete` | `"keep"` |
| `Nav_Mode` | `auto_navigate` | `select` | `bazaar`, `aisashani`, `custom` (reveals `Nav_CustomNpc`) | `"bazaar"` |
| `Nav_CustomNpc` | `auto_navigate` | `input` | `npc_name` | `"艾莎莎尼"` |
| `Redeem_UseBuiltin` | `redeem_codes` | `switch` | `Yes`, `No` | `"Yes"` |
| `Redeem_Codes` | `redeem_codes` | `input` | `codes` | `""` |
| `CoastalFishing_MaxCatches` | `fishing_coastal` | `select` | `unlimited`, `20`, `50`, `100` | `"unlimited"` |
| `CoastalFishing_CustomStop` | `fishing_coastal` | `switch` | `Yes` (reveals `CoastalFishing_CustomStopLimits`), `No` | `"No"` |
| `CoastalFishing_CustomStopLimits` | `fishing_coastal` | `input` | `target_catches`, `max_duration_minutes` (`^[1-9][0-9]*$`, `min_filled: 1`) | `""` / `""` |
| `CoastalFishing_AutoRecover` | `fishing_coastal` | `switch` | `Yes` (reveals `CoastalFishing_UseStarCode` -> `CoastalFishing_StarCode`, Windows only), `No` | `"No"` |
| `CoastalFishing_TargetQuality` | `fishing_coastal` | `select` | `all`, `gold_priority`, `gold_only` | `"all"` |
| `CoastalFishing_AutoEat` | `fishing_coastal` | `switch` | `Yes`, `No` | `"Yes"` |
| `CoastalFishing_RecordHarvest` | `fishing_coastal` | `switch` | `Yes`, `No` | `"Yes"` |
| `BazaarFishing_MaxCatches` | `fishing_bazaar_bridge` | `select` | `unlimited`, `20`, `50`, `100` | `"unlimited"` |
| `BazaarFishing_AvoidCompetition` | `fishing_bazaar_bridge` | `switch` | `Yes`, `No` | `"Yes"` |
| `BazaarFishing_AutoEat` | `fishing_bazaar_bridge` | `switch` | `Yes`, `No` | `"Yes"` |
| `BazaarFishing_RecordHarvest` | `fishing_bazaar_bridge` | `switch` | `Yes`, `No` | `"Yes"` |
| `Inspect_Tag` | `inspect_daily_ui` | `input` | `tag` | `"fishing"` |
| `AutoCook_MaxQuality` | `auto_cook` | `select` | `blue`, `purple`, `gold` | `"blue"` |
| `AutoCook_MaxRounds` | `auto_cook` | `select` | `unlimited`, `5`, `10`, `20`, `50` | `"unlimited"` |
| `ShopBuy_Items` | `shop_bulk_buy` | `checkbox` | `meat`, `egg`, `milk` | All 3 checked |
| `ShopBuy_Loops` | `shop_bulk_buy` | `select` | `5`, `10`, `20`, `30`, `50`, `custom` (reveals `ShopBuy_CustomLoops`) | `"10"` |
| `ShopBuy_CustomLoops` | `shop_bulk_buy` | `input` | `custom_loops` (`^[1-9][0-9]{0,2}$`, `pipeline_type: "int"`, 1-999) | `"15"` |
| `CloseGame_Mode` | `close_game` | `select` | `graceful_then_force`, `graceful_only` | `"graceful_then_force"` |

### Development Placeholder Options (`tasks/Daily.json`)

These 10 options belong to the `[daily]` placeholder tasks (`daily_routine`, `crop_market_check`) and remain under development:

| Option Key | Type | Cases | Default |
| --- | --- | --- | --- |
| `Daily_Modules` | `checkbox` | `vip_card`, `activity_center`, `daily_shop`, `little_corner`, `letter_box`, `lemi_footprints` | All 6 checked |
| `Daily_T1_Modules` | `checkbox` | `scarecrow_farm`, `star_express`, `crop_market`, `galactic_bazaar`, `footprint_router` | All 5 checked |
| `Daily_T2_Modules` | `checkbox` | `rebel_stone`, `npc_social`, `luca_tree` | `[]` |
| `Daily_BuyStarAnchors` | `select` | `0`, `1`, `3` | `"0"` |
| `Daily_CropMarketMinRatio` | `select` | `0`, `150`, `200` | `"0"` |
| `Daily_StarExpressMaxOrders` | `select` | `1`, `2`, `3` | `"3"` |
| `Daily_ReturnHome` | `switch` | `Yes`, `No` | `"Yes"` |
| `Daily_SkipCompletedToday` | `switch` | `Yes`, `No` | `"No"` |
| `Daily_LittleCornerBrowseCount` | `select` | `3`, `5`, `8` | `"5"` |
| `Daily_DeleteReadMail` | `switch` | `Yes`, `No` | `"No"` |
