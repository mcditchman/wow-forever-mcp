// On-demand lookups on EverlookDB (https://everlookdb.com), a community WoW Forever database. It covers
// what Blizzard's API doesn't: quest levels, givers and objectives, NPC levels, spawns and drops, zone
// level ranges, ore/herb nodes and profession skill-up levels.
//
// Etiquette: record pages, the documented per-record API and the whole-table downloads only, never
// /api/v1/search or /api/v1/query. An optional free key (EVERLOOK_API_KEY) raises the limit from 5 to
// 50 requests a second. A 429 holds every request until its Retry-After has passed. Pages are cached
// on disk for 24h, tables for 7 days; nothing downloaded is redistributed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = "https://everlookdb.com";
export const USER_AGENT = "wow-forever-mcp/0.1 (+https://github.com/mcditchman/wow-forever-mcp)";
const PAGE_TTL_MS = 24 * 60 * 60 * 1000;
const TABLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;

export const EVERLOOK_TYPES = ["quest", "item", "npc", "zone", "object", "spell"] as const;
export type EverlookType = (typeof EVERLOOK_TYPES)[number];

export interface FanPage {
  source: "EverlookDB";
  url: string;
  title?: string;
  text: string;
  truncated?: boolean;
  related: { type: string; id: number; name: string }[];
  note: string;
}

export interface SpellRow {
  id: number;
  name: string;
  skill: string;
  skilltype: string;
  skillrank: number;
  yellow: number;
  green: number;
  gray: number;
  creates: number;
  /** How it is learned, comma list: "trainer", "recipe", "quest", "auto", … */
  source: string;
  /** Training cost in copper (trainer recipes). */
  train_cost: number;
  /** Item id of the recipe item that teaches it, 0 if none. */
  recipe: number;
  /** "itemId:qty,itemId:qty" */
  reagent_ids: string;
  /** "Mithril Bar x10, Guardian Gloves" — names in the same order as reagent_ids */
  reagents: string;
  yield: number;
  /** Cooldown between crafts (ms), 0 if none. */
  cooldown_ms?: number;
}
export interface ItemRow {
  id: number;
  name: string;
  /** How it is obtained, comma list: "vendor", "drop", "crafted", … */
  source?: string;
}
export interface ZoneRow {
  id: number;
  name: string;
  min_level: number;
  max_level: number;
  faction: string;
  continent: string;
}
export interface NpcRow {
  id: number;
  name: string;
  title?: string;
  level?: number;
  maxlevel?: number;
  zone?: string;
  /** Comma list, e.g. "quests, vendor, trainer". */
  services?: string;
  /** Profession or class trained, e.g. "Blacksmithing", "Rogue". */
  trains?: string;
  /** Comma list of goods, e.g. "Leatherworking patterns, Enchanting formulas". */
  sells?: string;
  teaches?: string;
}
export interface QuestRow {
  id: number;
  name: string;
  /** 0 when unknown. */
  level: number;
  reqlevel: number;
  zone?: string;
  zone_id?: number;
  /** "alliance" | "horde" | "both" */
  faction?: string;
  giver?: string;
  giver_id?: number;
  /** Comma list, e.g. "Thunder Bluff +100". */
  reputation?: string;
  xp?: number;
}
export interface EnchantRow {
  id: number;
  name: string;
  spell?: string;
  spell_id?: number;
  effect?: string;
  slot?: string;
  profession?: string;
  skillrank: number;
  yellow: number;
  green: number;
  gray: number;
  reagents?: string;
  reagent_ids?: string;
  learn?: string;
  temporary?: number;
  url?: string;
  /** Stat columns: sta, agi, str, int, spi, armor, attack_power, spell_power, healing, … */
  [stat: string]: unknown;
}

const NOTE =
  "EverlookDB (community fan database, not Blizzard). Entries marked ≈ are classic-db (Classic 1.12) estimates, not confirmed in Forever. Cite the url when quoting.";

/** Parse a Retry-After header (delta-seconds or HTTP date) to ms, clamped to [0, 10 min]. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(v)) ms = Number(v) * 1000;
  else {
    const t = Date.parse(v);
    if (Number.isNaN(t)) return undefined;
    ms = t - now;
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

export class EverlookHttpError extends Error {
  constructor(message: string, public status: number, public retryAfterMs?: number) {
    super(message);
    this.name = "EverlookHttpError";
  }
}

/**
 * Shared 429 settings; tests shorten them. `coolDownMs` is used when a 429 has no Retry-After; a request facing a
 * longer wait than `maxWaitMs` fails at once rather than outliving the MCP client's timeout.
 */
export const everlookThrottle = { coolDownMs: 30_000, maxWaitMs: 20_000 };

const unexpected = (what: string, status: number) => new EverlookHttpError(`EverlookDB returned an unexpected response for ${what}.`, status);
/** Set by any 429: no EverlookDB request starts before this time. */
let coolDownUntil = 0;

/** Test hook: forget any cool-down. */
export function resetEverlookThrottle(): void {
  coolDownUntil = 0;
}

