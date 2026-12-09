# Snipes and Price Movers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `find_auction_snipes` (listings far below the next price up) and `find_price_movers` (unusual median moves over 8h/1d/3d/5d) to the MCP server.

**Architecture:** Two pure modules (`snipes.ts`, `movers.ts`) hold the logic and are unit tested on plain maps. One new store query returns every key's hourly baseline series. `tools.ts` wires both tools with the same envelope and helpers as `find_auction_deals`.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), `node:sqlite` via `AuctionStore`, zod tool schemas, `node:test` + `assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-09-snipes-and-movers-design.md`

## Global Constraints

- AH cut: use `AH_CUT` from `src/auction/config.ts` (0.05); never hard-code 0.95.
- Snipe defaults: `threshold` 0.30, cheap group ≤ 3 steps (`SNIPE_MAX_STEPS = 3`), `min_profit_copper` 0, `limit` 20; inflation guard uses the 7-day median with `DEAL_MIN_HOURS` (24) of history.
- Mover defaults: `window` "all", `direction` "both", `min_change` 0.20, `min_quantity` 10, `limit` 20; unusual threshold `UNUSUAL_SCORE = 3`; `MIN_PAIRS = 24`; "now" = last 3 h, "then" = ±1.5 h around anchor − W; pairs W apart match within ±1 h; series covers 14 days.
- Windows: `8h` = 8 h, `1d` = 24 h, `3d` = 72 h, `5d` = 120 h.
- Output money through `fmt.money`, percentages like `find_auction_deals` (`-45%`, `+38%`).
- No change to `find_auction_deals` behaviour or output.
- Both tools under ~2 s on the largest house in the real `.cache/auction.db`.

## Review Focus

1. **Stale data (no snapshot in the last hours):** movers anchor on the house's last observation, not `Date.now()`, so stale data still answers; snipes report `prices_from`. Test in Task 4.
2. **Flat price history (typical move 0):** must not divide by zero; floor typical move at 1% (`TYPICAL_FLOOR = 0.01`). Test in Task 3.
3. **Ladder with a single step or all steps within the gap:** no snipe, no crash. Test in Task 1.
4. **Cheapest step is an unknown-quantity overlay step:** counts as 1 unit in group profit, shown as "unknown". Test in Task 1.
5. **Item whose then/now medians are 0:** skipped, no `Infinity` change. Test in Task 3.

---

### Task 1: Snipe finder (pure)

**Files:**
- Create: `src/auction/snipes.ts`
- Test: `src/auction/snipes.test.ts`

**Interfaces:**
- Consumes: `LadderStep` (`summarize.ts`), `MedianStat` (`store.ts`), `AH_CUT` (`config.ts`).
- Produces:
  ```ts
  export const SNIPE_MAX_STEPS = 3;
  export interface Snipe {
    itemKey: string; itemId: number;
    cheapSteps: LadderStep[];   // ascending, 1..3 steps below the gap
    nextPrice: number;
    gap: number;                // 1 - topCheapPrice / nextPrice
    profitEach: number;         // nextPrice*(1-AH_CUT) - cheapSteps[0].price
    groupProfit: number;        // sum over cheap steps of (nextPrice*(1-AH_CUT) - price) * (unknown ? 1 : quantity)
    median7d?: number;          // set when history >= minHours
  }
  export interface SnipeOpts { threshold: number; minHours: number; medians: Map<string, MedianStat>; maxPrice?: number; minProfit?: number }
  export function findSnipes(ladders: Map<string, LadderStep[]>, opts: SnipeOpts): Snipe[];
  ```

