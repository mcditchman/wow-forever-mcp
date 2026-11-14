# Auction House Data Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collect WoW Forever auction house snapshots into local SQLite history and expose MCP tools for prices, history, deals, crafting profit and full-route profession leveling.

**Architecture:** A collector module (`src/auction/collector.ts`) polls each configured house's main and commodities endpoints with `If-Modified-Since`, reduces each new snapshot to per-item summaries plus the latest price ladder, and writes them through a store (`src/auction/store.ts`, `node:sqlite`). It runs inside the MCP server on a timer and as a standalone CLI (`dist/collect.js`). Tools in `src/auction/tools.ts` read only the store, plus recipe data (`src/auction/recipes.ts`: Blizzard recipes + ZugZugDB skill levels). The leveling route is a pure function (`src/auction/route.ts`).

**Tech Stack:** TypeScript (NodeNext ESM, `tsc`), Node ≥ 22.13 built-in `node:sqlite` and `node:test`, `@modelcontextprotocol/sdk`, `zod`.

**Spec:** `docs/superpowers/specs/2026-11-14-auction-house-design.md`

## Global Constraints

- Node ≥ 22.13. Built-in `node:sqlite` only: **no new runtime dependencies**, and nothing native.
- No absolute or machine-specific paths. The DB defaults to `<project>/.cache/auction.db`, resolved the same way `CACHE_DIR` is in `src/index.ts:28`.
- Tools never return raw snapshots or bulk listings. Output is summaries only (anti-goal: a ~10 MB snapshot reaching Claude).
- Prices are stored and computed in **copper per unit**. Format for output with `fmt.money`.
- Per-unit price: commodities use `unit_price`; main listings use `buyout / quantity`; listings with no `buyout` are ignored for price.
- ZugZugDB: go through `FanDb`'s throttle (2.1 s, serialized). Fetch only on a user's tool call. No background warming, never sequential ids, never `/api/`, `/search` or `/data/`. The sitemap XML files are allowed by robots.txt.
- Env defaults: `AH_HOUSES=auto`, `AH_HOURLY_DAYS=14`, `AH_DAILY_DAYS=0` (0 = forever), `AH_POLL_MINUTES=15`, `AH_DB_PATH` (optional override).
- AH cut assumed 5% (`AH_CUT = 0.05`) until confirmed for Forever.
- Deal defaults: threshold 30% below the 7-day median; minimum 3 days of history.
- stdout is the MCP protocol channel. All collector logging goes to `console.error`.
- Commit steps assume the user has approved committing on this branch. The repo has no commits yet, so ask before the first one.

## Review Focus

1. **Several collectors at once.** Multiple Claude sessions plus a cron job write the same DB. Expect no duplicate snapshots and no `SQLITE_BUSY` reaching a tool call. Test in Task 3.
2. **Empty or odd snapshots.** Houses 112/115/118 return no `auctions` key or an empty array, listings have no `buyout`, and main listings have `quantity > 1`. Expect zero items stored without throwing, and correct per-unit prices. Test in Task 2.
3. **No data yet.** A fresh install, or an item never seen. Price, deal and route tools should answer "no data yet — collecting since <time>" or "not enough history (N days)", not an error. Tests in Tasks 7 and 8.
4. **Reagent not on the AH.** Vendor items like Weak Flux. The route must mark the reagent "not on AH (vendor?)" and exclude it from the cost, flagged. It must not treat it as free silently or block the whole route. Test in Task 10.
5. **First leveling call exceeds the client's tool timeout.** ~42 ZugZugDB pages × 2.1 s ≈ 90 s, and MCP clients often time out at 60 s. The tool must return within ~45 s with progress ("fetched 20/42 recipe pages, ask again in ~50 s") while the fetch continues. Test in Task 11.

---

### Task 1: Test harness and auction config

**Files:**
- Modify: `package.json` (scripts)
- Create: `src/auction/config.ts`
- Test: `src/auction/config.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface AuctionConfig { dbPath: string; houses: "auto" | "all" | number[]; hourlyDays: number; dailyDays: number; pollMinutes: number; collect: boolean; }
  export function loadAuctionConfig(env: NodeJS.ProcessEnv, projectRoot: string): AuctionConfig
  export const AH_CUT = 0.05;
  ```

