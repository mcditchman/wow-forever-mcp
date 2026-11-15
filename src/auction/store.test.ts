import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AuctionStore, SCHEMA_VERSION, STORE_SQL, type GameScanMeta } from "./store.js";
import type { CommodityFlag } from "./gameFormat.js";
import type { ItemSummary, SnapshotSummary } from "./summarize.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;

function item(key: string, low: number, median: number, quantity = 10): ItemSummary {
  return { itemKey: key, itemId: parseInt(key, 10), low, median, quantity, listings: 1 };
}

function snap(items: ItemSummary[], ladders: Record<string, [number, number][]> = {}): SnapshotSummary {
  const m = new Map<string, { price: number; quantity: number }[]>();
  for (const [k, steps] of Object.entries(ladders)) m.set(k, steps.map(([price, quantity]) => ({ price, quantity })));
  return { items, ladders: m };
}

function withStore(fn: (dbPath: string, open: () => AuctionStore) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "auction-store-"));
  const dbPath = join(dir, "nested", "auction.db");
  const stores: AuctionStore[] = [];
  const open = () => {
    const s = new AuctionStore(dbPath);
    stores.push(s);
    return s;
  };
  try {
    fn(dbPath, open);
  } finally {
    for (const s of stores) {
      try {
        s.close();
      } catch {
        /* already closed */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const T0 = Date.UTC(2026, 0, 10, 12); // a fixed noon

test("creates parent directory and reports size", () => {
  withStore((dbPath, open) => {
    const s = open();
    assert.ok(existsSync(dbPath));
    assert.ok(s.sizeBytes() > 0);
  });
});

test("duplicate save returns false and keeps one point", () => {
  withStore((_p, open) => {
    const s = open();
    assert.equal(s.hasSnapshot(110, "commodities", T0), false);
    assert.equal(s.saveSnapshot(110, "commodities", T0, snap([item("2840", 50, 55)])), true);
    assert.equal(s.hasSnapshot(110, "commodities", T0), true);
    assert.equal(s.saveSnapshot(110, "commodities", T0, snap([item("2840", 50, 55)])), false);
    const h = s.history(110, "2840", 0, "hourly");
    assert.equal(h.length, 1);
    assert.deepEqual(h[0], { at: T0, low: 50, median: 55, quantity: 10 });
  });
});

test("two store instances saving the same snapshot store exactly one", () => {
  withStore((_p, open) => {
    const a = open();
    const b = open();
    const r1 = a.saveSnapshot(110, "commodities", T0, snap([item("2840", 50, 55)]));
    const r2 = b.saveSnapshot(110, "commodities", T0, snap([item("2840", 50, 55)]));
    assert.deepEqual([r1, r2].sort(), [false, true]);
    assert.equal(a.history(110, "2840", 0, "hourly").length, 1);
  });
});

test("ladder returns only the latest save per endpoint and drops vanished items", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 50, 50), item("5", 1, 1)], { "2840": [[50, 3]], "5": [[1, 1]] }));
    s.saveSnapshot(110, "commodities", T0 + HOUR, snap([item("2840", 60, 60)], { "2840": [[60, 7], [70, 2]] }));
    assert.deepEqual(s.ladder(110, "2840"), [
      { price: 60, quantity: 7 },
      { price: 70, quantity: 2 },
    ]);
    assert.deepEqual(s.ladder(110, "5"), []);
    // other endpoint untouched
    s.saveSnapshot(110, "main", T0, snap([item("4417:12742", 9, 9)], { "4417:12742": [[9, 1]] }));
    s.saveSnapshot(110, "commodities", T0 + 2 * HOUR, snap([]));
    assert.deepEqual(s.ladder(110, "4417:12742"), [{ price: 9, quantity: 1 }]);
  });
});

test("latest, lastSnapshot, firstSnapshot, lastModified, itemKeysForItem", () => {
  withStore((_p, open) => {
    const s = open();
    assert.equal(s.lastSnapshot(110), undefined);
    assert.equal(s.firstSnapshot(110), undefined);
    assert.equal(s.lastModified(110, "main"), undefined);
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 50, 55)]));
    s.saveSnapshot(110, "commodities", T0 + HOUR, snap([item("2840", 40, 45)]));
    s.saveSnapshot(110, "main", T0 + 2 * HOUR, snap([item("4417:12742", 9, 9), item("4417", 8, 8), item("44170", 1, 1)]));
    assert.equal(s.firstSnapshot(110), T0);
    assert.equal(s.lastSnapshot(110), T0 + 2 * HOUR);
    assert.equal(s.lastModified(110, "commodities"), T0 + HOUR);
    assert.equal(s.lastModified(110, "main"), T0 + 2 * HOUR);
    const l = s.latest(110, ["2840", "nope"]);
    assert.equal(l.size, 1);
    // The newer main snapshot doesn't make a commodity stale: only its own endpoint counts.
    assert.deepEqual(l.get("2840"), { ...item("2840", 40, 45), at: T0 + HOUR, listedNow: true });
    assert.deepEqual(s.itemKeysForItem(110, 4417), ["4417", "4417:12742"]);
    assert.deepEqual(s.itemKeysForItem(111, 4417), []);
  });
});

