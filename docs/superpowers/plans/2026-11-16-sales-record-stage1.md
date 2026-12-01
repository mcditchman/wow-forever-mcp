# Sell Speed and the Profit Record (Stage 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- Estimate how fast each item leaves the AH, from consecutive Blizzard snapshots compared auction by auction (1a).
- Record the user's own posts, AH mail and open listings in the addon (1b).
- Store that record and answer from it: `get_sales_record`, `get_market_report`, and a `sells` field in the price, deal and crafting tools (1c).

**Architecture:**
- **1a, server only:** `collectOnce` keeps the newest snapshot's auctions per house and endpoint as a compact blob (`left_prev`). After each new snapshot is saved, a pure comparison (`src/auction/leftAh.ts`) finds gone auctions and partial buys. The store writes per-interval rows in their own transaction, rolls them up daily and prunes them with the price history.
- **1b, addon:** pure rules in `Sales.lua` (mail subjects, sent time, count-based dedupe, retention). WoW glue in `SalesRecord.lua` (post hooks, mail read, owned listings). New keys `posts`, `mail`, `owned`, `characters` in `WOWFOREVERMCP_DB`, which stays version 2.
- **1c, server:** the importer stores the record in `ah_*` tables owned by `SalesTables` (`src/auction/salesStore.ts`, on the store's connection). A pure ledger (`src/auction/sales.ts`) matches sales to posts and costs them. The tools live in `src/auction/salesTools.ts`.

**Tech Stack:**
- Lua 5.1 (WoW: Forever, Interface 16001), tested under fengari.
- TypeScript on Node 22.13+, `node:sqlite`, `node:test`, zod.
- PowerShell 5.1 tray.

**Spec:** `docs/superpowers/specs/2026-11-16-sales-and-inventory-design.md`, sections Stage 1a, 1b, 1c, "Review focus", "Spike checks" (read it; it is binding). Stages 2 and 3 are out of scope.

## Global Constraints

- **Lua 5.1:**
  - No `goto` and no `//`.
  - Whole numbers are written with `string.format("%.0f", n)`, never `%d`.
  - Every WoW value goes through `Plain()` before compare or arithmetic.
- **License:** MIT. No AuctionDetonator code, and no libraries.
- **`tray/tray.ps1`** stays ASCII only (`/^[\x00-\x7F]*$/`). The middle dot is `$Dot`.
- **No new npm dependencies.**
- **`SCHEMA_VERSION` stays `"2"`.**
  - The `left_*` tables are created in place (a `LEFT_DDL` run beside `GAME_DDL`) and added to `OUR_TABLES`.
  - The `ah_*` tables are created in place and are **not** in `OUR_TABLES`. The record is "kept forever", so a later schema bump must not drop it.
- **Nothing breaks or slows the hourly collect:**
  - The comparison runs only after `saveSnapshot` returned true, and after that endpoint's `CollectResult` is pushed.
  - It runs in its own `try/catch` and its own `BEGIN IMMEDIATE` transaction.
  - Any error is logged once per collect as `left-AH comparison for house <h> <endpoint> failed: <msg>` and changes no result.
  - A failed comparison leaves `left_prev` as it was. The next one then sees a longer gap, which the bucket rule already handles.
- **Nothing changes how the cheapest scan or the full scan behaves.** Use `hooksecurefunc` only. Never call `C_AuctionHouse.QueryOwnedAuctions`, `TakeInboxItem`, `TakeInboxMoney`, `AutoLootMailItem` or `GetInboxText`.
- **Comparison rules (spec 1a, verbatim values):**
  - Gone = an id in the previous snapshot and missing now.
  - Partial buy = a commodity id still present with a smaller quantity. The drop counts as sold.
  - Left early when the previous bucket's minimum time left is longer than the gap (strictly `min > gap`).
  - Bucket minimums: SHORT 0, MEDIUM 30 min, LONG 2 h, VERY_LONG 12 h. Bucket maximums for the bucket check: SHORT 30 min, MEDIUM 2 h, LONG 12 h, VERY_LONG 48 h. An unknown `time_left` has minimum 0.
  - Skip the comparison when the gap is over 48 h, or when there is no previous snapshot. Either way the previous-auctions record is still replaced.
  - A snapshot whose data time is not after the stored record's changes nothing.
  - Auctions without a unit price (main auctions with no buyout) are left out, the same rule `summarize()` uses. Item keys come from `variantKey`. Main and commodity keys stay separate.
  - Early-left "cheap" quantity = early-left auctions priced at or under that key's previous-snapshot median. That median is the lower, quantity-weighted median `summarize()` would give.
- **Reading the estimate:**
  - The window defaults to 7 days.
  - `left_per_day` = (early-left quantity + partial buys) / hours covered x 24. Hours covered count only compared intervals of the key's endpoint.
  - `left_share` = early-left listings / (early-left + late-left listings), or null when none left.
  - `days` = distinct UTC days with compared intervals.
- **Label (exact copy, everywhere the estimate appears):** `left the AH: an estimate. Cancels count in it, and listings bought within an hour of posting don't.`
- **Retention:**
  - Interval rows follow `AH_HOURLY_DAYS` (default 14; 0 = forever).
  - The daily rollup follows `AH_DAILY_DAYS` (default 0 = forever).
  - The `ah_*` record is kept forever.
- **Mail (spec 1b):**
  - Sent time = now - (30 days - daysLeft), floored to the second. It is stable across reads to within seconds.
  - **One entry per mail, matched by nearest time** (Ruling, replacing the spec's 10-minute rounding and counts):
    - A mail's group is account, character, kind, item name, count and money.
    - Merging one read into the stored entries goes group by group. The read's mails and the stored entries are sorted by sent time. Each read mail takes the nearest unmatched stored entry of its group within `MAIL_MATCH_S = 300` seconds. A read mail with no match is a new entry.
    - So five equal stacks sold at once are five entries. Mails 10 minutes apart stay apart. Drift never splits one mail.
    - The addon and the server (`saveMail`, against stored rows of the same group) use the same rule. A match fills null invoice fields.
  - Kinds are `sold`, `bought`, `expired`, `cancelled`. Mail whose invoice type is `seller_temp_invoice` ("Sale Pending") is ignored.
- **Addon retention:** records stay until sent. After a send, posts older than 48 h and mail older than 31 days (by sent time) are dropped. Caps are 500 posts and 1000 mail entries, oldest first.
- **Save format:** `WOWFOREVERMCP_DB.version = 2`, with additive keys `posts`, `mail`, `owned`, `characters`. The server accepts {1, 2}. The import's file signature tag goes from `f2` to `f3`, so every save file is read once more.
- **Addon copy:**
  - Window line: `Sales record: N new since last send`.
  - Settings box: `Record my auctions and AH mail`, setting `recordSales`, default `true`.
- **Which house:**
  - Posts and owned listings use the open AH's faction (`AHFaction`).
  - A sale, expiry or cancel takes its house from the post it matches. Without a match, it uses the character's faction house.
  - A purchase always uses the character's faction house.
  - Results are reported per house of the sale.
- **Characters:**
  - `WOW_CHARACTERS` = `"Name Surname, Name Surname"`. The default character is always included.
  - Records are keyed by account folder plus first name.
- **Cost of a sale (A, market value at the time of sale), tried in this order:**
  1. **Flip:** any of the user's characters bought the same item before the sale and within 14 days. Cost = what was paid, oldest purchase first, consuming purchased units.
  2. **Craft:** a recipe known to one of the user's characters makes it. Cost = reagents at that day's median, using the cheapest recipe. A reagent with no median that day uses `ItemNames.vendorPrice` when above 0, marked `vendor_estimated`.
  3. **Neither:** "no known cost". Totals show "profit where cost is known" apart from "sales with no known cost".
- **`sells`:**
  - Shape: `{ source: "yours" | "market", per_day, share, days, note }`.
  - "yours" when the user's own record has at least 3 listings (sold, expired or cancelled mails) of that item on that house in the last 30 days. Otherwise "market" (7-day window).
- **Tool limits:**
  - `get_market_report`: up to 25 items, days default 30.
  - `get_sales_record`: days default 7, grouping `item | day | character`, default `item`.
- **Test runs:**
  - Everything: `npm test` (tsc + every test).
  - One file: `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/<name>.test.js`.
- **Never open `.cache/auction.db`** while executing. Tests use temp DBs.

## Review Focus

1. **A server that was off for hours.** With a 10 h gap, gone SHORT, MEDIUM and LONG auctions are late. Only VERY_LONG is early. Over 48 h nothing is counted, but the record is replaced. Test: Task 2.
2. **Two characters (or two accounts with the same first name) selling the same item on the same day.** Mail keys and post matching keep them apart. Tests: Task 8 (keys) and Task 11 (matching).
3. **The same mail seen across many mailbox opens with daysLeft drifting by seconds.** No duplicates, in the addon or on the server. Equal stacks sold at once still count one each, and two identical mails 10 minutes apart stay two. Tests: Task 5 (addon) and Task 8 (server).
4. **A sale with no post record** (posted before the addon was installed). It still counts, its time to sell is unknown, and its id comes from the item name. Tests: Task 11 and Task 12.
5. **A reagent with no price on the sale day.** The craft cost is partial and the sale goes with "no known cost" in the totals, naming the missing reagent. It never under-counts silently. Tests: Task 11 and Task 12.

---

## Phase 0: the in-game spike (a gate for Phase B only)

### Task 1: `/wf spike`: read-only diagnostics for mail, posts, owned auctions and the surname

**Files:**
- Create: `addon/WoWForeverMCP/Spike.lua` (add it to `.toc` after `Core.lua`)
- Modify: `addon/WoWForeverMCP/Core.lua` (slash handler: `spike` calls `WFM.Spike(rest)`, where `rest` is the text after the command; add `spike` to the help line)
- Test: `src/auction/gameFormat.test.ts` (the `.toc` list test expects `["Encode.lua", "Settings.lua", "Cheapest.lua", "Core.lua", "Spike.lua", "Window.lua", "Minimap.lua", "Options.lua"]`; Tasks 5 and 6 extend it)

**Interfaces:**
- Produces: `WFM.Spike(rest)`. It stays in the product as a diagnostic. Nothing later depends on its code, only on the recorded results.

What `Spike.lua` does (own event frame, everything in `pcall`, local `Plain`/`Try` copies):
- **On load:**
  - `hooksecurefunc(C_AuctionHouse, "PostItem", ...)` and `"PostCommodity"`, when they exist.
  - Each firing appends one line with:
    - the time;
    - the argument types;
    - `C_Item.DoesItemExist(loc)`, `C_Item.GetItemLink(loc)` and `C_AuctionHouse.GetItemKeyFromItem(loc)` as `WFM.RawKey`;
    - the deposit, from `C_AuctionHouse.CalculateItemDeposit(loc, duration, quantity)` or `CalculateCommodityDeposit(itemID, duration, quantity)`;
    - duration, quantity and price args.
- **Events:**
  - `AUCTION_HOUSE_AUCTION_CREATED`: all args.
  - `OWNED_AUCTIONS_UPDATED`: count, `C_AuctionHouse.GetNumOwnedAuctions()`, and the first 3 `GetOwnedAuctionInfo(i)` tables as `key=value` (`itemKey` via `WFM.RawKey`).
  - `MAIL_SHOW` and `MAIL_CLOSED`: track whether the mailbox is open.
  - `MAIL_INBOX_UPDATE`: count.
- **`/wf spike`:**
  - Prints the counters.
  - When the mailbox is open, for every `i <= GetInboxNumItems()` it prints:
    - every return of `GetInboxHeaderInfo(i)`, with daysLeft via `%.4f`;
    - every return of `GetInboxInvoiceInfo(i)`;
    - `GetInboxItem(i, 1)` and `GetInboxItemLink(i, 1)`.
  - Prints the globals `AUCTION_SOLD_MAIL_SUBJECT`, `AUCTION_WON_MAIL_SUBJECT`, `AUCTION_EXPIRED_MAIL_SUBJECT`, `AUCTION_REMOVED_MAIL_SUBJECT`, `AUCTION_OUTBID_MAIL_SUBJECT` and `AUCTION_INVOICE_MAIL_SUBJECT`.
  - Surname probes:
    - `UnitName("player")`, `UnitFullName("player")`, `GetUnitName("player", true)` and `UnitPVPName("player")`;
    - every key matching `[Ss]urname` in each global table whose name starts `C_`, and in `_G` itself.
- **`/wf spike reset`** clears the saved lines.
- **Saving:** every line also goes to `WOWFOREVERMCP_DB.spike = { at, lines }`, capped at 400 lines, so the results arrive in the save file. The server ignores unknown keys, so this is safe.

- [ ] **Step 1:** Update the `.toc` list test, then run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/gameFormat.test.js`. Expected: FAIL (the list differs).
- [ ] **Step 2:** Implement `Spike.lua`, the `.toc` line and the slash branch.
- [ ] **Step 3:** Run `npm test`. Expected: all PASS (the compile test covers `Spike.lua`).
- [ ] **Step 4:** `npm run build && npm run install-addon`, then commit: `git commit -m "Add /wf spike: read-only diagnostics for AH mail, post hooks and owned auctions"`.
- [ ] **Step 5: SPIKE GATE (the user, in game).** Ask the user to:
  1. `/reload`.
  2. Have at least one sold, one bought (buy something cheap), one expired and one cancelled AH mail. Open the mailbox and type `/wf spike`.
  3. Post one gear item and one stack of a commodity with the Blizzard AH UI, then `/wf spike`.
  4. Open the AH's Auctions tab, then `/wf spike`.
  5. `/reload`.

  Then read the `spike` key in `_forever_/WTF/Account/*/SavedVariables/WoWForeverMCP.lua` and fill in **Spike results** at the end of this plan.
- [ ] **Step 6: Record results and pick the paths.** Each result decides a path in Task 6:

| Result | Check | If it holds | Fallback path |
|---|---|---|---|
| R1a | Invoice fields (type, item name, player, bid, buyout, deposit, consignment, count) for sold and bought mail | Task 6 reads invoices | **No invoice data:** sold from subject + money only, `invoice = false`, `count = 1` (or the `(N)` in the subject, if R1b shows one). AH cut and returned deposit are unknown and say so; net received is still right. Bought mail without an invoice has an unknown price, so it can't make a flip. |
| R1b | Subjects match the six globals; whether "Sale Pending" mails exist | `WFM.SubjectPatterns` uses the globals | Use the observed English subject texts as the formats |
| R1c | daysLeft of a fresh mail is about 30 | `MAIL_DAYS = 30` | Set `MAIL_DAYS` to the observed lifetime (Task 5 constant) |
| R1 | No usable mail at all | — | **Stop after Task 4 and Task 13** (market estimate and `get_market_report`; Task 13 then creates `salesTools.ts` and `registerSalesTools` itself). Come back to the user before Tasks 5–12 and 14. |
| R2a | Post hooks fire for the Blizzard UI's post button | Task 6 records posts | **No post hooks:** no posts. Sales and expiries still count from mail, and the share sold still works. Time to sell and lost deposits are unknown. |
| R2b | Item location still valid in the hook (link and deposit) | Deposit recorded | Deposit `nil` (lost deposit unknown). If the link is also gone, treat as no post hooks. |
| R2c | `AUCTION_HOUSE_AUCTION_CREATED` gives an id | `WFM.AttachAuctionID` used | Posts keep `auctionID = nil` (only owned-list matching loses it) |
| R3 | `OWNED_AUCTIONS_UPDATED` fires on the Auctions tab; `GetOwnedAuctionInfo` fields | Task 6 records owned listings | **No owned-auctions event:** open listings are left out; `get_sales_record` says so |
| R4 | A surname API exists | Task 6 writes `characters` | No `characters` entries; surnames come only from `WOW_CHARACTERS` |

Tasks 2–4, 7–13 do not wait for this gate. Task 6 does, and Task 5 waits only for R1b/R1c's constants.

## Phase A: the market estimate (server only; ships first so it starts counting)

### Task 2: The pure comparison

**Files:**
- Create: `src/auction/leftAh.ts`, `src/auction/leftAh.test.ts`
- Modify: `src/auction/summarize.ts` (`RawListing` gains `time_left?: string`)

**Interfaces:**
- Consumes: `RawListing`, `variantKey`, `summarize` (`summarize.ts`); `Endpoint` (`store.ts`, type only).
- Produces:
  - `type Bucket = 0 | 1 | 2 | 3 | 4` (unknown, SHORT, MEDIUM, LONG, VERY_LONG).
  - Constants: `BUCKET_NAME`, `BUCKET_MIN_S = [0, 0, 1800, 7200, 43200]`, `BUCKET_MAX_S = [172800, 1800, 7200, 43200, 172800]`, `MAX_GAP_S = 172800`, and `LEFT_LABEL` (the exact label).
  - `interface PrevAuction { id: number; key: string; qty: number; unitPrice: number; bucket: Bucket }`
  - `interface PrevSnapshot { atS: number; auctions: PrevAuction[] }`
  - `toPrevAuctions(auctions: RawListing[] | undefined): PrevAuction[]`: summarize's price rule; quantity <= 0 counts as 1.
  - `encodePrev(a: PrevAuction[]): Uint8Array` and `decodePrev(b: Uint8Array): PrevAuction[]`. The layout:
    - a u32 header length;
    - a UTF-8 JSON header `{ v: 1, n, keys: string[] }`;
    - then columns: Float64 ids, u32 key indexes, u32 quantities, Float64 unit prices, u8 buckets.
  - `interface LeftCounts { earlyQty: number; earlyListings: number; earlyCheapQty: number; lateQty: number; lateListings: number; partialQty: number; prevQty: number }`
  - `interface Comparison { gapS: number; perKey: Map<string, LeftCounts>; check: Map<string, [consistent: number, inconsistent: number]> }`. `perKey` holds only keys with early, late or partial > 0. `check` keys look like `"LONG>SHORT"`.
  - `compareSnapshots(prev: PrevSnapshot, atS: number, current: PrevAuction[], endpoint: Endpoint): Comparison | { skip: "no gap" | "long gap" }`.
  - **Bucket check:** for each id in both snapshots with known buckets B then C, the pair is consistent iff `[min_B - gap, max_B - gap]` overlaps `[min_C, max_C]`.
  - `interface LeftFigure { per_day: number; cheap_per_day: number; share: number | null; days: number }`
  - `leftFigure(c: Pick<LeftCounts, "earlyQty" | "earlyCheapQty" | "partialQty" | "earlyListings" | "lateListings">, coveredS: number, days: number): LeftFigure | undefined`. It returns undefined when `coveredS === 0`. Rates are rounded to 0.1 and share to 0.01.

- [ ] **Step 1: Write failing tests** in `leftAh.test.ts`:
  - **`encodePrev round-trips`:** 3 auctions including id `2**40 + 7`, a key `"2077:12701.12742"` and bucket 0.
  - **`a 1 h gap: gone LONG and VERY_LONG left early, gone SHORT and MEDIUM late`:** four main auctions of key `"5"`, all gone. `perKey.get("5")` has `earlyListings 2` and `lateListings 2`.
  - **`a gap equal to a bucket minimum is late`:** LONG gone after exactly 7200 s is late.
  - **`a 10 h gap counts only VERY_LONG as early`** (Review Focus 1).
  - **`a gap over 48 h is skipped`:** `{ skip: "long gap" }` for gap 172801. A gap of `<= 0` gives `{ skip: "no gap" }`.
  - **`a commodity partial buy counts the drop`:** id 9, qty 20 then 12 → `partialQty 8`, no early or late. The same on the main endpoint counts nothing.
  - **`early cheap quantity uses the previous median`:** prices 100, 200 and 300 (quantity 1 each), all VERY_LONG, gone after 1 h → median 200 (assert it equals `summarize()`'s median for the same listings), so `earlyCheapQty 2`.
  - **`prevQty sums the key's previous quantity`.**
  - **`bucket check`:** LONG → SHORT after 1 h is inconsistent; VERY_LONG → LONG after 1 h is consistent.
  - **`leftFigure`:** early 30 + partial 6 over 12 h covered → `per_day 72`. Share 3/(3+1) = 0.75. With no gone listings, `share` is null. `coveredS 0` gives undefined.
  - **`toPrevAuctions skips bid-only auctions and maps time_left`:** `"VERY_LONG"` → 4, `"ODD"` → 0.
- [ ] **Step 2:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/leftAh.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement. Build the previous medians by grouping `prev.auctions` per key into ladders and calling `summarizeLadders`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Compare consecutive auction snapshots: early and late leaves, partial buys"`.

### Task 3: Store: left tables, rollup, prune and readout

**Files:**
- Modify: `src/auction/store.ts`
- Test: create `src/auction/leftStore.test.ts` (copy `withStore` and `snap` from `store.test.ts`)

**Interfaces:**
- Consumes: Task 2's `PrevAuction`, `PrevSnapshot`, `Comparison`, `LeftCounts`, `encodePrev` and `decodePrev`.
- Produces (on `AuctionStore`):
  - `leftPrev(house: number, endpoint: Endpoint): PrevSnapshot | undefined`.
  - `saveLeftInterval(house: number, endpoint: Endpoint, atMs: number, current: PrevAuction[], outcome: Comparison | "first" | "long gap"): boolean`. It runs in one IMMEDIATE transaction and returns false, changing nothing, when the stored `left_prev.at_s >= floor(atMs / 1000)`. Otherwise:
    - **With a `Comparison`:**
      - insert `left_intervals(house, ep, at_s, gap_s)`;
      - insert one `left_hourly` row per `perKey` entry, resolving key ids like `saveSnapshot` (insert a missing key with this endpoint);
      - add `check` into meta `left_bucket_check`.
    - **With `"long gap"`:** increment meta `left_long_gaps`.
    - **Always:** replace `left_prev`.
    - **Late day:** when the interval's day is before meta `rolled_end_day` and at or after `hourlyKeptFrom()`, re-roll that day's left rows for the house.
  - `leftEstimate(house: number, fromMs: number, keys?: string[]): LeftEstimate`, with:
    - `interface LeftEstimate { covered: Record<Endpoint, { seconds: number; days: number }>; keys: Map<string, LeftCounts & { endpoint: Endpoint }> }`.
    - **Rolled days and today:** a day with a `left_days` row reads from `left_daily`/`left_days`. Any other day reads from `left_hourly`/`left_intervals`. Days are whole UTC days from `dayNum(fromMs)`. A day never counts twice, and numerator and denominator come from the same rows, so the rate is consistent at the window edge.
    - When `keys` is given, every given key that has a `keys` row is in the map (zeros when idle), so its rate can be 0.
  - `leftCheck(): { since: number | null; intervals: number; longGaps: number; checked: number; inconsistent: number; byTransition: Record<string, [number, number]> }`. `since` is the oldest interval time in ms.
- **DDL (`LEFT_DDL`):**
  - `left_prev(house INTEGER NOT NULL, endpoint TEXT NOT NULL, at_s INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (house, endpoint)) WITHOUT ROWID`
  - `left_intervals(house INTEGER NOT NULL, ep INTEGER NOT NULL, at_s INTEGER NOT NULL, gap_s INTEGER NOT NULL, PRIMARY KEY (house, ep, at_s)) WITHOUT ROWID`
  - `left_hourly(key_id INTEGER NOT NULL, at_s INTEGER NOT NULL, early_qty, early_listings, early_cheap_qty, late_qty, late_listings, partial_qty, prev_qty, PRIMARY KEY (key_id, at_s)) WITHOUT ROWID`. All counts are `INTEGER NOT NULL`.
  - `left_daily(key_id INTEGER NOT NULL, day INTEGER NOT NULL, <the same six counts, without prev_qty>, PRIMARY KEY (key_id, day)) WITHOUT ROWID`
  - `left_days(house INTEGER NOT NULL, ep INTEGER NOT NULL, day INTEGER NOT NULL, covered_s INTEGER NOT NULL, intervals INTEGER NOT NULL, PRIMARY KEY (house, ep, day)) WITHOUT ROWID`
  - Add all five tables to `OUR_TABLES`.
- **`rollupAndPrune`:**
  - Inside each house's existing roll transaction, call a new private `rollLeftDay(house, d)` for each day rolled. It uses `INSERT OR REPLACE` of sums grouped per key and per endpoint.
  - In the prune loop:
    - `left_hourly` (via `keys`) and `left_intervals` go below `(today - hourlyDays) * DAY_S` when `hourlyDays > 0`;
    - `left_daily` and `left_days` go below `today - dailyDays` when `dailyDays > 0`;
    - deleted rows count toward `deleted`.

- [ ] **Step 1: Write failing tests:**
  - **`saveLeftInterval replaces left_prev and leftPrev round-trips it`.**
  - **`an older or equal snapshot changes nothing`:** returns false, and `leftPrev` keeps the newer one.
  - **`"first" and "long gap" write no interval but replace left_prev`.** `leftCheck().longGaps === 1` after a long gap.
  - **`leftEstimate sums hourly rows and covered seconds per endpoint`:** two 1 h intervals on main. A key with no rows is present with zeros when passed in `keys`.
  - **`after the day closes, rollupAndPrune rolls left rows and the estimate is unchanged`.**
  - **`hourly left rows are pruned with AH_HOURLY_DAYS, daily ones kept with AH_DAILY_DAYS 0`.**
  - **`an interval saved for a day already rolled re-rolls that day`.**
  - **`the bucket check accumulates across intervals`.**
  - **`a schema rebuild drops left tables`** (they are in `OUR_TABLES`): extend the existing "schema changed" test's table list.
- [ ] **Step 2:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/leftStore.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement. Put the left SQL in `STORE_SQL` under names starting `left`.
- [ ] **Step 4:** Run the leftStore test and `dist/auction/store.test.js`. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Store left-the-AH intervals with daily rollup and retention"`.

### Task 4: Wire it into the collect, isolate its errors, show its status

**Files:**
- Modify:
  - `src/auction/collector.ts`
  - `src/auction/tools.ts` (`get_auction_houses`)
  - `.env.example` (a comment under `AH_HOURLY_DAYS`: "also how long the left-the-AH intervals are kept")
- Test: `src/auction/collector.test.ts`, `src/auction/tools.test.ts`

**Interfaces:**
- Consumes: Task 2's `toPrevAuctions` and `compareSnapshots`; Task 3's `leftPrev`, `saveLeftInterval` and `leftCheck`.
- Produces:
  - `recordLeft(store: Pick<AuctionStore, "leftPrev" | "saveLeftInterval">, house: number, endpoint: Endpoint, atMs: number, auctions: RawListing[] | undefined): void` in `collector.ts`. It may throw; `collectOnce` catches.
  - `get_auction_houses` gains `left_ah_estimate: { label: LEFT_LABEL, since: string | null, intervals: number, skipped_long_gaps: number, bucket_check: { checked, inconsistent, by_transition } }`. `by_transition` lists only transitions with an inconsistent count above 0.

- [ ] **Step 1: Write failing tests** in `collector.test.ts` (the existing `listing` helper already has `time_left`):
  - **`two snapshots an hour apart record an early leave`:** VERY_LONG id 1 is gone in the second. `store.leftEstimate(110, 0).keys.get("5").earlyListings === 1`.
  - **`a throwing comparison keeps the status new and the prices saved`:** override `store.saveLeftInterval` to throw. The status is `"new"`, `store.lastModified(110, "main")` is set, `rollupAndPrune` still ran, and stderr got one `left-AH comparison` line (capture `console.error`).
  - **`a duplicate snapshot runs no comparison`.**
  - In `tools.test.ts`, **`get_auction_houses shows the left-the-AH status with the label`.**
- [ ] **Step 2:** Run the collector and tools tests. Expected: FAIL.
- [ ] **Step 3:** Implement. In `collectOnce`, keep `const auctions = res.data?.auctions`. After `results.push(...)` for a `new` save, call `recordLeft` in its own `try/catch`. Inside `recordLeft`:
  - no `leftPrev` → `"first"`;
  - `{ skip: "long gap" }` → `"long gap"`;
  - `{ skip: "no gap" }` → no save at all.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5:** `npm run build`, then commit: `git commit -m "Count auctions that leave the AH early, in every collect, without risking the price save"`.
- [ ] **Step 6: Bucket check (after at least 24 h of collecting).** Ask the user to ask Claude for `get_auction_houses` and record `left_ah_estimate.bucket_check` under Spike results (R5). Then:
  - If no transition has 50 or more checks with over 2% inconsistent, the retail buckets hold.
  - Otherwise, stop and bring the transitions to the user. `BUCKET_MIN_S` and `BUCKET_MAX_S` may need new values before the tools rely on them.

## Phase B: the addon record (Task 6 waits for the spike gate)

### Task 5: Pure Lua: mail rules, dedupe, posts, retention, settings, window line

**Files:**
- Create: `addon/WoWForeverMCP/Sales.lua` (in `.toc` after `Cheapest.lua`)
- Modify: `addon/WoWForeverMCP/Settings.lua` (`recordSales`, `UpgradeDB`, `WindowLines`)
- Test: `src/auction/gameFormat.test.ts`
  - `runSettings` also loads `Sales.lua`.
  - The `.toc` list becomes `[..., "Cheapest.lua", "Sales.lua", "Core.lua", "Spike.lua", ...]`.

**Interfaces:**
- Produces:
  - Constants: `MAIL_DAYS = 30`, `MAIL_MATCH_S = 300`, `POST_KEEP = 172800`, `MAIL_KEEP = 2678400`, `POSTS_CAP = 500`, `MAIL_CAP = 1000`, `ATTACH_WINDOW = 10`.
  - `WFM.FormatToPattern(fmt)`: escapes Lua magic characters, then turns `%s` into `(.+)` and `%d` into `(%d+)`, anchored with `^` and `$`.
  - `WFM.SubjectPatterns(formats)` takes `{ sold, won, expired, removed }` format strings and returns patterns. A missing one is skipped.
  - `WFM.MailKind(subject, patterns)` returns `kind, itemName` (`"sold" | "bought" | "expired" | "cancelled"`) or nil.
  - `WFM.MailSentAt(now, daysLeft)` returns `floor(now - (MAIL_DAYS - daysLeft) * 86400)`.
  - `WFM.MailGroup(m)`: `character|kind|item|count|money`, numbers via `%.0f`.
  - `WFM.MergeMailRead(list, read, now)` returns the number of entries added:
    - `read` is one mailbox read's mails, each with `kind, character, item, count, money, sentAt` plus optional `itemID, link, other, bid, buyout, deposit, cut, invoice, faction, region, ruleset`.
    - Per group, it applies the nearest-time rule from Global Constraints.
    - A matched entry fills its nil invoice fields from the read mail.
    - An unmatched mail is appended with `seenAt = now`.
  - `WFM.AttachAuctionID(posts, auctionID, now)`: the newest post with no `auctionID` and `at >= now - ATTACH_WINDOW` gets it. Returns true or false.
  - `WFM.TrimSales(t, now)` acts on `t.posts` and `t.mail` using `t.salesSentAt` (0 when nil):
    - It drops posts with `at < salesSentAt and at < now - POST_KEEP`.
    - It drops mail with `seenAt < salesSentAt and sentAt < now - MAIL_KEEP`.
    - Then it applies the caps, dropping the oldest first.
  - `WFM.SalesNewCount(t)`: posts with `at > salesSentAt` plus mail with `seenAt > salesSentAt`.
  - `WFM.UpgradeDB` adds the tables `posts`, `mail`, `owned` and `characters` when missing, and keeps everything else.
  - `WFM.DefaultSettings()` gains `recordSales = true`, and `NormalizeSettings` coerces it like the other booleans.
  - `WFM.WindowLines(info)`: when `info.salesNew ~= nil`, it inserts `Sales record: N new since last send` right after the `Unsent: N` line.

- [ ] **Step 1: Write failing tests:**
  - **`MailKind reads the game's subject formats`:**
    - with formats `{ sold = "Auction successful: %s", won = "Auction won: %s", expired = "Auction expired: %s", removed = "Auction cancelled: %s" }`, `"Auction won: Copper Ore"` → `bought|Copper Ore`;
    - `"Outbid on Copper Ore"` → nil;
    - an item name with `(`, `-` or `%` matches literally.
  - **`MailSentAt floors to the second`:** now 100000 and daysLeft 29.99 → `99136`.
  - **`identical mails are one entry each, matched by nearest time across reads`** (Review Focus 3):
    - read 1 has five equal sold mails at the same sent time → five entries;
    - read 2 has three of them, with sent times 20 s later (drift) → nothing added;
    - read 3 adds a sixth with the same time → six entries;
    - two equal mails 600 s apart → two entries, and a later read with both drifted by 30 s adds nothing.
  - **`two characters' equal mails stay apart`.**
  - **`AttachAuctionID picks the newest unattached post within 10 s`**, and returns false after 11 s.
  - **`TrimSales keeps unsent records and drops sent ones by age, then caps`:**
    - with `salesSentAt = 0`, a 3-day-old post stays;
    - with `salesSentAt = now`, it goes;
    - 501 posts trim to 500, oldest gone.
  - **`SalesNewCount counts records since the last send`.**
  - **`UpgradeDB keeps a v2 table's captures and adds the sales tables`.**
  - **`WindowLines adds the sales line only when given`:** with `salesNew = 4`, line 5 is `Sales record: 4 new since last send`. Without it the existing expectations are unchanged.
- [ ] **Step 2:** Run the gameFormat tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Keep it pure, with no WoW calls. If R1c changed the mail lifetime, use that value for `MAIL_DAYS`.
- [ ] **Step 4:** Run the gameFormat tests. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Add the addon's pure sales-record rules: mail kinds, count-based dedupe, retention"`.

### Task 6: WoW glue: record posts, AH mail, owned listings and the surname

**Depends on:** the spike gate (Task 1, Step 6). Use the paths recorded there.

**Files:**
- Create: `addon/WoWForeverMCP/SalesRecord.lua` (in `.toc` after `Spike.lua`; update the list test)
- Modify:
  - `addon/WoWForeverMCP/Core.lua`:
    - expose `WFM.RecordMeta = NewRecordMeta` and `WFM.CurrentAHFaction()` (`AHFaction(Location())`);
    - `Send` and `GuardedSend` set `db.salesSentAt = time()` right before `ReloadUI()`;
    - `ADDON_LOADED` calls `WFM.TrimSales(db, time())` after `UpgradeDB`;
    - `WindowStatusLines` passes `salesNew = db.settings.recordSales and WFM.SalesNewCount(db) or nil`.
  - `addon/WoWForeverMCP/Options.lua`: `CheckBox(minimapBox, "Record my auctions and AH mail", "recordSales")`, with the chat row anchored below it.
- Test: `src/auction/gameFormat.test.ts` (compile test and `.toc` list)

**Interfaces:**
- Consumes: Task 5's functions, and `WFM.RawKey`.
- Produces the save-file contract that Task 7 parses:
  - **`posts[i]`:** `{ id, at, character, itemID, rawKey, link, name, qty, unitPrice, duration, deposit?, auctionID?, commodity, ahFaction, region, ruleset }`.
    - `id = "<at>-<character>-<random 0-999999>"`.
    - `name` is the text inside `[...]` of the link.
    - `duration` is the hook's duration argument.
  - **`mail[i]`:** Task 5's entry (one per mail) plus `seenAt`. `faction` is `UnitFactionGroup("player")`.
  - **`owned[i]`:** `{ character, at, ahFaction, region, ruleset, items = { { id, itemID, rawKey, link?, qty, buyout?, bid?, timeLeftS?, status } } }`. There is one entry per character, replaced on each `OWNED_AUCTIONS_UPDATED`.
  - **`characters[i]`:** `{ name, surname, faction, at }`. There is one entry per first name, updated on login (R4 only).

Behavior (only when `db.settings.recordSales` is on; every handler in `pcall`, errors kept for `/wf spike`):
- **Posts (R2):** post hooks build a post from the item location before reading anything else.
  - Commodity → `commodity = true`, `unitPrice` from the arg.
  - Item → `unitPrice = buyout / qty`.
  - `AUCTION_HOUSE_AUCTION_CREATED` calls `WFM.AttachAuctionID`.
- **Mail (R1):**
  - `MAIL_INBOX_UPDATE` schedules one read 1 s later; a second event inside that second does not add another.
  - The read goes over every inbox index:
    - `MailKind(subject, SubjectPatterns(globals))`;
    - for sold and bought, the invoice;
    - for bought, expired and cancelled, the first attachment's link, item id and count;
    - `sentAt = MailSentAt(time(), daysLeft)`.
  - Then `MergeMailRead(db.mail, entries, time())`, `TrimSales`, `Changed()`.
  - `seller_temp_invoice` is skipped.
  - A sold mail's `money` is the header money.
- **Owned (R3):** on `OWNED_AUCTIONS_UPDATED`, read `GetNumOwnedAuctions` and `GetOwnedAuctionInfo(i)` and replace this character's `owned` entry. The addon never sends the query.
- **Surname (R4):** on `PLAYER_LOGIN`, the API found in the spike; an entry only when it returns a non-empty string.

- [ ] **Step 1:** Implement with the recorded paths.
- [ ] **Step 2:** Run `npm test`. Expected: all PASS.
- [ ] **Step 3:** `npm run build && npm run install-addon`, then commit: `git commit -m "Record my posts, AH mail and open listings in the addon"`.
- [ ] **Step 4: In-game check (the user).**
  1. Post an item.
  2. Open the mailbox twice.
  3. The WF window shows `Sales record: N new since last send`, and N does not grow on the second open.
  4. Right-click the minimap button.
  5. The save file has `posts`, and one `mail` entry per AH mail in the mailbox.

## Phase C: import and storage

### Task 7: Parse the sales record (save format 2, additive keys)

**Files:**
- Modify: `src/auction/gameFormat.ts`
- Test: `src/auction/gameFormat.test.ts`

**Interfaces:**
- Produces:
  - `GamePostRecord`, `GameMailRecord`, `GameOwnedRecord`, `GameCharacterRecord`, with the fields of Task 6's contract and types: numbers as `number`, `commodity`/`invoice` as `boolean`, and the optional ones optional. `GameMailRecord.kind` is `"sold" | "bought" | "expired" | "cancelled"`. `GameOwnedRecord.items` is an array.
  - `parseSavedVariables(text)` returns `{ version, scans, cheapest, posts, mail, owned, characters }`. Each is read with `arrayOf` and filtered to tables, like `scans`; `owned[i].items` uses `arrayOf` too.

- [ ] **Step 1: Write failing tests:**
  - **`a v2 file with posts, mail, owned and characters parses them`.**
  - **`a v2 file without them gives empty lists and the same scans and captures`** (new server, old addon).
  - **`extra keys don't change what an older reader sees`:** a file with `posts`/`mail`/`spike` added still yields deep-equal `scans` and `cheapest` (old server, new addon; the parser reads only named keys).
  - **`a Lua sales record round-trips`:** build `db` with Task 5's functions under `runSettings`, serialize with a tiny Lua serializer in the test, parse, and compare.
- [ ] **Step 2:** Run the gameFormat tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Parse the addon's sales record"`.

### Task 8: `SalesTables`: posts, count-deduped mail, owned view, characters

**Files:**
- Create: `src/auction/salesStore.ts`, `src/auction/salesStore.test.ts`
- Modify: `src/auction/store.ts`
  - The constructor builds `readonly sales: SalesTables` after `ensureSchema`, passing `this.db` and a callback that bumps `localWrites`.
  - `ensureSchema` runs `SALES_DDL` on both paths, and never drops these tables.

**Interfaces:**
- Produces:
  - `MAIL_MATCH_S = 300`.
  - `interface PostRow { postId: string; account: string; character: string; house: number; atMs: number; itemId: number; itemKey: string; itemName: string; link: string; quantity: number; unitPrice: number; duration: number; deposit: number | null; auctionId: number | null; commodity: boolean }`
  - `interface MailRow { account: string; character: string; kind: "sold" | "bought" | "expired" | "cancelled"; itemName: string; count: number; money: number; sentMs: number; house: number; itemId: number | null; link: string | null; other: string | null; bid: number | null; buyout: number | null; deposit: number | null; cut: number | null; invoice: boolean; firstSeenMs: number }`
  - `interface OwnedRow { auctionId: number; itemId: number; itemKey: string; quantity: number; buyout: number | null; bid: number | null; timeLeftS: number | null; status: number }`
  - `class SalesTables`:
    - `constructor(db: DatabaseSync, onWrite: () => void)`
    - `savePost(p: PostRow): boolean`: false when the id is known.
    - `saveMailRead(account: string, mails: MailRow[]): { added: number; filled: number }`. One file's mail list is one read. Per group (account, character, kind, item name, count, money), it applies the nearest-time rule against stored rows of that group within `MAIL_MATCH_S`. A match fills null invoice fields (`filled`), and an unmatched mail is inserted (`added`).
    - `replaceOwned(account: string, character: string, house: number, atMs: number, items: OwnedRow[]): boolean`: false when the stored view is as new or newer.
    - `noteCharacter(account: string, name: string, surname: string, atMs: number): void`
    - `characters(): { account: string; name: string; surname: string }[]`
    - `posts(sinceMs?: number): PostRow[]`, `mail(sinceMs?: number): MailRow[]`
    - `owned(): { account: string; character: string; house: number; atMs: number; items: OwnedRow[] }[]`
    - `firstRecordMs(house?: number): number | undefined`
- **DDL (`SALES_DDL`):**
  - `ah_posts(post_id TEXT PRIMARY KEY, ...)` with the PostRow columns.
  - `ah_mail(id INTEGER PRIMARY KEY, account, character, kind, item_name, count, money, sent_s, house, item_id, link, other, bid, buyout, deposit, cut, invoice, first_seen_s)`, with an index on `(account, character, kind, item_name, count, money, sent_s)`.
  - `ah_owned(account, character, house, at_s, auction_id, item_id, item_key, quantity, buyout, bid, time_left_s, status, PRIMARY KEY (account, character, auction_id)) WITHOUT ROWID`
  - `ah_characters(account, name, surname, at_s, PRIMARY KEY (account, name)) WITHOUT ROWID`
  - Indexes `ah_mail_sent ON ah_mail(sent_s)` and `ah_posts_at ON ah_posts(at_s)`.

- [ ] **Step 1: Write failing tests:**
  - **`the same file read again adds nothing`:** five equal mails, then the same five with sent times 20 s later → five rows, `added 0`.
  - **`equal mails 600 s apart are two rows; 299 s of drift still matches, 301 s doesn't`** (Review Focus 3).
  - **`a later read without invoice data matches and keeps the stored invoice`; one with it fills a stored row's nulls.**
  - **`two characters, or two accounts with one first name, never merge`** (Review Focus 2).
  - **`savePost is idempotent`.**
  - **`replaceOwned replaces a character's view only with a newer one`.**
  - **`sales tables survive a schema rebuild`:** write a mail, set `schema_version` to `"1"` with `DatabaseSync` like the existing rebuild test, reopen, and the mail is still there.
- [ ] **Step 2:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/salesStore.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it and `dist/auction/store.test.js`. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Store the sales record: posts, count-deduped mail, open listings, characters"`.

### Task 9: Import the record; the tray line

**Files:**
- Modify:
  - `src/auction/gameImport.ts`
  - `src/auction/tray.ts` (`gameImportSummary`)
  - `tray/tray.ps1`
- Test: `src/auction/gameImport.test.ts`, `src/auction/tray.test.ts`, `src/trayScript.test.ts`

**Interfaces:**
- Consumes: Task 7's records, Task 8's `store.sales`, and `mapScanToHouse`.
- Produces:
  - `accountOf(path: string): string`: the folder after `Account` in the save path.
  - `GameImportResult.sales: { posts: number; mail: number; owned: number; characters: number }`: new or changed rows in this call.
  - `fileSig` tag `f3`.
  - `gameImportSummary(...)` gains `sales: { posts, mail }`.
- **Rules per file, after captures:**
  - **House:** `mapScanToHouse({ region, ruleset, ahFaction }, [], o.houses, o.region, () => new Map())`, with `ahFaction` = the post's or owned list's `ahFaction`, or the mail's `faction`. A skip goes through `skip("post:<id>" | "mail:<MailGroup>|<sentAt>" | "owned:<character>", reason)`.
  - **Validation:** a non-empty `character`; finite `at`, `sentAt`, `money` and `count >= 1`; `kind` in the set. Anything else is skipped.
  - **`itemKey` for a post:** always `String(itemID)`. The record is read per item id, so gear versions are not told apart.
  - **Busy DB:** errors are rethrown as for scans.
- **Tray:** a line `Imported sales record $Dot {posts} posts $Dot {mail} mail` when either is above 0. Guard it with `$null -ne $s.sales`, like captures.

- [ ] **Step 1: Write failing tests:**
  - **`imports posts and mail into the character's house`:** Horde post and Horde mail → house 113.
  - **`the same file read twice adds nothing`.**
  - **`a file already read as f2 is read again once`.**
  - **`an unmapped record is skipped with a reason, once`.**
  - **`gameImportSummary has sales counts`.**
  - **The tray script** contains `Imported sales record $Dot` and stays ASCII.
- [ ] **Step 2:** Run the three test files. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5:** Commit: `git commit -m "Import the addon's sales record and log it in the tray"`.

### Task 10: `WOW_CHARACTERS` and the user's characters

**Files:**
- Modify:
  - `src/auction/config.ts`
  - `src/index.ts` (parse inside the auction `try`, so a bad value disables the auction tools with its message; pass `characters`)
  - `src/auction/tools.ts` (`AuctionDeps.characters?: Who[]`)
  - `.env.example` (`# Your characters, for the sales record and crafting costs: "Name Surname, Name Surname"`, then `WOW_CHARACTERS=`)
- Test: `src/auction/config.test.ts`

**Interfaces:**
- Produces:
  - `parseCharacters(raw: string | undefined, defaultCharacter?: { name: string; surname: string }): { name: string; surname: string }[]`.
    - The default comes first.
    - Entries are comma-separated, each exactly two words.
    - Duplicates are removed ignoring case.
    - Anything else throws `WOW_CHARACTERS must be "Name Surname, Name Surname", got "<raw>"`.
  - `surnameFor(account: string, name: string, configured: Who[], seen: { account: string; name: string; surname: string }[]): string | undefined`. Seen (same account and name) wins. Otherwise it uses the configured entry with that first name when exactly one exists.

- [ ] **Step 1: Write failing tests:** `parseCharacters` (empty, two names, default dedupe, a bad entry throws), and `surnameFor` (seen wins; two configured characters named the same give undefined).
- [ ] **Step 2:** Run the config tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Add WOW_CHARACTERS for the user's characters"`.

## Phase D: tools

### Task 11: The pure ledger: matching, cost, totals, "yours" sell speed

**Files:**
- Create: `src/auction/sales.ts`, `src/auction/sales.test.ts`

**Interfaces:**
- Consumes: `PostRow` and `MailRow` (Task 8); `LeftFigure` and `LEFT_LABEL` (Task 2). The AH cut comes from invoices, never from `AH_CUT`.
- Produces:
  - `FLIP_DAYS = 14`, `YOURS_MIN_LISTINGS = 3`, `YOURS_DAYS = 30`.
  - `interface Outcome { kind: "sold" | "expired" | "cancelled"; account; character; itemName; itemId: number | null; count; sentMs; money; buyout: number | null; cut: number | null; deposit: number | null; invoice: boolean; house: number; post?: { postId: string; atMs: number; deposit: number | null; quantity: number }; timeToSellMs?: number; lostDeposit?: number | null }`
  - `interface Purchase { account; character; itemName; itemId: number | null; count; sentMs; paid: number | null; house: number }`
  - `expandMail(rows: MailRow[]): { outcomes: Outcome[]; purchases: Purchase[] }`. Each row is one mail, and `paid = buyout ?? bid`.
  - `matchPosts(outcomes: Outcome[], posts: PostRow[]): Outcome[]`:
    - Per `account + character + lowercased item name`, outcomes run in time order.
    - Each takes the oldest post with `atMs < sentMs` and remaining quantity `>= count`, and decrements the remaining quantity.
    - A matched outcome takes the post's `house` and `itemId`. A sold one gets `timeToSellMs`. An expired or cancelled one gets `lostDeposit = deposit * count / quantity` (null when the deposit is unknown).
  - `interface CraftCost { cost: number | null; missing: string[]; vendorEstimated: string[]; recipe: string }`
  - `interface CostedSale extends Outcome { method: "paid" | "mats" | "none"; cost: number | null; costPartial?: string[]; recipe?: string; proceeds: number }`
    - `proceeds` = `buyout - cut` with an invoice, else `money`.
  - `costSales(sold: Outcome[], purchases: Purchase[], craft: (itemId: number, dayMs: number) => CraftCost | undefined): CostedSale[]`:
    - **Flip:** purchases of the same item id (or name when an id is missing) by any character, `sentMs` in `[sale - 14 d, sale]`, `paid` known. Oldest first, consuming units. A flip only when the purchases cover the whole count; otherwise none are consumed.
    - **Then craft:** a result with `missing.length > 0` gives `method "mats"`, `cost null` and `costPartial = missing`.
    - **Then none.**
  - `interface LedgerTotals { sold: number; sales: number; gross: number; ah_cut: number; net_received: number; sales_without_invoice: number; spent: number; purchases_without_price: number; deposits_lost: number; deposits_lost_unknown: number; cost_known_sales: number; estimated_cost: number; estimated_profit: number; no_cost_sales: number; no_cost_proceeds: number; listings: number; share_sold: number | null; median_time_to_sell_ms: number | null }`
    - `estimated_profit` = the sum of `proceeds - cost` over sales with a known cost, minus known `deposits_lost`.
  - `ledger(costed: CostedSale[], other: Outcome[], purchases: Purchase[], groupBy: "item" | "day" | "character"): { totals: LedgerTotals; groups: { key: string; totals: LedgerTotals; methods: Record<"paid" | "mats" | "none", number> }[] }`
  - `interface Sells { source: "yours" | "market"; per_day: number; share: number | null; days: number; note: string }`
  - `yoursSells(outcomes: Outcome[], match: { itemId: number; itemName: string }, house: number, nowMs: number, firstRecordMs: number): Sells | undefined`:
    - Listings = outcomes of the item on the house in the last 30 days; fewer than 3 gives undefined.
    - `days = min(30, max(1, ceil((nowMs - firstRecordMs) / DAY)))`.
    - `per_day` = sold units / days, and `share` = sold / listings.
    - `note` = `your own AH record, last <days> days`.
  - `marketSells(f: LeftFigure): Sells`, with `note: LEFT_LABEL`.

- [ ] **Step 1: Write failing tests:**
  - **Matching:**
    - two characters each post and sell Copper Ore the same day, and each sale matches its own character's post (Review Focus 2);
    - a commodity post of 20 sold as 5 + 15 matches both, oldest post first;
    - an expiry gets the post's deposit share;
    - a sale with no post keeps `post` undefined, `timeToSellMs` undefined and `itemId` null (Review Focus 4).
  - **Cost:**
    - a purchase 3 days before at 100 each makes a 5-unit sale `paid` 500;
    - a purchase 15 days before doesn't;
    - 3 bought for a 5-unit sale → not a flip;
    - a craft with a missing reagent → `method "mats"`, `cost null`, `costPartial ["Fel Iron Ore"]` (Review Focus 5);
    - neither → `"none"`.
  - **Totals:**
    - `estimated_profit` leaves out no-cost and partial sales, which appear in `no_cost_sales` and `no_cost_proceeds`;
    - a sale without an invoice counts in `sales_without_invoice` and adds its money to `net_received` but nothing to `gross` or `ah_cut`;
    - `share_sold` is 2/3 with 2 sold and 1 expired;
    - the median time to sell uses matched sales only.
  - **`yoursSells`:** 2 listings → undefined; 3 listings → `{ source: "yours", per_day, share, days, note }` with exact numbers.
- [ ] **Step 2:** Run `npx tsc && node --disable-warning=ExperimentalWarning --test dist/auction/sales.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run it. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Match sales to posts and cost them: flips, crafts, no known cost"`.

### Task 12: `get_sales_record`

**Files:**
- Create: `src/auction/salesTools.ts`, `src/auction/salesTools.test.ts`
- Modify:
  - `src/auction/recipes.ts` (`allKnown`)
  - `src/auction/store.ts` (`dayMedians`)
  - `src/auction/tools.ts` (call `registerSalesTools(tool, deps)` after `registerCraftTools`)
- Test: also `src/auction/recipes.test.ts`, `src/auction/store.test.ts`

**Interfaces:**
- Consumes: Tasks 8, 10 and 11; `pickHouse`/`resolveHouses`, `ItemNames.find`/`vendorPrice` and `fmt.money`.
- Produces:
  - `RecipeBook.allKnown(character: Who): Promise<Recipe[]>`: every profession and every tier's known recipes, from the cache or `blizzardRecipe`. It never writes the cache, so a later `profession()` still looks up skill levels.
  - `AuctionStore.dayMedians(house: number, itemKeys: string[], dayMs: number): Map<string, number>`: each key's `history(..., "daily")` point for that UTC day.
  - `userRecord(deps: AuctionDeps, nowMs: number): Promise<{ outcomes: Outcome[]; purchases: Purchase[]; posts: PostRow[] }>`:
    - all mail and posts, expanded and matched;
    - item ids filled from posts, then `items.find(name, 1)` when the found name equals it ignoring case.
  - `knownProducts(deps: AuctionDeps): Promise<{ byItem: Map<number, Recipe[]>; note?: string }>`:
    - covers the characters with a surname (`deps.characters` plus `store.sales.characters()` via `surnameFor`);
    - guarded like `loadProfession` (`deps.guardMs ?? 45_000`, the lookup keeps running);
    - on timeout or error it returns an empty map and the note `recipes still loading or unavailable; crafted items show no known cost`;
    - cached per character for 10 min.
  - `getSalesRecord(deps: AuctionDeps, args: { days?: number; item?: number | string; character?: string; group_by?: "item" | "day" | "character" }): Promise<unknown>`. Its output:
    - `{ days, characters: string[], houses: [{ house: { id, name }, totals: <LedgerTotals formatted with fmt.money>, groups: [...], items: [{ name, id, sold, proceeds, cost_method, estimated_cost, estimated_profit, cost_partial?, recipe? }] }], open_listings: [{ character, house, as_of, age_min, listings: [...] }], notes: string[] }`
    - A character's name shows as `Name Surname` when known.
  - Notes:
    - `no owned-listings view yet: open the AH's Auctions tab` when there is none;
    - the recipe note when present;
    - always `profit uses market value at the time of sale; sales with no known cost are counted apart, never as free`.

- [ ] **Step 1: Write failing tests** (fake `recipes`, `items` and a temp store with `store.sales` rows):
  - **`groups per house of the sale and names alts`.**
  - **`a sale with no post still counts and takes its id from the name`** (Review Focus 4).
  - **`a crafted sale uses that day's medians; a reagent with no median and no vendor price makes it partial`** (Review Focus 5): the item row has `cost_method: "mats"`, `estimated_cost: null` and `cost_partial`, and the totals have `no_cost_sales: 1`.
  - **`a vendor reagent uses Blizzard's purchase price`.**
  - **`recipes still loading gives the note and no known cost`** (`guardMs: 10`).
  - **`the item filter and group_by day`.**
  - **`allKnown reads every profession`** (recipes.test.ts); **`dayMedians reads the day's daily median`** (store.test.ts).
- [ ] **Step 2:** Run the test files. Expected: FAIL.
- [ ] **Step 3:** Implement. Register the tool:
  - name `get_sales_record`;
  - description: "Your own auction record from the in-game addon: what you sold and bought, AH cut, deposits lost, estimated cost (flip: what you paid; craft: reagents at that day's median; otherwise no known cost) and estimated profit, per item, day or character, per house; the share of your listings that sold, median time to sell, and your open listings.";
  - args `days` (int >= 1), `item` (int or string), `character` (first name), `group_by`.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5:** Commit: `git commit -m "Add get_sales_record: the profit record from your own AH mail"`.

### Task 13: `get_market_report`

**Files:**
- Modify: `src/auction/salesTools.ts`
- Test: `src/auction/salesTools.test.ts`

**Interfaces:**
- Consumes: `store.latest`, `store.history(..., "daily")`, `store.itemKeysForItem`, `store.leftEstimate` and `leftFigure` (Tasks 2–3); `pickHouse`.
- Produces: `getMarketReport(deps, args: { items: (number | string)[]; days?: number } & HouseArgs): Promise<unknown>`.
  - More than 25 items returns the error `Up to 25 items per report; use search_items to pick them.`
  - **Per item, using the base key** (or the first key when there is no base key, like `get_price_history`):
    - `{ name, id, low_now, median_now, median_start, change, daily_median_min, daily_median_max, avg_daily_quantity, left_per_day, cheap_left_per_day, left_share, left_days }`.
    - Not found → `{ input, status: "not_found" }`.
    - No history → `status: "no data yet for this item"`.
  - `totals: { items, with_data, rising, falling, median_change, left_per_day_sum }`.
  - `left_label: LEFT_LABEL`.
  - `avg_daily_quantity` = the mean of the daily points' quantity (each day's largest listed quantity).

- [ ] **Step 1: Write failing tests:**
  - **`a report of two items`:** exact `change`, min and max, and `left_per_day` from seeded `saveLeftInterval` rows.
  - **`26 items is an error`.**
  - **`an item with no left intervals has left_per_day null`.**
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement and register:
  - name `get_market_report`;
  - description: "Report on up to 25 items over a window (default 30 days): low and median now, median at the start and its change, min and max of the daily medians, average daily quantity listed, and how fast each leaves the AH (an estimate: cancels count in it, and listings bought within an hour of posting don't). Find groups like ores with search_items first.";
  - args `items`, `days`, and `houseShape`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `git commit -m "Add get_market_report for groups of items"`.

### Task 14: `sells` in the price, deal and crafting tools

**Files:**
- Modify: `src/auction/salesTools.ts` (`sellsFor`), `src/auction/tools.ts`, `src/auction/craftTools.ts`
- Test: `src/auction/tools.test.ts`, `src/auction/craftTools.test.ts`

**Interfaces:**
- Consumes: Task 11's `yoursSells`/`marketSells`, Task 12's `userRecord`, and Task 3's `leftEstimate`.
- Produces: `sellsFor(deps: AuctionDeps, house: number, items: { itemId: number; itemKey: string }[], nowMs: number): Promise<Map<string, Sells | null>>`, keyed by `itemKey`.
  - "yours" is used when `yoursSells` gives one.
  - Otherwise "market" comes from a 7-day `leftEstimate` of the key, when it has covered hours.
  - Otherwise `null`.
  - One `userRecord`, one `items.names` and one `leftEstimate` run per call. The names feed `yoursSells`' match. An error in any of them gives `null` for all; the tool still answers.
- **The tools:**
  - `get_item_prices`: each item, and each variant row, gains `sells`.
  - `find_auction_deals`: each deal gains `sells`.
  - `find_crafting_profit`: each recipe row gains `sells` for its product. The ranking is unchanged.
  - The note's last sentence `Blizzard provides no sales data; resale speed is unknown.` becomes `sells: yours = your own AH record; market = left the AH: an estimate. Cancels count in it, and listings bought within an hour of posting don't.` in both `find_crafting_profit` and `find_auction_deals` (flip).
  - Each of the three descriptions adds: `Each item has sells: how fast it sells (your own record when you have 3+ listings in 30 days, else the market estimate).`

- [ ] **Step 1: Write failing tests:**
  - **`get_item_prices shows market sells with the label`.**
  - **`three of your listings switch it to yours`.**
  - **`find_crafting_profit keeps its order and shows sells beside profit`.**
  - **`the flip note no longer says resale speed is unknown`:** update the existing assertions that match the old note.
  - **`a failing sales lookup still answers with sells null`.**
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5:** Commit: `git commit -m "Show how fast items sell in the price, deal and crafting tools"`.

### Task 15: README

**Files:**
- Modify: `README.md`

- [ ] **Step 1:** Add a "Sales record and sell speed" section:
  - The market estimate and what it can't see (the label's two effects).
  - The addon's record: posts, AH mail read without taking it, open listings from the Auctions tab. The window line and the settings box.
  - `WOW_CHARACTERS`.
  - The two new tools and the `sells` field.
  - How profit is costed, and "no known cost".
  - `/wf spike`.
- [ ] **Step 2:** Run `npm test`. Expected: PASS.
- [ ] **Step 3:** Commit: `git commit -m "Document the sales record, sell speed and the market report"`.

## After all tasks: in-game check (the user)

1. Run `npm run build` and `npm run install-addon`, then `/reload`.
2. Sell something, open the mailbox, and right-click the minimap button.
3. The tray logs `Imported sales record · N posts · M mail`.
4. Ask Claude for `get_sales_record` (the sale appears with its cost method) and for `get_item_prices` on an item you sell (its `sells` field).

## Spike results

(Filled in at Task 1 Step 6 and Task 4 Step 6. Each line names the path taken.)

- R1a invoice fields:
- R1b subjects / Sale Pending:
- R1c daysLeft at arrival:
- R2a post hooks fire:
- R2b item location in hook (link, deposit):
- R2c AUCTION_HOUSE_AUCTION_CREATED id:
- R3 OWNED_AUCTIONS_UPDATED / GetOwnedAuctionInfo:
- R4 surname API:
- R5 bucket check (after 24 h):