- [ ] **Step 1: Add scripts.** `"test": "tsc && node --test dist/"` and `"collect": "node dist/collect.js"`. Set `"engines": { "node": ">=22.13" }`.
- [ ] **Step 2: Write failing tests** `config.test.ts` (node:test + `node:assert/strict`):
  - `loadAuctionConfig({}, "/p")` deep-equals `{ dbPath: join("/p", ".cache", "auction.db"), houses: "auto", hourlyDays: 14, dailyDays: 0, pollMinutes: 15, collect: true }`.
  - `AH_COLLECT="off"` → `collect: false`; `AH_COLLECT="maybe"` throws, naming `AH_COLLECT`.
  - `AH_HOUSES="110, 116"` → `houses: [110, 116]`. `AH_HOUSES="ALL"` → `houses: "all"`. `AH_DB_PATH="x.db"` → `dbPath: "x.db"`.
  - `AH_HOUSES="abc"` throws, with a message containing `AH_HOUSES`.
- [ ] **Step 3: Run** `npm test`. Expected: FAIL (module not found).
- [ ] **Step 4: Implement** `loadAuctionConfig` and `AH_CUT` in `src/auction/config.ts`.
- [ ] **Step 5: Run** `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(auction): config and test harness`.

### Task 2: Snapshot summarizer (pure)

**Files:**
- Create: `src/auction/summarize.ts`
- Test: `src/auction/summarize.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface RawListing { id: number; item: { id: number; bonus_lists?: number[]; modifiers?: { type: number; value: number }[] /* modifiers ignored */ }; buyout?: number; bid?: number; unit_price?: number; quantity: number; }
  export interface ItemSummary { itemKey: string; itemId: number; low: number; p10: number; median: number; quantity: number; listings: number; }
  export interface LadderStep { price: number; quantity: number; }          // ascending by price
  export interface SnapshotSummary { items: ItemSummary[]; ladders: Map<string, LadderStep[]>; }
  export function variantKey(item: RawListing["item"]): string             // "2840" or "2077:12701.12742" (bonus_lists sorted numerically; modifiers ignored)
  export function summarize(auctions: RawListing[] | undefined): SnapshotSummary
  ```
  `itemKey` is the variant key. p10 and median are quantity-weighted over per-unit prices.

- [ ] **Step 1: Write failing tests:**
  - `summarize(undefined)` and `summarize([])` → `items: []`, empty ladders.
  - Commodities: `[{id:1,item:{id:2840},unit_price:50,quantity:18},{id:2,item:{id:2840},unit_price:60,quantity:2}]` → one item `{itemKey:"2840", low:50, median:50, quantity:20, listings:2}`; ladder `[{price:50,quantity:18},{price:60,quantity:2}]`.
  - Main: `{item:{id:7},buyout:1000,quantity:4}` → per-unit 250. A listing with only `bid` is excluded from prices and ladders.
  - `variantKey({id:2077, bonus_lists:[12742,12701]})` === `"2077:12701.12742"`; modifiers are ignored (`{id:1789, modifiers:[{type:28,value:5256}]}` -> `"1789"`). Listings differing only by modifiers merge; different bonus_lists stay separate.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `summarize` and `variantKey`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(auction): snapshot summarizer`.

### Task 3: SQLite store

**Files:**
- Create: `src/auction/store.ts`
- Test: `src/auction/store.test.ts`

**Interfaces:**
- Consumes: `ItemSummary`, `LadderStep`, `SnapshotSummary` (Task 2).
- Produces:
  ```ts
  export type Endpoint = "main" | "commodities";
  export interface PricePoint { at: number; low: number; median: number; quantity: number; }   // at = epoch ms
  export class AuctionStore {
    constructor(dbPath: string)                                  // WAL, busy_timeout 5000, creates schema
    hasSnapshot(house: number, endpoint: Endpoint, lastModified: number): boolean
    saveSnapshot(house: number, endpoint: Endpoint, lastModified: number, s: SnapshotSummary): boolean // false if already stored
    latest(house: number, itemKeys: string[]): Map<string, ItemSummary & { at: number }>
    history(house: number, itemKey: string, fromMs: number, granularity: "hourly" | "daily"): PricePoint[]
    medianSince(house: number, itemKeys: string[], fromMs: number): Map<string, { median: number; days: number }>
    ladder(house: number, itemKey: string): LadderStep[]
    lastSnapshot(house: number): number | undefined
    firstSnapshot(house: number): number | undefined
    itemKeysForItem(house: number, itemId: number): string[]
    rollupAndPrune(nowMs: number, hourlyDays: number, dailyDays: number): void
    sizeBytes(): number
    close(): void
  }
  ```
- Tables (the builder picks exact columns and indexes): `snapshots(house, endpoint, last_modified, PK all three)`, `hourly(house, item_key, at, low, p10, median, quantity, listings)`, `daily(house, item_key, day, low, median, avg_median, max_quantity)`, `ladder(house, item_key, price, quantity)` (replaced per house+endpoint on each save). Ladder item keys are unique per endpoint, so replace only the rows for items in that endpoint's snapshot.

- [ ] **Step 1: Write failing tests** (temp file via `mkdtempSync`):
  - `saveSnapshot` twice with the same `(house, endpoint, lastModified)` → first `true`, second `false`; `history` has one point.
  - **Concurrency (Review Focus 1):** open two `AuctionStore` instances on one file, and both save the same snapshot → exactly one stored, no throw.
  - `ladder(110, "2840")` returns the latest save only, after two saves with different `lastModified`.
  - `rollupAndPrune(now, 14, 0)` with hourly rows 20 days old → those hourly rows are gone and daily rows for those days exist. With `dailyDays: 30`, daily rows older than 30 days are removed.
  - `medianSince` returns `days` = distinct days with data.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `AuctionStore` with `DatabaseSync` from `node:sqlite`. Save each snapshot in one transaction.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(auction): sqlite store with retention`.