test("latest marks rows that a newer snapshot of their endpoint no longer had as not listed now", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 50, 55), item("2589", 7, 8)]));
    s.saveSnapshot(110, "commodities", T0 + HOUR, snap([item("2589", 6, 6)]));
    const l = s.latest(110, ["2840", "2589"]);
    assert.deepEqual(l.get("2840"), { ...item("2840", 50, 55), at: T0, listedNow: false });
    assert.equal(l.get("2589")!.listedNow, true);
    // Listed again later: current again.
    s.saveSnapshot(110, "commodities", T0 + 2 * HOUR, snap([item("2840", 49, 50)]));
    assert.equal(s.latest(110, ["2840"]).get("2840")!.listedNow, true);
    assert.equal(s.latest(110, ["2589"]).get("2589")!.listedNow, false);
  });
});

test("times are stored in seconds and come back as ms", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("2840", 50, 55)]));
    s.close();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    assert.deepEqual({ ...(db.prepare("SELECT at_s FROM hourly").get() as object) }, { at_s: T0 / 1000 });
    db.close();
    assert.equal(open().history(110, "2840", 0, "hourly")[0].at, T0);
  });
});

test("a new DB has schema_version and incremental auto_vacuum; an old-schema DB is dropped and recreated", () => {
  withStore((dbPath, open) => {
    open().close();
    const db = new DatabaseSync(dbPath);
    assert.equal((db.prepare("SELECT v FROM meta WHERE k='schema_version'").get() as { v: string }).v, SCHEMA_VERSION);
    assert.equal((db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 2);
    // Replace it with the previous (v1) layout holding one row.
    for (const t of ["meta", "snapshots", "keys", "hourly", "daily", "ladder"]) db.exec(`DROP TABLE ${t}`);
    db.exec("PRAGMA auto_vacuum=NONE; VACUUM;");
    db.exec(`CREATE TABLE snapshots (house INTEGER NOT NULL, endpoint TEXT NOT NULL, last_modified INTEGER NOT NULL, PRIMARY KEY (house, endpoint, last_modified)) WITHOUT ROWID;
      CREATE TABLE hourly (house INTEGER NOT NULL, item_key TEXT NOT NULL, at INTEGER NOT NULL, low INTEGER NOT NULL, p10 INTEGER NOT NULL,
        median INTEGER NOT NULL, quantity INTEGER NOT NULL, listings INTEGER NOT NULL, PRIMARY KEY (house, item_key, at)) WITHOUT ROWID;
      CREATE INDEX hourly_at ON hourly (at);
      INSERT INTO snapshots VALUES (110, 'main', 1);
      INSERT INTO hourly VALUES (110, '2840', 1, 1, 1, 1, 1, 1);`);
    db.close();
    const logged: string[] = [];
    const err = console.error;
    console.error = (...a: unknown[]) => void logged.push(a.join(" "));
    let s: AuctionStore;
    try {
      s = open();
    } finally {
      console.error = err;
    }
    assert.equal(logged.length, 1);
    assert.match(logged[0], /auction DB schema changed; starting fresh history/);
    assert.equal(s.lastSnapshot(110), undefined);
    assert.equal(s.saveSnapshot(110, "main", T0, snap([item("2840", 1, 1)])), true);
    s.close();
    const again = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal((again.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 2);
    again.close();
    // Reopening a current DB is silent.
    console.error = (...a: unknown[]) => void logged.push(a.join(" "));
    try {
      open();
    } finally {
      console.error = err;
    }
    assert.equal(logged.length, 1);
  });
});

test("meta get/set and changeStamp moves on local and other-connection writes", () => {
  withStore((_p, open) => {
    const a = open();
    const b = open();
    assert.equal(a.getMeta("x"), undefined);
    const s0 = a.changeStamp();
    a.setMeta("x", "1");
    assert.equal(b.getMeta("x"), "1");
    const s1 = a.changeStamp();
    assert.notEqual(s1, s0);
    assert.equal(a.changeStamp(), s1);
    b.saveSnapshot(110, "main", T0, snap([item("2840", 1, 1)]));
    assert.notEqual(a.changeStamp(), s1);
  });
});

test("rollupAndPrune does nothing until a new UTC day closes, then rolls just that day", () => {
  withStore((_p, open) => {
    const s = open();
    const d0 = Date.UTC(2026, 1, 1);
    s.saveSnapshot(110, "main", d0 + HOUR, snap([item("2840", 5, 100)]));
    s.rollupAndPrune(d0 + 2 * HOUR, 14, 0);
    assert.equal(s.getMeta("rolled_end_day"), String(d0 / DAY));
    s.saveSnapshot(110, "main", d0 + 3 * HOUR, snap([item("2840", 4, 300)]));
    s.rollupAndPrune(d0 + 4 * HOUR, 14, 0); // same day: nothing to roll
    assert.deepEqual(s.history(110, "2840", 0, "daily"), [{ at: d0, low: 4, median: 200, quantity: 10 }]); // on-the-fly
    s.rollupAndPrune(d0 + DAY + HOUR, 14, 0); // day d0 has closed
    assert.equal(s.getMeta("rolled_end_day"), String(d0 / DAY + 1));
    // The rolled row equals the on-the-fly aggregate, and stays put after its hourly rows are pruned.
    s.rollupAndPrune(d0 + 2 * DAY + HOUR, 14, 0);
    assert.equal(s.history(110, "2840", 0, "hourly").length, 2);
    s.rollupAndPrune(d0 + 2 * DAY + 2 * HOUR, 1, 0); // a retention change prunes at once, without waiting for a day to close
    assert.equal(s.history(110, "2840", 0, "hourly").length, 0);
    assert.deepEqual(s.history(110, "2840", 0, "daily"), [{ at: d0, low: 4, median: 200, quantity: 10 }]);
  });
});

test("rollupAndPrune catches up on several closed days, one house per transaction", () => {
  withStore((_p, open) => {
    const s = open();
    const d0 = Date.UTC(2026, 1, 1);
    for (let d = 0; d < 3; d++) {
      s.saveSnapshot(110, "main", d0 + d * DAY + HOUR, snap([item("2840", 10 + d, 100 + d)]));
      s.saveSnapshot(111, "main", d0 + d * DAY + HOUR, snap([item("2840", 20 + d, 200 + d)]));
    }
    s.rollupAndPrune(d0 + 3 * DAY, 0, 0);
    assert.deepEqual(s.history(110, "2840", 0, "daily").map((p) => p.median), [100, 101, 102]);
    assert.deepEqual(s.history(111, "2840", 0, "daily").map((p) => p.low), [20, 21, 22]);
    assert.equal(s.history(110, "2840", 0, "hourly").length, 3); // 0 = keep forever
  });
});

test("lowering AH_HOURLY_DAYS frees disk: prune runs incremental_vacuum", () => {
  withStore((dbPath, open) => {
    const s = open();
    const d0 = Date.UTC(2026, 1, 1);
    const many = Array.from({ length: 3000 }, (_, i) => item(String(i + 1), i, i));
    for (let h = 0; h < 10; h++) s.saveSnapshot(110, "main", d0 + h * HOUR, snap(many));
    s.rollupAndPrune(d0 + 2 * DAY, 0, 0);
    s.close();
    const pages = () => {
      const db = new DatabaseSync(dbPath);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const r = { pages: Number((db.prepare("PRAGMA page_count").get() as any).page_count), free: Number((db.prepare("PRAGMA freelist_count").get() as any).freelist_count) };
      db.close();
      return r;
    };
    const before = pages();
    open().rollupAndPrune(d0 + 2 * DAY, 1, 0);
    const after = pages();
    assert.ok(after.pages < before.pages / 2, `pages ${before.pages} -> ${after.pages}`);
    assert.equal(after.free, 0);
  });
});

/** Every detail line of the plan of `sql`. */
function plan(dbPath: string, sql: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const n = new Set(sql.match(/\?\d/g) ?? []).size;
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill(1)) as { detail: string }[]).map((r) => r.detail);
  } finally {
    db.close();
  }
}

