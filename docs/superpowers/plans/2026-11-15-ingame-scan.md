# In-game AH Scan Companion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A WoW: Forever addon scans the auction house in game. After `/wf send` (a UI reload), the tray and the MCP tools import that scan, so prices and deals reflect listings from moments ago.

**Architecture:**
- **Addon:** a pure-Lua addon (`addon/WoWForeverMCP/`) aggregates a full `ReplicateItems` copy into price steps per variant key and keeps the last 3 scans in its SavedVariables.
- **Import:** Node reads that file with a small Lua-table-literal reader, maps each scan to one house, and stores it in new `game_*` tables beside the Blizzard tables.
- **Store queries:** they pick the newest source for current prices, and count at most one observation per item per clock hour for baselines.

**Tech Stack:**
- Node ≥ 22.13 with `node:sqlite` and `node:test`, TypeScript.
- Lua 5.1 (the WoW client), tested in Node through `fengari` (pure-JS Lua VM, dev-only).
- PowerShell 5.1 for the tray.

**Spec:** `docs/superpowers/specs/2026-11-15-ingame-scan-design.md`

## Global Constraints

- Node side: no native dependencies and no Lua parser dependency. `fengari@0.1.5` is a devDependency used only by tests.
- Lua must run identically in Lua 5.1 (game) and 5.3 (fengari):
  - format every number with `string.format("%d", n)`, never `tostring`;
  - no `//`, `goto` or `string.pack`.
- Addon name `WoWForeverMCP`, SavedVariables global `WOWFOREVERMCP_DB`, slash command `/wf`. The `.toc` has `## AllowLoadGameType: forever` and `## Interface: 16001`.
- Keep the last **N** scans in the addon (setting "Scans to keep", 1–5, default **3**); drop the oldest first.
- Automatic scan on `AUCTION_HOUSE_SHOW` at most once per **15 minutes**.
- Game scans never change `snapshots`, so `store.lastModified()` (the If-Modified-Since value) stays Blizzard-only.
- Baselines (7-day median, `hourlyMedianCV`, `minHours`, daily rollup) count at most one observation per item key per clock hour. A Blizzard row in that hour wins; otherwise the latest game row in that hour is used.
- `SCHEMA_VERSION` stays `"2"`. The new tables are added in place with `CREATE TABLE IF NOT EXISTS`, and existing history is kept.
- Unfinished scans (`finished = false`) are not imported at all.
- Ruleset labels map to ruleset ids: `normal`→2, `pvp`→1, `rp`→3, `rp-pvp`→15. Any other label (e.g. `hardcore`), or an id without a `CONFIRMED_SETS` entry, means the scan is skipped.
- Tool wording, exactly:
  - `in-game scan by <character>, <n> min ago`
  - `Blizzard snapshot, <n> min ago`
- Tray log wording, exactly: `Imported in-game scan · <Faction> (<house id>) · <auctions with thousands separators> auctions · <n> min old`
- `tray.ps1` stays ASCII. Write `·` as `$Dot`.

## Review Focus

- **Out-of-order import.** An older unsent scan imported after a newer one must not replace the newer scan's ladder. Test in Task 4.
- **Blizzard fetched after a game scan but published before it.** It must not replace the game ladder; one published after the scan must. Test in Task 5.
- **The save file is mid-write or truncated, or only a `.bak` exists.** No import, no error log line, and the next trigger imports it. Test in Task 8.
- **The same scan seen twice** (tray and call-time import at once, or two account folders) is stored once. Test in Task 8.
- **A key first seen only in a game scan** (unknown endpoint) and later seen by Blizzard as a commodity gets its endpoint corrected, and never shows two ladders. Test in Task 4.

---

## File map

| File | Responsibility |
|---|---|
| `addon/WoWForeverMCP/WoWForeverMCP.toc` | Addon manifest |
| `addon/WoWForeverMCP/Encode.lua` | Pure functions: variant key from a link, aggregation, encoding. No WoW API calls. |
| `addon/WoWForeverMCP/Core.lua` | WoW glue: events, scan trigger, passive capture, chunked read, scan records, `/wf` |
| `src/auction/gameFormat.ts` | Parses the SavedVariables text into `GameScanRecord[]`; decodes `data` into steps |
| `src/auction/gameFormat.test.ts` | Reader tests, plus Lua↔TS round-trip through fengari |
| `src/auction/summarize.ts` | Adds `summarizeLadders()` (shared by `summarize()` and game scans) |
| `src/auction/store.ts` | `game_*` tables, newest-source current prices, one-per-hour baselines |
| `src/auction/gameHouse.ts` | Scan → house id: region, ruleset, AH faction, overlap check |
| `src/auction/gameImport.ts` | Finds save files, dedupes, drops unfinished scans, saves, records skips |
| `src/auction/config.ts` | `wowDir` (`WOW_DIR`) |
| `src/auction/tools.ts`, `src/auction/craftTools.ts` | Call-time import, source and age labels, `get_auction_houses` fields |
| `src/collect.ts` | `--import-game` entry for the tray |
| `tray/tray.ps1` | FileSystemWatcher → import → log line |
| `src/maintenance.ts` | `install-addon`; uninstall removes the addon folder |
| `README.md`, `.env.example` | "Live prices from in game" section, `WOW_DIR` |

