# In-game AH scan companion addon — design

Date: 2026-11-15

## Intent

The user trades in town: levels professions, sells on the AH, and looks for listings posted well under their usual price. Blizzard's API publishes a snapshot about once an hour, so while they stand at the auctioneer, the prices Claude sees can be up to an hour old. Underpriced listings often get bought within minutes.

A small addon scans the AH in game. A few seconds later the scan is in our database, so questions ("what's Thorium Bar going for?") and deal-finding ("anything posted way under value right now?") use prices from moments ago.

The project is published on GitHub. The addon and importer must work for any downloader, not only on the author's machine.

## Goals

- In game: opening the AH starts a full scan automatically, at most once per 15 minutes (the game's limit). `/wf scan` starts one by hand.
- `/wf send` saves and reloads the UI, which writes the scan to disk. The tray imports it within seconds and logs a line.
- Every auction tool (`get_item_prices`, `find_auction_deals`, `get_price_history`, `plan_profession_leveling`, `find_crafting_profit`, `get_auction_houses`) uses the in-game scan when it is the newest data for that house.
- Tool output says where current prices came from: "in-game scan, 2 min ago" or "Blizzard snapshot, 41 min ago".
- Scans that were never sent with `/wf send` are imported after the next logout or reload. Nothing is lost by forgetting.
- Install: `npm run install-addon` copies the addon into the `_forever_` AddOns folder.

## Non-goals

- No deals, prices or charts in game. The tray design already settled this: prices and deals stay in chat.
- No data flowing from our DB into the game.
- No buying, posting or bidding from the addon.
- No TBC Anniversary or Classic Era support. The addon loads only on WoW: Forever.
- No reading of AuctionDetonator's, Auctionator's or TSM's save files (option 2, rejected below).
- No tray app for macOS/Linux. There, the call-time import (below) still makes scans count.

## Anti-goals

These would make it a failure even if it works:

- A burst of in-game scans in one evening skewing the 7-day baseline that deals and "is this normal?" are judged against.
- An in-game scan keeping Blizzard snapshots from being collected (see the If-Modified-Since pitfall under Constraints).
- A scan imported into the wrong house, for example Horde prices stored as Alliance.
- A scan that makes the game stutter badly or disconnects the player.
- Breaking AuctionDetonator, or fighting with it over the 15-minute full-scan limit.
- Native dependencies, or a general Lua parser dependency, in the Node side.

## Constraints and findings

- **Addons can't send data out.** Their SavedVariables are written to disk only on `/reload`, logout or quit. So `/wf send` = `ReloadUI()`. A reload closes the AH window; the user accepted that ("reload is fine").
- **Save location:** `<WoW>/_forever_/WTF/Account/<ACCOUNT>/SavedVariables/<Addon>.lua`. On the author's machine WoW is at `C:\Program Files (x86)\World of Warcraft` and the account folder is a single one, but downloaders may have several accounts or another install path.
- **Forever uses the modern `C_AuctionHouse` API** (AuctionDetonator's `AHLegacy.lua` only translates for TBC/Era). A full scan is `C_AuctionHouse.ReplicateItems()`, then `REPLICATE_ITEM_LIST_UPDATE`, then `GetNumReplicateItems()` and `GetReplicateItemInfo(i)` (0-based). AuctionDetonator notes "the game gives the copy once every 15 minutes" and that it "may say nothing when it says no". Any addon can read the copy after any addon asked for it.
- **Size.** Blizzard's latest snapshots for the Normal market (2026-11-15 18:17 UTC): house 114 (Horde) 111,526 main + 79,418 commodity listings; 111 (Alliance) 105,122 + 77,901; 117 (Blackwater) 7,192 + 14,183. AuctionDetonator's `lastFullCount` for `US:normal:Horde` is 16,664, which matches the number of distinct items, not listings. **Unverified:** whether `ReplicateItems` on Forever returns all ~190k listings, commodities included, and how long reading them takes.
- **Summaries can be built from price steps.** `summarize()` computes `low`, a quantity-weighted median from the price ladder, `quantity` and a `listings` count. So per item key, `(unit price, quantity, listing count)` tuples carry everything needed. The addon aggregates to that before saving, which keeps the save file small.
- **Variant keys must match Blizzard's.** History is keyed by `variantKey()`: `<itemId>` or `<itemId>:<bonus_lists sorted, joined by ".">`. In game, the bonus ids come from the item link. If a scan's key for "of the Bear" differs from Blizzard's, the two histories split.
- **If-Modified-Since pitfall.** `store.lastModified(house, endpoint)` is the `max(last_modified)` from `snapshots`, and `collectOnce` sends it as `If-Modified-Since`. If game scans were saved as ordinary snapshots with their scan time, a scan at 12:40 would make Blizzard answer 304 for its 12:17 snapshot, which would then be lost for all three houses. Game scans must not feed that value.
- **Ladders are replaced per `(house, endpoint)`** in `saveSnapshot`, and `latest()` marks `listedNow` by comparing against `lastModified(house, ep)`. Both assume one source.
- **Mapping to houses.** `CONFIRMED_SETS` in `src/auction/houses.ts` confirms only Normal = set 2 = houses (111, 114, 117). AuctionDetonator labels its market `US:normal:Horde`. Its `Compat.GetRuleset()` reads the ruleset from the game's `IsRuleActive(...)` checks and notes that Forever has no realms.
- **License.** The repo is MIT. AuctionDetonator is GPL-3.0, so its code can be read to learn how the API behaves but not copied.
- **Slash commands:** AuctionDetonator uses `/adeto` and `/auctiondetonator`. `/wf` was not seen in use by the installed addons.

## Approaches considered

1. **Our own companion addon. CHOSEN by the user.** It does a full scan, saves aggregated listings in a format we control, and the tray/server import it through the existing summary and ladder code. Deal-finding gets real listings and quantities, leveling routes get price ladders, and it works for downloaders without AuctionDetonator. The cost is a Lua addon to maintain across game patches, plus one install step.
2. **Read AuctionDetonator's save file.** Nothing to write in game, and it works today. But it holds only the lowest price per item per scan: no quantities at that price and no ladder for leveling routes. It only helps people who use that addon, and its author says the save format may change. Rejected.
3. **Both, with AuctionDetonator as a fallback.** More to build and test for a modest gain. Rejected for now. It could be revisited if option 1 proves too much friction.

## Design

### The addon (`addon/WoWForeverMCP/` in the repo)

- A `.toc` with `## AllowLoadGameType: forever` and Forever's interface number (16001 today), plus `## SavedVariables: WOWFOREVERMCP_DB`. Pure Lua, no libraries unless one is needed (MIT- or BSD-compatible only).
- **Scan trigger:**
  - On `AUCTION_HOUSE_SHOW`, if 15 minutes have passed since the last full copy, call `ReplicateItems()`.
  - `/wf scan` asks for a scan regardless. If the game refuses, it says so with the wait time.
  - **Passive capture:** on any `REPLICATE_ITEM_LIST_UPDATE`, including one AuctionDetonator asked for, read the copy. So the two addons share the 15-minute limit instead of fighting over it.
- **Reading:**
  - Read in chunks per frame, so the game stays smooth. AuctionDetonator reads 500 per frame.
  - Wait for `hasAllInfo`, with a timeout, as AuctionDetonator does.
  - For each auction take the item id, the bonus ids parsed from the link, count, buyout and bid. Skip auctions with no buyout, matching `summarize()`.
  - Mark each item as commodity or item (for example with `C_AuctionHouse.GetItemCommodityStatus`), so the server can file ladders under the right endpoint.
  - Aggregate per variant key into `(unit price, quantity, listings)` steps.
- **What a scan records:**
  - scan start and end time (server `GetServerTime()`), a scan id, total auctions read and whether the read finished;
  - the **ruleset label** from the game's rule checks (`IsRuleActive("PvPRuleset")`, `"RPRuleset"`, `"HardcoreRuleset"`; none active = normal). Check PvP and RP together, so Roleplay PvP gets its own label (`rp-pvp`), not `pvp`;
  - the region, the character name (for the log and tool output), the player's faction, and the AH's faction (Alliance, Horde or neutral; see House mapping);
  - zone and subzone, the client's interface version and the addon version;
  - the item data, encoded as one compact string per scan (for example `key=price:qty:n,price:qty:n;key=...`). Then the Node side needs only a small purpose-built reader, not a Lua parser.
- **Keeps the last 3 scans**, oldest dropped first, so scans not sent with `/wf send` are imported at the next reload or logout.
- **Chat messages:** "WF: scanning the Horde AH…", then "WF: scanned 16,664 items / 190,944 auctions. /wf send to update Claude". `/wf send` calls `ReloadUI()`. `/wf` alone prints status: last scan time, unsent scans, and seconds until the next scan is allowed.
- **Options panel** (added 2026-11-15 at the user's request; see Options panel below). No other UI.

### Options panel (added 2026-11-15)

The user asked for a settings window reachable from the game's Options → AddOns screen. It holds:

- **Status:**
  - last scan (AH, auctions, how long ago);
  - unsent scans;
  - time until the next full scan is allowed;
  - a **Scan now** button, disabled unless the AH is open;
  - a **Send to Claude (reloads UI)** button.
- **Settings**, saved per account in `WOWFOREVERMCP_DB.settings` (defaults in brackets):
  - Scan automatically when I open the auction house [on]
  - Also record full scans other addons start [on]
  - Chat messages: All / Results only / None [Results only]. *Results only* drops the "scanning…" line and keeps "scanned…" and "cut short".
  - Scans to keep until sent: 1–5 [3]

*(Claude's calls, shown to the user:)*
- The panel uses the modern `Settings` API (`Settings.RegisterCanvasLayoutCategory` + `Settings.RegisterAddOnCategory`), falling back to `InterfaceOptions_AddCategory` if that's missing.
- `/wf options` opens it, and `/wf` keeps working.
- The settings change only when and how chatty the addon is, never what gets sent.
- The status refreshes when the panel is shown and after each scan.

Later captures (bags/bank/mail, sales and purchases, recipe colors, vendor prices; designed separately) add their checkboxes to this panel.

### House mapping

- The server maps a scan to one house id. Ruleset comes first, then the AH's faction:
  - **Ruleset:** the scan's ruleset label maps to a ruleset id (normal → 2, pvp → 1, rp → 3, rp-pvp → 15; the ids come from `get_rulesets`), then to a set through `CONFIRMED_SETS`. No character lookup is needed. WoW: Forever has no realms, and characters are "Name Surname", which the client may not expose.
  - **Faction of the AH:** the neutral (Blackwater) AH is told apart by location (zone or mapID of the goblin towns). Otherwise use the player's faction.
- **Check by overlap:** before saving, compare the scan's items and price steps with each of the set's three houses' latest Blizzard ladders. If the best-matching house disagrees with the mapping, skip the scan and log both. This guards against importing into the wrong house.
- If the ruleset has no confirmed set, skip the scan with a log line ("scan from Roleplay ruleset: no confirmed house set yet") and report it in `get_auction_houses`. *(Claude's call. The builder may use the overlap check to suggest a mapping, but never applies one automatically.)*

### Import (`src/auction/gameScan.ts`, new)

- **Finding the files:**
  - `WOW_DIR` in `.env` (default `C:\Program Files (x86)\World of Warcraft` on Windows, `/Applications/World of Warcraft` on macOS).
  - Then `_forever_/WTF/Account/*/SavedVariables/WoWForeverMCP.lua`, across all account folders. Ignore the `.bak` files.
- **Reading:**
  - Parse the small file format into scans and skip scan ids already imported.
  - Turn each scan's price steps into the summary and ladder shapes, reusing `summarize()` or a sibling that takes steps directly.
  - Save with `source = 'game'`.
  - **Unfinished scans are dropped.** Only a scan whose read finished is imported. A read cut short by a reload, the AH closing or the `hasAllInfo` timeout is skipped, with a log line saying how far it got. It is neither current nor history, so a partial scan can never make items look "not listed now" or bend an hour's median. The addon should treat a few stragglers that never load as finished (it decides how many), so ordinary scans aren't lost to one slow item. *(Claude's call.)*
  - A partially written file (the game is mid-write) fails to parse; retry on the next trigger, without logging that as an error.
- **Triggers:**
  1. **Tray:** a `FileSystemWatcher` on the `WTF/Account` folder (including subfolders, filtered to the addon's file name). Wait about 2 s for writes to settle, then run `node dist/collect.js --import-game`. Use the existing spinner and log line: "Imported in-game scan · Horde (114) · 190,944 auctions · 2 min old".
  2. **Call-time:** every auction tool first stats the save files (cheap) and imports any that changed since the last import. Then a fresh scan counts even if the tray isn't running, and on macOS/Linux.
- Both triggers can run at once. A scan id that's already imported is ignored (insert-or-ignore), so double imports are harmless.

### Storage changes

The current schema assumes one source. The rules the change must keep:

- **Current prices:** for each house and endpoint, the newest observation wins, game or Blizzard, judged by observation time (scan end time vs. `Last-Modified`). The ladder and `listedNow` follow the winner. A Blizzard snapshot fetched after a game scan but published before it does not replace the game scan's ladder.
- **Blizzard polling** stays on Blizzard's own `Last-Modified`. Game scans never feed `If-Modified-Since`.
- **History rows:** game scans are written to `hourly` like any snapshot (at their scan time), so price history shows them.
- **Baselines don't skew:** the 7-day median, `hourlyMedianCV`, the deal finder's `minHours` count and the daily rollup count at most one observation per item per clock hour. When an hour has a Blizzard row, that row is used; otherwise the latest game row in that hour is. So an evening of 6 scans weighs the same as one hour of Blizzard data, and game scans can't make an item look like it has more history than it does.
- **Snapshots** record their source. `get_auction_houses` lists the last game scan per house (time, character, auctions) next to the Blizzard snapshot times.
- **Schema version:** bump it. The existing rule (drop and recreate an older-schema DB) means the author loses the history collected so far. **The builder should migrate in place instead** (add columns or tables). The user has been collecting since 2026-11-14, and the deal finder only started working after a day of history.

### Tool output

- Each tool that reports current prices names the source and age per house: "Prices: in-game scan by <character>, 2 min ago (Horde, 114)" or "Blizzard snapshot, 41 min ago". It also adds "next Blizzard prices due ~13:17", as today.
- `find_auction_deals` says when its listings came from an in-game scan. That's the case the user cares about: "posted under what they should be" right now.

### Install (`npm run install-addon`)

- It finds `<WOW_DIR>/_forever_/Interface/AddOns` and copies `addon/WoWForeverMCP` there, replacing an older copy of the same addon. It prints what it did.
- If no WoW install is found, it says to set `WOW_DIR`.
- The tray's **Uninstall…** item and the README's "Stop or uninstall" section also remove the addon folder. They leave its SavedVariables file, which is the user's data, and say where it is.
- The README gets a "Live prices from in game" section: install, the `/wf` commands, the reload step, and what's imported.

## Decided by the user

- Purpose: up-to-the-minute prices while in town doing professions and selling, for questions and for catching listings posted under value.
- Approach 1: our own companion addon.
- The reload step (`/wf send`, which closes the AH window) is fine.
- The playback was accepted as written: automatic scan on AH open plus `/wf scan`, passive capture of other addons' scans, no in-game UI beyond chat lines, the tray file watch plus a check when tools are called, house mapping via the confirmed sets, newest-wins current prices with an unskewed baseline, source and age in tool output, and `npm run install-addon`.

## Claude's calls

- The addon's name (`WoWForeverMCP`), its slash command (`/wf`), and keeping the last 3 scans.
- Aggregating to price steps in game, plus a compact string format in place of a Lua parser on the Node side.
- The overlap check before saving, and skipping scans from unmapped rulesets.
- Ruleset taken from the game's rule checks, not from a character lookup.
- Dropping unfinished scans entirely.
- The one-observation-per-hour rule for baselines, preferring Blizzard rows.
- Migrating the schema in place instead of dropping history.

## Left to the builder

- **First, spike `ReplicateItems` on Forever:**
  - Does it return all ~190k auctions, commodities included?
  - How long does reading take, and how big does the save file get?
  - If commodities are missing, or the read takes too long to be usable, **stop and bring that back to the user** before building on it.
- How the neutral AH is detected in game, and how the commodity/item flag is obtained.
- Confirm that variant keys from item links match Blizzard's `bonus_lists` keys. Check against an item with a random suffix seen in both.
- The exact storage change that satisfies the rules under Storage changes.
- How the tray runs the import (a new `collect.js` flag or a separate entry), and its log wording.
- Tests: format round-trip, house mapping (including the overlap mismatch), newest-wins, If-Modified-Since unaffected, and the one-per-hour baseline.
