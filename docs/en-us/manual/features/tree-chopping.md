# Auto Tree Chopping

## Map selection (experimental)

Use this route for mature trees at uneven intervals on level ground without guide tiles. The task visits only the trees you select. Existing white-line and blind routes retain their settings.

**Before starting**　Use a foreground Windows game window with the game set to Simplified Chinese. The task accepts 16:9 and 16:10. Only offline tests cover 16:10. Ultrawide play is unavailable. Equip the axe and face due north or south. Check which way W moves you on the map. Put food on the hotbar if you want automatic eating.

1. Under **Auto Tree Chopping → Route Layout**, choose **Map selection (experimental)**. Start with the **selection code blank** to scan only. The task opens the M map, pans and stitches views, and saves candidate trees. Black areas have no reliable map data.
2. Open `orchard/picker.html` in the configuration directory. Select mature trees on the same level. Add missed crowns and mark banks, houses and cliffs as exclusions. Check tree maturity, elevation and any trees harvested manually today. Try one or two trees first. The map may omit plants such as cacti. Check their locations in the game and skip uncertain spots.
3. Copy the selection code, paste it into the same task, confirm **Camera direction** and start again. The task orders reachable standing positions and faces each trunk after approaching. Switching away ends the current run. Restart the task after returning to the game so it can locate the player again. Clear the code to rescan, then select again.

Keep the UID in the bottom-right corner visible. The task requires two consecutive matching readings before starting a harvest. It checks the account at each tree and retries on up to two fresh frames if the UID is unreadable. A different account or three unreadable frames pause the task before it reserves any swings for that tree. You can still scan with a blank code. Reservations made without an account in an earlier version prevent repeat swings for the day and carry no wood credit.

### Reading results

- The overlay lists credited trees and those still awaiting verification separately. A tree needs both a credible stamina decrease and a new wood notification to receive credit. A smaller drop than three points with wood received is marked as partial. Old drops and wood picked up after switching trees count only towards the total.
- If both side views are obstructed, the task checks that the camera has returned and the path is clear before adjusting the stance once. On a return visit without a wood receipt, it may take one short step towards the south side of the trunk if the terrain, spacing and distance allow it. A missed landing or a persistent pickup prompt keeps the check pending across restarts, even after wood has been credited. A checked location may still have drops.
- The task reserves up to three swings per tree per game day before sending input. Interruptions preserve the reservation. Reuse the selection code to check for pending drops. Previously attempted trees without receipts remain unconfirmed and are skipped for further swings. Three consecutive trees without a confirmed hit pause the task.
- Refresh the picker after the run. Numbers show credited wood and a question mark indicates missing evidence. In `last_run.json`, match the tree identifiers under `unconfirmed` to their positions and status in `attempts`. Cactus fruits and fibres do not count as wood. Nearby coordinates after a rescan can retain an attempt marker, but wood credits stay with their original map version. Changes in the scan origin, zoom or terrain can shift positions. Manually exclude trees already harvested today after rescanning.
- The default folder `config/orchard/` holds map images, the picker, a daily record per account and the latest `last_run.json`. The images mask the UID and detected nameplates but may still contain in-game text. Keep them private. If saving fails, check write permissions.

## Low-angle backward white-line route (experimental)

For dense-canopy groves where top-down cameras are easily blocked by tree crowns, choose **Low-Angle Backward White Line (Experimental)** under **Auto Tree Chopping → Route Layout** (uses the exact same Tilled Soil Road + Green Field white line + Raw Dirt Road layout):

- At startup, the task uses the shared cross-device `PitchController` (optical-flow limit detection + dual-limit step normalization) to lock normalized pitch `u` (default `0.55`, invariant to mouse DPI, resolution, Windows mouse acceleration, and in-game sensitivity; set `0` to keep your current manual camera pitch).
- The character walks backwards (`S`) along the white line toward the bottom edge of the screen so tree canopies stay overhead, while the 5-class view-generalized segmenter (`chop_viewgen_seg.onnx`) decodes only the under-feet ROI for white lines, 90-degree corners, and nearby chop spots.
- Adjust `pitch_u` (`0–1`, smaller is more top-down) if you want a slightly higher or lower camera angle.

## White-line route

Walks forward along a soil road printed with a white line, chops the trees on both sides one by one and picks up the logs, then stops at the end of the line. The line is read the same way by day and at night, with no color settings. Lay out the road and trees as described below and the task will run cleanly.

> [!IMPORTANT]
> Each row reads, from left to right: **shrub → tree → chopping spot → white-line road → chopping spot → tree → shrub** (one side only is fine too). The road is one tile wide and unbroken; chopping spots sit against the road; trees sit against the chopping spots; three shrubs go behind each tree (or dig a water channel there instead).