## Shared types (defined in the task named; used by later tasks)

```ts
// gameFormat.ts (Task 1)
export type CommodityFlag = "c" | "i" | "?";
export interface GameStep { price: number; quantity: number; listings: number }
export interface GameItem { itemKey: string; itemId: number; kind: CommodityFlag; steps: GameStep[] }
export interface GameScanRecord {
  id: string; startedAt: number; endedAt: number; finished: boolean; auctions: number; unloaded: number;
  region: string; ruleset: string; character: string; playerFaction: string; ahFaction: "Alliance" | "Horde" | "Neutral";
  zone: string; subzone: string; mapID: number; interface: number; addon: string; data: string;
}
// store.ts (Task 4)
export interface GameScanMeta { scanId: string; house: number; atMs: number; character: string; auctions: number }
export type PriceSource = { kind: "game" | "blizzard"; at: number; character?: string };
```

---

### Task 1: The save-file format contract (Lua encoder + TS reader)

**Files:**
- Create: `addon/WoWForeverMCP/Encode.lua`
- Create: `src/auction/gameFormat.ts`
- Test: `src/auction/gameFormat.test.ts`
- Modify: `package.json` (devDependency `fengari` `0.1.5`, exact)

**Interfaces:**
- Produces (Lua, global table `WFM` created if absent):
  - `WFM.VariantKey(itemId, link)`: `"<id>"`, or `"<id>:<bonus ids sorted numerically, joined by '.'>"`. Bonus ids come from the item string `item:id:enchant:g1:g2:g3:g4:suffix:unique:level:spec:upgrade:context:numBonus:b1:...:bN`. An empty `numBonus` or 0 gives the bare id.
  - `WFM.NewAggregator()` returns an object with:
    - `:Add(key, kind, unitPrice, quantity)`
    - `:Encode()`, which returns a string.
  - `unitPrice` = `math.floor(buyout / count + 0.5)`.
- Produces (TS):
  - `parseSavedVariables(text: string): { version: number; scans: GameScanRecord[] }`. It throws `IncompleteFileError` on truncated input.
  - `decodeScanData(data: string): GameItem[]`.
- **Encoding (exact):**
  - Items are joined by `;`. Each item is `<itemKey>|<kind>|<steps>`.
  - Steps are joined by `,`, ascending by price. Each step is `<price>:<quantity>:<listings>`.
  - Equal prices are merged, summing quantity and listings.
  - Items are sorted by itemKey (string order) so the output is deterministic.
- **The reader** handles the subset WoW writes:
  - `NAME = {` … `}` at top level;
  - `["k"] = v` and `[n] = v` entries, plus positional entries;
  - `-- [n]` comments;
  - strings with `\"`, `\\`, `\n` and `\ddd` escapes;
  - integers, floats, `true`, `false`, `nil`;
  - nested tables.

