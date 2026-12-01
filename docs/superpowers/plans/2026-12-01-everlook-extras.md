# EverlookDB Extras Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `find_npc`, `find_enchants`, `get_server_status`, level/faction/reputation filters on `find_quest`, and learnable recipes (trainer or AH recipe item) in `plan_profession_leveling`.

**Architecture:** The EverlookDB client gains three tables (`npcs`, `quests`, `enchants`) and `status()`. Pure search/format functions live in `src/finders.ts` and `src/questSearch.ts`; tools wire them in `src/index.ts` (and `find_enchants` in the auction tools, which know the house). Leveling gets a `learn` field on `Recipe`, a learn-level guard in `planRoute`, and a new `src/auction/learning.ts` that runs approach C over candidates built from the spells table.

**Tech Stack:** TypeScript (ESM), Node ≥ 22.13, `node:test`, zod, MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-01-everlook-extras-design.md`

## Global Constraints

- No `/api/v1/search` or `/api/v1/query`; all searches run over downloaded tables (`EverlookDb.table`, 7-day cache, empty/reshaped tables refused).
- Existing tool names, parameters and output fields stay; new ones are added.
- Leveling: a learned-recipe route is kept only if it reaches a higher skill, or reaches the same skill for a lower total (route + all learn costs). Max 10 additions; round 1 scores all candidates, later rounds only the best 15 of round 1; stop after 20 s with a note.
- Candidates: same profession, `yellow > 0`, spell id not known, `skillrank ≤ min(target, maxSkill)`, `gray > current skill`, and learnable via trainer (`source` contains "trainer", cost `train_cost`) or a recipe item (`recipe > 0`) listed on the house's AH now (cheapest unit price); if both, the cheaper. Skip candidates with a reagent neither listed nor vendor-priced.
- Unlearned recipe ids: `recipeId = -spellId` (never collides with Blizzard recipe ids, which are positive).
- `npm test` must pass after every task.

## Review Focus

1. A candidate whose learn level is above the current skill must not be used before that skill → Task 4 test "a recipe is not used below its learn level".
2. Learning that doesn't help (more expensive, same reach) must leave the route exactly as today's → Task 5 test "no candidate is added when none helps".
3. A recipe item that isn't listed on the AH and isn't a trainer recipe is never a candidate → Task 6 test "recipe items not listed on the AH are not candidates".
4. `find_npc` / `find_enchants` with no filters must answer with a clear error, not dump 10,000 rows → Task 2 tests "find_npc requires a filter", "find_enchants requires a filter".
5. `get_server_status` for a region EverlookDB doesn't report says so instead of returning an empty object → Task 3 test "unknown region says so".

---

### Task 1: Client tables and status

**Files:** Modify `src/everlook.ts`, `src/everlook.test.ts`

**Interfaces — Produces:**
- `export interface NpcRow { id: number; name: string; title?: string; level?: number; maxlevel?: number; zone?: string; services?: string; trains?: string; sells?: string; teaches?: string }`
- `export interface QuestRow { id: number; name: string; level: number; reqlevel: number; zone?: string; zone_id?: number; faction?: string; giver?: string; giver_id?: number; reputation?: string; xp?: number }`
- `export interface EnchantRow { id: number; name: string; spell?: string; spell_id?: number; effect?: string; slot?: string; profession?: string; skillrank: number; yellow: number; green: number; gray: number; reagents?: string; reagent_ids?: string; learn?: string; temporary?: number; url?: string; [stat: string]: unknown }`
- `SpellRow` gains `source: string; train_cost: number; recipe: number; reagent_ids: string; reagents: string; yield: number`.
- `table(name: "npcs"): Promise<NpcRow[]>`, `table(name: "quests"): Promise<QuestRow[]>`, `table(name: "enchants"): Promise<EnchantRow[]>` overloads.
- `EverlookDb.status(): Promise<any>` — GET `/api/v1/status` via `getJson` (what = "server status"), not cached.

- [ ] **Step 1: Tests** in `src/everlook.test.ts`:
  - "table accepts npcs, quests and enchants": fetch stub returns `{data:[{id:1,name:"A"}]}`; `table("npcs")` requests `/downloads/npcs.json`; same for quests, enchants.
  - "status fetches /api/v1/status without caching": two `status()` calls → 2 fetches to `https://everlookdb.com/api/v1/status`; a 503 → `EverlookHttpError` message `"EverlookDB returned 503 for server status."`.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL (type error on table names / `status` missing).
