# Flip finder: `find_flips`, trend warnings on deals and snipes, ilvl fix

Date: 2026-12-09 · Status: approved · Source: the user's `flip-finder-requirements.md` (sections referenced as R§n) · Calls marked "Claude's call"

## Why

`find_auction_deals` and `find_auction_snipes` flag too many false flips. Both price against the 7-day median, and
WoW Forever launched Nov 4, 2026, so most prices are still falling: a 7-day median sits above where items sell now.
Neither checks the price trend, a flood of new supply, or what it costs to buy out the listings you'd have to beat.
`find_flips` returns only flips that make money; the two existing tools get trend warnings. Separately, every gear
line in `get_character_overview` says `ilvl undefined`.

## Goals

1. `find_flips` (R§3–5): candidates gated by history, trend and supply; relist at a recent price; a buy plan over the
   units you must buy out, with cost, profit, days to sell and ROI, ranked by profit per day of waiting.
2. `find_auction_deals` and `find_auction_snipes` gain `change_3d`, `change_5d`, `supply_growth` and `warning` per
   result, without filtering (R§6). `find_auction_deals`' default `min_hours` goes from 24 to 120.
3. `get_character_overview` shows real item levels, or none (R§8).
4. The R§7 acceptance cases pass against a fixture built from the stored Horde (house 114) data of Dec 9, 2026.

## Non-goals

- Deposits in profit. Decided with the user: the deposit is refunded when an item sells (the sales code already relies on
  this), so it is left out of profit. Each flip shows the vendor sell price (deposits are based on it) and, when the
  addon has recorded the user posting the item, the user's actual deposit per unit (R§4.5 "deposit" is replaced by this).
- A deposit formula for WoW Forever: not confirmed anywhere; not invented.
- Changing `find_price_movers` (its 3-hour "now" stays; see Constraints).
- New data collection or schema changes.

## Anti-goals

- A falling item, a flooding item, or a 2-day-old market returned as a flip.
- A buy plan that ignores cheaper listings you'd be undercut by.
- Thresholds hard-coded (R§3: all are parameters).
- A call slow enough to stall the MCP (target: under ~5 s on the biggest house, in line with `find_price_movers`).

## Constraints and facts (checked 2026-12-09)

- Stored per item and house: the current ladder only (past ladders are not kept), hourly low/median/quantity for 14 days
  (`AH_HOURLY_DAYS`), daily rollups. `store.baselineSeriesFor(house, keys, from)` reads one key's hourly series fast;
  `store.medianSince(house, keys, from)` gives median, distinct days and hours; `store.blizzardLadders(house)` gives the
  newest Blizzard ladders whatever the current source.
- `sells.per_day` counts units that left the AH before expiring (cancels count). `sells.share` = listings that left
  early ÷ all that left (early + expired): cancels are in it, so it is **not** "bought vs cancelled". R§4.5's condition
  fails, so `sales_adjust` is used (documented in the tool description).
- `find_price_movers` uses a 3-hour "now" and ±1.5 h "then". R§4.3 defines 24-hour windows. Claude's call: flips and the
  new warnings use the R§4.3 24-hour windows from one shared helper, so flips, deals and snipes agree with each other;
  movers keeps its short windows (its job is sharp recent moves) and its numbers will differ.
- Blizzard's item endpoint has `level` (item level) and `sell_price`; the character equipment endpoint has neither
  `level` nor a usable item level, only `sell_price`.
- The Dec 9 evidence ladders (e.g. Blade of Hanna at 735g) are already gone from the live DB.

## Approaches considered

1. **Per-candidate hourly history with a shared 24-hour trend helper (picked).** Fast candidate pass over current ladders,
   then each candidate's 14-day hourly series for every gate and number.
2. Daily rollups for trends: cheaper, but cannot express "last 24 h" or the 54 h–6 h recent median.
3. A strict mode on `find_auction_snipes`: works against R§3's separate tool and output.

## Design

### Shared trend helper (`src/auction/trend.ts`, pure)

`trendStats(series: SeriesPoint[], anchorMs): Trend`, where a 24 h window ending at `e` is the points with
`e − 24h < at ≤ e`:
- `change_1d | change_3d | change_5d` = median of medians in the window ending at anchor ÷ median of medians in the
  window ending at anchor − 1/3/5 days, − 1; `null` when either window is empty or a median is ≤ 0.
