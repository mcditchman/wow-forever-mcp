# Cheapest-price scan, on-demand full scan, and the WF window — design

Date: 2026-11-15
Builds on: `2026-11-15-ingame-scan-design.md` (the in-game full scan, merged to `tray-companion`).

## Intent

The first in-game test showed the full scan (`C_AuctionHouse.ReplicateItems`) is unreliable on WoW: Forever:
- **16:03:** the game gave a copy of ~221k listings. The read stopped before item info loaded (fixed in `4dfa422`).
- **Later asks:** the game gave no answer at all.

AuctionDetonator's own code says the same: the game "may say nothing when it says no", so it never uses the full copy as its main scan. Its "sniff" instead pages through a blank AH search (`C_AuctionHouse.SendBrowseQuery`). That returns one row per item, holding the cheapest price and total quantity: 19,741 items in 31 s on the Horde AH, and it works whenever the AH is open.

The user's goals for in-game data have not changed:
1. **Know an item's current price** while standing at the AH.
2. **Spot listings posted well under their usual price.**

For both, the cheapest price per item is enough, provided Claude doesn't pretend to know the quantity at that price.

So:
- **Cheapest-price capture is the main in-game data.** By default it is recorded from search results that other addons, or the user's own searches, already bring up. It can also be run on demand.
- **The full scan stays, on demand only.**
- **A small WF window docked beside the AH, plus a minimap button,** makes both easy to run while trading.

## Goals

- **Record cheapest prices from any browse results the game shows:**
  - AuctionDetonator's sniff.
  - Another addon's searches.
  - The user's own searches in the AH window.
  - On by default.
