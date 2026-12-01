// Quest/zone name index built from Blizzard's own API (the Forever API has no quest search).
// Zone ("quest area") and category quest lists are fetched once and cached on disk for 7 days.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BlizzardClient, Region } from "./blizzard.js";

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface QuestEntry {
  id: number;
  name: string;
  zones: string[];
  categories: string[];
}
export interface Zone {
  id: number;
  name: string;
}

interface IndexFile {
  at: number;
  region: Region;
  zones: Zone[];
  quests: QuestEntry[];
}

export const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

export class QuestIndex {
  private data?: IndexFile;
  private building?: Promise<IndexFile>;

  constructor(
    private api: BlizzardClient,
    private cacheDir: string,
  ) {}

  private file(region: Region) {
    return join(this.cacheDir, `quest-index-${region}.json`);
  }

  async zones(region: Region = this.api.defaultRegion): Promise<Zone[]> {
    if (this.data?.region === region) return this.data.zones;
    const idx = await this.api.get("/data/wow/quest/area/index", "static", { region });
    return (idx.areas ?? []).map((a: any) => ({ id: a.id, name: a.name }));
  }

  async findZones(query: string, region?: Region): Promise<Zone[]> {
    const zones = await this.zones(region);
    if (/^\d+$/.test(query.trim())) return zones.filter((z) => z.id === Number(query));
    const q = norm(query);
    const exact = zones.filter((z) => norm(z.name) === q);
    return exact.length ? exact : zones.filter((z) => norm(z.name).includes(q));
  }

  async load(region: Region = this.api.defaultRegion): Promise<IndexFile> {
    if (this.data && this.data.region === region && Date.now() - this.data.at < TTL_MS) return this.data;
    const f = this.file(region);
    if (existsSync(f)) {
      const d = JSON.parse(readFileSync(f, "utf8")) as IndexFile;
      if (Date.now() - d.at < TTL_MS) return (this.data = d);
    }
    this.building ??= this.build(region).finally(() => (this.building = undefined));
    return (this.data = await this.building);
  }

  private async build(region: Region): Promise<IndexFile> {
    const started = Date.now();
    const quests = new Map<number, QuestEntry>();
    const add = (q: any, zone?: string, cat?: string) => {
      const e: QuestEntry = quests.get(q.id) ?? { id: q.id, name: q.name, zones: [], categories: [] };
      if (zone && !e.zones.includes(zone)) e.zones.push(zone);
      if (cat && !e.categories.includes(cat)) e.categories.push(cat);
      quests.set(q.id, e);
    };
    const zones = await this.zones(region);
    await mapLimit(zones, 8, async (z) => {
      const r = await this.api.get(`/data/wow/quest/area/${z.id}`, "static", { region }).catch(() => null);
      for (const q of r?.quests ?? []) add(q, z.name);
    });
    const cats = await this.api.get("/data/wow/quest/category/index", "static", { region }).catch(() => ({ categories: [] }));
    await mapLimit(cats.categories ?? [], 8, async (c: any) => {
      const r = await this.api.get(`/data/wow/quest/category/${c.id}`, "static", { region }).catch(() => null);
      for (const q of r?.quests ?? []) add(q, undefined, c.name);
    });
    const data: IndexFile = { at: Date.now(), region, zones, quests: [...quests.values()] };
    writeFileSync(this.file(region), JSON.stringify(data));
    console.error(`[wow-forever-mcp] built quest index: ${data.quests.length} quests, ${zones.length} zones in ${Date.now() - started}ms`);
    return data;
  }

  async findQuests(query: string, zone?: string, region?: Region, limit = 25) {
    const d = await this.load(region);
    const q = norm(query);
    const z = zone ? norm(zone) : undefined;
    const hits = d.quests.filter(
      (e) => (!q || norm(e.name).includes(q)) && (!z || e.zones.some((n) => norm(n).includes(z))),
    );
    // Exact-name matches first, then shorter names.
    hits.sort((a, b) => Number(norm(b.name) === q) - Number(norm(a.name) === q) || a.name.length - b.name.length);
    return { total: hits.length, quests: hits.slice(0, limit) };
  }
}