### Task 4: Conditional fetch in BlizzardClient

**Files:**
- Modify: `src/blizzard.ts`
- Test: `src/blizzard.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // constructor gains optional last param: fetchImpl: typeof fetch = fetch
  getIfModified<T = any>(path: string, namespace: NamespaceKind | string, ifModifiedSince?: number,
    opts?: { region?: Region }): Promise<{ notModified: true } | { notModified: false; data: T; lastModified: number }>
  ```
  This bypasses the in-memory cache, so large bodies are never cached. It sends `If-Modified-Since` as an HTTP date. `lastModified` is parsed from the `Last-Modified` header, or `Date.now()` if absent.

- [ ] **Step 1: Write failing tests** with a fake `fetchImpl` (token call + data call):
  - A 304 response → `{ notModified: true }`, and the request carried `If-Modified-Since: Sat, 14 Nov 2026 17:17:39 GMT` for `ifModifiedSince = Date.parse(that)`.
  - A 200 response with `Last-Modified` → `data` and `lastModified` equal to the parsed header.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(blizzard): conditional GET`.

### Task 5: Collector (in-server and CLI)

**Files:**
- Create: `src/auction/collector.ts`, `src/collect.ts`
- Modify: `src/index.ts` (start the collector after `server.connect`)
- Test: `src/auction/collector.test.ts`

**Interfaces:**
- Consumes: `BlizzardClient.getIfModified` (Task 4), `summarize` (Task 2), `AuctionStore` (Task 3), `AuctionConfig` (Task 1), `resolveHouses` (Task 6; until then, pass an explicit house list).
- Produces:
  ```ts
  export interface CollectResult { house: number; endpoint: Endpoint; status: "new" | "unchanged" | "duplicate" | "error"; error?: string; }
  export async function collectOnce(api: Pick<BlizzardClient, "getIfModified">, store: AuctionStore, houses: number[], cfg: AuctionConfig): Promise<CollectResult[]>
  export function startCollector(run: () => Promise<unknown>, pollMinutes: number): () => void   // runs immediately, then on interval; returns stop
  ```
  Paths: `/data/wow/ruleset/1/auctions/{house}` and `/data/wow/ruleset/1/auctions/{house}/commodities`, namespace `"dynamic"`. The ruleset in the path is ignored by the API (see spec Findings), so use 1. `ifModifiedSince` = `store`'s last `last_modified` for that house+endpoint. After saving, call `rollupAndPrune(Date.now(), cfg.hourlyDays, cfg.dailyDays)`. Errors are caught per house+endpoint and logged with `console.error`; they never throw out of `collectOnce`. `startCollector` must not overlap runs (skip a tick if the previous run is still going). Its timer is `unref()`'d.
- `src/collect.ts`: loads `.env` like `index.ts`, then `collectOnce` once (prints a one-line summary per house to stderr). With `--watch`, it uses `startCollector`.

- [ ] **Step 1: Write failing tests** with a fake api:
  - First run returns 200 (lm=1000) → status `"new"`. Second run returns 304 → `"unchanged"`, and the fake saw `ifModifiedSince === 1000`.
  - A fake that throws on house 113 → that result is `"error"` and house 110 is still `"new"`.
  - The fake returning `{ auctions: undefined }` → `"new"` with 0 items, no throw.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `collector.ts` and `collect.ts`, and wire `startCollector` into `index.ts` only when `cfg.collect` is true (the collector must not delay `server.connect`). `collect.ts` ignores `AH_COLLECT`, since running it is an explicit request.
- [ ] **Step 4: Run** `npm test`. Expected: PASS. Then `npm run build && npm run collect`. Expected: stderr shows `new` for each configured house, and `.cache/auction.db` exists.
- [ ] **Step 5: Commit** `feat(auction): collector and collect CLI`.

### Task 6: House selection and `get_auction_houses`

**Files:**
- Create: `src/auction/houses.ts`, `src/auction/tools.ts` (all auction tools are registered here; it exports `registerAuctionTools`)
- Modify: `src/index.ts` (call `registerAuctionTools`, pass `houses` to the collector)
- Test: `src/auction/houses.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface HouseInfo { id: number; name: string; faction: "alliance" | "horde" | "blackwater"; set: number; }
  export function parseHouseIndex(index: { auctions: { id: number; name: string }[] }): HouseInfo[]
  export function autoHouses(houses: HouseInfo[], faction: "alliance" | "horde" | undefined, listingCounts: Map<number, number>): { ids: number[]; set: number; reason: string }   // all 3 houses of one set
  export async function resolveHouses(api: BlizzardClient, store: AuctionStore, cfg: AuctionConfig, defaultCharacter?: { name: string; surname: string }): Promise<{ ids: number[]; reason: string; all: HouseInfo[] }>
  export function houseArg(input: string | number | undefined, resolved: { ids: number[]; all: HouseInfo[] }, characterFaction?: "alliance" | "horde"): number
    // id → that id; "alliance"/"horde"/"blackwater" → that faction's collected house; undefined → characterFaction's collected house
  export async function characterFaction(api: BlizzardClient, character: { name: string; surname: string }): Promise<"alliance" | "horde">   // profile `faction.type`, cached per character for the process lifetime
  export type ToolFn = typeof tool   // the `tool()` helper from src/index.ts; move it to src/toolkit.ts (with ok/fail) so tools.ts can import its type
  export interface AuctionDeps { api: BlizzardClient; store: AuctionStore; cfg: AuctionConfig; fanDb: FanDb; cacheDir: string; defaultCharacter?: { name: string; surname: string } }
  export function registerAuctionTools(tool: ToolFn, deps: AuctionDeps): void
  ```
  Later tasks add `items: ItemNames` and `recipes: RecipeBook` to `AuctionDeps`.
  `set` is the house's position within its faction in ascending id order. That gives sets (110, 113, 116), (111, 114, 117), (112, 115, 118), (119, 120, 121) and (123, 124, 125). This is an assumption (spec Findings).
- **`all`:** every house with a non-zero listing count (empty sets like 112/115/118 are skipped, and rechecked daily).
- **Interim `auto` rule:** take the default character's faction (profile `faction`), then the set whose house of that faction has the most listings. Return **all three houses of that set** (Alliance, Horde, Blackwater). `reason` says which set and why, and that it's unconfirmed. With no default character: the set with the most total listings, with a reason saying so.
- **Every auction tool** (Tasks 7, 8, 11) takes optional `house`, `name` and `surname`. The house is resolved with `houseArg(house, resolved, faction of (name/surname or default character))`. If the resolved house isn't being collected, the tool says so and names `AH_HOUSES`. Every result includes `house: { id, name }`.
- `get_auction_houses` (no args) returns every house (id, name, faction, set, latest listing count, collected yes/no, last snapshot, history days), plus the `auto` reason, DB size and a collector note ("collects only while this server runs; see README for always-on").

- [ ] **Step 1: Write failing tests:**
  - `parseHouseIndex` on the 15-house index gives the five sets listed above.
  - `autoHouses(..., "horde", counts{113: 100208, 114: 98028, ...})` → `ids: [110, 113, 116]`.
  - `houseArg(undefined, {ids:[110,113,116], ...}, "alliance")` → 110; `houseArg("horde", …)` → 113; `houseArg("blackwater", …)` → 116; `houseArg(111, …)` → 111 (and the tool layer reports that it isn't collected).
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement**, and register `get_auction_houses`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Confirm the mapping with the user.** Ask for one in-game price: the cheapest Copper Bar (or any commodity) on their faction's AH, and the time they looked. Compare it with `latest()` for each candidate house in their faction. If one matches, record the rule in the README. If the evidence shows sets follow rulesets, replace the interim rule. Otherwise keep the interim rule and its "unconfirmed" reason.
- [ ] **Step 6: Commit** `feat(auction): house selection and get_auction_houses`.

### Task 7: Item names and the price tools

**Files:**
- Create: `src/auction/items.ts`
- Modify: `src/auction/tools.ts`
- Test: `src/auction/items.test.ts`, `src/auction/tools.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export class ItemNames {
    constructor(api: BlizzardClient, cacheDir: string, fetchImpl?: typeof fetch)
    name(itemId: number): Promise<string>                 // Blizzard /data/wow/item/{id}; on 404, ZugZugDB sitemap slug title-cased; else "item <id>"
    find(query: string, limit?: number): Promise<{ id: number; name: string }[]>   // case-insensitive substring over the sitemap index, exact matches first
  }
  export function parseItemSitemap(xml: string): Map<number, string>   // from <loc>https://zugzugdb.com/item/<id>/<slug></loc>
  ```
  The sitemap is `https://zugzugdb.com/sitemap-item-1.xml` (follow `sitemap-index.xml` if there are several item sitemaps). Fetch it through the FanDb throttle, cache it on disk in `.cache/` for 30 days, and only on demand.
