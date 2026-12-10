# Flip Finder Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `find_flips` reject spikes and unsold single-listing prices, keep the buy target out of its trend, count
competing listings in days to sell, flag unknown suffixes, explain any named item, and shrink its output.

**Architecture:** Sale prices of early-leaving auctions are recorded per day beside the existing left-AH counts
(`leftAh.ts` → `store.ts`). `trend.ts` learns to leave cheap ladder units out of "now". `flips.ts` gets the new gates,
competing units and one `checkFlip` that yields both the result and every check. `tools.ts` wires the reads, the new
parameters, compact output and the `items` mode; deals and snipes pass their own cutoffs to `trendColumns`.

**Tech Stack:** TypeScript ESM (`.js` imports), `node:sqlite` (`AuctionStore`), zod, `node:test`. `npm test` runs tsc
then `node --test dist/**/*.test.js`.

**Spec:** `docs/superpowers/specs/2026-12-10-flip-followups-design.md` (read it; it is the authority. F§n refers to
the user's follow-ups doc, quoted in the spec where it matters).

## Global Constraints

- No `schema_version` bump: it drops every table in `OUR_TABLES`. New tables go in `LEFT_DDL` (created on every open).
- Money is copper integers (1g = 10000c); `AH_CUT = 0.05`.
- New `find_flips` parameters and defaults: `max_spike_ratio` 1.5, `spike_baseline_days` 14, `min_sold_count` 2,
  `competing_band` 0.10, `items` (none), `compact` true, `rejected_limit` 25 when compact / 100 when not, at most 100.
- All existing parameters and defaults are unchanged.
- Rejection order (first failure wins): `short_history`, `falling`, `supply_flooding`, `spike`, `no_sale_evidence`,
  `no_discount`, `no_sales_data`, `over_budget`, `too_slow`, `low_profit`.
- "Probably sold" = the existing early rule `BUCKET_MIN_S[bucket] > gapS`; partial commodity buys, late leavers and
  unknown buckets are not sales.
- Single-listing market: 7-day mean quantity ≤ 2 (`SINGLE_LISTING_MAX_AVG`).
- Trend cutoff in `find_flips` is inclusive: units priced at or below `relist_cap × (1 − min_discount)` (final cap,
  after the sold median) are left out of "now".
- `find_price_movers` is not changed. No 1-day drop rejection.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A key with sale data that is **not** a single-listing market: the cap must not change; sold figures are
   information only (test in Task 3).
2. Unknown-quantity capture steps under the trend cutoff count 1 unit, and a ladder whose units are all under the
   cutoff falls back to the previous window rather than returning a null "now" (test in Task 2).
3. A commodity ladder of tens of thousands of units: competing units in one pass, and a `too_slow` rejection's 1-unit
   numbers include them (test in Task 4).
4. `items` with an unknown name, an item with no current listing, and a suffix name with no listed variant each give
   an entry, never an error (test in Task 8).
5. A day re-rolled by `saveLeftInterval` must not double-count sale rows (test in Task 1).

---

### Task 1: Record sale prices of early leavers

**Files:**
- Modify: `src/auction/leftAh.ts` (`Comparison`, `compareSnapshots`)
- Modify: `src/auction/store.ts` (`LEFT_DDL`, `OUR_TABLES`, `saveLeftInterval`, `rollupAndPrune`, new `soldSince`)
- Test: `src/auction/leftAh.test.ts`, `src/auction/leftStore.test.ts`

**Interfaces:**
- Produces: `Comparison.sold?: Map<string, Map<number, { qty: number; auctions: number }>>` (per key, per unit price;
  optional so existing tests that build a `Comparison` by hand still compile).
- Produces: `AuctionStore.soldSince(house: number, itemKeys: string[], fromDay: number): Map<string, { median: number; count: number }>`
  — `fromDay` is a UTC day index (`Math.floor(ms / 86_400_000)`), inclusive; keys with no rows are absent; `median`
  is the lower quantity-weighted median unit price, `count` the number of auctions.

- [ ] **Step 1: Write failing tests**
  - `leftAh.test.ts` — `"compareSnapshots records early leavers' unit prices as sold, not late or partial ones"`:
    prev has key "2840" auctions {id1, price 100, qty 2, LONG}, {id2, price 100, qty 1, VERY_LONG}, {id3, price 150,
    qty 1, SHORT}; commodity key "6000" {id4, price 5, qty 10, LONG} that drops to qty 4; gap 3600 s; current holds
    only id4. Assert `sold.get("2840")` equals `Map{100 → {qty 3, auctions 2}}`, no entry at 150, and no `"6000"` entry.
  - `leftStore.test.ts` — `"soldSince gives the lower quantity-weighted median and auction count since a day"`:
    two intervals on day d (prices 100×1, 300×3) and one on day d+1 (200×1), one auction each; `soldSince(110, ["2840"], d)` →
    `{ median: 300, count: 3 }`; from d+1 → `{ median: 200, count: 1 }`; an unknown key is absent.
  - `leftStore.test.ts` — `"a re-rolled day does not double-count sold rows"`: save an interval in a day already
    rolled (set `rolled_end_day` past it, as the existing re-roll test does), then `soldSince` counts that interval once.
  - `leftStore.test.ts` — `"left_sold_daily is pruned with left_daily"`: `rollupAndPrune(now, 0, 2)` removes sold
    rows older than `today − 2`.

- [ ] **Step 2: Run** `npm test` — the new tests fail (no `sold`, no `soldSince`).

- [ ] **Step 3: Implement**
  - In `compareSnapshots`, in the early branch, add `p.unitPrice → {qty += p.qty, auctions += 1}` to `sold` for
    `p.key`. Return `sold` on the `Comparison`.
  - `LEFT_DDL`: `CREATE TABLE IF NOT EXISTS left_sold_daily (key_id INTEGER NOT NULL, day INTEGER NOT NULL, price
    INTEGER NOT NULL, qty INTEGER NOT NULL, auctions INTEGER NOT NULL, PRIMARY KEY (key_id, day, price)) WITHOUT ROWID;`
    Add `"left_sold_daily"` to `OUR_TABLES`.
  - `saveLeftInterval`: for a `Comparison`, upsert each sold price into `left_sold_daily` for day
    `Math.floor(atS / DAY_S)` (`ON CONFLICT DO UPDATE SET qty = qty + excluded.qty, auctions = auctions + excluded.auctions`),
    in the same transaction, creating the key id the way `left_hourly` does. `rollLeftDay` never touches this table.
  - `rollupAndPrune`: prune `left_sold_daily` where `day < today − dailyDays`, beside `pruneLeftDaily`.
  - `soldSince`: one query over `keys k JOIN left_sold_daily` for the house and the keys (JSON array, as
    `leftKeysRows` does), grouped in JS per key; median rule as `summarize()` (lower qty-weighted).

- [ ] **Step 4: Run** `npm test` — all pass.

- [ ] **Step 5: Commit** — `feat: record sale prices of auctions that left the AH early`

---

### Task 2: Trend without the cheap listings

**Files:**
- Modify: `src/auction/trend.ts` (`Trend`, `trendStats`)
- Test: `src/auction/trend.test.ts`

**Interfaces:**
- Produces: `trendStats(series: SeriesPoint[], anchorMs: number, exclude?: { ladder: LadderStep[]; cutoff: number }): Trend`
- Produces: `Trend.trendFromPreviousWindow: boolean` (false when `exclude` is absent or nothing was excluded).

- [ ] **Step 1: Write failing tests** (in `trend.test.ts`):
  - `"exclude: nothing at or below the cutoff leaves the trend exactly as without it"` — `deepEqual` with the
    no-exclude call.
  - `"exclude: now is the lower qty-weighted median of the ladder units above the cutoff"` — series with a 24 h median
    of 100 now and 200 three days ago; ladder [{50,1},{180,1},{190,3}], cutoff 60 → change_3d = 190/200 − 1 (−0.05),
    `trendFromPreviousWindow` false. Without exclude, change_3d = 100/200 − 1.
  - `"exclude: the cutoff is inclusive"` — a unit priced exactly at the cutoff is left out.
  - `"exclude: unknown-quantity steps count one unit"` — ladder [{50, unknown}, {180,1}], cutoff 60 → now 180.
  - `"exclude: every unit under the cutoff falls back to the previous 24 h window"` — now = the median of the window
    ending 24 h before the anchor, `change1d` null, `trendFromPreviousWindow` true, change_3d computed from that now.
  - `"exclude: supply figures are unchanged"` — `supplyNow`, `supplyGrowth`, `avgQuantity7d` equal the no-exclude call.

- [ ] **Step 2: Run** `npm test` — the new tests fail.

- [ ] **Step 3: Implement** the optional argument in `trendStats`; when no unit is at or below the cutoff, take today's
  path unchanged.

- [ ] **Step 4: Run** `npm test` — all pass.

- [ ] **Step 5: Commit** — `feat: trendStats can leave the cheap listings out of "now"`

---

### Task 3: Spike and sale-evidence gates, honest trend in evaluateFlip and the screen

**Files:**
- Modify: `src/auction/flips.ts`
- Test: `src/auction/flips.test.ts`

**Interfaces:**
- Consumes: Task 2's `trendStats(..., exclude)` and `Trend.trendFromPreviousWindow`.
- Produces:
  - `FlipParams` gains `maxSpikeRatio: number; spikeBaselineDays: number; minSoldCount: number; competingBand: number`;
    `FLIP_DEFAULTS` gains `1.5, 14, 2, 0.1` (competingBand is used in Task 4).
  - `FlipInput.sold?: { median: number | null; count: number }` (absent = no sale data, count 0).
  - `RejectReason` gains `"spike" | "no_sale_evidence"`; `FlipFlag` gains `"no_30d_baseline" | "trend_from_previous_window"`.
  - `Flip.relistBasis: "recent_48h" | "median_7d" | "sold_30d"`; `Flip` gains `spikeRatio: number | null;
    soldMedian30d: number | null; soldCount30d: number`.
  - `Rejection.numbers` gains `spike_ratio`, `sold_median_30d`, `sold_count_30d`.

- [ ] **Step 1: Write failing tests** (reuse the file's existing series/ladder helpers; `FLIP_DEFAULTS` with
  `minProfit: 0` as the existing rule tests do):
  - `"defaults are the Global Constraints values"` — extend with the four new defaults.
  - `"spike: rejected when the cap is over max_spike_ratio × the 30-day median"` — one row per F§1 item, each with
    `historyDays: 20`: Battlefell cap 521900 / d30 100400 (single-listing, 7-day mean 1.23 listed, no sale data);
    Kris 101900 / 31100; Transmute 229400 / 100000; Potent Gloves 72200 / 44500 (single-listing, mean 1.94). Each →
    `spike`, `numbers.spike_ratio` ≈ cap ÷ d30.
  - `"spike: not checked below spike_baseline_days; the flip is flagged no_30d_baseline with spike_ratio null"`.
  - `"no_sale_evidence: a single-listing market with fewer than min_sold_count sales"` — Rageclaw: cap 356800 on
    recent, 7-day and 30-day, mean quantity 1, 22 history days, `sold: { median: null, count: 0 }` → `no_sale_evidence`.
  - `"a single-listing market with enough sales relists at the sold median when it is lowest"` — sold {median below
    the cap, count 2} → `relistBasis "sold_30d"`, `relistAt` ≤ sold median; and the spike is judged on that cap.
  - `"sale data outside a single-listing market is information only"` — sold median far below the cap, mean
    quantity 10 → cap and `relistBasis` unchanged; `soldMedian30d`/`soldCount30d` shown.
  - `"falling ignores the listings being bought"` — the Ornate Circlet case: 24 h median dragged to −85% by one cheap
    listing that is the buy target, other listings near the 3-days-ago median → not `falling`.
  - `"trend_from_previous_window: flagged when every listing is under the cutoff"`.
  - `"rejection order: spike after supply_flooding and before no_sale_evidence and no_discount"`.
  - Extend `"screenedOut: whenever it screens a key out, evaluateFlip rejects it ..."` with ladders whose cheap units
    are the buy target, ladders entirely under the cutoff, and single-listing keys with and without `sold` data.

- [ ] **Step 2: Run** `npm test` — the new tests fail.

- [ ] **Step 3: Implement in `evaluateFlip`**, in this order:
  1. Cap as today; when the 7-day mean quantity (from `trendStats(series, anchorMs).avgQuantity7d`, which the exclusion
     does not change) is ≤ 2 and `sold.count ≥ minSoldCount` and `sold.median !== null`, `cap = min(cap, sold.median)`
     and `relistBasis = "sold_30d"` when the sold median is the lowest.
  2. Trend with `exclude = { ladder, cutoff: cap × (1 − minDiscount) }` when the cap is known, else none.
  3. Gates in the Global Constraints order. Spike: when `historyDays ≥ spikeBaselineDays` and `median30d > 0`,
     `spikeRatio = cap ÷ median30d`, reject above `maxSpikeRatio`; else `spikeRatio` null and flag `no_30d_baseline`.
     No sale evidence: single-listing and `(sold?.count ?? 0) < minSoldCount`.
  4. `single_listing_market` flag as today; `trend_from_previous_window` flag from the trend.

  **In `screenedOut`:** compute its cap as now (no sale data), trend with its own inclusive cutoff; reject `falling`
  only when its trend did not fall back (`!trendFromPreviousWindow`); `supply_flooding` and `no_discount` as now.
  Update the doc comment with the spec's argument (its cutoff is never below `evaluateFlip`'s).

