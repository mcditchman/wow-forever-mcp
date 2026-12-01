# EverlookDB Switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace every ZugZugDB lookup with EverlookDB (Markdown pages, object JSON, whole-table downloads) and delete the ZugZugDB client.

**Architecture:** One client module `src/everlook.ts` (pages, tables, 429 cool-down, disk cache). `RecipeBook` and `ItemNames` read downloaded tables instead of sitemaps and spell pages. The MCP tools in `src/index.ts` call the new client; tool names and answer keys stay.

**Tech Stack:** TypeScript (ESM), Node ≥ 22.13 `fetch`, `node:test`, zod, MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-01-everlookdb-design.md`

## Global Constraints

- Base URL `https://everlookdb.com`. Key from `process.env.EVERLOOK_API_KEY`, sent as header `X-API-Key` only when set. `User-Agent: wow-forever-mcp/0.1 (+https://github.com/mcditchman/wow-forever-mcp)`.
- Never call `/api/v1/search` or `/api/v1/query`. Never commit downloaded data; caches live under `.cache/everlook/`.
- Page cache TTL 24 h; table cache TTL 7 days. 429 → no request starts before now + `Retry-After` (seconds or HTTP date, clamped to [0, 10 min]); 30 s when absent. No fixed spacing otherwise.
- Answer shape of a page: `{ source: "EverlookDB", url, title?, text, truncated?, related: {type,id,name}[], note }`. Tool names and keys (`fan_db`, `include_fan_db`, `lookup_fan_db`) unchanged.
- `npm test` (= `tsc` + `node --test dist/**/*.test.js`) must pass after every task.

## Review Focus

1. A 403 / 5xx from EverlookDB (e.g. a future Cloudflare challenge) must surface as a clear tool error naming EverlookDB and the status, not crash the server. → Task 1 test "non-OK statuses become EverlookHttpError".
2. A missing `EVERLOOK_API_KEY` must still work (keyless, lower limit), and the key must never appear in answers or errors. → Task 1 test "no key header when unset; key never echoed".
3. Recipes cached from ZugZugDB *without* skill levels (404s, or pages with no levels) must be re-resolved, or they stay "missing" for 30 days. → Task 2 test "cached recipe without skill is re-resolved".
4. Two profession spells with the same name (79 such pairs) must pick the one creating Blizzard's crafted item. → Task 2 test "collision prefers creates === craftedItemId".
5. A zone name that EverlookDB doesn't know (dungeons, Forever-only areas) must still return the Blizzard quest list with a `fan_db: { error }`, not fail the tool. → Task 4 test "unknown zone gives fan_db error".

---

### Task 1: EverlookDB client

**Files:**
- Create: `src/everlook.ts`, `src/everlook.test.ts`

**Interfaces:**
- Produces:
  - `export const EVERLOOK_TYPES = ["quest", "item", "npc", "zone", "object", "spell"] as const; export type EverlookType`
  - `export interface FanPage { source: "EverlookDB"; url: string; title?: string; text: string; truncated?: boolean; related: { type: string; id: number; name: string }[]; note: string }`
  - `export class EverlookHttpError extends Error { status: number; retryAfterMs?: number }`
  - `export function parseRetryAfter(value: string | null | undefined, now?: number): number | undefined` (copy from `src/fandb.ts`)
  - `export function markdownToPage(md: string, url: string, maxChars: number): FanPage`
  - `export function zoneIdByName(zones: ZoneRow[], name: string): number | undefined`
  - `export interface SpellRow { id: number; name: string; skill: string; skilltype: string; skillrank: number; yellow: number; green: number; gray: number; creates: number }`
  - `export interface ItemRow { id: number; name: string }`, `export interface ZoneRow { id: number; name: string; min_level: number; max_level: number; faction: string; continent: string }`
  - `export class EverlookDb { constructor(cacheDir: string, apiKey?: string); page(type: EverlookType, id: number, maxChars?: number): Promise<FanPage>; table(name: "spells"): Promise<SpellRow[]>; table(name: "items"): Promise<ItemRow[]>; table(name: "zones"): Promise<ZoneRow[]> }`
  - `export const everlookThrottle = { coolDownMs: 30_000 }; export function resetEverlookThrottle(): void` (test hooks)

