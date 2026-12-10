# Flip finder follow-ups: spikes, sale evidence, honest trends, competing listings

Date: 2026-12-10 · Status: draft · Source: the user's `flip-finder-followups.md` (sections referenced as F§n) ·
Builds on `2026-12-09-flip-finder-design.md` · Calls marked "Claude's call"

## Why

The first `find_flips` rejects falling and flooding items correctly, but the Horde run of Dec 9, 2026 (`as_of`
2026-12-09T23:53:39Z) showed false positives and false negatives:

- flips priced against a 7-day median that is a recent spike;
- single-listing markets priced against one listing that never sells;
- real snipes marked `falling` because the cheap listing being bought *is* the 24-hour median;
- days to sell that assume you get every sale while hundreds of units sit at your price;
- suffix gear shown as `bonus 13023`.

The user also cannot ask why a given item is not listed, and `include_rejected` output reached 74 KB.

## Goals

1. Reject spikes (F§1), demand sale evidence in thin markets (F§2), keep the buy target out of the trend (F§3), count
   competing listings in days to sell (F§4), flag unresolved suffixes (F§5), and add `items` and `compact` (F§6).
2. Every new threshold is a parameter.
3. The F§7 acceptance cases pass, with the two expectations changed by the user's decision below: against a fixture
   from house 114's newest snapshot, or as unit tests from the Dec 9 numbers where the market has moved (see Acceptance).

## Non-goals

- A 1-day drop rejection (F§3: `change_1d` stays information only).
- Telling cancels from sales (F§2: accepted as impossible).
- Back-filling sale prices for days before this ships: no stored data holds them (see Constraints).
- Any change to `find_price_movers`.

## Anti-goals

- A flip whose relist price no one has paid lately (a spike, or one reposted listing).
- A snipe rejected as `falling` because of its own cheap listing.
- Losing stored history: no `schema_version` bump (a bump drops every table in `OUR_TABLES`, the left-AH tables included).
- A noticeably slower `find_flips` (today ~6–7 s cold on the biggest house).

## Constraints and facts (checked 2026-12-10)

- Stored: the current ladder per key only (`ladder`), hourly low/median/quantity/listings for 14 days
  (`AH_HOURLY_DAYS`), daily rollups kept forever by default (`AH_DAILY_DAYS` 0). On house 114 daily data starts
  2026-11-14 (about 26 days) and hourly data 2026-11-25. Hourly rows hold one median per hour, not the listings, so
  a past hour's median cannot be recomputed without its cheap listing.
- `medians.d30` (30-day median) and `history_days` (distinct days in it) already reach `evaluateFlip` as `median30d` and
  `historyDays`.
- Left-AH tracking already exists (`leftAh.ts` `compareSnapshots`, saved by `store.saveLeftInterval`): each Blizzard
  snapshot is compared with the previous one by auction id. An auction that vanished is **early** when
  `BUCKET_MIN_S[bucket] > gap` (on hourly snapshots: `LONG` or `VERY_LONG`), else late. Counts are stored
  (`left_hourly`, `left_daily`) but not prices, and `left_prev` keeps only the last snapshot. So sale prices exist only
  from the first snapshot compared after this ships.
- The suffix catalog (`meta.suffix_names`, from the addon) has 44 entries; bonus 13023 and 12912 are not among them.
  `variantLabel` already falls back to `bonus N`.
- `resolveItems(deps, inputs, suffixes)` already turns names or ids (with an optional suffix) into item keys.
- Today's ladders, checked against the F§4 rule: Blackmaw Pouch has 117 competing units, so days to sell rise from 0.5
  to about 0.6 (the plan buys 658 of ~980 listed). Craftsman's Writ: Heavy Mithril Axe has 162 units at 50s, 1c above
  its relist price, so it goes to about 5.2 days and fails `too_slow`. None of the other "still a flip" items is a
  single-listing market.

## Decisions with the user