- [ ] **Step 4: Run** `npm test` — all pass, including `flips.acceptance.test.ts`. If a Dec 9 acceptance row now fails
  because a new rule legitimately changes it (expected: Blade of Hanna, a single listing with no sale data in the
  fixture → `no_sale_evidence`), update that row's `expect` in the fixture and add a comment in the test file saying
  which rule changed it and why. Do not change any other row.

- [ ] **Step 5: Commit** — `feat: find_flips rejects spikes and unsold single-listing prices; trend leaves out the buy target`

---

### Task 4: Competing units in days to sell

**Files:**
- Modify: `src/auction/flips.ts`
- Test: `src/auction/flips.test.ts`

**Interfaces:**
- Produces: `Flip.competingUnits: number`; on `over_budget`/`too_slow`/`low_profit` rejections
  `numbers.competing_1` beside `cost_1`, `days_1`, `profit_1` (`days_1` includes it).

- [ ] **Step 1: Write failing tests:**
  - `"competing units: units left in [relist_at, relist_at × (1 + competing_band)] after the plan"` — ladder
    [{100,2},{200,3},{215,4},{230,5}], cap 1000: the plan buying 2 relists at 199; competing = 3 (200) + 4 (215 ≤ 218.9)
    = 7; `daysToSell = (2 + 7) ÷ adjusted`.
  - `"competing units: k + competing never falls as k grows"` — for a random ladder, compute the pair for every k with a
    reference brute-force and assert it is non-decreasing and that `evaluateFlip`'s chosen plan matches the brute-force
    best under `maxDaysToSell`.
  - `"too_slow: the 1-unit numbers include competing units"` — Craftsman's Writ shape: ladder [{4000,1},{5000,162}],
    cap 6000, market `per_day` 50 (adjusted 30): the 1-unit plan relists at 4999, all 162 units at 5000 compete,
    `days_1 = 163 ÷ 30` ≈ 5.4 → `too_slow`, `competing_1` 162.
  - `"competing units on a commodity ladder of 50,000 units in one pass"` — 500 runs of 100 units; assert the result
    and that `evaluateFlip` finishes in under 200 ms.