- [ ] **Step 1: Write the failing tests** in `src/auction/gameFormat.test.ts`:
  - `parseSavedVariables reads a WoW-written file`: a fixture string in WoW's exact layout with two scans, one `["character"] = "Zug\"gy"`. Assert `scans.length === 2`, `scans[0].character === 'Zug"gy'`, `scans[1].finished === false`, `scans[0].ahFaction === "Horde"`.
  - `parseSavedVariables throws IncompleteFileError on a cut-off file`: the fixture truncated mid-string → `assert.throws(..., IncompleteFileError)`.
  - `decodeScanData decodes steps`: `decodeScanData("2840|c|50:20:2,55:5:1;2077:12701.12742|i|9000:1:1")` deep-equals two `GameItem`s, the second with `itemId: 2077` and `kind: "i"`.
  - `Lua encoder round-trips through the TS decoder`:
    - Load `Encode.lua` in fengari. Add `(2840,"c",50,10)`, `(2840,"c",50,10)`, `(2840,"c",55,5)`, `(2077:12701.12742,"i",9000,1)`, then `Encode()`.
    - `decodeScanData` gives 2840 steps `[{50,20,2},{55,5,1}]`.
  - `VariantKey sorts bonus ids and ignores modifiers`:
    - `WFM.VariantKey(2077, "|cff1eff00|Hitem:2077::::::::20::::2:12742:12701:::|h[x]|h|r")` → `"2077:12701.12742"`;
    - a link with no bonus ids → `"2077"`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `Encode.lua` and `gameFormat.ts` to the interfaces above. The reader is a hand-written recursive-descent tokenizer of ~100 lines.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git add addon/WoWForeverMCP/Encode.lua src/auction/gameFormat.ts src/auction/gameFormat.test.ts package.json package-lock.json && git commit -m "Define the in-game scan save format (Lua encoder, TS reader)"`

### Task 2: The addon in game, `install-addon`, and the spike gate

**Files:**
- Create: `addon/WoWForeverMCP/WoWForeverMCP.toc` (loads `Encode.lua`, then `Core.lua`)
- Create: `addon/WoWForeverMCP/Core.lua`
- Modify: `src/maintenance.ts` (new `install-addon` command), `src/auction/config.ts` (`wowDir`), `package.json` (script `"install-addon": "node --disable-warning=ExperimentalWarning dist/maintenance.js install-addon"`), `.env.example` (`WOW_DIR`)
- Test: `src/auction/config.test.ts`, `src/maintenance.test.ts`

**Interfaces:**
- Consumes: `WFM.VariantKey`, `WFM.NewAggregator` (Task 1).
- Produces:
  - `AuctionConfig.wowDir: string`. It comes from `WOW_DIR`, with a per-platform default: `C:\Program Files (x86)\World of Warcraft` on win32, `/Applications/World of Warcraft` on darwin, `""` elsewhere.
  - `addonTarget(wowDir: string): string` returns `<wowDir>/_forever_/Interface/AddOns/WoWForeverMCP`.
  - `savedVariablesGlob(wowDir: string): string` returns `<wowDir>/_forever_/WTF/Account/*/SavedVariables/WoWForeverMCP.lua` (for messages).
  - `WOWFOREVERMCP_DB = { version = 1, scans = { GameScanRecord... } }`, newest last.

**Core.lua behaviour:**
- **Automatic scan:** on `AUCTION_HOUSE_SHOW`, if `time() - lastAsk >= 900`, call `C_AuctionHouse.ReplicateItems()`.
- **`/wf scan`:** always asks for a scan. If no `REPLICATE_ITEM_LIST_UPDATE` arrives within 20 s, print `WF: the game said not now; next full scan allowed in <n> min`.
- **Passive capture:** on every `REPLICATE_ITEM_LIST_UPDATE`, including one another addon asked for, start a read unless one is already running.
- **Reading:**
  - 500 auctions per frame via an `OnUpdate` frame.
  - Wait up to 10 s total for entries with `hasAllInfo == false`, then count them as `unloaded`.
  - `finished = (unloaded <= math.max(50, math.floor(total * 0.01)))`, and the AH must still be open at the end.
- **Per auction:**
  - Take `itemID`, the link (`C_AuctionHouse.GetReplicateItemLink`), `count` and `buyoutPrice`. Skip it when there's no buyout.
  - `kind` comes from `C_AuctionHouse.GetItemCommodityStatus(itemID)`: 2 → `"c"`, 1 → `"i"`, else `"?"`.
- **Scan record fields:**
  - Region from `GetCurrentRegionName()`.
  - The ruleset label (the spike settles the API; see Step 2).
  - `ahFaction`: `"Neutral"` when the zone/mapID is a neutral-AH town (the spike settles the list), else `UnitFactionGroup("player")`.
  - `character = UnitName("player")`, `interface = select(4, GetBuildInfo())`, `addon` from the `.toc` Version.
- **Chat lines (exact):**
  - `WF: scanning the <Faction> AH…`
  - `WF: scanned <items> items / <auctions> auctions in <s> s. /wf send to update Claude`
  - `WF: scan cut short (<read>/<total>); it won't be sent`
- **`/wf send`:** calls `ReloadUI()`.
- **`/wf` alone** prints the last scan's time, items, auctions, commodity-flagged items, `unloaded`, `#data` in KB, read seconds, the ruleset label, `ahFaction`, mapID/zone, unsent scans, and the cooldown left.

- [ ] **Step 1: Write the failing tests:**
  - `config.test.ts`: `loadAuctionConfig({WOW_DIR:"D:\\Games\\WoW"}, root).wowDir === "D:\\Games\\WoW"`, and the default on win32 is `C:\Program Files (x86)\World of Warcraft`. Pass the platform as a new optional third parameter, `platform: NodeJS.Platform = process.platform`.
  - `maintenance.test.ts`: `addonTarget("C:\\WoW")` equals `join("C:\\WoW","_forever_","Interface","AddOns","WoWForeverMCP")`. Also, `planAddonInstall(wowDir, exists)` returns `{ ok: false, message }` whose message mentions `WOW_DIR` when `<wowDir>/_forever_` doesn't exist.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** the config, `addonTarget`, `planAddonInstall`, and the `install-addon` command (copy the folder recursively with `cpSync(src, dst, { recursive: true, force: true })` after `rmSync(dst, { recursive: true, force: true })`, then print the destination). Write `WoWForeverMCP.toc` and `Core.lua` as specified.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Add the WoWForeverMCP addon and npm run install-addon"`
- [ ] **Step 6: SPIKE GATE (needs the user in game).**
  1. Ask the user to run `npm run install-addon`, log in on WoW: Forever, open the AH, wait for the "scanned" line, then run `/wf` and paste the output.
  2. Then `/wf send`, and send the size of `WTF/Account/*/SavedVariables/WoWForeverMCP.lua`.
  3. Settle the open points in `Core.lua`, then commit them:
     - **Ruleset label API:** try `C_GameRules.IsGameRuleActive(Enum.GameRule.*)` and a global `IsRuleActive("PvPRuleset")`; keep whichever answers.
     - **The neutral-AH zone/mapID list.**
     - **The link's bonus field layout:** compare one random-suffix item's key with `get_item_prices` for the same item on house 114.
  4. **Stop and report to the user** if any of these hold:
     - the auctions count is under ~100,000 for Horde when Blizzard's house 114 has ~190k;
     - no commodity-flagged items appear;
     - the read takes over ~60 s;
     - the file is over ~15 MB.
     Do not start Task 3 in that case.

### Task 2b: Options panel

**Files:**
- Create: `addon/WoWForeverMCP/Options.lua` (listed in the `.toc` after `Core.lua`)
- Modify: `addon/WoWForeverMCP/Core.lua`, `addon/WoWForeverMCP/WoWForeverMCP.toc`
- Test: `src/auction/gameFormat.test.ts` (fengari, settings defaults only)

**Interfaces:**
- Produces (Lua, on `WFM`):
  - `WFM.DefaultSettings()` returns `{ autoScan = true, passive = true, chat = "results", keep = 3 }`.
  - `WFM.NormalizeSettings(t)` fills missing keys with defaults and clamps `keep` to 1–5. An unknown `chat` value becomes `"results"`.
  - `WFM.StatusLines()` returns a list of strings: the status block shown on the panel and by `/wf`.
  - `WFM.ScanNow()` and `WFM.Send()` are the actions behind `/wf scan` and `/wf send`, reused by the buttons.
  - `WFM.OnScanChanged`: Core calls it after each scan finishes, and the panel refreshes.
- `WOWFOREVERMCP_DB.settings`, normalised on `ADDON_LOADED`.
- **Behaviour (Core.lua):**
  - `autoScan = false` → no `ReplicateItems` on `AUCTION_HOUSE_SHOW`.
  - `passive = false` → copies the addon didn't ask for are ignored.
  - `chat`: `"all"` prints every line, `"results"` drops `WF: scanning the … AH…`, `"none"` prints nothing except replies to slash commands.
  - `KEEP_SCANS` becomes `db.settings.keep`.
- **Panel (Options.lua):**
  - Category name `WoW Forever MCP`, registered as in the spec (`Settings` API, falling back to `InterfaceOptions_AddCategory`).
  - Two checkboxes, a three-choice chat setting, and a 1–5 control for scans to keep. Use stock templates (`UICheckButtonTemplate`, `UIDropDownMenuTemplate` or radio buttons, `UIPanelButtonTemplate`).
  - A status text block from `WFM.StatusLines()`.
  - **Scan now** is enabled only while the AH is open. **Send to Claude (reloads UI)** calls `ReloadUI()`.
- `/wf options` opens the panel: `Settings.OpenToCategory(category:GetID())`, or `InterfaceOptionsFrame_OpenToCategory` on the fallback.

- [ ] **Step 1: Write the failing tests** (fengari, loading `Encode.lua` plus a new pure `Settings.lua` if the implementer keeps defaults separate from WoW calls):
  - `NormalizeSettings({})` deep-equals the defaults;
  - `NormalizeSettings({ keep = 9, chat = "loud" })` has `keep === 5` and `chat === "results"`;
  - `NormalizeSettings({ keep = 0 })` has `keep === 1`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** the settings helpers, wire them into Core.lua, and build Options.lua.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Add an options panel to the WoWForeverMCP addon"`
