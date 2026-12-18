# Architecture

MaaPetit runs as a single desktop process (`MaaPetit.exe`, built from the Tauri 2 Rust binary `mxu.exe`) paired with an isolated Python 3.12.10 Agent child process managed through MaaFramework IPC.

## Four-Layer System Diagram

```text
+-------------------------------------------------------------------------+
|  Desktop UI (React 19 + TypeScript + Zustand)  &  Remote Browser SPA    |
|  - Task queue, 8 accent themes, fishing stats, offline workbenches      |
+------------------------+------------------------------+-----------------+
                         | Tauri IPC                    | HTTP / WS (:12701)
                         v                              v
+-------------------------------------------------------------------------+
|  Tauri 2 Rust Host (client/src-tauri, binary: mxu)                      |
|  - commands/* (Tauri IPC)      - Axum Web Server + /ws broadcast        |
|  - WH_MOUSE_LL mouse_guard     - HDR WGC FP16 + D3D11 CS Tonemap Proxy  |
|  - Incremental updater & multi-mirror speed switcher  - Sentry (no PII) |
+------------------------------------+------------------------------------+
                                     | C FFI + ControllerBound RAII
                                     v
+-------------------------------------------------------------------------+
|  MaaFramework 5.14.2 (maafw/*.dll)                                      |
|  - Win32Controller (FramePool + Seize) or CustomController (HDR BGR)    |
|  - Resource bundle (pipeline/*.json + PP-OCRv6 small) at 720p short side|
+------------------------------------+------------------------------------+
                                     | AgentServer Unix/Win32 socket IPC
                                     v
+-------------------------------------------------------------------------+
|  Python 3.12.10 Agent (python -m maapetit.agent)                         |
|  - registration.py (@agent_action / @agent_recognition + FailureEvidence|
|  - task_control.py (ForegroundSession) & mouse_guard.py (SHM client)    |
|  - ort_ctypes.py v2 -> maafw/onnxruntime_maa.dll (fish_det, coastal_seg)|
|  - navigation/ (6 modules), fishing/cooking/daily/resident-assist loops |
+-------------------------------------------------------------------------+

External setup sidecar (src/maapetit/mcp.py):
  AI Client  <-- stdio JSON-RPC 2.0 -->  python -m maapetit.mcp
  Read-only by default. Writes require --allow-write and the app closed.
```

## Frontend & Offline Workbenches (`client/src/`)

The frontend uses React 19, Vite, and Zustand stores, sharing the same bundle between the Tauri window (WebView2 on Windows, WebKitGTK on Linux) and the embedded Axum web server:

- **Queue & configuration UI**: parses `interface.json` and its imported JSON fragments at runtime, compiling user selections into `pipeline_override` payloads persisted in `config/mxu-MaaPetit.json`.
- **Theme engine**: supports dark and light modes with 8 accent presets (`quece` default, `petit`, `starlight`, `sakura`, `terracotta`, `violet`, `twilight`, `crimson`) under `client/src/themes/presets/accents/`.
- **Offline planning workbenches**: pure client-side calculators requiring no game connection:
  - `client/src/utils/cropPlantingData.ts`: 17 crops, 68 radiant crop kings, 153 fruit entries, 6 mutation color tags, 5-tier `RADIANT_PITY_TABLE`, and 12 planting progression levels (`PLANTING_LEVELS`).
  - `client/src/utils/flowerHybrid.ts` defines 14 flower families and scores layouts. `flowerSolver.ts` selects layouts in a Web Worker, with a synchronous quick search as a fallback. Simulations allow up to 999 plants per color or in total for automatic splits.
  - `client/src/utils/cuisineRecipes.ts`: all 165 recipes (`simple`: 44, `signature`: 43, `banquet`: 32, `free`: 9, `secret`: 25, `miracle`: 8, `mysterious`: 4) across 4 cookware types and 8 buff categories.

  - The creature, neighbor and starsea views (`CreatureWorkbenchModal.tsx`, `NeighborWorkbenchModal.tsx`, `StarseaWorkbenchModal.tsx`) also live in `client/src/components/`.
