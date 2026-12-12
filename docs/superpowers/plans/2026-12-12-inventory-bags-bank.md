# Inventory: Bags and Bank (Stage 2, first part) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The addon saves what every character carries in their bags and bank. The server imports it, and a new `get_inventory` tool answers "what do I have, where, and what is it worth".

**Architecture:**
- **Addon.** The pure rules live in a new `Inventory.lua`: which container ids to read, how to encode a snapshot, and how to replace one. The WoW glue lives in a new `InventoryRecord.lua`. It reads the bags on login, on bag changes (throttled) and on logout, and reads the bank only while it is open. It saves one entry per character and location in `WOWFOREVERMCP_DB.inventory`. The save format stays version 2.
- **Server.** `gameImport.ts` parses the entries and replaces each character's snapshot in two new `ah_inventory*` tables, which `SalesTables` owns. `get_inventory` (in a new `inventoryTools.ts`) values each stack at the latest median on that character's faction house.

**Tech Stack:**
- Lua 5.1 (WoW Forever, Interface 16001), tested under fengari.
- TypeScript on Node 22.13+, with `node:sqlite`, `node:test` and zod.
- The tray script is PowerShell 5.1.

**Spec:** `docs/superpowers/specs/2026-11-16-sales-and-inventory-design.md`, section "Stage 2 — inventory on every character", plus Anti-goals and "Decided by the user". Read it.
- **This plan builds:** bags and bank capture, storage, and `get_inventory`.
- **Left for a later plan (the user chose "bags plus bank"):**
  - Mail contents. They need the mailbox read from stage 1b, whose addon glue (`SalesRecord.lua`) was never built.
  - "On hand / on alts / to buy" in `find_crafting_profit` and `plan_profession_leveling`.

## Global Constraints

- **Lua 5.1:** no `goto` and no `//`. Whole numbers go through `string.format("%.0f", n)`. Every WoW value goes through `Plain()` before it is compared or used in arithmetic.
- **The addon only reads.** Never call `PickupContainerItem`, `UseContainerItem`, `C_Container.UseContainerItem`, `SplitContainerItem`, or anything else that moves, uses or opens. Every event handler runs in `pcall`.
- **Save format:** `WOWFOREVERMCP_DB.version` stays `2`, with one new additive key, `inventory`. The server still accepts {1, 2}.
- **Signature tag:** the import's file signature tag goes from `f4` to `f5`, so every save file is read once more.
- **Snapshots, not history (spec):** the newest snapshot per character and location replaces the old one, and history isn't kept. On the server, a snapshot that is not newer than the stored one changes nothing.
- **Locations:** exactly `"bags"` and `"bank"`. The reagent bank (when the client has one) counts as `bank`, and a reagent bag counts as `bags`.
- **Storage:** the `ah_inventory` and `ah_inventory_views` tables are created in `SALES_DDL` and are **not** in `OUR_TABLES`, so a schema bump never drops them. `SCHEMA_VERSION` doesn't change.
- **Item keys:** `WFM.VariantKey(itemID, link)`, the same function scans use, so a bag key matches a price key. Gear versions stay apart.
- **No owned item priced at zero (spec anti-goal):**
  - An item with no price on its house has `value: null`.
  - Totals count it in `unpriced_items`, never as 0.
- **Alts apart (spec anti-goal):** every count names its character and location. Nothing is merged across characters without the per-character rows beside it.
- **No new npm dependencies.** `tray/tray.ps1` stays ASCII only (`/^[\x00-\x7F]*$/`); the middle dot is `$Dot`.
- **Addon copy (exact):**
  - Window line: `Inventory: bags 2 min ago · bank not seen yet`. Ages come from `WFM.WindowAge`; a location never read is `not seen yet`.
  - Settings box: `Record my bags and bank`, setting `recordInventory`, default `true`.
- **Tool copy (exact):**
  - Note: `bags are as of each character's last /reload or logout; bank as of their last bank visit`
  - Note: `value: each stack at the latest median on that character's faction house; items with no price there are counted in unpriced_items, never as 0`
  - Empty: `status: "no inventory yet"`, with note `update the addon (npm run install-addon), log in on each character, and /reload; open the bank once to record it`
- **Tests:**
  - Everything: `npm test`.
  - One file: `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/<name>.test.js`.
- **Never open `.cache/auction.db`** while executing. Tests use temp DBs.

