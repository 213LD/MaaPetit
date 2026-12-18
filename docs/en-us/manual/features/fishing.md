# Auto-Fishing

Choose Coastal Patrol, [Pond Auto-Fishing](pond-fishing.md), or Bazaar Bridge from the `+` menu on the top bar. To cast manually and reel in automatically, enable Auto-Reel Fishing in Resident Assist.

![Coastal Patrol Auto-Fishing preset and options](../../../images/fishing-coastal-en.png)

## Choosing the Right Fishing Mode

| Mode | Where to Use | Starting Prep | Core Behavior |
| --- | --- | --- | --- |
| **Coastal Patrol Auto-Fishing** | **Home-planet or island ocean beaches and shallows** | Stand on the beach or shallow shore; zoom camera out slightly and turn off GPU filter overlays | Auto-equips the rod, tilts top-down along the shoreline, runs offline ONNX vision across day, dusk, night, and Windows HDR to detect sea, wooden piers, and ordinary/golden-rim shadows, aims with closed-loop reticle lock, and patrols back and forth |
| **Pond Auto-Fishing** | **Home ponds, sunken ponds, or inland lakes** | Pave a 1-tile Tilled Soil + "Green Field" white-line track right against the bank (natural 0.5-tile grid offset; closed loop or turnaround line) and start standing on it; see [Pond Auto-Fishing](pond-fishing.md) | Uses a lightweight local ONNX segmenter for pond water and white line, patrols smoothly through 90° corners and Z-bends, separates adjacent ponds across grass land bridges, adapts to 1-tile sunken ponds, approaches the bank air-wall to aim/cast, and recasts quickly on grazed casts |
| **Galactic Bazaar Bridge Auto-Fishing** | **Galactic Bazaar canal arch bridge** | Stand near the arch bridge entrance or any of the four bridge corner ledges | Auto-equips the rod, calibrates top-down view from the bridge, loops all four corners in an H-shaped route with canal-tuned shadow detection, yields occupied spots (**Avoid Stealing Fish**), and retracts drifting bobbers in real time |

> [!IMPORTANT]
> Do not start **Coastal Patrol Auto-Fishing** inside town plazas or beside inland freshwater rivers/ponds. By default, if started in town or at a freshwater spot, Coastal Patrol stops safely in place and logs a prompt telling you to switch to **Pond Auto-Fishing** (for pondside white-line patrol), or **Bazaar Bridge Auto-Fishing** at the Galactic Bazaar.

## Coastal Patrol Navigation & Recovery

Coastal Patrol is built for long AFK sessions across starter and expanded Level 2/3 home islands:

- **Out-of-range retry**: After the first out-of-range aim, patrol continues along the coast and tracks the fish. If it gets closer and passes verification, the character retries once. Otherwise, patrol continues.
- **Adaptive Patrol Sprint & Instant Braking**: Sprints automatically along open stretches of shoreline to cover empty water faster, then brakes immediately as soon as a fish shadow, wooden pier, sharp corner, or obstacle enters range.
- **Pier Gliding & Layered Obstacle Bypass**: Follows the water line at a steady seaward viewing angle, skirts around coastal wooden piers, and steps inland around small rocks or deep shallow-water bays before slanting back to the coast.
- **Smooth 180-Degree Turnaround**: Uses an S-curve camera-turn servo when reversing direction at dead-end reefs or island boundaries, adapting to full-island coastlines and bright nearshore surf bands. If terrain blocks movement repeatedly, it escalates to unstuck recovery and recenters the camera before retrying.
- **Map-Based Return to Sea (`M` Map Recovery)**: If obstacle detours push your character inland away from the water, MaaPetit opens the world map (`M`), runs multi-ring 2D coastline localization to find the nearest sea direction, walks back to the shore, and clears any temporary map tracking beacon automatically.
- **Recover on lost coast or no-catch timeout** is off by default. If enabled, the helper visits another planet and returns home when the startup sweep finds no coast, both scanning and map recovery fail during patrol, or the no-catch timer expires. By default it visits a friend who allows visits. All three triggers share one recovery attempt. Until a fish is caught, another failed search or timeout stops patrol. Each catch restores one attempt.
- **Use a Star Code for Auto-Recovery** works on Windows and macOS with the game in the foreground. On macOS, the helper types and verifies the code when the row is empty. It tries pasting if the row stays empty or was already populated when opened. Save any images, files or rich text on the clipboard first. Enable recovery above, turn on this switch and enter eight letters or digits, including at least one letter, in **Destination Star Code**. Coastal Patrol saves this setting separately from the standalone Auto-Recovery task. Avoid copying anything while the visit uses the clipboard. A failed or timed-out visit stops patrol without trying the friend list.
- **Resuming fishing**. After leaving the pier, the helper walks forward for one second, turns the camera about 90 degrees right, equips the rod and looks for the coast again, using the map if needed. If recovery or the new search fails, patrol stops. Recovery counts toward the session duration and preserves previous catches.