test("EXPLAIN QUERY PLAN: no hot query scans hourly or daily", () => {
  withStore((dbPath, open) => {
    const s = open();
    for (let h = 0; h < 3; h++) {
      s.saveSnapshot(110, "main", T0 + h * HOUR, snap([item("2840", 1, 1), item("4417:12742", 2, 2), item("4417", 3, 3)]));
      s.saveSnapshot(113, "commodities", T0 + h * HOUR, snap([item("2840", 1, 1)]));
    }
    s.rollupAndPrune(T0 + 2 * DAY, 14, 0);
    s.close();
    const noFullScan = (name: keyof typeof STORE_SQL) => {
      const p = plan(dbPath, STORE_SQL[name]);
      assert.ok(!p.some((d) => /SCAN (hourly|daily|keys|k)\b/.test(d)), `${name}: ${JSON.stringify(p)}`);
      return p;
    };
    // houseListingCounts: only the small snapshots table, no hourly rows and no correlated subquery.
    const counts = plan(dbPath, STORE_SQL.listingCounts);
    assert.ok(!counts.some((d) => /hourly|CORRELATED/.test(d)), JSON.stringify(counts));
    assert.ok(noFullScan("itemKeysForItem").some((d) => /SEARCH k USING .*INDEX keys_item \(house=\? AND item_id=\?\)/.test(d)));
    assert.ok(noFullScan("rollupDay").some((d) => /SEARCH hourly USING PRIMARY KEY \(key_id=\? AND at_s>\? AND at_s<\?\)/.test(d)));
    assert.ok(noFullScan("pruneHourly").some((d) => /SEARCH hourly USING PRIMARY KEY \(key_id=\? AND at_s<\?\)/.test(d)));
    assert.ok(noFullScan("pruneDaily").some((d) => /SEARCH daily USING PRIMARY KEY \(key_id=\? AND day<\?\)/.test(d)));
    const pg = plan(dbPath, STORE_SQL.pruneGameHourly);
    assert.ok(pg.some((d) => /SEARCH game_hourly USING PRIMARY KEY \(key_id=\? AND at_s<\?\)/.test(d)), JSON.stringify(pg));
    // Run on every tool call (and per key for latestGameHourly): index searches, no sort, no full scan.
    const searches = (name: keyof typeof STORE_SQL, re: RegExp) => {
      const p = plan(dbPath, STORE_SQL[name]);
      assert.ok(!p.some((d) => /SCAN|TEMP B-TREE/.test(d)) && p.some((d) => re.test(d)), `${name}: ${JSON.stringify(p)}`);
    };
    searches("lastGameScan", /SEARCH game_scans USING INDEX game_scans_house \(house=\?\)/);
    searches("latestGameHourly", /SEARCH game_hourly USING PRIMARY KEY \(key_id=\?\)/);
    searches("gameLadders", /SEARCH game_ladder USING PRIMARY KEY \(house=\? AND endpoint=\?\)/);
    assert.ok(noFullScan("mediansHourly").some((d) => /SEARCH hourly USING PRIMARY KEY \(key_id=\? AND at_s>\?\)/.test(d)));
    assert.ok(noFullScan("mediansDaily").some((d) => /SEARCH daily USING PRIMARY KEY \(key_id=\? AND day>\? AND day<\?\)/.test(d)));
  });
});

