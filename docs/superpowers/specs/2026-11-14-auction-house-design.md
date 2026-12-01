# Auction house data for wow-forever-mcp — design

Date: 2026-11-14

## Intent

Make WoW Forever auction house data available through the MCP server so that, in chat, Claude can answer auction questions and build reports from price history. The two uses are **making gold** (deals, crafting profit) and **leveling professions cheaply**.

Driving example: *"I'm leveling Blacksmithing. Based on the recipes I have, which has the cheapest mats on the AH?"*

The project will be published on GitHub for other players to download, so nothing may depend on the author's machine.

## Goals

- Current prices for any item, from the right auction house, in chat.
- Price history that builds up over time, and reports on it (trends, "is this a normal price?").
- Deal-finding: listings well below an item's usual price (for buying cheap and for flipping).
- Profession leveling: rank the character's **known** recipes by cost per expected skill point, using live material prices.
- Crafting profit: recipes whose product sells for more than its materials cost.
- Works for any downloader with their own Blizzard API client and nothing else to set up.

## Non-goals

- No separate UI, website or dashboard. Everything is used through chat.
- No backfilling history from before collection started. Blizzard has no history endpoint (see Findings).
- No recommending recipes the character doesn't know, except when explicitly asked ("what should I learn?").
- No posting, bidding or buying. The tools are read-only.

## Anti-goals (would make it a failure even if it works)

- A raw 10 MB snapshot (or anything close) reaching Claude's context. Tools return summaries.
- Requiring a scheduled task or cron job before anything works.
- Native dependencies that fail to install on someone else's machine.
- Hammering ZugZugDB or redistributing Blizzard or ZugZugDB data. ZugZugDB terms (effective 8 Oct 2026) forbid "scraping the database, walking the id space, ignoring robots.txt, or anything that overloads the server" and say bulk copying is not free to use. robots.txt sets Crawl-delay 2 and allows record pages. The terms say nothing about how long fetched pages may be cached.

## Constraints

- Node ≥ 22.13 (for built-in `node:sqlite` without a flag). The author has Node 24.
- Only data that is on the API or a ZugZugDB record page. ZugZugDB `/api/` and `/search` stay off-limits.
- Existing patterns: the `tool()` helper and `fmt` in `src/index.ts`, `BlizzardClient` in `src/blizzard.ts`, `FanDb` in `src/fandb.ts`, and the `.cache/` dir (gitignored).

## Findings (probed live, 2026-11-14)

- **Index:** `/data/wow/ruleset/{rulesetId}/auctions/index` (namespace `dynamic-forever-{region}`) lists 15 houses: ids 110–121 and 123–125, named Alliance / Horde / Blackwater (neutral). All four rulesets (1 PvP, 2 Normal, 3 Roleplay, 15 Roleplay PvP) return the same list, and `/ruleset/1/auctions/119` and `/ruleset/2/auctions/119` return identical listings. The ruleset in the path seems to be ignored.
- **Houses are separate markets.** For example, 110 and 111 (both Alliance) have different listings. They look like five sets of {Alliance, Horde, Blackwater}: (110, 113, 116), (111, 114, 117), (112, 115, 118, all empty), (119, 120, 121), (123, 124, 125). **Which set a character trades on is unknown.** One guess is a set per ruleset (two large sets for Normal/PvP and two small ones for the RP rulesets), but it is unconfirmed.
  - **Update 2026-11-15:** Normal = (111, 114, 117), confirmed. A Heavy Sharpening Stone posted on Normal Horde for 7g 77s 77c showed up only in house 114's commodities. The earlier auto-pick (set 1, by listing count) had been collecting a different ruleset's market. `auto` now uses the default character's ruleset when its set is confirmed (`CONFIRMED_SETS` in `src/auction/houses.ts`); otherwise it guesses as before, but never picks a set confirmed for another ruleset. A community write-up of the API reached the same findings (the ruleset in the URL is ignored, and the same 15 houses appear under every ruleset) and also had no mapping.
