# Pipeline & Model Spec

MaaFramework loads everything under `resource/` as a single resource bundle (`default`). Unlike purely declarative MAA projects where every click is chained in JSON, MaaPetit uses compact JSON entry nodes to receive `pipeline_override` parameters and delegates 3D movement, vision loops, and cooperative pause guards to Python custom actions.

## `resource/` Directory Layout

```text
resource/
├── icon.png                     # Application & tray icon
├── i18n/
│   ├── zh_cn.json               # Simplified/Traditional Chinese UI dictionary
│   ├── en_us.json               # English (and fallback JA/KO) UI dictionary
│   └── vi_vn.json               # Vietnamese UI dictionary (community-maintained)
├── image/                       # Cropped 720p UI templates (such as bite_icon.png)
├── model/
│   ├── coastal/
│   │   ├── coastal_seg.onnx     # Coastline / water segmentation model
│   │   └── reticle_cls.onnx     # Fishing cast-reticle classifier
│   ├── fish/
│   │   └── fish_det.onnx        # Fish shadow & golden-rim detector
│   └── ocr/
│       ├── det.onnx             # PP-OCRv6 small text detection
│       ├── rec.onnx             # PP-OCRv6 small text recognition
│       └── keys.txt             # Character dictionary
└── pipeline/
    ├── common.json              # 24 nodes: task entries, main-screen OCR, message sink
    ├── exploration.json         # 14 nodes: Resident Assist entry + 13 carrier nodes
    ├── game_keys.json           # 7 nodes: configurable keybind dispatchers
    ├── runtime_options.json     # 3 nodes: FocusLost, DisplayProfile & MouseMotion carriers
    └── start_game.json          # 14 nodes: launcher & login OCR state machine
```

## Coordinate System (`720p` Short Side)

`petit_windows` sets `"display_short_side": 720` in `interface.json`. All `roi` rectangles (`[x, y, width, height]`) and template crops inside `resource/pipeline/*.json` and `resource/image/` use `1280x720` coordinates assuming a `16:9` viewport.

When `GameDisplayProfile` is switched to `Fullscreen16x10` (`MaaPetit_DisplayProfile`), `agent/game_view.py` validates the `16:10` aspect ratio and maps UI anchor coordinates inside Python vision modules before clicking. Incompatible aspect ratios trigger `GameFrameSizeError` in `ForegroundSession.validate_frame()` before any recovery click can fire.

## Pipeline JSON Files & Node Patterns

MaaFramework merges all five `resource/pipeline/*.json` files (62 nodes total) into one flat namespace prefixed with `MaaPetit_`:

### 1. Custom Action Entry Nodes (`common.json`, `exploration.json`, `start_game.json`)

Each user-facing task points its `entry` at a `DirectHit` node that invokes a Python `@agent_action` handler with default `custom_action_param` values and an outer `timeout` in milliseconds:

```json
{
  "MaaPetit_CoastalFishing": {
    "recognition": "DirectHit",
    "action": "Custom",
    "custom_action": "maapetit.coastal_fishing",
    "custom_action_param": {
      "max_catches": 0,
      "bite_timeout": 18.0,
      "reel_timeout": 45.0,
      "auto_eat": true,
      "target_quality": "all",
      "record_harvest": true,
      "coast_offset_px": 140
    },
    "timeout": 7200000
  }
}
```

When a user changes an option in the UI, the option's `pipeline_override` overwrites specific keys inside `custom_action_param`. Inside Python, handlers read the merged dictionary with `client_config.parse_custom_param(argv.custom_action_param)`.

### 2. Settings Carrier Nodes (`runtime_options.json`, `exploration.json`)

Global options that affect every task (such as `FocusLostBehavior`, `GameDisplayProfile`, `MouseMotionSpeed`, and the 11 Resident Assist toggles) target carrier nodes bound to `"custom_action": "maapetit.feature_settings"`:

- `runtime_options.json`: `MaaPetit_FocusLost` (`mode: "pause"`), `MaaPetit_DisplayProfile` (`profile: "Windowed16x9"`), `MaaPetit_MouseMotion` (`speed: "instant"`).
- `exploration.json`: `MaaPetit_Assist_Dialogue`, `MaaPetit_Assist_DialogueChoice`, `MaaPetit_Assist_Pickup`, `MaaPetit_Assist_PickupFilter`, `MaaPetit_Assist_Fishing`, `MaaPetit_Assist_AutoEat`, `MaaPetit_Assist_AutoJump`, `MaaPetit_Assist_AutoSprint`, `MaaPetit_Assist_AutoCatch`, `MaaPetit_Assist_AutoBug`, `MaaPetit_Assist_Rhythm`, `MaaPetit_Assist_Cooking`, `MaaPetit_Assist_Crafting`, `MaaPetit_Assist_Footprints`, `MaaPetit_Assist_Encyclopedia`.

These carrier nodes return `RunResult(success=True)` if executed directly; their primary role is holding overridden `custom_action_param` JSON so any active Python session can query `client_config.node_action_params(context, "MaaPetit_FocusLost")` via `context.get_node_data()`.

### 3. Configurable Keybind Nodes (`game_keys.json`)

`game_keys.json` defines seven key nodes (`MaaPetit_Key_Phone`, `MaaPetit_Key_Map`, `MaaPetit_Key_Backpack`, `MaaPetit_Key_Menu`, `MaaPetit_Key_Interact`, `MaaPetit_Key_Jump`, `MaaPetit_Key_Skip`), all wired to `PressConfiguredKeyAction` with `{ "action": "<slot>", "key": "<default>" }`. Python helpers read or invoke these nodes so user keybind overrides apply consistently across menus and exploration.

### 4. Declarative OCR & Combinator Nodes (`common.json`, `start_game.json`)

- `common.json` provides reusable OCR probes (`MaaPetit_Daily_OCR`, `MaaPetit_MainDetected`, `MaaPetit_RewardLayer`), an Escape helper (`MaaPetit_ReturnMain`, virtual key `27`), a template recognition prototype (`MaaPetit_UITemplate`), and `MaaPetit_Daily_Message` (`LogMessageAction`), which Python tasks call via `context.run_task("MaaPetit_Daily_Message", ...)` to push live `Node.Action.Starting` status lines to the client UI.
- `start_game.json` uses MaaFramework v5 `And` (`all_of`, `box_index`) and `Or` (`any_of`) recognition combinators (`MaaPetit_StartGame_UpdateDialog`, `MaaPetit_StartGame_UpdateConfirm`, `MaaPetit_StartGame_UpdateNext`, `MaaPetit_StartGame_RestartConfirm`) to detect in-game resource update prompts, click confirm buttons, and wait for login or main-screen arrival.

## Registered Custom Actions & Recognitions

All Python extensions register through decorators in `agent/registration.py` (`@agent_action` and `@agent_recognition`) when `agent/main.py` imports the 12 modules under `agent/action/` and 1 module under `agent/recognition/`.

The codebase registers **18 `maapetit.*` namespaced custom actions**, **4 PascalCase utility/placeholder custom actions** (22 `@agent_action` handlers total), and **1 custom recognition** (`maapetit.ui_template`).

### Custom Actions (`@agent_action`)