test("rollupAndPrune rolls complete days into daily and prunes hourly", () => {
  withStore((_p, open) => {
    const s = open();
    const now = Date.UTC(2026, 1, 1, 10);
    const day20 = Date.UTC(2026, 0, 12); // 20 days before Feb 1
    s.saveSnapshot(110, "commodities", day20 + 1 * HOUR, snap([item("2840", 50, 100, 5)]));
    s.saveSnapshot(110, "commodities", day20 + 2 * HOUR, snap([item("2840", 40, 200, 9)]));
    s.saveSnapshot(110, "commodities", day20 + 3 * HOUR, snap([item("2840", 60, 300, 7)]));
    // today's row must not be rolled up
    s.saveSnapshot(110, "commodities", now - HOUR, snap([item("2840", 70, 70, 1)]));
    s.rollupAndPrune(now, 14, 0);
    assert.equal(s.history(110, "2840", 0, "hourly").length, 1);
    const d = s.history(110, "2840", 0, "daily");
    assert.deepEqual(d[0], { at: day20, low: 40, median: 200, quantity: 9 });
    // today's partial day appears via on-the-fly aggregate
    assert.deepEqual(d[1], { at: Date.UTC(2026, 1, 1), low: 70, median: 70, quantity: 1 });
    assert.equal(d.length, 2);
    // idempotent
    s.rollupAndPrune(now, 14, 0);
    assert.equal(s.history(110, "2840", 0, "daily").length, 2);
  });
});

test("rollupAndPrune with dailyDays prunes old daily rows; 0 keeps forever", () => {
  withStore((_p, open) => {
    const s = open();
    const now = Date.UTC(2026, 3, 1, 10);
    const old = Date.UTC(2026, 0, 1); // ~90 days old
    const recent = Date.UTC(2026, 2, 20);
    s.saveSnapshot(110, "commodities", old + HOUR, snap([item("2840", 5, 5)]));
    s.saveSnapshot(110, "commodities", recent + HOUR, snap([item("2840", 6, 6)]));
    s.rollupAndPrune(now, 7, 0);
    assert.equal(s.history(110, "2840", 0, "daily").length, 2);
    s.rollupAndPrune(now, 7, 30);
    const d = s.history(110, "2840", 0, "daily");
    assert.deepEqual(d.map((p) => p.at), [recent]);
  });
});

test("daily rollup uses mean of medians for avg and medianSince blends hourly and daily", () => {
  withStore((_p, open) => {
    const s = open();
    const now = Date.UTC(2026, 1, 10, 10);
    const d1 = Date.UTC(2026, 1, 1);
    const d2 = Date.UTC(2026, 1, 9);
    s.saveSnapshot(110, "commodities", d1 + HOUR, snap([item("2840", 1, 100)]));
    s.saveSnapshot(110, "commodities", d1 + 2 * HOUR, snap([item("2840", 1, 300)]));
    s.saveSnapshot(110, "commodities", d1 + 3 * HOUR, snap([item("2840", 1, 200)]));
    s.saveSnapshot(110, "commodities", d2 + HOUR, snap([item("2840", 1, 400)]));
    s.saveSnapshot(110, "commodities", d2 + 2 * HOUR, snap([item("2840", 1, 600)]));
    // roll everything, then prune hourly older than 2 days (d1 hourly goes, d2 stays)
    s.rollupAndPrune(now, 2, 0);
    assert.equal(s.history(110, "2840", 0, "hourly").length, 2);
    const m = s.medianSince(110, ["2840", "missing"], d1).get("2840");
    // daily median d1 = 200, hourly medians d2 = 400, 600 -> median of [200,400,600] = 400
    assert.deepEqual(m, { median: 400, days: 2, hours: 26 }); // a daily rollup stands for 24 hours
    assert.equal(s.medianSince(110, ["missing"], d1).size, 0);
  });
});