const LINK = /\[([^\]]+)\]\(https:\/\/everlookdb\.com\/(quest|item|npc|zone|object|spell)\/(\d+)(?:\/[^)\s]*)?\)/g;

/** An EverlookDB Markdown page as a tool answer: title, links to other records, and the text (truncated to maxChars). */
export function markdownToPage(md: string, url: string, maxChars: number): FanPage {
  const title = md.match(/^#\s+(.+)$/m)?.[1]?.trim() || undefined;
  const related = new Map<string, { type: string; id: number; name: string }>();
  for (const m of md.matchAll(LINK)) {
    const key = `${m[2]}:${m[3]}`;
    if (!related.has(key)) related.set(key, { type: m[2], id: Number(m[3]), name: m[1].trim() });
  }
  let text = md.trim();
  const truncated = text.length > maxChars;
  if (truncated) text = text.slice(0, maxChars) + "\n…[truncated; raise max_chars for more]";
  return { source: "EverlookDB", url, title, text, truncated: truncated || undefined, related: [...related.values()].slice(0, 80), note: NOTE };
}

/** EverlookDB zone id (UiMapID) for a zone name, ignoring case and a leading "The". */
export function zoneIdByName(zones: ZoneRow[], name: string): number | undefined {
  const norm = (s: string) => s.trim().toLowerCase().replace(/^the\s+/, "").replace(/\s+/g, " ");
  const want = norm(name);
  return zones.find((z) => norm(z.name) === want)?.id;
}

const coord = (v: number) => (v / 10).toFixed(1);

/** Player-seen (crowd) and classic-db (base) object data as readable text; `related` lists the looted items. */
function renderObject(id: number, crowd: any, base: any): { title?: string; text: string; related: FanPage["related"] } {
  const name: string | undefined = crowd?.name ?? base?.name;
  const lines = [`# ${name ?? `Object ${id}`}`, ""];
  const related: FanPage["related"] = [];
  if (crowd) {
    if (crowd.kind) lines.push(`Kind: ${crowd.kind}`);
    const seen = (crowd.positions ?? []).filter((p: any) => p?.map_name && Array.isArray(p.cells) && p.cells.length);
    if (seen.length) {
      lines.push("", "## Seen by players in WoW Forever (map coordinates)");
      for (const p of seen) {
        const spots = p.cells.slice(0, 12).map((c: number[]) => `(${coord(c[0])}, ${coord(c[1])})`).join(" ");
        lines.push(`- ${p.map_name}: ${p.cells.length} spot${p.cells.length === 1 ? "" : "s"} ${spots}${p.cells.length > 12 ? " …" : ""}`);
      }
    }
    for (const [what, loot] of Object.entries<any>(crowd.loot ?? {})) {
      if (!loot?.items?.length) continue;
      lines.push("", `## ${what} loot (${loot.n} gathered)`);
      for (const it of loot.items) {
        lines.push(`- item ${it.id}: ${Math.round((it.rate ?? 0) * 100)}% of gathers, ${it.qty} total`);
        if (!related.some((r) => r.id === it.id)) related.push({ type: "item", id: it.id, name: `item ${it.id}` });
      }
    }
  }
  if (base?.at_zones?.length) {
    const counts = new Map<string, number>();
    for (const z of base.at_zones as string[]) counts.set(z, (counts.get(z) ?? 0) + 1);
    lines.push("", "## Classic spawns (classic-db, Classic 1.12 estimates ≈)");
    for (const [z, n] of [...counts].sort((a, b) => b[1] - a[1])) lines.push(`- ${z}: ≈${n} spot${n === 1 ? "" : "s"}`);
  }
  return { title: name, text: lines.join("\n"), related };
}

export class EverlookDb {
  constructor(private cacheDir: string, private apiKey?: string) {
    mkdirSync(cacheDir, { recursive: true });
  }

  /**
   * GET with User-Agent and key. A 429 starts the shared cool-down; a long cool-down fails at once instead of
   * hanging the tool call. Redirects are followed only within everlookdb.com, so the key never leaves the site.
   * HTML (a block or maintenance page) is never accepted as data. Errors always name EverlookDB, never the key.
   */
  private async get(path: string, what: string, accept: string): Promise<Response> {
    for (let wait = coolDownUntil - Date.now(); wait > 0; wait = coolDownUntil - Date.now()) {
      if (wait > everlookThrottle.maxWaitMs) {
        throw new EverlookHttpError(`EverlookDB is rate-limiting; try again in about ${Math.ceil(wait / 1000)} s.`, 429, wait);
      }
      await new Promise((r) => setTimeout(r, wait));
    }
    const headers: Record<string, string> = { "User-Agent": USER_AGENT, Accept: accept };
    if (this.apiKey) headers["X-API-Key"] = this.apiKey;
    let url = `${BASE}${path}`;
    let res: Response;
    for (let hops = 0; ; hops++) {
      try {
        res = await fetch(url, { headers, redirect: "manual" });
      } catch (e) {
        throw new EverlookHttpError(`Could not reach EverlookDB for ${what} (${(e as Error).message}).`, 0);
      }
      if (res.status < 300 || res.status >= 400) break;
      const location = res.headers.get("location");
      const next = location ? new URL(location, url) : undefined;
      if (!next || next.origin !== BASE) throw new EverlookHttpError(`EverlookDB redirected ${what} to another site.`, res.status);
      if (hops >= 3) throw new EverlookHttpError(`EverlookDB redirected ${what} too many times.`, res.status);
      url = next.href;
    }
    if (res.ok) {
      if (/text\/html/i.test(res.headers.get("content-type") ?? "")) throw unexpected(what, res.status);
      return res;
    }
    const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
    if (res.status === 429) coolDownUntil = Math.max(coolDownUntil, Date.now() + (retryAfterMs ?? everlookThrottle.coolDownMs));
    if (res.status === 404) throw new EverlookHttpError(`EverlookDB has no ${what}.`, 404);
    throw new EverlookHttpError(`EverlookDB returned ${res.status} for ${what}.`, res.status, retryAfterMs);
  }

  private readCache(file: string, ttl: number): any {
    try {
      if (!existsSync(file)) return undefined;
      const c = JSON.parse(readFileSync(file, "utf8"));
      return Date.now() - c.at < ttl ? c : undefined;
    } catch {
      return undefined;
    }
  }

  private writeCache(file: string, value: object): void {
    try {
      writeFileSync(file, JSON.stringify({ ...value, at: Date.now() }));
    } catch {
      /* the cache is an optimisation */
    }
  }

  private async object(id: number): Promise<{ title?: string; text: string; related: FanPage["related"]; url: string }> {
    const what = `object ${id}`;
    const json = (kind: string) =>
      this.getJson(`/api/v1/${kind}/object/${id}`, what).catch((e) => {
        if (e instanceof EverlookHttpError && e.status === 404) return undefined;
        throw e;
      });
    const [crowd, base] = await Promise.all([json("crowd"), json("base")]);
    if (!crowd && !base) throw new EverlookHttpError(`EverlookDB has no ${what}.`, 404);
    // Objects have no page on the site; cite the API record.
    return { ...renderObject(id, crowd, base), url: `${BASE}/api/v1/crowd/object/${id}` };
  }

  /** GET and parse JSON; a body that isn't JSON is an "unexpected response", not a parser error. */
  private async getJson(path: string, what: string): Promise<any> {
    const res = await this.get(path, what, "application/json");
    try {
      return await res.json();
    } catch {
      throw unexpected(what, res.status);
    }
  }

  async page(type: EverlookType, id: number, maxChars = 4000): Promise<FanPage> {
    if (!EVERLOOK_TYPES.includes(type)) throw new Error(`Unsupported type ${type}`);
    if (!Number.isInteger(id) || id <= 0) throw new Error("id must be a positive integer");
    const file = join(this.cacheDir, `${type}-${id}.json`);
    let c = this.readCache(file, PAGE_TTL_MS) as { text: string; url: string } | undefined;
    if (!c) {
      if (type === "object") {
        const o = await this.object(id);
        c = { text: o.text, url: o.url };
      } else {
        const text = await (await this.get(`/${type}/${id}.md`, `${type} ${id}`, "text/markdown")).text();
        const url = text.match(/^- Page: (https:\/\/everlookdb\.com\/\S+)$/m)?.[1] ?? `${BASE}/${type}/${id}`;
        c = { text, url };
      }
      this.writeCache(file, c);
    }
    const page = markdownToPage(c.text, c.url, maxChars);
    if (type === "object") {
      // Object text links to nothing; list the looted items so callers can look them up.
      page.related = [...c.text.matchAll(/^- item (\d+):/gm)].map((m) => ({ type: "item", id: Number(m[1]), name: `item ${m[1]}` }));
    }
    return page;
  }

  /** Server and patch status per region (not cached: it changes by the minute). */
  status(): Promise<any> {
    return this.getJson("/api/v1/status", "server status");
  }

  table(name: "spells"): Promise<SpellRow[]>;
  table(name: "items"): Promise<ItemRow[]>;
  table(name: "zones"): Promise<ZoneRow[]>;
  table(name: "npcs"): Promise<NpcRow[]>;
  table(name: "quests"): Promise<QuestRow[]>;
  table(name: "enchants"): Promise<EnchantRow[]>;
  /** A whole EverlookDB table (game data only), downloaded once and cached on disk for 7 days. */
  async table(name: "spells" | "items" | "zones" | "npcs" | "quests" | "enchants"): Promise<unknown[]> {
    const file = join(this.cacheDir, `table-${name}.json`);
    const c = this.readCache(file, TABLE_TTL_MS);
    if (Array.isArray(c?.data) && c.data.length) return c.data;
    const what = `the ${name} table`;
    const body = await this.getJson(`/downloads/${name}.json`, what);
    // An empty or reshaped table would silently wipe recipe, item or zone data for a week: refuse it, don't cache it.
    if (!Array.isArray(body?.data) || !body.data.length) throw unexpected(what, 200);
    this.writeCache(file, { data: body.data });
    return body.data;
  }
}