- [ ] **Step 2: Run** `npm test` — the new tests fail.

- [ ] **Step 3: Implement** in the plan loop: keep a pointer over the runs to the last unit priced ≤ `relist × (1 +
  competingBand)` (the relist only rises with k, so the pointer only moves forward) and a running unit count;
  `competing = max(0, unitsUpToPointer − k)`; `days = (k + competing) ÷ adjusted`. The early break on days stays.

- [ ] **Step 4: Run** `npm test` — all pass (acceptance rows included; record any legitimate change as in Task 3).

- [ ] **Step 5: Commit** — `feat: days to sell count competing listings`

---

### Task 5: One function for the result and every check

**Files:**
- Modify: `src/auction/flips.ts`
- Test: `src/auction/flips.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface FlipCheck { gate: RejectReason; pass: boolean; values: Record<string, number | null> }
  export function checkFlip(input: FlipInput, p: FlipParams): { result: Flip | Rejection; checks: FlipCheck[] }
  ```
  `evaluateFlip(input, p)` stays and returns `checkFlip(input, p).result`. `Rejection` gains `check: FlipCheck` (the
  failing one).
- `checks` lists all ten gates in the rejection order. `values` per gate (names are output names, limits included):

  | gate | values |
  |---|---|
  | short_history | `history_days`, `min_history_days` (fails also when the cap is unknown) |
  | falling | `change_3d`, `max_drop_3d`, `change_5d`, `max_drop_5d` |
  | supply_flooding | `supply_growth`, `quantity_latest`, `max_supply_growth` |
  | spike | `spike_ratio`, `relist_cap`, `median_30d`, `max_spike_ratio` |
  | no_sale_evidence | `sold_count_30d`, `min_sold_count`, `avg_quantity_7d` |
  | no_discount | `cheapest`, `relist_cap`, `min_discount` |
  | no_sales_data | `per_day` |
  | over_budget / too_slow / low_profit | the best plan's (else the 1-unit plan's) `cost`/`days_to_sell` with `competing_units`/`profit`, and `budget`/`max_days_to_sell`/`min_profit` |

  A gate that cannot be computed has `pass: false` and null values. When no plan qualifies but the 1-unit plan passes
  all three plan gates, `low_profit` fails (today's fallback).

- [ ] **Step 1: Write failing tests:**
  - `"checkFlip: the first failing check is the rejection reason"` — over every rejection built in this file's other
    tests (collect them in a table), `checks.find(c => !c.pass).gate === result.reason` and `result.check` is that entry.
  - `"checkFlip: a flip passes every check"`.
  - `"checkFlip: every gate is listed once, in the rejection order"`.
  - `"checkFlip: gates after a failure are still computed where they can be"` — a `falling` key with sales has a
    computed `no_discount` check.

- [ ] **Step 2: Run** `npm test` — fails.

- [ ] **Step 3: Implement** by restructuring `evaluateFlip`'s body into `checkFlip`; do not compute anything twice.

- [ ] **Step 4: Run** `npm test` — all pass.

- [ ] **Step 5: Commit** — `refactor: checkFlip gives the result and every check from one pass`

---

### Task 6: find_flips reads sale data, takes the new parameters and shows the new fields

**Files:**
- Modify: `src/auction/tools.ts` (`FlipsArgs`, `flipParams`, `evaluateCandidates`, `flipRow`, `keyNumbers`,
  `findFlips`, the `find_flips` registration), `README.md`
- Test: `src/auction/tools.test.ts`

**Interfaces:**
- Consumes: `store.soldSince` (Task 1), new `FlipParams`/`Flip` fields (Tasks 3–4).
- Produces: `buildFlipInputs(deps: AuctionDeps, house: number, keys: string[], ladders: Map<string, LadderStep[]>, anchorMs: number, blizzard?: Map<string, LadderStep[]>): Map<string, FlipInput>`
  — the `evaluate` closure's reads (series, 7/30-day medians, sold since `Math.floor(anchorMs / DAY) − 29`), one read
  each over all `keys`, `sells: null`. Used by `evaluateCandidates` and by Task 8.

- [ ] **Step 1: Write failing tests** (existing `setup()` helpers in `tools.test.ts`):
  - `"find_flips shows spike_ratio, sold figures and competing_units on a flip"` — fields `spike_ratio`,
    `sold_median_30d`, `sold_count_30d`, `competing_units`; `params` echoes `max_spike_ratio`, `spike_baseline_days`,
    `min_sold_count`, `competing_band`.
  - `"find_flips relists a single-listing item at its recorded sale price"` — seed two early leavers through
    `saveLeftInterval`; the flip has `relist_basis: "sold_30d"`.
  - `"find_flips flags unknown_variant for a bonus set the suffix catalog lacks"` — key `"1234:13023"` with no catalog
    entry → `variant: "bonus 13023"` and `unknown_variant` in `flags`; a known suffix gets no such flag.
  - `"find_flips rejects a spike with include_rejected"` — reason `spike`.

- [ ] **Step 2: Run** `npm test` — fails.

- [ ] **Step 3: Implement:** `FlipsArgs`/zod params `max_spike_ratio` (min 0), `spike_baseline_days` (int ≥ 0),
  `min_sold_count` (int ≥ 0), `competing_band` (min 0); `buildFlipInputs`; `flipRow` adds the four fields (money for
  the sold median, ratio rounded to 2); `unknown_variant` added in `flipRow`'s caller when the key's bonus is not in
  `suffixes`; `MONEY_NUMBERS` gains `sold_median_30d`. The tool description lists the new reasons (`spike`,
  `no_sale_evidence`), flags (`no_30d_baseline`, `trend_from_previous_window`, `unknown_variant`), fields and that the
  trend leaves out the listings being bought; `days_to_sell` note says it counts competing units. README `find_flips`
  row updated to match.

- [ ] **Step 4: Run** `npm test` — all pass.

- [ ] **Step 5: Commit** — `feat: find_flips uses recorded sale prices and shows spike, sale and competing figures`

---

### Task 7: Compact output and a shorter rejected list

**Files:**
- Modify: `src/auction/tools.ts` (`findFlips`, `flipRow`, `evaluateCandidates`, registration), `README.md`
- Test: `src/auction/tools.test.ts`

**Interfaces:**
- Consumes: `Rejection.check` (Task 5).
- `evaluateCandidates` takes the rejected limit in place of `MAX_REJECTED` for its early stop.

- [ ] **Step 1: Write failing tests:**
  - `"compact buy plans show 5 steps and one summary step"` — a flip with 8 steps: `buy.steps.length === 6`, last is
    `"+3 more steps, N units, up to <money of the 8th price>"` with N the units in steps 6–8; `compact: false` shows 8.
  - `"compact rejected rows keep reason, discount and the failing check's values"` — a `spike` row has exactly the
    head fields, `reason`, `discount`, `spike_ratio`, `relist_cap`, `median_30d`, `max_spike_ratio`; `compact: false`
    gives today's `key_numbers` shape plus the new numbers.
  - `"rejected_limit caps the rejected list; compact defaults to 25, full to 100"`; zod refuses 101.
  - `"no flip row carries a sells note"` — no `note` inside any row.
  - `"compact output of a large call is under 35 KB"` — build ≥ 20 flips with long ladders and ≥ 100 rejections,
    `JSON.stringify(result, null, 2).length < 35_000` with defaults.

- [ ] **Step 2: Run** `npm test` — fails.

- [ ] **Step 3: Implement** `compact` and `rejected_limit` (zod `int().min(1).max(MAX_REJECTED)`), formatting the
  failing check's values with the money/percent rules `keyNumbers` uses; limits follow their value (`max_drop_3d`
  0.2 prints `-20%`, `min_profit` prints as money, ratios and counts as numbers). `params` echoes both. README mentions `compact` and `rejected_limit`.