- Tools (inputs take `items: (number | string)[]` or `item: number | string`, plus optional `house`):
  - `get_item_prices`: per item (all variants via `itemKeysForItem`), the current low, median and quantity, `median_7d`, `median_30d`, and `vs_7d` (e.g. `"-23%"`), with `as_of`.
  - `get_price_history`: `item`, `days` (default 7), `granularity` (`hourly` by default if days ≤ 14, otherwise `daily`). Returns points (formatted money) plus min, max, first→last change.

- [ ] **Step 1: Write failing tests:**
  - `parseItemSitemap` on a fixture of 3 `<loc>` lines → a map of `id → slug`.
  - `name()` with a fake api returning 404 → `"Heavy Grinding Stone"` from slug `heavy-grinding-stone`.
  - **No data (Review Focus 3):** `get_item_prices` on an empty store → result contains `"no data yet"` and `isError` is not set.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `ItemNames` and both tools. Make the tools' run functions exported (or testable via a deps object) so tests call them without MCP.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(auction): item names, get_item_prices, get_price_history`.

### Task 8: `find_auction_deals`

**Files:**
- Modify: `src/auction/tools.ts`
- Create: `src/auction/deals.ts`
- Test: `src/auction/deals.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Deal { itemKey: string; itemId: number; price: number; quantityAtPrice: number; median7d: number; discount: number; flip?: { resale: number; profitEach: number; supplyBelowResale: number; stability: number } }
  export function findDeals(latestLadders: Map<string, LadderStep[]>, medians: Map<string, { median: number; days: number }>,
    opts: { threshold: number; minDays: number; maxPrice?: number; flip?: boolean; stability?: Map<string, number> }): Deal[]   // stability: CV of 7-day hourly medians per itemKey
  ```
  A deal is a ladder step with `price ≤ median7d × (1 − threshold)`, sorted by `discount × price × quantityAtPrice`, descending. In flip mode, `resale = median7d`, `profitEach = resale × (1 − AH_CUT) − price` (keep only > 0), `supplyBelowResale` = quantity listed below `resale`, and `stability` = the coefficient of variation of the hourly medians over 7 days. Output states: "Blizzard provides no sales data; resale speed is unknown."
