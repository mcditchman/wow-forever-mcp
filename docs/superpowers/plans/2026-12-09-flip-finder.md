# Flip Finder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `find_flips`, trend warnings on `find_auction_deals` / `find_auction_snipes`, and real item levels in `get_character_overview`.

**Architecture:** Pure modules `trend.ts` (24-hour-window trend, supply, recent median, warnings) and `flips.ts` (gates, relist price, buy plan, ranking) are unit tested on plain data; `tools.ts` reads the store (ladders, candidate series, medians, sells) and formats. A JSON fixture captured from the live DB runs the R§7 acceptance table against the pure core.

**Tech Stack:** TypeScript ESM (`.js` import suffixes), `node:sqlite` via `AuctionStore`, zod, `node:test` + `assert/strict`. Tests: `npm test` (tsc, then `node --test dist/**/*.test.js`).

**Spec:** `docs/superpowers/specs/2026-12-09-flip-finder-design.md` (requirements: the user's `flip-finder-requirements.md`, cited R§n)

## Global Constraints

- Defaults (R§3): `min_profit_copper` 100000, `max_days_to_sell` 3, `min_history_days` 5, `max_drop_3d` 0.20, `max_drop_5d` 0.20, `max_supply_growth` 2.0, `min_discount` 0.25, `sales_adjust` 0.6, `limit` 20, `include_rejected` false, `budget_copper` none. All are tool parameters.
- AH cut: `AH_CUT` from `config.ts`. No deposit in profit.
- 24 h window ending at e = points with `e − 24h < at ≤ e`. Recent median window: `anchor − 54h ≤ at ≤ anchor − 6h`.
- Flood needs `quantity_latest ≥ 5` (`FLOOD_MIN_QUANTITY = 5`). `single_listing_market`: 7-day average quantity ≤ 2.
- Anchor = `store.lastObservation(house)`, never `Date.now()`, for every trend number.
- Rejected list: at most 100 (`MAX_REJECTED = 100`), most discounted first.
- Speed: `find_flips` under ~5 s on house 114.
- Money via `fmt.money`; percentages `+12%`/`-22%`; growth `×2.4`.

## Review Focus

1. **Item listed only via a cheapest-price capture (unknown quantity) with no Blizzard step at that price**: counts as 1 unit, flag `unknown_quantity`. Test in Task 2.
2. **Item not listed at all 3 days ago (empty earlier window)**: `supply_growth` null, no flood verdict, no crash. Test in Task 1.
3. **`sells.source` "yours"**: that rate counts real sales, so `sales_adjust` does not apply (adjusted = per_day). Ruling in Task 2 with its test.
4. **Next unit priced 1c above a bought unit (relist_k would fall below cost)**: plan with negative profit is never picked. Test in Task 2.
5. **Equipment item whose item lookup fails**: gear line without ilvl, never "undefined". Test in Task 5.

---

### Task 1: Trend helper

**Files:** Create `src/auction/trend.ts`, `src/auction/trend.test.ts`

**Interfaces:**
- Consumes: `SeriesPoint` (`store.ts`).
- Produces:
  ```ts
  export interface Trend {
    change1d: number | null; change3d: number | null; change5d: number | null;
    supplyNow: number | null; supply3dAgo: number | null; supplyGrowth: number | null;
    quantityLatest: number | null; avgQuantity7d: number | null;
  }
  export function trendStats(series: SeriesPoint[], anchorMs: number): Trend;
  export function recentMedian(series: SeriesPoint[], anchorMs: number): number | null;
  export type Warning = "short_history" | "falling" | "supply_flooding";
  export interface WarnThresholds { minHistoryDays: number; maxDrop3d: number; maxDrop5d: number; maxSupplyGrowth: number }
  export const FLOOD_MIN_QUANTITY = 5;
  export function warningFor(t: Trend, historyDays: number, th: WarnThresholds): Warning | undefined;
  ```

- [ ] **Step 1: Failing tests** (`hourly(n, med, qty)` helper ending at `ANCHOR`, like `movers.test.ts`):
  - `"change_Nd compares the last 24h median with the 24h window N days earlier"`: 6 days, median 100 then 80 for the last 24 h → `change1d` −0.2, `change3d` −0.2, `change5d` −0.2; 2 days of data → `change3d` null, `change5d` null.
  - `"supply growth is mean quantity now over 3 days ago"`: qty 4 then 10 for the last 24 h → `supplyNow` 10, `supply3dAgo` 4, `supplyGrowth` 2.5, `quantityLatest` 10.
  - `"no data 3 days ago gives growth null"`: 30 h of data → `supply3dAgo` null, `supplyGrowth` null.
  - `"recentMedian uses 54h to 6h ago"`: last 6 h at 10, 6–54 h ago at 100 → 100; only 5 h of data → null.
  - `"avgQuantity7d averages the last 7 days"`.
  - `"warningFor: short_history, then falling, then supply_flooding"`: history 4 → "short_history" even when falling; change3d −0.25 → "falling"; change5d −0.21 alone → "falling"; growth 3, quantityLatest 6 → "supply_flooding"; growth 3, quantityLatest 2 → undefined; growth null → undefined.
- [ ] **Step 2: Run** `npm test` — FAIL (module missing).
- [ ] **Step 3: Implement** per the interfaces and Global Constraints (medians/means over window points; nulls as tested).
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat: 24-hour-window trend, supply and warning helper`.

### Task 2: Flip core

**Files:** Create `src/auction/flips.ts`, `src/auction/flips.test.ts`

**Interfaces:**
- Consumes: Task 1; `LadderStep`, `SeriesPoint`, `Sells` (`sales.ts`), `AH_CUT`.
- Produces:
  ```ts
  export interface FlipParams { budget?: number; minProfit: number; maxDaysToSell: number; minHistoryDays: number; maxDrop3d: number; maxDrop5d: number; maxSupplyGrowth: number; minDiscount: number; salesAdjust: number }
  export const FLIP_DEFAULTS: FlipParams; // Global Constraints values, budget undefined
  export const MAX_REJECTED = 100;
  export interface FlipInput {
    itemKey: string; ladder: LadderStep[]; blizzardLadder?: LadderStep[]; series: SeriesPoint[];
    median7d: number | null; median30d: number | null; historyDays: number; sells: Sells | null; anchorMs: number;
  }
  export type RejectReason = "short_history" | "falling" | "supply_flooding" | "no_discount" | "no_sales_data" | "over_budget" | "too_slow" | "low_profit";
  export interface Flip {
    itemKey: string; units: number; steps: { price: number; qty: number }[]; totalCost: number;
    relistAt: number; relistBasis: "recent_48h" | "median_7d"; profitTotal: number; profitEach: number; roi: number;
    daysToSell: number; perDay: number; perDayAdjusted: number; trend: Trend;
    recent48h: number | null; median7d: number | null; median30d: number | null; historyDays: number;
    flags: ("unknown_quantity" | "single_listing_market" | "short_sales_window")[];
  }
  export interface Rejection { itemKey: string; reason: RejectReason; discount: number | null; numbers: Record<string, number | null> }
  export function evaluateFlip(input: FlipInput, p: FlipParams): Flip | Rejection; // Rejection has `reason`
  export function rankFlips(flips: Flip[]): Flip[]; // profit/max(days,1) desc, then profit desc
  export const CANDIDATE_SAMPLE_HOURS = [6, 18, 30, 42, 54];
  export function isCandidate(ladder: LadderStep[], sampleMedians: number[], minDiscount: number): boolean; // cheapest <= max(samples)*(1-minDiscount)
  ```
  `evaluateFlip` order: history/trend gates (`warningFor`) → relist (`recentMedian`, `median7d`; neither → `short_history`) → discount (`cheapest > cap*(1-minDiscount)` → `no_discount`) → sales (`sells` null or per_day 0 → `no_sales_data`) → buy plan (spec §Design 7). `adjusted = sells.source === "yours" ? per_day : per_day * salesAdjust` (Review Focus 3). `discount` = 1 − cheapest/cap (null before cap is known). `numbers` holds `cheapest, relist_cap, change_3d, change_5d, supply_growth, history_days, per_day` and, for plan failures, `cost_1, days_1, profit_1`.

- [ ] **Step 1: Failing tests** (series built so trend passes unless stated; `sells = { source: "market", per_day: 5, share: 0.3, days: 8, note: "" }`):
  - `"a discounted single listing is a flip relisting at the 48h median"`: series flat 1000 (7 days, qty 10), ladder `[[600,1],[1000,4]]` → relistAt 999 (next unit 1000 − 1), basis "recent_48h", units 1, totalCost 600, profitTotal 999*0.95−600, daysToSell 1/3, roi profit/600.
  - `"relist cap is the lower of the 48h median and the 7-day median"`: recent 1000, median7d 900 → relistAt ≤ 900, basis "median_7d".
  - `"buy plan buys out cheaper units and picks the most profitable prefix"`: ladder `[[500,1],[520,1],[900,1],[1000,5]]`, cap 1000 → picks 3 units relisting at 999 when profit is highest; asserts units and steps.
  - `"a plan whose next unit is 1c above is never picked at a loss"` (Review Focus 4): ladder `[[600,1],[601,1]]`, cap 1000 → k=1 relists at 600 (loss), k=2 relists at 1000 → units 2.
  - `"rejections name the failing gate"`: historyDays 3 → short_history; 3-day drop 25% → falling; flood → supply_flooding; cheapest 900 vs cap 1000 → no_discount; sells null → no_sales_data; budget 100 → over_budget; per_day 0.1 → too_slow; minProfit huge → low_profit; each Rejection carries `numbers.cheapest`.
  - `"unknown-quantity steps use the Blizzard quantity at that price, else 1 with a flag"` (Review Focus 1).
  - `"yours sales rate is not adjusted"` (Review Focus 3): source "yours", per_day 2 → perDayAdjusted 2; market → 1.2.
  - `"flags: single_listing_market and short_sales_window"`: qty 1 for 7 days → single_listing_market; sells.days 2 → short_sales_window.
  - `"rankFlips orders by profit per day of waiting"`.
  - `"isCandidate compares the cheapest with the highest sample"`.
- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat: flip core: gates, relist price, buy plan, ranking`.

### Task 3: Acceptance fixture and test

**Files:** Create `scripts/capture-flip-fixture.mjs`, `src/auction/fixtures/flips-2026-12-09.json`, `src/auction/flips.acceptance.test.ts`

**Interfaces:**
- Consumes: Task 2 (`evaluateFlip`, `FLIP_DEFAULTS`), `AuctionStore.baselineSeriesFor`, `medianSince`, `allLadders`, `blizzardLadders`, `sellsFor` logic.
- Fixture shape: `{ house: 114, anchorMs: number, capturedAt: string, items: { label: string; input: FlipInput; expect: ("flip" | RejectReason)[] | "any" }[] }`.

- [ ] **Step 1:** Write the capture script (reads `.cache/auction.db` read-only plus `dist/`): resolve each R§2 item on house 114 (variants by suffix key: High Councillor's Circlet / Elegant Leggings / Master's Bracers "of Shadow Wrath"), take anchor = last observation, series = `baselineSeriesFor(anchor − 14d)`, median7d/30d and historyDays from `medianSince`, sells as the tools compute it, current ladder and Blizzard ladder; override Blade of Hanna's ladder with `[[7350000, 1]]` (R§2 evidence). `expect` per R§7: Blade `["flip"]`; Girdle `["short_history","supply_flooding"]`; Black Dragonscale Shoulders `["falling"]`; Circlet `["falling"]`; Steam Tonk `["supply_flooding","falling"]`; Warden's Leather Belt `["falling"]`; Stealthman 52 `["supply_flooding","short_history"]`; Elegant Leggings `"any"`; Master's Bracers, Plans: Sageblade, Pattern: Living Shoulders `["falling"]` (R§2 "expected reject (falling); verify"). Run it once; commit the JSON.
- [ ] **Step 2: Failing test** `flips.acceptance.test.ts`: for each fixture item, `evaluateFlip(input, FLIP_DEFAULTS)` outcome ("flip" or reason) is in `expect`; Blade additionally relistAt 10,000,000–14,000,000 copper, units 1, totalCost 7,350,000; every item (incl. Elegant Leggings) has non-null `trend.change3d`. Run → FAIL only if the fixture file is missing (write the test before the JSON if needed), otherwise record which R§7 rows fail.
- [ ] **Step 3:** If an R§7 row fails on real numbers, do not tune defaults: ledger a Ruling with the numbers and report it to the user at the end; mark that row's assertion `todo` with the reason. Otherwise PASS.
- [ ] **Step 4: Commit** `test: R§7 acceptance on a Dec 9 fixture`.

### Task 4: `find_flips` tool and warnings on deals/snipes

**Files:** Modify `src/auction/tools.ts`, `src/auction/tools.test.ts`, `README.md`; modify `src/auction/items.ts` (+ `items.test.ts`)

**Interfaces:**
- Consumes: Tasks 1–2; `store.baselineSpans`, `baselineSeriesFor`, `medianSince`, `allLadders`, `blizzardLadders`, `cheapestOverlay`; `sellsFor`; `store.sales.posts()`.
- Produces:
  ```ts
  // items.ts
  ItemNames.sellPrice(itemId: number): Promise<number | undefined>; // Blizzard item sell_price, cached like vendorPrice
  // tools.ts
  export interface FlipsArgs extends HouseArgs { budget_copper?: number; min_profit_copper?: number; max_days_to_sell?: number; min_history_days?: number; max_drop_3d?: number; max_drop_5d?: number; max_supply_growth?: number; min_discount?: number; sales_adjust?: number; limit?: number; include_rejected?: boolean }
  export async function findFlips(deps: AuctionDeps, args: FlipsArgs): Promise<unknown>;
  ```
- Flow: anchor; ladders with overlay; sample medians via one `baselineSpans` over `CANDIDATE_SAMPLE_HOURS` (±0.5 h spans around anchor − h); `isCandidate`; per candidate: `baselineSeriesFor(anchor − 14d)`, `medianSince` 7 d and 30 d (`historyDays` = 30-day `days`), sells via `sellsFor`; `evaluateFlip`; `rankFlips`; names; per flip `vendor_sell_price` (`items.sellPrice`) and `deposit_per_unit` = median of `deposit/quantity` over the user's posts of that item key on that house (none → flag `no_deposit_data`). Output shape: spec §Design "Output per flip"; envelope `house, as_of, prices_from, next_blizzard_prices, params, flips, rejected?, note` (note says `sales_adjust` applies to the market rate only).
- Warnings: helper `trendColumns(store, house, keys, anchorMs)` → `Map<key, { change_3d, change_5d, supply_growth, warning }>` (strings formatted; `FLIP_DEFAULTS` thresholds), added to every returned row of `findAuctionDeals` and `findAuctionSnipes`. `find_auction_deals` default `min_hours` 120 (`DEAL_MIN_HOURS` stays 24 for snipes' median trust; add `DEALS_DEFAULT_MIN_HOURS = 120`).

- [ ] **Step 1: Failing tests** in `tools.test.ts` (`setup()` and `saveSnapshot` as existing tests):
  - `"find_flips envelope: a discounted candidate with no sales record is rejected as no_sales_data"`: 7 days hourly of `"2840"` median 1000 qty 10, last snapshot ladder `[[600,1],[1000,9]]` (the test store has no left-AH estimate) → `flips` `[]`, with `include_rejected` `rejected[0]` `{ name: "Copper Bar", reason: "no_sales_data" }` with `key_numbers.cheapest`; `params.min_discount` 0.25; no data → `status` "no data yet". (Returned flips are covered by Task 2's pure tests and Task 3's fixture.)
  - `"find_flips rejects a falling item with include_rejected"`: median 1000 → 600 over 5 days → `rejected[0].reason` "falling".
  - `"deals and snipes rows carry change_3d, change_5d, supply_growth and warning"`.
  - `"find_auction_deals now needs 120 hours by default"`: 30 h of history → skipped_short_history 1; `min_hours: 24` → finds it.
  - Registration list gains `"find_flips"`.
  - `items.test.ts`: `"sellPrice reads sell_price and caches it"`.
- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement**; README rows for `find_flips` and the new warning columns / 120 h default.
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat: find_flips; trend warnings on deals and snipes; deals need 120 h by default`.

### Task 5: Item levels in the character overview

**Files:** Modify `src/format.ts` (+ `format.test.ts`), `src/index.ts`

**Interfaces:**
- Produces: `export function gearLine(item: any, ilvl?: number): string` in `format.ts` → `"Head: Name (ilvl 66, Rare)"`, or `"Head: Name (Rare)"` when `ilvl` is undefined.
- `index.ts`: for each equipped item, ilvl from `/data/wow/item/{id}` (static) `level`, cached in a module-level `Map<number, number>`; fetched in parallel; a failed lookup leaves it undefined.

- [ ] **Step 1: Failing test** `"gearLine shows the item level, or leaves it out"` (Review Focus 5).
- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement** `gearLine` and the lookup in `index.ts`.
- [ ] **Step 4: Run** `npm test` — PASS; then a live check: build, run the overview through a scratch script → lines show numbers.
- [ ] **Step 5: Commit** `fix: real item levels in get_character_overview`.

### Task 6: Live check

- [ ] **Step 1:** Scratch script (session scratchpad) timing `findFlips` on houses 114, 111, 117 with defaults and `include_rejected`; expected < ~5 s each. Spot-check the top flips and the rejected reasons against `get_price_history`.
- [ ] **Step 2:** If over 5 s, profile and fix (commit `perf: ...`), ledgering any ruling.