test("medianSince counts distinct days and hours (snapshots) with data", () => {
  withStore((_p, open) => {
    const s = open();
    const base = Date.UTC(2026, 0, 1);
    s.saveSnapshot(110, "commodities", base + HOUR, snap([item("2840", 1, 10)]));
    s.saveSnapshot(110, "commodities", base + 5 * HOUR, snap([item("2840", 1, 30)]));
    s.saveSnapshot(110, "commodities", base + DAY + HOUR, snap([item("2840", 1, 20)]));
    assert.deepEqual(s.medianSince(110, ["2840"], base).get("2840"), { median: 20, days: 2, hours: 3 });
    assert.deepEqual(s.medianSince(110, ["2840"], base + DAY).get("2840"), { median: 20, days: 1, hours: 1 });
  });
});

test("houseListingCounts sums the newest snapshot of each endpoint per house", () => {
  withStore((_p, open) => {
    const s = open();
    const withListings = (key: string, listings: number): ItemSummary => ({ ...item(key, 1, 1), listings });
    assert.equal(s.houseListingCounts().size, 0);
    s.saveSnapshot(110, "commodities", T0, snap([withListings("2840", 100)]));
    s.saveSnapshot(110, "commodities", T0 + HOUR, snap([withListings("2840", 7), withListings("5", 3)]));
    s.saveSnapshot(110, "main", T0 + 2 * HOUR, snap([withListings("4417:12742", 5)]));
    s.saveSnapshot(111, "main", T0, snap([]));
    const counts = s.houseListingCounts();
    assert.equal(counts.get(110), 15); // 7 + 3 (newest commodities) + 5 (main); older 100 ignored
    assert.equal(counts.get(111), 0);
    assert.equal(counts.has(112), false);
  });
});

test("allLadders returns both endpoints, main winning on a shared key", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("4417:12742", 5, 5)], { "4417:12742": [[50, 1], [70, 2]], "9": [[1, 1]] }));
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 5, 5)], { "2840": [[10, 4]], "9": [[2, 2]] }));
    s.saveSnapshot(111, "main", T0, snap([item("1", 5, 5)], { "1": [[1, 1]] }));
    const all = s.allLadders(110);
    assert.deepEqual([...all.keys()].sort(), ["2840", "4417:12742", "9"]);
    assert.deepEqual(all.get("4417:12742"), [{ price: 50, quantity: 1 }, { price: 70, quantity: 2 }]);
    assert.deepEqual(all.get("2840"), [{ price: 10, quantity: 4 }]);
    assert.deepEqual(all.get("9"), s.ladder(110, "9"));
  });
});

test("allMediansSince matches medianSince for every key", () => {
  withStore((_p, open) => {
    const s = open();
    const now = Date.UTC(2026, 1, 10, 10);
    const d1 = Date.UTC(2026, 1, 1);
    const d2 = Date.UTC(2026, 1, 9);
    for (const [at, a, b] of [[d1 + HOUR, 100, 7], [d1 + 2 * HOUR, 300, 9], [d1 + 3 * HOUR, 200, 8], [d2 + HOUR, 400, 7], [d2 + 2 * HOUR, 600, 7]]) {
      s.saveSnapshot(110, "commodities", at, snap([item("2840", 1, a), item("100", 1, b)]));
    }
    s.saveSnapshot(111, "commodities", d2, snap([item("555", 1, 1)]));
    s.rollupAndPrune(now, 2, 0);
    for (const from of [d1, d2, 0]) {
      const all = s.allMediansSince(110, from);
      assert.deepEqual([...all.keys()].sort(), ["100", "2840"].filter((k) => s.medianSince(110, [k], from).has(k)));
      for (const k of ["2840", "100"]) assert.deepEqual(all.get(k), s.medianSince(110, [k], from).get(k));
    }
    assert.deepEqual(s.allMediansSince(110, d1).get("2840"), { median: 400, days: 2, hours: 26 });
  });
});

test("hourlyMedianCV is stddev over mean and omits keys with fewer than 2 points", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("1", 1, 90), item("2", 1, 50)]));
    s.saveSnapshot(110, "main", T0 + HOUR, snap([item("1", 1, 110)]));
    const cv = s.hourlyMedianCV(110, T0);
    assert.ok(Math.abs(cv.get("1")! - 0.1) < 1e-9);
    assert.equal(cv.has("2"), false);
    assert.equal(s.hourlyMedianCV(110, T0 + HOUR).size, 0);
  });
});

// ---- In-game scans ----

