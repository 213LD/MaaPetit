# Custom Agent Guide

MaaPetit executes game automation inside the embedded Python 3.12.10 process (`maapetit.agent`). Declarative files (`tasks/*.json`, `options/*.json`, `resource/pipeline/*.json`, and `resource/i18n/*.json`) expose parameters to the UI, while Python `@agent_action` and `@agent_recognition` classes handle 3D navigation, vision loops, and input safety.

## Step-by-Step: Adding a New Task

### 1. Implement an `@agent_action` Handler

Create a module under `action/` (or add a handler class to an existing domain module). Always decorate with `@agent_action` from `maapetit.agent.registration`, not raw `AgentServer.custom_action`, so your handler inherits profiling, UI status scoping, telemetry summaries, failure snapshot capture, and C-callback exception containment:

```python
from __future__ import annotations

from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import TaskStopped


@agent_action("maapetit.my_feature")
class MyFeatureAction(CustomAction):
    def run(self, context, argv):
        runtime = Runtime(context)
        params = parse_custom_param(argv.custom_action_param)
        max_rounds = int(params.get("max_rounds", 5))

        runtime.log(f"Starting my_feature (max_rounds={max_rounds})")
        for idx in range(max_rounds):
            if runtime.stopped:
                raise TaskStopped("Task stopped by user.")
            frame = runtime.screencap()
            if frame is None:
                return False
            # Perform vision checks and guarded inputs via runtime...

        return CustomAction.RunResult(success=True)
```

Decorator options in `registration.py`:

- `stop_on_failure=True`: calls `context.tasker.post_stop()` if the action returns `False` or raises an exception. Reserve this for queue-wide prerequisites such as `maapetit.start_game`; normal tasks keep `stop_on_failure=False` so subsequent tasks in the queue can continue.
- `_TELEMETRY_SILENT_ACTIONS`: utility carrier or logging actions (`LogMessageAction`, `InspectUIAction`, `PressConfiguredKeyAction`, `maapetit.feature_settings`, `maapetit.game_key`) are listed in `_TELEMETRY_SILENT_ACTIONS` so high-frequency helper calls do not emit `task_summary` events.

### 2. Import the Module in `main.py`

Add an explicit top-level import in `main.py`:

```python
import maapetit.agent.action.my_feature
```

Both live `AgentServer` sessions and `scripts/release.py`'s `verify_runtime()` import check import `maapetit.agent.main` to populate `_ACTION_TYPES` and `_RECOGNITION_TYPES`.

### 3. Add a Pipeline Entry Node

Declare the `DirectHit` entry node and its default `custom_action_param` values in `resource/pipeline/common.json` (with `timeout` in milliseconds):

```json
{
  "MaaPetit_MyFeature": {
    "recognition": "DirectHit",
    "action": "Custom",
    "custom_action": "maapetit.my_feature",
    "custom_action_param": {
      "max_rounds": 5
    },
    "timeout": 300000
  }
}
```

### 4. Wire Task, Options & Translations

1. Add the `task` and `option` definitions to the appropriate `tasks/*.json` fragment (if creating a new fragment file, append its path to `import` in `interface.json`). Use `pipeline_override` on each option case to patch `MaaPetit_MyFeature.custom_action_param`.
2. Add matching translation keys to **both** `resource/i18n/zh_cn.json` and `resource/i18n/en_us.json` (`tests/test_i18n_integrity.py` enforces parity).
3. If the task belongs in a starter queue, update `tasks/Presets.json`.

## Writing a Custom Recognition (`@agent_recognition`)

Use `@agent_recognition("maapetit.<name>")` when declarative MaaFramework nodes need custom OpenCV preprocessing (see `recognition/ui_template.py` for the reference `maapetit.ui_template` implementation):

```python
from maa.custom_recognition import CustomRecognition
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.registration import agent_recognition


@agent_recognition("maapetit.custom_probe")
class CustomProbeRecognition(CustomRecognition):
    def analyze(self, context, argv):
        del context
        param = parse_custom_param(argv.custom_recognition_param)
        image = argv.image
        if image is None or image.size == 0:
            return CustomRecognition.AnalyzeResult(box=None, detail={"error": "empty frame"})
        # image is already validated and normalized by registration.py
        return CustomRecognition.AnalyzeResult(box=[100, 120, 48, 48], detail={"score": 0.95})
```

The `@agent_recognition` wrapper in `registration.py` automatically:

- Waits if `ForegroundSession` is paused due to lost window focus.
- Re-captures a fresh frame (`session.controller.post_screencap().wait()`) if a focus pause occurred (`session.generation` changed) before `analyze()` ran.
- Validates and normalizes `argv.image` against the active `GameDisplayProfile`, storing the frame in `FailureEvidence` for crash/failure diagnostics.