- **Competing units rule kept as written (F§4).** Craftsman's Writ drops out as `too_slow`; the Blackmaw Pouch test expects
  `competing_units` shown and `days_to_sell` ≈ 0.6 (not "much higher than 0.5", which no competing count can reach with
  its sales rate). Note for the record: the relist price is 1c under the next listing, so every competing unit is priced
  at or above yours; the rule models being undercut over time, not a queue.
- **Sale prices stored per day (approach A below).**
- **"Probably sold" uses the existing early rule**, stricter than F§2's "not SHORT": a `MEDIUM` auction (30 min–2 h left)
  that vanished within an hour may have expired. Sale prices and the existing `sells.per_day` then count the same
  auctions.
- **Compact also trims the rejected list (option B).** Rejected rows keep only their reason's numbers and default to 25
  rows (`rejected_limit`); see Smaller output.

## Approaches considered (for storing sale prices)

1. **A daily table of early-leaver prices (picked).** One row per key, UTC day and price, with units and auctions. The
   30-day sold median is a real median over every recorded sale; small; kept like other daily data.
2. One row per sold auction: same answers, many times the rows, nothing gained.
3. A stored daily sold median: cheapest, but 30 daily medians cannot be combined into a 30-day median, and a day with one
   sale weighs the same as a day with fifty.

## Design

### Parameters (`find_flips`)

| Param | Default | Meaning |
|---|---|---|
| `max_spike_ratio` | 1.5 | reject `spike` when relist_cap > ratio × median_30d |
| `spike_baseline_days` | 14 | history days needed for the spike check (F§1's 14) |
| `min_sold_count` | 2 | probably-sold auctions in 30 days a single-listing market needs |
| `competing_band` | 0.10 | competing units are those priced in [relist_at, relist_at × (1 + band)] |
| `items` | none | names or ids (optionally with suffix): evaluate only these, every check reported |
| `compact` | true | shortened buy plans, no per-item sells note, trimmed rejected rows |
| `rejected_limit` | 25 compact, 100 full | most rejected rows returned with `include_rejected` (at most 100) |

All existing parameters and defaults are unchanged.

### Sale prices (F§2)

- `compareSnapshots` also returns, per key, the early leavers' unit prices: `soldPrices: Map<price, {qty, auctions}>`.
  Late leavers, partial commodity buys and auctions with an unknown bucket are not sales here (Claude's call: F§2 speaks
  of auctions that disappear; single-listing markets are gear, where partial buys do not occur).
- New table, created on every open beside the other left-AH tables and listed in `OUR_TABLES`:
  `left_sold_daily(key_id, day, price, qty, auctions, PRIMARY KEY (key_id, day, price))`. `saveLeftInterval` adds the
  interval's sold prices to it (upsert, summing). Pruned with `left_daily` (same `dailyDays`). A re-rolled day must not
  double-count: sold rows are written once per interval in the same transaction as `left_hourly`, never from a re-roll.
- `store.soldSince(house, keys, fromDay)` → per key `{ median, count }`: the lower quantity-weighted median unit price
  (the rule `summarize()` uses) and the number of auctions.
- `find_flips` reads it for the keys it evaluates (one query), over the last 30 UTC days.

### Relist cap, spike and sale evidence (F§1, F§2)

In `evaluateFlip`, in this order, after the existing cap (lower of `recent_48h` and `median_7d`):

1. **Single-listing market** is decided before the plan (today it is only a flag set after it): 7-day mean quantity
   ≤ 2, as now. When set and `sold_count_30d ≥ min_sold_count`: `cap = min(cap, sold_median_30d)`, and `relist_basis`
   becomes `sold_30d` when the sold median is the lowest.
2. **Spike**, on the cap as it now stands: when `historyDays ≥ spike_baseline_days` and `median30d > 0`,
   `spike_ratio = cap ÷ median30d`; reject `spike` when it is above `max_spike_ratio`. Otherwise `spike_ratio` is null
   and the flip gets the flag `no_30d_baseline`.
3. **Sale evidence:** a single-listing market with `sold_count_30d < min_sold_count` is rejected `no_sale_evidence`.
4. Then the existing gates, with the trend from the next section.

Claude's call (builder check): spike comes before sale evidence. Battlefell Sabre (7-day mean 1.23 listed) and Potent
Gloves (1.94) are single-listing markets, and the user expects them rejected `spike`: a spike is a positive finding,
"no sale evidence" only an absence. When evidence exists, the spike is judged on the sold-adjusted cap.

Rejection order (first failure wins): `short_history`, `falling`, `supply_flooding`, `spike`, `no_sale_evidence`,
`no_discount`, `no_sales_data`, `over_budget`, `too_slow`, `low_profit`. Every flip and rejection carries `spike_ratio`,
`sold_median_30d` and `sold_count_30d` (information only outside single-listing markets).

### Trend without the buy target (F§3)

- `trendStats` gains an optional current ladder and an exclusion cutoff. When the current ladder has units priced below
  the cutoff, "now" is the lower quantity-weighted median of the ladder's remaining units (unknown-quantity steps count
  1), instead of the 24-hour window median. When nothing remains, "now" is the 24-hour window ending 24 h before the
  anchor, `change_1d` is null (it would compare that window with itself), and the result says
  `trendFromPreviousWindow`. When nothing is below the cutoff, the trend is exactly today's (so unaffected items keep
  today's numbers). Claude's call: the stored hourly medians cannot be recomputed without the cheap listing, so the
  current ladder is the only honest "now".