- The tool takes `house?`, `threshold?` (0.30), `min_days?` (3), `max_price_copper?`, `flip?`, `limit?` (20). Items with `days < min_days` are skipped, and the result says how many items were skipped for short history.

- [ ] **Step 1: Write failing tests:**
  - With median 100 and ladder `[{60,5},{95,10}]` at threshold 0.3 → one deal at 60, discount 0.4.
  - Flip: price 60, median 100 → profitEach 35.
  - `days: 2` with `minDays: 3` → no deal; the tool output says "not enough history".
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(auction): find_auction_deals`.

### Task 9: Recipe book (known recipes, reagents, skill levels)

**Files:**
- Create: `src/auction/recipes.ts`
- Test: `src/auction/recipes.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface SkillLevels { yellow: number; green: number; gray: number; }
  export interface Recipe { recipeId: number; name: string; craftedItemId?: number; craftedQty: number; reagents: { itemId: number; name: string; quantity: number }[]; spellId?: number; skill?: SkillLevels; }
  export interface ProfessionState { professionId: number; name: string; skill: number; maxSkill: number; recipes: Recipe[]; missingSkill: string[]; }
  export function parseSkillLevels(pageText: string): SkillLevels | undefined
  export function parseSpellSitemap(xml: string): Map<string, number>        // slug -> spell id
  export function slugify(name: string): string                             // "Veteran's Silvered Chain Helm" -> "veterans-silvered-chain-helm"
  export class RecipeBook {
    constructor(api: BlizzardClient, fanDb: FanDb, cacheDir: string)
    profession(character: { name: string; surname: string }, profession: string, onProgress?: (done: number, total: number) => void): Promise<ProfessionState>
  }
  ```
- Data sources:
  - Known recipe ids come from the raw `/professions` response (`tiers[].known_recipes[].id`).
  - Reagents and crafted item come from `/data/wow/recipe/{id}` (static).
  - Spell id: `slugify(recipe name)` looked up in `https://zugzugdb.com/sitemap-spell-1.xml`. Verified: `heavy-grinding-stone → 3337`, `patterned-bronze-bracers → 2672`, `smelt-bronze → 2659`. Sitemap fetched via the throttle and cached 30 days.
  - Skill levels come from `fanDb.page("spell", spellId)`.