const MIN = 60_000;

function meta(scanId: string, atMs: number, house = 110): GameScanMeta {
  return { scanId, house, atMs, character: "Tester-Realm", auctions: 3 };
}

function kindsOf(entries: Record<string, CommodityFlag>): Map<string, CommodityFlag> {
  return new Map(Object.entries(entries));
}

function rows(dbPath: string, sql: string, ...args: (string | number)[]): Record<string, unknown>[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare(sql).all(...args) as Record<string, unknown>[]).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

test("opening a v2 DB without game tables keeps its history and adds them", () => {
  withStore((dbPath, open) => {
    open().saveSnapshot(110, "main", T0, snap([item("2840", 50, 55)]));
    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE game_scans; DROP TABLE game_hourly; DROP TABLE game_ladder;");
    raw.close();
    const logged: string[] = [];
    const err = console.error;
    console.error = (...a: unknown[]) => void logged.push(a.join(" "));
    let s: AuctionStore;
    try {
      s = open();
    } finally {
      console.error = err;
    }
    assert.deepEqual(logged, []);
    assert.deepEqual(s.history(110, "2840", 0, "hourly"), [{ at: T0, low: 50, median: 55, quantity: 10 }]);
    assert.equal(s.saveGameScan(meta("a", T0 + 10 * MIN), snap([item("2840", 40, 45)], { "2840": [[40, 2]] }), kindsOf({ "2840": "c" })), true);
    assert.equal(s.hasGameScan("a"), true);
    assert.deepEqual(rows(dbPath, "SELECT v FROM meta WHERE k='schema_version'"), [{ v: SCHEMA_VERSION }]);
  });
});

test("saveGameScan is idempotent per scan id", () => {
  withStore((dbPath, open) => {
    const s = open();
    const summary = snap([item("2840", 40, 45), item("4417:12742", 9, 9)], { "2840": [[40, 2]] });
    const kinds = kindsOf({ "2840": "c", "4417:12742": "i" });
    assert.equal(s.hasGameScan("a"), false);
    assert.equal(s.saveGameScan(meta("a", T0), summary, kinds), true);
    const count = () => Number(rows(dbPath, "SELECT COUNT(*) AS n FROM game_hourly")[0].n);
    assert.equal(count(), 2);
    // Same id, even with other data or another time: nothing is stored.
    assert.equal(s.saveGameScan(meta("a", T0 + HOUR), snap([item("5", 1, 1)]), kindsOf({ "5": "c" })), false);
    assert.equal(open().saveGameScan(meta("a", T0), summary, kinds), false);
    assert.equal(count(), 2);
    assert.deepEqual(s.lastGameScan(110), meta("a", T0));
    assert.equal(s.lastGameScan(111), undefined);
  });
});

test("an older scan imported after a newer one does not replace its ladder", () => {
  withStore((dbPath, open) => {
    const s = open();
    const kinds = kindsOf({ "2840": "c" });
    assert.equal(s.saveGameScan(meta("new", T0 + 10 * MIN), snap([item("2840", 50, 50)], { "2840": [[50, 3]] }), kinds), true);
    assert.equal(s.saveGameScan(meta("old", T0 + 5 * MIN), snap([item("2840", 99, 99)], { "2840": [[99, 1]] }), kinds), true);
    assert.deepEqual(rows(dbPath, "SELECT endpoint, price, quantity FROM game_ladder WHERE house=110 AND item_key='2840'"), [
      { endpoint: "commodities", price: 50, quantity: 3 },
    ]);
    assert.equal(s.lastGameScan(110)!.atMs, T0 + 10 * MIN);
    // The older scan's hourly row is still history.
    assert.equal(Number(rows(dbPath, "SELECT COUNT(*) AS n FROM game_hourly")[0].n), 2);
    // A newer one replaces the whole house's game ladder.
    s.saveGameScan(meta("newer", T0 + 20 * MIN), snap([item("5", 1, 1)], { "5": [[1, 4]] }), kindsOf({ "5": "c" }));
    assert.deepEqual(rows(dbPath, "SELECT item_key, price FROM game_ladder WHERE house=110"), [{ item_key: "5", price: 1 }]);
  });
});