## Fishing Options Reference

| Option | Applies To | Values (Default First) | Description |
| --- | --- | --- | --- |
| **Target Catch Count** | All 3 modes | `Unlimited` (default), `20 fish`, `50 fish`, `100 fish` | Continues until your backpack fills up, quick-slot food runs out, or the chosen catch count is reached |
| **Cast Strategy** | Coastal Patrol, Pond Auto-Fishing | Center Recheck (default), Flick Cast | Center Recheck approaches in steady smaller steps and rechecks before release. Flick Cast rapidly approaches a confirmed distant fish, waits for the reticle to settle, then corrects and rechecks before release. Flick Cast saves stable gains separately for each mode and game resolution. Only reliable hits update them. Out-of-range attempts, timeouts and repeated corrections retain the previous values. Earlier test caches are ignored on upgrade. To reset, stop all tasks, select Flick Cast, then click Reset to the left of the dropdown and confirm. This clears all resolutions for this mode only. The next flick cast starts learning again. |
| **Fish Shadow Priority** | Coastal Patrol, Pond Auto-Fishing | `All fish shadows (Default)`, `Prioritize golden-rim fish shadows`, `Golden-rim fish shadows only` | Controls whether normal shadows are caught, deprioritized behind golden-rim shadows, or skipped entirely |
| **Avoid Stealing Fish** | Bazaar Bridge | `Enabled (Recommended)` (default), `Disabled` | Cancels aiming and moves to the next bridge corner immediately if another player casts into the current spot |
| **Auto-Eat Food at 0 Stamina** | All 3 modes | `Enabled` (default), `Disabled` | Eats quick-slot food (`Z`) at `0` stamina before casting; stops safely when no food remains |
| **Log Caught Fish Names** | All 3 modes | `Enabled` (default), `Disabled` | Recognizes caught species names and writes session totals to logs and the Fishing Report |
| **Custom Stop Condition** | Coastal Patrol & Pond Auto-Fishing | `Disabled` (default), `Enabled` (Target Catches / Max Duration in minutes) | Enter one or both positive integers; whichever is reached first ends the task safely (focus-loss pause and queue wait are excluded from duration; empty casts and line snaps are excluded from catches) |
| **Stop When No Fish Are Caught** | Coastal Patrol | Minutes (default: 5; 0 disables) | The timer starts with the task and resets on each catch, excluding queue time and focus-loss pauses. By default a timeout stops patrol. If recovery is enabled and available, a timeout starts a recovery or uses one already in progress. The timer restarts at the coast. Reaching the session duration or catch target ends the task successfully. |
| **Auto-Claim Loomi Footprints** | Coastal Patrol & Pond Auto-Fishing | `Disabled` (default), `Enabled` | Checks the top-right Loomi Footprints gift badge on startup and between catches, claims ready permanent/daily rewards, and restores the camera to keep fishing |

## Shared Protections