| Registration Name | Python Class | Source File | Flags / Telemetry | Responsibility |
| --- | --- | --- | --- | --- |
| `maapetit.start_game` | `StartGameAction` | `agent/action/start_game.py` | `stop_on_failure=True` | Launches official launcher/game, handles patches and login, aborts queue on failure |
| `maapetit.close_game` | `CloseGameAction` | `agent/action/close_game.py` | Standard | Closes game window gracefully, with optional timeout force-kill |
| `maapetit.claim_mail` | `ClaimMailAction` | `agent/action/claim_tasks.py` | Standard | Opens Mailbox, claims attachments, optionally deletes read mail |
| `maapetit.claim_events` | `ClaimEventsAction` | `agent/action/claim_tasks.py` | Standard | Claims Event Center check-ins and available event tabs |
| `maapetit.claim_footprints` | `ClaimFootprintsAction` | `agent/action/claim_tasks.py` | Standard | Claims Loomi Footprints daily tasks and milestone rewards |
| `maapetit.claim_encyclopedia` | `ClaimEncyclopediaAction` | `agent/action/claim_tasks.py` | Standard | Claims new discovery rewards across Encyclopedia categories |
| `maapetit.claim_bazaar_daily` | `ClaimBazaarDailyAction` | `agent/action/claim_tasks.py` | Standard | Travels to Galactic Bazaar and completes daily social claims |
| `maapetit.auto_navigate` | `AutoNavigateAction` | `agent/action/claim_tasks.py` | Standard | 3D navigation to Galactic Bazaar (via Elsasani), Elsasani, or custom Neighbor |
| `maapetit.redeem_codes` | `RedeemCodesAction` | `agent/action/claim_tasks.py` | Standard | Redeems built-in launch codes and user-supplied gift codes |
| `maapetit.coastal_fishing` | `CoastalFishingAction` | `agent/action/coastal_fishing.py` | Standard | Coastal patrol sprint, coastline segmentation, smooth 180-deg turn, `M`-map return to sea, and fishing (supports `patrol_only: true` via `MaaPetit_CoastalPatrolTest`) |
| `maapetit.bazaar_bridge_fishing` | `BazaarBridgeFishingAction` | `agent/action/bazaar_bridge_fishing.py` | Standard | Galactic Bazaar H-bridge patrol fishing with player-competition avoidance |
| `maapetit.auto_cook` | `AutoCookAction` | `agent/action/cooking.py` | Standard | Continuous stovetop cooking with configurable ingredient quality range (`blue`/`purple`/`gold`) and confirmation modal handling |
| `maapetit.exploration` | `ExplorationAction` | `agent/action/exploration.py` | Standard | Resident Assist background loop driving all 11 exploration helpers |
| `maapetit.feature_settings` | `FeatureSettingsAction` | `agent/action/daily_config.py` | Telemetry-silent | No-op carrier action storing `pipeline_override` settings on `MaaPetit_FocusLost`, `MaaPetit_DisplayProfile`, `MaaPetit_MouseMotion`, and `MaaPetit_Assist_*` |
| `maapetit.daily_module` | `DailyModuleAction` | `agent/action/daily_tasks.py` | Standard | Dispatches single `[daily]` placeholder modules (`crop_market`, `galactic_bazaar`) |
| `maapetit.shop_item_scan` | `ShopItemScanAction` | `agent/action/shop_item_scan.py` | Standard | Runs the Glenn Shop item-scan key pipeline, including title/item OCR and aggregator publishing |
| `maapetit.game_key` | `GameKeyAction` | `agent/action/game_key.py` | Telemetry-silent | Resolves and sends configured logical game key actions |
| `PressConfiguredKeyAction` | `PressConfiguredKeyAction` | `agent/action/game_key.py` | Telemetry-silent | Sends the key configured on `MaaPetit_Key_*` nodes in `game_keys.json` |
| `LogMessageAction` | `LogMessageAction` | `agent/action/daily_config.py` | Telemetry-silent | Writes `message` to `message_log` via `MaaPetit_Daily_Message` |
| `DailyRoutineAction` | `DailyRoutineAction` | `agent/action/daily_tasks.py` | `stop_on_failure=True` | Orchestrator for the `[daily]` development placeholder (`MaaPetit_DailyRoutine`) |
| `InspectUIAction` | `InspectUIAction` | `agent/action/daily_tasks.py` | Telemetry-silent | Captures tagged UI frames and OCR dumps for `inspect_daily_ui` (`developer` group) |

> [!NOTE]
> `agent/registration.py` also lists `"maapetit.daily_config"` in `_TELEMETRY_SILENT_ACTIONS` alongside `LogMessageAction`, `InspectUIAction`, `PressConfiguredKeyAction`, `maapetit.feature_settings`, and `maapetit.game_key` as reserved silent names. `maapetit.shop_item_scan` is a user-facing task and is not telemetry-silent.

### Custom Recognition (`maapetit.ui_template`)