- [ ] **Step 1: Write the failing tests** in `src/everlook.test.ts`, stubbing `globalThis.fetch` (pattern: `withFetch` in `src/fandb.test.ts`):
  - `parseRetryAfter` cases copied from `src/fandb.test.ts`.
  - "page fetches /{type}/{id}.md with headers": `page("npc", 448)` requests `https://everlookdb.com/npc/448.md`; headers include `User-Agent` and `X-API-Key: "k"` when constructed with `"k"`.
  - "no key header when unset; key never echoed": constructed without key → no `X-API-Key`; with key `"secret"` and a 500 response → error message does not contain `"secret"`.
  - "markdownToPage": input `"# Hogger\n\nLevel 11 …[Linen Cloth](https://everlookdb.com/item/2589/linen-cloth) … [Elwynn Forest](https://everlookdb.com/zone/1429/elwynn-forest)"` → `title === "Hogger"`, `related` contains `{type:"item",id:2589,name:"Linen Cloth"}` and `{type:"zone",id:1429,name:"Elwynn Forest"}`, `source === "EverlookDB"`; text longer than `maxChars` is cut and `truncated === true`.
  - "object page combines crowd and base JSON": `page("object", 1731)` requests `/api/v1/crowd/object/1731` and `/api/v1/base/object/1731`; text contains `"Copper Vein"`, `"Dun Morogh"` and the classic-db zone `"Mulgore"`; `url === "https://everlookdb.com/object/1731"`.
  - "404 says EverlookDB has no npc 1": message `"EverlookDB has no npc 1."`, status 404.
  - "non-OK statuses become EverlookHttpError": 403 → `EverlookHttpError` with status 403 and message `"EverlookDB returned 403 for npc 1."`.
  - "a 429 holds later requests until Retry-After": first response 429 `retry-after: 0.4`, two parallel `page` calls → second starts ≥ 380 ms after the first.
  - "pages are cached for 24 h": second `page("quest", 65)` makes no fetch.
  - "table downloads /downloads/{name}.json once and returns data rows": response `{build:"x", data:[{id:1,name:"A"}]}` → `[{id:1,name:"A"}]`; second call (new instance, same cacheDir) makes no fetch.
  - "zoneIdByName": rows `[{id:1429,name:"Elwynn Forest"}, {id:1413,name:"The Barrens"}]` → `"elwynn forest"` → 1429, `"Barrens"` → 1413 (ignores a leading "The"), `"Deadmines"` → undefined.

- [ ] **Step 2: Run** `npm test` — Expected: FAIL (`./everlook.js` not found).

- [ ] **Step 3: Implement `src/everlook.ts`.** Pages cached as `.cache/everlook/<type>-<id>.json` `{text, url, at}` (raw Markdown / rendered object text); tables as `.cache/everlook/table-<name>.json` `{data, at}`. Page URL for Markdown types: the `- Page: <url>` line if present, else `https://everlookdb.com/<type>/<id>`. Object text: name, kind, each crowd position as `"<map_name> (<n> spots)"`, crowd loot item ids with counts, then `"Classic spawns (classic-db, Classic 1.12 estimates): <zone>: <n> spots"` grouped from `base.at_zones`. `note`: `"EverlookDB (fan database, not Blizzard). Entries marked ≈ are classic-db (Classic 1.12) estimates, not confirmed in Forever. Cite the url when quoting."` A 429 sets a module-level `coolDownUntil`; every request first waits until it passes.

- [ ] **Step 4: Run** `npm test` — Expected: the new tests PASS (fandb tests still pass; file not yet deleted).

- [ ] **Step 5: Commit** `git add src/everlook.ts src/everlook.test.ts && git commit -m "Add EverlookDB client: Markdown pages, object JSON, table downloads"`

### Task 2: Recipe skill levels from the spells table

**Files:**
- Modify: `src/auction/recipes.ts` (remove `parseSkillLevels`, `parseSpellSitemap`, sitemap and spell-page code), `src/auction/recipes.test.ts`

**Interfaces:**
- Consumes: `SpellRow`, `EverlookDb.table("spells")` from Task 1.
- Produces:
  - `export function matchSpell(rows: SpellRow[], name: string, profession: string, craftedItemId?: number): SpellRow | undefined`
  - `new RecipeBook(api: Pick<BlizzardClient,"get">, spells: { table(name: "spells"): Promise<SpellRow[]> }, cacheDir: string)` — the 4th `backoffMs` parameter is removed.
  - `Recipe` unchanged (`spellId?`, `skill?: { yellow, green, gray }`).

