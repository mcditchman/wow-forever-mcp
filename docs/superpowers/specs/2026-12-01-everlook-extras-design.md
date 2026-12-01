# More EverlookDB data in the MCP: NPC finder, quest filters, learnable recipes in leveling, server status, enchants

Date: 2026-12-01 · Status: approved (builder check done; calls marked "Claude's call")

## Why

The server now reads EverlookDB (see `2026-12-01-everlookdb-design.md`). EverlookDB has more data than the server uses, and some of it fills real gaps:
- There is no way to search NPCs ("where's a Blacksmithing trainer", "who sells Flux").
- Quest search only matches name and zone; you can't ask for "level 25 quests in Stranglethorn" or "quests that give Thorium Brotherhood rep".
- `plan_profession_leveling` only routes through recipes the character already knows, so it can't say "learn this at the trainer, it saves gold".
- There is no way to see whether servers are up or a patch is rolling out.
- There is no enchant lookup.

The user picked these five from a list of EverlookDB endpoints and chose (a) to include recipe items listed on the AH as well as trainer recipes, and (b) approach C for leveling (below).

## Goals

1. `find_npc`: search NPCs by name, zone, service, profession/class trained and goods sold.
2. `find_quest`: add level-range, faction and reputation filters, answered from EverlookDB's quest table.
3. `plan_profession_leveling`: may add unlearned recipes (trainer or AH-listed recipe item) to the route when they lower the total cost including their price, with explicit learn steps.
4. `get_server_status`: server state, patch roll-out, client build and auction freshness per region.
5. `find_enchants`: search enchants by name, slot, stat and skill, with reagents, skill levels and where they're learned.

## Non-goals

- EverlookDB's own auction data (prices, sales estimates, best sellers) — not chosen.
- News, tooltips, dungeon NPC lists, reputation/profession pages — not chosen.
- Recipe items sold only by vendors or that only drop: not considered in leveling (no reliable price or availability).
- Pricing where a recipe item vendor is, or routing the player to trainers.

## Anti-goals

- No `/api/v1/search` or `/api/v1/query` (robots.txt disallows `?q=`); searches run locally over downloaded tables.
- A leveling route must never be worse than today's known-recipes route: learning is only added when it lowers the total.
- No change to existing tool names; `find_quest` keeps its current parameters and output fields, adding new ones.

## Constraints (checked live on 2026-12-01)

- Tables (`/downloads/<name>.json`, `{build, data: [...]}`) via `EverlookDb.table()`, same 7-day cache and validation as today. New table names: `npcs`, `quests`, `enchants`.
- `npcs` (10,557 rows): `id, name, title, level, maxlevel, zone, type, classification, services` (comma list; values seen: quests, vendor, trainer, repair, flight master, innkeeper, stable master, auctioneer, banker, battlemaster, tabard vendor, guild charter, spirit healer), `trains` (profession or class, e.g. "Blacksmithing", "Rogue"), `sells` (comma list of goods, e.g. "Leatherworking patterns, Enchanting formulas"), `teaches`, `tameable`, `family`, `url`. 8,355 have a zone; no faction or coordinates (those are on the NPC page, via `get_npc`).
- `quests` (6,855 rows): `id, name, level` (0 = unknown; 6,056 known), `reqlevel, maxlevel, zone, zone_id, faction` ("alliance" | "horde" | ""), `giver, giver_id, ender_id, reputation` (e.g. "Thunder Bluff +100", comma list), `xp, money, rewards, type, repeat, chain, next, previous, url`.
- `enchants` (551 rows): `id, name, effect, slot, profession, skillrank, yellow, green, gray, reagents, reagent_ids` ("10940:1,..."), `learn` (e.g. "trainer"), `spell, spell_id, temporary`, stat columns (`sta, agi, str, int, spi, armor, ...`), `url`.
- `spells` (already downloaded): profession spells have `skill, skillrank` (learn level, orange from here), `yellow, green, gray, source` ("trainer", "recipe", "trainer, recipe", "quest", "auto", ...), `train_cost` (copper), `recipe` (item id of the recipe item that teaches it, 0 if none), `reagent_ids` ("itemId:qty,..."), `creates` (item id), `yield`.
- `/api/v1/status`: `{ pill: {kind, level}, newest: {version}, regions: [{ region, kind ("up"…), level ("green"…), version, build, new_build, groups_down: [], since, auctions: {...}, players: {...} }], updated }`.
- Approach C costs extra `planRoute` runs per call (one per candidate per round); `planRoute` is in-memory and fast.

## Approaches considered (leveling with unlearned recipes)

- A. Amortise the learn cost inside the per-point greedy planner. One pass, but the amortisation is a guess and a wrong guess picks the wrong recipe.
- B. Keep today's route and list "learn X to save Y" suggestions separately. Simple and honest, but the main route never uses the learned recipes.
- **C. Iterative addition (picked by the user).** Plan with known recipes; for each learnable candidate, re-plan with it added and measure total cost including its learn price; add the one with the biggest saving; repeat until nothing saves. The route contains explicit learn steps and its total includes them.

## Design

### Client (`src/everlook.ts`)
- `table()` gains `npcs`, `quests`, `enchants` with row types `NpcRow`, `QuestRow`, `EnchantRow` (fields above). `SpellRow` gains `source: string; train_cost: number; recipe: number; reagent_ids: string; yield: number`.
- `status()` → the parsed `/api/v1/status` JSON (not cached; it changes by the minute), via the existing `getJson` so errors name EverlookDB.

