# Auto-Cooking

**Auto-Cooking** batch-cooks a selected dish at any stove while letting you choose the maximum ingredient quality allowed for the run.

## Starting a Batch Run

1. Open **Add Task -> Fishing & Cooking** and add **Auto-Cooking** to your current tab.
2. Expand the task options to set the ingredient quality, batch size, and round limit.
   - **Ingredient Quality Range**: `White Only (Normal)`, `Blue & Below (Default)`, `Purple & Below`, or `Gold & Below`
   - **Auto-Max Batch Quantity per Round (5x)** is on by default. Turn it off to use the quantity shown in the game at the start of each round.
   - **Max Cooking Rounds**: `Unlimited (stop when out of mats or quality exceeds limit)` (default), or `5`, `10`, `20`, `50` rounds
3. Inside *Petit Planet*, interact with a stove to open the cooking screen and click the recipe you want to make.
4. Check **Auto-Cooking** in MaaPetit and click **Start Tasks** (default hotkey `F10`).

## Continuous Cooking Flow

- **Batch size** — With auto-max enabled, MaaPetit tries to cook as many portions as the available ingredients allow, up to 5 per round. It drags the slider to the right and uses `+` if dragging is unavailable or falls short. After adjusting the quantity, it checks the ingredient slots again before cooking.
- **Auto-save Miracle Feast Screenshots**: Off by default. The task looks for the tilted fork beside the Chinese or English result title. It also recognizes the English title if the fork is obscured. When it detects a Miracle Feast, the task waits 1.5 seconds and saves one PNG at the original game resolution. If the original size is unavailable, it takes a regular screenshot after the same pause. In 16:10 fullscreen mode, screenshots exclude any black bars above and below the game. UID masking is on by default. Leave the folder blank to use `config/cooking_screenshots/miracle_feast/`.
- **Fast cutscene & settlement skipping**: After each round starts, the agent skips the cooking animation, clears the dish and mastery summary screen, closes the *Item Obtained* popup, and returns to the recipe screen for the next round.

## Ingredient Quality Range & Confirmation Handling

Game stoves automatically fill ingredient slots with higher-rarity items once lower-rarity stacks run dry. Auto-Cooking enforces your chosen quality cap on every round:

1. **Two-Frame Slot Quality Verification**: Before clicking *Start Cooking*, MaaPetit samples the quality background color of every active ingredient slot on the right across two consecutive frames. If any slot exceeds your chosen quality cap—or shows an ambiguous/occluded background—the task halts immediately without starting the stove.
2. **High-Quality Confirmation Popup Handling**: When the game opens the *"This cooking session will use high-quality ingredients. Confirm?"* dialog:
   - Under **White Only (Normal)** or **Blue & Below (Default)**, MaaPetit immediately clicks **Cancel** and stops safely (also catching mixed stacks in multi-portion batches).
   - Under **Purple & Below** or **Gold & Below**, MaaPetit automatically clicks **Start Cooking** inside the popup to continue cooking.

> [!NOTE]
> With **Purple & Below**, the game may fill a shortfall in a multi-portion batch with gold ingredients. MaaPetit automatically accepts the same confirmation for both qualities. To reduce this risk, turn off **Auto-Max Batch Quantity per Round (5x)** and select **1 portion** in the game before starting.

> [!TIP]
> Looking for high-stamina dishes that require zero rare ingredients for AFK fishing? Open **Cooking Recipe Workbench -> Pantry Matcher**, pick the **Fishing Loop** preset, and keep **Ingredient Quality** set to `Normal Only (No Purple/Gold)`.

## Shop Bulk Buy Ingredients

When stocking up on Meat, Egg, and Milk in the grocery shop before a batch cooking session, add `shop_bulk_buy` (**Shop Bulk Buy Ingredients**) from **Add Task -> Fishing & Cooking**:

1. Open the grocery shop screen (on the **Groceries** tab) in *Petit Planet*.
2. Expand the task options in MaaPetit:
   - **Ingredients to Buy** (`ShopBuy_Items`): Check any combination of `Meat`, `Egg`, and `Milk` (all three selected by default).
   - **Loops Per Ingredient** (`ShopBuy_Loops`): Pick `5`, `10` (default), `20`, `30`, `50`, or `Custom Loop Count` (`1` to `999`). Each loop drags the quantity slider to maximum (10 units), confirms the purchase, and dismisses the *Item Obtained* overlay.
3. Every round strictly verifies the dialog header (*Purchase Item*), preview icon, exact item name, gold coin total bar, and max slider state before clicking Buy. If a non-grocery tab, forbidden keyword (such as recharge/exchange/insufficient funds), or unconfirmed settlement is detected, MaaPetit cancels safely and aborts cleanly with an error status.

## Recipe discovery and hints

Choose **Recipe discovery and hints** under **Add Task**. Open the cooking screen and choose the display profile that matches your resolution and window mode. Keep the game in the foreground during automation.

- **Overlay only** shows appliance, ingredient and quality hints in the regular catalog and ingredient picker without clicking or consuming ingredients.
- **Unlock selected recipe** picks ingredients and attempts to cook the selected unmastered recipe once.
- **Unlock recipes in batches** scrolls through the regular catalog and clicks only unmastered cards.
- **Batch free cooking** starts in the regular catalog or free cooking. The first run scans recipes before checking inventory by category. The planner supports up to three slots. Use the regular catalog for four-slot recipes.

Automatic modes consume ingredients. Both the quality cap and permission to use purple or gold ingredients apply. Reserves apply to each star rating separately before available quantities of the same ingredient and quality are added together. A clearly blank quantity counts as one. Unreadable quantities are skipped. For fish slots without a quality requirement, white and blue fish take priority. Purple or gold fish are used within your settings only after confirming that no eligible lower-quality fish remain above the reserve. Every click on **Start Cooking** counts as an attempt, including submissions rejected by the appliance.

Free cooking reuses local records for each account. The initial scan records both mastered and pending recipes. Only confirmed pending dishes from the regular catalog are eligible. If a reward is collected without a confirmed unlock, the attempt stays recorded. Cooking continues once the free cooking screen returns with empty slots. Enable **Rescan before free cooking** after unlocking recipes manually or increasing your cooking level. Free-cooking exclusives rely on local history, so manually prepared dishes may repeat. An interrupted scan preserves the previous pending list. A completed scan allows retries for recipes confirmed as unmastered. Unverified recipes keep their duplicate protection. If the first page is unreadable, check the display profile and include the capture size and a screenshot with the UID hidden in your report.