- [ ] **Step 6: In-game check** (folded into the Task 2 spike): the panel appears under Options → AddOns, the settings survive `/reload`, and Scan now / Send work.

### Task 3: Summaries from price steps

**Files:**
- Modify: `src/auction/summarize.ts`
- Create: `src/auction/gameSummary.ts`
- Test: `src/auction/summarize.test.ts`, `src/auction/gameSummary.test.ts`

**Interfaces:**
- Consumes: `GameItem` (Task 1).
- Produces:
  - `summarizeLadders(entries: { itemKey: string; itemId: number; ladder: LadderStep[]; listings: number }[]): SnapshotSummary`. `summarize()` builds its groups and then calls it.
  - `gameSummary(items: GameItem[]): { summary: SnapshotSummary; kinds: Map<string, CommodityFlag> }`.

- [ ] **Step 1: Write the failing test** `gameSummary matches summarize for the same listings`:
  - Raw listings: 2840 commodity `unit_price` 50 ×10, 50 ×10, 55 ×5; and 2077 with `bonus_lists [12742,12701]`, `buyout` 9000, quantity 1.
  - Build the equivalent `GameItem[]`.
  - `gameSummary(...).summary` must deep-equal `summarize(raw)` (items sorted by key for comparison).
  - `kinds.get("2840") === "c"`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `summarizeLadders`, refactor `summarize()` onto it, and add `gameSummary`. The existing `summarize` tests must stay green unchanged.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Build snapshot summaries from price steps"`

