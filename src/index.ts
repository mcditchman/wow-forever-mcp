#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BlizzardApiError, BlizzardClient, characterSlug, type Region } from "./blizzard.js";
import * as fmt from "./format.js";
import { EVERLOOK_TYPES, EverlookDb } from "./everlook.js";
import { zoneFanPage } from "./zoneGuide.js";
import { findNpcs, formatStatus } from "./finders.js";
import { searchQuests } from "./questSearch.js";
import { QuestIndex } from "./questIndex.js";
import { loadAuctionConfig, parseCharacters, type AuctionConfig } from "./auction/config.js";
import { spawnCollectorWorker, startCollector, WorkerCollector } from "./auction/collector.js";
import { startWindowsCollection, withTrayStandDown } from "./auction/tray.js";
import { ItemNames } from "./auction/items.js";
import { RecipeBook } from "./auction/recipes.js";
import { gameImporter, registerAuctionTools } from "./auction/tools.js";
import { createTool } from "./toolkit.js";
// The auction store (node:sqlite) is imported dynamically below, so the character tools still work on Node < 22.13.

process.on("unhandledRejection", (e) => {
  console.error("[wow-forever-mcp] unhandled", e instanceof BlizzardApiError ? e.message : e);
});

// Load .env from the project root, regardless of the cwd the MCP host launches us in.
const envPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);

const { BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET } = process.env;
if (!BLIZZARD_CLIENT_ID || !BLIZZARD_CLIENT_SECRET) {
  console.error(`[wow-forever-mcp] Missing BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET (looked in env and ${envPath})`);
  process.exit(1);
}
const REGION = (process.env.BLIZZARD_REGION ?? "us").toLowerCase() as Region;
const LOCALE = process.env.BLIZZARD_LOCALE ?? "en_US";
const DEFAULT_NAME = process.env.WOW_CHARACTER_NAME?.trim();
const DEFAULT_SURNAME = process.env.WOW_CHARACTER_SURNAME?.trim();

const api = new BlizzardClient(BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET, REGION, LOCALE);
const CACHE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".cache");
const fanDb = new EverlookDb(resolve(CACHE_DIR, "everlook"), process.env.EVERLOOK_API_KEY?.trim() || undefined);
const questIndex = new QuestIndex(api, CACHE_DIR);
const itemNames = new ItemNames(api, CACHE_DIR, fanDb);

const server = new McpServer({ name: "wow-forever", version: "0.1.0" });

// ---------- helpers ----------

const regionArg = z.enum(["us", "eu", "kr", "tw"]).optional().describe(`API region (default ${REGION})`);
const charArgs = {
  name: z.string().optional().describe(`Character first name${DEFAULT_NAME ? ` (default: ${DEFAULT_NAME})` : ""}`),
  surname: z.string().optional().describe(`Character surname — WoW Forever characters are "Name Surname", no realm${DEFAULT_SURNAME ? ` (default: ${DEFAULT_SURNAME})` : ""}`),
  region: regionArg,
};

function charPath(a: { name?: string; surname?: string }, sub = "") {
  const name = a.name ?? DEFAULT_NAME;
  const surname = a.surname ?? DEFAULT_SURNAME;
  if (!name || !surname) throw new Error("Provide name and surname (no default character configured).");
  return `/profile/wow/character/${characterSlug(name, surname)}${sub}`;
}

const tool = createTool(server);

// Lazily cached id → name maps for classes/races (roster only gives ids).
let classNames: Map<number, string> | undefined;
let raceNames: Map<number, string> | undefined;
async function lookups(region?: Region) {
  if (!classNames) {
    const c = await api.get("/data/wow/playable-class/index", "static", { region });
    classNames = new Map(c.classes.map((x: any) => [x.id, x.name]));
  }
  if (!raceNames) {
    const r = await api.get("/data/wow/playable-race/index", "static", { region });
    raceNames = new Map(r.races.map((x: any) => [x.id, x.name]));
  }
  return { classNames, raceNames };
}

// ---------- character tools ----------

