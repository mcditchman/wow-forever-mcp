# Cheapest-Price Scan Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- Record cheapest-price-per-item captures from AH browse results in game, and lay them over the newest full price list for current prices, deals and costs.
- Make the full scan on-demand only.
- Add a WF window docked beside the AH and a minimap button.

**Architecture:**
- **Addon:** listens to browse result events and hooks `C_AuctionHouse.SendBrowseQuery`. It keeps one capture per AH visit in `WOWFOREVERMCP_DB.cheapest` (save format v2).
- **Node importer:** maps captures to houses and item keys, then stores rows in new `game_cheapest`/`game_captures` tables.
- **Store:** `ladders`/`allLadders`/`latest` apply the overlay (`src/auction/cheapest.ts`, pure). Medians and history never read captures.

**Tech Stack:**
- Lua 5.1 (WoW: Forever, Interface 16001), with fengari tests.
- TypeScript on Node 22+, `node:sqlite`, `node:test`.
- PowerShell 5.1 tray.

**Spec:** `docs/superpowers/specs/2026-11-15-cheapest-scan-design.md` (read it; it is binding). Previous design: `docs/superpowers/specs/2026-11-15-ingame-scan-design.md`.

## Global Constraints

- **Lua 5.1:**
  - No `goto` and no `//`.
  - Numbers are written with `string.format("%.0f", n)`, never `%d`.
  - Every WoW value goes through `Plain()` before compare or arithmetic.
- **License:** MIT. AuctionDetonator (GPL-3.0) may be read to learn API behavior, never copied. That includes its minimap code. No LibDBIcon or other libraries.
- **`tray/tray.ps1`** stays ASCII only (`/^[\x00-\x7F]*$/`). The middle dot is `$Dot`.
- **No new npm dependencies.**
- **`SCHEMA_VERSION` stays `"2"`.** New tables go in `GAME_DDL` (created in place) and are added to `OUR_TABLES`.
- **Captures never touch** `snapshots`, `hourly`, `daily`, `ladder`, `game_hourly` or `game_ladder`. Medians, history, the 7-day baseline and stability are unchanged.
- **Save format:** `WOWFOREVERMCP_DB.version = 2`. The importer accepts 1 and 2 and skips anything else, logging as today.
- **Capture `data`:** `<rawKey>|<minPrice>|<totalQuantity>|<seenOffsetS>`, joined by `;`.
  - `rawKey` = `itemID:itemLevel:itemSuffix:battlePetSpeciesID`.
  - `seenOffsetS` = seconds after the capture's `startedAt`.