- [ ] **Step 4: Run** `npm test` — all pass.

- [ ] **Step 5: Commit** — `feat: find_flips compact output trims buy plans and rejected rows`

---

### Task 8: Check named items

**Files:**
- Modify: `src/auction/tools.ts` (`findFlips`, registration), `README.md`
- Test: `src/auction/tools.test.ts`

**Interfaces:**
- Consumes: `resolveItems`, `keysFor`, `store.itemKeysForItem`, `buildFlipInputs` (Task 6), `checkFlip` (Task 5),
  `sellsFor`.
- Produces: with `items`, the response has `items: Entry[]` in place of `flips`/`rejected`, where
  `Entry = { name, id, variant?, result: "flip" | RejectReason | "not_listed" | "unresolved", flip?: <flipRow>,
  checks?: { gate, pass, ...formatted values }[], note? }`; an unresolved input is `{ input, result: "unresolved" }`.

- [ ] **Step 1: Write failing tests:**
  - `"items: every check of a named item, pass or fail"` — a falling item by name → `result: "falling"`, ten checks,
    first failing is `falling`.
  - `"items: a flip by id gives its row and all checks passing"`.
  - `"items: every variant of an item, or only the named suffix"` — "Foo of the Bear" → only that variant.
  - `"items: unknown names, unlisted items and unseen suffixes give an entry, not an error"` — `unresolved`,
    `not_listed`, and the `keysFor` note for an unseen suffix.
  - `"items skips the candidate pass and limit"` — an item at no discount still appears (`no_discount`).

