# Sell speed, the profit record, inventory, recipe colors and vendor prices — design

Status: draft for the user's approval (2026-11-16). Built in three stages; stage 1 gets its own plan first.

## Intent

The user crafts and sells on the auction house (AH) and flips underpriced listings. They want Claude to:

1. **Write reports and history** on items or groups of items ("how have ores moved this month").
2. **Keep a profit record**: what they sold and bought, and what they actually made.
3. **Pick what to craft and sell** for the most profit, from their professions, what they can make and the AH.

The sales data serves both pricing/flipping and the profit record (user: "both").

The tools that exist today cover part of this:

- `get_price_history`: one item; hourly points for 14 days and daily ones kept forever.
- `find_crafting_profit`: ranks known recipes by product low x 95% x crafted quantity minus cheapest reagent lows, with a 7-day median.

What's missing is whether a thing actually sells, what the user already owns, and their real results. `find_crafting_profit`'s own note says it: "Blizzard provides no sales data; resale speed is unknown."

## Goals

- **Stage 1 — sell speed and the profit record**
  - A market-wide estimate of how fast each item leaves the AH, from hourly Blizzard snapshots compared auction by auction.
  - The user's own AH record: posts, sales, purchases, expiries and cancels, on every character.
  - A profit-record tool. Group reports over several items. A sell-speed figure in the crafting, price and deal tools.
- **Stage 2 — inventory**
  - Bags, bank and mailbox contents of every character.
  - Crafting picks and leveling plans count what's owned. What's on alts is listed separately.
- **Stage 3 — recipe colors and vendor prices**
  - Real skill-up colors from the profession window feed leveling plans.
  - Real vendor prices from vendor windows feed reagent costs.

## Non-goals

- Tracking crafts or which mats a craft used. The user picked market-value costing (A), so no craft log.
- Reports saved to files or sent on a schedule. Claude writes reports in chat from the tools; it can already publish one as a page when asked.
- The Claude-to-game shopping list. That's a separate design, after this one.
- Guild bank, void storage and equipped gear in inventory.
- Telling a sale from a cancel in the market estimate, or counting listings bought between two snapshots. Blizzard's data can't do either.

## Anti-goals

- **No "sold" where the data only says "left the AH".** The market estimate is always labelled "left the AH" and called an estimate, never a sales count.
  - Cancels push it up.
  - Listings bought within one snapshot gap of being posted never show in it, which pushes it down. For busy commodities, that can be most of the volume.
  - So it is neither an upper nor a lower limit. The labels say both effects.
- **No overstated profit.** When a sale has no known cost, it says "no known cost". It never quietly counts it as free money in a total that looks complete.
- **No owned mats priced at zero.** Owned mats are worth what they'd sell for. Otherwise the picks push the user to burn ore that's worth more sold raw.
- **No pretending an alt's bank is in your bags.** Alt items are always listed apart from the crafter's.
- **Nothing that breaks or slows the hourly collect.** The auction-by-auction comparison runs in the collector worker and must not delay or fail the price save.
- **Nothing that changes how the in-game cheapest scan or full scan behaves.**

## Constraints and findings

- **Snapshots carry what the estimate needs** (checked 2026-11-16 on Horde, house 114):
  - Every auction has a unique `id` and a `time_left`.
  - Main: 102,646 auctions, with keys `id, item, buyout, quantity, time_left`.
  - Commodities: 71,993 auctions, with keys `id, item, quantity, unit_price, time_left`.
  - `time_left` values seen: SHORT, MEDIUM, LONG, VERY_LONG.