- **Two endpoints per house, and both are needed:**
  - `/data/wow/ruleset/{r}/auctions/{houseId}` covers gear and other unique items: `{id, item:{id, context?, modifiers?, bonus_lists?}, buyout?, bid?, quantity, time_left}`. Up to about 100k listings and 10.6 MB. Some listings carry `bonus_lists` (random suffixes) and `modifiers`. A probe of the Horde AH (house 113, 103,736 listings) showed `modifiers` has only type 28 (31 distinct values), and prices do not depend on it (item 1789 medians 149/149/150 across values; item 2216 is 300 for every value). Random-suffix variants are carried by `bonus_lists` instead: 30,118 listings have them, 1,380 of 1,469 such items have more than one distinct list, and e.g. item 2077's median ranges from 5,048 to 20,200 across lists.
  - `/data/wow/ruleset/{r}/auctions/{houseId}/commodities` covers stackables: `{id, item:{id}, quantity, unit_price, time_left}`. About 75k listings, 6 MB, ~1,200 distinct items. **All crafting materials are here only.** Copper/bronze/iron bars, ores, Rough Stone and Linen Cloth had 0 listings in the main endpoint.
- Prices are in copper. There are no seller names. A few listings have `bid`, and a handful have no `buyout`.
- **Updates:** `Last-Modified` changes on what looks like an hourly cadence (seen at 12:17 and 17:17 GMT). `If-Modified-Since` returns **304 with an empty body**, so polling is cheap.
- **No history endpoint.** History only exists from when a collector starts saving snapshots.
- **Professions:** `/profile/.../professions` gives skill (e.g. Blacksmithing 135/150) and known recipes (the API returns ids; `fmt.professions` currently keeps only names). `/data/wow/recipe/{id}` gives reagents.
- **Skill-up levels:** the Blizzard API doesn't have them. ZugZugDB spell pages do, with Forever-specific values. For example, spell 3337 Heavy Grinding Stone shows "skill levels 100 / 112 / 125 (Era: 125 / 137 / 150)", i.e. yellow / green / gray. Orange is below yellow, and the learn level is not shown on that line.
- The README notes that many item ids 404 on the Blizzard item endpoint, so item names may need a ZugZugDB fallback.

## Approaches considered

1. **Collect while the MCP server runs, plus an optional always-on collector. CHOSEN.** The server polls in the background while Claude is open, and the same code runs standalone (`npm run collect`, `--watch`) for anyone who schedules it. There's nothing to set up, and history has gaps while Claude is closed.
2. **Current snapshot only, no history.** Simplest, but it can't do "is this normal?" or historical reports. Rejected.
3. **Standalone scheduled collector only.** Complete history, but every downloader must set up a scheduled task before anything works. Rejected as too much friction for a GitHub project.
4. **Shared hosted collector everyone downloads from.** Full history from day one, but someone has to run it, and it redistributes Blizzard data publicly. Rejected.

## Design

### Collector (`src/auction/collector.ts`)

- One module used by both the server (background timer) and a CLI entry (`scripts/collect` or `dist/collect.js`; `npm run collect`, `npm run collect -- --watch`).
- Polls each configured house's **main and commodities** endpoints every ~15 minutes with `If-Modified-Since`. On 304 it does nothing. On 200 it summarizes the snapshot and writes it.
- A snapshot is identified by `(house, endpoint, last_modified)` and written with insert-or-ignore, so several collectors (multiple Claude sessions plus a cron job) never double-write. Use SQLite WAL mode and a busy timeout.
- In the server it runs right after startup, then on the timer. It must never block or crash tool calls: failures are logged to stderr and retried next tick. It runs in a `worker_threads` Worker with its own DB connection (fetch, JSON.parse, summarize, save, rollup); a crashed worker is replaced on the next tick. The CLI collects in-process.
- Raw snapshots are not stored. Only the latest raw snapshot per house is kept in memory (or a temp file) for deal-finding on individual listings.

### Storage (`node:sqlite`, file in `.cache/` by default, path configurable)

