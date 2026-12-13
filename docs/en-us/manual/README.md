# Overview & Main Interface

MaaPetit is a desktop automation and planning assistant for the *Petit Planet* PC client on Windows. It brings daily reward claims, 3D beacon navigation, three auto-fishing modes, auto-cooking, 11 background exploration helpers, and three offline planning workbenches into a single portable app.

> [!IMPORTANT]
> **Free & Open-Source Statement**: MaaPetit is 100% free and open-source under `AGPL-3.0-only`. The authors never sell it on any marketplace or charge for activation keys. If you paid a third-party seller for this software, request a refund immediately and report the listing. MirrorChyan is only an optional third-party high-speed download mirror; MaaPetit itself is completely free.

![MaaPetit main interface](../../images/overview-light.png)

## Main Window Layout

The desktop window is split into a top bar and two main columns:

- **Top Tab Bar & Title Bar**:
  - The left side holds configuration tabs, preloaded with four presets: **Daily Claims**, **Spot Auto-Fishing**, **Coastal Patrol Fishing**, and **Bazaar Bridge Fishing**. Click `+` (**New Tab**) to create custom profiles or right-click a tab to duplicate, export, or import configurations.
  - The top-right corner provides **Statistics & Fishing Report** (bar-chart icon), a one-click Light/Dark theme toggle, and **Settings** (gear icon).
- **Left Column (Task Queue)**:
  - Displays the active tab's task list and inline option previews. Drag the handle on the left of any row to change execution order, or click `>` on the right to edit task options.
  - The bottom toolbar contains **Select All**, **Expand All**, **Add Task**, **Schedule**, and **Start Tasks** (default hotkey `F10`; stop hotkey `F11`).
- **Right Column (Quick Assist, Connection & Logs)**:
  - **Petit Planet · Quick Assist** tracks the current game day, the `06:00` daily reset countdown, and **Glenn's Market** `12:00` / `20:00` price refresh windows (aligned to server timezone regardless of your PC's local timezone). Below the timers are one-click launchers for the three offline planning workbenches and the **Resident Assist** master switch (default `F9`, requires [Global hotkeys](settings.md) while playing) with its **Manage** button.
  - **Connection Settings** manages attachment to the *Petit Planet* window and recognition resources.
  - **Logs** streams real-time task progress, catch summaries, and diagnostic notices.

## Manual Index

Read the first two pages once during initial setup, then jump straight to the feature you want to run:

| Page | What It Covers |
| --- | --- |
| [Quick Start & Install](quick-start.md) | System requirements, full zip extraction, Visual C++ runtime setup, and first-launch steps |
| [Connection, Display & HDR](connection.md) | Window attachment, 16:9 and 16:10 display profiles, Windows HDR FP16 tone mapping, focus-lost rules, and elevation |
| [Features & Task Queue](features/README.md) | Built-in presets, single-task controls, special actions, auto launch/close, scheduled runs, and webhooks |
| [Daily Claims & Auto-Navigation](features/daily.md) | Mailbox, Event Center, Loomi Footprints, Encyclopedia, Galactic Bazaar daily social, gift codes, and 3D navigation |
| [Auto-Fishing](features/fishing.md) | Coastal patrol, Bazaar bridge, and spot fishing modes, golden-rim filtering, radiant catches, and auto-eat |
| [Auto-Cooking](features/cooking.md) | Continuous stovetop cooking with configurable ingredient quality ranges and confirmation handling |
| [Auto Tree Chopping](features/tree-chopping.md) | Chops trees along a white-line route; route layout and options |
| [Resident Assist (11 Items)](features/resident-assist.md) | Background helpers for manual play, global hotkeys, Neighbor menu protection, and 3-toggle pickup filters |
| [Planning Workbenches](features/workbenches.md) | 17 crops & N-P-K compost calculator, 13 flower families & layout solver, and 165 cooking recipes & pantry matcher |
| [Settings, Themes & Updates](settings.md) | UI languages, 8 accent colors, game keybinds, local web server (`12701`), incremental updates, and diagnostics |
| [AI Assistant & MCP Setup](ai-assistant.md) | Connect Claude Code or Codex via local stdio MCP (`ai/mcp_server.py`) for setup inspection and backed-up edits |
| [FAQ & Troubleshooting](faq.md) | Solutions for runtime errors, black captures, blocked input, HDR color shifts, fishing misses, and log export |