tool(
  "get_character_overview",
  "One-shot snapshot of a WoW Forever character: profile (level, XP, class, race, guild, ruleset, item level, last login), talent point split, key stats, and a compact gear list. Start here for most questions.",
  charArgs,
  async (a) => {
    const opts = { region: a.region };
    const [p, eq, sp, st] = await Promise.all([
      api.get(charPath(a), "profile", opts),
      api.get(charPath(a, "/equipment"), "profile", opts).catch(() => null),
      api.get(charPath(a, "/specializations"), "profile", opts).catch(() => null),
      api.get(charPath(a, "/statistics"), "profile", opts).catch(() => null),
    ]);
    const equipped: any[] = eq?.equipped_items ?? [];
    // The equipment endpoint has no item level; read it from the item itself (a failed lookup just omits it).
    const levels = await Promise.all(equipped.map((i) => (i.item?.id ? itemNames.itemLevel(i.item.id).catch(() => undefined) : undefined)));
    return {
      profile: fmt.profile(p),
      talents: sp ? fmt.talentSummary(sp) : undefined,
      stats: st ? fmt.stats(st) : undefined,
      gear: eq ? equipped.map((i, n) => fmt.gearLine(i, levels[n])) : undefined,
    };
  },
);

tool(
  "get_character_equipment",
  "Detailed equipped gear: per slot item name, item id, item level, quality, armor/weapon damage, stats, on-use/equip effects, enchants, set bonuses, durability. Flags items under 25% durability.",
  charArgs,
  async (a) => fmt.equipment(await api.get(charPath(a, "/equipment"), "profile", { region: a.region })),
);

tool(
  "get_character_talents",
  "Talent build: points spent per tree and each talent's rank and tooltip description.",
  charArgs,
  async (a) => fmt.talents(await api.get(charPath(a, "/specializations"), "profile", { region: a.region })),
);

tool(
  "get_character_stats",
  "Character sheet stats: health/mana, primary attributes, armor, defense, attack/spell power, crit/hit/dodge/parry/block %, weapon DPS, resistances (zero values omitted).",
  charArgs,
  async (a) => fmt.stats(await api.get(charPath(a, "/statistics"), "profile", { region: a.region })),
);

tool(
  "get_character_professions",
  "Professions with skill level / max (e.g. 144/225). Set include_recipes to list known recipes.",
  { ...charArgs, include_recipes: z.boolean().optional().describe("Include known recipe names (default false)") },
  async (a) => fmt.professions(await api.get(charPath(a, "/professions"), "profile", { region: a.region }), !!a.include_recipes),
);

tool(
  "get_character_reputations",
  "Faction reputations sorted highest first, with standing (Neutral/Friendly/Honored...) and progress within the current tier.",
  { ...charArgs, filter: z.string().optional().describe("Case-insensitive substring to filter faction names") },
  async (a) => {
    const reps = fmt.reputations(await api.get(charPath(a, "/reputations"), "profile", { region: a.region }));
    const f = a.filter?.toLowerCase();
    return f ? reps.filter((r: any) => r.faction?.toLowerCase().includes(f)) : reps;
  },
);

tool(
  "get_character_quests",
  "Quest log: quests currently in progress. Optionally include completed quests (filterable by name) to check whether a specific quest is done.",
  {
    ...charArgs,
    include_completed: z.boolean().optional().describe("Also return completed quests (default false)"),
    completed_filter: z.string().optional().describe("Substring filter applied to completed quest names"),
  },
  async (a) => {
    const q = await api.get(charPath(a, "/quests"), "profile", { region: a.region });
    const result: any = { in_progress: (q.in_progress ?? []).map((x: any) => ({ name: x.name, id: x.id })) };
    if (a.include_completed || a.completed_filter) {
      const c = await api.get(charPath(a, "/quests/completed"), "profile", { region: a.region });
      let list = (c.quests ?? []).map((x: any) => ({ name: x.name, id: x.id }));
      result.completed_total = list.length;
      const f = a.completed_filter?.toLowerCase();
      if (f) list = list.filter((x: any) => x.name?.toLowerCase().includes(f));
      result.completed = list;
    }
    return result;
  },
);

tool(
  "get_character_achievements",
  "Achievement summary: totals, per-category counts, most recent completions, and in-progress achievements with criteria progress.",
  { ...charArgs, recent: z.number().int().min(1).max(50).optional().describe("How many recent achievements (default 10)") },
  async (a) => fmt.achievements(await api.get(charPath(a, "/achievements"), "profile", { region: a.region }), a.recent ?? 10),
);