## Review Focus

1. **The bank read while it is closed.** Bank bags report 0 slots when the bank is closed, so a read at logout or in town would save an empty bank and wipe the real one.
   - The glue reads the bank only between `BANKFRAME_OPENED` and `BANKFRAME_CLOSED`.
   - `WFM.InventoryData` returns nil when it read 0 slots, and nil is never saved.
   - Tests: Task 1, `a read of 0 slots saves nothing; empty bags with slots save an empty snapshot`.
2. **An older save file landing after a newer one.** For example, two accounts' files, or a backup restored. The older snapshot must not replace the newer one.
   - Test: Task 3, `replaceInventory keeps the newer snapshot`.
3. **Two accounts with the same first name, or one character's bags and bank.** These stay four separate views, never merged.
   - Test: Task 3, `accounts, characters and locations stay apart`.
4. **A gear version in the bags.** `Jazeraint Chestguard of the Defender` is valued at its own key's median, not the base item's.
   - Tests: Task 2 (the key round-trips) and Task 6 (it is valued by its own key).
5. **Soulbound or never-listed items, and an alt on the other faction.**
   - An item with no median has `value: null` and is counted in `unpriced_items`.
   - A Horde alt's stack is valued on the Horde house even when the default character is Alliance.
   - Test: Task 6, `unpriced items are null and counted apart; each character is valued on their own house`.

---

### Task 1: Pure Lua: container ids, snapshot encoding, replace, window line, settings

**Files:**
- Create: `addon/WoWForeverMCP/Inventory.lua`. It goes in the `.toc` after `Sales.lua`; it needs `Encode.lua`'s `WFM.VariantKey`.
- Modify: `addon/WoWForeverMCP/Settings.lua`:
  - `DefaultSettings` gains `recordInventory = true`.
  - `NormalizeSettings`' boolean list gains `"recordInventory"`.
  - `UpgradeDB`'s table list gains `"inventory"`.
  - `WindowLines` gains the inventory line.
- Test: `src/auction/gameFormat.test.ts`:
  - `runSettings` also loads `Inventory.lua`, after `Sales.lua`.
  - The `.toc` list expectation becomes `["Encode.lua", "Settings.lua", "Cheapest.lua", "Sales.lua", "Inventory.lua", "Core.lua", "Spike.lua", "InventoryRecord.lua", "Window.lua", "Minimap.lua", "Options.lua"]`. `InventoryRecord.lua` itself arrives in Task 4; update the list there, not here.

**Interfaces:**
- Produces (pure, no WoW calls):
  - **`WFM.ContainerIDs(g)` → `{ bags = { ids }, bank = { ids } }`.**
    - `g` has the game's globals as fields, any of them nil: `BACKPACK_CONTAINER` (default 0), `NUM_BAG_SLOTS` (4), `NUM_REAGENTBAG_SLOTS` (0), `BANK_CONTAINER` (-1), `NUM_BANKBAGSLOTS` (6) and `REAGENTBANK_CONTAINER` (nil, meaning none).
    - Let `n = NUM_BAG_SLOTS + NUM_REAGENTBAG_SLOTS`.
    - `bags` = backpack, then 1..n.
    - `bank` = `BANK_CONTAINER`, then n+1 .. n+`NUM_BANKBAGSLOTS`, then `REAGENTBANK_CONTAINER` when it is a number.
  - **`WFM.InventoryData(slots, totalSlots)` → string or nil.**
    - `slots` is a list of `{ itemID, count, link }`.
    - It returns nil when `totalSlots <= 0`.
    - It skips a slot with no `itemID` or with `count < 1`.
    - It sums counts per `WFM.VariantKey(itemID, link)` and sorts by key (plain string order).
    - Entries are `key|count`, joined by `;`. An empty result is `""`.
  - **`WFM.PutInventory(list, entry)` → boolean.**
    - `entry` is `{ character, location, at, faction, region, ruleset, data }`.
    - It replaces the list's entry with the same `character` and `location`, or appends one.
    - It returns true when there was no entry before, or the stored `data` differs.
  - **`WFM.WindowLines(info)`:** when `info.inventory` (`{ bagsAt, bankAt }`, either nil) is given, it adds `Inventory: bags <age> · bank <age>` right after the `Unsent` line and any `Sales record` line. `<age>` is `WFM.WindowAge(now - at)`, or `not seen yet`.