- **Mobile layout**: `hooks/useIsMobile.ts` tracks viewport changes below the 768 px breakpoint. The navigation column never disappears: crossing the 1023 px breakpoint automatically collapses it to a 56 px icon rail (icons plus hairline group dividers) or expands it again, and the expanded state always reflows the main column inline instead of using an overlay. Manual toggles override the current state until the next breakpoint crossing. Collapsing and expanding share one transition selected by `data-nav-collapsed` on the `mp-nav-shell` wrapper (`.mp-nav-rail` / `.mp-nav-fade` / `.mp-nav-fade-collapsed` in `maapetit.css`): the rail width and the status-bar seam block interpolate at the same speed while expanded labels fade out before the rail markers fade in, and the reverse happens on expansion. The app's interface-motion switch and the system reduced-motion preference turn the whole transition into an instant switch. Narrow-screen sheets keep using `MobileSheet.tsx` in `components/shell/`.

## Tauri 2 Rust Host (`client/src-tauri/`)

`client/src-tauri/` is a 3-crate Cargo workspace: the desktop shell `mxu` (`src/`, renamed to `MaaPetit.exe`), shared core library `crates/maapetit-core/`, and headless daemon `crates/maapetit-daemon/`. Key modules include:

- **`crates/maapetit-core/src/commands/`**: Core command handlers covering MaaFramework lifecycle (`maa_core.rs`, `maa_agent.rs`), fishing harvest aggregation (`fishing_stats.rs`), update mirror probing and delta patching (`update.rs`, `update_mirrors.rs`), diagnostic bundles (`task_diagnostics.rs`, `diagnostic_upload.rs`), and telemetry (`telemetry.rs`). Shell-only tray/window/overlay commands live in `src/commands/`.
- **Host services**: `commands/aggregator.rs` shares a process-local cache between IPC and HTTP. `user_routes.rs` manages route files that the Agent validates again. `debug_overlay.rs` manages the debug HUD and local UDP receiver, while `storage_cleanup.rs` enforces age and size limits on caches and logs.
- **`crates/maapetit-core/src/single_instance.rs`**: folder-scoped single-instance lock. The scope is a SHA-256 hash over the normalized data directory and current user identity; on Windows a named pipe (`FILE_FLAG_FIRST_PIPE_INSTANCE` + current-user SID DACL + Medium integrity label) serves as both the mutex and the wake channel, so an unelevated double-click wakes and focuses the elevated instance without another UAC prompt; on Unix it combines `flock`, a per-user runtime-directory Unix socket, and a `poll` self-pipe for shutdown. The probe runs before UAC self-elevation and WebView2 detection, and in-app restarts hand the lock over through `--replace-pid` / `MAAPETIT_REPLACE_PID`.
- **`crates/maapetit-core/src/mouse_guard.rs`**: hosts a low-level Windows mouse hook (`WH_MOUSE_LL`) controlled over named shared memory (`"MPMG"`, magic `0x4D50_4D47`) so background synthetic clicks are never deflected by physical mouse movement.
- **`src/webview2/`**: detects missing Microsoft Edge WebView2 runtimes on clean Windows installations (`detection.rs`, `dialog.rs`, `install.rs`) and guides bootstrap installation.

### HDR WGC FP16 + GPU Tone Mapping (`crates/maapetit-core/src/hdr/`)

Standard 8-bit window capture blows out highlights and shifts UI template colors when Windows HDR is active. `crates/maapetit-core/src/hdr/` solves this inside Rust without external build tools:

| File | Role |
| --- | --- |
| `mod.rs` | Cross-platform `HdrCaptureMode` (`auto` / `force` / `off`), `HdrRuntimeConfig` atomics, brightness range (`50..=150%`, default `100%`), `TONEMAP_KNEE = 0.6`, and offline unit-test math |
| `display.rs` | Queries Windows `DisplayConfig` to detect true HDR output on the game window's monitor (excluding Windows 11 Auto Color Management) and reads the SDR white level (fallback `DEFAULT_SDR_WHITE_NITS = 203.0`, clamped `80..=1000` nit) |
| `wgc_capture.rs` | Captures `R16G16B16A16_FLOAT` (scRGB FP16, `FP16_MAX = 65504.0`) frames via Windows Graphics Capture, crops client bounds within `CROP_ROUNDING_TOLERANCE_PX = 2`, and dispatches GPU tone mapping |
| `shader.rs` & `hdr_tonemap.hlsl` | Dynamically loads Windows' built-in `d3dcompiler_47.dll` at runtime via `libloading` to compile the embedded `hdr_tonemap.hlsl` (`cs_5_0`) D3D11 Compute Shader. Adds **zero new Cargo crates** (`Cargo.lock` unchanged) and requires **no `fxc.exe`** on build hosts |
| `controller_proxy.rs` | Wraps the native `Win32Controller` using `MaaCustomControllerCreate`, writing tone-mapped 8-bit BGR pixels directly into MaaFramework's frame buffer with **zero PNG encode/decode round-trip** while delegating mouse/keyboard `Seize` input to the inner Win32 handle |
| `ffi.rs` | Raw C ABI declarations for MaaFramework custom controller callbacks and buffer setters |
| `managed.rs` | `ManagedController`, `BoundTasker`, and `BoundAgentClient` (`ControllerBound` RAII wrappers) enforcing strict teardown order so native callbacks never outlive the proxy |

`hdrCaptureMode` (`auto` by default, `force`, or `off`) is desktop-only (`isTauri()`); switching between `off` and `auto`/`force` requires reconnecting, whereas `hdrBrightness` (`50%` to `150%`, step `5%`) updates an atomic multiplier live without reconnecting. On the Python side, `coastal_samples.py`, `telemetry.py`, and `fishing_vision.py` recognize `custom+hwnd` controller metadata and exempt Windows Graphics Capture border pixels properly.

### Axum Web Server (`crates/maapetit-web`)

- **Port and binding** — The default is `127.0.0.1:12701`. The desktop can try the next port when busy and binds `0.0.0.0` only after the user confirms `allowLanHttp` and restarts. The daemon requires an available port and a separate `--allow-lan` flag for LAN access. Both serve unencrypted HTTP.
- **Endpoints** under `/api` include `/ws` (WebSocket state, log, and frame stream), `/interface`, `/account-state`, `/fishing-stats`, `/logs`, `/heartbeat`, `/maa/state`, `/maa/devices`, `/maa/windows`, and `/maa/instances/:id/*` for instance queue control and live screenshots from phones or LAN browsers.

## Python 3.12 Agent Core (`maapetit.agent`)

`main.py` (invoked via `python -m maapetit.agent <socket_id>`) resolves the app root via `maapetit.paths.app_root()`, sets `MAAFW_BINARY_PATH` to `<root>/maafw` when present, imports modules from `action/` and `recognition/` to register actions and recognizers, and connects `AgentServer` to the `<socket_id>` passed by MaaFramework.

### Execution Guards & Cooperative Control

- **`registration.py`**: `@agent_action(name, stop_on_failure=...)` and `@agent_recognition(name)` wrap every callback in `action_profile`, `message_scope`, `telemetry_scope`, and `task_session`. Unhandled Python exceptions are caught, logged with `FailureEvidence` snapshots, reported to the UI via `MaaPetit_Daily_Message`, and converted to `False` so `ctypes` boolean callbacks never return undefined values. `local_registration(resource)` rebinds fresh handler instances with completion `Event` guards when the startup coordinator runs a local MaaFramework session.
- **`task_control.py`**: `ForegroundSession` implements cooperative foreground monitoring based on `MaaPetit_FocusLost` (`pause`, `return`, or `background`), caches a single `context.tasker.controller` proxy per root scope, subtracts `paused_seconds` from active deadlines, and runs `validate_frame()` against `GameDisplayProfile` (`Windowed16x9` or `Fullscreen16x10`) before permitting clicks. Pause transitions are lock-protected, and `active_seconds()` exposes a non-blocking active-time snapshot (monotonic time minus settled and in-flight pauses) for the standalone Spot/Coastal/Bazaar fishing-stat `duration_secs` (the resident assist keeps the plain monotonic clock), safe for nested callbacks and cross-thread use.
- **`mouse_guard.py`**: pairs with Rust's `WH_MOUSE_LL` hook during `background` cursor borrows (`450 ms` renewable lease). It waits until physical mouse buttons and cursor motion are idle, blocks physical hand motion from shifting the target click, accumulates physical `(accum_dx, accum_dy)` deltas in shared memory, and restores the cursor to `saved + delta` (clamped to the virtual desktop).

