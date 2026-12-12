import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { InventoryItem } from "./gameFormat.js";

export type InventoryLocation = "bags" | "bank";

/**
 * The user's own sales record, beside the market tables. Run on every open like GAME_DDL, but these tables are NOT in
 * the store's OUR_TABLES: the record is kept forever and a schema bump must never drop it. Times are whole seconds.
 */
export const SALES_DDL = `
  CREATE TABLE IF NOT EXISTS ah_posts (
    post_id TEXT PRIMARY KEY, account TEXT NOT NULL, character TEXT NOT NULL, house INTEGER NOT NULL, at_s INTEGER NOT NULL,
    item_id INTEGER NOT NULL, item_key TEXT NOT NULL, item_name TEXT NOT NULL, link TEXT NOT NULL, quantity INTEGER NOT NULL,
    unit_price INTEGER NOT NULL, duration INTEGER NOT NULL, deposit INTEGER, auction_id INTEGER, commodity INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ah_mail (
    id INTEGER PRIMARY KEY, account TEXT NOT NULL, character TEXT NOT NULL, kind TEXT NOT NULL, item_name TEXT NOT NULL,
    count INTEGER NOT NULL, money INTEGER NOT NULL, sent_s INTEGER NOT NULL, house INTEGER NOT NULL, item_id INTEGER,
    link TEXT, other TEXT, bid INTEGER, buyout INTEGER, deposit INTEGER, cut INTEGER, invoice INTEGER NOT NULL,
    first_seen_s INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ah_mail_group ON ah_mail (account, character, kind, item_name, count, money, sent_s);
  CREATE INDEX IF NOT EXISTS ah_mail_sent ON ah_mail (sent_s);
  CREATE INDEX IF NOT EXISTS ah_posts_at ON ah_posts (at_s);
  CREATE TABLE IF NOT EXISTS ah_owned (
    account TEXT NOT NULL, character TEXT NOT NULL, house INTEGER NOT NULL, at_s INTEGER NOT NULL, auction_id INTEGER NOT NULL,
    item_id INTEGER NOT NULL, item_key TEXT NOT NULL, quantity INTEGER NOT NULL, buyout INTEGER, bid INTEGER,
    time_left_s INTEGER, status INTEGER NOT NULL,
    PRIMARY KEY (account, character, auction_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ah_owned_views (
    account TEXT NOT NULL, character TEXT NOT NULL, house INTEGER NOT NULL, at_s INTEGER NOT NULL,
    PRIMARY KEY (account, character, house)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ah_inventory_views (
    account TEXT NOT NULL, character TEXT NOT NULL, location TEXT NOT NULL, house INTEGER NOT NULL, at_s INTEGER NOT NULL,
    PRIMARY KEY (account, character, location)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ah_inventory (
    account TEXT NOT NULL, character TEXT NOT NULL, location TEXT NOT NULL, item_key TEXT NOT NULL, item_id INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (account, character, location, item_key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ah_characters (
    account TEXT NOT NULL, name TEXT NOT NULL, surname TEXT NOT NULL, at_s INTEGER NOT NULL,
    PRIMARY KEY (account, name)
  ) WITHOUT ROWID;
`;

/** Two mails of one group within this many seconds are one mail seen twice (the addon uses the same rule). */
export const MAIL_MATCH_S = 300;

export interface PostRow {
  postId: string;
  account: string;
  character: string;
  house: number;
  atMs: number;
  itemId: number;
  itemKey: string;
  itemName: string;
  link: string;
  quantity: number;
  unitPrice: number;
  duration: number;
  deposit: number | null;
  auctionId: number | null;
  commodity: boolean;
}

export interface MailRow {
  account: string;
  character: string;
  kind: "sold" | "bought" | "expired" | "cancelled";
  itemName: string;
  count: number;
  money: number;
  sentMs: number;
  house: number;
  itemId: number | null;
  link: string | null;
  other: string | null;
  bid: number | null;
  buyout: number | null;
  deposit: number | null;
  cut: number | null;
  invoice: boolean;
  firstSeenMs: number;
}

export interface OwnedRow {
  auctionId: number;
  itemId: number;
  itemKey: string;
  quantity: number;
  buyout: number | null;
  bid: number | null;
  timeLeftS: number | null;
  status: number;
}

