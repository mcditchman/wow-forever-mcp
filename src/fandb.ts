// On-demand lookups of single record pages on ZugZugDB (https://zugzugdb.com), a community
// WoW Forever database. Its data covers what Blizzard's API doesn't: quest levels, givers and
// coordinates, objectives, NPC drops, and zone level ranges and services.
//
// Etiquette (per its robots.txt and /terms): fetch only record pages when the user asks,
// never /api/, /search or exports, never walk the id space, honor Crawl-delay: 2.
// Pages are cached on disk for 24h so repeat questions don't refetch.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = "https://zugzugdb.com";
export const USER_AGENT = "wow-forever-mcp/0.1 (+https://github.com/mcditchman/wow-forever-mcp; on-demand lookups, 2s spacing)";
const CRAWL_DELAY_MS = 2100;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SITEMAP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const FAN_DB_TYPES = ["quest", "item", "npc", "zone", "object", "spell", "itemset"] as const;
export type FanDbType = (typeof FAN_DB_TYPES)[number];

export interface FanDbPage {
  source: string;
  url: string;
  title?: string;
  text: string;
  truncated?: boolean;
  related: { type: string; id: number; name: string }[];
  note: string;
}

const NOTE =
  "Community fan database (ZugZugDB), not Blizzard. Lines marked 'Classic data' or 'vanilla reference' are patch 1.12 data not yet confirmed in Forever. Cite the url when quoting.";

const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;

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

export class FanDbHttpError extends Error {
  constructor(message: string, public status: number, public retryAfterMs?: number) {
    super(message);
    this.name = "FanDbHttpError";
  }
}

/** Shared throttle settings; tests shorten them. `coolDownMs` is used when a 429 has no Retry-After. */
export const fanDbThrottle = { crawlDelayMs: CRAWL_DELAY_MS, coolDownMs: 30_000 };

let lastFetch = 0;
/** Set by any 429: no ZugZugDB request (queued or new) starts before this time. */
let coolDownUntil = 0;
let queue: Promise<unknown> = Promise.resolve();

/** Test hook: forget the throttle's history. */
export function resetFanDbThrottle(): void {
  lastFetch = 0;
  coolDownUntil = 0;
}

/** A 429 pushes the shared throttle's next-allowed time to now + Retry-After (or the default cool-down). */
export function noteRateLimited(retryAfterMs: number | undefined, now = Date.now()): void {
  coolDownUntil = Math.max(coolDownUntil, now + (retryAfterMs ?? fanDbThrottle.coolDownMs));
}

/** Serialize fetches, space them by the site's crawl delay, and hold all of them during a 429 cool-down. */
function throttled<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    for (;;) {
      const wait = Math.max(lastFetch + fanDbThrottle.crawlDelayMs, coolDownUntil) - Date.now();
      if (wait <= 0) break;
      await new Promise((r) => setTimeout(r, wait));
    }
    try {
      return await fn();
    } finally {
      lastFetch = Date.now();
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

/** Throttled GET; a 429 starts the shared cool-down before the next queued request is allowed to run. */
function fanFetch(url: string, accept: string): Promise<Response> {
  return throttled(async () => {
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: accept }, redirect: "follow" });
    if (res.status === 429) noteRateLimited(parseRetryAfter(res.headers.get("retry-after")));
    return res;
  });
}

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', "#39": "'", "#x27": "'", nbsp: " ", lt: "<", gt: ">", middot: "·" };
const decode = (s: string) =>
  s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e) =>
    ENTITIES[e.toLowerCase()] ??
    (e[0] === "#" ? String.fromCodePoint(parseInt(e[1] === "x" ? e.slice(2) : e.slice(1), e[1] === "x" ? 16 : 10)) : m),
  );

// Boilerplate lines that add nothing for answering questions.
const NOISE = [
  /^Export: CSV/i, /^Link in game/i, /^BBCode/i, /^Log in to post/i, /^No comments/i, /^Back \| Top/i,
  /^3D Model/i, /^Drag to rotate/i, /^View in\s*3D/i, /^Larger map/i, /^Click the map/i, /^Page: \d+ of/i,
];