test("a game-only key takes its endpoint from kinds and Blizzard corrects it", () => {
  withStore((dbPath, open) => {
    const s = open();
    const other = open();
    other.saveSnapshot(110, "main", T0 - HOUR, snap([item("1", 1, 1)])); // loads its key cache before the game keys exist
    s.saveGameScan(
      meta("a", T0),
      snap([item("9999", 7, 7), item("8888", 6, 6), item("2840", 5, 5)], { "9999": [[7, 1]], "8888": [[6, 1]], "2840": [[5, 1]] }),
      kindsOf({ "9999": "i", "8888": "?", "2840": "c" }),
    );
    const ep = (key: string) => rows(dbPath, "SELECT ep FROM keys WHERE house=110 AND item_key=?", key)[0].ep;
    assert.deepEqual([ep("9999"), ep("8888"), ep("2840")], [0, 0, 1]);
    assert.deepEqual(rows(dbPath, "SELECT endpoint FROM game_ladder WHERE item_key='9999'"), [{ endpoint: "main" }]);
    // An existing key keeps its endpoint whatever kinds says.
    s.saveGameScan(meta("b", T0 + MIN), snap([item("1", 1, 1)], { "1": [[1, 1]] }), kindsOf({ "1": "c" }));
    assert.equal(ep("1"), 0);
    assert.deepEqual(rows(dbPath, "SELECT endpoint FROM game_ladder WHERE item_key='1'"), [{ endpoint: "main" }]);
    s.saveGameScan(
      meta("c", T0 + 2 * MIN),
      snap([item("9999", 7, 7), item("8888", 6, 6)], { "9999": [[7, 1]], "8888": [[6, 1]] }),
      kindsOf({ "9999": "i", "8888": "?" }),
    );
    // Blizzard says commodities: the same store (cached key) and another store (key unknown to its cache).
    s.saveSnapshot(110, "commodities", T0 + HOUR, snap([item("9999", 7, 7)]));
    other.saveSnapshot(110, "commodities", T0 + 2 * HOUR, snap([item("8888", 6, 6)]));
    assert.deepEqual([ep("9999"), ep("8888")], [1, 1]);
    assert.deepEqual(rows(dbPath, "SELECT item_key FROM game_ladder WHERE endpoint='main' AND item_key IN ('9999','8888')"), []);
    // A later game scan files them under commodities.
    s.saveGameScan(
      meta("d", T0 + 3 * HOUR),
      snap([item("9999", 7, 7), item("8888", 6, 6)], { "9999": [[7, 1]], "8888": [[6, 1]] }),
      kindsOf({ "9999": "i", "8888": "?" }),
    );
    assert.deepEqual(rows(dbPath, "SELECT item_key, endpoint FROM game_ladder ORDER BY item_key"), [
      { item_key: "8888", endpoint: "commodities" },
      { item_key: "9999", endpoint: "commodities" },
    ]);
  });
});

test("game scans never change lastModified", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("4417", 9, 9)]));
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 5, 5)]));
    assert.equal(s.lastObservation(110), T0);
    s.saveGameScan(meta("a", T0 + 30 * MIN), snap([item("4417", 8, 8), item("2840", 4, 4)]), kindsOf({ "4417": "i", "2840": "c" }));
    assert.equal(s.lastModified(110, "main"), T0);
    assert.equal(s.lastModified(110, "commodities"), T0);
    assert.equal(s.lastSnapshot(110), T0);
    assert.equal(s.hasSnapshot(110, "main", T0 + 30 * MIN), false);
    assert.equal(s.lastObservation(110), T0 + 30 * MIN);
    assert.equal(s.lastObservation(111), undefined);
    s.saveSnapshot(110, "main", T0 + HOUR, snap([item("4417", 9, 9)]));
    assert.equal(s.lastObservation(110), T0 + HOUR);
  });
});

test("rollupAndPrune prunes game_hourly with the hourly retention and keeps game_scans", () => {
  withStore((dbPath, open) => {
    const s = open();
    const d0 = Date.UTC(2026, 1, 1);
    s.saveGameScan(meta("old", d0 + HOUR), snap([item("2840", 5, 5)]), kindsOf({ "2840": "c" }));
    s.saveGameScan(meta("new", d0 + 5 * DAY + HOUR), snap([item("2840", 6, 6)]), kindsOf({ "2840": "c" }));
    s.rollupAndPrune(d0 + 5 * DAY + 2 * HOUR, 2, 0);
    assert.deepEqual(rows(dbPath, "SELECT at_s FROM game_hourly"), [{ at_s: (d0 + 5 * DAY + HOUR) / 1000 }]);
    assert.equal(s.hasGameScan("old"), true);
  });
});

// ---- Current prices come from the newest source ----

test("a game scan newer than Blizzard becomes current", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 60, 60)], { "2840": [[60, 5]] }));
    assert.equal(s.currentSource(110, "commodities")!.kind, "blizzard");
    s.saveGameScan(meta("g", T0 + 20 * MIN), snap([item("2840", 50, 50)], { "2840": [[50, 3]] }), kindsOf({ "2840": "c" }));
    assert.equal(s.allLadders(110).get("2840")![0].price, 50);
    assert.deepEqual(s.ladder(110, "2840"), [{ price: 50, quantity: 3 }]);
    const l = s.latest(110, ["2840"]).get("2840")!;
    assert.deepEqual({ low: l.low, listedNow: l.listedNow, at: l.at }, { low: 50, listedNow: true, at: T0 + 20 * MIN });
    assert.deepEqual(s.currentSource(110, "commodities"), { kind: "game", at: T0 + 20 * MIN, character: "Tester-Realm" });
    // Blizzard's own ladder is still there for those who want it.
    assert.deepEqual(s.blizzardLadders(110).get("2840"), [{ price: 60, quantity: 5 }]);
  });
});