- [ ] **Step 1: Write the failing tests:**
  - **`ContainerIDs reads the game's globals with classic defaults`:**
    - `{}` → bags `0,1,2,3,4`, bank `-1,5,6,7,8,9,10`.
    - `{ NUM_REAGENTBAG_SLOTS = 1, NUM_BANKBAGSLOTS = 7, REAGENTBANK_CONTAINER = -3 }` → bags `0,1,2,3,4,5`, bank `-1,6,7,8,9,10,11,12,-3`.
  - **`InventoryData sums stacks per version key, sorted`:**
    - Copper Bar in two stacks (20 and 5), plus a chestguard whose link carries bonus ids `12742, 12701` → `"2840|25;9000:12701.12742|1"`.
    - Use an item string in the same format as the `VariantKey` test.
  - **`a read of 0 slots saves nothing; empty bags with slots save an empty snapshot`** (Review Focus 1):
    - `InventoryData({}, 0)` → nil.
    - `InventoryData({}, 16)` → `""`.
  - **`PutInventory replaces one character's location and says when it changed`:**
    - Put Hero/bags → true. The same data again → false, with `at` updated.
    - New data → true, and the list still has 1 entry.
    - Hero/bank → true, giving 2 entries. Other/bags → true, giving 3.
  - **`WindowLines adds the inventory line only when given`:**
    - With `inventory = { bagsAt = now - 120 }`, the line is `Inventory: bags 2 min ago · bank not seen yet`.
    - With `salesNew` also given, the inventory line comes after the sales line.
    - Without it, the existing expectations don't change.
  - **`UpgradeDB adds the inventory table and keeps the rest`**, and **`NormalizeSettings` defaults `recordInventory` to true** (extend the existing defaults test).
- [ ] **Step 2: Run the gameFormat tests.** Expected: FAIL (`ContainerIDs` is nil).
- [ ] **Step 3: Implement** `Inventory.lua` and the `Settings.lua` changes. Add `Inventory.lua` to the `.toc` after `Sales.lua`, and update the `.toc` list test to match, without `InventoryRecord.lua` yet.
- [ ] **Step 4: Run the gameFormat tests.** Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: addon's pure inventory rules: container ids, snapshot encoding, replace"`

### Task 2: Parse the inventory (save format 2, additive key)

**Files:**
- Modify: `src/auction/gameFormat.ts`
- Test: `src/auction/gameFormat.test.ts`

**Interfaces:**
- Consumes: Task 1's entry shape and data encoding.
- Produces:
  - `export interface GameInventoryRecord { character: string; location: string; at: number; faction: string; region: string; ruleset: string; data: string }`.
  - `ParsedSavedVariables` gains `inventory: GameInventoryRecord[]`, read with `tables(db["inventory"])`.
  - `export interface InventoryItem { itemKey: string; itemId: number; count: number }`.
  - `export function decodeInventoryData(data: string): InventoryItem[]`:
    - `""` gives `[]`.
    - It splits on `;` then `|`, with `itemId = parseInt(itemKey, 10)`.
    - It drops entries whose `itemId` or `count` is not finite or whose count is < 1.

- [ ] **Step 1: Write the failing tests:**
  - **`a v2 file with inventory parses it`:** a fixture with one bags and one bank entry gives both, with their fields.
  - **`a file without inventory gives an empty list`:** the existing v2 fixture gives `inventory: []`.
  - **`decodeInventoryData decodes rows and drops broken ones`:** `"2840|25;9000:12701.12742|1;x|3;2841|0"` → two rows. The second has `itemKey "9000:12701.12742"` and `itemId 9000`.
  - **`a Lua inventory snapshot round-trips`** (Review Focus 4): Lua `WFM.InventoryData` output, then `decodeInventoryData`, gives the same keys. The gear key equals the server's `variantKey` for the same bonus ids.
- [ ] **Step 2: Run the gameFormat tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the gameFormat tests.** Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: parse the addon's bag and bank snapshots"`

### Task 3: Store the snapshots

**Files:**
- Modify: `src/auction/salesStore.ts`:
  - Add to `SALES_DDL`.
  - Add the methods on `SalesTables`.
- Test: `src/auction/salesStore.test.ts`