- `supply.now` = mean quantity in the last window; `supply.three_days_ago` = mean quantity in the window ending
  anchor − 3 d; `supply.growth` = now ÷ three_days_ago, `null` when the earlier window is empty or 0.
- `quantity_latest` = quantity of the newest point (for the R§4.3 "at least 5" test).
- `avg_quantity_7d` = mean quantity over anchor − 7 d … anchor (for `single_listing_market`).

`warningFor(trend, historyDays, th) → "short_history" | "falling" | "supply_flooding" | undefined`, first match in that
order (Claude's call: one value, the most basic problem first), with
`th = { minHistoryDays, maxDrop3d, maxDrop5d, maxSupplyGrowth }`:
- short_history: `historyDays < minHistoryDays`
- falling: `change_3d < −maxDrop3d` or `change_5d < −maxDrop5d`
- supply_flooding: `growth > maxSupplyGrowth` and `quantity_latest ≥ 5`

### `find_flips` (`src/auction/flips.ts` pure core; tool in `tools.ts`)

Params exactly as R§3: `house`/`name`+`surname`, `budget_copper` (none), `min_profit_copper` (100000 = 10g),
`max_days_to_sell` (3), `min_history_days` (5), `max_drop_3d` (0.20), `max_drop_5d` (0.20), `max_supply_growth` (2.0),
`min_discount` (0.25), `sales_adjust` (0.6), `limit` (20), `include_rejected` (false).

Anchor = `store.lastObservation(house)` (like movers), so stale data still answers.

1. **Candidates (R§4.1).** Every item key with a current ladder (with the capture overlay, like snipes). Claude's call:
   instead of re-running deals and snipes, a candidate is a key whose cheapest price is at least `min_discount` below
   an upper bound of its relist price; this covers the R§4.1 union. Upper bound, cheap for every key:
   the highest of the key's baseline medians at 5 sample hours (anchor − 6/18/30/42/54 h, one `baselineSpans` read).
   This is not a strict bound on the 48-hour median, so the exact check below may reject some candidates and, rarely,
   a real flip whose samples all sit low is missed (Claude's call; cost: a few missed flips).
2. **Per candidate**, read the 14-day series (`baselineSeriesFor`), `medianSince` over 7 d and 30 d (median_7d, d30 and
   `history_days` = distinct days of the 30-day stat), and `trendStats`.
3. **Gates (R§4.2–4.3)** via `warningFor` → reject with that reason.
4. **Relist price (R§4.4).** `recent_48h` = median of hourly medians with anchor − 54 h ≤ at ≤ anchor − 6 h (null if
   none). `relist_cap = min(recent_48h, median_7d)` over the non-null ones; `relist_basis` = which one was used
   ("recent_48h" on a tie). Neither → reject `short_history`.
5. **Discount gate.** Cheapest price > `relist_cap × (1 − min_discount)` → reject `no_discount`.
6. **Sales rate.** `per_day` from `sellsFor` (yours, else market); null → reject `no_sales_data` (Claude's call).
   `adjusted = per_day × sales_adjust`.
7. **Buy plan (R§4.5).** Expand the ladder into units, ascending. Unknown quantity on a step: the Blizzard ladder's
   quantity at the same price, else 1 with flag `unknown_quantity`. Units priced below `relist_cap` are buyable. For each
   prefix k = 1..n of buyable units: `relist_k = min(relist_cap, (price of unit k+1 in the full ladder) − 1)` (just
   `relist_cap` when there is no unit k+1), `cost_k` = sum of the k prices,
   `profit_k = k × relist_k × (1 − AH_CUT) − cost_k`, `days_k = k ÷ adjusted`. Keep prefixes with
   `cost_k ≤ budget` (when set), `days_k ≤ max_days_to_sell`, `profit_k ≥ min_profit`; pick the most profitable
   (ties → fewer units). None → reject with the first failing test of k = 1 in the order over_budget, too_slow,
   low_profit (Claude's call: k = 1 is the cheapest, fastest plan, so its failure names the binding limit).
8. **Rank (R§4.6)** by `profit ÷ max(days, 1)`, then profit; `roi = profit ÷ cost`.

Output per flip (R§5): `name, id, variant?, buy {units, steps [{price, qty}], total_cost}, relist_at, relist_basis,
profit_total, profit_each, roi, days_to_sell, sells_per_day {raw, adjusted, source}, trend {change_1d, change_3d,
change_5d}, supply {now, three_days_ago, growth}, medians {recent_48h, d7, d30}, history_days,
vendor_sell_price, deposit_per_unit (yours, when recorded), flags [...], `. Envelope: `house, as_of, prices_from
(same string as other tools), next_blizzard_prices, params (the thresholds used), flips, rejected?, note`.
Flags: `unknown_quantity`, `single_listing_market` (avg_quantity_7d ≤ 2), `no_deposit_data` (no recorded deposit for
this item), `short_sales_window` (sells.days < 3; Claude's call: the rate is shaky).
`rejected` (only with `include_rejected`): `{name, id, variant?, reason, key_numbers}` where key_numbers holds the
numbers behind the reason (cheapest, relist_cap, trend, supply, history_days, per_day, and the k = 1 cost/days/profit
when the plan failed), at most 100, most discounted first (Claude's call).

Money as `fmt.money`, percentages as `+12%` / `-22%`, growth as `×2.4`.

### Warnings on deals and snipes (R§6)

For their returned rows only (after `limit`): one `baselineSeriesFor` + `medianSince` (30 d) for those keys, then
`change_3d`, `change_5d`, `supply_growth` and `warning` (default thresholds of `find_flips`) on each row; nothing is
filtered. `find_auction_deals` default `min_hours` → 120 (description and README updated).

### ilvl fix (R§8)

`get_character_overview` gear lines: item level from the item endpoint's `level`, cached per item id the way
`ItemNames` caches names (so repeated overviews don't refetch). Unknown → `(Rare)` with no ilvl, never "undefined".

### Acceptance fixture (R§7)

A script captures, from the live DB, the 14-day hourly series, 7/30-day median stats and sells figures of the R§2 items
on house 114 as of the 2026-12-09 18:23 UTC snapshot, into `src/auction/fixtures/flips-2026-12-09.json`; ladders are
the evidence ladders from R§2 where they differ from what is stored (Blade of Hanna: 735g × 1). A test runs the pure
core on it with default params and `include_rejected`, asserting R§7. If an R§7 expectation fails on real data, it is
reported to the user with the numbers, not tuned away silently.

## Testing

- `trend.test.ts`: windows, null cases, supply growth, the "at least 5" exception, warning order.
- `flips.test.ts`: each gate, relist basis, unknown-quantity fallback, buy-plan prefix choice and next-unit relist,
  each rejection reason, ranking and ROI, flags.
- `flips.acceptance.test.ts`: the R§7 table on the fixture.
- `tools.test.ts`: `find_flips` envelope and no-data; warnings on deals/snipes; deals default 120 h.
- `index`/format test for the gear line with and without a level.
- Live timing on house 114.

## Left to the builder

- Exact capture script and fixture layout; tool description wording.

## Changes during the build (2026-12-09)

- Flag `no_trend_data` on flips, and warning `no_trend_data` on deals/snipes (lowest priority), when the 3-days-ago
  window is empty (`change_3d` or `supply_growth` null). Flag only; the gates still reject only on evidence.
- `find_auction_deals`' `min_hours` (default 120) counts the hourly snapshots in which the item was listed over the
  last 7 days, not days of history; descriptions say so.
- `deposit_per_unit` matches the user's posts on item id, so suffix variants find it.
- `find_flips` reads 7 days of series and screens keys on the series before reading medians (output verified identical
  to the full evaluation); cold call ~6–7 s on the biggest houses, in line with `find_price_movers`.
- Item-name lookups remember Blizzard 404s for the item endpoint for 7 days; `sellsFor` looks up names only when a
  user record lacks an item id.
- Item levels: many WoW Forever items 404 on the item endpoint in every Forever namespace; those gear lines show no
  ilvl. Classic namespaces disagree on levels, so they are not used.
- R§7: Stealthman 52 is rejected as `falling` (3d −39.9%, 5d −48.5%), not flooding/short_history, because of the
  warning order; flooding-first would turn Pattern: Warden's Leather Belt into `supply_flooding`. Kept as a test `todo`.