### Task 4: Store: game tables, in-place migration, saving scans

**Files:**
- Modify: `src/auction/store.ts`
- Test: `src/auction/store.test.ts`

**Interfaces:**
- Consumes: `SnapshotSummary`, `CommodityFlag`.
- Produces (`AuctionStore` methods):
  - `saveGameScan(meta: GameScanMeta, s: SnapshotSummary, kinds: Map<string, CommodityFlag>): boolean`. It returns false (and stores nothing) for a known `scanId`.
  - `lastGameScan(house: number): GameScanMeta | undefined`
  - `hasGameScan(scanId: string): boolean`
  - `lastObservation(house: number): number | undefined`: the max of `lastSnapshot(house)` and `lastGameScan(house)?.atMs`.
- **New tables**, created in `ensureSchema` with `IF NOT EXISTS` on both the fresh-DB path and the version-matches path:
  - `game_scans(scan_id TEXT PRIMARY KEY, house INTEGER NOT NULL, at_s INTEGER NOT NULL, character TEXT NOT NULL, auctions INTEGER NOT NULL) WITHOUT ROWID`
  - `game_hourly(key_id, at_s, low, median, quantity, listings, PRIMARY KEY(key_id, at_s)) WITHOUT ROWID`
  - `game_ladder(house, endpoint, item_key, price, quantity, PRIMARY KEY(house, endpoint, item_key, price)) WITHOUT ROWID`
  - Add all three to `OUR_TABLES`.
- **Rules:**
  - **Endpoint of a key:** an existing `keys.ep` wins. A new key takes `kinds` (`"c"` → commodities, else main).
  - **Blizzard corrects the endpoint:** a later `saveSnapshot` that sees a key under another endpoint updates `keys.ep` (it already does). It must also delete that key's `game_ladder` rows under the old endpoint.
  - **Ladder replacement:** `game_ladder` for the house is replaced only when `meta.atMs` is newer than the previous `lastGameScan(house)`.
  - **Pruning:** `rollupAndPrune` also prunes `game_hourly` with the hourly retention. `game_scans` is kept, since it's small and needed for dedupe.

- [ ] **Step 1: Write the failing tests:**
  - `opening a v2 DB without game tables keeps its history and adds them`: create a store, save a Blizzard snapshot, close, then `DROP TABLE game_scans; DROP TABLE game_hourly; DROP TABLE game_ladder` via raw `DatabaseSync`, reopen → `history()` still returns the row, and `saveGameScan` works.
  - `saveGameScan is idempotent per scan id`: the second call returns false, and the `game_hourly` row count is unchanged.
  - `an older scan imported after a newer one does not replace its ladder`: save a scan at T+10 min with 2840 at 50, then one at T+5 min with 2840 at 99 → the `game_ladder` rows for 2840 are `[{50,…}]`, and `lastGameScan(house).atMs === T+10min`.
  - `a game-only key takes its endpoint from kinds and Blizzard corrects it`: the game scan has key 9999 kind `"i"`, then a Blizzard commodities snapshot includes 9999 → `SELECT ep FROM keys` = 1, and there are no `game_ladder` rows for 9999 under `main`.
  - `game scans never change lastModified`: after `saveGameScan` at T+30 min, `lastModified(house,"main")` still equals the Blizzard value.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** to the interfaces and rules above.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Store in-game scans beside Blizzard snapshots, migrating in place"`

### Task 5: Store: current prices come from the newest source

**Files:**
- Modify: `src/auction/store.ts`
- Test: `src/auction/store.test.ts`

**Interfaces:**
- Produces:
  - `currentSource(house: number, endpoint: Endpoint): PriceSource | undefined`. It's the game scan when `lastGameScan(house).atMs > (lastModified(house, endpoint) ?? -1)`, else Blizzard.
  - `blizzardLadders(house: number): Map<string, LadderStep[]>`: the old `allLadders` behaviour, reading `ladder` only. Task 7 uses it.