- **Constants:**
  - Capture rows are kept 48 h on the Node side.
  - (No coverage fallback: the 80% blind-hook fallback was dropped after the spike showed the hook sees other callers' queries.)
  - Our scan stops after 30 s without an answer.
  - On AH open, the scan waits 1.5 s before starting.
  - The "All" chat page line prints every 10 pages.
- **Settings defaults:**
  - `recordSearches = true`
  - `cheapOnOpen = false`
  - `showMinimap = true`
  - `passive = true`
  - `chat = "results"`
  - `keep = 3`
  - `autoScan` is removed and ignored if present.
- **Test runs:** `npm test` (tsc + every test). For one file: `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/<name>.test.js`.

## Review Focus

1. **A capture whose rows are all set aside** (only suffix gear, bonus-id gear or pets). It must import as a capture with 0 rows and must not make any key "not listed now". The test lives in Task 6.
2. **A capture older than the key's endpoint's current source.** It must change nothing. The test lives in Task 5.
3. **A new cheapest price above every step of the base list** (the whole old list sold). The list becomes one unknown-quantity step at the new price. The test lives in Task 4.
4. **A newer partial capture lacking a key that an older (still newer-than-base) full capture had.** The key stays listed at the full capture's price. The test lives in Task 5.
5. **An unsent version-1 table** from today's addon. It must keep its `scans` and `settings` after the update. The test lives in Task 1.

---

## Phase A: addon capture (then the in-game spike)

### Task 1: Pure Lua: capture aggregation, encoding, blank query, DB upgrade, settings

**Files:**
- Create: `addon/WoWForeverMCP/Cheapest.lua`
- Modify:
  - `addon/WoWForeverMCP/Settings.lua` (defaults, `NormalizeSettings`, new `WFM.UpgradeDB`, `WFM.TrimCaptures`)
  - `addon/WoWForeverMCP/WoWForeverMCP.toc` (add `Cheapest.lua` after `Settings.lua`)
- Test: `src/auction/gameFormat.test.ts` (fengari; extend `runSettings` to also load `Cheapest.lua`, and update the `.toc` file-list test)

**Interfaces:**
- Produces:
  - `WFM.RawKey(itemKey)` returns `"itemID:itemLevel:itemSuffix:battlePetSpeciesID"`. Missing fields are `0`, and it returns nil without an item id.
  - `WFM.IsBlankQuery(query)` returns true when `searchString` is nil or `""` and `filters`/`itemClassFilters` are nil or empty. `sorts` is ignored.
  - `WFM.NewCapture(startedAt)` returns `cap` with these members:
    - `cap:Add(rawKey, minPrice, totalQty, seenAt)`: the newest `seenAt` per key wins. It ignores `minPrice <= 0`.
    - `cap:MarkFull(at, source, blank)`: `source` is `"self"` or `"other"`, and `blank` is a boolean.
    - `cap:Count()`.
    - `cap:Record(meta)`: returns the saved table (fields below) or nil when empty.
  - Record fields:
    - `id`, `startedAt`, `endedAt`
    - `coverage` (`"full"` when `MarkFull` ran with `blank == true`, else `"partial"`), `fullAt`, `fullSource`, `fullBlank`
    - `items`, `data`
    - plus every key of `meta`: `region`, `ruleset`, `character`, `playerFaction`, `ahFaction`, `zone`, `subzone`, `mapID`, `interface`, `addon`.
  - `WFM.UpgradeDB(t)` returns a v2 table:
    - From nil or garbage: `{ version = 2, scans = {}, cheapest = {}, settings = <normalized> }`.
    - From v1: keeps `scans`, `settings`, `lastAsk` and `lastCopy`, and adds `cheapest = {}`.
    - From v2: returns it with missing parts filled.
  - `WFM.TrimCaptures(list, keep)` keeps the newest `keep` captures.
  - `WFM.DefaultSettings()` gains `recordSearches`, `cheapOnOpen`, `showMinimap`, `minimapAngle = 200`, `windowPos = nil` and `windowOpen = false`, and loses `autoScan`.

- [ ] **Step 1: Write failing tests** in `gameFormat.test.ts`:

```ts
test("RawKey and IsBlankQuery", () => {
  assert.equal(runSettings(`return WFM.RawKey({ itemID = 2772, itemLevel = 15, itemSuffix = 0 })`), "2772:15:0:0");
  assert.equal(runSettings(`return tostring(WFM.RawKey({}))`), "nil");
  assert.equal(runSettings(`return tostring(WFM.IsBlankQuery({ searchString = "", sorts = { {} }, filters = {}, itemClassFilters = {} }))`), "true");
  assert.equal(runSettings(`return tostring(WFM.IsBlankQuery({ searchString = "ore" }))`), "false");
  assert.equal(runSettings(`return tostring(WFM.IsBlankQuery({ searchString = "", filters = { 1 } }))`), "false");
});

test("a capture keeps the newest row per key and encodes offsets from startedAt", () => {
  const out = runSettings(`
    local c = WFM.NewCapture(1000)
    c:Add("2772:15:0:0", 500, 40, 1010)
    c:Add("2772:15:0:0", 450, 38, 1030)
    c:Add("2589:5:0:0", 0, 9, 1031) -- ignored: no price
    c:MarkFull(1020, "other", true)
    local r = c:Record({ region = "us", character = "Not", ahFaction = "Horde" })
    return r.coverage .. "|" .. r.items .. "|" .. r.fullSource .. "|" .. r.data`);
  assert.equal(out, "full|1|other|2772:15:0:0|450|38|30");
});

test("a capture marked full by an unseen query stays partial but keeps fullAt", () => {
  const out = runSettings(`
    local c = WFM.NewCapture(1000) c:Add("2772:15:0:0", 500, 40, 1001) c:MarkFull(1002, "other", false)
    local r = c:Record({}) return r.coverage .. "|" .. string.format("%.0f", r.fullAt) .. "|" .. tostring(r.fullBlank)`);
  assert.equal(out, "partial|1002|false");
});

test("UpgradeDB keeps a version-1 table's unsent scans and settings", () => {
  const out = runSettings(`
    local t = WFM.UpgradeDB({ version = 1, scans = { { id = "a" } }, settings = { chat = "all", autoScan = false }, lastCopy = 5 })
    return string.format("%.0f|%s|%s|%.0f|%s|%s", t.version, t.scans[1].id, t.settings.chat, #t.cheapest, tostring(t.settings.autoScan), tostring(t.settings.recordSearches))`);
  assert.equal(out, "2|a|all|0|nil|true");
});

test("TrimCaptures keeps the newest captures", () => {
  assert.equal(runSettings(`local l = { {id="1"}, {id="2"}, {id="3"}, {id="4"} } WFM.TrimCaptures(l, 3) return l[1].id .. l[3].id .. #l`), "243");
});
```

Also update `NormalizeSettings fills in the defaults` so the shown fields cover the new keys. Update the `.toc` list test to expect `["Encode.lua", "Settings.lua", "Cheapest.lua", "Core.lua", "Options.lua"]` (Tasks 10–11 extend it).

- [ ] **Step 2: Run them and see them fail**

Run: `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/gameFormat.test.js`
Expected: the new tests FAIL (`attempt to call a nil value`).

- [ ] **Step 3: Implement** the functions above in `Cheapest.lua` (capture, raw key, blank query) and `Settings.lua` (settings, `UpgradeDB`, `TrimCaptures`). Keep them pure: no WoW API calls. In `NormalizeSettings`, delete `t.autoScan`. `windowPos` is a table `{ point, x, y }` or nil. `minimapAngle` is clamped to 0–360.

- [ ] **Step 4: Run the tests and see them pass.** Same command. Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add addon/WoWForeverMCP src/auction/gameFormat.test.ts
git commit -m "Add the cheapest-price capture, DB v2 upgrade and new settings to the addon"
```

### Task 2: Core glue: record browse results per AH visit (+ spike diagnostics)

**Files:**
- Modify: `addon/WoWForeverMCP/Core.lua`

