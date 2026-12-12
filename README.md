# wow-forever-mcp

Local MCP server for the **WoW Forever** Blizzard API, so Claude can answer questions about your character while you level and raid. It also records auction house prices over time, so Claude can tell you what's cheap, what's a deal, and what your professions will cost to level.

Requires **Node 22.13 or newer** (the price history uses Node's built-in SQLite).

## Setup

1. Create a client at https://develop.battle.net/access/clients.
2. `cp .env.example .env` and fill in the client ID, secret, region and (optionally) your default character's name and surname.
3. `npm install && npm run build`
4. Optional checks: `npm run probe` (raw API probe) and `node scripts/smoke.mjs` (calls the MCP tools).

The server reads `.env` from the project root, whatever working directory it's started from. Restart Claude (or reconnect the server) after editing `.env`.

## Register with Claude

`<path-to-clone>` below is the folder you cloned this repo into.

- **Claude Code, this folder only:** the included `.mcp.json` registers it. Claude Code starts project servers from the project root, so the relative path `dist/index.js` works. Run `npm run build` first.
- **Claude Code, everywhere:**
  `claude mcp add wow-forever --scope user -- node <path-to-clone>/dist/index.js`
- **Claude Desktop (chat):** add this to `claude_desktop_config.json`, then fully quit and reopen the app:
  ```json
  { "mcpServers": { "wow-forever": { "command": "node", "args": ["<path-to-clone>/dist/index.js"] } } }
  ```
  The file is at `%APPDATA%\Claude\claude_desktop_config.json` on Windows and `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS. Microsoft Store installs keep it under `%LOCALAPPDATA%\Packages\...` or a `Claude-Data` folder instead. The sure way to find it is Settings → Developer → Edit Config in the app.

## Tools

| Tool | What it returns |
|---|---|
| `get_character_overview` | Profile, talent split, stats and gear in one call |
| `get_character_equipment` | Per-slot gear with stats, effects, enchants, durability |
| `get_character_talents` | Talent trees, ranks and descriptions |
| `get_character_stats` | Character sheet (attributes, crit/hit/avoidance, weapon DPS) |
| `get_character_professions` | Skill levels, optionally known recipes |
| `get_character_reputations` | Factions sorted by standing, filterable |
| `get_character_quests` | Quest log; optionally completed quests (filterable) |
| `get_character_achievements` | Totals, recent, in-progress |
| `get_character_encounters` | Dungeon / raid boss progress |
| `get_character_media` | Render / avatar URLs |
| `get_character_collections` | Mounts, pets, toys, heirlooms, transmogs |
| `get_guild` | Guild info and roster (class/race resolved) |
| `get_item` / `search_items` | Item game data; `include_sources` adds drop sources and rates |
| `find_zone` / `get_zone` | Zone ids; zone level range, flight masters, trainers, vendors and quest list |
| `find_quest` / `get_quest` | Quest search by name, zone, level range, faction or reputation gained; quest level, objectives, giver coordinates, chain, rewards |
| `find_npc` / `get_npc` | NPC search by name, zone, service (trainer, innkeeper, flight master, …), what they train or sell; NPC level, location and coordinates, drops with rates, quests it gives |
| `search_spells` / `get_recipe` | Spell ids; recipe reagents |
| `find_enchants` | Enchants by name, slot, stat or skill: effect, reagents, skill levels, where learned, reagent cost at current AH prices |
| `get_server_status` | Servers up or down per region, patch rolling out, client build, auction data freshness |
| `lookup_fan_db` | One EverlookDB record (objects such as ore and herb nodes, spells) |
| `get_rulesets` | Rulesets (WoW Forever's replacement for realms) |
| `blizzard_api_get` | Raw GET for anything else |

The auction house tools are listed [below](#auction-house).

## Auction house

Blizzard's auction endpoints return only the current listings, with no history. So while the server runs, a collector checks every 15 minutes (`AH_POLL_MINUTES`) for new auction data. It runs in a background thread, so a large download never slows the tools down. When a house has new data it stores a compact per-item summary: lowest price, median, quantity and listing count. Raw listings aren't kept, apart from a price ladder of the latest snapshot. Hourly summaries are kept for 14 days, then rolled up to one row per item per day, which are kept indefinitely. Everything is stored in `.cache/auction.db` in this folder.

History builds only while the collector runs, while Claude is open (on Windows the tray app does the collecting, and Claude starts it) or always-on (see [Always-on collection](#always-on-collection)). Deal detection needs an item to be listed in 120 of the hourly snapshots of the last 7 days before it says anything about it (about 5 of 7 days' hours; `min_hours` changes it), `find_flips` needs 5 distinct days (`min_history_days`), and "vs. the 30-day median" figures need a month. An item that has vanished from the latest snapshot is shown as "not listed now", with the price and time it was last seen.

The price, deal and profession tools (every auction tool except `get_auction_houses`) take an optional `house` (an id, or `alliance` / `horde` / `blackwater`) and optional `name` and `surname`, given together. With neither, they use your default character's faction house. Replies always name the house they used, and the profession tools also name the character.

| Tool | What it does | Try asking |
|---|---|---|
| `get_auction_houses` | Lists the houses, which are being collected and why, last snapshot time, days of history, DB size, and whether something collects in the background (the Windows tray app, or the macOS/Linux scheduled job and when it switches itself off) | "Is the auction collector running? How much history do you have?" |
| `get_item_prices` | Current lowest price, median and quantity for items (ids or names), with 7- and 30-day medians and how today compares | "What's Copper Bar going for, and is that normal?" |
| `get_price_history` | Hourly or daily price series for one item, with min, max and trend | "How has Peacebloom moved over the last week?" |
| `find_auction_deals` | Current listings priced well below the 7-day median (default 30% below), for items listed in at least `min_hours` of the hourly snapshots of the last 7 days (default 120, about 5 of 7 days' hours); `flip` also shows resale value after the 5% cut. Each deal (and each snipe below) carries `change_3d`, `change_5d` (24-hour median now vs 3 and 5 days ago), `supply_growth` (listed now vs 3 days ago) and a `warning` (`short_history`, `falling` or `supply_flooding`; else `no_trend_data` when nothing was listed 3 days ago, so `change_3d` or `supply_growth` is null and the falling and flooding checks had no evidence), as flags, never filters; the trend leaves out the row's own cheap listings (a deal's qualifying steps, a snipe's cheap steps), and `trend_from_previous_window: true` marks a row where every listing is one of them, so "now" is the previous 24 hours | "Anything on the auction house worth flipping right now?" |
| `find_auction_snipes` | Items whose cheapest listings (up to 3 price steps) sit well below the next price up (default 30%), with profit each and in all after the 5% cut if relisted at that price, capped at the 7-day median (an overpriced next listing isn't a resale price) | "Any snipes on the AH right now?" |
| `find_flips` | Only the flips that make money: listed well below a recent resale price (the lower of the median from 54 to 6 hours ago and the 7-day median), not falling (`max_drop_3d`/`max_drop_5d`, default 20%), not flooding with new supply (`max_supply_growth`, default ×2 with 5+ listed), not a price spike (relist price over 1.5× the 30-day median, `max_spike_ratio`, judged with 14+ days of history, `spike_baseline_days`), with 5+ days of history. In a single-listing market the relist is capped at the median price of its recorded sales over 30 days (`relist_basis: sold_30d`), and with fewer than `min_sold_count` (default 2) such sales it is rejected as `no_sale_evidence`; the trend leaves out the listings you would buy, so your own discount does not read as a fall. Each has a buy plan (the cheapest units you must buy out so nobody undercuts you), relist price, profit after the 5% cut (the refunded deposit is left out), ROI, days to sell (counts the competing listings priced within `competing_band`, default 10%, above your relist; market sell rate × `sales_adjust`, default 0.6, since cancels count as sales), trend, supply, medians, `spike_ratio`, `sold_median_30d`, `sold_count_30d`, `competing_units`, vendor sell price, your deposit per unit when the addon recorded it, and flags (`no_trend_data` marks a flip with nothing listed 3 days ago, which the falling and flooding gates could not check; `no_30d_baseline`, `trend_from_previous_window` and `unknown_variant`, a bonus set missing from the suffix catalog, are the others); ranked by profit per day of waiting. Optional `budget_copper`, `min_profit_copper` (default 10g), `max_days_to_sell` (default 3), `min_discount` (default 25%); `include_rejected` lists the rejected candidates with the reason and numbers; `compact` (default on) shows each buy plan's first 5 steps plus one summary step and only the numbers a rejection was decided on, with `rejected_limit` rows (default 25; 100 when `compact` is false, at most 100); `items` (names or ids, at most 20) checks those instead of searching: each gets its verdict (`flip`, the first failing gate, `not_listed` or `unresolved`) and every check with its numbers, whatever its discount, with `include_rejected`, `limit` and `rejected_limit` having no effect | "What can I flip for a real profit right now?" |
| `find_price_movers` | Items whose median rose or fell sharply over 8h, 1d, 3d or 5d, ranked by how unusual the move is for that item (vs its typical move over the same window in the last 14 days); filter by `window`, `direction`, `min_change`, `min_quantity`, `unusual_only` | "What's crashed or spiked in the last day?" |
| `find_gear_by_suffix` | The cheapest gear listed now with a suffix (`of the Defender`) or a suffix that adds a stat (`Defense`), across all items, cheapest first; optional `max_price_copper`. Needs the suffix names the addon learns (see [Live prices from in game](#live-prices-from-in-game)) | "What's the cheapest of the Defender gear?" |
| `plan_profession_leveling` | A full route from your current skill to a target: crafting steps, shopping list, total cost, buy-bars-vs-smelt-ore for miners. Adds recipes worth learning (trainer, or a recipe item listed on the AH) when they get further or cost less, with what learning costs | "Plan my Blacksmithing from 125 to 150 at the lowest cost." |
| `find_crafting_profit` | Your known recipes ranked by profit: product price after the AH cut minus current reagent cost | "Which of my Blacksmithing recipes make money right now?" |

### Which houses get collected

The API lists 15 auction houses in five sets, one per market: an Alliance, a Horde and a Blackwater house each. Every ruleset lists all 15, and the ruleset in the URL is ignored, so the API can't say which set is which ruleset's market. The default, `AH_HOUSES=auto`, collects **all three houses of your default character's ruleset**, so alts on either faction have history:

| Ruleset | Houses (Alliance / Horde / Blackwater) | How it's known |
|---|---|---|
| Normal | 111 / 114 / 117 | Confirmed: an item posted on Normal Horde at an odd price showed up in house 114 |
| PvP, Roleplay, Roleplay PvP | one each of 110/113/116, 119/120/121 and 123/124/125 | Not confirmed yet; 112/115/118 are empty |

- On a confirmed ruleset, `auto` uses that ruleset's houses straight away.
- On any other ruleset, the first run downloads every house once (about 85 MB, measured). `auto` then guesses the set whose house for your character's faction has the most listings, leaving out sets confirmed for other rulesets, and keeps that guess until your character's faction or ruleset changes, or until `npm run reset-data`.
- `get_auction_houses` shows each house's ruleset (or "unconfirmed"), which houses it picked and why.
- To confirm another ruleset, post a cheap item at an odd price (say 7g 77s 77c) on that ruleset's auction house. After the next hourly snapshot, find the house that lists it, and add its set to `CONFIRMED_SETS` in `src/auction/houses.ts`.

`AH_HOUSES=all` collects every non-empty house in every set, and a comma-separated list of ids collects just those.

### Storage

Measured on real data for the three houses `auto` typically picks (110, 113 and 116, about 17,100, 20,400 and 3,400 items and variants per snapshot, 40,900 rows in total), and on a 96-hour synthetic history built from those rows:

- About **24 bytes per hourly row**, so roughly 1 MB per snapshot.
- With a changed snapshot every hour, that's about **23 MB per day**, and about **0.33 GB for 14 days** with the defaults. It holds steady after that, because older hourly rows are rolled up and deleted. `AH_HOURLY_DAYS=7` halves it.
- The latest price ladder adds about 3 MB, and the item-key table about 2.5 MB.
- Daily rollups add about 40,900 rows (about 1 MB) per day, roughly **0.35 GB per year** with `AH_DAILY_DAYS=0` (forever). Set `AH_DAILY_DAYS` to cap it.
- `AH_HOUSES=all` stores about 2.5 times as many rows.

Real usage is lower when houses don't change every hour. `get_auction_houses` shows the current DB size. To free space, lower `AH_HOURLY_DAYS` (or set `AH_DAILY_DAYS`) and restart: the next time new auction data arrives (usually within the hour), the older rows are deleted and most of the space goes back to the disk.

### Bandwidth

The collector uses conditional requests, so checking a house that hasn't changed is free. When a house has changed, its snapshot is large. With `auto`, all three houses together are about 33 MB per changed hour, up to about 0.8 GB per day if every hour changes. `AH_HOUSES=all` downloads every non-empty house, about 2.5 times as much. To cut it down, list specific house ids in `AH_HOUSES`.

## Live prices from in game

Blizzard publishes auction data about hourly. The `WoWForeverMCP` addon records what you see in the auction house right now, so Claude can use it.

1. Run `npm run install-addon`. It copies the addon into `<WOW_DIR>/_forever_/Interface/AddOns/WoWForeverMCP`. `WOW_DIR` is your World of Warcraft folder (the one holding `_forever_`). Set it in `.env` if it isn't `C:\Program Files (x86)\World of Warcraft` (Windows) or `/Applications/World of Warcraft` (macOS). A brand-new addon needs a full game restart to be picked up. Later updates (running `npm run install-addon` again) only need `/reload`.
2. In game, open the auction house. The WF window docks beside it. `/wf` shows or hides it, and the minimap button opens it with a left-click.
3. Cheapest prices are recorded by themselves from auction searches, yours and other addons' (for example AuctionDetonator's sniff). To run one yourself, press **Cheapest scan** (or type `/wf cheap`). Pressing it again stops a running scan.
4. Press **Send to Claude** (or right-click the minimap button, or type `/wf send`). It reloads the UI, which **closes the auction house window**. Right-clicking the minimap button does nothing if there is nothing new to send; the window's button and `/wf send` always reload.

**Cheapest scan and full scan.** A cheapest scan records the lowest price and the total number listed for each item, and it is quick. A full scan reads every listing, so Claude also learns quantities. It runs only when you press **Full scan** (or type `/wf scan`), at most once every 15 minutes (the game's limit), and sometimes the game doesn't answer. Try again later. **Settings...** (or `/wf options`, Options → AddOns → "WoW Forever MCP") lets you turn search recording on or off, run a cheapest scan whenever you open the auction house (off by default), also record full scans other addons start, show the minimap button, set chat messages (All, Results only, None) and choose how many unsent scans and captures to keep (1 to 5).

Commands: `/wf` (window), `/wf status`, `/wf cheap`, `/wf scan`, `/wf send`, `/wf suffixes`, `/wf debug` and `/wf options`.

**Gear suffix names.** Random-suffix gear ("of the Bear", "of the Defender") is priced per version, and the price tools name each version by its suffix and the stats it adds, such as `of the Defender (Defense +3, Stamina +5)`, instead of `bonus 12718`. Stat amounts are shown only on the item they were read on, because they change with item level and slot; on other items you see the stat names. You can also ask for a version by name, such as "Jazeraint Chestguard of the Defender". The addon learns names two ways:
- **During full scans.** It records the first auction of each version it doesn't know yet.
- **`/wf suffixes [from-to] [item id]`.** It reads every bonus id in a range on one item, 12700-12800 on Jazeraint Chestguard (9897) by default, at most 2,000 ids at a time. This finds suffixes nobody has listed. Typing it again while it runs stops it.

Then `/wf send` so Claude gets the table. `/wf status` shows how many versions have names.

`find_gear_by_suffix` searches every current listing by suffix name or by a stat a suffix adds, such as "cheapest gear with Defense". It can't filter by armor type or slot yet: Blizzard's item data has fewer than 1 in 20 of the random-suffix items, so the type has to come from the addon.

**How scans reach Claude.** On Windows the tray watches the save file and imports within seconds, logging "Imported in-game scan" or "Imported in-game cheapest prices". Every auction tool also imports new data when you call it, so this works without the tray, and on macOS and Linux. Anything you haven't sent is written to disk at the next reload or logout and imported then. Tool output says where prices came from: "in-game scan by <character>, n min ago", "Blizzard snapshot, n min ago", or, for cheapest captures, "cheapest prices from searches by <character>, n min ago; other prices from ..." (it says so when another addon's scan was the source). Prices from cheapest captures show the quantity as unknown, with how many are listed in all. Price history and the usual price still come from Blizzard's hourly data and full scans. `get_auction_houses` shows `last_game_scan` for each house, plus a `game_scans` block with `wow_dir`, `save_files` and `recent_skips`.

Only finished captures from rulesets with a confirmed house set are imported. Today that is Normal (see [Which houses get collected](#which-houses-get-collected)). Others are skipped and listed in `recent_skips`.

**Random-stat gear** ("of the Bear" and similar) is matched automatically. The server learns which in-game version is which Blizzard version from full captures (a complete read of the auction house: a Cheapest scan, or another addon's whole-auction-house scan such as AuctionDetonator's sniff) taken within an hour of a Blizzard snapshot. A few searches never teach it. Until it has learned a version, that version's in-game price is skipped.

## Sales record and sell speed

Blizzard's data only shows what is listed now, so Claude learns how fast items sell in two ways.

**Market estimate.** The collector compares each hourly snapshot with the one before it and counts listings that disappeared, using their time-left bands. Each figure is labeled: "left the AH: an estimate. Cancels count in it, and listings bought within an hour of posting don't." It is kept as long as the hourly history (`AH_HOURLY_DAYS`, `AH_DAILY_DAYS`). `get_auction_houses` shows its status in `left_ah_estimate`.

**Your own record.** With the addon installed, it writes down what you post, reads your auction house mail (sold, bought, expired, cancelled) without taking it, and notes your open listings when you open the Auctions tab. The `Record my auctions and AH mail` setting turns this on or off, and the WF window shows `Sales record: N new since last send`. It travels with **Send to Claude** like the scans, and the tray logs "Imported sales record · N posts · N mail". Without the tray, the next auction tool call imports it.

**Your bags and bank.** The addon also records what each character carries; the `Record my bags and bank` setting turns this on or off. The WF window shows `Inventory: bags … · bank …`, and `/wf bags` prints the containers and slot counts it read, to diagnose an empty record. The bank is recorded only while it is open, so open it once per character. It travels with **Send to Claude** like the scans, and the tray logs "Imported bags and bank · N snapshots".

`/wf spike` is a read-only diagnostic. It prints and saves what the game reports about AH mail, post hooks, owned auctions and character names, and `/wf spike reset` clears the saved lines. It changes nothing.

**Your characters.** Set `WOW_CHARACTERS` in `.env` to `Name Surname, Name Surname`. Claude uses it for the record and to know which recipes your characters can craft.

**Tools.**
- `get_sales_record` shows what you sold and bought, AH cut, deposits lost, estimated cost and profit, per item, day or character, per house, plus the share of your listings that sold, median time to sell and your open listings.
- `get_inventory` shows your characters' bags and bank from the addon: counts per character and location, how old each snapshot is, and what each stack is worth at the latest median on that character's faction house; items with no price there are counted apart, never as 0. Try asking: *What's in my bags and bank, and what's it worth?*
- `get_market_report` compares up to 25 items over a window (default 30 days): prices now and at the start, daily medians, quantity listed and how fast each leaves the AH. Use `search_items` first to find groups like ores.
- Item results also carry `sells`, how fast the item sells. It is yours when you have 3 or more listings of it in the last 30 days on that house, otherwise the market estimate.

**How profit is costed.** A sale's cost is one of:
- **Flip:** what you paid, when you bought the same item within the last 14 days and that purchase covers the whole count sold.
- **Craft:** the reagents at that day's median price, per unit, using the cheapest recipe that a character in `WOW_CHARACTERS` knows.
- **No known cost:** anything else, and every sale without full invoice data. These are counted apart and never added to profit.

## Settings

Set these in `.env` (see `.env.example`). Restart Claude after editing, because chat can't change them.

| Variable | Default | Effect | Storage impact |
|---|---|---|---|
| `AH_COLLECT` | `on` | `off` stops the in-server collector. The tools still answer from saved history | `off` stops growth |
| `AH_HOUSES` | `auto` | `auto`: all three houses of one market set, picked once for your default character's faction and kept. `all`: every house with listings. Or ids like `110,113,116` | `all` stores and downloads about 2.5× as much; fewer ids shrinks both |
| `AH_HOURLY_DAYS` | `14` | Days of hourly history kept (0 = forever) | About 23 MB for each day kept with `auto`, so 7 days is about half of 14. Lowering it frees space |
| `AH_DAILY_DAYS` | `0` | Days of daily rollups kept (0 = forever) | About 1 MB per day with `auto`, growing until you set a cap |
| `AH_POLL_MINUTES` | `15` | Minutes between checks for new data (1 to 1440) | None. Unchanged checks cost nothing; shorter just notices changes sooner |
| `AH_DB_PATH` | `.cache/auction.db` | Where the history database lives. A relative path is relative to this folder | None |
| `EVERLOOK_API_KEY` | none | Free [EverlookDB key](https://everlookdb.com/api.html): 50 requests a second instead of 5 | None |

## Always-on collection

On macOS and Linux the collector runs inside the MCP server, so it only records while Claude has the server open; a scheduled job keeps it going. On Windows the tray app always does the collecting, so you can see it and stop it; Claude starts it, and it can also start with Windows. Run `npm run build` first either way.

### Windows: the tray app

A small gold coin icon by the clock collects prices every `AH_POLL_MINUTES` (15 by default) for as long as it runs. If the icon is there, prices are being collected; quit it and collection stops. There is no hidden background job.

- Every new Claude chat starts the tray if it isn't running (there is only ever one). **Quit** stops collecting until the next chat starts it again, or until you sign in with Start with Windows ticked.
- `npm run tray` starts it now. `npm run schedule` also makes it start with Windows (a shortcut named `WoW Forever prices` in your Startup folder) and starts it.
- Click the icon for its menu: when prices were last checked and how new the newest ones are (or why the last check failed), when the next prices are expected (Blizzard publishes new auction data about once an hour, so most checks find nothing new), **Update now**, **Settings** (update interval, auction houses, Start with Windows, and **Edit settings file…** for everything else), **Open log** (`.cache/collect.log`), **Uninstall…** and **Quit**.
- The menu edits only `AH_POLL_MINUTES` and `AH_HOUSES` in `.env`. The tray uses a change straight away; Claude picks it up the next time it starts the server.
- The MCP server never collects out of sight on Windows. Only if the tray can't be started at all does the server collect by itself while it runs, and it logs why.
- `get_auction_houses` reports whether the tray is running, when it last checked and any error, so you can ask "is anything collecting in the background?"
- `npm run unschedule` closes the tray and removes the Startup shortcut. It also removes the Task Scheduler job `wow-forever-collect` if an earlier version created one.
- Uses only Windows PowerShell 5.1, which comes with Windows. Nothing is installed.

### macOS and Linux: a scheduled job

`npm run schedule` registers a job that runs one short collection every `AH_POLL_MINUTES` and exits. Nothing stays running between runs.

| OS | What `npm run schedule` creates |
|---|---|
| macOS | A launchd agent `com.wow-forever-mcp.collect` in `~/Library/LaunchAgents`, with errors logged to `.cache/collect.log` |
| Linux | A crontab line tagged `# wow-forever-collect` |

**It switches itself off when you stop using it.** Each scheduled run checks when an auction tool was last used in Claude. After 14 days without one (counted from when you scheduled it, if you haven't used one since), the job removes itself. Run `npm run schedule` again to turn it back on. `get_auction_houses` reports whether the job is on, when it last ran, and the date it will switch off if unused.

- `npm run schedule -- --dry-run` prints what it would do without changing anything (this works on Windows too).
- `npm run unschedule` removes exactly that job (also supports `-- --dry-run`).
- Neither runs automatically. Re-run `npm run schedule` if you move the folder.

On any OS you can instead leave `npm run collect -- --watch` running in a terminal. `npm run collect` on its own does a single collection and exits.

## Stop or uninstall

1. **Pause:** set `AH_COLLECT=off` in `.env` and restart Claude. On Windows, also quit the tray app; on macOS and Linux, run `npm run unschedule` if you scheduled collection.
2. **Delete history only:** `npm run reset-data` deletes `auction.db` (and its `-wal` / `-shm` files) after printing the path and size. `npm run reset-data -- --all` also clears the rest of `.cache/` (recipe cache, EverlookDB cache, quest index). Add `--dry-run` to preview. Close Claude and quit the tray app first, since Windows can't delete a database that's open. On macOS and Linux a scheduled job loses its usage record with the database, so it switches itself off at its next run; run `npm run schedule` again if you want it.
3. **Remove completely:**
   - On Windows, use the tray's **Uninstall…** item. It removes the Startup shortcut and any old scheduled task, asks whether to delete the saved data, and lists what's left. `npm run unschedule` does the same, minus the data question.
   - On macOS and Linux, run `npm run unschedule` (if you scheduled it) **before** deleting the folder. A job whose folder is gone can't run, so it can't switch itself off either.
   - Already deleted the folder? Remove what's left by hand. On Windows, delete `WoW Forever prices` from `shell:startup` (paste that into the Run box, Win+R), and if an earlier version made a scheduled task, run `schtasks /Delete /TN wow-forever-collect /F`. On macOS, run `launchctl unload ~/Library/LaunchAgents/com.wow-forever-mcp.collect.plist` and delete that file. On Linux, remove the `# wow-forever-collect` line with `crontab -e`.
   - Unregister the server: `claude mcp remove wow-forever` (add `--scope user` if you added it that way), or delete the `wow-forever` entry from `claude_desktop_config.json` and restart Claude.
   - Uninstall… also deletes the addon folder `WoWForeverMCP` from `<WOW_DIR>/_forever_/Interface/AddOns`. Your saved scans stay in `<WOW_DIR>/_forever_/WTF/Account/*/SavedVariables/WoWForeverMCP.lua`; delete that file if you want it gone. On macOS and Linux, delete the addon folder yourself.
   - Delete the project folder, plus the `AH_DB_PATH` file if you moved it.
   - Optionally delete the Blizzard API client at develop.battle.net.

Nothing else is installed: no global packages, services or registry entries beyond the optional Startup shortcut (Windows) or schedule (macOS/Linux).

## Known limitations

- **House-to-set mapping is unconfirmed.** Which set of houses belongs to your ruleset isn't documented. `auto` collects all three houses of one market set, picked once for your default character's faction (the set whose house for that faction had the most listings) and kept, and says so in `get_auction_houses`. If the prices look wrong, compare one against what you see in game and set `AH_HOUSES` to specific ids.
- **Sales data is partial.** Blizzard only exposes current listings, so market sell speed is an estimate (see [Sales record and sell speed](#sales-record-and-sell-speed)), and your own record only covers what the addon saw.
- **The first leveling run per profession takes about a minute.** Each known recipe is fetched from Blizzard once. If that takes too long, the tool replies "loading", and later calls use the cache (30 days).
- **Vendor reagent prices are estimates.** Reagents that only vendors sell (thread, flux and the like) are priced from an estimate, not from the auction house.
- **History only exists from when you start collecting.** Deals and 7- and 30-day comparisons need days or weeks of data first.

## Game-data sources

- **Blizzard API** (official): quest text and rewards, quest lists per zone, items, spells, recipes, auctions. It has no quest levels, givers, objectives, NPCs, drop tables or zone info.
- **[EverlookDB](https://everlookdb.com)** (community fan database) fills those gaps: quest levels, givers and objectives, NPC levels, spawns and drops, zone level ranges, ore and herb nodes, and recipe skill-up levels. Lines marked ≈ are classic-db (Classic 1.12) estimates not yet confirmed in Forever.
  - This server reads single records (`/quest/{id}.md`, `/npc/{id}.md`, ... and the object endpoints) when you ask about something, plus whole-table downloads (spells, items, zones, NPCs, quests, enchants) for recipe skill levels and learnable recipes, item names, zone ids, and the NPC, quest and enchant searches. `get_server_status` reads `/api/v1/status` live.
  - It never uses EverlookDB's search or query endpoints.
  - An optional free key (`EVERLOOK_API_KEY`, sent as `X-API-Key`) raises the limit from 5 to 50 requests a second. If the site answers "too many requests", every request waits for its Retry-After (30 seconds when none is given).
  - Requests identify themselves with a User-Agent that names this repository.
  - Records are cached in `.cache/everlook/` for 24 hours and the tables for 7 days (recipe skill levels for 30 days). Downloaded data stays in `.cache/` and isn't redistributed.
  - ZugZugDB was the source until December 2026, when its Cloudflare protection started blocking automated requests.
- **Quest name search** uses an index built from Blizzard's own zone and category quest lists. It's built on first use (~3 s) and cached for 7 days.
- Wowhead also has a WoW Forever section but blocks automated access, so it isn't used.

Character tools default to the character in `.env`. Pass `name` and `surname` to look up someone else.

## WoW Forever API notes (as of Nov 2026, undocumented)

- Auth: client-credentials token from `https://oauth.battle.net/token`; host `https://{region}.api.blizzard.com`.
- Namespaces: `static-forever-{region}`, `dynamic-forever-{region}`, `profile-forever-{region}`.
- No realms. Characters are `/profile/wow/character/{name}-{surname}`, lowercase. Profiles carry `ruleset` and `surname`.
- Characters show up only at level 10+ and after logging out. Data can lag by several minutes.
- Not working yet: realm endpoints, `hunter-pets`, and many item IDs (404).
- Auction responses can be ~9 MB per house (more for the large ones), which is why the auction tools return summaries from the collector rather than raw listings. `blizzard_api_get` still works for one-off raw requests.
- Source: https://us.forums.blizzard.com/en/blizzard/t/wow-forever-api-what-works-so-far-plus-a-ts-client/60334

## License

MIT. See [LICENSE](LICENSE). World of Warcraft is a trademark of Blizzard Entertainment; this project is not affiliated with or endorsed by Blizzard or EverlookDB.