- **Changed methods:**
  - `ladder()` and `allLadders()` read `game_ladder` for each endpoint whose `currentSource` is game, and `ladder` otherwise. `main` still wins over `commodities` for a key.
  - `latest()` returns the newest row of a key across `hourly` and `game_hourly`. `listedNow` = whether that row's `at_s` equals `floor(currentSource(house, key's ep).at / 1000)`.

- [ ] **Step 1: Write the failing tests:**
  - `a game scan newer than Blizzard becomes current`: Blizzard at T has 2840 at 60; game at T+20 min has 2840 at 50 → `allLadders(h).get("2840")[0].price === 50`, `latest(h,["2840"]).get("2840")` is `{ low: 50, listedNow: true }`, and `currentSource(h,"commodities").kind === "game"`.
  - `a Blizzard snapshot published before the game scan does not replace it`: then save a Blizzard snapshot with `lastModified` T+10 min (fetched later) → the price is still 50.
  - `a Blizzard snapshot published after the game scan wins`: a Blizzard snapshot at T+70 min with 2840 at 65 → the price is 65 and the kind is `"blizzard"`.
  - `an item missing from the current game scan is not listed now`: Blizzard at T has 2840 and 2841; game at T+20 has only 2840 → `latest` for 2841 has `listedNow === false`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS. The existing `latest`, `ladder` and `allLadders` tests stay green.
- [ ] **Step 5: Commit**: `git commit -m "Use the newest of game scan and Blizzard snapshot as current prices"`

### Task 6: Store: one observation per item per hour in baselines and history

**Files:**
- Modify: `src/auction/store.ts` (`STORE_SQL`, `medianSince`, `allMediansSince`, `hourlyMedianCV`, `rollupAndPrune`, `history`, `aggregateHourly`)
- Test: `src/auction/store.test.ts`

**Interfaces:**
- Produces:
  - `STORE_SQL.baselineObs`: a CTE prefix that yields `(key_id, at_s, low, median, quantity)` for house `?1` from `at_s >= ?2`. It's used by `mediansHourly` and `rollupDay` (which adds `at_s < ?3`), and by a per-key variant `baselineKey` used by `medianSince`, `history` and `aggregateHourly`.
  - **`history(..., "hourly")` returns every row from both tables**, merged by time: the user sees each scan. `"daily"` aggregates baseline observations.

The rule, as SQL (the pattern; adapt per query):

```sql
WITH g AS (
  SELECT game_hourly.key_id, game_hourly.at_s, game_hourly.low, game_hourly.median, game_hourly.quantity,
         ROW_NUMBER() OVER (PARTITION BY game_hourly.key_id, game_hourly.at_s / 3600 ORDER BY game_hourly.at_s DESC) AS rn
  FROM keys k JOIN game_hourly ON game_hourly.key_id = k.id AND game_hourly.at_s >= ?2
  WHERE k.house = ?1
), obs AS (
  SELECT k.id AS key_id, hourly.at_s, hourly.low, hourly.median, hourly.quantity
  FROM keys k JOIN hourly ON hourly.key_id = k.id AND hourly.at_s >= ?2 WHERE k.house = ?1
  UNION ALL
  SELECT key_id, at_s, low, median, quantity FROM g
  WHERE rn = 1 AND NOT EXISTS (SELECT 1 FROM hourly WHERE hourly.key_id = g.key_id
        AND hourly.at_s >= g.at_s / 3600 * 3600 AND hourly.at_s < g.at_s / 3600 * 3600 + 3600)
)
```

`mediansDaily`'s "before the key's oldest hourly row" uses the oldest row across both tables.

- [ ] **Step 1: Write the failing tests:**
  - `six game scans in one hour count as one observation`: 24 Blizzard hours of 2840 at 100, plus 6 game scans at 10:05…10:55 of a 25th hour (no Blizzard row in that hour) at 40 → `allMediansSince(h, from).get("2840")` is `{ hours: 25, median: 100 }`.
  - `a game row in an hour with a Blizzard row is ignored for baselines`: a game scan at 12:40 at 1 with Blizzard at 12:17 → `hours` is unchanged and `hourlyMedianCV` equals the value without the game scan.
  - `daily rollup uses one observation per hour`: roll up a closed day with 2 Blizzard hours at 100 plus 4 game scans in a third hour at 10 → the daily `median` is 100 (values [100,100,10]) and `avg_median` is 70.
  - `hourly history shows every game scan`: `history(h,"2840",from,"hourly")` includes all 6 game points, in time order.
  - **Query plans:** extend the existing EXPLAIN test. `mediansHourly` and `rollupDay` plans contain no `SCAN hourly` and no `SCAN game_hourly`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Count at most one observation per item per hour in price baselines"`

### Task 7: Mapping a scan to a house

**Files:**
- Create: `src/auction/gameHouse.ts`
- Test: `src/auction/gameHouse.test.ts`

