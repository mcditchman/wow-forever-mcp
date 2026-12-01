import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BlizzardClient } from "../blizzard.js";
import type { ItemRow } from "../everlook.js";

export interface ItemTable {
  table(name: "items"): Promise<ItemRow[]>;
}

export class ItemNames {
  private mem = new Map<number, string>();
  private disk: Record<string, string | { name: string; purchasePrice?: number }> | undefined;
  private prices = new Map<number, number>();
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

  private loadDisk(): Record<string, string | { name: string; purchasePrice?: number }> {
    if (!this.disk) {
      try {
        this.disk = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
      } catch {
        this.disk = {};
      }
    }
    return this.disk!;
  }

  private diskName(id: number): string | undefined {
    const e = this.loadDisk()[String(id)];
    return typeof e === "string" ? e : e?.name;
  }

  private saveName(id: number, name: string, purchasePrice?: number): void {
    const disk = this.loadDisk();
    disk[String(id)] = purchasePrice === undefined ? name : { name, purchasePrice };
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      writeFileSync(this.file, JSON.stringify(disk));
    } catch {
      /* the name cache is an optimisation */
    }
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
    const cached = this.mem.get(itemId) ?? this.diskName(itemId);
    if (cached) {
      this.mem.set(itemId, cached);
      return cached;
    }
    try {
      const r = await this.api.get(`/data/wow/item/${itemId}`, "static");
      const n = typeof r?.name === "string" ? r.name : r?.name?.en_US;
      if (n) {
        const price = typeof r?.purchase_price === "number" ? r.purchase_price : undefined;
        this.mem.set(itemId, n);
        if (price !== undefined) this.prices.set(itemId, price);
        this.saveName(itemId, n, price);
        return n;
      }
    } catch {
      /* fall back to the items table */
    }
    try {
      const n = (await this.loadTable()).get(itemId);
      if (n) {
        this.mem.set(itemId, n);
        return n;
      }
    } catch {
      /* items table unavailable */
    }
    return `item ${itemId}`;
  }

  /** Vendor purchase price in copper (0 when not sold), from the same Blizzard item response as names. */
  async vendorPrice(itemId: number): Promise<number | undefined> {
    const known = this.prices.get(itemId);
    if (known !== undefined) return known;
    const e = this.loadDisk()[String(itemId)];
    if (typeof e === "object" && e.purchasePrice !== undefined) {
      this.prices.set(itemId, e.purchasePrice);
      return e.purchasePrice;
    }
    try {
      const r = await this.api.get(`/data/wow/item/${itemId}`, "static");
      const n = typeof r?.name === "string" ? r.name : r?.name?.en_US;
      const price = typeof r?.purchase_price === "number" ? r.purchase_price : undefined;
      if (n && price !== undefined) {
        this.mem.set(itemId, n);
        this.prices.set(itemId, price);
        this.saveName(itemId, n, price);
      }
      return price;
    } catch {
      return undefined;
    }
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