- **4-Class Reticle Lock & Bite Control**: Combines a 4-class landing-reticle classifier (solid white ring, dashed white ring, dry-sand red ring, non-reticle) with cross-cast mouse sensitivity memory and 6-way micro-probing around the fish shadow. Once a bite icon appears, MaaPetit hooks immediately, pulse-releases whenever red line tension rises (including HDR tone-mapped frames), dismisses new-entry popups, declines incoming Neighbor call overlays, and closes Friend Visit Summary popups that would block the HUD.
- **Safe Auto-Eat Pre-Check (`Z`)**: Before pressing `Z` at `0` stamina, MaaPetit verifies that no tool action is mid-swing (reeling in an active line first if needed) and that no map, dialogue bubble, or popup covers the main HUD, preventing swallowed `Z` inputs. It also waits for the eating animation to finish so full-stamina HUD transitions are never misread as empty food supplies.

## Radiant Catches & Fishing Report

MaaPetit parses both standard catch toasts and descriptive dialogue bubbles shown on first-time catches or **Radiant** specimens, recording exact species names alongside purple, gold, golden-rim, and **Radiant** flags.

In **Coastal Patrol Fishing** and **Pond Auto-Fishing**, enable **Auto-save Radiant Catch Screenshots** to save one PNG per detected Radiant catch before fishing resumes, even when species-name tracking is off. Screenshots use the original game resolution when available. If capture fails or the catch notification has disappeared, the original recognition frame is saved instead. In 16:10 fullscreen mode, screenshots exclude any black bars above and below the game. **Hide UID in Screenshots** is on by default; turn it off to keep the original frame. Use the folder picker to change the destination, or leave it blank to use `config/fishing_screenshots/` under the MaaPetit project folder. The option is off by default.

**Galactic Bazaar Bridge fishing progress**. Enable interval notifications in each task’s advanced options. They are off by default, with a 30-minute interval adjustable from 1 to 9999 minutes. Enable external notifications and configure a channel under Settings → Notifications. The Fishing summary links to each task. The timer continues across fishing spots and bridges, starts over on each run, and skips missed intervals. Progress, special catch alerts, and final reports have separate settings.

**Special catch alerts**. A confirmed Radiant catch on Coastal Patrol briefly lights up the window. Under **Settings → Notifications → Fishing**, special catch alerts default to on and respect previous opt-outs. With external notifications enabled, active WeChat, QQ Bot and Webhook channels can receive a short alert immediately. It neither waits for nor resets the progress interval and works independently of final reports and statistics. Turning off delivery leaves window effects and local screenshots unchanged. Pond screenshots do not trigger this alert.

| Light theme | Dark theme |
| --- | --- |
| ![Radiant catch aurora in the light theme](../../../images/radiant-catch-aurora-light.png) | ![Radiant catch aurora in the dark theme](../../../images/radiant-catch-aurora-dark.png) |

Click **Statistics & Fishing Report** (bar-chart icon in the top-right title bar) to inspect:

- **06:00 Game-Day Calendar & Trends**: Monthly catch heatmaps, rarity dots, and daily haul charts across Coastal Patrol, Pond Fishing, Bazaar Bridge, and Resident Auto-Reel sessions.
- **Rarity & Radiant Filtering**: Dedicated badges, pinned tags, and leaderboard filters for purple-quality, gold-quality, golden-rim, and **Radiant** fish, plus local JSON/CSV export and reset controls.
- **Session Duration Semantics**: New records for Pond Auto-Fishing, Coastal Patrol, and Bazaar Bridge use active runtime, covering waiting for a bite, eating, and patrol while excluding time the program spent paused by focus loss, background minimized waiting, or a stop issued during a pause. Resident Auto-Reel keeps the previous plain-clock semantics and still includes paused time. Real `started_at` / `ended_at` wall-clock timestamps are still kept. Older records did not store complete pause intervals and may still include paused time. Cumulative summaries and efficiency (fish/hour) viewed across versions or modes can therefore mix active-runtime and plain-clock definitions.