**Interfaces:**
- Consumes: `GameScanRecord`, `GameItem`, `HouseInfo`, `CONFIRMED_SETS`, `store.blizzardLadders`.
- Produces:
  - `RULESET_IDS: Record<string, number> = { normal: 2, pvp: 1, rp: 3, "rp-pvp": 15 }`
  - `mapScanToHouse(scan: GameScanRecord, items: GameItem[], houses: HouseInfo[], region: string, ladders: (house: number) => Map<string, LadderStep[]>): { house: HouseInfo; overlap: "checked" | "not checked" } | { skip: string }`
- **Rules:**
  - The region must equal the configured `BLIZZARD_REGION` (case-insensitive), else skip with `scan from region <X>, this server uses <Y>`.
  - The label maps to a ruleset id, then to a set via `CONFIRMED_SETS`. Otherwise skip with `scan from <label> ruleset: no confirmed house set yet`.
  - The AH faction maps `Alliance`/`Horde`/`Neutral` → `alliance`/`horde`/`blackwater`, giving the set member with that faction.
  - **Overlap:** for each set member with a Blizzard ladder, the score is the fraction of the scan's keys whose cheapest step price appears among that house's ladder prices for the key.
    - If no member has ladders, return `overlap: "not checked"`.
    - If the best-scoring house isn't the mapped one and scores more than 0.10 above it, skip with `scan looks like house <best> (<b>%) not <mapped> (<m>%); not imported`.

- [ ] **Step 1: Write the failing tests:**
  - A Normal Horde scan maps to house 114, using a houses fixture for set 2 (111/114/117).
  - Neutral maps to 117.
  - `rp` is skipped with the exact message.
  - Region `EU` with configured `us` is skipped.
  - **Overlap mismatch:** the scan's prices match 111's ladder 90% and 114's 20% → skip, with a message naming both.
  - With no ladders, the result is `overlap: "not checked"`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Map in-game scans to auction houses with an overlap check"`

### Task 8: The importer

