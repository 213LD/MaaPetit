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
  - Offers one-click **Low-Cost Fertilizer Presets** (such as zero-rare normal crop + weed combos or withered-seedling fills) and shows the actual yield, fermentation time, and overflow points.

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
  - Solves layouts under two space modes: **Open Ground (Count-First)** (compact footprint with a 1-tile open-grass margin reminder) and **Custom Terrain** (paintable obstacles for rivers, cliffs, or paths, switchable between `Open Grass Edge` and `Walled Edge`, plus a manual plant brush).
  - **Set Parent Counts** starts with the counts from the Breeding Board. Enter a number or drag a slider to preview a layout. Select **Revert** to discard your edits. Only **Save to Breeding Board** updates the edited parents in the current family. **Max** defaults to 50 and can be set from 4 to 300. It limits each parent color in a simulation or the total for automatic splits. If stock exceeds the limit, the calculator shows the affected colors and their actual counts. Raise **Max** to use the full stock. Lowering it leaves board inventory intact. The board holds up to 99 plants per color.
  - Parents with zero plants are excluded from the layout. Targets with missing parents stay selected and rejoin the layout once there are enough plants. Self-crosses require two plants of the same color. You can also use **Auto Split Total** or **Fill Space** on custom terrain.
  - Toggle **Strictly forbid byproduct self-crosses** to eliminate same-color parent interference, view blocked-plant warnings (plants lacking an empty tile in their 3×3 neighborhood), and compare next-day target bud probability distributions.
  - Click a result on the breeding chart to select a single recipe. Use the plus and checkmark buttons next to the results to add or remove targets.
  - **Target priority** appears when you select multiple recipes. **Quality first** ranks the target colors by gold, purple, blue, then common. Ties share priority. Use **Custom** and the up and down arrows to reorder targets, or **Balanced** to give them equal priority. The list shows total checks per target. The × number on a tile counts checks for that plant.
  - If recipes share a parent and the other parents cannot cross with one another, higher-priority targets get the positions with more checks. If the garden cannot fit all the requested parents, the solver reserves one spot per target in priority order, then fills remaining spots by priority. For example, to grow more Frostwhite, give its Ice Blue parents the open positions with the most white neighbors. For chains and other complex combinations, the solver compares the selected objective, total checks and byproducts before using target priority to break ties. When editing manually, recalculate to apply the new order to the grid.
  - The solver defaults to **Max Target Checks**. If you select **Max Expected Yield**, the solver keeps that choice the next time you open it.
  - Switching back to a flower family restores its selected recipes, target priority mode and custom order. All families share the solver objective, terrain and obstacles. Editing a color on the board updates only that color in the layout and keeps trial counts for other colors. Reopening the workbench clears hand-placed plants and unsaved counts and recalculates the layout from board inventory. Switching pages keeps the strict byproduct setting, watering counts and base rate for the current session.
- **Collection**:
  - Locally tracks unlocked base seeds and hybrid colors across all 14 flower families.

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

- **Condition Search**: Filter by area (including **All areas**, Hexia, Tafa, Starsea exploration, and specific Starsea zones or islets), category (fish, shore, insects), **habitat** (sea, river, high/low lakes, waterfall, intertidal, and insect habitats), collection status, season, time, weather (including clear non-rain/snow weather), and rarity. Switch between **Scenario pool** (includes always-available species) and **Condition-exclusive only**, sort by missing/rarity/price, inspect the live pool summary, and pin any filtered scenario for comparison. Home-planet creatures without an exclusive-planet label are shared by Hexia and Tafa. Each page shows up to 36 entries, and bulk marking applies to all current filtered results.
- **Planner & Compare**: Click **Plan farming & bycatch** on any creature detail or multi-select one or more target creatures (across fish, shore, and insects) in the planner tab to automatically derive viable home-planet scenarios and Starsea islet plans. Rank plans by target coverage, missing bycatch, smallest pool (focused farming), or rare bycatch, inspect co-occurring bycatch with inline collection toggles, and pin up to **3 plans** to compare pool sizes, missing/rare bycatch, average prices, and shared vs. unique species side by side (computed from offline spawn-condition overlap without hidden in-game spawn weights).

Open a creature for its names, rarity, size, price, description, and capture conditions. Restricted seasons, times, and weather receive a highlighted background and must all be satisfied. Collection sets show progress and related creatures; click a member to switch details. Open an encounter islet to enter Starsea exploration with islets containing that creature highlighted.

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