- [ ] **Step 1: Rewrite the tests.** Replace the `fanDb` fake with `{ table: async () => SPELLS }` where `SPELLS` has Heavy Grinding Stone (id 3337, skill "Blacksmithing", yellow 100, green 112, gray 125, creates 3486) and Smelt Bronze under skill "Mining" (so it stays missing for Blacksmithing). Keep the existing `profession`, unknown-profession and `allKnown` tests (with `calls.tables` counting table calls instead of `calls.pages`; `allKnown` makes 0 table calls). Delete the sitemap, slug, 429-retry and 404-candidate tests. Add:
  - "matchSpell is case-insensitive on name and profession": `matchSpell(SPELLS, "heavy grinding stone", "blacksmithing")?.id === 3337`.
  - "collision prefers creates === craftedItemId": two rows "Thing"/"Tailoring" ids 10 (creates 5) and 11 (creates 6) → craftedItemId 6 gives 11; no craftedItemId gives 10 (lowest id).
  - "rows without yellow > 0 don't match": a row with yellow 0 is ignored.
  - "cached recipe without skill is re-resolved": write `{recipeId:1868, name:"Heavy Grinding Stone", craftedQty:1, reagents:[]}` to `<dir>/recipes/1868.json`; `profession()` returns skill `{yellow:100, green:112, gray:125}` for 1868.

- [ ] **Step 2: Run** `npm test` — Expected: FAIL (`matchSpell` not exported).

- [ ] **Step 3: Implement.** `resolve()` uses the cache only when it has `skill`; otherwise Blizzard recipe + `matchSpell(await spells.table("spells"), name, professionName, craftedItemId)`. `profession()` passes the profession name into `resolve`. Load the table once per `RecipeBook` (memoised promise, cleared on rejection).

- [ ] **Step 4: Run** `npm test` — Expected: PASS.

- [ ] **Step 5: Commit** `git commit -am "Recipe skill levels from EverlookDB's spells table"`

### Task 3: Item names from the items table

**Files:**
- Modify: `src/auction/items.ts` (remove `parseItemSitemap`, `SitemapSource`, slug code), `src/auction/items.test.ts`, `src/auction/tools.test.ts:25-37`

**Interfaces:**
- Consumes: `ItemRow`, `EverlookDb.table("items")`.
- Produces: `new ItemNames(api, cacheDir, items: { table(name: "items"): Promise<ItemRow[]> }, locale?)`; `name`, `names`, `vendorPrice`, `find` keep their signatures.

- [ ] **Step 1: Update tests.** Fake `{ table: async () => [{id:3486,name:"Heavy Grinding Stone"},{id:2840,name:"Copper Bar"},{id:2841,name:"Bronze Bar"}] }`. "name() falls back to the items table on 404" → `name(3486) === "Heavy Grinding Stone"`, `name(999999) === "item 999999"`. `find` tests keep their expectations with table names instead of slugs. `tools.test.ts` setup uses `{ table: async () => [{id:2840,name:"Copper Bar"}] }`.

- [ ] **Step 2: Run** `npm test` — Expected: FAIL (type errors on the old constructor argument).

- [ ] **Step 3: Implement** using a memoised `Map<number,string>` from the table.

- [ ] **Step 4: Run** `npm test` — Expected: PASS.

- [ ] **Step 5: Commit** `git commit -am "Item name fallback and search from EverlookDB's items table"`

### Task 4: Tools on EverlookDB; remove ZugZugDB

**Files:**
- Modify: `src/index.ts:10,41,252-372,468-471`, `src/auction/tools.ts:3,33`, `src/auction/craftTools.ts:69,298`, `scripts/smoke-gamedata.mjs:20`, `.env.example`
- Create: `src/zoneGuide.ts`, `src/zoneGuide.test.ts`
- Delete: `src/fandb.ts`, `src/fandb.test.ts`

**Interfaces:**
- Consumes: `EverlookDb`, `EVERLOOK_TYPES`, `zoneIdByName` (Task 1); new constructors (Tasks 2–3).
- Produces: `export async function zoneFanPage(db: Pick<EverlookDb,"table"|"page">, zoneName: string, maxChars: number): Promise<FanPage | { error: string }>` in `src/zoneGuide.ts`.