**Files:**
- Create: `src/auction/gameImport.ts`
- Test: `src/auction/gameImport.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 4, 7.
- Produces:
  - `findSaveFiles(wowDir: string): string[]`: every `_forever_/WTF/Account/*/SavedVariables/WoWForeverMCP.lua` (never `.bak`). It returns `[]` when the directory is missing.
  - `importGameScans(o: { store: AuctionStore; houses: HouseInfo[]; wowDir: string; region: string; hourlyDays: number; dailyDays: number; log: (m: string) => void; nowMs?: number }): GameImportResult`
  - `GameImportResult = { imported: { house: HouseInfo; scanId: string; atMs: number; auctions: number; character: string }[]; skipped: { scanId: string; reason: string }[] }`
- **Behaviour:**
  - **Change check:** each file's mtime+size is compared with meta `game_file:<path>`. An unchanged file is not re-read, which keeps call-time checks cheap.
  - **Incomplete file:** `IncompleteFileError` leaves the meta untouched (so the next call retries) and logs nothing.
  - **Per scan:**
    - known scan id → silently ignored;
    - `finished === false` → skip `scan cut short (<auctions> read); not imported`;
    - otherwise map it, `gameSummary`, then `saveGameScan` with `atMs = endedAt * 1000`.
  - Each skip is logged once (key `game_skip:<scanId>` in meta). The last 5 skips are kept in meta `game_last_skips` as JSON for `get_auction_houses`.
  - Run `store.rollupAndPrune(nowMs, o.hourlyDays, o.dailyDays)` after any import.

- [ ] **Step 1: Write the failing tests**, using a temp dir with `_forever_/WTF/Account/A/SavedVariables/` and `/B/…`:
  - `imports finished scans from every account folder once`: A has scan s1 and B has scan s2 → 2 imported; a second call → 0 imported, 0 skipped.
  - `the same scan id in two files is stored once`.
  - `an unfinished scan is skipped with its reason and logged once`.
  - `a truncated file is retried later without logging`: the first call writes a truncated file → 0 imported, and `log` was not called. Write the full file → 1 imported.
  - `a .bak alone is ignored`.
  - `missing WoW dir returns nothing quietly`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Import in-game scans from WoW's SavedVariables"`

### Task 9: Tools: call-time import and source labels

**Files:**
- Modify: `src/auction/tools.ts`, `src/auction/craftTools.ts`, `src/index.ts`
- Test: `src/auction/tools.test.ts`, `src/auction/craftTools.test.ts`

**Interfaces:**
- Consumes: `importGameScans`, `lastObservation`, `currentSource`, `lastGameScan`.
- Produces:
  - `AuctionDeps.importGame?: () => Promise<void>`. It's called by the `tool` wrapper in `registerAuctionTools` before `run`, and it never throws: errors are logged to stderr.
  - `index.ts` wires it to `importGameScans` with `resolveHouses(...).all`, `cfg.wowDir` and `REGION`.
  - `pricesFrom(store: AuctionStore, houseId: number, nowMs: number): string`. It uses the newer of the two endpoints' `currentSource`, with the exact wording from Global Constraints and `<n>` = whole minutes, rounded down.
- **Output changes:**
  - `get_item_prices`, `find_auction_deals`, `plan_profession_leveling` and `find_crafting_profit` add `prices_from: pricesFrom(...)`.
  - Their "no data yet" checks and `as_of` use `lastObservation` in place of `lastSnapshot`.
  - `get_auction_houses` adds, per house, `last_game_scan: { at, character, auctions } | null`, plus top-level `game_scans: { wow_dir, save_files: n, recent_skips: [...] }`.

- [ ] **Step 1: Write the failing tests:**
  - `get_item_prices names an in-game scan as the source`: the store has Blizzard at T and a game scan by "Zug" at now−2 min → `prices_from === "in-game scan by Zug, 2 min ago"`.
  - `find_auction_deals finds a deal from the game scan`: 24 h of Blizzard history at 100, then a game scan with 2840 at 40 → `deals[0].price === fmt.money(40)`, and `prices_from` starts with `in-game scan by`.
  - `a failing importGame does not fail the tool`: `importGame` rejects → `get_item_prices` still answers.
  - **Leveling and profit:** `plan_profession_leveling` and `find_crafting_profit` include `prices_from` (extend one existing test each).
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Import in-game scans on each auction tool call and say where prices came from"`

### Task 10: Tray: watch the save file and import

**Files:**
- Modify: `src/collect.ts`, `tray/tray.ps1`, `src/auction/tray.ts`
- Test: `src/auction/tray.test.ts`, `src/trayScript.test.ts`

**Interfaces:**
- Consumes: `importGameScans`.
- Produces:
  - `dist/collect.js --import-game` runs one import. It logs like `--tray` and writes one JSON line to stdout: `{ imported: [{ faction, house, auctions, ageMin }], skipped: [{ reason }] }`.
  - `gameImportLines(r: GameImportResult, nowMs: number): string[]` in `tray.ts` returns the exact log lines, one per imported scan.
- **tray.ps1:**
  - Read `WOW_DIR` in `Refresh-Settings`, with the same default.
  - A `System.IO.FileSystemWatcher` on `<WOW_DIR>\_forever_\WTF\Account`, `IncludeSubdirectories = $true`, `Filter = 'WoWForeverMCP.lua'`. Its Changed/Created/Renamed handlers set `$script:gamePendingAt = Get-Date`.
  - In `$pollTimer`, once 2 s have passed since `$script:gamePendingAt` and no process is running, start `dist\collect.js --import-game` in the same `$script:proc` slot (`Start-Collect 'game'`). `Finish-Collect` recognises the import summary (it has `imported`) and writes each line it gets back with `Write-TrayLog`.
  - If the folder doesn't exist, log once: `in-game scans: no WoW folder at <path>; set WOW_DIR`.

- [ ] **Step 1: Write the failing tests:**
  - `tray.test.ts`: `gameImportLines` for one Horde 114 scan of 190944 auctions ended 2 min ago → `["Imported in-game scan · Horde (114) · 190,944 auctions · 2 min old"]`.
  - `trayScript.test.ts`: the script contains `FileSystemWatcher`, `'WoWForeverMCP.lua'`, `--import-game`, `IncludeSubdirectories = $true` and `Start-Collect 'game'`, and it still parses.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Manual check (user in game):** with the tray running, `/wf send` after a scan → within ~5 s, `.cache\collect.log` has the `Imported in-game scan` line.
- [ ] **Step 6: Commit**: `git commit -m "Tray imports in-game scans as soon as WoW saves them"`

### Task 11: Uninstall and docs

**Files:**
- Modify: `src/maintenance.ts` (`doUninstall`, `uninstallNote`), `README.md`, `.env.example`
- Test: `src/maintenance.test.ts`

**Interfaces:**
- Produces: `uninstallNote(projectDir: string, wowDir?: string)` also mentions that the addon folder `addonTarget(wowDir)` was removed and that the saved scans stay at `savedVariablesGlob(wowDir)`.

- [ ] **Step 1: Write the failing test:** `uninstallNote` with a wowDir includes `WoWForeverMCP` and `SavedVariables`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `doUninstall` removes `addonTarget(cfg.wowDir)` if it exists.
  - README "Live prices from in game": `npm run install-addon`, `/wf`, `/wf scan`, `/wf send` (reloads, closes the AH window), what gets imported and when, `WOW_DIR`, and that only rulesets with a confirmed house set are imported (Normal today).
  - Add a line about the addon to "Stop or uninstall".
  - `.env.example` gets `WOW_DIR` with a comment.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -m "Document the in-game scan addon and remove it on uninstall"`