- [ ] **Step 2: Run** `npm test` — fails.

- [ ] **Step 3: Implement:** zod `items: z.array(z.union([z.string(), z.number().int()])).min(1).max(20).optional()`;
  build inputs with `buildFlipInputs`, read sells for the keys that have sales checks to make, run `checkFlip`, format
  checks like Task 7's rejected rows. README and description mention `items`.

- [ ] **Step 4: Run** `npm test` — all pass.

- [ ] **Step 5: Commit** — `feat: find_flips items checks named items and reports every check`

---

### Task 9: Deals and snipes warnings leave out their own cheap listings

**Files:**
- Modify: `src/auction/tools.ts` (`trendColumns`, `TrendColumns`, `findAuctionDeals`, `findAuctionSnipes`,
  `TREND_DESCRIPTION`), `README.md`
- Test: `src/auction/tools.test.ts`

**Interfaces:**
- Consumes: Task 2's `trendStats(..., exclude)`.
- Produces: `trendColumns(store, house, keys, anchorMs, exclude?: Map<string, { ladder: LadderStep[]; cutoff: number }>)`;
  `TrendColumns.trend_from_previous_window?: true` (present only when it applies).

- [ ] **Step 1: Write failing tests:**
  - `"find_auction_snipes: the snipe's own cheap listing does not make it falling"` — the Bonecaster's Crown shape
    (one cheap listing that is the 24 h median, the rest near the 3-days-ago median) → `warning` is not `falling`.
  - `"find_auction_deals: the qualifying steps are left out of the warning's trend"` — cutoff `median_7d × (1 −
    threshold)`, inclusive.
  - `"trend_from_previous_window appears only when every listing is under the cutoff"`.

