# Planning Workbenches

The **Petit Planet · Quick Assist** panel on the right provides six handbook workbenches for flowers, crops, cooking, Neighbors, creatures, and Starsea exploration. The expanded sidebar has a two-row, three-column launcher; when the sidebar is collapsed, use the **Petit Planet Handbooks** menu in the top bar.

Handbook data and planning calculations work offline without a connected game window. Item icons reuse the existing icon cache; uncached icons may require a network connection, and unavailable images fall back to text or a symbol while the data remains readable. Switch between grid and list cards and click a card for its detail view. Press `Escape` in a detail view to return to the list, then press it again to close the workbench. Related entries can open the matching detail in another workbench, with only one workbench visible at a time.

## Crop & Compost Workbench

Open **Crop & Compost Workbench** from the Quick Assist card (or click the **Glenn's Market** countdown bar to jump directly to the market tab). It contains five tabs:

- **Crop Handbook**: Browse all 17 crops as illustrated cards, search, filter by collection status, and switch between grid and list. Open a crop to inspect seeds, seasons, growth stages, harvest rounds, and fruit counts, follow the three-step Dream King diagram, and mark normal fruit and Dream Kings as collected. Growth stages are not days. **Dishes You Can Cook** matches recipes using the crop directly or through an ingredient category; click a dish icon to open its cooking detail. The Radiant probability shortcut returns to the existing planner.

![Crop & Compost Workbench: 68 Radiant King mutations and pity tracker](../../../images/crop-workbench-en.png)

- **Formations & Radiant Kings**:
  - Covers all **17 crops** and **68 Radiant King mutations** (4 variants per crop, including **17 rare material variants**).
  - Visualizes the 4 core planting formations: `Giant (Monoculture)`, `Alien (Mixed + Anti-Pest)`, `2x2 Dream King` (unlocked at Lv. 6), and `Radiant King Inducer` (unlocked at Lv. 12).
  - Simulates the 6 adjacent `3x3` surrounding color tags (up to 8 neighbor tiles), shows each variant's share within the Radiant pool, and tracks the 5-step **Normal Dream King Streak** pity counter (`0` to `4` consecutive normal Dream Kings, reaching a guaranteed `100%` Radiant King on the 5th). Clicking any flower inducer chip opens its breeding tree in the Flower Hybrid Workbench.
- **Compost N-P-K**:
  - Calculates hidden Nitrogen (`N >= 8` for Superior), Phosphorus (`P >= 6` for Fast-Grow), and Potassium (`K >= 2` required) thresholds alongside total quantity points across all **12 planting levels** (`Lv. 1` to `Lv. 12`).
  - Offers one-click **Low-Cost Fertilizer Presets** that stay within the single-batch `50`-item input cap (such as zero-rare normal crop + weed combos, resin low-count fills, or withered-seedling blends) and shows the item count, actual yield, fermentation time, and overflow points.

![Compost N-P-K calculator and recommended presets](../../../images/crop-fertilizer-en.png)

- **Market Profit**:
  - Synced to **Glenn's Market** `12:00` and `20:00` server-time price refreshes across all 14 market crops.
  - Enter crops to sell, units sold today (daily cap `200`), and home vs. friend/Bazaar board price ratios to compute optimal `Home + Visit` dispatch splits, extra gain over home-only sales, Dream King base pricing, and `50%` off-period harvest penalty warnings.
- **Index & Lv.1-12**:
  - Tracks local collection progress across all **153 crop fruit entries** (including all 68 Radiant Kings) and lists upgrade requirements and compost bag caps for **Planting Levels 1-12**.

## Flower Hybrid Workbench

Open **Flower Hybrid Workbench** to browse **14 flower families and 93 colors** (**7** standard, **6** Starsea, and **1** seasonal family). The original 17 top-level recipe groups remain, with six Petunia colors added. Petunia hybrid parents are not yet documented reliably, so the interface labels their formulas as pending rather than inventing a recipe.

- **Flower Types & Details**: Use illustrated family tabs, category, Chinese/pinyin search, and collection filters; switch between grid and list or mark matching colors in bulk. The variety chart groups colors by quality and shows parent relationships. Open a color for its description, price, seed sources, growing guide, gift and DIY uses, and possible next hybrids. Send a known formula to the layout solver, or click a source islet or gift recipient to open Starsea or Neighbor details. Candidate or disputed formulas retain their source notes.

![Flower Hybrid Workbench: dual-constraint layout solver](../../../images/flower-workbench-en.png)

- **Recipes & Lookup**:
  - Select any family and target color to inspect its multi-generation breeding tree, single-step parent formulas, byproduct colors, and friend/Neighbor watering bonus multipliers.
  - Check **Unlockable in One Step Now** to reverse-search new hybrid colors you can breed immediately from colors marked as owned.
- **Dual-Constraint Solver**:
  - **Open Ground (Count-First)** shows a one-tile grass margin for new buds. **Custom Terrain** lets you set the rows and columns independently from 3 to 32 and switch between **Open Grass Edge** and **Walled Edge**. Drag to mark obstacles such as rivers, paths or buildings, right-click to erase them, or switch to manual planting.
  - **Set Parent Counts** starts with the counts from the Breeding Board. Enter a number or drag a slider to preview a layout. Select **Revert** to discard your edits. Only **Save to Breeding Board** updates the edited parents in the current family. **Max** defaults to 99 and can be set from 4 to 999. It limits each parent color in a simulation or the total for automatic splits. If stock exceeds the limit, the calculator shows the affected colors and their actual counts. Raise **Max** to use the full stock. Lowering it leaves board inventory intact. The board holds up to 99 plants per color.
  - Parents with zero plants are excluded from the layout. Targets with missing parents stay selected and rejoin the layout once there are enough plants. Self-crosses require two plants of the same color. If **Auto Split Total** cannot cover the selected recipes, raise **Max** or select fewer targets. On custom terrain, you can also use **Fill Space**.
  - Toggle **Strictly forbid byproduct self-crosses** to eliminate same-color parent interference, view blocked-plant warnings (plants lacking an empty tile in their 3×3 neighborhood), and compare next-day target bud probability distributions.
  - Click a result on the breeding chart to select a single recipe. Use the plus and checkmark buttons next to the results to add or remove targets.
  - **Target priority** appears when you select multiple recipes. **Quality first** ranks the target colors by gold, purple, blue, then common. Ties share priority. Use **Custom** and the up and down arrows to reorder targets, or **Balanced** to give them equal priority. The list shows total checks per target. The × number on a tile counts checks for that plant.
  - If recipes share a parent and the other parents cannot cross with one another, higher-priority targets get the positions with more checks. If the garden cannot fit all the requested parents, the solver reserves one spot per target in priority order, then fills remaining spots by priority. For example, to grow more Frostwhite, give its Ice Blue parents the open positions with the most white neighbors. For chains and other complex combinations, the solver compares the selected objective, total checks and byproducts before using target priority to break ties. When editing manually, recalculate to apply the new order to the grid.
  - The solver defaults to **Max Target Checks**. If you select **Max Expected Yield**, the solver keeps that choice the next time you open it.
  - The solver automatically calculates a quick layout. Select **Optimize Further** to try more layouts in the background. Only a higher-scoring layout that meets your constraints replaces the original. For mixed layouts, each target retains at least its previous check count. The original stays in place if you select **Cancel Optimization**, the search exceeds five seconds, or no better layout is found. Quick layouts remain available if background optimization is unsupported. The solver cannot guarantee a global optimum or a yield for every target.
  - **Edit in Custom Terrain** copies the current plants and leaves a grass margin where possible. Layouts larger than 32×32 cannot be copied. Background results never overwrite manual placements. Select **Re-solve** to resume automatic planning.
  - Switching back to a flower family restores its selected recipes, target priority mode and custom order. All families share the solver objective, terrain and obstacles. Editing a color on the board updates only that color in the layout and keeps trial counts for other colors. Reopening the workbench clears hand-placed plants and unsaved counts and recalculates the layout from board inventory. Switching pages keeps the strict byproduct setting, watering counts and base rate for the current session.
- **Collection**:
  - Locally tracks unlocked base seeds and hybrid colors across all 14 flower families.

### Scanning stock and placing flowers

The **Auto-place flowers** controls are always visible below the list of required flowers. Hover over the question mark next to the title to preview the instructions, or click it to open the help dialog.

Use the Windows desktop client with the game in Simplified Chinese. Keep the game in the foreground. The assistant presses K to enter construction mode from the main screen. It skips K if the Items bar, Plants category or flower list is already open.

- Select **Read flower counts automatically** on the planting board or under **Auto-place flowers** in the calculator. The assistant opens Plants, selects flowers and scrolls through the inventory. It adds buds and mature plants of the same color and counts each card once across overlapping pages. Only recognized colors replace board counts. Other counts stay unchanged. The board caps each color at 99 and reports higher totals. Scanning leaves the camera and map unchanged.
- Automatic placement supports up to 15 rows and 15 columns, excluding the outer grass guide. If either side exceeds 15 squares, **Start placement** is disabled and a notice shows the current dimensions. Reducing the layout to fit clears the notice. You can still calculate layouts and read flower counts.
- Before starting, find a clear area in the game large enough for the whole layout and center it on screen. Check that flower positions and squares reserved for new buds are free of flowers, items and other obstacles. Stock the listed buds or plants, start placement, switch back to the game and leave the mouse alone.
- In construction mode, the assistant first clicks the brush in the upper left to reset the camera heading. It waits for the moon icon, clicks it to return to Items and opens Plants and the flower list only as needed. If it cannot identify the icons or confirm the flower list is open, it stops and shows a message. It counts buds and mature plants of each color against the full layout without changing the planting board. It reports any shortages or unreadable counts and places no flowers in either case. Once stock is confirmed, the assistant checks the level on the right and switches to level 10 if needed. On every run, it zooms all the way out with the mouse wheel, then makes two downward drags with the right mouse button to reach an overhead view before measuring the grid.
- For layouts with 13 to 15 rows, the assistant checks whether a small vertical shift would bring the clipped rows fully into view. If needed, it taps W or S up to twice before picking up a flower, reading the grid again between taps. The camera stays in the adjusted position.
- The assistant picks up a flower from inventory. Once the toolbar disappears, it reads the coarse grid near the center of the screen and checks whether the layout fits. It centers the layout where possible, avoiding the screen edges, item name, key hints and load meter.
- During the same drag, the assistant checks only the corners and aligns the layout using the centers of green and red squares. If an outline near the bottom of the screen is hard to read, it holds the pointer still and checks one more frame. If any corner remains unclear, the assistant holds the pointer in place and checks the grid. It uses the grid for alignment only when two consecutive frames confirm the same square center. Placing a flower still requires a green outline. Overlapping corners count once. It ignores manually marked obstacles and the outer grass border. It skips red corners during planting. If space is insufficient or a corner cannot be located, it cancels the preview and stops.
- To cancel a preview, the assistant presses R and checks that the flower list returns before releasing the mouse and verifying the original count. If the list stays hidden, it moves the preview to a known occupied tile or, if none is known, to the center of the screen. It then tries up to two longer presses of R. If it still cannot confirm the recall, it releases the mouse and stops. Check the map and inventory for an unintended placement.
- Dragging a flower near the screen edge can pan the camera. The assistant calculates the top and bottom margins from the game area height, excluding any black bars. At 1920×1080, it leaves at least 100 pixels between the pointer and both the top and bottom edges of the game area. The assistant prefers positions clear of the load meter. On native 16:10 displays, it moves the pointer below the load meter within the same square to avoid crossing into another column. A 15×15 layout still needs enough space on screen to drag safely. If the camera moves while dragging, the assistant stops. Reposition the view before starting again.
- The assistant releases a flower only on a green square. On a red obstacle square, it presses R to recall the flower, verifies that the stack count is unchanged and continues with the next target. It leaves existing plants and items in place. If the outline or recall is unclear, it stops. The result lists the number of flowers placed and the row and column of each skipped target.
- After each drop, the assistant checks that the corresponding stack of buds or plants decreased by one. For visible squares it also checks for a change on the map. If stock changes unexpectedly or a drop cannot be confirmed, the assistant stops and alerts you. Review and save the result in the game.

## Cooking Recipe Workbench

Open **Cooking Recipe Workbench** to search and match all **165 cooking recipes** in *Petit Planet* (**44** Simple, **43** Signature, **32** Banquet, **9** Free Cook, **25** Secret, **8** Miracle Feast, and **4** Mystery dishes):

- **Illustrated Cards & Recipe Details**: The three existing tabs and filters remain, with grid/list switching added. Open a recipe for its description, appliance, cooking level or unlock source, stamina, price, buff probability, and proficiency. Extended data covers 146 recipes; the other 19 retain their existing fields and notes. Concrete ingredients for each slot are sorted by price, with the first eight shown initially and an option to expand all. Click an ingredient to return to the cooking list and find recipes using it. Gift recipient portraits open Neighbor details, and related dishes switch directly to their recipe detail.

![Cooking Recipe Workbench: all 165 dishes](../../../images/cooking-workbench-en.png)

- **Recipes & Buffs**:
  - Search by dish name, ingredient, buff, tag, Neighbor, or quest source, and filter across **4** appliances, **7** recipe categories (with live counts), quality tiers, and **8** buff groups (*Fishing Power*, *Light Stealth*, *Mighty Chop*, *Mighty Sow*, *Swift Tilling*, *Spreading Joy*, *Mysterious Flavor*, and stamina-only dishes).
  - Toggle **Normal Ingredients Only** (ideal for AFK fishing rations) or **Unowned Only**, sort by stamina, stamina-per-item efficiency, or base **Dough** price, and check exact buff trigger rates (`40%`, `100%`, etc.) on each card.
- **Pantry Matcher**:
  - Uses a wide two-column layout: pick ingredients or categories you have on the left and inspect cookable dishes live on the right.
  - Infers parent ingredient tags automatically (for example, *Sea Fish* satisfies *Fish* and *Savory*; *Blueberry* satisfies *Blue Fruit*, *Fruit*, and *Veggie*), provides four quick presets (*Fishing Loop*, *Beachcombing Loop*, *Fish + Common Crops*, and *Basic Farm Crops*), filters by `Normal Only (No Purple/Gold)` / `Up to Superior (Purple)` / `Any Quality`, and highlights **Missing Just 1 Ingredient** recipes.

![Pantry Matcher: wide two-column real-time recipe matching](../../../images/cooking-pantry-en.png)

- **Collection**:
  - Tracks unlocked dishes by category and appliance, including a one-click **Select All Basic Recipes** helper stored locally.

## Neighbor Handbook

Open **Neighbor Handbook** to browse ten Neighbors, switch between all, unmet, and met entries, search names, nicknames, or specialties, and use grid/list views or bulk marking for the current results.

Details include gift preferences and tag previews, signature recipes, birthdays, schedules, best-friend outfits, level abilities, bond tasks, and growth rewards. Birthday countdowns use the local calendar date and identify birthdays happening today. Missing schedules are labeled as pending. Open a signature recipe in the cooking workbench, follow a friend relationship to another Neighbor, or open an encounter islet in Starsea exploration.

## Creature Handbook

Open **Creature Handbook** to search **317 creatures and 27 collection sets**, with two views: **Condition Search** and **Planner & Compare**:

- **Condition Search**: Filter by area (including **All areas**, Hexia, Tafa, Starsea exploration, and specific Starsea zones or islets), category (fish, shore, insects), **habitat** (sea, river, high/low lakes, waterfall, intertidal, and insect habitats), collection status, season, time, weather (including clear non-rain/snow weather), and rarity. Switch between **Scenario pool** (includes always-available species) and **Condition-exclusive only**, sort by missing/rarity/price, inspect the live pool summary, and pin any filtered scenario for comparison. Home-planet creatures without an exclusive-planet label are shared by Hexia and Tafa. Grid and list pages show up to 36 entries, and bulk marking applies to all current filtered results.
  - Choose **Game Album** in the **Condition Search** toolbar to browse aquatic, land and shore sets in the game's grouped, default ascending order. Click a set title to collapse or expand it. Wide screens show six slots per row. Narrow layouts and filters keep the original slot numbers and full set progress: for a `???` in row two, column three, look for 09 in that set. The order reflects the Snowfall season and may change. Manual marks and **Sync Album** share the same collection. Switch back to grid or list to restore the previous sort.
  - If **Review names** appears after a scan or replay, check each OCR result and choose at most one suggestion from the same tab. Leave uncertain entries blank. **Apply and recheck** matches the batch again. Overwrite still requires matching counts and confirmation before removals. Choices do not modify the original scan cache. If a scan fails, only selected suggestions from cached names are added, without replacing progress.
  - Incremental sync can ignore a single extra leading or trailing Latin letter (e.g. `z香鱼`) if the remaining name has one exact match on that tab and no competing close match. After a successful scan, optionally remember your choices on this device. Future incremental scans and replays require the same tab, identical OCR text and a still-valid suggestion. Saving is off by default and limited to the last 100 corrections. To switch accounts or correct a mistake, clear corrections and replay. Clearing corrections does not undo saved progress; uncheck any incorrect entries in the handbook. Overwrite ignores both shortcuts.
- **Planner & Compare**: Click **Plan farming & bycatch** on any creature detail or multi-select one or more target creatures (across fish, shore, and insects) in the planner tab to automatically derive viable home-planet scenarios and Starsea islet plans. Rank plans by target coverage, missing bycatch, smallest pool (focused farming), or rare bycatch, inspect co-occurring bycatch with inline collection toggles, and pin up to **3 plans** to compare pool sizes, missing/rare bycatch, average prices, and shared vs. unique species side by side (computed from offline spawn-condition overlap without hidden in-game spawn weights).

Open a creature for its names, rarity, size, price, description, and capture conditions. Restricted seasons, times, and weather receive a highlighted background and must all be satisfied. Collection sets show progress and related creatures; click a member to switch details. Open an encounter islet to enter Starsea exploration with islets containing that creature highlighted.

In **Sync Album**, you can select **Fish**, **Insects** and **Shore** separately. Run a full scan the first time. Later, enable **Skip creature tabs with matching counts** to skip scrolling when two readings of the collected and total counts both match local progress. Equal counts do not guarantee identical entries; disable this after switching accounts or editing records. Overwrite disables skipping. A partial creature scan only adds records.

## Starsea Exploration

Open **Starsea Exploration** to browse **two galaxies, three regions, and 45 islets**: 12 each in Hexia H83, snowy-season Hexia H84, and Tafa T31, plus nine Neighbor encounters. Search islet names, creatures, or specialties, switch between star map, grid, and list, and mark visited islets. Star maps are available for the three mapped regions; Neighbor encounters use cards.

- **Interactive Star Map**: Select a node to inspect its islet or a gate to switch regions. Arriving from a creature detail highlights matching islets, with an option to clear the highlight. H84 coordinates are still being organized; use the in-game map as the authority.
- **Islet Details & Links**: Inspect unlock prerequisites, creatures, relevant items from the 167-specialty catalog, recommended companions, tier ratios, similar islets, and galaxy notes. Highlight a creature on the map or open its detail, open a specialty flower's color detail, or open a companion's Neighbor profile. Experts appear before enthusiasts. Tier ratios follow the available source data, and unverified entries carry a notice.

## Local Progress & Save Warnings

The current client or browser stores collection marks, board inventory, the simulation slider limit and layout settings locally. These records do not read game progress or sync between devices. Continuing with the same client profile or browser origin preserves access to the existing records. Clearing site data or changing profiles or devices may make them unavailable. Normal updates retain the existing keys and the legacy recipe and flower ID migrations.

| Local storage key | Contents |
| --- | --- |
| `maapetit-cuisine-owned-v1` | Unlocked recipes |
| `maapetit-flower-owned-v1` | Owned flower colors |
| `maapetit-flower-max-count-v1` | Layout plant-limit preference |
| `maapetit-flower-inventory-v1` | Flower counts shared by the Breeding Board and the solver |
| `maapetit-flower-plan-v1` | Selected flower family, target colors, priorities and terrain |
| `maapetit-crop-owned-v1` | Collected crop fruits |
| `maapetit-crop-meta-v1` | Planting level and Dream King pity counters |
| `maapetit-neighbor-met-v1` | Met Neighbors |
| `maapetit-creature-owned-v1` | Collected creatures |
| `maapetit-starsea-visited-v1` | Visited islets |

If saving fails, a warning appears at the top of the workbench. Current marks remain visible in memory but may not survive closing or refreshing. Check that local storage is allowed in the client or browser; a visible mark alone does not confirm that it was saved.