tool(
  "get_character_encounters",
  "Dungeon and raid boss kill progress (per instance/difficulty). May be empty early in leveling.",
  { ...charArgs, kind: z.enum(["dungeons", "raids", "both"]).optional().describe("Default both") },
  async (a) => {
    const kinds = a.kind && a.kind !== "both" ? [a.kind] : ["dungeons", "raids"];
    const out: Record<string, any> = {};
    for (const k of kinds) {
      const r = await api.get(charPath(a, `/encounters/${k}`), "profile", { region: a.region });
      out[k] = fmt.clean(r.expansions ?? r.instances ?? []) ;
    }
    return out;
  },
);

tool(
  "get_character_media",
  "Character render/avatar image URLs (can 404 for hours after a character first appears).",
  charArgs,
  async (a) => {
    const m = await api.get(charPath(a, "/character-media"), "profile", { region: a.region });
    return Object.fromEntries((m.assets ?? []).map((x: any) => [x.key, x.value]));
  },
);

tool(
  "get_character_collections",
  "Collections (mounts, pets, toys, heirlooms, transmogs) for a character.",
  { ...charArgs, type: z.enum(["mounts", "pets", "toys", "heirlooms", "transmogs"]).describe("Which collection") },
  async (a) => {
    const r = await api.get(charPath(a, `/collections/${a.type}`), "profile", { region: a.region });
    return fmt.clean(r);
  },
);

// ---------- guild ----------

tool(
  "get_guild",
  "Guild info (member count, faction, ruleset, created date) and optionally the roster with level/class/race/rank, sorted by level.",
  {
    slug: z.string().describe('Guild slug, e.g. "stay-classy" (lowercase, spaces → dashes). The character overview includes it.'),
    include_roster: z.boolean().optional().describe("Include member list (default true)"),
    min_level: z.number().int().optional().describe("Only roster members at or above this level"),
    region: regionArg,
  },
  async (a) => {
    const slug = a.slug.trim().toLowerCase().replace(/\s+/g, "-");
    const g = await api.get(`/data/wow/guild/${encodeURIComponent(slug)}`, "profile", { region: a.region });
    const result: any = {
      name: g.name,
      faction: g.faction?.name,
      ruleset: g.ruleset?.name,
      member_count: g.member_count,
      achievement_points: g.achievement_points,
      created: fmt.iso(g.created_timestamp),
    };
    if (a.include_roster !== false) {
      const [r, { classNames, raceNames }] = await Promise.all([
        api.get(`/data/wow/guild/${encodeURIComponent(slug)}/roster`, "profile", { region: a.region }),
        lookups(a.region),
      ]);
      result.roster = (r.members ?? [])
        .map((m: any) => ({
          name: `${m.character.name} ${m.character.surname ?? ""}`.trim(),
          level: m.character.level,
          class: classNames.get(m.character.playable_class?.id),
          race: raceNames.get(m.character.playable_race?.id),
          rank: m.rank,
        }))
        .filter((m: any) => a.min_level == null || m.level >= a.min_level)
        .sort((x: any, y: any) => y.level - x.level || x.rank - y.rank);
    }
    return result;
  },
);

// ---------- game data ----------

tool(
  "get_item",
  "Item details by item id: quality, item level, required level, slot, armor/weapon stats, effects, set, prices (Blizzard API). Set include_sources for where it comes from (drops with rates, quest rewards, vendors) via the EverlookDB fan database. If Blizzard has no record (common in Forever right now), falls back to the fan database.",
  {
    item_id: z.number().int().describe("Item id (equipment, quest rewards and search_items results include ids)"),
    include_sources: z.boolean().optional().describe("Add drop sources / quest rewards / vendors from EverlookDB (default false)"),
    max_chars: z.number().int().optional().describe("Fan-database text limit (default 3000)"),
    region: regionArg,
  },
  async (a) => {
    let blizzard: any;
    let blizzardError: string | undefined;
    try {
      blizzard = fmt.item(await api.get(`/data/wow/item/${a.item_id}`, "static", { region: a.region }));
    } catch (e) {
      blizzardError = (e as Error).message;
    }
    if (blizzard && !a.include_sources) return blizzard;
    const fan = await fanDb.page("item", a.item_id, a.max_chars ?? 3000).catch((e) => ({ error: (e as Error).message }));
    return { blizzard: blizzard ?? { error: blizzardError }, fan_db: fan };
  },
);

// ---------- zones, quests, NPCs ----------

tool(
  "find_zone",
  "Find WoW Forever zones (and dungeons/cities with quests) by name; returns zone ids for get_zone / find_quest.",
  { name: z.string().describe('Zone name or part of it, e.g. "barrens", "Stranglethorn"'), region: regionArg },
  async (a) => questIndex.findZones(a.name, a.region),
);