export function extract(html: string, url: string, maxChars: number): FanDbPage {
  const title = decode(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, "").trim() ?? "") || undefined;
  const main = html.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? html;

  const related = new Map<string, { type: string; id: number; name: string }>();
  for (const m of main.matchAll(/<a[^>]+href="\/(quest|item|npc|zone|object|spell|itemset)\/(\d+)(?:\/[^"#]*)?"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const name = decode(m[3].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    const key = `${m[1]}:${m[2]}`;
    if (name && !related.has(key)) related.set(key, { type: m[1], id: Number(m[2]), name });
  }

  let text = decode(
    main
      .replace(/<(script|style|nav|svg|noscript|button|form)[\s\S]*?<\/\1>/gi, "")
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d|\/section|\/table)[^>]*>/gi, "\n")
      .replace(/<\/t[dh]>/gi, " | ")
      .replace(/<[^>]+>/g, ""),
  )
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").replace(/\s*\|\s*$/, "").trim())
    .filter((l) => l && !NOISE.some((r) => r.test(l)))
    .join("\n")
    .replace(/\s*Waypoint command(Copy \/way)?/g, "");

  const truncated = text.length > maxChars;
  if (truncated) text = text.slice(0, maxChars) + "\n…[truncated; raise max_chars for more]";
  return { source: "ZugZugDB", url, title, text, truncated: truncated || undefined, related: [...related.values()].slice(0, 80), note: NOTE };
}

export class FanDb {
  constructor(private cacheDir: string) {
    mkdirSync(cacheDir, { recursive: true });
  }

  private async html(type: FanDbType, id: number): Promise<{ html: string; url: string }> {
    const file = join(this.cacheDir, `${type}-${id}.json`);
    if (existsSync(file)) {
      const c = JSON.parse(readFileSync(file, "utf8"));
      if (Date.now() - c.at < CACHE_TTL_MS) return c;
    }
    const res = await fanFetch(`${BASE}/${type}/${id}`, "text/html");
    if (res.status === 404) throw new FanDbHttpError(`ZugZugDB has no ${type} ${id}.`, 404);
    if (!res.ok) throw new FanDbHttpError(`ZugZugDB returned ${res.status} for ${type} ${id}.`, res.status, parseRetryAfter(res.headers.get("retry-after")));
    const out = { html: await res.text(), url: res.url, at: Date.now() };
    writeFileSync(file, JSON.stringify(out));
    return out;
  }

  /** Fetch a ZugZugDB sitemap XML (same throttle and User-Agent), cached on disk for 30 days. */
  async sitemap(url: string): Promise<string> {
    if (!/^https:\/\/zugzugdb\.com\/sitemap[A-Za-z0-9_-]*\.xml$/.test(url)) {
      throw new Error(`Only https://zugzugdb.com/sitemap*.xml URLs are allowed, got ${url}`);
    }
    const file = join(this.cacheDir, `${url.split("/").pop()}.json`);
    if (existsSync(file)) {
      try {
        const c = JSON.parse(readFileSync(file, "utf8"));
        if (Date.now() - c.at < SITEMAP_TTL_MS) return c.xml;
      } catch {
        /* refetch */
      }
    }
    const res = await fanFetch(url, "application/xml,text/xml");
    if (!res.ok) throw new FanDbHttpError(`ZugZugDB returned ${res.status} for ${url}.`, res.status, parseRetryAfter(res.headers.get("retry-after")));
    const xml = await res.text();
    writeFileSync(file, JSON.stringify({ xml, at: Date.now() }));
    return xml;
  }

  async page(type: FanDbType, id: number, maxChars = 4000): Promise<FanDbPage> {
    if (!FAN_DB_TYPES.includes(type)) throw new Error(`Unsupported type ${type}`);
    if (!Number.isInteger(id) || id <= 0) throw new Error("id must be a positive integer");
    const { html, url } = await this.html(type, id);
    return extract(html, url, maxChars);
  }
}
