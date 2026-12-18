# Features & Task Queue

MaaPetit organizes automation into independent tasks grouped inside preset tabs. You can run an entire tab from top to bottom, trigger a single row on demand, or schedule unattended daily runs.

## Built-in Presets

Click `+` on the top bar to create a tab from a built-in preset:

| Preset Tab | Default Tasks Included | Typical Use |
| --- | --- | --- |
| **Daily Claims** | `Claim Mailbox`, `Event Center Check-In & Rewards`, `Claim Loomi Footprints`, `Claim Encyclopedia`, plus `Close Game` (unchecked by default) | One-click daily check-ins after the `06:00` server reset |
| **Pond Auto-Fishing** | `Pond Auto-Fishing` | Follow a [white line along the pond bank](pond-fishing.md) and cast at fish shadows |
| **Auto-Cooking** | `Auto-Cooking` | Cook common ingredients in batches at a stove |
| **Coastal Patrol Fishing** | `Coastal Patrol Auto-Fishing` | Hands-free shoreline patrol along home-planet or island beaches |
| **Auto Tree Chopping** | `Auto Tree Chopping` | Follow a [white-line route](tree-chopping.md) and chop trees at marked spots |
| **Bazaar Bridge Fishing** | `Galactic Bazaar Bridge Auto-Fishing` | Four-corner H-route patrol on the Galactic Bazaar canal arch bridge |

Click `+` (**New Tab**) on the tab bar to create additional tabs for separate routines. Right-click any tab to rename, duplicate, reorder, or share it via **Export Config** and **Import Config** (clipboard text or `.txt` file).

## Running & Managing Tasks

Check the tasks you want in the active tab and click **Start Tasks** (default hotkey `F10`) to run them sequentially from top to bottom. Press **Stop Tasks** (`F11`) to stop cleanly after the current action step yields.

Each task row offers inline controls on the right and additional actions in its right-click context menu:

| Control / Menu Action | What It Does |
| --- | --- |
| **Expand / Collapse Options** (`>`) | Opens or hides configurable parameters for that task |
| **Run This Task Only** (single play icon) | Runs only this row immediately without altering checkboxes on other tasks |
| **Run From Here** (double-down chevron) | Starts at this row and executes all enabled tasks below it in order |
| **Run Once** (right-click menu) | Includes an unchecked task in the next run only, then clears it afterward |
| **Drag Handle** (left edge) | Reorders tasks within the queue |

## Auto-Recovery

By default, the task visits a friend. If the visitors tab stays active after the task clicks the friends tab, it retries the switch up to twice. Once the list loads, the task scrolls to the top, skips the close friends notice if present, and starts with the first friend. It verifies each selection before requesting a visit.

After an explicit rejection, it waits for the message to clear and moves to the next friend, scrolling as needed. Each recovery attempts up to 30 friends. Unconfirmed selections, uncertain scroll positions and visit timeouts stop the task without resending the request.

On macOS, save any images, files or rich text on the clipboard and copy plain text first. On Windows and macOS, enable **Use a Star Code for Auto-Recovery**, enter eight letters or digits including at least one letter, and keep the game in the foreground. The task temporarily uses the clipboard and returns home after confirming arrival. Invalid codes, failed visits and timeouts stop the task without trying friends. This setting does not affect coastal patrol recovery.

Select **Add Task → Experimental Tasks → Auto-Recovery** and expand the task to configure a movement list. Click **Add step** to append a row. Drag the left handle to reorder steps, edit durations in place, or use the buttons to duplicate or remove a step. Each step can move forward, backward, left or right, or wait in place for 0.01 to 30 seconds with up to two decimal places. Turn off Custom Movement After Returning Home to stay at the landing point while keeping the steps.

Once the main HUD is stable after returning home, the default route moves backward for 2 seconds, right for 0.7 seconds, backward for 2.5 seconds and right for 2 seconds. Camera angle and obstacles can affect the final position.

## Custom Movement

Select **Add Task → Experimental Tasks → Custom Movement** and expand the task to configure a movement list. Click **Add step** to append a row. Drag the left handle to reorder steps, edit durations in place, or use the buttons to duplicate or remove a step. Each step can move forward, backward, left or right, or wait in place for 0.01 to 30 seconds with up to two decimal places. The default route moves backward for 0.7 seconds, then right for 1 second; clearing the list makes the task a no-op.