type Row = Record<string, unknown>;

const secs = (ms: number): number => Math.floor(ms / 1000);
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Fields a later read may fill when the stored mail has none (the invoice details). */
const FILL_FIELDS = [
  ["item_id", "itemId"],
  ["link", "link"],
  ["other", "other"],
  ["bid", "bid"],
  ["buyout", "buyout"],
  ["deposit", "deposit"],
  ["cut", "cut"],
] as const;

export class SalesTables {
  private stmts = new Map<string, StatementSync>();

  constructor(
    private db: DatabaseSync,
    private onWrite: () => void,
  ) {}

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* no transaction left */
      }
      throw e;
    }
  }

  /** False when the id is already known. */
  savePost(p: PostRow): boolean {
    const r = this.stmt(
      `INSERT OR IGNORE INTO ah_posts (post_id, account, character, house, at_s, item_id, item_key, item_name, link, quantity,
         unit_price, duration, deposit, auction_id, commodity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      p.postId, p.account, p.character, p.house, secs(p.atMs), p.itemId, p.itemKey, p.itemName, p.link, p.quantity,
      p.unitPrice, p.duration, p.deposit, p.auctionId, p.commodity ? 1 : 0,
    );
    const added = Number(r.changes) > 0;
    if (added) this.onWrite();
    return added;
  }

  /**
   * One file's mail list is one read. Per group (account, character, kind, item name, count, money) the read's mails and the
   * stored rows are sorted by sent time; each read mail takes the nearest unmatched stored row within MAIL_MATCH_S (the earlier
   * row on a tie), filling its null invoice fields, and a mail with no match is inserted. Groups never mix.
   */
  saveMailRead(account: string, mails: MailRow[]): { added: number; filled: number } {
    const groups = new Map<string, MailRow[]>();
    for (const m of mails) {
      const key = JSON.stringify([account, m.character, m.kind, m.itemName, m.count, m.money]);
      const g = groups.get(key);
      if (g) g.push(m);
      else groups.set(key, [m]);
    }
    const result = this.tx(() => {
      let added = 0;
      let filled = 0;
      for (const g of groups.values()) {
        const first = g[0];
        const stored = (
          this.stmt(
            `SELECT * FROM ah_mail WHERE account = ? AND character = ? AND kind = ? AND item_name = ? AND count = ? AND money = ?
             ORDER BY sent_s, id`,
          ).all(account, first.character, first.kind, first.itemName, first.count, first.money) as Row[]
        ).map((r) => ({ row: r, sent: Number(r.sent_s), used: false }));
        // Array.sort is stable, so equal sent times keep their file order.
        const read = g.map((m) => ({ m, sent: secs(m.sentMs) })).sort((a, b) => a.sent - b.sent);
        for (const { m, sent } of read) {
          let best: (typeof stored)[number] | undefined;
          let bestDist = Infinity;
          for (const s of stored) {
            if (s.used) continue;
            const d = Math.abs(s.sent - sent);
            // stored is sorted by time, so on an equal distance the earlier row is seen first and kept.
            if (d <= MAIL_MATCH_S && d < bestDist) {
              best = s;
              bestDist = d;
            }
          }
          if (!best) {
            this.stmt(
              `INSERT INTO ah_mail (account, character, kind, item_name, count, money, sent_s, house, item_id, link, other, bid,
                 buyout, deposit, cut, invoice, first_seen_s) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              account, m.character, m.kind, m.itemName, m.count, m.money, sent, m.house, m.itemId, m.link, m.other, m.bid,
              m.buyout, m.deposit, m.cut, m.invoice ? 1 : 0, secs(m.firstSeenMs),
            );
            added++;
            continue;
          }
          best.used = true;
          const sets: string[] = [];
          const args: (string | number | null)[] = [];
          for (const [col, key] of FILL_FIELDS) {
            const v = m[key];
            if (best.row[col] === null && v !== null && v !== undefined) {
              sets.push(`${col} = ?`);
              args.push(v);
            }
          }
          if (m.invoice && Number(best.row.invoice) === 0) sets.push("invoice = 1");
          if (sets.length > 0) {
            this.stmt(`UPDATE ah_mail SET ${sets.join(", ")} WHERE id = ?`).run(...args, Number(best.row.id));
            filled++;
          }
        }
      }
      return { added, filled };
    });
    if (result.added > 0 || result.filled > 0) this.onWrite();
    return result;
  }

  /** Replaces one character's view at one house; false when the stored view is as new or newer. */
  replaceOwned(account: string, character: string, house: number, atMs: number, items: OwnedRow[]): boolean {
    const atS = secs(atMs);
    const done = this.tx(() => {
      const cur = this.stmt("SELECT at_s FROM ah_owned_views WHERE account = ? AND character = ? AND house = ?").get(
        account, character, house,
      ) as Row | undefined;
      if (cur !== undefined && Number(cur.at_s) >= atS) return false;
      this.stmt(
        `INSERT INTO ah_owned_views (account, character, house, at_s) VALUES (?, ?, ?, ?)
         ON CONFLICT (account, character, house) DO UPDATE SET at_s = excluded.at_s`,
      ).run(account, character, house, atS);
      this.stmt("DELETE FROM ah_owned WHERE account = ? AND character = ? AND house = ?").run(account, character, house);
      const ins = this.stmt(
        `INSERT OR REPLACE INTO ah_owned (account, character, house, at_s, auction_id, item_id, item_key, quantity, buyout, bid,
           time_left_s, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const o of items) {
        ins.run(account, character, house, atS, o.auctionId, o.itemId, o.itemKey, o.quantity, o.buyout, o.bid, o.timeLeftS, o.status);
      }
      return true;
    });
    if (done) this.onWrite();
    return done;
  }

  /** Replaces one character's snapshot of one location; false when the stored snapshot is as new or newer. */
  replaceInventory(
    account: string,
    character: string,
    location: InventoryLocation,
    house: number,
    atMs: number,
    items: InventoryItem[],
  ): boolean {
    const atS = secs(atMs);
    const done = this.tx(() => {
      const cur = this.stmt(
        "SELECT at_s FROM ah_inventory_views WHERE account = ? AND character = ? AND location = ?",
      ).get(account, character, location) as Row | undefined;
      if (cur !== undefined && Number(cur.at_s) >= atS) return false;
      this.stmt(
        `INSERT INTO ah_inventory_views (account, character, location, house, at_s) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (account, character, location) DO UPDATE SET house = excluded.house, at_s = excluded.at_s`,
      ).run(account, character, location, house, atS);
      this.stmt("DELETE FROM ah_inventory WHERE account = ? AND character = ? AND location = ?").run(account, character, location);
      const ins = this.stmt(
        `INSERT OR REPLACE INTO ah_inventory (account, character, location, item_key, item_id, count) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const i of items) ins.run(account, character, location, i.itemKey, i.itemId, i.count);
      return true;
    });
    if (done) this.onWrite();
    return done;
  }

  inventory(): {
    account: string;
    character: string;
    location: InventoryLocation;
    house: number;
    atMs: number;
    items: InventoryItem[];
  }[] {
    const views = this.stmt("SELECT * FROM ah_inventory_views ORDER BY account, character, location").all() as Row[];
    const out = views.map((v) => ({
      account: String(v.account),
      character: String(v.character),
      location: String(v.location) as InventoryLocation,
      house: Number(v.house),
      atMs: Number(v.at_s) * 1000,
      items: [] as InventoryItem[],
    }));
    const byKey = new Map(out.map((o) => [JSON.stringify([o.account, o.character, o.location]), o]));
    const rows = this.stmt("SELECT * FROM ah_inventory ORDER BY account, character, location, item_key").all() as Row[];
    for (const r of rows) {
      const g = byKey.get(JSON.stringify([String(r.account), String(r.character), String(r.location)]));
      if (!g) continue;
      g.items.push({ itemKey: String(r.item_key), itemId: Number(r.item_id), count: Number(r.count) });
    }
    return out;
  }

  noteCharacter(account: string, name: string, surname: string, atMs: number): void {
    const r = this.stmt(
      `INSERT INTO ah_characters (account, name, surname, at_s) VALUES (?, ?, ?, ?)
       ON CONFLICT (account, name) DO UPDATE SET surname = excluded.surname, at_s = excluded.at_s WHERE excluded.at_s >= at_s`,
    ).run(account, name, surname, secs(atMs));
    if (Number(r.changes) > 0) this.onWrite();
  }

  characters(): { account: string; name: string; surname: string }[] {
    return (this.stmt("SELECT account, name, surname FROM ah_characters ORDER BY account, name").all() as Row[]).map((r) => ({
      account: String(r.account),
      name: String(r.name),
      surname: String(r.surname),
    }));
  }

  posts(sinceMs?: number): PostRow[] {
    const rows = this.stmt("SELECT * FROM ah_posts WHERE at_s >= ? ORDER BY at_s, post_id").all(
      sinceMs === undefined ? Number.MIN_SAFE_INTEGER : secs(sinceMs),
    ) as Row[];
    return rows.map((r) => ({
      postId: String(r.post_id),
      account: String(r.account),
      character: String(r.character),
      house: Number(r.house),
      atMs: Number(r.at_s) * 1000,
      itemId: Number(r.item_id),
      itemKey: String(r.item_key),
      itemName: String(r.item_name),
      link: String(r.link),
      quantity: Number(r.quantity),
      unitPrice: Number(r.unit_price),
      duration: Number(r.duration),
      deposit: num(r.deposit),
      auctionId: num(r.auction_id),
      commodity: Number(r.commodity) !== 0,
    }));
  }

  mail(sinceMs?: number): MailRow[] {
    const rows = this.stmt("SELECT * FROM ah_mail WHERE sent_s >= ? ORDER BY sent_s, id").all(
      sinceMs === undefined ? Number.MIN_SAFE_INTEGER : secs(sinceMs),
    ) as Row[];
    return rows.map((r) => ({
      account: String(r.account),
      character: String(r.character),
      kind: String(r.kind) as MailRow["kind"],
      itemName: String(r.item_name),
      count: Number(r.count),
      money: Number(r.money),
      sentMs: Number(r.sent_s) * 1000,
      house: Number(r.house),
      itemId: num(r.item_id),
      link: r.link === null ? null : String(r.link),
      other: r.other === null ? null : String(r.other),
      bid: num(r.bid),
      buyout: num(r.buyout),
      deposit: num(r.deposit),
      cut: num(r.cut),
      invoice: Number(r.invoice) !== 0,
      firstSeenMs: Number(r.first_seen_s) * 1000,
    }));
  }

  owned(): { account: string; character: string; house: number; atMs: number; items: OwnedRow[] }[] {
    const views = this.stmt("SELECT * FROM ah_owned_views ORDER BY account, character, house").all() as Row[];
    const out = views.map((v) => ({
      account: String(v.account),
      character: String(v.character),
      house: Number(v.house),
      atMs: Number(v.at_s) * 1000,
      items: [] as OwnedRow[],
    }));
    const rows = this.stmt("SELECT * FROM ah_owned ORDER BY account, character, house, auction_id").all() as Row[];
    for (const r of rows) {
      const g = out.find((o) => o.account === r.account && o.character === r.character && o.house === Number(r.house));
      if (!g) continue;
      g.items.push({
        auctionId: Number(r.auction_id),
        itemId: Number(r.item_id),
        itemKey: String(r.item_key),
        quantity: Number(r.quantity),
        buyout: num(r.buyout),
        bid: num(r.bid),
        timeLeftS: num(r.time_left_s),
        status: Number(r.status),
      });
    }
    return out;
  }

  /** The earliest post or mail of the record (optionally at one house), or undefined when it is empty. */
  firstRecordMs(house?: number): number | undefined {
    const where = house === undefined ? "" : " WHERE house = ?";
    const args = house === undefined ? [] : [house];
    const a = this.stmt(`SELECT MIN(at_s) AS t FROM ah_posts${where}`).get(...args) as Row;
    const b = this.stmt(`SELECT MIN(sent_s) AS t FROM ah_mail${where}`).get(...args) as Row;
    const ts = [a.t, b.t].filter((t) => t !== null && t !== undefined).map(Number);
    return ts.length === 0 ? undefined : Math.min(...ts) * 1000;
  }
}