- [ ] **Step 1: Write failing tests** in `snipes.test.ts` (helper `L(...[price, qty])` like `deals.test.ts`; `M(median, hours=120)` → MedianStat):
  - `"a gap of at least threshold after the cheapest step is a snipe"`: `L([50,2],[100,5])`, median 90 → 1 snipe; `nextPrice` 100; `gap` 0.5; `profitEach` 45 (100*0.95-50); `groupProfit` 90; `median7d` 90.
  - `"up to three cheap steps sit below the gap; a fourth means no snipe"`: `L([40,1],[42,1],[44,1],[100,3])` → `cheapSteps.length` 3, `gap` 0.56; `L([40,1],[42,1],[44,1],[46,1],[100,3])` → none.
  - `"no gap, single step, or empty ladder gives no snipe"`: `L([90,1],[100,1])`, `L([50,1])`, `[]` → `[]`.
  - `"inflation guard: cheapest not below the 7-day median is dropped; short history keeps it without median7d"`: `L([50,1],[100,1])` with median 50 → none; with `M(50, 10)` → 1 snipe, `median7d` undefined; no median entry → 1 snipe.
  - `"unknown-quantity steps count one unit"`: `[{price:50,quantity:1,unknown:true},{price:100,quantity:4}]` → `groupProfit` 45.
  - `"maxPrice and minProfit filter; ranked by groupProfit then gap"`: three items with groupProfits 90, 450, 45 → order by groupProfit desc; `maxPrice: 49` drops the 50-priced one; `minProfit: 46` drops profitEach 45.
  - `"threshold boundary is inclusive"`: `L([70,1],[100,1])`, threshold 0.3 → snipe.

- [ ] **Step 2: Run** `npm test` — expected FAIL (module missing).

- [ ] **Step 3: Implement `findSnipes`.** Per ladder (skip `price <= 0` steps), for i in 0..min(SNIPE_MAX_STEPS, len-1)-1: if `steps[i+1].price * (1 - threshold) >= steps[i].price` (compare with a 1e-9 tolerance), the group is `steps[0..i]`, next is `steps[i+1]`; stop at the first such i. Apply guard and filters, then sort `groupProfit` desc, `gap` desc.

- [ ] **Step 4: Run** `npm test` — expected PASS.

- [ ] **Step 5: Commit** `feat: snipe finder: listings far below the next price up`.

### Task 2: Store baseline series query

**Files:**
- Modify: `src/auction/store.ts` (add to `STORE_SQL` and `AuctionStore`, next to `allMediansSince`)
- Test: `src/auction/store.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface SeriesPoint { at: number; low: number; median: number; quantity: number } // at in ms
  // STORE_SQL.baselineSeries: `${baselineCte(false)}SELECT k.item_key AS item_key, obs.at_s, obs.low, obs.median, obs.quantity FROM obs JOIN keys k ON k.id=obs.key_id`
  baselineSeries(house: number, fromMs: number): Map<string, SeriesPoint[]>; // each array ascending by at
  ```
  Sort per key in JS (no ORDER BY: avoid a full sort in SQLite).

- [ ] **Step 1: Write failing test** `"baselineSeries is one observation per key per hour, Blizzard over game, ascending"`: save two Blizzard snapshots of house 110 (keys `"2840"`, `"100"`) at T0 and T0+2h, plus an in-game scan (use the existing game-scan helper in `store.test.ts`) with a row for `"2840"` at T0+10min and one at T0+HOUR. Expect `"2840"` → at `[T0, T0+HOUR, T0+2h]` (the T0+10min game row is dropped because the hour has a Blizzard row); medians match what was saved. `baselineSeries(110, T0+HOUR)` excludes T0. Another house's keys are absent. Add `STORE_SQL.baselineSeries` to the existing "no full SCAN hourly" query-plan test if it lists queries.

- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat: store query for every key's hourly baseline series`.

### Task 3: Mover finder (pure)

**Files:**
- Create: `src/auction/movers.ts`
- Test: `src/auction/movers.test.ts`

**Interfaces:**
- Consumes: `SeriesPoint` (Task 2).
- Produces:
  ```ts
  export type MoverWindow = "8h" | "1d" | "3d" | "5d";
  export const WINDOW_HOURS: Record<MoverWindow, number> = { "8h": 8, "1d": 24, "3d": 72, "5d": 120 };
  export const UNUSUAL_SCORE = 3, MIN_PAIRS = 24, TYPICAL_FLOOR = 0.01;
  export interface WindowMove {
    window: MoverWindow; then: number; now: number; change: number;  // now/then - 1
    unusual: number | null;   // |ln(now/then)| / max(typical, TYPICAL_FLOOR); null when < MIN_PAIRS pairs
    typical: number | null;   // median |ln(b/a)| over pairs W apart
    avgQuantity: number; quantityThen: number; quantityNow: number; lowNow: number;
  }
  export interface Mover extends WindowMove { itemKey: string; itemId: number; others: Partial<Record<MoverWindow, number>> } // other windows' change
  export interface MoverOpts { windows: MoverWindow[]; direction: "up" | "down" | "both"; minChange: number; minQuantity: number; anchorMs: number; maxPrice?: number; unusualOnly?: boolean }
  export function windowMove(series: SeriesPoint[], window: MoverWindow, anchorMs: number): WindowMove | undefined;
  export function findMovers(series: Map<string, SeriesPoint[]>, opts: MoverOpts): Mover[];
  ```