tool(
  "get_zone",
  "Zone guide: level range, faction territory, flight masters, innkeepers, trainers, vendors and notable NPCs (EverlookDB), plus the zone's full quest list (Blizzard API).",
  {
    zone: z.string().describe("Zone name or id"),
    include_quests: z.boolean().optional().describe("Include the zone's quest list (default true)"),
    max_chars: z.number().int().optional().describe("Fan-database text limit (default 6000)"),
    region: regionArg,
  },
  async (a) => {
    const matches = await questIndex.findZones(a.zone, a.region);
    if (!matches.length) throw new Error(`No zone matching "${a.zone}". Try find_zone.`);
    if (matches.length > 1 && !/^\d+$/.test(a.zone.trim()))
      return { ambiguous: true, matches, hint: "Call again with one of these ids." };
    const zone = matches[0];
    const [quests, fan] = await Promise.all([
      a.include_quests === false
        ? undefined
        : api
            .get(`/data/wow/quest/area/${zone.id}`, "static", { region: a.region })
            .then((r) => (r.quests ?? []).map((q: any) => `${q.name} #${q.id}`))
            .catch(() => undefined),
      zoneFanPage(fanDb, zone.name, a.max_chars ?? 6000),
    ]);
    return { zone, quest_count: quests?.length, quests_name_and_id: quests, fan_db: fan };
  },
);

tool(
  "find_quest",
  "Find quests by name and optionally zone, level range, faction or reputation gained. Results include level, giver and reputation (EverlookDB quest table) plus Blizzard's zones and categories. Blizzard's index is built on first use (~20s), then cached for 7 days.",
  {
    name: z.string().describe("Quest name or part of it (can be empty if another filter is given)"),
    zone: z.string().optional().describe("Zone name filter"),
    min_level: z.number().int().optional().describe("Lowest quest level"),
    max_level: z.number().int().optional().describe("Highest quest level"),
    faction: z.enum(["alliance", "horde"]).optional().describe("Only quests this faction can take (both-faction quests included)"),
    reputation: z.string().optional().describe('Reputation gained, e.g. "Thorium Brotherhood", "Thunder Bluff"'),
    limit: z.number().int().min(1).max(100).optional().describe("Default 25"),
    region: regionArg,
  },
  async (a) => {
    const [rows, index] = await Promise.allSettled([fanDb.table("quests"), questIndex.load(a.region)]);
    if (rows.status === "rejected" && index.status === "rejected") throw rows.reason;
    return searchQuests(rows.status === "fulfilled" ? rows.value : undefined, index.status === "fulfilled" ? index.value.quests : undefined, {
      ...a,
      limit: a.limit ?? 25,
    });
  },
);

tool(
  "get_quest",
  "Full quest details by id: Blizzard data (zone, type, story text, XP, money, item and reputation rewards) plus EverlookDB's quest level, minimum level, objectives, quest giver/turn-in NPCs with map coordinates, and quest chain. Quest ids come from get_character_quests, find_quest or get_zone.",
  {
    quest_id: z.number().int(),
    include_fan_db: z.boolean().optional().describe("Include EverlookDB details (default true)"),
    max_chars: z.number().int().optional().describe("Fan-database text limit (default 4000)"),
    region: regionArg,
  },
  async (a) => {
    const [blizzard, fan] = await Promise.all([
      api
        .get(`/data/wow/quest/${a.quest_id}`, "static", { region: a.region })
        .then(fmt.quest)
        .catch((e) => ({ error: (e as Error).message })),
      a.include_fan_db === false
        ? undefined
        : fanDb.page("quest", a.quest_id, a.max_chars ?? 4000).catch((e) => ({ error: (e as Error).message })),
    ]);
    return { blizzard, fan_db: fan };
  },
);

tool(
  "get_npc",
  "NPC / creature details from EverlookDB: level, type, hostility, zone and map coordinates, drops with drop chances, skinning loot, quests it starts or ends. NPC ids come from quest, zone and item results (related links).",
  {
    npc_id: z.number().int(),
    max_chars: z.number().int().optional().describe("Text limit (default 4000)"),
  },
  async (a) => fanDb.page("npc", a.npc_id, a.max_chars ?? 4000),
);