- `parseSkillLevels` rules: prefer the Forever line `"Changed in Forever: skill levels A / B / C"`. Otherwise use the recipe-table pattern `/(\d+) \/ (\d+) \/ (\d+)/` that follows the profession name.
- Cache parsed `Recipe` objects per recipe id in `.cache/recipes/` for 30 days, so repeat calls make no ZugZugDB requests. Recipes whose slug isn't in the sitemap or whose page has no levels go into `missingSkill`.
- `FanDb` gains a public `sitemap(url: string): Promise<string>` that uses the same throttle and User-Agent.

- [ ] **Step 1: Write failing tests:**
  - `parseSkillLevels` on the Heavy Grinding Stone text (spec Findings: `"CHANGED Changed in Forever: skill levels 100 / 112 / 125 (Era: 125 / 137 / 150)."`) → `{yellow:100, green:112, gray:125}`.
  - On `"BlacksmithingReagents100 / 112 / 125Heavy Grinding Stone"` alone → the same.
  - On text without levels → `undefined`.
  - `slugify("Veteran's Silvered Chain Helm")` === `"veterans-silvered-chain-helm"`.
  - `parseSpellSitemap` on a fixture with `<loc>https://zugzugdb.com/spell/3337/heavy-grinding-stone</loc>` → `get("heavy-grinding-stone") === 3337`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(auction): recipe book with ZugZugDB skill levels`.

### Task 10: Leveling route planner (pure)

**Files:**
- Create: `src/auction/route.ts`
- Test: `src/auction/route.test.ts`

**Interfaces:**
- Consumes: `Recipe`, `SkillLevels` (Task 9), `LadderStep` (Task 2).
- Produces:
  ```ts
  export function skillUpChance(skill: number, l: SkillLevels): number   // <yellow: 1; >=gray: 0; else (gray - skill) / (gray - yellow)
  export function color(skill: number, l: SkillLevels): "orange" | "yellow" | "green" | "gray"
  export interface RouteInput { skill: number; maxSkill: number; target: number; recipes: Recipe[]; ladders: Map<number, LadderStep[]>;  // by itemId, cheapest variant
    conversions?: Recipe[];  // e.g. Mining smelts the character knows, for one-level-deep buy-inputs-vs-buy-output
  }
  export interface RouteStep { from: number; to: number; recipeId: number; name: string; color: string; crafts: number; cost: number; }
  export interface Route { steps: RouteStep[]; shopping: { itemId: number; quantity: number; cost: number; via?: string }[]; total: number;
    stoppedAt?: { skill: number; reason: "cap" | "shortfall" | "no_recipe" ; detail: string }; notOnAh: { itemId: number; name: string }[]; ranking: { recipeId: number; name: string; color: string; costPerPoint: number }[]; }
  export function planRoute(input: RouteInput): Route
  ```
- Algorithm: `target = min(target, maxSkill)`; if it was clipped, set `stoppedAt` to `cap`. For each skill level `s` from `skill` to `target − 1`, choose the recipe with the lowest `marginalCost(recipe) / skillUpChance(s)`, where marginal cost prices one craft against the current ladders without consuming them. Then consume the ladders for the expected `1 / chance` crafts (fractional crafts accumulate within a step; a step's displayed `crafts` is rounded up). Merge consecutive levels with the same recipe into one `RouteStep`.
  - A reagent with no ladder is added to `notOnAh` and costs 0, flagged.
  - If every non-gray recipe hits an exhausted ladder, stop with `shortfall`. If none is non-gray, stop with `no_recipe`.
  - For a reagent that a `conversions` recipe produces, take the cheaper of buying it and buying the conversion's inputs per unit, and record `via: "Smelt Bronze"`.
  - `ranking` is evaluated at the starting `skill` only.

- [ ] **Step 1: Write failing tests:**
  - `skillUpChance(118, {yellow:100, green:112, gray:125})` ≈ `7/25`, `color(130, …)` === `"gray"`, `color(90, …)` === `"orange"`.
  - Two recipes, A cheaper but turning gray at 140 and B dearer: the route from 135 to 150 uses A until 140, then B, with merged steps.
  - Ladder drawdown: a reagent with ladder `[{10,5},{100,100}]`, recipe needs 1 per craft, 10 orange crafts → cost = 5×10 + 5×100.
  - Shortfall: total ladder quantity too small → `stoppedAt.reason === "shortfall"`.
  - **Review Focus 4:** a reagent with no ladder (Weak Flux) → listed in `notOnAh`; the route still completes.
  - Cap: `target: 175, maxSkill: 150` → `stoppedAt.reason === "cap"`, and the last step ends at 150.
  - Conversion: Bronze Bar ladder at 200 each vs Copper Bar 40 + Tin Bar 40 making 2 bars → shopping uses `via: "Smelt Bronze"`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `planRoute` and helpers.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(auction): leveling route planner`.