**Interfaces:**
- Consumes: Task 1's `WFM.RawKey`, `WFM.IsBlankQuery`, `WFM.NewCapture`, `WFM.UpgradeDB`, `WFM.TrimCaptures`.
- Produces (for Tasks 9–11):
  - `WFM.Capture()`: the open capture or nil.
  - `WFM.LastCapture()`: the newest saved capture record or nil.
  - `WFM.UnsentCount()`: unsent full scans + unsent captures since UI load.
  - `WFM.MarkOwnQuery(isBlank)`: called by our own scan right before it sends.
  - `WFM.OnBrowseQuerySeen`: an optional callback `(own, blank)` that Task 9 sets to stop our scan.

Changes:
- **`DB_VERSION`** becomes 2. On `ADDON_LOADED`, `WOWFOREVERMCP_DB = WFM.UpgradeDB(WOWFOREVERMCP_DB)`. This replaces today's reset-on-version-mismatch.
- **Events:** register `AUCTION_HOUSE_BROWSE_RESULTS_UPDATED` and `AUCTION_HOUSE_BROWSE_RESULTS_ADDED` (missing events are noted, as today).
  - On `UPDATED`, read every row of `C_AuctionHouse.GetBrowseResults()`. On `ADDED`, read the event's rows.
  - Each row becomes `capture:Add(WFM.RawKey(row.itemKey), Plain(row.minPrice), Plain(row.totalQuantity), time())`.
  - A capture opens lazily on the first row of a visit.
- **Rows are recorded when:**
  - `db.settings.recordSearches` is on, or
  - the newest query was ours (`MarkOwnQuery`).
- **The hook:** `hooksecurefunc(C_AuctionHouse, "SendBrowseQuery", fn)` (guarded with `pcall`/existence checks). It stores `{ blank = WFM.IsBlankQuery(query), own = <set by MarkOwnQuery just before>, at = time() }` as the newest query, increments `queryCount`, and calls `WFM.OnBrowseQuerySeen(own, blank)` if set.
- **Marking the capture full:** after a page arrives, if `Plain(C_AuctionHouse.HasFullBrowseResults()) == true`, call `capture:MarkFull(time(), own and "self" or "other", blank)`. `blank` is true only when the hook saw a query since the previous `UPDATED` (`queryCount` changed) and that query was blank. A search's results never mark it full.
- **Closing the capture:** on `AUCTION_HOUSE_CLOSED` and at the start of `Send()`. The record comes from `capture:Record(NewRecordMeta())`, where `NewRecordMeta` is today's `NewRecord` fields minus the full-scan ones. It is appended to `db.cheapest`, then `WFM.TrimCaptures(db.cheapest, db.settings.keep)`. The unsent count is incremented.
- **Chat:**
  - Nothing per search.
  - When a capture is marked full with source `"other"`, one result line: `recorded cheapest prices from another addon's AH scan (19,741 items)`.
- **Spike diagnostics** (stay in the product as `/wf debug`):
  - Hook calls seen this session: total, blank, own.
  - `UPDATED`/`ADDED` counts.
  - The open capture's count and coverage.
  - The first three raw rows as `rawKey minPrice totalQuantity`.
  - Whether `itemSuffix` was ever non-zero.

- [ ] **Step 1:** Implement the above in `Core.lua`.
- [ ] **Step 2: Run** `npm test`. Expected: all PASS. The "every addon Lua file compiles" test covers `Core.lua`.
- [ ] **Step 3: Install and commit**

```bash
npm run build && npm run install-addon
git add addon/WoWForeverMCP
git commit -m "Record cheapest prices from AH browse results per visit"
```

- [ ] **Step 4: SPIKE GATE (the user, in game).** Ask the user to:
  1. `/reload`.
  2. Open the AH and let AuctionDetonator sniff.
  3. Search "copper ore" in the AH window.
  4. Screenshot `/wf debug`.
  5. `/wf send`.

  Then read the SavedVariables file and settle the spec's spike checks 1–4:
  - **Hook sees others' calls?** Coverage stays as built, or Task 6's 80% fallback carries it. (Settled: it does, so the fallback was dropped; see Task 6.)
  - **`itemSuffix` present?**
  - **`minPrice` per unit?** Compare a stackable non-commodity with Blizzard's ladder.
  - **Count matches AuctionDetonator's "Scan done: N items"?**

  Record the findings in the plan workspace ledger. Tasks 3–8 can run before this gate. Tasks 9–11 wait for it.

## Phase B: Node side (independent of the spike)

### Task 3: Parse capture records (save format v2)

**Files:**
- Modify: `src/auction/gameFormat.ts`
- Test: `src/auction/gameFormat.test.ts`

**Interfaces:**
- Produces:
  - `interface GameCaptureRecord { id: string; startedAt: number; endedAt: number; coverage: "full" | "partial"; fullAt?: number; fullSource?: "self" | "other"; fullBlank?: boolean; items: number; region: string; ruleset: string; character: string; playerFaction: string; ahFaction: "Alliance" | "Horde" | "Neutral"; zone: string; subzone: string; mapID: number; interface: number; addon: string; data: string }`
  - `interface CheapestRaw { rawKey: string; itemId: number; itemLevel: number; suffix: number; petSpecies: number; minPrice: number; totalQty: number; seenAt: number }`. `seenAt` is epoch seconds (`startedAt + offset`).
  - `parseSavedVariables(text)` now returns `{ version: number; scans: GameScanRecord[]; cheapest: GameCaptureRecord[] }`.
  - `decodeCaptureData(data: string, startedAt: number): CheapestRaw[]`.