**Interfaces:**
- Consumes: `InventoryItem` (Task 2).
- Produces:
  - **DDL:**
    - `ah_inventory_views (account TEXT, character TEXT, location TEXT, house INTEGER, at_s INTEGER, PRIMARY KEY (account, character, location)) WITHOUT ROWID`.
    - `ah_inventory (account TEXT, character TEXT, location TEXT, item_key TEXT, item_id INTEGER, count INTEGER, PRIMARY KEY (account, character, location, item_key)) WITHOUT ROWID`.
    - Every column is `NOT NULL`.
  - **`export type InventoryLocation = "bags" | "bank"`.**
  - **`replaceInventory(account: string, character: string, location: InventoryLocation, house: number, atMs: number, items: InventoryItem[]): boolean`:**
    - It works like `replaceOwned`, in one transaction.
    - It returns false when the stored view's `at_s` is the same or newer.
    - Otherwise it upserts the view (house included), deletes that view's rows, inserts the new rows, calls `onWrite()`, and returns true.
    - An empty `items` keeps the view with no rows (the bags really are empty).
  - **`inventory(): { account: string; character: string; location: InventoryLocation; house: number; atMs: number; items: InventoryItem[] }[]`:** sorted by account, character, then location.

- [ ] **Step 1: Write the failing tests:**
  - **`replaceInventory keeps the newer snapshot`** (Review Focus 2):
    - Save at T0, then at T0 + 1 h with other items. That gives the newer items, and both calls return true.
    - Saving T0's items again returns false and leaves the newer items.
  - **`an empty snapshot keeps its view and time`:** the view is listed with `items: []`.
  - **`accounts, characters and locations stay apart`** (Review Focus 3): `acc1/Hero/bags`, `acc1/Hero/bank`, `acc2/Hero/bags` and `acc1/Alt/bags` give four views, each with its own items.
  - **`inventory tables survive a schema rebuild`:** extend the existing `sales tables survive a schema rebuild` test.
  - **`writes bump the change stamp; a no-op does not`:** extend the existing test.
- [ ] **Step 2: Run the salesStore tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the salesStore tests.** Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: store each character's newest bag and bank snapshot"`

### Task 4: Addon glue: read bags and bank, send, status, `/wf bags`

**Files:**
- Create: `addon/WoWForeverMCP/InventoryRecord.lua`. It goes in the `.toc` after `Spike.lua`; update the `.toc` list test to Task 1's full list.
- Modify: `addon/WoWForeverMCP/Core.lua`:
  - Expose `WFM.RecordMeta = NewRecordMeta` and `WFM.DB = function() return db end`.
  - `WFM.UnsentCount()` adds `1` when `WFM.InventoryUnsent and WFM.InventoryUnsent()`.
  - `WFM.WindowStatusLines()` passes `inventory = WFM.InventoryAges and WFM.InventoryAges() or nil` when `db.settings.recordInventory` is on.
  - The `/wf` dispatch gains `elseif cmd == "bags" then WFM.BagsCommand()`.
- Modify: `addon/WoWForeverMCP/Options.lua`:
  - Add `CheckBox(minimapBox, "Record my bags and bank", "recordInventory")`.
  - Whatever was anchored below `minimapBox` is anchored below the new box instead.
- Test: `src/auction/gameFormat.test.ts` (the compile test and the `.toc` list).

**Interfaces:**
- Consumes: Task 1's functions, plus `WFM.RecordMeta()` for `character`, `region`, `ruleset` and `playerFaction`.
- Produces the save-file entries Task 2 parses. Each one is `{ character, location, at = time(), faction = playerFaction, region, ruleset, data }`, stored with `WFM.PutInventory(db.inventory, entry)`.
- Produces for Core:
  - `WFM.InventoryUnsent()`: true once any `PutInventory` this session returned true.
  - `WFM.InventoryAges()`: `{ bagsAt, bankAt }` of this character's entries.
  - `WFM.BagsCommand()`.

**Behavior.** Nothing runs when `recordInventory` is off. Every handler runs in `pcall`, and the last error is kept for `/wf bags`.