- **Hourly summary rows**, one per item per house per snapshot: lowest unit price, median, total quantity, listing count (a ~10th percentile was planned, but nothing read it, so it was dropped before release). Price is per unit (`unit_price` for commodities, `buyout / quantity` for main listings). Listings with no buyout are ignored for price.
- **Variants:** main-endpoint items with `bonus_lists` (random suffixes) are summarized separately by a variant key `<id>:<sorted bonus_lists joined by ".">` (e.g. `2077:12701.12742`), because "of the Bear" and "of the Monkey" prices differ. Modifier type 28 does not affect price, so `modifiers` are ignored for the key.
- **Daily rollups** (lowest, median, average of hourly medians, max quantity) are computed when a day closes.
- **Retention (default):** hourly rows for 14 days, daily rollups kept indefinitely. Both are configurable (`AH_HOURLY_DAYS`, `AH_DAILY_DAYS`, 0 = forever). Hourly data serves "right now vs. normal" and time-of-day patterns; long trends only need daily.
- **Schema (v2, final review):** `keys(id, house, item_key, item_id, ep)` (unique per house and key, indexed on `(house, item_id)`); `hourly(key_id, at_s, low, median, quantity, listings)` and `daily(key_id, day, low, median, avg_median, max_quantity)`, both `WITHOUT ROWID` and clustered by key then time, with times in seconds and UTC day numbers; `snapshots(house, endpoint, last_modified, listings)` stores each snapshot's listing total, so house selection never reads `hourly`; `meta(k, v)` holds `schema_version`, the rollup and prune watermarks and the `auto` choice. There is no time index: the rollup reads one closed day per house through the key index, and pruning deletes each key's old range. `auto_vacuum=INCREMENTAL` plus `incremental_vacuum` after a prune return freed pages to the disk. An older-schema DB is dropped and recreated (no users to migrate before the first release).
- **Measured size (2026-11-14, schema v2):** houses 110, 113 and 116 have **17,059, 20,364 and 3,436** hourly rows per snapshot (40,859 in all). On a 96-hour synthetic history built from those real rows (3.9 M rows), `dbstat` gives **~23.7 bytes per hourly row** (24.3 including the `keys` table), down from ~65 with the v1 layout and its `hourly_at` index. Daily rows are ~23 bytes. A 40-day simulation with 14-day retention stayed at 24 bytes per row, and lowering the retention returned most of the space to the disk at once.
  - So `auto` (3 houses) is ≈ **1 MB per snapshot, ≈ 23 MB/day** hourly, ≈ **0.33 GB at 14 days**, holding steady after that (7 days ≈ 0.16 GB). This is an upper bound that assumes a changed snapshot every hour. Plus ~3 MB of ladder and ~2.5 MB of keys.
  - Daily rollups (~41k rows/day) add ≈ **1 MB/day, ~0.35 GB/year**, growing while `AH_DAILY_DAYS=0`.
  - `all` stores ≈ 2.5× the rows of `auto` (102,961 rows per snapshot over the 12 non-empty houses).
  - Skipping unchanged hourly rows was considered and not done.

### House selection

- **Collect all three factions** (Alliance, Horde, Blackwater) so history exists for alts on another faction (user's request). Which house answers a question is chosen at query time, not collection time.
- Config `AH_HOUSES`:
  - `auto` (default): all three houses of one market set, picked once for the default character's faction and kept. The first run downloads every house once; then the set whose house for that faction has the most listings is chosen and stored in `meta`. It is re-evaluated only when the default character's faction changes (or the DB is reset), so near-equal sets can't flap.
  - `all`: every non-empty house in every set, for people with characters across rulesets/sets. It's opt-in because it stores and downloads ≈ 2.5× as much.
  - Or a comma-separated list of house ids.
- Because the character→set mapping is unknown (see Findings), `auto` needs a rule the builder confirms (see Left to the builder). Until then, `auto` says which set it picked and why in `get_auction_houses` output.
- **Query-time choice:** every tool takes optional `house` (id or "alliance" / "horde" / "blackwater") and optional `name` / `surname`. With neither, tools use the default character's faction house. With a character, they use that character's faction house. Output always names the house used, so Claude can tell the user and switch when asked ("what about on my Horde alt?").
- **Cost of `auto` (rough):** Alliance ~9 + 6 MB, Horde ~10.5 + 6.5 MB, Blackwater ~1 MB per changed hour, so ~33 MB/hour or ~0.8 GB/day of downloads. Unchanged checks are free. The first run downloads every house once (83 MB of JSON measured on 2026-11-14 for all 15 houses, less on the wire with compression). Storage figures are under Storage above. The README states this, and how to narrow `AH_HOUSES`.

### MCP tools (all summaries; none return raw listings in bulk)

| Tool | Returns |
|---|---|
| `get_auction_houses` | Houses with listing counts, which ones are being collected, last snapshot time, history depth, DB size. Doubles as collector status. |
| `get_item_prices` | For one or more items (id or name): current lowest / median / quantity, plus 7- and 30-day medians and where today sits ("23% below 7-day median"). |
| `get_price_history` | One item: series at hourly or daily granularity over a range, plus simple stats (min, max, trend). |
| `find_auction_deals` | Current listings priced well below an item's usual price. Params: house, threshold (default 30% below the 7-day median), max price, min history (default 3 days, with a clear "not enough history yet" message), optional flip mode that subtracts the AH cut (assumed 5%; confirm for Forever). Blizzard gives **no sales data**, so flip mode judges resale risk from supply (quantity and listings at or below the resale price) and price stability (spread of the 7-day hourly medians), and says plainly that sales volume is unknown. No sold-vs-cancelled inference. *(Claude's call.)* |
| `plan_profession_leveling` | Profession, character, optional target skill (default: the current max, e.g. 150). Returns a **full route**: steps like "135→142: craft ~8 Patterned Bronze Bracers", a combined shopping list (item, quantity, cost at current listings), total cost, and a skill-by-skill note when the route hits the trainer cap. Also shows a ranking at the current skill, shortfalls (not enough listed to finish) and buy-bars-vs-smelt-ore when the character has Mining. |
| `find_crafting_profit` | For a profession's known recipes: material cost vs. product price (current and 7-day), with profit after AH cut. |