- [ ] **Step 1: Write failing tests:**
  - **`parseSavedVariables reads cheapest captures`:** a v2 file with one scan and one capture. Assert `version === 2`, `cheapest.length === 1`, and `cheapest[0].coverage === "full"`.
  - **`decodeCaptureData decodes rows`:** `decodeCaptureData("2772:15:0:0|450|38|30;15000:30:1203:0|99000|1|2", 1000)` deep-equals `[{ rawKey: "2772:15:0:0", itemId: 2772, itemLevel: 15, suffix: 0, petSpecies: 0, minPrice: 450, totalQty: 38, seenAt: 1030 }, { rawKey: "15000:30:1203:0", itemId: 15000, itemLevel: 30, suffix: 1203, petSpecies: 0, minPrice: 99000, totalQty: 1, seenAt: 1002 }]`.
  - **`Lua capture encoder round-trips through decodeCaptureData`:** use `runSettings` with Task 1's `NewCapture` and compare the decoded result.
  - **`decodeCaptureData("")`** returns `[]`.
- [ ] **Step 2:** Run and see them fail: `npx tsc` fails with a missing export.
- [ ] **Step 3:** Implement. `parseSavedVariables` reads `db["cheapest"]` with `arrayOf`, like `scans`.
- [ ] **Step 4:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/gameFormat.test.js`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "Parse the addon's cheapest-price captures"`.

### Task 4: Key mapping and the overlay (pure)

**Files:**
- Create: `src/auction/cheapest.ts`, `src/auction/cheapest.test.ts`

**Interfaces:**
- Consumes: `CheapestRaw` (Task 3) and `LadderStep` (`summarize.ts`).
- Produces:
  - `type MappedRow = { itemKey: string; minPrice: number; totalQty: number; atMs: number }`.
  - `mapCaptureKeys(rows: CheapestRaw[], keysForItem: (itemId: number) => string[]): { mapped: MappedRow[]; setAside: { suffix: number; bonus: number; pets: number } }`. The rules:
    - `petSpecies > 0` → pets.
    - `suffix !== 0` → suffix.
    - `keysForItem(id)` contains any key with `":"` → bonus.
    - Otherwise → `String(itemId)`.
  - `LadderStep` gains an optional `unknown?: true`. An unknown step has `quantity: 1`, so cost walks count 1 unit.
  - `type CheapestRow = MappedRow & { coverage: "full" | "partial"; captureId: string }`.
  - `overlayLadder(steps: LadderStep[] | undefined, row: CheapestRow): LadderStep[]`.

- [ ] **Step 1: Write failing tests** in `cheapest.test.ts`:
  - **mapping:**
    - `{2772, suffix 0}` with `keysForItem → ["2772"]` maps to `"2772"`.
    - With `keysForItem → []` it maps to `"2772"`.
    - With `keysForItem → ["2077", "2077:12742"]` it is set aside as `bonus`.
    - `suffix 1203` is set aside as `suffix`.
    - `petSpecies 40` is set aside as `pets`.
  - **overlay:** base list `[{price:100,quantity:5},{price:120,quantity:3},{price:150,quantity:10}]`:
    - min 120: `[{price:120,quantity:3},{price:150,quantity:10}]` (the 100 step is dropped).
    - min 130: `[{price:130,quantity:1,unknown:true},{price:150,quantity:10}]`.
    - min 80: `[{price:80,quantity:1,unknown:true}, ...the three steps]`.
    - min 100: unchanged.
    - min 200 (above every step): `[{price:200,quantity:1,unknown:true}]` (Review Focus 3).
    - `undefined` base list with min 70: `[{price:70,quantity:1,unknown:true}]`.
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement `mapCaptureKeys` and `overlayLadder` per the spec's overlay rules. Add `unknown?: true` to `LadderStep` in `summarize.ts`. Check that `planRoute`'s cost walk (`route.ts`) needs no change, since `quantity: 1` already holds.
- [ ] **Step 4:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/cheapest.test.js`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "Map cheapest captures to item keys and lay them over price ladders"`.

### Task 5: Store: capture tables, overlay in ladders and latest

**Files:**
- Modify: `src/auction/store.ts`
- Test: `src/auction/store.test.ts`

**Interfaces:**
- Consumes: `CheapestRow` and `overlayLadder` (Task 4).
- Produces:
  - `interface CaptureMeta { captureId: string; house: number; startedMs: number; endedMs: number; fullAtMs?: number; fullSource?: "self" | "other"; coverage: "full" | "partial"; character: string; items: number; setAside: number }`.
  - `saveCheapestCapture(meta: CaptureMeta, rows: MappedRow[], nowMs: number): boolean`. It returns false when already saved, and prunes the house's `game_cheapest` rows and `game_captures` older than `nowMs - 48h` in the same transaction.
  - `hasCheapestCapture(id: string): boolean`.
  - `lastCheapestCapture(house: number): CaptureMeta | undefined`.
  - `cheapestOverlay(house: number, keys?: string[]): { rows: Map<string, CheapestRow>; unlisted: Set<string> }`. Rows are each key's newest capture row whose `at` is after the key's base time. `unlisted` holds the keys the overlay marks "not listed now". Rules:
    - **Base time per key:** the time of the current source of the key's endpoint (`keys.ep` via `currentSources`). For a key with no `keys` row, the base time is the max of both endpoints' times.
    - **Unlisted:** the newest `full` capture with `ended > base time` has no row for the key, no later capture has one, the key has no `":"`, and `itemKeysForItem(house, itemId)` has no `":"` key.
  - `ladders`, `allLadders` and `ladder` apply `overlayLadder` to every key in `rows`, drop `unlisted` keys, and add keys present only in captures.
  - `latest` applies the overlay to `LatestRow`:
    - **Key in `rows`:** `low = min`, `quantity = totalQty`, `at = row.atMs`, `listedNow = true`, `cheapest = { atMs, coverage, captureId }`.
    - **Key in `unlisted`:** `listedNow = false`.
    - `median` is kept.
  - `LatestRow` gains an optional `cheapest?: { atMs: number; coverage: "full" | "partial"; captureId: string }`.
  - `blizzardLadders`, the medians, `history` and `hourlyMedianCV` are unchanged.
