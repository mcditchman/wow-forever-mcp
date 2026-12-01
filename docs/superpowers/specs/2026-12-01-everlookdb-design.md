# Switch fan data from ZugZugDB to EverlookDB

Date: 2026-12-01 · Status: approved

## Why

ZugZugDB's Cloudflare now answers every record page with a JavaScript challenge (`cf-mitigated: challenge`, HTTP 403), although its robots.txt allows those pages. Every uncached quest, NPC, zone, object and recipe lookup fails. EverlookDB (https://everlookdb.com) offers the same data through a documented API, Markdown pages and whole-table downloads, and labels each fact by source. The operator of ZugZugDB has been emailed; we are not waiting on the reply.

## Goals

- Every tool that used ZugZugDB answers from EverlookDB instead.
- Recipe skill-up levels come from EverlookDB's spells table, so the first leveling run no longer fetches page by page.
- ZugZugDB code, tests and docs are removed (git history keeps them).

## Non-goals

- No change to tool names or the Blizzard API parts of tool answers.
- No use of EverlookDB's auction data, search (`/api/v1/search`) or query language (`/api/v1/query`; robots.txt disallows `?q=` for generic bots).

## Anti-goals

- Redistributing EverlookDB data in the repo. Downloads are cached in `.cache/` only (sources include GPL and CC BY data).
- Getting around any site's bot protection.

## Constraints (checked live on 2026-12-01)

- Key: `X-API-Key` header, read from `EVERLOOK_API_KEY` in `.env` (optional). 50 requests/s with a key (bursts of 300), 5/s without (bursts of 30). Too fast gets 429 with `Retry-After` in seconds.
- Markdown pages: `/{item|spell|quest|npc|zone}/{id}.md`, compact, with ≈ marking classic-db (Classic 1.12) estimates and links like `https://everlookdb.com/npc/448/hogger`.
- Objects (ore/herb nodes, chests) have no page: `/api/v1/crowd/object/{id}` (player-seen positions, loot) and `/api/v1/base/object/{id}` (classic-db spawns) return JSON.
- Item sets have no page or endpoint.
- Zones use UiMapIDs (Elwynn Forest = 1429), not the Blizzard area ids the quest index uses. `/downloads/zones.json` (`{build, data: [{id, name, min_level, max_level, faction, continent}]}`) maps names to ids.
- `/downloads/spells.json` (1.4 MB gzip, `{build, data: [...]}`): rows with `id, name, skill, skilltype, skillrank (orange), yellow, green, gray, creates, recipe`. About 2,330 profession spells have skill levels; 79 name+profession pairs collide.
- `/downloads/items.json` (3.4 MB gzip): every item with `id, name`.

## Approaches considered

1. **EverlookDB Markdown pages + table downloads (picked).** Page text for the lookup tools, tables for recipes, item names and zone ids. Few requests, LLM-friendly text, same answer shape as today.
2. **EverlookDB per-entity JSON (`/{kind}/{id}.json`).** Richer structure but every tool would need its own formatter; the Markdown already presents it well.
3. **Keep ZugZugDB as a fallback.** Rejected by the user: it is blocked and adds code to maintain.

## Design

- `src/everlook.ts` replaces `src/fandb.ts`:
  - `page(type, id, maxChars)` for `quest | item | npc | zone | spell | object`. For `object` it fetches the crowd and base JSON and renders them as text. Returns `{ source: "EverlookDB", url, title, text, truncated?, related, note }`; `related` is parsed from Markdown links `https://everlookdb.com/<type>/<id>/<slug>`.
  - `table(name)` downloads `spells | items | zones` JSON, cached on disk for 7 days.
  - Sends `User-Agent` (repo name) and `X-API-Key` when set. Pages are cached 24 h. A 429 waits for `Retry-After` (30 s default) before any further request; no fixed spacing otherwise.
  - Errors: `EverlookHttpError(status, retryAfterMs)`; 404 says "EverlookDB has no <type> <id>."
- Tools in `src/index.ts`: `get_item` (include_sources), `get_quest`, `get_npc`, `get_zone`, `lookup_fan_db` read EverlookDB. `get_zone` maps the quest index zone to an EverlookDB zone id by name via the zones table. `lookup_fan_db` types become `quest, item, npc, zone, object, spell` (item sets dropped). Answer keys (`fan_db`, `include_fan_db`) keep their names.
- `RecipeBook`: skill levels from the spells table, matched by recipe name + profession; on a collision prefer the row whose `creates` equals Blizzard's crafted item id, else the lowest id. Spell id and orange level are recorded. No "loading" path is needed for page fetches; the craft tool's message changes accordingly.
- `ItemNames`: the fallback name and `find()` use the items table instead of ZugZugDB's sitemaps.
- `.env.example` gets `EVERLOOK_API_KEY=`; README data-source section, tool table, limitations and reset-data text updated; `scripts/smoke-gamedata.mjs` updated.

## Left to the builder

- Exact text rendering of object JSON, and the credit note wording.
- Whether old `.cache/zugzugdb` and `.cache/recipes` entries are cleared (recipes cached from ZugZugDB stay valid; a cache-version bump is fine).