test("a Blizzard snapshot published before the game scan does not replace it", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 60, 60)], { "2840": [[60, 5]] }));
    s.saveGameScan(meta("g", T0 + 20 * MIN), snap([item("2840", 50, 50)], { "2840": [[50, 3]] }), kindsOf({ "2840": "c" }));
    // Published at T+10 but fetched after the scan.
    s.saveSnapshot(110, "commodities", T0 + 10 * MIN, snap([item("2840", 62, 62)], { "2840": [[62, 1]] }));
    assert.equal(s.allLadders(110).get("2840")![0].price, 50);
    assert.equal(s.ladder(110, "2840")[0].price, 50);
    const l = s.latest(110, ["2840"]).get("2840")!;
    assert.deepEqual({ low: l.low, listedNow: l.listedNow }, { low: 50, listedNow: true });
    assert.equal(s.currentSource(110, "commodities")!.kind, "game");
  });
});

test("a Blizzard snapshot published after the game scan wins", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 60, 60)], { "2840": [[60, 5]] }));
    s.saveGameScan(meta("g", T0 + 20 * MIN), snap([item("2840", 50, 50)], { "2840": [[50, 3]] }), kindsOf({ "2840": "c" }));
    s.saveSnapshot(110, "commodities", T0 + 70 * MIN, snap([item("2840", 65, 65)], { "2840": [[65, 2]] }));
    assert.equal(s.allLadders(110).get("2840")![0].price, 65);
    assert.equal(s.ladder(110, "2840")[0].price, 65);
    const l = s.latest(110, ["2840"]).get("2840")!;
    assert.deepEqual({ low: l.low, listedNow: l.listedNow, at: l.at }, { low: 65, listedNow: true, at: T0 + 70 * MIN });
    assert.deepEqual(s.currentSource(110, "commodities"), { kind: "blizzard", at: T0 + 70 * MIN });
  });
});

test("an item missing from the current game scan is not listed now", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 60, 60), item("2841", 7, 7)], { "2840": [[60, 5]], "2841": [[7, 1]] }));
    s.saveGameScan(meta("g", T0 + 20 * MIN), snap([item("2840", 50, 50)], { "2840": [[50, 3]] }), kindsOf({ "2840": "c" }));
    const l = s.latest(110, ["2840", "2841"]);
    assert.equal(l.get("2840")!.listedNow, true);
    assert.deepEqual({ low: l.get("2841")!.low, at: l.get("2841")!.at, listedNow: l.get("2841")!.listedNow }, { low: 7, at: T0, listedNow: false });
    assert.deepEqual(s.ladder(110, "2841"), []);
    assert.equal(s.allLadders(110).has("2841"), false);
  });
});

test("the game scan is current per endpoint and only when strictly newer by the second", () => {
  withStore((_p, open) => {
    const s = open();
    assert.equal(s.currentSource(110, "main"), undefined);
    s.saveSnapshot(110, "main", T0 + 30 * MIN, snap([item("4417", 9, 9)], { "4417": [[9, 1]] }));
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 60, 60)], { "2840": [[60, 5]] }));
    s.saveGameScan(
      meta("g", T0 + 20 * MIN),
      snap([item("4417", 8, 8), item("2840", 50, 50)], { "4417": [[8, 2]], "2840": [[50, 3]] }),
      kindsOf({ "4417": "i", "2840": "c" }),
    );
    assert.equal(s.currentSource(110, "main")!.kind, "blizzard");
    assert.equal(s.currentSource(110, "commodities")!.kind, "game");
    const all = s.allLadders(110);
    assert.deepEqual(all.get("4417"), [{ price: 9, quantity: 1 }]);
    assert.deepEqual(all.get("2840"), [{ price: 50, quantity: 3 }]);
    const l = s.latest(110, ["4417", "2840"]);
    assert.deepEqual([l.get("4417")!.low, l.get("4417")!.listedNow], [9, true]);
    assert.deepEqual([l.get("2840")!.low, l.get("2840")!.listedNow], [50, true]);
    // Same second as a Blizzard snapshot (ms differ): Blizzard stays current.
    s.saveSnapshot(110, "commodities", T0 + HOUR + 999, snap([item("2840", 61, 61)], { "2840": [[61, 1]] }));
    s.saveGameScan(meta("h", T0 + HOUR), snap([item("2840", 49, 49)], { "2840": [[49, 1]] }), kindsOf({ "2840": "c" }));
    assert.equal(s.currentSource(110, "commodities")!.kind, "blizzard");
    assert.equal(s.ladder(110, "2840")[0].price, 61);
    // A game-only house: the game scan is current for both endpoints.
    s.saveGameScan(meta("x", T0, 120), snap([item("2840", 5, 5)], { "2840": [[5, 1]] }), kindsOf({ "2840": "c" }));
    assert.equal(s.currentSource(120, "main")!.kind, "game");
    assert.deepEqual(s.latest(120, ["2840"]).get("2840")!.listedNow, true);
  });
});