- Supply figures (`supply_growth`, quantities) are unchanged.
- Cutoffs: `find_flips` — `relist_cap × (1 − min_discount)` with the final cap (after the sold median), inclusive (see below).
  `find_auction_deals` — the deal's qualifying steps (at or below `median_7d × (1 − threshold)`). `find_auction_snipes` —
  the snipe's cheap steps (at or below the dearest cheap step).
- The `falling` gate and the `warning` column use this trend. `find_flips` adds the flag `trend_from_previous_window`;
  deals and snipes rows add `trend_from_previous_window: true` only when it applies (Claude's call: those rows have no
  flags list).
- `find_flips`' cutoff is inclusive (units at or below `relist_cap × (1 − min_discount)` are left out), so it is exactly
  the complement of the no-discount gate: a key that passes `no_discount` always has units left out.
- `screenedOut` (the speed screen) must never drop a key `evaluateFlip` would pass, and must not read sale data (speed).
  Claude's call (builder check), with the argument: the screen's cap is never below `evaluateFlip`'s (it lacks only the
  sold median, which can only lower the cap), so its cutoff is never below `evaluateFlip`'s. With a lower cutoff,
  `evaluateFlip` keeps every unit the screen keeps plus some cheaper ones, so its ladder "now" is at or below the
  screen's, and its price change is at or below the screen's. So the screen may reject `falling` from its own ex-cheap
  trend when units remain above its cutoff; when none remain (the screen would fall back to the previous window), it
  must not reject `falling`. Keys with no unit at or below its cutoff are rejected `no_discount` by its existing test.
  The property test that screen and evaluation agree is extended to ladders with cheap units and to single-listing keys
  with sale data.

### Competing listings (F§4)

- For a plan of k units relisted at r: `competing_units` = units left in the ladder after the k bought ones, priced in
  [r, r × (1 + competing_band)]. `days_to_sell = (k + competing_units) ÷ adjusted sales per day`.
- k + competing_units never falls as k grows (every unit left is priced above r, and r only rises), so the plan search
  can still stop at the first k past `max_days_to_sell`. A test pins this.
- Commodity ladders run to thousands of units: compute it in one pass (prefix sums over runs and a pointer for the band's
  top), not by rescanning per k.
- Output: `competing_units` on every flip; the k = 1 numbers on a `too_slow` rejection include it.

### Unknown suffixes (F§5)

A flip whose key has a bonus set not in the suffix catalog gets the flag `unknown_variant`; its `variant` stays
`bonus N`. Deals and snipes are unchanged (they already show `bonus N`).

### Checking specific items (F§6)

- With `items`, `find_flips` resolves them with `resolveItems`, evaluates every key of each (every variant, or the named
  suffix), skips the candidate pass, the speed screen and `limit`, and returns `items: [...]`, one entry per key, in
  place of `flips` and `rejected`.