### Profession leveling logic

- Known recipes come from the professions endpoint. Keep recipe ids (extend `fmt.professions` or read raw). Reagents come from `/data/wow/recipe/{id}`.
- Skill-up levels come from the ZugZugDB spell page for the recipe's spell (yellow/green/gray, Forever values when marked changed). Recipe id → spell id mapping is for the builder (search_spells by name, or ids in the recipe data).
- Skill-up chance: orange (below yellow) = 1, gray = 0, and in between the classic formula `(gray - skill) / (gray - yellow)`. Cost per point = material cost / chance.
- **Route (user's choice: full route, not ranking only).** Step through skill levels from current to target. At each level, pick the known recipe with the lowest expected cost for the next point at that level, at **marginal** prices. Expected crafts for a point = 1 / chance. A recipe's color changes as skill rises, so the pick can change level by level. Group consecutive levels using the same recipe into one step ("135→142: craft ~8 X"). Greedy level-by-level is acceptable. An optimal solver is not required.
- **Marginal pricing:** buying consumes the cheapest listings first. The route draws down a per-item price ladder (quantity available at each unit price, from the latest snapshot), so the 20th bar costs what the 20th-cheapest bar costs. Materials bought for earlier steps are no longer available to later ones. If a ladder runs out, the route stops there and reports the shortfall.
- **Price ladders:** besides the summary rows, store the **latest** snapshot's per-item ladder (unit price → total quantity, both endpoints) in SQLite, replaced each new snapshot. Then the route works right after a restart, without the raw snapshot in memory. Only the latest ladder is kept; history stays summary-only.
- **Trainer cap:** the route stops at the profession's current max skill (from the professions endpoint) and says so ("train Artisan at 150 to continue"). Targets above the cap are clipped with a note.
- Crafted items are not assumed to be resold. The route may show each product's current AH price as an FYI ("you could sell back ~3g of these").
- Material cost is the cheapest way to get each reagent: buy it, or (if the character has the profession that makes it, e.g. Mining smelting) buy its inputs. One level deep is enough.
- Reagents not on the AH (vendor items like flux) use the vendor price if known, otherwise they're flagged "not on AH".
- Skill data is static, so cache the parsed skill levels for 30 days (separate from the 24 h page cache, which is the project's own choice, not a site rule). A longer cache means fewer requests to ZugZugDB. *(Claude's call.)*
- Fetch skill pages **only when the user asks about that profession**: no background warming, no fetching for professions not asked about, and never sequential ids. Fetches stay serialized at the existing 2.1 s spacing. First use on a 42-recipe profession is ~90 s, so the tool reports progress / says "first run fetches recipe data, ~90 s". Later calls hit the cache. *(Claude's call.)*

### Setup, configuration, stopping and uninstalling

- **Configuration lives in `.env`**, the same file as the Blizzard keys. `.env.example` lists every `AH_*` setting with its default and a one-line comment. Changes take effect when the MCP server restarts (restart Claude, or reconnect the server in Claude Code). Chat can't change settings, because the tools stay read-only.
- **`AH_COLLECT=on|off`** (default `on`): `off` stops the in-server collector, while the tools keep answering from the history already saved.
- **Always-on helper:** (Superseded on Windows by the tray app; see `2026-11-14-tray-companion-design.md`.) `npm run schedule` registers a every-15-minutes `collect` job for the current OS: Windows `schtasks` under the name `wow-forever-collect`, macOS a launchd agent `com.wow-forever-mcp.collect` in `~/Library/LaunchAgents`, Linux a crontab line tagged `# wow-forever-collect`. `npm run unschedule` removes exactly that job. Both print what they did. They are never run automatically. Scheduled runs pass `--scheduled`; each one checks the DB's record of the last auction tool use and, after 14 days without one (counted from the scheduling if later), marks the job off and removes it. `get_auction_houses` reports the job's state, last run and switch-off date. The Windows task carries a description; the plist and crontab line carry a comment.
- **All data stays in the project folder** (`.cache/`: `auction.db`, recipe cache, ZugZugDB page cache, quest index) unless `AH_DB_PATH` points elsewhere. `npm run reset-data` deletes `auction.db` (and its `-wal` / `-shm` files) after printing the path and size; `--all` also clears the rest of `.cache/`.
- **README "Stop or uninstall" section:**
  1. **Pause:** set `AH_COLLECT=off` and run `npm run unschedule` if you scheduled it.
  2. **Delete history only:** `npm run reset-data`.
  3. **Remove completely:**
     - Run `npm run unschedule` (if scheduled).
     - Unregister the server: `claude mcp remove wow-forever` (add `--scope user` if added that way), or delete the `wow-forever` entry from `claude_desktop_config.json` and restart.
     - Delete the project folder, plus the `AH_DB_PATH` file if it was moved.
     - Optionally delete the Blizzard API client at develop.battle.net.
  - Nothing else is installed: no global packages, services or registry entries beyond the optional schedule.

### Packaging for GitHub (in scope because the user wants to publish)

- No absolute paths: the DB path defaults to the project's `.cache/` and can be overridden with an env var.
- New env vars documented in `.env.example` and the README.
- README: what the collector does, the bandwidth note (one large house is ~15 MB per changed hour; 304s are free), and how to run it always-on on Windows (Task Scheduler), macOS (launchd) and Linux (cron/systemd).

## Decided by the user

- Everything is used through chat via MCP tools, for gold-making and profession leveling.
- Approach 1 (collect while running + optional always-on collector).
- The skill-leveling playback was approved: known recipes only by default, faction house by default, consider smelting since the character has Mining.
- It must work for other people who download it from GitHub.
- The leveling tool plans a full route to a target skill with a shopping list and total cost, not only a ranking.
- Collect Alliance, Horde and Blackwater, so alts on another faction have history. Claude picks the house per question from the character.

## Calls made by Claude (user may override)

- Retention: 14 days hourly, daily forever (proposed in chat, not objected to).
- "All three factions" means the three houses of the character's set by default; every set is opt-in via `AH_HOUSES=all`.
- Settings stay in `.env` (no settings tool). Added `AH_COLLECT`, and the `npm run schedule` / `unschedule` / `reset-data` helpers, so setup and cleanup are symmetric.
- Route uses greedy level-by-level choice with marginal prices; only the latest price ladder is stored.
- ZugZugDB skill data cached 30 days, fetched only on request, no background warming.
- Flip mode works without sales data and says so.
- SQLite via built-in `node:sqlite`, which requires Node ≥ 22.13.
- Poll every 15 min with conditional requests.
- Deal threshold 30% below 7-day median, 3 days of history minimum.
  - Update 2026-11-15: the minimum is now 24 hours of history (one per hourly snapshot, a daily rollup counts as 24), parameter `min_hours`. Snapshots come hourly, so a day of them is enough for the baseline; counting calendar days made the wait needlessly long.
- Variants (random suffixes) tracked separately.

## Left to the builder

- **Confirm the house-set mapping** before finalizing `auto`. Check whether set size correlates with ruleset population and, with the user, compare a price they see in game with each candidate house. If it can't be determined, default to the largest house of the character's faction and say so.
- ~~Recipe id → spell id mapping~~ Resolved during planning. Blizzard recipe ids (e.g. 1868) differ from spell ids (3337), and Blizzard spell search doesn't find profession spells. ZugZugDB's `sitemap-spell-1.xml` (~2 MB, allowed by robots.txt) maps name slugs to spell ids, e.g. `heavy-grinding-stone → 3337`. `sitemap-item-1.xml` likewise gives item names for ids that 404 on Blizzard.
- Item name resolution (Blizzard item endpoint, with ZugZugDB fallback for 404s) and name → id search for tool inputs.
- Exact SQLite schema and indexes, and measuring real DB size.
- Vendor prices for vendor-only reagents, if a source is available.
- The AH cut and deposit on Forever (assume classic 5% cut until confirmed).
- Whether to also clean up the existing README/.mcp.json machine-specific paths in the same change, or separately.