### Zero-Wheel ONNX Inference (`ort_ctypes.py` v2)

Rather than shipping a separate `onnxruntime` Python wheel, `ort_ctypes.py` binds directly to the C API (`OrtGetApiBase`, API versions `17`, `14`, `10`) of `onnxruntime_maa.dll` already bundled inside MaaFramework:

- `find_onnxruntime_dll()` probes `MAAFW_BINARY_PATH`, `<repo>/maafw/`, `<cwd>/maafw/`, `<python>/../maafw/`, and `importlib.util.find_spec("maa")` `bin/onnxruntime_maa.dll`.
- Every `OrtSessionOptions`, `OrtSession`, `OrtValue`, `OrtTensorTypeAndShapeInfo`, allocator string, and `OrtStatus` pointer is deterministically freed on both normal and error paths.
- Callers (`coastal_ai.py`, `fishing_vision.py`) guard session access under lock (`net is None` check before inference) and fall back cleanly to OpenCV `cv2.dnn` if the DLL is unavailable.

### Navigation & Vision Subsystems

- **`navigation/` (6 modules)**:
  - `models.py`: shared coordinates, result structs, and `NavigationError` / `GameWindowClosed` exceptions.
  - `controller.py`: keyboard/camera movement primitives integrated with `ForegroundSession`.
  - `beacon_nav.py`: 3D HUD tracking-beacon visual servoing.
  - `map_return.py`: opens the `M` map for multi-ring 2D position matching, computes 360-degree sea bearings to walk back to the coast when starting inland or drifting off course, clears temporary tracking pins, and emits an immediate in-place message if started inside town or beside freshwater.
  - `smooth_turn.py`: S-curve 180-degree camera turnaround servo written in pure Python (`ctypes` / math only, zero `cv2` or `numpy` dependency) for rock/dead-end reversals during coastal patrol.
  - `water_edge.py`: pond shoreline Pure Pursuit planner. Builds an on-bank walking ribbon offset 50 px from the segmented water mask and runs a quarter-resolution geodesic BFS to emit a bank-hugging `LineContour2DPlan`; locks clockwise or counter-clockwise patrol direction, with the task layer falling back to white-line planning on shoreline gaps.
- **Fishing, Radiant Catches & Safe Auto-Eat**:
  - `fish_rarity.py` and `fishing_vision.py`: combine `fish_det.onnx` shadow detection with `recognize_catch_info()`, matching dialogue bubbles against `ALL_KNOWN_FISH_NAMES` (the union of `ACTIVE_FISH_NAMES` and `EXTRA_FISH_NAMES`) to record first-time catches and radiant individuals (`fishing_stats.py` + `FishingReportPanel.tsx`).
  - `food_vision.py`: verifies an unobstructed main HUD before pressing `Z` to consume stamina food so popups or transitions do not swallow keystrokes.

### Orchard map and route planner