- **Time-left buckets are assumed to match retail:** SHORT < 30 min, MEDIUM 30 min–2 h, LONG 2–12 h, VERY_LONG 12–48 h. This is unverified on Forever. Stage 1 must check it, by following auction ids across a day of snapshots.
- **Only summaries are stored today.** `summarize()` turns each snapshot into per-item low/median/quantity and price ladders, and the raw body is dropped. The comparison needs the previous snapshot's auctions kept per house and endpoint, and it starts from the day it ships.
- **Collection runs in a worker thread** (`collectorWorker.ts`), on its own DB connection. Bodies are about 10 MB.
- **Snapshots update about hourly**, but the server may be off for hours. The gap between two compared snapshots varies.
- **Addons can't write files or use the network.** Captures reach the server through SavedVariables, written on /reload, logout or exit, then sent with `/wf send` or the minimap right-click, as today.
- **The save format is `WOWFOREVERMCP_DB` version 2.** An old v1 addon resets the data when it sees another version. The server accepts formats {1,2}.
- **In-game AH mail is readable without taking it** (modern API, to be confirmed in game):
  - `GetInboxHeaderInfo(i)` gives the sender, subject, money and daysLeft.
  - `GetInboxInvoiceInfo(i)` gives the invoice type (`seller`/`buyer`), item name, other player, bid, buyout, deposit, consignment (the AH cut) and count.
  - Expired and cancelled mail are recognised by subject, using the game's own subject formats (`AUCTION_EXPIRED_MAIL_SUBJECT`, `AUCTION_REMOVED_MAIL_SUBJECT`). Their attached item gives an item link.
  - A sale mail names the item only by name.
- **Item names map to ids** through `ItemNames.find` (Blizzard plus cache) on the server. In game, the addon's own post records map names it has posted.
- **Vendor prices exist partly.** `ItemNames.vendorPrice` gives Blizzard's purchase price, and craft tools mark reagents priced this way as `vendor_estimated`. Blizzard sets a purchase price even for items no vendor sells, so it's only an estimate.
- **Recipes and skill thresholds come from ZugZugDB** (`RecipeBook`). Known recipes come from the Blizzard profile API.
- **Characters are "Name Surname" on Forever, with no realm.** The Blizzard profile API needs both names (`characterSlug`). The server knows one default character (`WOW_CHARACTER_NAME`, `WOW_CHARACTER_SURNAME`). The addon records only `UnitName("player")`, the first name.
- **Earlier rules still hold:**
  - Lua 5.1: no goto, no `//`, numbers via `%.0f`.
  - The tray script stays ASCII.
  - The repo is MIT, so no AuctionDetonator code.

## Approaches considered (the user picked 2)

1. **One build for everything.** One consistent design, but the longest wait. Every week of waiting is a week of sell data lost, since the estimate only counts from the day it ships.
2. **One design, built in three stages (picked).** The estimate starts counting soonest, the most useful parts arrive first, and each stage is checked in game before the next. Costs three build-and-install rounds.
3. **Server estimate first, all addon captures later.** Starts counting a little sooner. But the profit record waits on the addon anyway, and mail is the easiest capture.

The user also decided two things:

- Sell speed uses **both** the market estimate and their own record.
- Profit uses **market value at the time of sale** (A), not tracked real costs (B).

## Design

### Stage 1a — the market estimate ("left the AH")

**Comparison.** In the collector worker, after a new snapshot of a house and endpoint is saved, compare it with the previous snapshot of the same house and endpoint, by auction id:

- An id in the previous snapshot and missing now is **gone**.
- A commodity id still present with a smaller quantity is a **partial buy**. That's a definite sale, since a commodity listing can't be partly cancelled. Count the quantity drop as sold.
- A gone auction **left early** when its previous bucket's minimum time left is longer than the gap between the two snapshots' data times. Then it can't have expired, so it was bought or cancelled.
  - Bucket minimums: SHORT 0, MEDIUM 30 min, LONG 2 h, VERY_LONG 12 h.
  - Example: with a 1 h gap, gone LONG and VERY_LONG auctions left early, and gone SHORT and MEDIUM ones might have expired.
- Other gone auctions count as **left late** (likely expired, or sold near the end).
- **Skip the comparison** when the gap is over 48 h, the longest auction. Also skip when there's no previous snapshot. Either way the previous-auctions record is still replaced.

**Per interval and item key** (same variant key as `summarize()`), store:

- the house, endpoint, item key, data time and gap;
- early-left quantity and listings;
- late-left quantity and listings;
- partial-buy quantity;
- the quantity listed at the previous snapshot.

Main and commodity keys stay separate, as in the other tables.

**Early-left at what price.** Also store the quantity of early-left auctions priced at or under that item's previous-snapshot median. Cheap listings leaving early are the best sign of sales, so the tools can show both figures.

**Previous auctions.** Keep one record per house and endpoint: the snapshot's data time plus each auction's id, item key, quantity, unit price and time-left bucket. The encoding is the builder's choice; a compact blob per house and endpoint is fine. It's replaced on every new snapshot and survives restarts.

**Retention.**
- Interval rows follow the hourly retention (`AH_HOURLY_DAYS`, default 14).
- A daily rollup per item key follows the daily retention (default forever), the same way price history rolls up.

**Reading it.** One figure per item key over a window (default 7 days):

- `left_per_day`: early-left quantity plus partial buys, divided by the hours covered, times 24. Hours covered count only intervals that were compared.
- `left_share`: early-left divided by (early-left plus late-left). That's the share of listings that went before they could expire.
- `days`: distinct days with compared intervals.

The labels always say "left the AH: an estimate. Cancels count in it, and listings bought within an hour of posting don't."

### Stage 1b — the user's own AH record (addon)

The addon records three things:

- **Posts.** Hook `C_AuctionHouse.PostItem` and `C_AuctionHouse.PostCommodity`. Record:
  - the time, character and item (id, link, raw item key);
  - quantity, unit price and duration;
  - the deposit, from the game's deposit calculation at post time.
  The auction id comes from `AUCTION_HOUSE_AUCTION_CREATED` where the client gives it.
- **Mail.** When the mailbox is open, on `MAIL_INBOX_UPDATE`, read every AH mail's header and invoice, without taking it. Record:
  - sold: item name, buyer, price, deposit returned, AH cut, count;
  - bought: item name and link, seller, price, count;
  - expired and cancelled: item link and count.
  Sent time = now − (30 days − daysLeft). An AH mail lasts 30 days; confirm on Forever.