- **New DDL in `GAME_DDL`:**
  - `game_captures(capture_id TEXT PRIMARY KEY, house INTEGER NOT NULL, started_s INTEGER NOT NULL, ended_s INTEGER NOT NULL, full_at_s INTEGER, full_source TEXT, coverage TEXT NOT NULL, character TEXT NOT NULL, items INTEGER NOT NULL, set_aside INTEGER NOT NULL) WITHOUT ROWID`.
  - `game_cheapest(capture_id TEXT NOT NULL, house INTEGER NOT NULL, item_key TEXT NOT NULL, at_s INTEGER NOT NULL, min_price INTEGER NOT NULL, total_qty INTEGER NOT NULL, coverage TEXT NOT NULL, PRIMARY KEY (capture_id, item_key)) WITHOUT ROWID`.
  - Indexes `game_cheapest_key ON game_cheapest(house, item_key, at_s)` and `game_captures_house ON game_captures(house, ended_s)`.
  - Add both tables to `OUR_TABLES`.

- [ ] **Step 1: Write failing tests** in `store.test.ts`, using the file's existing helpers to save a Blizzard snapshot at T:
  - **`a capture newer than the base list lays its cheapest price over the ladder`:** `ladder(house, "2772")` starts with `{price: min, unknown: true}`. `latest` gives `low === min`, `listedNow === true` and a `cheapest` field.
  - **`a capture older than the endpoint's current source changes nothing`** (Review Focus 2).
  - **`a newer partial capture without the key keeps the older full capture's row`** (Review Focus 4).
  - **`a full capture without a mappable key marks it not listed; a bonus-id key never is`:** `allLadders` lacks `"2772"` but keeps `"2077:12742"`, and `latest` has `listedNow === false` for `"2772"`.
  - **`captures don't change medians or history`:** `allMediansSince` and `history` are identical before and after `saveCheapestCapture`.
  - **`saveCheapestCapture is idempotent and prunes rows older than 48 h`.**
  - **`a key only in a capture appears in allLadders when newer than both endpoints`.**
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement. Keep the overlay lookups to grouped queries: one query for the newest row per key since the oldest base time, and one query for the newest full capture.
- [ ] **Step 4:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/store.test.js`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "Store cheapest captures and lay them over current ladders"`.

### Task 6: Import captures