- [ ] **Step 3: Implement** the types, overloads (widen the implementation's name union) and `status()`.
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** "EverlookDB client: npcs, quests and enchants tables, server status".

### Task 2: `find_npc` and `find_enchants`

**Files:** Create `src/finders.ts`, `src/finders.test.ts`. Modify `src/index.ts` (register `find_npc`), `src/auction/tools.ts` (register `find_enchants` inside `registerAuctionTools`).

**Interfaces:**
- Consumes: `NpcRow`, `EnchantRow` (Task 1).
- Produces:
  - `export interface NpcQuery { name?: string; zone?: string; service?: string; trains?: string; sells?: string; limit?: number }`
  - `export function findNpcs(rows: NpcRow[], q: NpcQuery): { total: number; npcs: object[]; note: string } | { error: string }`
  - `export interface EnchantQuery { name?: string; slot?: string; stat?: string; max_skill?: number; limit?: number }`
  - `export function findEnchants(rows: EnchantRow[], q: EnchantQuery): { total: number; enchants: EnchantHit[] } | { error: string }` where `EnchantHit = { name, spell?, slot?, effect?, reagents: {itemId:number; name:string; quantity:number}[], skill: {orange,yellow,green,gray}, learn?, temporary?: true, url? }`
  - `export function parseReagents(ids: string, names: string): { itemId: number; name: string; quantity: number }[]` (ids `"3860:10,5966:1"`, names `"Mithril Bar x10, Guardian Gloves"`; name falls back to `item <id>`)
  - `export const STAT_ALIASES: Record<string, string>` (stamina→sta, agility→agi, strength→str, intellect→int, spirit→spi, attack power→attack_power, spell power→spell_power, defense→defense, armor→armor, healing→healing, mp5/mana→mp5, hp5→hp5; any column name maps to itself)

- [ ] **Step 1: Tests** in `src/finders.test.ts` (fixture rows inline):
  - "find_npc requires a filter": `findNpcs(rows, {})` → `{ error: "Give at least one of name, zone, service, trains or sells." }`.
  - "find_npc matches every given filter, case-insensitively": rows Meilosh (Felwood, services "quests, vendor, trainer", trains "Tailoring", sells "Leatherworking patterns, Tailoring patterns"), Innkeeper Farley (Elwynn Forest, "innkeeper, vendor"), Smith Argus (Elwynn Forest, "vendor, trainer", trains "Blacksmithing") → `{service:"trainer", zone:"elwynn"}` gives only Smith Argus; `{sells:"tailoring patterns"}` gives Meilosh; `{trains:"blacksmithing"}` gives Smith Argus.
  - "find_npc puts exact names first and caps at limit": names "Farley", "Innkeeper Farley" with `{name:"farley", limit:1}` → `[Farley]`, `total === 2`; note contains `"get_npc"`.
  - "parseReagents pairs ids with names and quantities": the Truesilver Gauntlets strings → 6 entries, `[0] = {itemId:3860,name:"Mithril Bar",quantity:10}`, `[4] = {itemId:5966,name:"Guardian Gloves",quantity:1}`; mismatched names → `name: "item 3860"`.
  - "find_enchants requires a filter": `{}` → `{ error: "Give at least one of name, slot, stat or max_skill." }`.
  - "find_enchants filters by slot, stat alias and skill": rows Stamina +2 (slot chest, sta 2, skillrank 15), Agility +1 (slot bracer, agi 1, skillrank 80), Stamina +3 (slot bracer, sta 3, skillrank 120) → `{slot:"bracer", stat:"stamina"}` gives only Stamina +3; `{stat:"sta", max_skill:100}` gives only Stamina +2; results sorted by skillrank then name; `skill` = `{orange:skillrank, yellow, green, gray}`.
- [ ] **Step 2: Run** `npm test` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `src/finders.ts`; register tools:
  - `find_npc` (index.ts): params as `NpcQuery` (limit 1–100, default 25); loads `fanDb.table("npcs")`. Description: "Find WoW Forever NPCs by name, zone, service (trainer, vendor, innkeeper, flight master, auctioneer, banker, stable master, repair, …), profession or class they train, or goods they sell (EverlookDB). Returns ids for get_npc, which has map coordinates and hostility."
  - `find_enchants` (auction tools): params `EnchantQuery` + house args; loads `deps.fanDb.table("enchants")`; when `pickHouse` succeeds and the house has data, adds per hit `reagent_cost` (sum of `store.latest` low × quantity for listed reagents, `fmt.money`) and `not_listed: string[]`; house problems never fail the tool (omit costs). Description: "Find enchants by name, slot, stat or skill (EverlookDB): effect, reagents, skill levels, where learned, and reagent cost at current AH prices when auction data exists."
- [ ] **Step 4: Run** `npm test` — Expected: PASS.
- [ ] **Step 5: Commit** "Add find_npc and find_enchants from EverlookDB tables".

### Task 3: `get_server_status`

**Files:** Modify `src/finders.ts`, `src/finders.test.ts`, `src/index.ts`.

**Interfaces — Produces:** `export function formatStatus(raw: any, region?: string): object | { error: string }`.

- [ ] **Step 1: Tests:**
  - "formatStatus summarises each region": raw = `{pill:{kind:"up",level:"green"}, updated:1796129558, newest:{version:"1.60.1.71139"}, regions:[{region:"US", kind:"up", level:"green", version:"1.60.1.71139", new_build:null, groups_down:[], auctions:{state:"fresh", groups:[{group:"PvP ≈", minutes_ago:26, stalled:false}]}}, {region:"EU", kind:"down", level:"red", version:"1.60.1.71139", new_build:{version:"1.60.2.1"}, groups_down:["PvP"], auctions:{state:"stalled", groups:[]}}]}` → `regions[0]` = `{ region:"US", status:"up", version:"1.60.1.71139", auctions:"fresh", auction_groups:[{group:"PvP ≈", minutes_ago:26}] }` (no `patch`, no `groups_down` when empty); `regions[1]` has `status:"down"`, `patch_rolling_out:"1.60.2.1"`, `groups_down:["PvP"]`; top-level `overall:"up"`, `updated` as ISO string, `source:"https://everlookdb.com"`.
  - "a region filter keeps one region": `formatStatus(raw,"eu").regions.length === 1`.
  - "unknown region says so": `formatStatus(raw,"kr")` → `{ error: 'EverlookDB has no status for region "kr". Known: US, EU.' }`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement; register `get_server_status` (params `region?: string`) in index.ts calling `formatStatus(await fanDb.status(), a.region)`. Description: "WoW Forever server status per region from EverlookDB: up/down, patch rolling out, client build, and how fresh Blizzard's auction data is." **Step 4: Run** — PASS. **Step 5: Commit** "Add get_server_status".

### Task 4: `find_quest` filters

**Files:** Create `src/questSearch.ts`, `src/questSearch.test.ts`. Modify `src/index.ts:313-322` (`find_quest`).

**Interfaces:**
- Consumes: `QuestRow` (Task 1); today's index entries `{ id, name, zones: string[], categories: string[] }` from `QuestIndex.load()`.
- Produces: `export interface QuestQuery { name: string; zone?: string; min_level?: number; max_level?: number; faction?: "alliance" | "horde"; reputation?: string; limit: number }` and `export function searchQuests(rows: QuestRow[] | undefined, index: { id: number; name: string; zones: string[]; categories: string[] }[] | undefined, q: QuestQuery): { total: number; quests: object[]; note?: string }`.

- [ ] **Step 1: Tests:**
  - "filters by level range, using reqlevel when level is 0": rows A(level 25), B(level 0, reqlevel 24), C(level 40) with `{name:"", min_level:20, max_level:30}` → A and B.
  - "faction filter keeps both-faction quests": rows faction "horde", "alliance", "" with `faction:"horde"` → the horde and the empty one.
  - "reputation filter matches the reputation column": row reputation "Thorium Brotherhood +250" matches `reputation:"thorium"`.
  - "merges zones and categories from the Blizzard index by id": row {id:7, zone:"Westfall"} + index {id:7, zones:["Westfall","Elwynn Forest"], categories:["Seasonal"]} → hit `zones:["Westfall","Elwynn Forest"], categories:["Seasonal"]`; zone filter "elwynn" matches it.
  - "sorts exact name first, then level, then name".
  - "falls back to the index without the table": `searchQuests(undefined, index, {name:"x", min_level:5, limit:25})` returns index matches and `note: "EverlookDB's quest table was unavailable, so the level, faction and reputation filters were not applied."`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement; `find_quest` gains params `min_level`, `max_level`, `faction` (enum alliance|horde), `reputation`, keeps `name`, `zone`, `limit`, `region`; loads table and index with `Promise.allSettled` (either may fail). Description adds: "Filter by level range, faction or reputation gained (EverlookDB quest table); results include level, giver and reputation." **Step 4: Run** — PASS. **Step 5: Commit** "find_quest: level, faction and reputation filters from EverlookDB".

### Task 5: Learn-level guard and approach C search

**Files:** Modify `src/auction/recipes.ts` (Recipe type), `src/auction/route.ts`, `src/auction/route.test.ts`. Create `src/auction/learning.ts`, `src/auction/learning.test.ts`.

**Interfaces:**
- Produces:
  - `Recipe` gains `learn?: { via: "trainer" | "ah"; cost: number; at: number; itemId?: number }`.
  - `planRoute` treats `chance = 0` when `skill < recipe.learn.at`. `Route` gains `reached: number` (= `stoppedAt?.skill ?? min(target, maxSkill)`).
  - `export function planWithLearning(input: RouteInput, candidates: Recipe[], opts?: { maxAdds?: number; shortlist?: number; budgetMs?: number; now?: () => number }): { route: Route; learned: Recipe[]; learnCost: number; stoppedEarly: boolean }` (defaults 10, 15, 20_000, `Date.now`).

- [ ] **Step 1: Tests:**
  - route.test.ts "a recipe is not used below its learn level": known A (gray 110) and learned B (`learn.at 105`, cheaper) from skill 100 to 110 → steps use A for 100→105 and B from 105.
  - route.test.ts "reached reports how far the route got": a route that stops with `no_recipe` at 120 has `reached === 120`; a complete one has `reached === target`.
  - learning.test.ts "adds a trainer recipe that carries the route further": known A gray at 120, target 130; candidate T (yellow 115, gray 140, learn trainer 100c) → `learned` = [T], `route.reached === 130`, `learnCost === 100`.
  - "no candidate is added when none helps": candidate costs more per craft and reach is equal → `learned` = [], route deep-equals `planRoute(input)`.
  - "picks the bigger saving and stops when nothing improves": two candidates; one saves 500c, one 200c, not complementary → only the 500c one.
  - "skips candidates with unpriceable reagents": candidate whose reagent has no ladder and no fallback price → not learned.
  - "stops at the time budget": `now` advancing 25 s per call → `stoppedEarly === true`, still returns a route at least as good as the baseline.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. Score compare: `(a.reached > b.reached) || (a.reached === b.reached && a.total + a.learnCost < b.total + b.learnCost)`. **Step 4: Run** — PASS. **Step 5: Commit** "Leveling: learn-level guard and the learn-recipes search".

### Task 6: Candidates from the spells table and leveling output

**Files:** Modify `src/auction/recipes.ts` (+ test), `src/auction/craftTools.ts` (+ `craftTools.test.ts`), `README.md`, `scripts/smoke-gamedata.mjs` (add `find_npc {trains:"Blacksmithing", zone:"Orgrimmar"}`, `find_enchants {slot:"bracer", stat:"stamina"}`, `get_server_status {}`, `find_quest {name:"", zone:"Barrens", min_level:15, max_level:20, limit:5}`).

**Interfaces:**
- Consumes: `planWithLearning`, `Recipe.learn` (Task 5); `parseReagents` (Task 2); `SpellRow` fields (Task 1).
- Produces: `RecipeBook.learnable(profession: string, known: Recipe[], skill: number, limitSkill: number): Promise<{ recipe: Recipe; trainerCost?: number; recipeItemId?: number }[]>` — rows per the Global Constraints (trainer cost from `train_cost` when `source` includes "trainer"; `recipeItemId` when `recipe > 0`), `recipe.recipeId = -id`, `spellId = id`, reagents via `parseReagents`, `craftedItemId = creates || undefined`, `craftedQty = yield || 1`.

- [ ] **Step 1: Tests:**
  - recipes.test.ts "learnable lists unknown trainer and recipe-item spells in range": SPELLS fixture plus Truesilver Gauntlets (id 9954, Blacksmithing, skillrank 225, yellow 225, gray 245, source "trainer", train_cost 10000, reagents above) and Heavy Mithril Pants (id 9933, source "recipe", recipe 7975, skillrank 185, gray 220) → for skill 221, limit 225, known [Heavy Grinding Stone]: Truesilver (recipeId −9954, trainerCost 10000), Heavy Mithril Pants not listed (gray 220 ≤ 221); Heavy Grinding Stone excluded (known).
  - craftTools.test.ts "recipe items not listed on the AH are not candidates": a recipe-only candidate whose item has no ladder never appears in `learn`.
  - craftTools.test.ts "leveling output lists what to learn and includes its cost": a fake book whose `learnable` returns one trainer recipe that the route uses → output `learn: [{ recipe, at_skill, via: "trainer", cost }]`, `learning_cost`, `total` = steps + learning, and a note "Trainer recipes assume your faction's trainer teaches them.".
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement: in `planProfessionLeveling`, get candidates, resolve learn cost (trainer cost; AH cheapest from `store.ladders(house.id, [recipeItemId])` first step price; pick cheaper; drop if neither), add candidate reagents to the ladder/fallback lookup, run `planWithLearning`, and add output fields (`learn`, `learning_cost`, step `learn: "trainer" | "AH"` on steps from learned recipes, `notes` entry when `stoppedEarly`: "Stopped looking for recipes to learn after 20 s; the route may not be the cheapest."). A `learnable` failure (e.g. table down) never fails the tool — plan with known recipes and add a note. README: tool table rows for `find_npc`, `find_enchants`, `get_server_status`; `find_quest` row mentions filters; leveling section mentions learnable recipes. **Step 4: Run** `npm test` — PASS; `npm run build && node scripts/smoke-gamedata.mjs` → `errors: 0`. **Step 5: Commit** "Leveling suggests trainer and AH recipes to learn; document the new tools".