- [ ] **Step 2: Run** `npm test` — fails.

- [ ] **Step 3: Implement:** deals pass `{ ladder, cutoff: d.median7d × (1 − threshold) }`; snipes pass `{ ladder,
  cutoff: max price of s.cheapSteps }`; `TREND_DESCRIPTION` and README say the trend leaves out the row's own cheap
  listings and name `trend_from_previous_window`.

- [ ] **Step 4: Run** `npm test` — all pass.

- [ ] **Step 5: Commit** — `feat: deals and snipes warnings leave out the listings they point at`

---

### Task 10: F§7 acceptance on the newest Horde snapshot

**Files:**
- Modify: `scripts/capture-flip-fixture.mjs` (a second target set chosen by `--set dec10`)
- Create: `src/auction/fixtures/flips-2026-12-10.json` (generated), `src/auction/flips.followups.acceptance.test.ts`
- Modify: `src/auction/flips.test.ts` (unit tests for rows whose market moved)

**Interfaces:**
- Consumes: everything above. The fixture item gains `sold` (from `store.soldSince`, likely empty) and `blizzardLadder`
  as today.

- [ ] **Step 1: Capture.** `npm run build`, then
  `node --disable-warning=ExperimentalWarning scripts/capture-flip-fixture.mjs --set dec10`: anchor = house 114's
  newest observation; targets and expectations per the spec's Acceptance table (Blackmaw expects a flip with
  `competing_units > 0` and `days_to_sell` about 0.6; Craftsman's Writ `too_slow`; Unearthed Bands and Blesswind Hammer
  `unknown_variant`; Ornate Circlet and Bonecaster's Crown "not falling"). The script logs every target not found or
  whose situation changed. The `--set` default keeps the Dec 9 behaviour and output file.