- [ ] **Step 1: Write the failing tests** in `src/zoneGuide.test.ts`:
  - "maps a quest-index zone name to the EverlookDB page": fake table `[{id:1429,name:"Elwynn Forest"}]`, fake `page` records `("zone",1429)` → returns its page.
  - "unknown zone gives fan_db error": `"Deadmines"` → `{ error: 'EverlookDB has no zone named "Deadmines".' }`, `page` not called.
  - "page errors become { error }": `page` throws `EverlookHttpError("EverlookDB returned 503 for zone 1429.", 503)` → `{ error: "EverlookDB returned 503 for zone 1429." }`.

- [ ] **Step 2: Run** `npm test` — Expected: FAIL.

- [ ] **Step 3: Implement and rewire.**
  - `src/zoneGuide.ts` per the interface.
  - `src/index.ts`: `const fanDb = new EverlookDb(resolve(CACHE_DIR, "everlook"), process.env.EVERLOOK_API_KEY?.trim() || undefined)`; `get_zone` uses `zoneFanPage(fanDb, zone.name, …)`; `lookup_fan_db` uses `z.enum(EVERLOOK_TYPES)`; `ItemNames(api, CACHE_DIR, fanDb)`, `RecipeBook(api, fanDb, CACHE_DIR)`. Tool descriptions: replace "ZugZugDB" with "EverlookDB"; `lookup_fan_db` description: "Read one record from EverlookDB, a community WoW Forever database, by type and id (quest, item, npc, zone, object, spell). Use it for objects (herb/ore nodes, chests) and spells, or for more text than the other tools show. One record per call. It is not a search, so get ids from other tools' results." `search_spells` points to `lookup_fan_db type=spell`.
  - `src/auction/tools.ts`: `fanDb: EverlookDb`.
  - `src/auction/craftTools.ts:69` message: `` `First run fetches recipe data from Blizzard (about 1 s per recipe). Ask again in about ${wait} seconds.` ``; line 298: drop "fetches recipe data from ZugZugDB and" → "The first run for a profession fetches recipe data and can take a minute; it then returns status 'loading' with a retry hint."
  - `.env.example`: add after the character block:
    ```
    # Optional EverlookDB API key (free at https://everlookdb.com/api.html): 50 requests/s instead of 5
    EVERLOOK_API_KEY=
    ```
  - Smoke script keeps its calls (object 1731 is valid on EverlookDB).
  - Delete `src/fandb.ts`, `src/fandb.test.ts`; `grep -ri zugzug src scripts` returns nothing.

- [ ] **Step 4: Run** `npm test` — Expected: PASS, no `fandb` test files in `dist` output (`rm -rf dist` first so stale compiled tests don't run).

- [ ] **Step 5: Commit** `git add -A src scripts .env.example && git commit -m "Use EverlookDB for quest, NPC, zone, item and object lookups; remove ZugZugDB"`

### Task 5: README and live check

**Files:**
- Modify: `README.md:50,205,221,225-235,251`

- [ ] **Step 1: Update README.** Tool table line 50: "`lookup_fan_db` | One EverlookDB record (objects such as ore and herb nodes, spells)". Line 205: "ZugZugDB page cache" → "EverlookDB cache". Line 221 limitation: remove (or reword to "The first leveling run per profession fetches each recipe from Blizzard once; later calls use the cache (30 days)."). Data-sources section: EverlookDB replaces ZugZugDB — what it fills, ≈ = classic-db estimates, record pages and downloads only (no search/query), optional `EVERLOOK_API_KEY` (`X-API-Key`, 50 vs 5 req/s), 429 honours Retry-After, caches (pages 24 h, tables 7 days, recipes 30 days), downloads stay in `.cache/` and aren't redistributed. Keep the Wowhead line. Add a line: "ZugZugDB was used until December 2026; its Cloudflare now blocks automated requests." Line 251: "Blizzard or ZugZugDB" → "Blizzard or EverlookDB".

- [ ] **Step 2: Live check.** `npm run build && node scripts/smoke-gamedata.mjs` — Expected: `errors: 0`; `get_npc 3433`, `get_zone 17`, `get_quest 1153` and `lookup_fan_db object 1731` show EverlookDB text with `everlookdb.com` URLs. Then call `plan_profession_leveling` for the default character's profession through the MCP server (after the user restarts it) and confirm skill levels are present.

- [ ] **Step 3: Commit** `git commit -am "Document EverlookDB as the fan data source"`