tool(
  "find_npc",
  "Find WoW Forever NPCs by name, zone, service (trainer, vendor, innkeeper, flight master, auctioneer, banker, stable master, repair, …), profession or class they train, or goods they sell (EverlookDB). Returns ids for get_npc, which has map coordinates and hostility.",
  {
    name: z.string().optional().describe("Part of the NPC's name"),
    zone: z.string().optional().describe("Part of the zone name"),
    service: z.string().optional().describe('e.g. "trainer", "innkeeper", "flight master", "vendor", "auctioneer", "banker"'),
    trains: z.string().optional().describe('Profession or class trained, e.g. "Blacksmithing", "Rogue"'),
    sells: z.string().optional().describe('Goods sold, e.g. "Tailoring patterns", "Flux"'),
    limit: z.number().int().min(1).max(100).optional().describe("Default 25"),
  },
  async (a) => findNpcs(await fanDb.table("npcs"), a),
);

tool(
  "get_server_status",
  "WoW Forever server status per region from EverlookDB: up/down, patch rolling out, client build, and how fresh Blizzard's auction data is.",
  { region: z.string().optional().describe('Region, e.g. "us" or "eu" (default: all)') },
  async (a) => formatStatus(await fanDb.status(), a.region),
);

tool(
  "lookup_fan_db",
  `Read one record from EverlookDB, a community WoW Forever database, by type and id (${EVERLOOK_TYPES.join(", ")}). Use it for objects (herb/ore nodes, chests) and spells, or for more text than the other tools show. One record per call. It is not a search, so get ids from other tools' results.`,
  {
    type: z.enum(EVERLOOK_TYPES),
    id: z.number().int(),
    max_chars: z.number().int().optional().describe("Text limit (default 5000)"),
  },
  async (a) => fanDb.page(a.type, a.id, a.max_chars ?? 5000),
);

tool(
  "search_spells",
  "Search WoW Forever spells/abilities by name (Blizzard API). Returns ids for lookup_fan_db type=spell.",
  { name: z.string(), page_size: z.number().int().min(1).max(100).optional().describe("Default 20"), region: regionArg },
  async (a) => {
    const r = await api.get("/data/wow/search/spell", "static", {
      region: a.region,
      query: { [`name.${LOCALE}`]: a.name, orderby: "id", _pageSize: a.page_size ?? 20 },
    });
    const loc = (x: any) => (x && typeof x === "object" ? x[LOCALE] ?? x.en_US : x);
    return { page_count: r.pageCount, results: (r.results ?? []).map((x: any) => ({ id: x.data?.id, name: loc(x.data?.name) })) };
  },
);

tool(
  "get_recipe",
  "Profession recipe by id: crafted item and reagents with quantities (Blizzard API). Recipe ids come from get_character_professions with include_recipes.",
  { recipe_id: z.number().int(), region: regionArg },
  async (a) => {
    const r = await api.get(`/data/wow/recipe/${a.recipe_id}`, "static", { region: a.region });
    return {
      id: r.id,
      name: r.name,
      crafts: r.crafted_item ? { name: r.crafted_item.name, id: r.crafted_item.id, quantity: r.crafted_quantity?.value } : undefined,
      reagents: r.reagents?.map((x: any) => ({ name: x.reagent?.name, id: x.reagent?.id, quantity: x.quantity })),
      rank: r.rank,
      description: r.description,
    };
  },
);

tool(
  "search_items",
  "Search WoW Forever items by name (substring match). Returns ids you can pass to get_item.",
  {
    name: z.string().describe("Item name or part of it"),
    page: z.number().int().min(1).optional(),
    page_size: z.number().int().min(1).max(100).optional().describe("Default 20"),
    region: regionArg,
  },
  async (a) => {
    const r = await api.get("/data/wow/search/item", "static", {
      region: a.region,
      query: { [`name.${LOCALE}`]: a.name, orderby: "id", _page: a.page ?? 1, _pageSize: a.page_size ?? 20 },
    });
    return { page: r.page, page_count: r.pageCount, results: (r.results ?? []).map((x: any) => fmt.searchItem(x, LOCALE)) };
  },
);

tool(
  "get_rulesets",
  "WoW Forever rulesets (replace realms — e.g. Normal, PvP) with status.",
  { region: regionArg },
  async (a) => {
    const idx = await api.get("/data/wow/ruleset/index", "dynamic", { region: a.region });
    return Promise.all(
      (idx.rulesets ?? []).map(async (r: any) => {
        const d = await api.get(`/data/wow/ruleset/${r.id}`, "dynamic", { region: a.region });
        return { id: d.id, name: d.name, status: d.status?.name };
      }),
    );
  },
);