`windowMove` definitions (H = 1 h, W = window hours):
- now-set: points with `at` in `(anchor − 3H, anchor]`; then-set: `|at − (anchor − W)| ≤ 1.5H`. `now`/`then` = median of their `median`s; `quantityNow`/`quantityThen` likewise of `quantity`; `lowNow` = min `low` of the now-set. Either set empty, or `then`/`now` ≤ 0 → `undefined`.
- `avgQuantity` = mean `quantity` of points with `at` in `[anchor − W, anchor]`.
- Pairs: for each point a, the point b with `at` nearest `a.at + W` within ±1H (two-pointer over the sorted series), both medians > 0 → `|ln(b/a)|`.

`findMovers`: for each key and each window in `opts.windows`, compute `windowMove`; a move passes when `avgQuantity >= minQuantity`, direction test (`up`: change ≥ minChange; `down`: change ≤ −minChange; `both`: |change| ≥ minChange), `maxPrice` on `now`, and with `unusualOnly` `unusual >= UNUSUAL_SCORE`. Keep the best passing window per key (higher `unusual`, null lowest; then higher |change|); `others` = change of every other computed window. Sort the same way.

- [ ] **Step 1: Write failing tests** (helper `series(hours: number[], medians: number[], qty = 20)` building hourly points ending at `ANCHOR`):
  - `"windowMove compares the last 3 hours with the same span W ago"`: flat 100 for 30 h then 150 for the last 3 h → `1d` change 0.5, `then` 100, `now` 150.
  - `"missing then or zero price gives undefined"`: series of 5 h → `1d` undefined; medians 0 → undefined.
  - `"unusual: a 50% jump on a calm item scores high, on a noisy item low"`: 14 days repeating the period-5 pattern `[100,102,99,101,100]` then 150 for the last 3 h → `unusual >= 3`; the pattern `[100,150,90,160,110]` (period 5, so lags of 8/24/72/120 h never line up equal values) then 150 → `unusual < 3`.
  - `"flat history uses the 1% floor"`: 14 days of exactly 100 then 130 → `typical` 0, `unusual` ≈ ln(1.3)/0.01 (finite).
  - `"fewer than MIN_PAIRS pairs gives unusual null"`: 5d window on 5.5 days (132 h) of data (12 pairs) → `unusual` null, change still set.
  - `"findMovers filters by min_quantity, direction and min_change"`: qty 5 item dropped at minQuantity 10; a +30% item dropped with direction "down"; a +10% item dropped at minChange 0.2.
  - `"all windows: each item once under its most unusual window, with others"`: item jumps 4 h ago (8h scores highest) → `window` "8h", `others` has "1d","3d","5d".
  - `"unusualOnly drops low and null scores"`.

- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement** `windowMove` and `findMovers` as defined above.
- [ ] **Step 4: Run** `npm test` — PASS.
- [ ] **Step 5: Commit** `feat: price mover finder with per-item unusual-move score`.

### Task 4: Wire both tools, docs

**Files:**
- Modify: `src/auction/tools.ts` (handlers after `findAuctionDeals`; registrations after `find_auction_deals`)
- Modify: `src/auction/tools.test.ts`
- Modify: `README.md` (auction tool list)