### `find_npc` (new tool, `src/finders.ts`)
- Params: `name?`, `zone?`, `service?` (free text matched against the services list, e.g. "trainer", "innkeeper", "flight master"), `trains?` (profession or class), `sells?` (text matched in `sells`), `limit` (default 25, max 100). At least one filter required.
- Case-insensitive substring matching; all given filters must match. Exact-name matches first, then by name.
- Returns `{ total, npcs: [{ id, name, title?, level?, zone?, services?, trains?, sells? }], note }`, the note saying the table has no faction or coordinates and to use `get_npc` for map spots and hostility.

### `find_quest` (changed)
- New optional params: `min_level`, `max_level` (against `level`, falling back to `reqlevel` when level is 0), `faction` ("alliance" | "horde"; quests with an empty faction match both), `reputation` (substring of the `reputation` column).
- Source: EverlookDB's quest table, which is read from the WoW Forever game client (the downloads hold game data only; classic-db estimates appear only on record pages), so every row is a Forever quest. Name and zone match as today (substring, case-insensitive). Sort: exact name first, then by level, then name.
- Output entries keep today's `id, name, zones, categories` and add `level, reqlevel, faction, giver, reputation, xp` when known. **(Claude's call)** `zones` and `categories` come from today's Blizzard index merged by quest id (the index is loaded as today, cached 7 days); the table's `zone` is added to `zones` when missing. The zone filter matches the table zone or any index zone.
- If the quest table can't be loaded, fall back to today's Blizzard index alone for name/zone and add a note that the level/faction/reputation filters were not applied. If the Blizzard index can't be loaded, answer from the table alone (`categories` empty).

### `plan_profession_leveling` (changed)
- Candidate unlearned recipes come from the spells table: same profession (`skill`), has skill levels (`yellow > 0`), not already known (spell id not among the known recipes' `spellId`), learn level `skillrank` ≤ the plan's target and ≤ max skill, and either
  - `source` contains "trainer": learn price = `train_cost`, via "trainer"; or
  - `recipe` > 0 and that item is listed on the house's AH now: learn price = cheapest listed unit price, via "AH" (if both, the cheaper).
- Each candidate becomes a `Recipe` (reagents from `reagent_ids` with names from `ItemNames`, `craftedItemId = creates`, `craftedQty = yield || 1`, `skill` from the row) plus `learn: { via: "trainer" | "ah", cost, itemId?, at: skillrank }`. Its id must not collide with Blizzard recipe ids (builder's choice; e.g. a separate key).
- `planRoute` must not use a recipe below its `learn.at` skill.
- Approach C: baseline = route with known recipes. Repeat: for each remaining candidate, route with chosen ∪ {candidate}; score it and keep the best if it beats the current route. Stop when none improves, or after 10 additions.
  - **Scoring (Claude's call):** reach first, then cost. A route that gets further (higher final skill) always beats one that stops earlier; between routes that reach the same skill, the lower total (route cost + all learn costs) wins. So "never worse than today's route" means: reaches at least as far, and costs no more when it reaches the same skill. This is what lets a learned recipe carry the route past a point where every known recipe has gone gray.
  - **Unpriced reagents (Claude's call):** a candidate with any reagent that is neither listed on the AH nor has a vendor price is skipped (otherwise it would look free). Known recipes keep today's behaviour.
  - **Time budget (Claude's call):** round 1 scores every candidate once; later rounds only re-try the 15 best of round 1. The search stops after 20 s and returns the best route found so far, noting that it stopped early. Other tools stay within about 45 s.
- Output: each step from a learned recipe shows how it was learned; a `learn` list `[{ recipe, at_skill, via: "trainer" | "AH", item?, cost }]`; `total` includes learn costs and a `learning_cost` field shows that part. `top_choices_now` stays about known recipes.
- Only recipes the character could have learned by then appear: trainer recipes may be faction-limited; the output notes "trainer recipes assume your faction's trainer teaches it".

### `get_server_status` (new tool)
- Params: `region?` (us | eu | …). Returns per region: `status` (kind + level), `version`, `new_build` (patch rolling out) if any, `groups_down`, auction freshness from `auctions`, plus `updated` time and a link to EverlookDB. Errors surface as tool errors naming EverlookDB.

### `find_enchants` (new tool)
- Params: `name?` (matches `name`, `spell` or `effect`), `slot?` (e.g. "bracer", "chest", "weapon"), `stat?` (a stat column name or common word: stamina→sta, agility→agi, strength→str, intellect→int, spirit→spi, plus armor, healing, spell_power, …), `max_skill?` (skillrank ≤), `limit` (default 25).
- Returns `[{ name, spell, slot, effect, reagents, skill: { orange: skillrank, yellow, green, gray }, learn, temporary?, url }]`, sorted by skill then name.
- If a house has auction data (default house selection as other auction tools), add `reagent_cost` at current cheapest listed prices and say which reagents aren't listed.

### Docs
README tool table and data-sources section list the new tools and tables.

## Left to the builder

- Exact output wording and field order; key scheme for unlearned recipes; how stat synonyms are mapped.
- Whether `find_npc`/`find_enchants`/`find_quest` filtering lives in one module or several.