tool(
  "blizzard_api_get",
  "Escape hatch: raw GET against the Blizzard API with a WoW Forever namespace, for endpoints not covered by other tools (e.g. /data/wow/quest/{id}, /data/wow/spell/{id}, /profile/wow/character/{name}-{surname}/titles). Links are stripped from the response. Avoid auction endpoints unless needed: responses can be ~9 MB.",
  {
    path: z.string().describe("API path starting with /, e.g. /data/wow/quest/1153"),
    namespace: z
      .string()
      .describe('"static" (game data), "dynamic" (rulesets, auctions), "profile" (characters, guilds), or a full namespace string'),
    query: z.record(z.string(), z.string()).optional().describe("Extra query parameters"),
    max_chars: z.number().int().optional().describe("Truncate output to this many characters (default 20000)"),
    region: regionArg,
  },
  async (a) => {
    const data = fmt.clean(await api.get(a.path, a.namespace, { region: a.region, query: a.query }));
    const text = JSON.stringify(data, null, 1);
    const max = a.max_chars ?? 20000;
    return text.length > max ? { truncated: true, total_chars: text.length, preview: text.slice(0, max) } : data;
  },
);

// ---------- auction tools ----------

const defaultCharacter = DEFAULT_NAME && DEFAULT_SURNAME ? { name: DEFAULT_NAME, surname: DEFAULT_SURNAME } : undefined;
let auctionCfg: AuctionConfig | undefined;
let auctionStore: import("./auction/store.js").AuctionStore | undefined;
let registered = false;
try {
  const cfg = loadAuctionConfig(process.env, resolve(CACHE_DIR, ".."));
  const characters = parseCharacters(process.env.WOW_CHARACTERS, defaultCharacter);
  const { AuctionStore } = await import("./auction/store.js");
  const store = new AuctionStore(cfg.dbPath);
  registered = true;
  registerAuctionTools(tool, {
    api,
    store,
    cfg,
    fanDb,
    cacheDir: CACHE_DIR,
    items: itemNames,
    recipes: new RecipeBook(api, fanDb, CACHE_DIR),
    defaultCharacter,
    characters,
    importGame: gameImporter({ api, store, cfg, region: REGION, defaultCharacter }),
  });
  auctionCfg = cfg;
  auctionStore = store;
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  console.error("[wow-forever-mcp] auction tools disabled:", message);
  if (!registered) {
    // Say why in chat instead of the auction tools silently missing.
    tool(
      "get_auction_houses",
      "Auction house status. The auction tools are disabled right now; this returns the reason (usually an invalid AH_* setting in .env, or Node older than 22.13).",
      {},
      async () => ({
        status: "auction tools disabled",
        error: message,
        hint: "Fix the setting in .env (see .env.example and the README), or use Node 22.13 or newer, then restart Claude.",
      }),
    );
  }
}

// ---------- start ----------

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[wow-forever-mcp] ready (region ${REGION}${DEFAULT_NAME ? `, default ${DEFAULT_NAME} ${DEFAULT_SURNAME}` : ""})`);

// Auction collection runs in a worker thread with its own DB connection, so fetching, parsing and
// saving never block this process's stdio loop. A crashed worker is replaced on the next tick.
if (auctionCfg?.collect && auctionStore) {
  const cfg = auctionCfg;
  const store = auctionStore;
  const collector = new WorkerCollector(() =>
    spawnCollectorWorker({ clientId: BLIZZARD_CLIENT_ID, clientSecret: BLIZZARD_CLIENT_SECRET, region: REGION, locale: LOCALE, cfg, defaultCharacter }),
  );
  const log = (m: string) => console.error(`[wow-forever-mcp] ${m}`);
  const collectHere = () => {
    // While the Windows tray app is collecting, this server leaves it to the tray (see auction/tray.ts).
    startCollector(withTrayStandDown(store, () => collector.run(), log), cfg.pollMinutes);
    log(`auction collector started (every ${cfg.pollMinutes} min, db ${cfg.dbPath})`);
  };
  if (process.platform === "win32") {
    // On Windows collecting is always visible: the tray app does it, and quitting the tray stops it.
    const { startTrayAsync } = await import("./maintenance.js");
    void startWindowsCollection(() => startTrayAsync(resolve(dirname(fileURLToPath(import.meta.url)), "..")), collectHere, log);
  } else {
    collectHere();
  }
}