- Each entry has the item's name, id and variant, `result: "flip" | <reject reason>`, the flip (when it is one), and
  `checks`: every gate in the rejection order with `pass`, the value and the limit. Plan checks use the best plan when
  one exists, else the 1-unit plan. A gate that cannot be computed (for example no cap) reports `pass: false` with a
  null value.
- `evaluateFlip` and the checks come from one function, so the first failing check is always the rejection reason.
- An item with no current listing reports `result: "not_listed"`; an unknown name reports it unresolved.

### Smaller output (F§6)

With `compact` (default): each buy plan shows its first 5 steps and, when there are more, one summary step
`"+N more steps, X units, up to <price>"`; no per-item `sells.note` (the top-level `note` already explains it).
Rejected rows (decided with the user, option B: the doc's two cuts alone took a measured 75 KB response only to
about 62 KB, since rejected rows were 37 KB of it): in compact mode each keeps the item head, `reason`, `discount`
and only the numbers its reason was decided on, and the list holds `rejected_limit` rows (default 25), most
discounted first as now. Target: about 30 KB for the same call.

| Reason | Numbers kept |
|---|---|
| `short_history` | history days, the minimum |
| `falling` | the price changes the gate read, the limit |
| `supply_flooding` | supply growth, quantity now, the limit |
| `spike` | `spike_ratio`, relist cap, 30-day median |
| `no_sale_evidence` | `sold_count_30d`, the minimum |
| `no_discount` | cheapest price, relist cap |
| `no_sales_data` | (none beyond the discount) |
| `over_budget` / `too_slow` / `low_profit` | the 1-unit plan's cost, days to sell (with `competing_units`) or profit, and the limit it missed |

`compact: false` gives the full output: full buy plans, sells notes, every rejected number (today's `key_numbers`
plus the new fields), and 100 rejected rows by default.

### Tool descriptions and README

`find_flips`' description gains the new reasons, flags, fields and parameters; deals and snipes mention
`trend_from_previous_window`. README rows updated.

## Acceptance (F§7)

The store keeps only the current ladder, so the 23:53:39Z ladders are gone (the 11:29 snapshot of Dec 10 has replaced
them; Battlefell Sabre is no longer listed). Claude's call (builder check): a new fixture from house 114's newest
snapshot when the build starts, captured with the existing script beside the Dec 9 one; sale prices are empty in it.
Each row below is checked against that fixture. A row whose market no longer shows the situation (the item is gone,
or its cheap listing sold) becomes a unit test built from the Dec 9 numbers in F§1–F§4 (for example Battlefell: relist
cap 52.19g, 30-day median 10.04g, single-listing), and the builder records which rows moved.

| Item | Expected |
|---|---|
| Battlefell Sabre of the Boar, Sacrificial Kris of Agility, Recipe: Transmute Earth to Life, Potent Gloves of the Tiger | rejected `spike` |
| Rageclaw Bracers of Arcane Wrath | rejected `no_sale_evidence` |
| Ornate Circlet of the Boar, Bonecaster's Crown of the Elder | not rejected `falling` |
| Blackmaw Pouch | a flip with `competing_units` shown and `days_to_sell` ≈ 0.6 (changed with the user) |
| Craftsman's Writ: Heavy Mithril Axe | rejected `too_slow` (changed with the user) |
| Unearthed Bands, Blesswind Hammer | flag `unknown_variant` (or a suffix name, if the catalog learns them) |
| Belt of the Ordained, Runed Stygian Belt, Cat Carrier (Orange Tabby), Gaea's Handwraps of Frozen Wrath | still flips |

The Dec 9 (13:23) acceptance tests keep running under the new rules; where a new rule legitimately changes one of their
results (for example a single-listing item now lacking sale evidence), the builder updates that row and records why.

## Left to the builder

Function and type names, file layout, how the check list is shaped internally, test structure, how the capture script
adds sale prices (empty) and the snipes/deals items, and the exact compact summary wording.