- **Reading a location.**
  - For each id in `WFM.ContainerIDs(_G)[location]`:
    - The slot count comes from `C_Container.GetContainerNumSlots`, falling back to the global `GetContainerNumSlots`.
    - Each slot is read with `C_Container.GetContainerItemInfo(bag, slot)`, which gives a table: `itemID`, `stackCount` and `hyperlink`.
    - The fallback is the legacy global `GetContainerItemInfo`. From its multiple returns, take the count (2nd), the link (7th) and the itemID (10th). When the itemID is missing, take it from the link's `item:(%d+)`.
  - Then `WFM.InventoryData(slots, totalSlots)`. A nil result saves nothing.
- **Bags.**
  - Read on `PLAYER_ENTERING_WORLD` and on `PLAYER_LOGOUT`. WoW writes the save file right after logout, so a `/reload` always saves the bags as they are.
  - On `BAG_UPDATE_DELAYED`, schedule one read 2 s later with `C_Timer.After`. Another event inside those 2 s adds no second read.
- **Bank.**
  - `BANKFRAME_OPENED` sets `bankOpen = true` and reads the bank and the bags.
  - While `bankOpen`, `PLAYERBANKSLOTS_CHANGED` and the throttled `BAG_UPDATE_DELAYED` read the bank too.
  - `BANKFRAME_CLOSED` sets `bankOpen = false`.
  - The bank is never read at any other time (Review Focus 1).
- **`/wf bags`** prints:
  - for each location, the container ids with their slot counts and the number of distinct items read;
  - when each location was last saved for this character;
  - which read API was used (`C_Container` or `legacy`);
  - the last error.

  This is the in-game check that the client's container ids are right.
- **Events:** register them in this file's own frame, the same way `Core.lua` registers its events. An event the client doesn't know is noted for `/wf bags`, not raised.

- [ ] **Step 1: Implement** `InventoryRecord.lua` and the `Core.lua` and `Options.lua` changes, and update the `.toc` and the list test.
- [ ] **Step 2: Run `npm test`.** Expected: all PASS, including `every addon Lua file listed in the .toc compiles`.
- [ ] **Step 3: Commit:** `git commit -m "feat: addon records each character's bags and bank"`
- [ ] **Step 4: In-game check (the user):**
  1. Run `npm run build && npm run install-addon`, then `/reload`.
  2. `/wf bags` lists bags 0–4 with their slot counts, and a non-zero item count.
  3. Open the bank. `/wf bags` now shows a bank save time.
  4. Move an item, close the bank and `/reload`.
  5. The save file's `inventory` has `bags` and `bank` entries for the character, and the bank entry still holds its items.

### Task 5: Import the snapshots; the tray line

**Files:**
- Modify: `src/auction/gameImport.ts`:
  - Add `importInventory`.
  - `GameImportResult` gains `inventory: number`.
  - The `fileSig` tag goes to `f5`; update its comment.
- Modify:
  - `src/auction/tray.ts`: `gameImportSummary` gains `inventory: r.inventory`.
  - `tray/tray.ps1`: when `$s.inventory` is above 0, log `Imported bags and bank $Dot {0} snapshots`. An older `collect.js` prints none, so guard it with `$null -ne`.
- Test:
  - `src/auction/gameImport.test.ts`
  - `src/auction/tray.test.ts`

**Interfaces:**
- Consumes:
  - From Task 2: `GameInventoryRecord` and `decodeInventoryData`.
  - From Task 3: `replaceInventory`.
  - From the existing code: `salesHouse` and `guarded`, both inside `importGameScans`.
- Produces **`importInventory(account, rec)`** inside `importGameScans`, called for each `parsed.inventory` entry after `importOwned`:
  - The skip key is `` `inventory:${character}:${location}` ``.
  - It skips with `"inventory record is incomplete; not imported"` when `character` is empty, `at` is not a number, `location` is not `bags`/`bank`, or `data` is not a string.
  - The house is `salesHouse(rec.faction, rec.region, rec.ruleset)`, and a string result is skipped with that reason.
  - It saves through `guarded`, and each `replaceInventory` that returns true counts in `result.inventory`.

- [ ] **Step 1: Write the failing tests:**
  - **`imports bags and bank into the character's faction house`:**
    - A file with Horde `bags` and `bank` entries gives two views on the Horde house, and `result.inventory === 2`.
    - The same file again gives `inventory === 0`.
  - **`a newer file's snapshot replaces the bags; an older one doesn't`.**
  - **`a bad inventory record is skipped with its reason; the file's other records still import`:** cover `location = "mail"` and a missing `at`.
  - **`a file already read as f4 is read again once`:** follow the existing f2 test.
  - **tray:** `gameImportSummary` includes `inventory`.