## Legend

![Legend: white-line road, chopping spot, tree, shrub, start, finish, grass and a wrong-position marker](../../../images/tree-chopping/legend-en.png)

## Row Structure

![Row structure: shrub, tree, chopping spot, white-line road, chopping spot, tree, shrub](../../../images/tree-chopping/row-en.png)

One row with a tree on each side (top-down). The trunk is exactly 1 tile from the road, with the chopping spot in between.

- When the character reaches the row of a chopping spot, it steps sideways onto the spot (the trunk stops it, so it does not overshoot), holds the attack button to keep swinging, holds `F` to pick up the logs, then steps back onto the road.
- Both sides of the same row can hold a chopping spot; one side alone also works.

## What You Need

| Purpose | Place in game | Notes |
| --- | --- | --- |
| **White-line road** | Build → Road "Tilled Soil Road", plus Build → Print "Green Field" | Pave the tilled soil road first, then print Green Field on every road tile so the line runs unbroken down the middle. The white line is required, since the task follows it. |
| **Chopping spot** | Build → Road "Raw Dirt Road" | One tile per tree to chop, placed between the road and the trunk. |
| **Tree** | The tree to chop | Planted on the outer side of the chopping spot, right against it. |
| **Shrub** | Shrub, or a dug water channel | Three tiles behind each tree to keep logs from rolling away (recommended, see below). Digging those three tiles into a water channel works too. |
| **On the character** | Axe, portable food | The axe is equipped through the `Tab` tool wheel automatically; keep food in the quick bar so it is eaten when stamina runs out. |

## Full Example

![Full example: start, white-line road, chopping spots, trees, shrubs, right-angle turn and finish](../../../images/tree-chopping/example-en.png)

1. **Start**: stand on the first road tile of the line, turn the camera so the line runs up the screen, then start the task.
2. **Chopping spot (Raw Dirt Road)**: flush against the road on either side.
3. **Tree**: flush against the outer side of the chopping spot, trunk exactly 1 tile from the road.
4. **Shrub**: the three tiles directly behind the tree (the side away from the road), namely back-left, back and back-right.
5. **Right-angle turn**: the road may turn 90° and the line turns with it. The camera turns 90° at the corner, and the new stretch keeps running up the screen.
6. **Finish**: the end of the white line, where the task stops automatically.
7. **Leave at least 1 tile between two chopping spots on the same side**; the two sides can be staggered or placed on the same row.

The stretch after a turn can also hold trees on both sides. Do not put a chopping spot beside the corner tile.

## Shrubs Behind Trees

When the road runs to the right of a tree, the shrubs go in the three tiles of the column to its left; when the road runs below a tree, they go in the three tiles of the row above it.

![Road to the right of the tree: shrubs in the three tiles of the column to its left](../../../images/tree-chopping/shrub-column-en.png)

![Road below the tree: shrubs in the three tiles of the row above it](../../../images/tree-chopping/shrub-row.png)

> [!TIP]
> A felled tree scatters logs around it. With open ground behind the tree, logs tend to roll behind it where the character cannot reach them from the chopping spot. Placing shrubs (or digging a water channel) on the back-left, back and back-right tiles keeps the logs on the road side, so pickup is more reliable.

- "Behind" means away from the road, and all three tiles must touch the tree: the tile directly behind plus the two beside it.
- A water channel can stand in for the shrubs: dig those three tiles into a channel and it stops the logs as well.
- Two neighbouring trees on the same side can share the middle shrub tile.
- Shrubs go behind trees only, never on a chopping spot or the white-line road.

## Turns

![Right-angle turn: the line turns at the corner tile](../../../images/tree-chopping/turn-right-angle-en.png)

![Z bend: the line shifts one tile sideways and continues](../../../images/tree-chopping/turn-z-en.png)

- **Right-angle turn**: the line must also turn on the corner tile so it connects both stretches. On reaching the corner the character aligns first, the camera turns 90°, and the new stretch keeps running up the screen.
- **Z bend**: the road shifts one tile sideways and keeps going in the same direction. This is recognized too, and the character crosses straight over to the next stretch.
- Keep chopping spots off right-angle turns and Z bends; put them on straight stretches.
- One road only: no forks, and no loop where the ends meet.

## All Trees on One Side: Sideways

When every tree along the route is on the same side of the walking direction, you can set **Walking Mode** to **Sideways**. The camera turns toward the trees and the character strafes along the white line with `D` (trees on the left) or `A` (trees on the right). The crowns of this row are drawn above their trunks, so they never cover this row's chopping spots, even with trees only one tile apart.