**Interfaces:**
- Consumes: `findSnipes`, `SNIPE_MAX_STEPS` (Task 1); `store.baselineSeries` (Task 2); `findMovers`, `MoverWindow`, `WINDOW_HOURS` (Task 3); existing `pickHouse`, `pricesFrom`, `nextBlizzardPrices`, `sellsFor`, `variantLabel`, `loadSuffixes`, `pct`, `iso`, `DEAL_MIN_HOURS`, `SELLS_NOTE`, `SELLS_DESCRIPTION`.
- Produces:
  ```ts
  export interface SnipesArgs extends HouseArgs { threshold?: number; max_price_copper?: number; min_profit_copper?: number; limit?: number }
  export async function findAuctionSnipes(deps: AuctionDeps, args: SnipesArgs): Promise<unknown>;
  export interface MoversArgs extends HouseArgs { window?: MoverWindow | "all"; direction?: "up" | "down" | "both"; min_change?: number; min_quantity?: number; max_price_copper?: number; unusual_only?: boolean; limit?: number }
  export async function findPriceMovers(deps: AuctionDeps, args: MoversArgs): Promise<unknown>;
  ```

Output shapes (spec, "Output"):
- Snipes: `{ house, as_of, prices_from, next_blizzard_prices, threshold, snipes: [{ name, id, variant?, price, cheap_steps: [{price, quantity|"unknown"}], next_price, gap: "-45%", profit_each, group_profit, median_7d|null, history?: "short", sells }], note }`. `note` = `SELLS_NOTE` plus, when the current source of either endpoint is Blizzard, "Blizzard data is up to an hour old; a snipe may already be bought (see prices_from)." No data → `{ house, status: "no data yet" }`.
- Movers: anchor = `store.lastObservation(house.id)`; series from `baselineSeries(house, anchor − 14 days)`. `{ house, as_of, prices_from, windows: [...], movers: [{ name, id, variant?, window, then, now, change: "+38%", unusual: 4.2|null (1 decimal), typical_move: "±6%"|null, low_now, quantity_then, quantity_now, other_windows: {"1d": "+5%", ...} (only for "all"), sells }], note }`. Note mentions hourly retention (`cfg.hourlyDays`) when it is below 5 days and `SELLS_NOTE`.
- Both register through the same `tool(...)` wrapper (so the game-scan import and `noteToolUse` run), with zod params matching the Args (`threshold` 0..1, `window` enum incl. "all", `direction` enum, `min_change` ≥ 0, `min_quantity` ≥ 0 int, `limit` ≥ 1 int) and `...houseShape`. Descriptions say what counts as a snipe / an unusual move and end with `SELLS_DESCRIPTION`.

- [ ] **Step 1: Write failing tests** in `tools.test.ts` using `setup()` and `saveSnapshot` like the `find_auction_deals` tests:
  - `"find_auction_snipes finds a listing far below the next price, with profit after the cut"`: 30 hourly snapshots of `"2840"` with ladder `[{1000,5}]`, last one `[{400,2},{1000,5}]` → one snipe, `name` "Copper Bar", `gap` "-60%", `cheap_steps` `[{price: fmt.money(400), quantity: 2}]`, `median_7d` set, `sells` null; empty store → `status` "no data yet".
  - `"find_price_movers reports a sharp rise with its window, anchored on the last observation"`: hourly snapshots of `"2840"` (quantity 20) for 14 days at median 1000, last 3 h at 1500, all saved ending 10 h before `Date.now()` → mover with `change` "+50%", `window` set, `other_windows` present; `direction: "down"` → `movers` `[]`.
  - Extend `"every registered auction tool records its use"` list with `"find_auction_snipes"`, `"find_price_movers"`.
- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement** handlers and registrations; add both tools to README's auction tools section in its existing style.
- [ ] **Step 4: Run** `npm test` — PASS (whole suite).
- [ ] **Step 5: Commit** `feat: find_auction_snipes and find_price_movers tools`.

### Task 5: Live check

- [ ] **Step 1:** `npm run build`, then a scratch script (in the session scratchpad, not the repo) that opens `.cache/auction.db` read-only through `AuctionStore`, builds deps like `src/index.ts`, and times `findAuctionSnipes` and `findPriceMovers` (`window: "all"`) on every collected house. Expected: each < 2 s; outputs look sane (spot-check two snipes and two movers against `get_price_history`).
- [ ] **Step 2:** If over 2 s, add a SQL prefilter to `baselineSeries` (e.g. skip keys whose latest quantity < `min_quantity`) and re-time; commit `perf: ...`.