- **Our own cheapest scan:** a blank browse search, paged to the end. It runs from a button, `/wf cheap`, and optionally on AH open (setting, off by default).
- **Full scan** (today's `ReplicateItems` read) only from a button or `/wf scan`. It never runs automatically. Another addon's full copy is still recorded (existing "passive" setting).
- **WF window:**
  - Opened by a left-click on the minimap button or by `/wf`.
  - Docks to the right of the AH window while the AH is open, and can be dragged away (position remembered).
  - Shows status and holds the Cheapest scan / Full scan / Send to Claude / Settings… buttons.
- **Minimap button:**
  - Left-click toggles the window.
  - Right-click sends, with guards.
  - Hover shows a status tooltip.
  - Draggable around the minimap.
  - Can be hidden in settings.
- **Claude's side** lays the newest cheapest prices over the newest full price list (Blizzard hourly or an in-game full scan). This applies to current prices, deals, and crafting/leveling costs.
- **Tool output** says where each part came from, e.g. "cheapest prices from AuctionDetonator's search 2 min ago; other prices from Blizzard 38 min ago".

## Non-goals

- **Per-item depth searches** (`SendSearchQuery` for each item): throttled and slow.
- **Reading AuctionDetonator's, Auctionator's or TSM's save files.** This was rejected in the previous design and is still rejected.
- **Using cheapest captures in price history, medians or "usual price".** These stay built from full price lists only (Blizzard hourly + in-game full scans).
- **Pausing and resuming our cheapest scan** around the user's searches. It stops instead (see below).
- **Buying, posting, or showing deals in game.** Unchanged from the previous design.

## Anti-goals

These would make it a failure even if it works:

- **Our cheapest scan wiping the user's search results.** The AH has one browse result list, and each new browse replaces it.
- **Fighting AuctionDetonator's sniff or searches.** For example, starting our own blank search on AH open while it does the same.
- **Chat spam:** a line per search the user makes.
- **Claiming quantities we don't know.** For example, "200 ore at 5s" when the capture only says "cheapest 5s, 200 listed in all".
- **Letting cheapest captures move the 7-day usual price** that deals are judged against.
- **Treating "not in a partial search" as "not listed."**
- **A misclick on the minimap button causing an unwanted reload** when there is nothing to send.

## Constraints and findings

- **Browse API on Forever (modern `C_AuctionHouse`):**
  - `SendBrowseQuery(query)` → `AUCTION_HOUSE_BROWSE_RESULTS_UPDATED`, then `GetBrowseResults()`.
  - Paging: `RequestMoreBrowseResults()` → `AUCTION_HOUSE_BROWSE_RESULTS_ADDED(addedRows)`.
  - `HasFullBrowseResults()` says when the last page arrived.
  - A row is `{ itemKey = { itemID, itemLevel, itemSuffix, battlePetSpeciesID }, minPrice, totalQuantity, containsOwnerItem }`.
  - AuctionDetonator's blank query is `{ searchString = "", sorts = {}, filters = {}, itemClassFilters = {} }`.
  - Each new browse replaces the result list for everyone: the AH UI and every addon.
- **Events reach every addon.** Our addon sees the rows of any browse anyone sends, so passive capture costs no extra queries.
- **Coverage.** A capture covers the whole AH only when the query was blank and `HasFullBrowseResults()` became true. To know the query, the addon hooks `C_AuctionHouse.SendBrowseQuery` with `hooksecurefunc`, which runs after each call and sees its arguments. **Unverified in game:** that the hook fires for the Blizzard UI's and other addons' calls on Forever.
- **Throttling.** Browse requests go through the game's message throttle. AuctionDetonator queues its requests and treats an answer as late after 30 s. Our scan sends one request at a time and waits for its answer.
- **Variant keys differ between sources:**
  - **Blizzard data:** items are keyed `<itemId>` or `<itemId>:<sorted bonus ids>` (`variantKey()`).
  - **Browse rows:** carry `itemSuffix` (random-suffix gear such as "of the Bear") and `itemLevel`, not bonus ids.
  - **Mapping:** stackables and gear with one version map to `<itemId>`. Suffix gear cannot be mapped to bonus-id keys without data we don't have yet.
- **`minPrice` unit.** For commodities, `minPrice` is per unit. For non-commodity items it is the cheapest buyout of one auction. **Unverified in game:** whether that is per unit or per stack for stackable non-commodity items. The importer must divide by stack size if it is per stack, and the spike settles which.
- **Save size.** About 20k rows per full sniff × ~25 bytes ≈ 500 KB per capture.
- **Full scan.** `ReplicateItems` is limited to one copy per 15 minutes, the limit is shared between addons, and the game may not answer. The item-info wait is fixed (`4dfa422`).
- **License.** MIT repo. AuctionDetonator (GPL-3.0) may be read to learn API behavior, never copied. That includes its minimap button code. Ours is written from scratch, with no LibDBIcon.

## Approaches considered (user picked A for Claude's side, B for the window)

**Claude's side:**
- **A. Lay cheapest prices over the last full price list. CHOSEN.**
  - Cheapest captures get their own table.
  - Current prices, deals and costs start from the newest full list. A newer capture corrects that list's cheap end:
    - Steps below a higher new cheapest price are dropped (they sold or expired).
    - A lower new cheapest price is added as a step with unknown quantity.
  - This gives one consistent picture, at the cost of merge logic.
- **B. Show in-game cheapest beside Blizzard's prices, unmerged.** Simpler, but Claude reconciles two disagreeing prices every time, and deals keep up-to-an-hour-old quantities. Rejected.
- **C. Store each capture as a one-step price list.** Reuses everything, but claims the whole quantity sits at the cheapest price and skews medians. Rejected.

**In game, where the controls live:**
- **A. The minimap button opens the existing settings page.** A big window over the AH. Rejected.
- **B. A small WF window docked beside the AH. CHOSEN.**

**Getting cheapest prices at all:**
- **Record browse results from the addon (chosen).** Covers people with and without another AH addon.
- **Read other addons' save files.** Ties us to their formats, and nothing for people without them. Rejected.
- **Per-item searches.** Too slow. Rejected.

## Design

### Addon: capturing cheapest prices (`addon/WoWForeverMCP/`)

- **Listening.** Register `AUCTION_HOUSE_BROWSE_RESULTS_UPDATED` and `AUCTION_HOUSE_BROWSE_RESULTS_ADDED`.
  - On `UPDATED`, read all of `GetBrowseResults()`. On `ADDED`, read the event's rows.
  - Each row gives a raw browse key `itemID:itemLevel:itemSuffix:battlePetSpeciesID`, `minPrice` and `totalQuantity`. Values go through `Plain()` as today.
  - Rows with `minPrice` ≤ 0 or a missing item id are skipped.
- **One capture per AH visit.**
  - A capture starts at the first browse rows after `AUCTION_HOUSE_SHOW` and ends at `AUCTION_HOUSE_CLOSED` or at `/wf send`.
  - It keeps the newest row per raw key, with the time it was seen.
  - The capture is saved in `WOWFOREVERMCP_DB` when it ends. If it is still open at `/wf send`, it is saved first.
- **Coverage.**
  - The `hooksecurefunc` hook on `SendBrowseQuery` records whether the newest query was blank. Blank means an empty search string and no filters or class filters, with sorts ignored.
  - When a blank query's results reach `HasFullBrowseResults()`, the capture is marked `full`, with the time and the item count.
  - A capture whose results never reached a full blank query is `partial`.
  - A visit with a full sniff and later user searches stays `full`. Rows from the later searches just refresh their items' times.
- **Source.**
  - **`self`:** our own cheapest scan.
  - **`other`:** a blank query we didn't send. This is AuctionDetonator or another addon, and we can't tell which.
  - **`searches`:** non-blank queries only.
  - The record keeps the source of the full sniff, if one happened.
- **Settings.** "Record cheapest prices from searches" (`recordSearches`, default on). When off, only our own cheapest scan is recorded.

### Addon: our own cheapest scan

- **Starting it:** the Cheapest scan button, `/wf cheap`, or AH open when `cheapOnOpen` is on (default off). It needs the AH open and no read of ours already running.
- **Paging:** send the blank query, then `RequestMoreBrowseResults()` after each page until `HasFullBrowseResults()`. One request is in flight at a time, and each answer is matched to our request.
  - Our query is marked as ours before it goes out, so the hook records it as `self`.
  - On AH open, wait 1.5 s first so the AH UI's own first query goes out first.
- **Steps aside.** If any other `SendBrowseQuery` call is seen while our scan runs, our scan stops at once. That includes the user's search or another addon's. The rows already read stay in the capture (as `partial` unless the scan had finished), and chat says: "cheapest scan stopped by a search; press Cheapest scan to run it again".
- **Late answers.** No answer within 30 s stops the scan with "the game didn't answer; try again".
- **Chat.** "Results only" shows a start line ("cheapest scan of the Horde AH…") and an end line ("cheapest prices for 19,741 items in 31 s. Send to Claude to update"). "All" also shows a page line every 10 pages. Passive captures print nothing per search. One line is printed when another addon's full sniff completes: "recorded cheapest prices from another addon's AH scan (19,741 items)".

### Addon: full scan

- Behavior is unchanged except that it is on demand: the Full scan button or `/wf scan`.
- The `autoScan` setting goes away (the old key is ignored on load).
- `passive` (record another addon's full copy) stays, default on.
- The full scan's records keep their current shape.

### Addon: the WF window

- **The window:** a small movable frame. Text sketch:
  ```
  WoW Forever MCP                                  [x]
  Horde AH
  Cheapest prices: 2 min ago · 19,741 items (another addon)
  Full scan: 3 h ago · next allowed now
  Unsent: 2
  [Cheapest scan]  [Full scan]  [Send to Claude]
  Settings…
  ```
- **Docking:**
  - While the AH is open, the window docks to the right edge of `AuctionHouseFrame`.
  - Dragging it undocks it and saves its position (`windowPos`).
  - Docking again is a right-click on the title. *Claude's call:* small and discoverable through the title tooltip.
  - It opens with the AH when it was open the last time the AH closed. *Claude's call.*
  - Escape closes it.
- **Status lines:**
  - The AH in front of you.
  - The last cheapest capture: age, item count, source, and "(partial)" when partial.
  - The last full scan: age, and the cooldown until the next is allowed.
  - Unsent count: unsent full scans + unsent captures.
  - A reading line while a scan runs: "Cheapest scan: page 14 · 9,800 items" or the existing full-scan reading line.
  - Refreshed by the existing once-a-second ticker while shown, and only then.
- **Buttons:**
  - **Cheapest scan:** becomes Stop while ours runs. Disabled with "open the AH" when the AH is closed.
  - **Full scan:** disabled with a countdown during the 15 minutes. Its tooltip says the game sometimes doesn't answer.
  - **Send to Claude:** same as `/wf send`, with today's double-press guard while reading.
  - **Settings…:** opens the existing options page.
- **`/wf` with no argument** toggles the window. The full status block moves to `/wf status`.

### Addon: minimap button

- **Look:** a round button on the minimap edge. *Claude's call:* the addon's own simple icon; a stock game texture is fine.
- **Dragging:** around the minimap edge, with the angle saved (`minimapAngle`).
- **Left-click:** toggles the WF window.
- **Right-click:** send.
  - If nothing is unsent, chat says "nothing new to send" and there's no reload.
  - If a scan is reading, the first right-click warns and the second sends (same as `/wf send`).
- **Tooltip:** title, unsent count, cheapest-price age, then "Left-click: open window" and "Right-click: send to Claude (reloads)".
- **Setting:** `showMinimap` (default on).

### Addon: settings page changes

- **Removed:** "Scan automatically when I open the auction house".
- **Kept:** "Record other addons' full scans", chat messages, and "Keep up to N unsent scans". The keep limit now counts full scans and captures separately, with each list keeping up to N.
- **Added:**
  - "Record cheapest prices from searches" (on).
  - "Run my own cheapest scan when I open the AH" (off).
  - "Show minimap button" (on).
- **Status block:** the panel's status lines gain the cheapest-capture line.

### Save format

- **Version:** `WOWFOREVERMCP_DB.version` becomes 2. The new addon still loads a version-1 table: it keeps `scans` and `settings` and adds `cheapest = {}`, so unsent full scans survive the update.
- **Importer:** accepts versions 1 and 2. It skips other versions, as today.
- **Capture record** (`cheapest[i]`):
  - `id`, `startedAt`, `endedAt`
  - `coverage` (`"full"` | `"partial"`), `fullAt`, `fullSource` (`"self"` | `"other"` | nil)
  - `items` (count), `region`, `ruleset`, `character`, `playerFaction`, `ahFaction`, `zone`, `subzone`, `mapID`, `interface`, `addon`
  - `data`
- **`data`:** items joined by `;`. Each item is `<rawKey>|<minPrice>|<totalQuantity>|<seenAt offset s>`, with `rawKey` = `itemID:itemLevel:itemSuffix:battlePetSpeciesID` and numbers printed with `%.0f`.
- **Retention in the addon:** keep the newest N captures (`keep`). An unsent capture is never dropped for an older one.

### Import and storage (Node side)

- **Parsing.** `gameFormat.ts` parses capture records next to scan records, with the same validation style. A capture needs `endedAt`, a non-empty character, `ahFaction` and at least one item. A bad capture is skipped, not the whole file.
- **House.** Captures map to houses with the existing `mapScanToHouse` rules (region, ruleset, AH faction). The overlap check against Blizzard ladders also applies: the share of mapped keys present in the house's newest Blizzard list.
- **Key mapping** (`rawKey` → our item key):
  - `battlePetSpeciesID > 0`: set aside (pets aren't in our data).
  - `itemSuffix ≠ 0`: set aside for now, kept raw in the table so a later mapping can use it.
  - Otherwise:
    - If the house's known keys for that item id (`itemKeysForItem`) are exactly `[<itemId>]`, or the item has no keys yet, the key is `<itemId>`.
    - If the item has bonus-id keys, the row is set aside: we can't tell which version is cheapest.
  - Set-aside rows are counted and logged in the import summary ("1,240 gear versions not matched").
- **Table:**
  - `game_cheapest(capture_id, house, at_s, item_key, min_price, total_qty, coverage)` with an index on `(house, item_key, at_s)`.
  - `game_captures(capture_id PK, house, started_s, ended_s, full_at_s, full_source, character, items, set_aside)`.
  - `at_s` is the time the row was seen.
  - Retention matches the hourly ladder retention.
  - Snapshots, `game_hourly` and `game_ladder` are not touched, so history, medians and Blizzard's If-Modified-Since are unaffected.
- **Price unit.** If the spike shows `minPrice` is per stack for stackable non-commodities, the stored `min_price` is per unit. The addon then needs the stack size, and the format gains a field. The spike settles this before the importer is finished.

### The overlay (Claude's side)

For a house and item key:
- **Base list:** the newest full price list. Today that is `ladders()` / `allLadders()` / `latest()`, with its time `T`.
- **Capture row:** the newest capture row for the key with `at > T`. If there is none, the base list is unchanged.

Given a capture row (`min`, `qty`, `at`):
- **Higher cheapest price.** Steps priced below `min` are dropped: they sold or expired. If no remaining step equals `min`, a step `{ price: min, quantity: unknown }` is added at the bottom.
- **Lower cheapest price, or an item missing from the base list.** A step `{ price: min, quantity: unknown }` is added at the bottom.
- **Equal price:** the list is unchanged.
- **"Not listed now."** A `full` capture newer than `T` that has no row for a key in the base list means the key is not listed now. A `partial` capture never means that.
- **Unknown quantity.** It is a distinct value, never a number pretending to be one:
  - **`get_item_prices`:** `low` uses the overlay; quantity is shown as `"unknown at <price>; <total_qty> listed in all"`.
  - **`find_auction_deals`:** `quantity_at_price: "unknown"` and `listed_in_all: <total_qty>`.
  - **Cost walks** (`plan_profession_leveling`, `find_crafting_profit`): an unknown-quantity step counts as 1 unit. *Claude's call:* this never overstates supply.
- **Medians, the 7-day baseline, history and stability:** unchanged. They read full price lists only.
- **`prices_from`:** when an overlay applied for the house, it reads `"cheapest prices from <in-game scan by X | another addon's AH scan seen by X | searches by X>, <n> min ago; other prices from <existing label>"`.
- **`get_auction_houses`:** gains `last_cheapest_capture { at, character, coverage, items }`.
- **Call-time import:** the importer that already runs when a tool is called also picks up captures.

### Tray

The existing watcher already imports on save-file change, so no new trigger is needed. The log line for captures reads:
`Imported in-game cheapest prices · Horde (114) · 19,741 items · 3 min old`
For a partial capture it adds `(partial)`. It is ASCII-safe, built in `tray.ps1` as today.

### Settled after the builder check (Claude's calls)

- **Order of work.**
  - First, a small test build of the addon. It only records raw browse rows and logs what the `SendBrowseQuery` hook saw (caller blank or not, our own or not). The user runs it at the AH (spike checks below).
  - Meanwhile, the Node side is built: parsing, key mapping, overlay and tools. It doesn't depend on the spike.
  - The addon's window, minimap button and own scan are built after the spike.
- **If the hook doesn't see other callers' queries** (dropped after the spike):
  - The planned fallback was: a visit is `full` when browse results reached `HasFullBrowseResults()` and the rows seen cover at least 80% of the item keys mappable to `<itemId>` in the house's newest base list, and our own scan steps aside on a browse result event that doesn't answer our in-flight request.
  - **Dropped.** The in-game test showed the hook sees AuctionDetonator's and the Blizzard UI's queries, so whether a query was blank is always known. The fallback would have done harm: any search reaching its last page, our own scan stopped by a search after most pages, or a sniff cut short late would pass 80% and become `full`, wrongly making up to a fifth of plain items "not listed now". A capture is `full` only when the addon recorded a blank query's results reaching the last page. A partial capture has no `fullSource`: its source is "searches".
- **"Not listed now"** applies only to base-list keys a capture row could have mapped to: keys that are exactly `<itemId>`, for items with no bonus-id keys in the house. Suffix gear, bonus-id gear and pets are never reported as unlisted because a capture lacks them.
- **Base time `T` is per endpoint.**
  - A key in the base list uses the time of its own endpoint's current source (`main` or `commodities`, via the existing `currentSources`).
  - A key in neither base list (a new item) gets a capture row added only if that row is newer than both endpoints' current sources.
- **Storage.** Each row stores its capture's `coverage`. The overlay only uses captures newer than the base list, so the Node side keeps capture rows for 48 h. The addon's `keep` default stays 3, counted separately for full scans and for captures.
- **Price unit.** The importer is built assuming `minPrice` is per unit. If the spike shows per-stack prices for stackable non-commodities, adding a stack-size field is a follow-up. Most stackables on the AH are commodities, where the price is per unit.
- **Deals with unknown quantity.** An overlay step qualifies on price alone, ranked by discount as today. The output has `quantity_at_price: "unknown"` and `listed_in_all: <total_qty>`, and `deeper_steps` counts only known steps.

### Learned gear-version table (added 2026-11-15, after the in-game test; decided by the user)

The in-game test settled the gear question:
- **What the test showed:** a full AuctionDetonator sniff gave 19,951 browse rows for 6,317 items. 15,086 of those rows (1,452 items) have a non-zero `itemSuffix`, and every one of those items is keyed by bonus id in Blizzard's data.
- **The ids form a fixed table, not an offset:** comparing price and quantity shows browse suffix 14310 ↔ Blizzard bonus 12730, 14299 ↔ 12720, 14300 ↔ 12718, 14301 ↔ 12719, and so on. Only 48 suffix values were in use.

The importer learns this table and uses it, so random-stat gear also gets cheapest prices.

- **Learning:**
  - **When it runs:** on each `full` capture whose end is within 60 minutes of the house's newest Blizzard `main` snapshot.
  - **Votes:** each suffix row (suffix ≠ 0, not a pet) votes `suffix → b` when exactly one of the item's keys has the form `<itemId>:<b>` with a single bonus id, and that key's Blizzard ladder has cheapest price = the row's `minPrice` and total quantity = the row's `totalQty`.
  - **Acceptance:** a suffix's mapping is accepted with at least 3 votes, where the winning bonus id has at least 90% of that suffix's votes.
- **Storage:**
  - The table is one meta entry, `suffix_bonus_map`: JSON `{ "<suffix>": <bonus> }`, global since the ids are game data.
  - Newly accepted entries are merged in. An existing entry is replaced only by a newly accepted, different mapping.
- **Use:** applies to every capture, the learning one included, after learning.
  - A suffix row with a known mapping `b` maps to `<itemId>:<b>`, unless the item has keys and only multi-bonus keys contain `b`. In that case it is set aside as `bonus`.
  - Suffix rows without a known mapping stay set aside as `suffix`.
  - Plain rows (suffix 0) for items with bonus-id keys stay set aside as before.
- **"Not listed now"** still never applies to `<itemId>:<bonus>` keys. That is conservative, because a full capture may lack a version whose suffix has no known mapping.
- **Import result:** gains `learned: number` (new or changed table entries in this import). It isn't shown in the tray.

### Spike checks (in game, before the addon's window, button and own scan are built)

1. Browse row fields and types on Forever. Does `itemKey.itemSuffix` exist?
2. Does `hooksecurefunc(C_AuctionHouse, "SendBrowseQuery", …)` see the AH UI's and AuctionDetonator's calls?
3. Is `minPrice` per unit or per stack for a stackable non-commodity? Compare a known item with Blizzard's list.
4. Do `ADDED` events arrive while another addon pages, and does our capture count match AuctionDetonator's "Scan done: N items"?
5. How long does our own cheapest scan take, and does it disturb AuctionDetonator?
6. Does the dock position work with `AuctionHouseFrame` on Forever?

## Decided by the user

- The full scan stays but runs on demand only.
- The cheapest scan is the main in-game data.
- By default it is recorded from other addons' (and the user's) searches, with an option to run it ourselves.
- A small WF window next to the AH (not the settings page).
- A minimap button. Right-click sends, with a guard when nothing is unsent.
- Claude's side lays cheapest prices over the full list (approach A).

## Claude's calls

- Our own cheapest scan on AH open is off by default, so it doesn't fight AuctionDetonator's sniff.
- Our scan stops (does not pause/resume) when another search is seen.
- One capture record per AH visit, newest row per item.
- Cheapest captures never feed history or medians.
- Gear with random suffixes or bonus-id versions is set aside, counted, and kept raw. Pets are skipped.
- An unknown-quantity step counts as 1 unit in cost walks.
- `/wf` toggles the window, `/wf status` prints the status block, and `/wf cheap` runs the cheapest scan.
- Right-click on the window title re-docks it. The window reopens with the AH if it was open last time.
- Save format version 2, still reading version 1 tables.
- Our own minimap button code, no LibDBIcon.
- Everything under "Settled after the builder check": a test build first while the Node side is built, the fallbacks if the hook is blind (dropped once the spike showed it isn't), "not listed now" only for mappable keys, per-endpoint base time, 48 h capture retention, per-unit prices, and deals that qualify on price alone.

## Left to the builder

- Frame layout details, fonts, and the minimap icon texture.
- Exact SQL and indexes beyond the ones named.
- How set-aside counts appear in the import summary.
- Exact chat wording, within the lines given.
- Test structure: fengari tests for the pure Lua parts (capture aggregation, encoding, blank-query check, settings), and Node tests for parsing, key mapping, overlay and tool output.