## Display Coordinates & HDR Compatibility

- **`720p` short-side baseline**: `petit_windows` sets `display_short_side: 720`. On `16:9` (`Windowed16x9`), frames arrive as `1280x720` BGR `numpy.ndarray` (`shape == (720, 1280, 3)`).
- **`16:10` fullscreen support**: When `GameDisplayProfile` is `Fullscreen16x10`, `game_view.py` validates `16:10` dimensions and translates HUD anchors. Never hardcode assumptions that frame width is always `1280` without consulting `game_view` helpers.
- **HDR `CustomController` compatibility**: When HDR WGC tone mapping is active, the controller info reports a `custom` proxy carrying the target `hwnd` rather than a bare Win32 controller type. Use `maapetit.agent.navigation.controller.is_win32_controller_info(info)` whenever checking whether a Win32 `hwnd` is attached.

## Cooperative Task Control & Mouse Guard Rules

Never send raw Win32 `SetCursorPos`, `SendInput`, or `PostMessage` calls outside MaaPetit's session wrappers:

1. **Cooperative pause & stop**: `task_control.ForegroundSession` tracks `MaaPetit_FocusLost` (`pause`, `return`, `background`). Long waits must poll `runtime.stopped` (or `session.wait()`) in short intervals (`<= 0.05 s`) and allow `TaskStopped` to unwind cleanly instead of swallowing `Exception` broadly without re-raising `TaskStopped`.
2. **Single controller proxy**: Do not repeatedly access `context.tasker.controller` inside tight loops. `ForegroundSession.controller` caches one proxy per active root task because repeated queries replace the native proxy and invalidate handles held by input adapters.
3. **Background cursor borrowing**: In `background` focus mode, cursor clicks acquire a `450 ms` shared-memory lease from `mouse_guard.py` (`WH_MOUSE_LL` hook in Rust). The guard waits for user mouse buttons and movement to settle, blocks hand motion from deflecting the game click, accumulates physical `(accum_dx, accum_dy)` deltas, and restores the cursor to `saved + delta`. Bypassing `Runtime` / `mouse_guard` breaks this protection.

## Reusing `navigation/`

For 3D character movement and recovery, reuse the six modules in `navigation/` rather than writing ad-hoc key-hold sleeps:

- `navigation/models.py`: structured navigation targets, bearings, and `NavigationError` / `GameWindowClosed` types.
- `navigation/controller.py`: guarded movement, sprint, camera rotation, and Win32/`custom+hwnd` window checks.
- `navigation/beacon_nav.py`: closed-loop steering toward on-screen 3D HUD tracking beacons.
- `navigation/map_return.py`: opens the `M` map for multi-ring 2D localization, computes 360-degree coastal return headings when inland or off course, cleans up temporary map pins, and detects town/freshwater starts.
- `navigation/smooth_turn.py`: S-curve 180-degree camera turnaround servo with zero `cv2` or `numpy` dependencies.
- `navigation/water_edge.py`: optional pond shoreline Pure Pursuit planner used by the inland-lake fishing route strategy; the default route still follows the white line.

## Running ONNX Models (`ort_ctypes.py`)

When adding vision models under `resource/model/`:

- Load `.onnx` graphs through `ort_ctypes.py`, which binds via `ctypes` to `maafw/onnxruntime_maa.dll` (`find_onnxruntime_dll()`). Do **not** add `onnxruntime`, `torch`, or `torchvision` to `pyproject.toml` `[project].dependencies`.
- Guard lazy model initialization and `session.run()` behind a `threading.Lock`, check `net is None` inside the lock before running inference (matching `coastal_ai.py`), and keep an OpenCV `cv2.dnn` fallback path so unit tests on environments without `maafw/` binaries continue to pass.

## Capturing Game Audio (`game_audio.py`)

Tasks that listen to the game use `GameAudioCapture` from `game_audio.py` instead of their own WASAPI code:

- Pass the process that owns the game window with `window_process_id(hwnd)` so only the game is recorded; without a process id, or where the system lacks process loopback, the component falls back to system loopback.
- Use `with GameAudioCapture(...)`, or call `stop()` in the action's `finally`, to release the audio device, and read blocks with `reader.read(timeout=0.05)` so the loop still reacts to stop requests in time.
- Check `capture.running` as well as the stop request in that loop. A broken capture raises nothing; the reason is in `capture.error`, so write it to the task log.
- Keep recognition work in the action's own thread; the capture thread only cuts blocks. See [Game Audio Capture](game-audio.md) for timestamp semantics, performance and privacy boundaries.