The task replays the configured movement and wait keys in order without screen recognition or game interaction, like a key macro. It is useful for fixed key sequences between other tasks. Like other queued tasks, it automatically pauses Resident Assist while running and resumes it afterward.

## Adding Tasks & Special Actions

Click **Add Task** on the bottom bar to append tasks from four feature groups (**Daily Claims**, **Game Control**, **Fishing, Cooking & Chopping**, and **Experimental Tasks**), **Pre-tasks**, or **Special Tasks**:

![Add Task panel](../../../images/add-task-en.png)

Built-in **Special Tasks** let you chain custom workflow steps between game tasks:

- **Countdown** and **Wait Until**: Pause for a fixed number of seconds, or wait until a target wall-clock time (within 24 hours) before running subsequent rows.
- **Custom Program** and **Kill Process**: Launch external scripts or helper tools (with optional `Wait for Exit`, `Skip if Running`, and `Launch via cmd`), or terminate a specified process or MaaPetit itself on completion.
- **System Notification** and **Webhook**: Post a desktop notification or fire an HTTP request mid-queue.
- **Power Action**: Trigger system `Sleep`, `Turn Off Screen`, `Mute` / `Unmute`, `Restart`, or `Shutdown` after an overnight run finishes.

## Auto Launch & Auto Close

Add these from **Add Task -> Game Control** (or **Pre-tasks**) for end-to-end unattended daily claims:

- **Launch Game** (`start_game`, Pre-task): Runs before regular queue items. Leave **Official Launcher Path** empty to auto-detect `launcher.exe` (or browse to it manually). Handles launcher updates, game restarts, and main-screen entry within **Launch Timeout (seconds)** (`30` to `900`, default `900`). The timeout clock pauses automatically whenever the game window loses focus.
- **Close Game** (`close_game`): Place at the bottom of your queue. **Close Method** defaults to `Graceful close, force kill on timeout (Recommended)` (or `Graceful close only`). Force-termination targets only the specific *Petit Planet* process ID attached to the current session and never kills unrelated windows by name.

## Schedules & Run Result Notifications