**Files:**
- Modify:
  - `src/auction/gameImport.ts`
  - `src/auction/gameHouse.ts` (`mapScanToHouse`'s `scan` parameter type becomes `Pick<GameScanRecord, "region" | "ruleset" | "ahFaction">`)
- Test: `src/auction/gameImport.test.ts`

**Interfaces:**
- Consumes: Tasks 3–5.
- Produces:
  - `GameImportResult` gains `captures: { house: HouseInfo; captureId: string; atMs: number; items: number; coverage: "full" | "partial"; setAside: number; character: string }[]`.
  - `SAVE_FORMAT` is replaced by `SAVE_FORMATS = new Set([1, 2])`. The "newer addon" message is kept for anything above 2.

Per capture:
1. Skip it if `hasCheapestCapture(id)`.
2. Validate: finite `endedAt`, a non-empty `character`, `ahFaction` one of the three, at least one decoded row. Failures go through `skip(id, reason)` as for scans.
3. Map the keys with `mapCaptureKeys(rows, (id) => store.itemKeysForItem(house, id))`. This needs the house first, so map the house with `mapScanToHouse(capture, itemsForOverlap, …)`, where `itemsForOverlap` holds the rows with `suffix === 0 && petSpecies === 0` as `GameItem { itemKey: String(itemId), itemId, kind: "?", steps: [{ price: minPrice, quantity: totalQty, listings: 1 }] }`.
4. Resolve the coverage:
   - `"full"` stays full.
   - `"partial"` stays partial, whatever its `fullAt`, `fullSource` and `fullBlank`. (The plan first upgraded a partial capture with `fullBlank === false` to full at 80% coverage of the Blizzard keys, the spec's blind-hook fallback. It was dropped after the spike showed the hook sees other callers' queries: it turned searches and interrupted scans into full captures.)
   - `fullAtMs` and `fullSource` are stored only for a full capture, so a partial one reads as "searches".
5. `saveCheapestCapture(meta, mapped, nowMs)` with `setAside` = the sum of set-aside counts. Busy-DB errors are rethrown, and other save errors become skips, as for scans.

- [ ] **Step 1: Write failing tests:**
  - **`imports a capture into the house and lays it over the ladder`:** after import, `store.ladder` shows it.
  - **`a capture with only suffix gear imports with 0 rows and marks nothing unlisted`** (Review Focus 1).
  - **`a capture is full only when the addon recorded a blank full read`** (a partial capture with `fullBlank: false` and full coverage stays partial; it replaced the 80% fallback test).
  - **`a version-1 file still imports its scans`** and **`a version-3 file is skipped with the newer-addon message`.**
  - **`the same capture in a rewritten file imports once`.**
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/gameImport.test.js dist/auction/gameHouse.test.js`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "Import the addon's cheapest-price captures"`.

### Task 6b: Learn the gear-version table (suffix → bonus id)

Added after the in-game test, by the user's decision. The spec section is "Learned gear-version table".

**Files:**
- Modify: `src/auction/cheapest.ts`, `src/auction/gameImport.ts`
- Test: `src/auction/cheapest.test.ts`, `src/auction/gameImport.test.ts`

**Interfaces:**
- Consumes:
  - `CheapestRaw` (Task 3) and `mapCaptureKeys` (Task 4).
  - `store.blizzardLadders`, `store.lastModified(house, "main")`, `store.getMeta`/`setMeta` and `store.itemKeysForItem`.
- Produces:
  - `learnSuffixMap(rows: CheapestRaw[], keysForItem: (itemId: number) => string[], ladders: Map<string, LadderStep[]>): Map<number, number>`. It returns the accepted entries only: at least 3 votes, and the winner holds at least 90% of that suffix's votes.
  - `mapCaptureKeys(rows, keysForItem, suffixMap?: Map<number, number>)`. The third parameter is optional, so existing callers are unchanged.
  - `GameImportResult.learned: number`.
  - The meta key `suffix_bonus_map`: JSON object, suffix → bonus.

- [ ] **Step 1: Write failing tests:**
  - **`learnSuffixMap` with real-shaped data:**
    - item 10058 with keys `10058:12718 (17600 x1)`, `10058:12719 (17600 x3)`, `10058:12720 (17600 x2)` and rows `50:14299=17600x2`, `50:14300=17600x1`, `50:14301=17600x3`;
    - item 10060 with `12720 (10000 x1)` and row `14299=10000x1`, plus two more items that agree, so each suffix gets 3 votes;
    - the result is `{14299→12720, 14300→12718, 14301→12719}`.
  - **A suffix with 2 votes** is not accepted.
  - **A suffix whose votes split 80/20** is not accepted.
  - **A row whose price matches two candidate keys** casts no vote.
  - **`mapCaptureKeys` with a map:**
    - suffix 14310 with map `{14310→12730}` and keys `["10104:12730", "10104:12745"]` → `"10104:12730"`;
    - with keys `["2077:12730.12701"]` only → set aside as `bonus`;
    - with no keys → `"10104:12730"`;
    - unmapped suffix → set aside as `suffix`.
  - **Importer:**
    - a full capture ending 10 min after a Blizzard `main` snapshot learns the table, saves it in meta, and imports its suffix rows under bonus keys;
    - a capture 2 h after the snapshot learns nothing but uses the table already in meta;
    - a partial capture never learns (since the 80% fallback was dropped, "full" means the addon recorded a blank full read, so a search or a cut-short scan never teaches the table);
    - `learned` counts the new entries.
- [ ] **Step 2:** Run the tests and see them fail.
- [ ] **Step 3:** Implement. Read and write the meta table once per import call. Learning happens per capture, before mapping that capture.
- [ ] **Step 4:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/cheapest.test.js dist/auction/gameImport.test.js`, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "Learn which gear version each search suffix is, and price random-stat gear from captures"`.

### Task 7: Tool output

**Files:**
- Modify: `src/auction/tools.ts`, `src/auction/deals.ts`
- Test: `src/auction/tools.test.ts`, `src/auction/deals.test.ts`, `src/auction/craftTools.test.ts`

**Interfaces:**
- Consumes:
  - `LatestRow.cheapest` and `LadderStep.unknown` (Task 5).
  - `store.lastCheapestCapture` (Task 5).
- Produces:
  - **`Deal`** gains `quantityUnknown: boolean` and `listedInAll?: number`. `findDeals` gains an optional `listedInAll?: Map<string, number>` in `DealOpts`. `deeperSteps` counts known steps only.
  - **`pricesFrom(store, houseId, nowMs, overlay?)`:** when an overlay applied for the house (the house's `cheapestOverlay`, passed in when the tool call already has it, has any row or unlisted key; it only holds rows newer than each key's own endpoint base), it prefixes `cheapest prices from <label>, <n> min ago; other prices from ` for `store.lastCheapestCapture(house)`. (First built as "the capture is newer than the newer endpoint source", which hid a capture still newer than the other endpoint's base.) `<label>` depends on `fullSource`, for a full capture only:
    - `self` → `in-game scan by X`
    - `other` → `another addon's AH scan seen by X`
    - none, or a partial capture → `searches by X`
  - **One overlay per tool call:** `find_auction_deals` looks up `cheapestOverlay(house)` once and passes it to `allLadders(house, overlay)`, the listed-in-all counts and `pricesFrom`.
  - **`get_item_prices`:** a row with `cheapest` shows `quantity: "unknown at <low>; <n> listed in all"` and `as_of` = the capture row time.
  - **`find_auction_deals`:** when the best step is unknown, it shows `quantity_at_price: "unknown"` and `listed_in_all: <n>`.
  - **`get_auction_houses`:** each house gains `last_cheapest_capture: { at, character, coverage, items } | null`.
  - **Crafting tools:** no code change. They read `ladders`/`latest`, so add one test proving `plan_profession_leveling` prices a reagent from an overlay step.

- [ ] **Step 1: Write failing tests** for each bullet above, with exact strings, e.g. `"cheapest prices from another addon's AH scan seen by Not, 2 min ago; other prices from Blizzard snapshot, 38 min ago"`.
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "Say where cheapest prices came from and when quantities are unknown"`.

### Task 8: Tray and the import command

**Files:**
- Modify: `src/auction/tray.ts` (`gameImportSummary`), `src/collect.ts` (no logic change beyond passing the result through), `tray/tray.ps1`
- Test: `src/auction/tray.test.ts`, `src/trayScript.test.ts`

**Interfaces:**
- Consumes: `GameImportResult.captures` (Task 6).
- Produces: `gameImportSummary(r, nowMs)` gains `captures: { faction, house, items, ageMin, partial: boolean }[]`.

- [ ] **Step 1: Write failing tests:**
  - **`gameImportSummary`** includes captures.
  - **The tray script** has a capture line: `trayScript.test.ts` asserts it contains `Imported in-game cheapest prices $Dot` and `(partial)`, and stays ASCII.
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement. In `tray.ps1`, after the scan loop, add `foreach ($c in @($s.captures))`, writing `Imported in-game cheapest prices $Dot {faction} ({house}) $Dot {items:N0} items $Dot {ageMin} min old` plus ` (partial)` when partial.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "Log imported cheapest-price captures in the tray"`.

## Phase C: addon UI and our own scan (after the spike gate)

### Task 9: Our own cheapest scan; full scan on demand

**Files:**
- Modify: `addon/WoWForeverMCP/Core.lua`, `addon/WoWForeverMCP/Cheapest.lua`
- Test: `src/auction/gameFormat.test.ts` (pure parts)

**Interfaces:**
- Consumes: Task 2's `WFM.MarkOwnQuery`, `WFM.OnBrowseQuerySeen`, `WFM.Capture`.
- Produces (for Tasks 10–11):
  - `WFM.CheapScan()` starts or stops our scan.
  - `WFM.CheapScanState()` returns nil or `{ pages, items, startedAt }`.
  - `WFM.FullScan()` is today's `ManualScan`.
  - `WFM.FullCooldownLeft()`.
  - `WFM.ScanNow` is removed. Options and Window call the two functions above.
- **Pure, in `Cheapest.lua`:** `WFM.ScanStep(state, event, now)`, a small state machine (`"idle" | "waiting" | "done" | "stopped"`). Events are `"start"`, `"answer"` (with `full`), `"other-query"` and `"tick"`. It returns the next action: `"send-first" | "send-more" | "finish" | "stop-search" | "stop-timeout" | "none"`. It stops after 30 s with no answer.
- **Core:**
  - Sends via `WFM.MarkOwnQuery(true)` then `C_AuctionHouse.SendBrowseQuery({ searchString = "", sorts = {}, filters = {}, itemClassFilters = {} })`, then `RequestMoreBrowseResults()` per answer until full.
  - `/wf cheap` runs it.
  - When `cheapOnOpen` is on, it starts 1.5 s after `AUCTION_HOUSE_SHOW`.
  - **Chat lines (spec wording):**
    - Start: `cheapest scan of the Horde AH…`.
    - End: `cheapest prices for N items in S s. Send to Claude to update`.
    - Stopped by a search: `cheapest scan stopped by a search; press Cheapest scan to run it again`.
    - Timeout: `the game didn't answer; try again`.
    - A page line every 10 pages ("progress" kind).
  - **Full scan:** remove `OnShow`'s auto-ask and every `autoScan` read. `/wf scan` and the button are the only ways in.

- [ ] **Step 1: Write failing tests** for `ScanStep`:
  - `start` gives `send-first`.
  - `answer` (not full) gives `send-more`.
  - `answer` (full) gives `finish`.
  - `other-query` while waiting gives `stop-search`.
  - `tick` at 30 s after the last send gives `stop-timeout`.
  - `other-query` when idle gives `none`.
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement the pure state machine and the Core glue.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "Run our own cheapest scan on demand; full scan only on demand"`.

### Task 10: The WF window

**Files:**
- Create: `addon/WoWForeverMCP/Window.lua` (add it to `.toc` after `Core.lua` and to the `.toc` list test)
- Modify:
  - `addon/WoWForeverMCP/Settings.lua` (`WFM.WindowLines(info)`, pure)
  - `addon/WoWForeverMCP/Core.lua` (`/wf` toggles the window; the old status block moves to `/wf status`; `/wf debug` stays)
- Test: `src/auction/gameFormat.test.ts`

**Interfaces:**
- Consumes:
  - `WFM.LastCapture`, `WFM.UnsentCount`, `WFM.CheapScan`, `WFM.CheapScanState`, `WFM.FullScan`, `WFM.FullCooldownLeft`, `WFM.Send`, `WFM.OpenOptions` and `WFM.AHOpen`.
  - The full-scan reading info from `WFM.PanelStatusLines`'s inputs.
- Produces: `WFM.ToggleWindow()` and `WFM.ShowWindow(show)` (used by Task 11).
- **`WFM.WindowLines(info)`** returns the window's status lines. `info = { ahFaction, capture = { endedAt, items, coverage, fullSource }, now, lastFullAt, cooldownLeft, unsent, cheapScan = { pages, items } or nil, fullReading = { next, total, waiting } or nil }`. The lines:
  - `Horde AH`.
  - `Cheapest prices: 2 min ago · 19,741 items (another addon)`. With `(partial)` when partial. `(your scan)` for `self`, `(searches)` with no full source, and `Cheapest prices: none yet` without a capture.
  - `Full scan: 3 h ago · next allowed now`, or `next allowed in 11 min`.
  - `Unsent: 2`.
  - While running: `Cheapest scan: page 14 · 9,800 items`, or the full-scan reading line from `PanelStatus`.
- **Frame:**
  - Movable, with `[x]` and Escape (`UISpecialFrames`) closing it.
  - Docks `TOPLEFT` to `AuctionHouseFrame`'s `TOPRIGHT` while the AH is shown and `windowPos` is nil.
  - Dragging saves `windowPos`. Right-clicking the title clears it and re-docks; the title tooltip says so.
  - It opens with the AH when `windowOpen` was true at the last close.
  - Buttons:
    - **Cheapest scan:** shows Stop while running, disabled with an "open the AH" tooltip when closed.
    - **Full scan:** disabled with the countdown text during the cooldown; tooltip "the game sometimes doesn't answer".
    - **Send to Claude.**
    - **Settings…**
  - A 1 s ticker runs only while shown.

- [ ] **Step 1: Write failing tests** for `WindowLines`, covering each line variant above with exact strings, using U+00B7 `·` (`\194\183` in Lua).
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement `WindowLines`, `Window.lua` and the `/wf` changes.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5: Commit:** `git commit -m "Add the WF window beside the auction house"`.

### Task 11: Minimap button and settings page

**Files:**
- Create: `addon/WoWForeverMCP/Minimap.lua` (add it to `.toc` after `Window.lua` and to the list test)
- Modify:
  - `addon/WoWForeverMCP/Settings.lua` (`WFM.MinimapPosition(angle, radius)` returns `x, y`, pure; `WFM.SendGuard(info)` returns `"nothing" | "warn" | "send"`, pure)
  - `addon/WoWForeverMCP/Options.lua`
  - `addon/WoWForeverMCP/Core.lua` (`Send` uses `SendGuard`)
- Test: `src/auction/gameFormat.test.ts`

**Interfaces:**
- Consumes: `WFM.ToggleWindow`, `WFM.UnsentCount`, `WFM.LastCapture`, `WFM.Send`.
- **`SendGuard({ unsent, reading, warned })`:**
  - `unsent == 0` and not reading → `"nothing"`.
  - Reading and not warned → `"warn"`.
  - Otherwise → `"send"`.
- **Minimap right-click:**
  - `"nothing"` → chat `nothing new to send`.
  - `"warn"` → today's warning text.
  - `"send"` → `ReloadUI()`.
  - `/wf send` keeps today's behavior (it may reload with nothing unsent).
- **Minimap button:**
  - Dragging moves it around the minimap edge and saves `minimapAngle`.
  - Left-click → `WFM.ToggleWindow()`.
  - Tooltip:
    - `WoW Forever MCP`
    - `Unsent: N · cheapest prices X min ago`
    - `Left-click: open window`
    - `Right-click: send to Claude (reloads)`
  - Hidden when `showMinimap` is false.
- **Options page:**
  - Remove the auto-scan box.
  - Add boxes for `recordSearches` ("Record cheapest prices from searches"), `cheapOnOpen` ("Run my own cheapest scan when I open the AH") and `showMinimap` ("Show minimap button").
  - Replace "Scan now" with "Cheapest scan" and "Full scan" buttons.
  - The keep dropdown label becomes "Keep up to N unsent scans and captures (each)".
  - `PanelStatus` gains the cheapest line (reuse `WindowLines`' wording).

- [ ] **Step 1: Write failing tests:**
  - **`MinimapPosition`:** angle 0, radius 80 → `80, 0`; 90 → `0, 80` (rounded).
  - **`SendGuard`:** each of the three cases.
  - **`PanelStatus` with a capture line.**
- [ ] **Step 2:** Run and see them fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5:** Run `npm run build && npm run install-addon`, then commit: `git commit -m "Add the minimap button and update the settings page"`.

### Task 12: README

**Files:**
- Modify: `README.md` ("Live prices from in game" section)

- [ ] **Step 1:** Rewrite the section:
  - Cheapest prices are recorded from AH searches (other addons' and yours) by default.
  - The Cheapest scan button runs one yourself.
  - The full scan is on demand and the game sometimes doesn't answer.
  - The WF window and the minimap button (left-click opens, right-click sends).
  - `/wf`, `/wf status`, `/wf cheap`, `/wf scan`, `/wf send`, `/wf debug`, `/wf options`.
  - Claude shows "quantity unknown" for prices from cheapest captures.
- [ ] **Step 2:** Run `npm test`. Expected: all PASS (no README test, so this is a sanity check).
- [ ] **Step 3: Commit:** `git commit -m "Document cheapest-price captures, the WF window and the minimap button"`.

## After all tasks: in-game check (the user)

1. Run `npm run build` and `npm run install-addon`, then `/reload`.
2. Open the AH and let AuctionDetonator sniff.
3. Press Cheapest scan once.
4. Right-click the minimap button.
5. The tray logs `Imported in-game cheapest prices · Horde (114) · … items`.
6. Ask Claude for Copper Ore's price: `prices_from` names the capture.
