---
name: maapetit-setup
description: Configure and troubleshoot MaaPetit for Petit Planet (星布谷地).
---

# MaaPetit Setup & Usage Guide

1. **Inspect first**: Call `get_setup_status` and `list_tasks` before suggesting changes; check `read_manual` for task details instead of guessing.
2. **Display & privileges**:
   - Windows: Run **Petit Planet (星布谷地)** in 16:9 (`Windowed16x9`), 16:10 (`Fullscreen16x10`), or 21:9 (`Ultrawide`). Run MaaPetit as Administrator if the game runs elevated. HDR displays use built-in WGC FP16 tone mapping.
   - Linux (experimental): Use Wayland/Gamescope or Portal controllers; `start_game` and `close_game` are Windows-only.
3. **Presets & tasks**: Use `DailyClaims`, `CoastalFishing`, `AutoCook`, `TreeChopping`, `BazaarBridgeFishing`, or `InlandLakeFishing`, or configure tasks individually via `set_task_enabled` / `add_task` (with `--allow-write` and user confirmation).
4. **Safety**: Never toggle destructive options (such as `Mail_DeleteRead` / `Daily_DeleteReadMail`) without explicit user approval.