### Task 11: `plan_profession_leveling` and `find_crafting_profit` tools

**Files:**
- Modify: `src/auction/tools.ts`, `src/format.ts` (`professions` also keeps ids when asked)
- Test: `src/auction/tools.test.ts`

**Interfaces:**
- Consumes: `RecipeBook.profession` (Task 9), `planRoute` (Task 10), `AuctionStore.ladder` / `latest` / `medianSince` (Task 3), `ItemNames` (Task 7), `houseArg` (Task 6).
- `plan_profession_leveling` inputs: `profession` (string, required), `target?`, `name?`, `surname?`, `house?`. Conversions are the character's known Mining smelts if they have Mining. Output: steps, shopping list (names + formatted money), total, `stoppedAt` explained in words, `notOnAh`, `missingSkill` recipes, the top 5 of `ranking`, `as_of`, the house used, and a resale-value FYI per crafted item (latest low × crafts).
- **Timeout guard (Review Focus 5):** start `RecipeBook.profession(...)` and race it against 45 s. If it isn't done, keep the promise running (cached in a module-level `Map<string, Promise>` keyed by character+profession) and return `{ status: "loading", fetched: done, total, message: "First run fetches recipe data from ZugZugDB (2 s per page). Ask again in about N seconds." }`. The next call reuses the in-flight promise.
- `find_crafting_profit` inputs: `profession`, `name?`, `surname?`, `house?`, `limit?` (20). For each known recipe with a crafted item, compute material cost (cheapest current low per reagent × qty), product low and 7-day median, and `profit = product × (1 − AH_CUT) × craftedQty − cost`. Sort by profit, descending. Same timeout guard.

- [ ] **Step 1: Write failing tests:**
  - With a fake `RecipeBook` that resolves after 60 s (use fake timers or an injected delay), the tool returns `status: "loading"` within the guard, and a second call after resolution returns steps.
  - `find_crafting_profit` with a product low of 1000, `craftedQty` 1, reagents costing 500 → `profit = 450`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement both tools.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Live check.** Run `npm run build`, run `npm run collect`, then call `plan_profession_leveling {profession:"Blacksmithing"}` via `scripts/smoke.mjs` (or a one-off client). Expected: first call is `loading`, and a later call is a route from the character's current skill to 150 with a total cost in gold/silver.
- [ ] **Step 6: Commit** `feat(auction): plan_profession_leveling and find_crafting_profit`.

### Task 12: Schedule and cleanup helpers

**Files:**
- Create: `src/maintenance.ts` (CLI: `schedule`, `unschedule`, `reset-data [--all]`)
- Modify: `package.json` scripts: `"schedule": "node dist/maintenance.js schedule"`, `"unschedule": "node dist/maintenance.js unschedule"`, `"reset-data": "node dist/maintenance.js reset-data"`
- Test: `src/maintenance.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Platform = "win32" | "darwin" | "linux";
  export interface ScheduleCommand { cmd: string; args: string[]; file?: { path: string; content: string } }   // file = launchd plist to write first
  export function scheduleCommands(platform: Platform, nodePath: string, collectJs: string, projectDir: string, home: string, minutes: number): ScheduleCommand[]
  export function unscheduleCommands(platform: Platform, home: string): ScheduleCommand[]
  export function crontabWith(existing: string, line: string): string     // replaces any line tagged "# wow-forever-collect"
  export function crontabWithout(existing: string): string
  export function dataFiles(dbPath: string, cacheDir: string, all: boolean): string[]   // db + -wal + -shm; with all, every entry in cacheDir
  ```
  Names: Windows task `wow-forever-collect` (`schtasks /Create /F /SC MINUTE /MO <m> /TN wow-forever-collect /TR "\"<node>\" \"<collect.js>\""`). macOS label `com.wow-forever-mcp.collect`, plist at `<home>/Library/LaunchAgents/com.wow-forever-mcp.collect.plist` with `StartInterval = minutes×60` and `WorkingDirectory = projectDir`, loaded via `launchctl load -w`. Linux: a crontab line `*/<m> * * * * cd "<projectDir>" && "<node>" "<collectJs>" # wow-forever-collect`, read with `crontab -l` (empty on error) and written with `crontab -`.