`UITemplateRecognition` (`agent/recognition/ui_template.py`) performs brightness-thresholded or HSV color-filtered template matching via `cv2.matchTemplate(..., cv2.TM_CCORR_NORMED)` against assets inside `resource/image/`.

| Parameter | Type | Default | Constraints & Behavior |
| --- | --- | --- | --- |
| `roi` | `[int, int, int, int]` | Full frame | `[x, y, width, height]`; must stay within frame bounds |
| `template` | `string \| string[]` | Required | Relative path(s) inside `resource/image/` (path traversal outside `resource/image/` is rejected) |
| `threshold` | `float \| float[]` | `0.8` | Match threshold in `[0, 1]`; scalar expands to match `template` list length |
| `gray_limit` | `[int, int]` | `[210, 255]` | Binary grayscale threshold `[low, high]` (`0 <= low < high <= 255`) used when `color` is omitted |
| `color` | `[[int,int,int], [int,int,int]]` | `null` | Optional HSV bounds `[[h_low, s_low, v_low], [h_high, s_high, v_high]]` within `(180, 255, 255)` |
| `mask` | `boolean` | `false` | Uses the template PNG alpha channel as a `matchTemplate` mask |

On match, `analyze()` returns `CustomRecognition.AnalyzeResult(box=[x, y, w, h], detail={"score": ..., "template": ..., "method": 3, ...})`.

## ONNX Model Manifest & Lock Verification

`resource/model/` contains seven files across four subdirectories (all six ONNX models use Opset >= 13 and FP16-B weight storage produced by `scripts/optimize_onnx_models.py`, keeping FP32 compute and I/O):

| Path | Size (Bytes) | Runtime Engine | Role |
| --- | --- | --- | --- |
| `resource/model/ocr/det.onnx` | `5,000,578` | MaaFramework ONNX Runtime | PP-OCRv6 small text box detection |
| `resource/model/ocr/rec.onnx` | `10,627,354` | MaaFramework ONNX Runtime | PP-OCRv6 small text line recognition |
| `resource/model/ocr/keys.txt` | `93,655` | MaaFramework ONNX Runtime | PP-OCRv6 character vocabulary |
| `resource/model/fish/fish_det.onnx` | `6,390,551` | `agent/ort_ctypes.py` (`cv2.dnn` fallback) | Fish shadow bounding-box and golden-rim detection |
| `resource/model/coastal/coastal_seg.onnx` | `3,869,965` | `agent/ort_ctypes.py` (`cv2.dnn` fallback) | Walkable shoreline vs water segmentation for coastal patrol |
| `resource/model/coastal/reticle_cls.onnx` | `114,742` | `agent/coastal_ai.py` (`ort_ctypes` / `cv2.dnn`) | Cast landing reticle classification |
| `resource/model/inland/inland_seg.onnx` | `3,829,480` | `agent/inland_ai.py` (`ort_ctypes` / `cv2.dnn`) | Four-class inland water, white-line route, and tilled-soil segmentation |

### `build/resource-models.lock.json`

The three PP-OCRv6 small files from `MaaXYZ/MaaCommonAssets` (`OCR/ppocr_v6/small`, revision `dabcd4681ac990dc4361de26416d986abd80e4aa`, MIT / Apache-2.0; both `.onnx` files converted to FP16-B via `scripts/optimize_onnx_models.py`) are pinned by exact byte size and SHA-256 in `build/resource-models.lock.json`:

- `resource/model/ocr/det.onnx`: `d5608df1f49e7bce2373266127c0171cfb55bcd97d2937ef46db17eeabf5c2f6`
- `resource/model/ocr/keys.txt`: `769e7fa79bb297b5f18d8dbd149e364a45bc61f2b3f574e5ea836f0b261c23a6`
- `resource/model/ocr/rec.onnx`: `3095a0b67a50723faaa977eda5694e1c560fa472d3f4972787dff6943986fdd9`

`python scripts/release.py check` verifies both `st_size` and `sha256` of every entry in `build/resource-models.lock.json` before allowing a build or CI pass. Updating any OCR asset requires updating `build/resource-models.lock.json` and license notices in `THIRD_PARTY_NOTICES.md` in the same commit.