- **Scheduled Tasks**: Click **Schedule** on the bottom bar to add one or more policies by **Repeat Days** and **Start Time** (evaluated in your PC's local timezone). Keep MaaPetit open or enable **Settings -> General -> Minimize to tray on close**. To run tasks automatically after Windows boots, configure **Launch at startup** and **Auto-execute on startup** under **Settings -> General**.
- **No-catch alerts** are off by default. Enable automatic notifications, configure a channel and turn on “Alert after 5 minutes without a catch” under Advanced Options in each task for coastal patrol, pond fishing and bazaar bridge fishing. After 5 active minutes without a catch, each task alerts once at the next patrol or fishing spot check while still running. Pauses do not count. A catch restarts the timer. Changing spots does not. Automatic recovery defers the alert. Stop conditions take priority and the existing run report settings still apply.
- **Automatic notifications** are off by default under **Settings → Notifications** on desktop. Choose whether to report runs with no recorded failures, task or scheduled start failures, and manual stops. Adding a QQ Bot or Custom Webhook (POST JSON) enables the master switch and may resume other automatic channels. Upgrades still remove legacy GET addresses.
- **Channels and tests**. WeChat ClawBot, QQ Bot and Webhook share the report settings. WeChat shows linking and automatic delivery separately. Desktop checks the Webhook URL, headers and JSON template locally. Fix any format errors before testing. No connectivity probe runs. You can test an available channel even with automatic delivery off. Locked channels retain their settings and cannot be tested. Follow the recovery notice. The latest client result covers manual tests and subscription alerts in this session only. Host reports are excluded. Web hides credentials. Check automatic recipients on desktop. Acceptance does not confirm delivery.
- **Content and intervals**. The plain text, QQ Markdown and default Webhook previews use a local example and send nothing. The QQ Markdown preview renders headings, quotes and bold text. Both detail levels list failures first and retain status icons and timestamps even with fishing statistics off. When recorded, reports include catches per hour and the number of times food was eaten. The catch example follows the host language. The system language setting uses Simplified Chinese for this alert. Detail and fishing statistics affect reports. Progress reports use the current fishing job's session, and final reports include only sessions that can be attributed to that run. When statistics are disabled or the session evidence is incomplete, the report is still sent without cast or catch counts. Use **Open task** beside each numbered fishing task in the current profile to edit its interval. On desktop, use the two Aggregator shortcuts to manage shopping and peak price alerts. WeChat, QQ Bot and Webhook support run reports, fishing progress, special catch alerts, shopping reminders and price alerts. The running desktop client checks subscriptions. For partial or unknown results, including pending WeChat confirmation, check the receiving app. The client avoids repeating the shopping reminder or the same price in the same window. A new high still triggers an alert. Recipient changes take effect for subsequent events. System Notification and Webhook queue actions remain independent.
- **Bot command queries & remote start/stop** are controlled by two separate switches under **Settings → Notifications**, both off by default (existing users must explicitly opt in after upgrading). Turning on **Bot command queries** lets a bound QQ Bot or WeChat ClawBot answer slash-prefixed read-only commands in private chat (such as `/menu`, `/status`, `/fish`, and `/summary`); turning on **Allow Bot remote start/stop** additionally enables `/start [number]` and `/stop`. Use the menu reply as the authoritative command list; ordinary chat without a slash is ignored. When **Bot command queries** is off, the QQ WebSocket gateway disconnects and WeChat command polling pauses. Remote start shares the preflight and administrator checks used by the desktop **Start** button, replies with the submitted state first, then reports started, failed or timed-out. Fishing progress covers only the running auto-flow's current run; the summary follows the 06:00 game day and the notification detail setting. Menu, status, error and start/stop replies follow the application language setting, while commands remain accepted in any supported language alias. If several QQ Bot channels are enabled, only the first is used. Queries freeze the current account, running auto-flow and game day when requested. With multi-account stats, the live detected account wins; only when it is unavailable does the bot fall back to an explicitly selected non-default account from the stats page. If neither is confirmed the bot asks instead of guessing the first listed account. Authorization switch or binding changes (including turning a switch off and on again, or rebinding back to the same value) invalidate pending start claims and unsent asynchronous replies. The gateway currently runs only in the desktop app and is not yet wired into `maapetitd`; start and statistics processing depend on the desktop UI.
- **Report content**. Compact reports show the date, start and end times, result, confirmed jobs, and failed jobs with their submitted number and verified built-in name (for example “✗ Failed: #2 Claim Mailbox”, listing up to five jobs with a count of any others, or the number only for unidentified jobs). With fishing statistics enabled, compact reports include catches, catches per hour, times food was eaten, and non-zero radiant, gold, and purple quality counts. Detailed reports also include troubleshooting hints, session counts, fishing time, casts, gold borders, new species, escapes, timeouts, verified rare/radiant fish names, and stop reasons; unrecorded metrics are omitted while partial session coverage is noted. Progress is cumulative within the current session. Run time and fishing time appear separately. The preview includes progress and a failed run using the default Webhook format. Custom templates can omit the body. See the [detailed preview](../../../images/report-preview-light.png) and the [compact preview](../../../images/report-preview-dark.png).

| Only legacy GET configured | Other channels configured |
| --- | --- |
| ![Notifications disabled after removal](../../../images/notification-light.png) | ![Custom Webhook and QQ Bot retained](../../../images/notification-dark.png) |

## Feature Guides

- [Daily Claims & Auto-Navigation](daily.md): Mailbox, Event Center, Loomi Footprints, Encyclopedia, Galactic Bazaar social claims, gift codes, and 3D beacon navigation.
- [Auto-Fishing](fishing.md): Coastal Patrol, Pond Auto-Fishing, and Bazaar Bridge fishing modes, golden-rim filters, radiant catch tracking, and safe auto-eat.
- [Pond Auto-Fishing](pond-fishing.md): Pondside white-line patrol track layout, closed-loop best practices, options, and troubleshooting.
- [Auto-Cooking](cooking.md): Batch stovetop cooking with configurable ingredient quality ranges and confirmation handling.
- [Auto Tree Chopping](tree-chopping.md): Chops trees along a white-line route; route layout and options.
- [Resident Assist (11 Items)](resident-assist.md): Lightweight helpers for manual exploration, global hotkeys, dialogue menu protection, and pickup filters.
- [Planning Workbenches](workbenches.md): Offline calculators and trackers for crops & N-P-K compost, flower hybridizing, and all 165 cooking recipes.
