import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BlizzardApiError, type BlizzardClient } from "../blizzard.js";
import type { ItemRow } from "../everlook.js";

export interface ItemTable {
  table(name: "items"): Promise<ItemRow[]>;
}

/**
 * A cached item: its name, plus its vendor purchase and sell prices once read from Blizzard. Old caches hold a bare name.
 * `missingAt` (no name) marks an item Blizzard answered 404 for at that time (ms).
 */
type DiskEntry = string | { name: string; purchasePrice?: number; sellPrice?: number; level?: number } | { missingAt: number };

/** The fields ItemNames keeps from Blizzard's item response. */
interface ItemFacts {
  name?: string;
  purchasePrice?: number;
  sellPrice?: number;
  level?: number;
}

/**
 * Item lookups in flight at once in names() and sellPrices(): a list of uncached items cost one round trip each when
 * serial; 5 at ~75 ms each stays well under Blizzard's 100 requests a second.
 */
const LOOKUP_CONCURRENCY = 5;

/**
 * How long a Blizzard 404 for an item is believed before asking again. Many AH items are not in the game's static
 * namespace; asking again on every new process cost a round trip per item on each tool call.
 */
const MISSING_TTL_MS = 7 * 86_400_000;

/** f over every id, at most LOOKUP_CONCURRENCY at a time; the map keeps the ids' order. */
async function lookupAll<T>(ids: number[], f: (id: number) => Promise<T>): Promise<Map<number, T>> {
  const found = new Array<T>(ids.length);
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const i = next++;
      found[i] = await f(ids[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, ids.length) }, worker));
  return new Map(ids.map((id, i) => [id, found[i]]));
}

export class ItemNames {
  private mem = new Map<number, string>();
  private disk: Record<string, DiskEntry> | undefined;
  private prices = new Map<number, number>();
  private sells = new Map<number, number>();
  private levels = new Map<number, number>();
  /** In-flight item fetches, so concurrent lookups of one item share one request. */
  private fetching = new Map<number, Promise<ItemFacts | undefined>>();
  private tableNames: Promise<Map<number, string>> | undefined;
  private file: string;

  constructor(
    private api: Pick<BlizzardClient, "get">,
    private cacheDir: string,
    private items: ItemTable,
    private locale = "en_US",
  ) {
    this.file = join(cacheDir, "item-names.json");
  }

  private loadDisk(): Record<string, DiskEntry> {
    if (!this.disk) {
      try {
        this.disk = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
      } catch {
        this.disk = {};
      }
    }
    return this.disk!;
  }

  private diskEntry(id: number): { name: string; purchasePrice?: number; sellPrice?: number; level?: number } | undefined {
    const e = this.loadDisk()[String(id)];
    return typeof e === "string" ? { name: e } : e && "name" in e ? e : undefined;
  }

  /** Whether Blizzard answered 404 for the item within MISSING_TTL_MS. */
  private knownMissing(id: number): boolean {
    const e = this.loadDisk()[String(id)];
    return typeof e === "object" && e !== null && "missingAt" in e && Date.now() - e.missingAt < MISSING_TTL_MS;
  }

