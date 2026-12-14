---
name: maapetit-setup
description: Configure MaaPetit and control Petit Planet (星布谷地) character movement, camera, M-map, and A* navigation via MCP.
---

# MaaPetit Setup & Live Game Control Guide

1. **Inspect first**: Call `get_setup_status` and `list_tasks` before suggesting changes; check `read_manual` for task details instead of guessing.
2. **MCP Endpoints**:
   - **Streamable HTTP MCP** (auto-started whenever `MaaPetit.exe` local web service is active): `http://127.0.0.1:12701/mcp`
   - **Stdio MCP** (works both while `MaaPetit.exe` is running with live config sync and standalone): `<MaaPetit>\python\python.exe -m maapetit.mcp` (write & live game control enabled by default; pass `--read-only` or `--no-control` to restrict).
3. **Display & privileges**:
   - Windows: Run **Petit Planet (星布谷地)** in 16:9 (`Windowed16x9`, e.g., `1920x1080` or `1280x720`), 16:10 (`Fullscreen16x10`), or 21:9 (`Ultrawide`). Run MaaPetit (or external MCP host) as Administrator if the game runs elevated so the Win32 `Seize` controller and `FramePool` screencap can interact with the game window. HDR displays use built-in WGC FP16 tone mapping.
   - Linux (experimental): Use Wayland/Gamescope or Portal controllers; `start_game` and `close_game` are Windows-only.
4. **Presets & tasks**: Use `DailyClaims`, `CoastalFishing`, `AutoCook`, `TreeChopping`, `BazaarBridgeFishing`, or `InlandLakeFishing`, or configure tasks individually via `set_task_enabled` / `add_task` (with user confirmation).
5. **Available Tool Groups**:
   - **Setup & Live Config Sync**: `get_setup_status`, `list_tasks`, `get_task_options`, `read_manual`, `set_task_enabled`, `add_task`, `set_task_option`, `set_game_keys`.
   - **Live Screen & Character Motion**: `get_game_state`, `capture_game_screen` (with optional PaddleOCR & JPEG image block), `move_character` (8-way `WASD`, `duration_ms` or `distance_m`, `sprint`, `jump`), `turn_camera` (`yaw_delta_deg` / `dx` / `dy` / `pitch_top_down`), `press_game_key`, `click_or_swipe_game`.
   - **M-Map & Island Navigation**: `open_map`, `close_map`, `move_map` (`north/south/east/west` WASD pan, drag, `in/out/max/min` zoom, boundary stall detection), `locate_player_on_map` (closed-loop arrow tracking + max-zoom damped centering + panorama/grid coordinate projection), `navigate_to_map_point` (2.5D A* pathfinding).
6. **Safety**: Never toggle destructive options (such as `Mail_DeleteRead` / `Daily_DeleteReadMail`) without explicit user approval.