- [ ] **Step 2: Run the gameImport and tray tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the import and the tray line.
- [ ] **Step 4: Run `npm test`.** Expected: all PASS. Also check that `tray/tray.ps1` is still ASCII only:

  ```bash
  node -e "process.exit(/^[\x00-\x7F]*$/.test(require('fs').readFileSync('tray/tray.ps1','utf8'))?0:1)"
  ```
- [ ] **Step 5: Commit:** `git commit -m "feat: import bag and bank snapshots"`

### Task 6: `get_inventory`

**Files:**
- Create: `src/auction/inventoryTools.ts`
- Modify:
  - `src/auction/salesTools.ts`: export `itemMatcher`.
  - `src/auction/tools.ts`: call `registerInventoryTools(tool, deps)` beside `registerSalesTools`.
  - `README.md`: add a `get_inventory` row to the auction tools table, with "Try asking: *What's in my bags and bank, and what's it worth?*".
- Test: `src/auction/inventoryTools.test.ts` (new)

**Interfaces:**
- Consumes:
  - From Task 3: `inventory()`.
  - From the existing code: `store.latest(house, keys)` (its `median`), `deps.items.names(ids)`, `loadSuffixes` + `variantLabel`, `fmt.money`, and `itemMatcher`.
- Produces **`export async function getInventory(deps: AuctionDeps, args: InventoryArgs): Promise<unknown>`**, where `InventoryArgs = { item?: number | string; character?: string; location?: "bags" | "bank"; limit?: number }`:
  - `character` is a first name, case-insensitive.
  - `limit` defaults to 50 and is at most 500.
- **Its output:**
  - `snapshots`: `[{ character, location, house, as_of (ISO), age_hours (1 decimal) }]`. These are the views left after the character and location filters.
  - `items`: `[{ item_id, item_key, name, version, total, total_value, where: [{ character, location, count, value }] }]`.
    - `version` comes from `variantLabel`, and `"base"` is left out.
    - Each `where` row has `value = count × latest median of item_key on that view's house` as `fmt.money`, or null when there is no row or the median is ≤ 0.
    - `total_value` is the sum of the non-null values, or null when every row is null.
  - Sorting: by `total_value`, highest first (null last), then by name. Cut to `limit`, with `truncated: true` when it was cut.
  - Then `total_value` (the shown items), `unpriced_items` (how many shown items have any null value), and `notes` (the two exact notes from Global Constraints).
  - With no views at all: `{ status: "no inventory yet", notes: [<the exact empty note>] }`.
- Produces **`registerInventoryTools(tool: ToolFn, deps: AuctionDeps)`**, which registers `get_inventory`:
  - Description: "Your characters' bags and bank from the in-game addon: counts per character and location, how old each snapshot is, and what each stack is worth at the latest median on that character's faction house."
  - zod: `item` (int or string), `character` (string), `location` (enum `bags`/`bank`), `limit` (int, 1–500). All are optional.

- [ ] **Step 1: Write the failing tests**, using a temp store with ladders saved for two houses:
  - **`counts per character and location, valued at the latest median, highest first`.**
  - **`a gear version is valued by its own key`** (Review Focus 4): the bag key `9000:12701.12742` takes that key's median, not `9000`'s.
  - **`unpriced items are null and counted apart; each character is valued on their own house`** (Review Focus 5):
    - A soulbound item has `value: null`, is counted in `unpriced_items` and adds nothing to `total_value`.
    - The Horde alt's stack uses the Horde house's median.
  - **`filters by item, character and location; limit truncates`.**
  - **`no inventory yet`** gives the exact empty status and note.
- [ ] **Step 2: Run the inventoryTools tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the tool, its registration and the README row.
- [ ] **Step 4: Run `npm test`.** Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: get_inventory"`

## After all tasks: in-game check (the user)

1. Run `npm run build && npm run install-addon`. Log in on two characters, ideally one of them on the other faction. On each, open the bank once and `/reload`.
2. The WF window shows `Inventory: bags … · bank …`.
3. The tray logs `Imported bags and bank · N snapshots`.
4. Ask Claude "What's in my bags and bank, and what's it worth?". Each character's bags and bank are listed apart, with snapshot ages, and soulbound items show up as unpriced.