  private writeDisk(): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.loadDisk()));
    } catch {
      /* the name cache is an optimisation */
    }
  }

  /** Writes the item's facts, keeping prices an older entry already has. */
  private saveEntry(id: number, f: ItemFacts & { name: string }): void {
    const disk = this.loadDisk();
    const before = this.diskEntry(id);
    const purchasePrice = f.purchasePrice ?? before?.purchasePrice;
    const sellPrice = f.sellPrice ?? before?.sellPrice;
    const level = f.level ?? before?.level;
    disk[String(id)] =
      purchasePrice === undefined && sellPrice === undefined && level === undefined
        ? f.name
        : {
            name: f.name,
            ...(purchasePrice !== undefined ? { purchasePrice } : {}),
            ...(sellPrice !== undefined ? { sellPrice } : {}),
            ...(level !== undefined ? { level } : {}),
          };
    this.writeDisk();
  }

  /**
   * Blizzard's item response for `itemId`, once per call in flight: its name and vendor prices are remembered (and
   * written to disk with the name). Undefined when the request fails; a later call asks again, except after a 404,
   * which is remembered on disk for MISSING_TTL_MS.
   */
  private fetchItem(itemId: number): Promise<ItemFacts | undefined> {
    if (this.knownMissing(itemId)) return Promise.resolve(undefined);
    let p = this.fetching.get(itemId);
    if (!p) {
      const path = `/data/wow/item/${itemId}`;
      p = this.api.get(path, "static").then(
        (r) => {
          const name = typeof r?.name === "string" ? r.name : r?.name?.en_US;
          const facts: ItemFacts = {
            name: name || undefined,
            purchasePrice: typeof r?.purchase_price === "number" ? r.purchase_price : undefined,
            sellPrice: typeof r?.sell_price === "number" ? r.sell_price : undefined,
            level: typeof r?.level === "number" ? r.level : undefined,
          };
          if (facts.level !== undefined) this.levels.set(itemId, facts.level);
          if (facts.purchasePrice !== undefined) this.prices.set(itemId, facts.purchasePrice);
          if (facts.sellPrice !== undefined) this.sells.set(itemId, facts.sellPrice);
          if (facts.name) {
            this.mem.set(itemId, facts.name);
            this.saveEntry(itemId, { ...facts, name: facts.name });
          }
          return facts;
        },
        (e) => {
          // Only the item endpoint's own 404 says the item is missing (not one from /token); a cached name is kept.
          if (e instanceof BlizzardApiError && e.status === 404 && e.path === path && !this.diskEntry(itemId)) {
            this.loadDisk()[String(itemId)] = { missingAt: Date.now() };
            this.writeDisk();
          }
          return undefined;
        },
      );
      this.fetching.set(itemId, p);
      void p.finally(() => this.fetching.delete(itemId));
    }
    return p;
  }

  /** EverlookDB's item names, id → name, loaded once; a failed load is retried by the next call. */
  private loadTable(): Promise<Map<number, string>> {
    this.tableNames ??= this.items.table("items").then(
      (rows) => new Map(rows.filter((r) => typeof r?.id === "number" && r.name).map((r) => [r.id, r.name])),
      (e) => {
        this.tableNames = undefined;
        throw e;
      },
    );
    return this.tableNames;
  }

  async name(itemId: number): Promise<string> {
    const cached = this.mem.get(itemId) ?? this.diskEntry(itemId)?.name;
    if (cached) {
      this.mem.set(itemId, cached);
      return cached;
    }
    const n = (await this.fetchItem(itemId))?.name;
    if (n) return n;
    try {
      const t = (await this.loadTable()).get(itemId);
      if (t) {
        this.mem.set(itemId, t);
        return t;
      }
    } catch {
      /* items table unavailable */
    }
    return `item ${itemId}`;
  }

  /** Vendor purchase price in copper (0 when not sold), from the same Blizzard item response as names. */
  async vendorPrice(itemId: number): Promise<number | undefined> {
    const known = this.prices.get(itemId) ?? this.diskEntry(itemId)?.purchasePrice;
    if (known !== undefined) {
      this.prices.set(itemId, known);
      return known;
    }
    const f = await this.fetchItem(itemId);
    return f?.purchasePrice;
  }

  /** Vendor sell price in copper (what a vendor pays; AH deposits are based on it), from the same Blizzard item response. */
  async sellPrice(itemId: number): Promise<number | undefined> {
    const known = this.sells.get(itemId) ?? this.diskEntry(itemId)?.sellPrice;
    if (known !== undefined) {
      this.sells.set(itemId, known);
      return known;
    }
    const f = await this.fetchItem(itemId);
    return f?.sellPrice;
  }

  /** Item level, from the same Blizzard item response as names; undefined when the lookup fails. */
  async itemLevel(itemId: number): Promise<number | undefined> {
    const known = this.levels.get(itemId) ?? this.diskEntry(itemId)?.level;
    if (known !== undefined) {
      this.levels.set(itemId, known);
      return known;
    }
    return (await this.fetchItem(itemId))?.level;
  }

  async names(ids: number[]): Promise<Map<number, string>> {
    return lookupAll(ids, (id) => this.name(id));
  }

  /** sellPrice of each id (undefined where the lookup fails). */
  async sellPrices(ids: number[]): Promise<Map<number, number | undefined>> {
    return lookupAll(ids, (id) => this.sellPrice(id));
  }

  async find(query: string, limit = 10): Promise<{ id: number; name: string }[]> {
    const q = query.trim().toLowerCase().replace(/\s+/g, " ");
    if (!q) return [];
    const names = new Map<number, string>();
    try {
      for (const [id, n] of await this.loadTable()) names.set(id, n);
    } catch {
      /* items table unavailable: Blizzard search below */
    }
    const isExact = () => [...names.values()].some((n) => n.toLowerCase() === q);
    if (!isExact()) {
      try {
        const r = await this.api.get("/data/wow/search/item", "static", {
          query: { [`name.${this.locale}`]: query, orderby: "id", _pageSize: 20 },
        });
        for (const x of r?.results ?? []) {
          const nm = x?.data?.name;
          const n = typeof nm === "string" ? nm : (nm?.[this.locale] ?? nm?.en_US);
          if (typeof x?.data?.id === "number" && n) names.set(x.data.id, n);
        }
      } catch {
        /* items-table results still apply */
      }
    }
    const exact: number[] = [];
    const prefix: number[] = [];
    const sub: number[] = [];
    for (const [id, n] of names) {
      const text = n.toLowerCase();
      if (text === q) exact.push(id);
      else if (text.startsWith(q)) prefix.push(id);
      else if (text.includes(q)) sub.push(id);
    }
    const byId = (a: number, b: number) => a - b;
    return [...exact.sort(byId), ...prefix.sort(byId), ...sub.sort(byId)]
      .slice(0, limit)
      .map((id) => ({ id, name: names.get(id)! }));
  }
}