- **Open listings.** When the game sends the owned-auctions list (`OWNED_AUCTIONS_UPDATED`, after the player opens the AH's Auctions tab), record each listing's id, item, quantity, price, time left and status. The addon never sends this query itself.

**Dedupe, one entry per mail.** The same mail is seen on every mailbox open, and identical mails are normal: one buyer taking five equal stacks sends five mails that match on every field.

- A mail's group is the account, character, kind, item name, count and money. Its sent time is kept to the second; it drifts only by seconds between reads.
- Merging a read matches each mail to the nearest stored mail of its group within 5 minutes. An unmatched mail is a new entry.
- Five equal stacks are five entries. Two identical mails 10 minutes apart stay two. Drift never splits one mail.
- The addon and the server use the same rule. (This replaced 10-minute keys with counts during planning, since adjacent keys could merge two real mails.)

**Which AH.** Posts and owned listings record the open AH's faction, the same way captures already do. A sale, expiry or cancel takes its house from the post it matches. Without a match, it uses the character's faction house.

**Matching a sale to its post** (server): the same character and item, the post before the sale, and a count that fits, oldest post first. The match gives:

- how long the listing took to sell;
- the lost deposit for an expiry;
- the item id when a sale mail gives only a name.

When nothing matches, the server falls back to `ItemNames.find` for the id, and the time to sell is unknown.

**Retention in the addon.** Records stay until sent. After a send, posts older than 48 h and mail older than 31 days are dropped. The addon also caps posts and mail entries; the builder sets sensible caps, and the oldest entries go first.

**Save format.** Add `posts`, `mail` and `owned` to `WOWFOREVERMCP_DB` and keep `version = 2`. The keys are additive, which avoids the v1 reset trap. The builder confirms the current server's parser ignores unknown keys, and tests both directions.

**Window and settings.** The WF window gains one line: "Sales record: N new since last send". Settings gain a "Record my auctions and AH mail" box, on by default.

### Stage 1c — storage and tools (server)

**Storage.**
- Import posts, mail and owned listings in the game import, alongside captures.
- Store sales, purchases, expiries and cancels per character, kept forever, deduped as above. Store posts too.
- Owned listings are a current view: replaced per character on each import that has them.

**The user's characters.** A new setting, `WOW_CHARACTERS`, lists them as "Name Surname, Name Surname". The default character is always included.

- The addon also records the surname when the client exposes one; a spike check confirms this. When it does, characters seen in saves are added to the list on their own.
- Records are keyed by the account folder and the first name, so two accounts' same-named characters never merge.
- A first name with no surname still has its sales, buys and listings counted. Only its recipes are unknown, so its crafts cost as "no known cost" unless a listed character knows the recipe.

**Per house.** Costs, sell speed and the "yours" figures are per house, the house of the sale. Pooling houses would mix different markets.

**Cost of a sale** (the user picked A, market value at the time of sale):

- **A flip:** the same character, or any of the user's characters, bought the same item before the sale and within 14 days. Cost = what was paid, oldest purchase first.
- **A craft:** the item is the product of a recipe known to one of the user's characters. Cost = the reagents' market value on the sale day, from that day's median in price history.
  - Vendor reagents use vendor prices: Blizzard's estimate in stage 1, real vendor prices after stage 3.
  - If several recipes make it, use the cheapest.
- **Neither** (farmed or looted): no known cost. Totals show "profit where cost is known" separately from "sales with no known cost".

**New tool `get_sales_record`.**
- Arguments: days (default 7), an item filter, a character (default: all, with alts named), and grouping (item, day or character; default item).
- Returns:
  - sold count, gross, AH cut, net received;
  - spent on purchases, deposits lost;
  - estimated cost and estimated profit;
  - per-item rows, each with its cost method (paid, mats, or none);
  - the share of the user's listings that sold, and the median time to sell;
  - open listings now, with how old the owned-listings view is.

**New tool `get_market_report`.**
- Arguments: up to 25 items (ids or names; Claude finds groups like "ores" with `search_items`), days (default 30), house.
- Per item:
  - the low and median now;
  - the median at the start of the window and its % change;
  - the min and max of the daily medians;
  - average daily quantity listed;
  - `left_per_day` and `left_share`.
- It also returns a short totals block. Claude writes the report.

**Sell speed in existing tools.** `get_item_prices`, `find_auction_deals` and `find_crafting_profit` gain a `sells` field per item:

- `{ source: "yours" | "market", per_day, share, days, note }`.
- "yours" is used when the user's own record has at least 3 listings of that item in the last 30 days. Otherwise it's "market".
- `find_crafting_profit` keeps ranking by profit and shows `sells` beside it. Its note no longer says resale speed is unknown.
- The tools' descriptions mention the field.

### Stage 2 — inventory on every character

**Capture (addon).**
- Bags: on login and `BAG_UPDATE_DELAYED`, throttled.
- Bank: on `BANKFRAME_OPENED`, and on changes while it's open. Include the reagent bank if the client has one.
- Mail: on `MAIL_INBOX_UPDATE`, read attachments; this shares the mail read in stage 1b.
- Each location is a snapshot of item key and count per character, stamped with when it was seen. Only locations seen since the last send are saved.

**Storage.** The newest snapshot per character and location replaces the old one. History isn't kept.

**New tool `get_inventory`.**
- Arguments: an item filter and a character (default all).
- Returns per item: the counts per character and location, how old each location's snapshot is, and the market value.

**Crafting and leveling.** `find_crafting_profit` and `plan_profession_leveling` mark reagents as one of:

- "on hand": the crafter's bags, bank and mail;
- "on alts": other characters, named;
- "to buy".

Owned mats still cost their market value in profit, so the ranking doesn't change. The tools add "gold needed": the cost of only the to-buy part. The leveling plan's shopping list subtracts on-hand mats, and lists on-alt mats as "mail from <alt>".

### Stage 3 — recipe colors and vendor prices

**Recipe colors.**
- When the profession window updates, read each known recipe's difficulty (orange, yellow, green or gray) with the character, profession and skill level.
- `plan_profession_leveling` uses the real color at the current skill when it has one, and ZugZugDB thresholds otherwise.
- It says which it used.

**Vendor prices.**
- On `MERCHANT_SHOW`, read each item's price, stack size and limited stock, with the vendor's name and zone. Items bought with currency or other items are skipped.
- Stored as the cheapest price per item, with the vendor.
- Craft and leveling tools use it before Blizzard's estimate, and mark it `vendor` rather than `vendor_estimated`. `get_item` lists known vendors.

## Review focus (for the plans)

- **A server that was off for hours:** a long gap must not count expiries as early leaves. Over 48 h, skip.
- **Two characters selling the same item on the same day:** dedupe and post matching mustn't merge them.
- **The same mail seen across many mailbox opens, with daysLeft drifting:** no duplicates.
- **A sale with no post record** (posted before the addon was installed): it still counts. Time to sell is unknown, and the id comes from its name.
- **A reagent with no price on the sale day:** the craft cost is partial and must say so, not under-count silently.

## Spike checks (in game, before stage 1b's addon code is built)

1. The sale, buy, expired and cancelled mails: their invoice fields and subjects on Forever, and whether daysLeft starts at 30.
2. Whether the post hooks fire for the Blizzard UI's post button, and whether `AUCTION_HOUSE_AUCTION_CREATED` gives an id.
3. Whether `OWNED_AUCTIONS_UPDATED` fires when the Auctions tab opens, and what `GetOwnedAuctionInfo` returns.

4. Whether the client exposes the character's surname to addons.

Server side: follow a few auction ids across a day of snapshots to confirm the time-left bucket boundaries.

**If a check fails,** stage 1 still ships, with less:

- **No invoice data:** sales come from the mail subject and money alone. The AH cut and the returned deposit are unknown and say so; net received is still right.
- **No post hooks:** sales and expiries still count, so the share sold still works from mail. Time to sell and lost deposits are unknown.
- **No usable mail at all:** stage 1 ships 1a and `get_market_report`. Claude comes back to the user before building the rest of 1b and 1c.
- **No owned-auctions event:** open listings are left out.

The plan puts the spike first, as a gate, and plans each fallback with its path.

## Decided by the user

- Sales data serves both pricing/flipping and the profit record.
- Inventory covers every character, with alts listed separately.
- Sell speed uses both the market estimate and the user's own record.
- A sale's cost is market value at the time of sale (A).
- Built as one design in three stages, starting with sell speed and the profit record.

## Claude's calls

- Owned mats cost their market value; "gold needed" is shown separately.
- Count only "left early" auctions, using time-left bucket minimums against the gap. A commodity partial buy counts as a sale.
- Skip comparisons over a 48 h gap.
- A flip is a purchase of the same item within 14 days before the sale, oldest first.
- A crafted item is costed from the cheapest known recipe at that day's median.
- A sale with no known cost is reported apart, never as free.
- "yours" sell speed needs at least 3 of the user's listings in 30 days.
- The save format stays version 2, with additive keys.
- `get_market_report` takes up to 25 items; groups are found with `search_items`.
- The owned-auctions list is read only when the game sends it.
- Reports are written by Claude in chat; nothing is scheduled.
- Settled after the builder check:
  - The estimate is labelled an estimate. It isn't called an upper limit, since it misses fast sales.
  - Mail dedupe keeps one entry per mail, matched by nearest time, so equal stacks aren't merged.
  - The user's characters come from `WOW_CHARACTERS`, plus surnames the client exposes.
  - Records are per house, with a house taken from the AH that's open.
  - Each spike check has a fallback, so stage 1 never stalls on one game behaviour.

## Left to the builder

- The previous-auctions encoding, and the table and column names.
- Throttling of bag reads, and the addon record caps.
- How the rollup slots into the existing daily rollup.
- Exact tool output field names beyond those named here.