> [!IMPORTANT]
> The two walking modes need different spacing:
>
> - Facing forward (`W`): neighboring trees in the same row must be far enough apart that one tree's crown does not cover the next tree's chopping spot.
> - Sideways (`A` / `D`): trees in the same row may stand close together, but neighboring rows must be far enough apart that the next row's crowns do not cover this row's chopping spots, that is, **at least 5 empty tiles between two rows of trees**.

- The layout is the same as above: a one-tile white-line road, chopping spots flush against it, trees flush against the spots, except that every chopping spot is on the same side of the road. Leave at least one empty tile between two spots on that side.
- Only right-angle turns are recognized; do not use Z bends. Keep chopping spots away from corners.
- Start standing on the white line at the route start, with the camera facing forward (the line running up the screen) or already facing the trees (trees at the top of the screen). When it faces forward, the camera turns 90° by itself.
- The road and the chopping spots are read against the white line and the soil of the same frame, the same way by day, at night and on snow, so the daylight hours are not needed.
- At a chopping spot the character steps toward it, faces the tree, swings and picks up, then steps back onto the line. A spot already chopped or without a tree also gets one swing, which only costs a few seconds.
- The task ends at the route's end, or after 32 tiles without any chopping spot. Routes of any length are fine, there is no step limit; only 100 steps in a row without chopping (most likely stuck) stop it early.

## Common Mistakes

### Fork

![Fork: another road branches off the middle](../../../images/tree-chopping/mistake-fork-en.png)

The road branches and the task does not know which way to go. The whole route must be a single line.

### Closed Loop

![Closed loop: the start and finish are joined](../../../images/tree-chopping/mistake-loop-en.png)

A loop has no end, so the task cannot stop. The road needs a head and a tail.

### Broken or Missing Line

![Broken line: one tile was never printed with Green Field](../../../images/tree-chopping/mistake-line-gap-en.png)

If one tile is missing the Green Field print, the task treats that tile as the end and stops early.

### Two-Tile-Wide Road

![Two-tile-wide road: an extra parallel strip of soil road](../../../images/tree-chopping/mistake-road-wide-en.png)

The road must be one tile wide. Extra soil road beside it confuses both the line reading and the chopping-spot search.

### Adjacent Chopping Spots on One Side

![Adjacent chopping spots: two Raw Dirt Road tiles form one block](../../../images/tree-chopping/mistake-points-adjacent-en.png)

Leave at least 1 tile between two chopping spots on the same side.

### Chopping Spot Beside a Corner

![Chopping spot beside a corner: Raw Dirt Road laid next to the corner tile](../../../images/tree-chopping/mistake-point-corner-en.png)

Do not put chopping spots beside the corner tile; keep them on straight stretches.

### Tree Not Flush With the Chopping Spot

![A gap between the tree and the chopping spot](../../../images/tree-chopping/mistake-tree-gap-en.png)

The trunk must be flush against the outer side of the chopping spot with no empty tile in between; never plant the tree directly beside the road.

### White Furniture Beside the Road

![White furniture beside the road: a lounger read as the line](../../../images/tree-chopping/mistake-white-furniture-en.png)

White furniture such as loungers is mistaken for the white line at night. Keep furniture and decorations off the road and its edges.

> [!WARNING]
> Keep furniture and decorations off the road and its edges, especially white items such as loungers and white fences, and avoid running the road right against purple beach sand. The stretch ahead of the start must not be completely hidden by tree crowns.

## Starting the Task

1. Click `+` on the top bar and select the **Auto Tree Chopping** preset. To use an existing tab instead, choose **Add Task → Fishing, Cooking & Chopping**, then add and check **Auto Tree Chopping**. Keep **Route Layout** at the default "Tilled Soil Road + Green Field Line (Recommended)".
2. Make sure there is an axe in the inventory and portable food in the quick bar.
3. In game, stand on the white line at the start tile, turn the camera roughly so the line runs up the screen, and keep the stretch ahead clear of tree crowns.
4. Click **Start Tasks** (or press `F10`). Do not touch the mouse or keyboard afterwards.

While running, the task switches to the top-down view and walks along the line. At each chopping spot it steps up, chops, picks up the logs, and moves on; chopped spots are never chopped twice. The camera turns with the line at each corner.

The task stops when it reaches the end of the line, when the game reports multiplayer vitality is used up, when stamina runs out and there is no food to eat, when it walks 100 steps in a row without chopping a tree (usually because it left the route or the road is a closed loop), or when you click **Stop Tasks** (or press `F11`).

## Options