- `navigation/orchard_view.py` uses `GameViewport` on a normalized 1280×720 capture. Near the edges or with unusually sized labels, it uses `navigation/map_player_locator.py` to confirm the orange arrow for that label. White off-screen arrows only indicate a pan direction. The task layer coordinates map controls and recovery with `navigation/map_return.py`.
- `Atlas` in `orchard_map.py` hides the UID and nameplates before stitching. Registration excludes fixed controls and mask boundaries. If the first frame fails to match, edge selections narrow the search. Matching views must agree on the measured position. The selection code includes a version digest of both images, crown coordinates and exclusions. Unknown terrain, water and exclusions remain impassable.
- Manual tree selection and exclusions target irregular, single-level groves. Regular rows keep the existing blind and line-guided routes. The offline picker displays the map, selections and an optional legend from its caller. The caller owns task instructions and result semantics. Some plants do not appear on the map, so candidate counts cannot measure coverage.
- `Route.approach` in `orchard_navigation.py` plans each leg using measured positions. Filtering the next goals preserves the full set of trunks and their spacing for avoidance and positioning. A return visit generates no facing input and preserves the outstanding targets. The planner has no window or input access and cannot infer elevation or maturity from the map.
- `OrchardLocator.position` in `navigation/orchard_view.py` holds the reference image, atlas and edge hints for live positioning. Offline selections own the selection code and map data. `orchard.py` handles reference coordinates, registration and motion estimates.
- `action/tree_chopping_controls.py` shares input release, walking and food checks across routes. Map selection runs inside `continuous_foreground()` so nested input stops on focus loss. The task supplies the verified account and game-day clock to the ledger. Reservations, wood receipts and pickup checks have independent lifetimes.

### DirectML and Humanized Mouse Motion

- **DirectML**: Inference defaults to CPU. With `MaaPetit_DirectMLAcceleration` enabled, `ort_ctypes.py` tries DirectML devices in turn and falls back to a CPU session if none works or the first inference fails.
- **Humanized mouse motion**: `MouseMotionSpeed` in `options/Runtime.json` sets `MaaPetit_MouseMotion` for `navigation/controller.py`. The default `instant` sends one movement; `brisk`, `natural` and `relaxed` vary step counts and timing. Frame-by-frame control loops can use `relative_camera(..., humanize=False)` to avoid adding latency to their own corrections.

### Typed State Machines, Network Recovery and Quotas

- `_SafeEatSession` in `food_vision.py` holds the state of one safe-eating attempt. For disconnects, distinguish the typed outcomes in `network_recovery.py` (OK, recovered, stopped, handback or fatal) rather than testing truthiness. Reconnection has retry and wait limits and cannot proceed through manual login or CAPTCHA.
- `DailyQuotaStore` in `daily_quota.py` tracks `QuotaState` by day and app version. Atomic JSON writes prevent partial files, but the lock only coordinates threads within one process.

### Redeem Codes

`RedeemCodesPanel.tsx` and `redeemCodesStore.ts` manage the UI. Rust's `commands/redeem_codes.rs` and the Agent's `redeem_codes.py` handle the online catalog, cache and UID-scoped redemption records. When changing `action/claim_tasks.py`, keep account keys aligned across both implementations (`CN:<uid>` or `default`).

## Telemetry & Privacy Boundaries

Telemetry endpoints are declared in `interface.json` (`telemetry.sentry`), subject to five strict code-level boundaries:

1. **Blocked in dev/debug builds**: `telemetryService.ts` (`isTelemetryBlockedByBuild()`) disables reporting whenever `import.meta.env.DEV` is true or the build is non-production.
2. **No default PII**: Rust initializes Sentry (`commands/telemetry.rs`) with `send_default_pii(false)` and identifies installations solely by a one-way hashed anonymous `MACHINE_ID`.
3. **Three user opt-out switches**: users can independently toggle `helpImproveSoftware` (error & crash diagnostics, failure logs, and UID-masked failure bundles), `helpImproveUsageTelemetry` (PII-free usage & performance JSON stats, at most 24 events/day per device), and `helpImproveCoastalSamples` (UID-masked visual scene sampling for fishing and white-line route tasks, at most 8 frames/day per device, prioritizing failure and dark-lighting scenes).
4. **Free-text redaction**: `summarizeInputValue()` in `telemetryService.ts` collapses every free-text input (`StartGameProgram`, `Redeem_Codes`, `Nav_CustomNpc`, pickup/dialogue keywords, webhook URLs) to `'filled'` or `'empty'`, never transmitting raw strings or local paths.
5. **Mandatory UID masking on images**: `coastal_samples.py` passes fishing and white-line route frames through `diagnostics.diagnostic_image(frame, full_frame=True)` to black out the bottom-right player UID rectangle before JPEG encoding and upload.