- [ ] **Step 2: Write `flips.followups.acceptance.test.ts`** reading the new fixture like the Dec 9 test, one test per
  row. A row whose market no longer shows its situation (item gone, cheap listing sold, sold out) is not forced: mark
  it `todo` with the observed numbers, and make sure Step 3 covers it.

- [ ] **Step 3: Unit tests from the Dec 9 numbers** in `flips.test.ts` for every moved row, from F§1–F§4: Battlefell
  52.19g / 10.04g single-listing; Kris 10.19g / 3.11g; Transmute 22.94g / 10.00g; Potent Gloves 7.22g / 4.45g
  single-listing (mean 1.94); Rageclaw 35.68g everywhere, single-listing, no sales; Blackmaw 658 bought, 117 competing;
  Writ 162 units 1c above relist. (Task 3/4 tests already cover some; do not duplicate — reference them in a comment.)

- [ ] **Step 4: Run** `npm test` — all pass except recorded `todo` rows. Also run the Dec 9 acceptance file and confirm
  only rows recorded in Tasks 3–4 changed.

- [ ] **Step 5: Live check.** The running MCP server still has the old code, so call `findFlips` from `dist` against
  the real DB in a scratch script (like `scripts/smoke.mjs`; read-only use, do not print `.env`), with defaults and
  `include_rejected: true`. Record the response size in bytes and which acceptance items appear in the task report.

- [ ] **Step 6: Commit** — `test: F§7 acceptance on the Dec 10 Horde snapshot`