| Option | Default | Description |
| --- | --- | --- |
| **Route Layout** | `Tilled Soil Road + Green Field Line (Recommended)` | Follows a white line with built-in AI-enhanced segmentation for both the white line and sand chop tiles (automatically falls back to classic vision if a model is unavailable). Use the blind route for regular rows or map selection for level orchards without guide tiles. |
| **Walking Mode** | `Facing forward, W to walk (default)` | With every tree on one side of the road, choose **Sideways: trees on the left (D)** or **…on the right (A)**; see [All Trees on One Side: Sideways](#all-trees-on-one-side-sideways). |
| **In-game Daylight (Sunrise / Sunset)** | `07:00` / `16:00` | Used only when facing forward. The sunrise and sunset set in the game's Weather Clock → Daylight, in server time. Keep the default if you never changed it; see [Setting the Daylight Hours](#setting-the-daylight-hours). |
| **Swing Hold Time (s)** | `3.5` | Seconds the attack button is held at each tree, about one swing per 0.95 s, so 3.5 s gives 4 swings. Raise it if pickup starts before the tree falls; lower it if the axe keeps swinging after the tree is down. Accepts 1 to 15. |
| **Auto-Eat Food at 0 Stamina** | `On` | Presses `Z` to eat quick-bar food when out of stamina, then finishes the remaining swing time; stops safely when no food is left. |

### Setting the Daylight Hours

The white line and the sand tiles change color with the game's light: more orange in the afternoon, pink and then grey after sunset, bluish at night. The task decides between day, dusk and night by **server time (Beijing time, UTC+8)**, whatever time zone your computer uses.

- The color ranges were measured on the game's default daylight setting: **sunrise 07:00, sunset 16:00** (9 hours of day, 15 of night). On that setting the sun is fully down around 17:00, dusk is read from 16:30 to 19:00, and night after that.
- Each player can change sunrise and sunset (Weather Clock → Daylight). If you did, enter your own pair, e.g. sunrise `06:00` and sunset `18:00`. The daytime is scaled onto the default 07:00–16:00, and the hours after sunset shift along with the sunset.
- A change in the game only takes effect **after 06:00 the next day**. On the day you change it, keep the old pair.
- The game keeps day and night each at least 6 hours. If the pair is invalid (sunset before sunrise, a day or night shorter than 6 hours, or a mistyped time), the log says so and the default 07:00 / 16:00 is used.

## Troubleshooting

| Symptom | What to Do |
| --- | --- |
| The log says no white line was found under the character (未在角色脚下找到白线) | Stand on the white line at the start and turn the camera so the line runs up the screen before starting. The line is not recognized when the camera is turned too far. |
| The task stops halfway | Check whether the line is broken or missing a print there, and whether furniture or decorations block the road. |
| The log says no tree was chopped in 100 steps in a row (连续 100 步没有砍到树) | The character probably left the route, or the road is a closed loop. Check the line where it stopped, and do not leave a long stretch of road between two trees. |
| Crowns hide the chopping spots ahead, trees one tile apart are missed | With every tree on one side of the road and at least 5 empty tiles between two rows of trees, set **Walking Mode** to Sideways; see [All Trees on One Side: Sideways](#all-trees-on-one-side-sideways). |
| Sideways mode says no horizontal road was found under the feet (脚下没认出横着的路) | Stand on the white line at the start, turn the camera so the trees are at the top of the screen (or the line runs up the screen), and check that **Walking Mode** names the side the trees are on. |
| A tree is not chopped | Check that its chopping spot is flush against the road, is not too close to a corner, and has at least one empty tile between it and the previous spot on the same side. |
| Logs are not all picked up | Place shrubs or dig a water channel on the three tiles behind the tree, see [Shrubs Behind Trees](#shrubs-behind-trees). |
| Trees are missed in the evening or at night | Check that **In-game Daylight** matches the Weather Clock setting in the game; see [Setting the Daylight Hours](#setting-the-daylight-hours). |
| The character leaves before the tree falls, or keeps swinging after it is down | Raise or lower **Swing Hold Time**. |
| Missed chops, wrong turns and similar problems | Turn on **Developer Mode** under **Settings → Debug** and run again (each step's view is saved), then pack the logs with **Settings → Debug → Export Logs** and send them in. |

## Pre-Flight Checklist

- [ ] Every road tile is Tilled Soil Road, one tile wide, unbroken from start to finish, with no forks and no loop.
- [ ] Every road tile is printed with Green Field, so the line is one continuous strip that also turns at corners.
- [ ] Every chopping spot (Raw Dirt Road) is flush against the road, at least 1 tile from the previous spot on the same side, and not beside a corner.
- [ ] Every tree is flush against the outer side of its chopping spot, trunk exactly 1 tile from the road.
- [ ] Every tree has shrubs (or a water channel) on the back-left, back and back-right tiles.
- [ ] No furniture, decorations or white objects on or beside the road.
- [ ] An axe is equipped and the quick bar holds food.
