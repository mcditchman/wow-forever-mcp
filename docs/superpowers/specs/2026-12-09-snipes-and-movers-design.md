# Snipes and price movers: two new auction tools

Date: 2026-12-09 · Status: approved (calls marked "Claude's call")

## Why

The user flips on the AH (buys cheap, relists). They want two things the server can't answer today:
- **Snipes:** an item listed well below the *next-cheapest listing* of the same item, so it can be bought and relisted at
  that next price. `find_auction_deals` compares against the 7-day median instead, which misses snipes on items whose
  median is stale and flags items whose whole market dropped.
- **Movers:** items whose price has fallen or risen sharply over 8 hours, 1 day, 3 days or 5 days, and especially moves
  that are *outside the item's normal trading*, not just large.

## Goals

1. `find_auction_snipes`: listings priced at least a given percentage under the next price up, with profit after the
   5% AH cut if relisted just under that next price, and how fast the item sells.
2. `find_price_movers`: items whose median moved over 8h / 1d / 3d / 5d, ranked by how unusual the move is for that
   item, both directions.

## Non-goals

- No change to `find_auction_deals`, its parameters or output.
- No new data collection: both tools read what the store already has (current ladders, 14 days of hourly rows).
- No alerts or polling; these are on-demand queries.

## Anti-goals

- A "snipe" whose next price is itself inflated (above the item's usual price) is not a snipe. It must not top the list.
- A thinly traded item (a handful of units) must not dominate the movers list just because one listing moved.
- Neither tool may be slow enough to stall the MCP call on the largest house (target: under ~2 s).

## Approaches considered

1. **Two new tools (picked by the user).** Each has its own clear parameters; Claude picks the right one.
2. A snipe mode on `find_auction_deals` plus a movers tool: one fewer tool, but mode-only parameters on one tool.
3. One market-scan tool returning both: one call, but big output and filtering one half re-runs both.

## Design

### `find_auction_snipes` (`src/auction/snipes.ts`, pure; wired in `tools.ts`)

Params: `threshold` (min gap vs the next price, default 0.30), `max_price_copper`, `min_profit_copper` (per unit,
default 0), `limit` (default 20), house shape (`house`, `name`, `surname`).

Per item key, from `store.allLadders(house, overlay)` (the same ladders as `find_auction_deals`):
- **Cheap group.** Walk up from the cheapest step. The cheap group is the bottom steps up to the first gap where the
  next step's price is ≥ this step's price ÷ (1 − threshold). It may hold at most **3 steps** (Claude's call: catches
  "two or three cheap listings, then the wall", not a whole market split in two). No such gap within 3 steps → not a snipe.
  Steps with unknown quantity (cheapest-price capture overlay) can be in the group; their quantity shows as "unknown".
- **Next price** = the first step above the gap. The gap is measured from the dearest step in the group.
- **Profit each** (per cheap step) = next price × 0.95 − step price; group profit = sum over known quantities.
- **Inflation guard.** When the item has ≥ `DEAL_MIN_HOURS` of history, the relist price (`relist_at`) is the next price
  capped at the 7-day median, and the gap and profit are measured to it (changed after the live check: whole markets
  under one overpriced listing topped the list). Without enough history it relists at the next price, marked
  `history: "short"`.
- Filters: `max_price_copper` (cheapest step), `min_profit_copper` (best step's profit each).
- **Rank** by group profit (known quantities; unknown counts as 1), then gap.

Output (same envelope as `find_auction_deals`): `house`, `as_of`, `prices_from`, `next_blizzard_prices`, `threshold`,
and per snipe: `name`, `id`, `variant` (suffix gear), `price` (cheapest), `cheap_steps` (`[{price, quantity}]`),
`next_price`, `gap` (`-45%`), `profit_each` (at the cheapest step), `group_profit`, `median_7d` (or null), `sells`.
Note when data is from a Blizzard snapshot: snipes may already be gone (data age is in `prices_from`).

### `find_price_movers` (`src/auction/movers.ts`, pure; store query in `store.ts`; wired in `tools.ts`)

Params: `window` (`"8h" | "1d" | "3d" | "5d" | "all"`, default `"all"`), `direction` (`"up" | "down" | "both"`,
default `"both"`), `min_change` (default 0.20), `min_quantity` (average units listed over the window, default 10 —
Claude's call), `max_price_copper`, `unusual_only` (default false), `limit` (default 20), house shape.

Data: a new store method returning each key's baseline series (one observation per hour, Blizzard else the hour's newest
game scan, as `allMediansSince` already defines it) for the last 14 days: `at`, `low`, `median`, `quantity`. One grouped
query per source, like `allMediansSince`; filter cheap keys out early in SQL where it helps the 2 s target.

Per key and window W:
- **Now** = median of the observations in the last 3 hours. **Then** = median of the observations within ±1.5 h of
  now − W. Either missing → no row for that window.
- **Change** = now ÷ then − 1. Skip below `min_change` (in the asked direction) and when average quantity over the window
  is below `min_quantity`.
- **Normal swing.** From the key's own 14-day series, take every pair of observations W apart (± 1 h); the typical move is
  the 90th percentile of the absolute log-changes of those pairs, floored at 5% (changed after the live check: the
  median is 0 for most items, whose median price holds for hours, which made every score a raw % move). `unusual` = |log(now/then)| ÷ typical move.
  Fewer than 24 pairs → `unusual: null` ("not enough history"). An item flagged **unusual** has a score ≥ 3
  (Claude's call; tunable later).
- **Rank** by `unusual` (nulls last), then |change|. With `window: "all"`, each item appears once, under the window
  where it scores highest, with the other windows' changes alongside.

Output: `house`, `as_of`, `prices_from`, `windows`, and per mover: `name`, `id`, `variant`, `window`, `then`, `now`
(medians), `change` (`+38%`), `unusual` (e.g. 4.2, or null), `typical_move` (`±6%`), `low_now`, `quantity_then`,
`quantity_now` (a supply flood or sell-out explains many moves), `other_windows` (`{ "8h": "+5%", ... }` when `all`),
`sells`. Notes: data older than the window is unavailable (hourly data kept `AH_HOURLY_DAYS`, default 14).

### Shared

- Both register next to `find_auction_deals` in `registerAuctionTools`, run the in-game scan import first like the other
  auction tools, and use `sellsFor`, `pricesFrom`, `variantLabel`, `fmt.money`.
- README tool list gains both.

## Testing

- `snipes.test.ts`: gap found / not found, 3-step cap, unknown-quantity steps, inflation guard, profit after cut, ranking.
- `movers.test.ts`: change per window, missing then/now, min_quantity, direction, unusual score vs a noisy and a flat
  series, too few pairs → null, `all` picks the best window.
- `store.test.ts`: the new series query merges Blizzard and game rows one per hour, like `allMediansSince`.
- `tools.test.ts`: both tools' envelopes, no-data and house errors.
- Live check against the real `.cache/auction.db`: both run under ~2 s on the biggest house.

## Left to the builder

- Exact SQL for the series query and whether a quantity prefilter in SQL is needed for speed.
- Tool description wording.
