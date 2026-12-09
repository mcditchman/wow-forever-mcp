import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BlizzardClient } from "../blizzard.js";
import type { ItemRow } from "../everlook.js";

export interface ItemTable {
  table(name: "items"): Promise<ItemRow[]>;
}

/** A cached item: its name, plus its vendor purchase and sell prices once read from Blizzard. Old caches hold a bare name. */
type DiskEntry = string | { name: string; purchasePrice?: number; sellPrice?: number; level?: number };

/** The fields ItemNames keeps from Blizzard's item response. */
interface ItemFacts {
  name?: string;
  purchasePrice?: number;
  sellPrice?: number;
  level?: number;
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

  private diskEntry(id: number): Exclude<DiskEntry, string> | undefined {
    const e = this.loadDisk()[String(id)];
    return typeof e === "string" ? { name: e } : e;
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
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      writeFileSync(this.file, JSON.stringify(disk));
    } catch {
      /* the name cache is an optimisation */
    }
  }

  /**
   * Blizzard's item response for `itemId`, once per call in flight: its name and vendor prices are remembered (and
   * written to disk with the name). Undefined when the request fails; a later call asks again.
   */
  private fetchItem(itemId: number): Promise<ItemFacts | undefined> {
    let p = this.fetching.get(itemId);
    if (!p) {
      p = this.api.get(`/data/wow/item/${itemId}`, "static").then(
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
        () => undefined,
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
    const out = new Map<number, string>();
    for (const id of ids) out.set(id, await this.name(id));
    return out;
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