- The CLI prints every command before running it and the result after. `reset-data` prints each path and its size, then deletes. `unschedule` on a missing job reports "nothing scheduled", exit 0.

- [ ] **Step 1: Write failing tests** for the pure functions only (no OS commands run in tests):
  - `crontabWith("0 * * * * other\n", L)` keeps `other` and adds L. Calling it twice yields one tagged line. `crontabWithout` removes only the tagged line.
  - `scheduleCommands("win32", …, 15)` → `schtasks` args include `/TN wow-forever-collect` and `/MO 15`.
  - `scheduleCommands("darwin", …)` → the plist `file.content` contains `<integer>900</integer>` and the project dir.
  - `dataFiles("/p/.cache/auction.db", "/p/.cache", false)` → the db plus its `-wal` and `-shm` paths.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement** `maintenance.ts` (use `spawnSync`, with `process.execPath` as the node path).
- [ ] **Step 4: Run** `npm test`. Expected: PASS. Then live on Windows: `npm run schedule`, check that `schtasks /Query /TN wow-forever-collect` shows the task, then `npm run unschedule`. Expected: the query then fails with "cannot find".
- [ ] **Step 5: Commit** `feat: schedule, unschedule and reset-data helpers`.

### Task 13: Packaging for GitHub

**Files:**
- Modify: `README.md`, `.env.example`, `.mcp.json`, `package.json`, `scripts/smoke.mjs`

- [ ] **Step 1: `.env.example`:** add the `AH_*` variables (`AH_COLLECT`, `AH_HOUSES`, `AH_HOURLY_DAYS`, `AH_DAILY_DAYS`, `AH_POLL_MINUTES`, `AH_DB_PATH`) with their defaults and one-line comments.
- [ ] **Step 2: README.**
  - Add an "Auction house" section covering the new tools table rows, what the collector does (polls every 15 min, stores summaries, 14 d hourly / daily forever) and the measured DB size per house per day (read `get_auction_houses` after a day of collecting, or measure in Task 5).
  - Add the bandwidth note: `auto` collects all three faction houses, ~33 MB per changed hour (~0.8 GB/day); unchanged checks are free. Cover `AH_HOUSES=all` (every set, opt-in) and narrowing to specific ids.
  - Add "Settings": a table of every `AH_*` variable with its default, what it does and its storage effect (7 vs 14 hourly days; `all`), and "restart Claude after editing `.env`".
  - Add "Always-on collection": `npm run schedule` / `npm run unschedule` and what each creates per OS, plus the `--watch` alternative.
  - Add "Stop or uninstall", exactly as in the spec's "Setup, configuration, stopping and uninstalling" section: pause, delete history only, remove completely (with the `claude mcp remove` and Claude Desktop config steps).
  - Add the house-mapping rule from Task 6 Step 5.
  - Replace the author's absolute clone path with `<path-to-clone>`, and replace the machine-specific Microsoft Store folder line with the generic note.
- [ ] **Step 3: `.mcp.json`:** use a relative path (`"args": ["dist/index.js"]`) if Claude Code resolves it from the project dir; verify by restarting Claude Code in this folder. If it doesn't, document the absolute-path step instead and leave `.mcp.json` out of the repo via `.gitignore` plus a `.mcp.json.example`.
- [ ] **Step 4: `package.json`:** add `"license": "MIT"` (confirm with the user), `repository` (once the GitHub URL exists) and `files`.
- [ ] **Step 5: Smoke.** Add `get_auction_houses`, `get_item_prices {items:["Copper Bar"]}`, `find_auction_deals {}` and `find_crafting_profit {profession:"Blacksmithing"}` to `scripts/smoke.mjs`. Run `npm run build && node scripts/smoke.mjs`. Expected: no failures.
- [ ] **Step 6: Commit** `docs: auction house setup and portable config`.
