import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AuctionStore, SCHEMA_VERSION, STORE_SQL, baselineSpansSql, type CaptureMeta, type GameScanMeta } from "./store.js";
import type { MappedRow } from "./cheapest.js";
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
      s.saveGameScan(meta(`p${h}`, T0 + h * HOUR + HOUR / 2), snap([item("2840", 1, 1), item("4417", 3, 3)]), kindsOf({ "2840": "c", "4417": "i" }));
    }
    s.rollupAndPrune(T0 + 2 * DAY, 14, 0);
    s.close();
    const noFullScan = (name: keyof typeof STORE_SQL) => {
      const p = plan(dbPath, STORE_SQL[name]);
      assert.ok(!p.some((d) => /SCAN (hourly|game_hourly|daily|keys|k)\b/.test(d)), `${name}: ${JSON.stringify(p)}`);
      return p;
    };
    // houseListingCounts: only the small snapshots table, no hourly rows and no correlated subquery.
    const counts = plan(dbPath, STORE_SQL.listingCounts);
    assert.ok(!counts.some((d) => /hourly|CORRELATED/.test(d)), JSON.stringify(counts));
    const keysPlan = noFullScan("itemKeysForItem");
    assert.ok(keysPlan.some((d) => /SEARCH k USING .*INDEX keys_item \(house=\? AND item_id=\?\)/.test(d)));
    assert.ok(keysPlan.some((d) => /SEARCH game_hourly USING PRIMARY KEY \(key_id=\?\)/.test(d)), JSON.stringify(keysPlan));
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
    searches("lastGameScanMain", /SEARCH game_scans USING INDEX game_scans_house \(house=\?\)/);
    searches("lastGameScanCommodities", /SEARCH game_scans USING INDEX game_scans_house \(house=\?\)/);
    searches("latestGameHourly", /SEARCH game_hourly USING PRIMARY KEY \(key_id=\?\)/);
    searches("gameLadders", /SEARCH game_ladder USING PRIMARY KEY \(house=\? AND endpoint=\?\)/);
    noFullScan("baselineSeries");
    const spansPlan = plan(dbPath, baselineSpansSql(2));
    assert.ok(!spansPlan.some((d) => /SCAN (hourly|game_hourly|daily|keys|k|kk)/.test(d)), JSON.stringify(spansPlan));
    assert.ok(noFullScan("mediansHourly").some((d) => /SEARCH hourly USING PRIMARY KEY \(key_id=\? AND at_s>\?\)/.test(d)));
    assert.ok(noFullScan("mediansDaily").some((d) => /SEARCH daily USING PRIMARY KEY \(key_id=\? AND day>\? AND day<\?\)/.test(d)));
    // One observation per key per hour: game rows come in by index too, and so does the Blizzard-hour check.
    for (const name of ["mediansGame", "rollupDay", "baselineKey"] as const) {
      const p = noFullScan(name);
      assert.ok(p.some((d) => /SEARCH game_hourly USING PRIMARY KEY \(key_id=\? AND at_s>\?/.test(d)), `${name}: ${JSON.stringify(p)}`);
      assert.ok(p.some((d) => /SEARCH hourly USING PRIMARY KEY \(key_id=\? AND at_s>\? AND at_s<\?\)/.test(d)), `${name}: ${JSON.stringify(p)}`);
    }
    assert.ok(noFullScan("mediansDaily").some((d) => /SEARCH game_hourly USING PRIMARY KEY \(key_id=\?\)/.test(d)));
    assert.ok(noFullScan("dropDailyDay").some((d) => /SEARCH daily USING PRIMARY KEY \(key_id=\? AND day=\?\)/.test(d)));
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

test("baselineSeries is one observation per key per hour, Blizzard over game, ascending", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0 + 2 * HOUR, snap([item("2840", 9, 30, 7), item("100", 1, 1)]));
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 8, 10, 5), item("100", 1, 1)]));
    s.saveGameScan(meta("a", T0 + 10 * MIN), snap([item("2840", 1, 99)]), kindsOf({ "2840": "c" }));
    s.saveGameScan(meta("b", T0 + HOUR), snap([item("2840", 2, 20, 6)]), kindsOf({ "2840": "c" }));
    s.saveSnapshot(111, "commodities", T0, snap([item("555", 1, 1)]));
    const all = s.baselineSeries(110, T0);
    assert.deepEqual([...all.keys()].sort(), ["100", "2840"]);
    assert.deepEqual(all.get("2840"), [
      { at: T0, low: 8, median: 10, quantity: 5 },
      { at: T0 + HOUR, low: 2, median: 20, quantity: 6 },
      { at: T0 + 2 * HOUR, low: 9, median: 30, quantity: 7 },
    ]);
    assert.deepEqual(s.baselineSeries(110, T0 + HOUR).get("2840")!.map((p) => p.at), [T0 + HOUR, T0 + 2 * HOUR]);
    const spans = s.baselineSpans(110, [[T0, T0 + 1000], [T0 + 2 * HOUR, T0 + 3 * HOUR]]);
    assert.deepEqual(spans.get("2840")!.map((p) => p.at), [T0, T0 + 2 * HOUR]);
    assert.deepEqual(spans.get("100")!.map((p) => p.at), [T0, T0 + 2 * HOUR]);
    const some = s.baselineSeriesFor(110, ["2840", "nope"], T0);
    assert.deepEqual([...some.keys()], ["2840"]);
    assert.deepEqual(some.get("2840"), all.get("2840"));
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

test("itemKeysForItem finds a key seen only in an in-game scan", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("4417", 9, 9)]));
    s.saveGameScan(meta("a", T0 + 30 * MIN), snap([item("2840", 4, 4), item("4417:12742", 8, 8)]), kindsOf({ "2840": "c", "4417:12742": "i" }));
    assert.deepEqual(s.itemKeysForItem(110, 2840), ["2840"]);
    assert.deepEqual(s.itemKeysForItem(110, 4417), ["4417", "4417:12742"]);
  });
});

test("ladders gives each key's current ladder like ladder does", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("4417", 9, 9)], { "4417": [[9, 1]] }));
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 5, 5)], { "2840": [[5, 2], [6, 3]] }));
    s.saveSnapshot(110, "main", T0 + HOUR, snap([item("4417", 9, 9)], { "4417": [[9, 1]] }));
    // The game scan is newer than the commodities snapshot only.
    s.saveGameScan(meta("a", T0 + 30 * MIN), snap([item("2840", 4, 4)], { "2840": [[4, 7]] }), kindsOf({ "2840": "c" }));
    const got = s.ladders(110, ["2840", "4417", "nope"]);
    assert.deepEqual([...got.keys()].sort(), ["2840", "4417"]);
    for (const k of ["2840", "4417"]) assert.deepEqual(got.get(k), s.ladder(110, k));
    assert.deepEqual(got.get("2840"), [{ price: 4, quantity: 7 }]);
    assert.deepEqual(got.get("4417"), [{ price: 9, quantity: 1 }]);
    assert.deepEqual(s.ladder(110, "nope"), []);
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
    // A game-only house: the game scan is current only for the endpoint it has rows for.
    s.saveGameScan(meta("x", T0, 120), snap([item("2840", 5, 5)], { "2840": [[5, 1]] }), kindsOf({ "2840": "c" }));
    assert.equal(s.currentSource(120, "commodities")!.kind, "game");
    assert.equal(s.currentSource(120, "main"), undefined);
    assert.deepEqual(s.latest(120, ["2840"]).get("2840")!.listedNow, true);
  });
});

test("a newer game scan with only main keys leaves commodities on Blizzard", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("4417", 9, 9)], { "4417": [[9, 1]] }));
    s.saveSnapshot(110, "commodities", T0, snap([item("2840", 60, 60)], { "2840": [[60, 5]] }));
    s.saveGameScan(meta("g", T0 + 20 * MIN), snap([item("4417", 8, 8)], { "4417": [[8, 2]] }), kindsOf({ "4417": "i" }));
    // A finished scan with no rows at all observes neither endpoint.
    s.saveGameScan(meta("empty", T0 + 30 * MIN), snap([]), kindsOf({}));
    assert.deepEqual(s.currentSource(110, "main"), { kind: "game", at: T0 + 20 * MIN, character: "Tester-Realm" });
    assert.deepEqual(s.currentSource(110, "commodities"), { kind: "blizzard", at: T0 });
    const all = s.allLadders(110);
    assert.deepEqual(all.get("4417"), [{ price: 8, quantity: 2 }]);
    assert.deepEqual(all.get("2840"), [{ price: 60, quantity: 5 }]);
    assert.deepEqual(s.ladder(110, "2840"), [{ price: 60, quantity: 5 }]);
    const l = s.latest(110, ["2840", "4417"]);
    assert.deepEqual([l.get("2840")!.low, l.get("2840")!.listedNow], [60, true]);
    assert.deepEqual([l.get("4417")!.low, l.get("4417")!.listedNow], [8, true]);
    assert.equal(s.lastGameScan(110)!.scanId, "empty");
  });
});

test("a newer game scan with only main keys leaves commodities on an older game scan, in either import order", () => {
  for (const order of [["a", "b"], ["b", "a"]]) {
    withStore((_p, open) => {
      const s = open();
      s.saveSnapshot(110, "commodities", T0, snap([item("2840", 60, 60)], { "2840": [[60, 5]] }));
      const scans: Record<string, () => void> = {
        a: () =>
          s.saveGameScan(
            meta("a", T0 + 10 * MIN),
            snap([item("2840", 50, 50), item("4417", 7, 7)], { "2840": [[50, 3]], "4417": [[7, 1]] }),
            kindsOf({ "2840": "c", "4417": "i" }),
          ),
        b: () => s.saveGameScan(meta("b", T0 + 20 * MIN), snap([item("4417", 8, 8)], { "4417": [[8, 2]] }), kindsOf({ "4417": "i" })),
      };
      for (const id of order) scans[id]();
      const msg = `order ${order.join(",")}`;
      assert.deepEqual(s.currentSource(110, "commodities"), { kind: "game", at: T0 + 10 * MIN, character: "Tester-Realm" }, msg);
      assert.deepEqual(s.currentSource(110, "main"), { kind: "game", at: T0 + 20 * MIN, character: "Tester-Realm" }, msg);
      const all = s.allLadders(110);
      assert.deepEqual(all.get("2840"), [{ price: 50, quantity: 3 }], msg);
      assert.deepEqual(all.get("4417"), [{ price: 8, quantity: 2 }], msg);
      assert.deepEqual(s.ladders(110, ["2840", "4417"]), all, msg);
      const l = s.latest(110, ["2840", "4417"]);
      assert.deepEqual([l.get("2840")!.low, l.get("2840")!.listedNow], [50, true], msg);
      assert.deepEqual([l.get("4417")!.low, l.get("4417")!.listedNow], [8, true], msg);
    });
  }
});

test("opening a DB whose game_scans lacks per-endpoint key counts adds and fills them", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("4417", 9, 9)], { "4417": [[9, 1]] }));
    s.saveGameScan(meta("a", T0 + 10 * MIN), snap([item("2840", 50, 50)], { "2840": [[50, 3]] }), kindsOf({ "2840": "c" }));
    s.close();
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("ALTER TABLE game_scans DROP COLUMN main_keys; ALTER TABLE game_scans DROP COLUMN commodity_keys;");
    } finally {
      raw.close();
    }
    const t = open();
    assert.deepEqual(rows(dbPath, "SELECT scan_id, main_keys, commodity_keys FROM game_scans"), [{ scan_id: "a", main_keys: 0, commodity_keys: 1 }]);
    assert.equal(t.currentSource(110, "commodities")!.kind, "game");
    assert.equal(t.currentSource(110, "main")!.kind, "blizzard");
    assert.deepEqual(t.history(110, "4417", 0, "hourly"), [{ at: T0, low: 9, median: 9, quantity: 10 }]);
    assert.deepEqual(rows(dbPath, "SELECT v FROM meta WHERE k='schema_version'"), [{ v: SCHEMA_VERSION }]);
  });
});

// ---- One observation per item per hour ----

const D1 = Date.UTC(2026, 1, 1);

/** 24 Blizzard hours of 2840 at 100 (each hour's :17 of D1 except 10:00, plus 00:17 the next day) and 6 game scans 10:05…10:55 at 40. */
function scansInOneHour(s: AuctionStore): number[] {
  for (let h = 0; h <= 24; h++) {
    if (h !== 10) s.saveSnapshot(110, "commodities", D1 + h * HOUR + 17 * MIN, snap([item("2840", 100, 100)]));
  }
  const ats = [5, 15, 25, 35, 45, 55].map((m) => D1 + 10 * HOUR + m * MIN);
  for (const at of ats) s.saveGameScan(meta(`s${at}`, at), snap([item("2840", 40, 40)]), kindsOf({ "2840": "c" }));
  return ats;
}

test("six game scans in one hour count as one observation", () => {
  withStore((_p, open) => {
    const s = open();
    scansInOneHour(s);
    assert.deepEqual(s.allMediansSince(110, D1).get("2840"), { median: 100, days: 2, hours: 25 });
    assert.deepEqual(s.medianSince(110, ["2840"], D1).get("2840"), { median: 100, days: 2, hours: 25 });
  });
});

test("a game row in an hour with a Blizzard row is ignored for baselines", () => {
  withStore((_p, open) => {
    const s = open();
    for (const [h, m] of [[10, 90], [11, 110], [12, 100]]) s.saveSnapshot(110, "commodities", D1 + h * HOUR + 17 * MIN, snap([item("2840", m, m)]));
    const before = { all: s.allMediansSince(110, D1).get("2840"), one: s.medianSince(110, ["2840"], D1).get("2840"), cv: s.hourlyMedianCV(110, D1).get("2840") };
    s.saveGameScan(meta("g", D1 + 12 * HOUR + 40 * MIN), snap([item("2840", 1, 1)]), kindsOf({ "2840": "c" }));
    assert.deepEqual(before.all, { median: 100, days: 1, hours: 3 });
    assert.deepEqual(s.allMediansSince(110, D1).get("2840"), before.all);
    assert.deepEqual(s.medianSince(110, ["2840"], D1).get("2840"), before.one);
    assert.equal(s.hourlyMedianCV(110, D1).get("2840"), before.cv);
  });
});

test("daily rollup uses one observation per hour", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", D1 + 1 * HOUR + 17 * MIN, snap([item("2840", 100, 100, 5)]));
    s.saveSnapshot(110, "commodities", D1 + 2 * HOUR + 17 * MIN, snap([item("2840", 100, 100, 5)]));
    for (const m of [5, 20, 35, 50]) s.saveGameScan(meta(`g${m}`, D1 + 3 * HOUR + m * MIN), snap([item("2840", 10, 10, 7)]), kindsOf({ "2840": "c" }));
    const onTheFly = s.history(110, "2840", 0, "daily");
    s.rollupAndPrune(D1 + DAY + HOUR, 0, 0);
    assert.deepEqual(rows(dbPath, "SELECT day, low, median, avg_median, max_quantity FROM daily"), [
      { day: D1 / DAY, low: 10, median: 100, avg_median: 70, max_quantity: 7 },
    ]);
    // The on-the-fly daily point of an unrolled day uses the same rule.
    assert.deepEqual(onTheFly, [{ at: D1, low: 10, median: 100, quantity: 7 }]);
    assert.deepEqual(s.history(110, "2840", 0, "daily"), onTheFly);
  });
});

test("hourly history shows every game scan", () => {
  withStore((_p, open) => {
    const s = open();
    const ats = scansInOneHour(s);
    const h = s.history(110, "2840", D1, "hourly");
    assert.equal(h.length, 30);
    assert.deepEqual(h.map((p) => p.at), [...h.map((p) => p.at)].sort((a, b) => a - b));
    assert.deepEqual(h.filter((p) => p.median === 40).map((p) => p.at), ats);
  });
});

test("a game scan sent late for a day already rolled up re-rolls that day", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", D1 + 1 * HOUR, snap([item("2840", 50, 100)]));
    s.saveSnapshot(110, "commodities", D1 + 2 * HOUR, snap([item("2840", 60, 200)]));
    s.saveSnapshot(111, "commodities", D1 + 2 * HOUR, snap([item("2840", 9, 9)]));
    s.rollupAndPrune(D1 + DAY + HOUR, 14, 0);
    const daily = () => rows(dbPath, "SELECT k.house, daily.day, daily.low, daily.median, daily.avg_median FROM daily JOIN keys k ON k.id=daily.key_id ORDER BY k.house");
    assert.deepEqual(daily(), [
      { house: 110, day: D1 / DAY, low: 50, median: 150, avg_median: 150 },
      { house: 111, day: D1 / DAY, low: 9, median: 9, avg_median: 9 },
    ]);
    // Scanned at 05:30 on D1, sent the next day; 5:00 has no Blizzard row.
    s.saveGameScan(meta("late", D1 + 5 * HOUR + 30 * MIN), snap([item("2840", 40, 600)]), kindsOf({ "2840": "c" }));
    s.rollupAndPrune(D1 + DAY + 2 * HOUR, 14, 0);
    assert.deepEqual(daily(), [
      { house: 110, day: D1 / DAY, low: 40, median: 200, avg_median: 300 },
      { house: 111, day: D1 / DAY, low: 9, median: 9, avg_median: 9 },
    ]);
    assert.deepEqual(s.history(110, "2840", 0, "daily"), [{ at: D1, low: 40, median: 200, quantity: 10 }]);
  });
});

test("a late game scan for a day whose hourly rows are pruned leaves its daily row alone", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", D1 + 1 * HOUR, snap([item("2840", 50, 100)]));
    s.saveSnapshot(110, "commodities", D1 + 2 * HOUR, snap([item("2840", 60, 200)]));
    s.rollupAndPrune(D1 + 3 * DAY, 1, 0); // D1's hourly rows are gone; only its daily row is left
    assert.equal(s.history(110, "2840", 0, "hourly").length, 0);
    s.saveGameScan(meta("late", D1 + 5 * HOUR), snap([item("2840", 1, 1)]), kindsOf({ "2840": "c" }));
    assert.deepEqual(rows(dbPath, "SELECT low, median, avg_median FROM daily"), [{ low: 50, median: 150, avg_median: 150 }]);
  });
});

test("a game-only house's days are rolled into daily and not counted twice", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveGameScan(meta("a", D1 + 1 * HOUR), snap([item("2840", 10, 10)]), kindsOf({ "2840": "c" }));
    s.saveGameScan(meta("b", D1 + 2 * HOUR), snap([item("2840", 30, 30)]), kindsOf({ "2840": "c" }));
    s.rollupAndPrune(D1 + DAY + HOUR, 0, 0);
    assert.deepEqual(rows(dbPath, "SELECT day, low, median, avg_median FROM daily"), [{ day: D1 / DAY, low: 10, median: 20, avg_median: 20 }]);
    // The game rows are still kept, so the daily row must not count as well.
    assert.deepEqual(s.allMediansSince(110, D1).get("2840"), { median: 20, days: 1, hours: 2 });
    assert.deepEqual(s.medianSince(110, ["2840"], D1).get("2840"), { median: 20, days: 1, hours: 2 });
  });
});

test("game rows in hours with a Blizzard row never reach the one-per-hour window", () => {
  withStore((dbPath, open) => {
    const s = open();
    const KEYS = 200;
    const items = (v: number) => Array.from({ length: KEYS }, (_, i) => item(String(1000 + i), v, v));
    for (let h = 0; h < 24; h++) s.saveSnapshot(110, "commodities", D1 + h * HOUR + 17 * MIN, snap(items(100)));
    const kinds = kindsOf(Object.fromEntries(items(0).map((i) => [i.itemKey, "c" as const])));
    // 30 scans in hours Blizzard already covers, and 2 in one hour it doesn't (25:00 = 01:00 the next day).
    for (let n = 0; n < 30; n++) s.saveGameScan(meta(`b${n}`, D1 + (n % 24) * HOUR + (20 + Math.floor(n / 24)) * MIN), snap(items(1)), kinds);
    for (const m of [10, 40]) s.saveGameScan(meta(`g${m}`, D1 + 25 * HOUR + m * MIN), snap(items(40)), kinds);
    s.close();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const count = (sql: string, ...args: number[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);
      assert.equal(count("SELECT COUNT(*) AS n FROM game_hourly"), 32 * KEYS);
      // Only the rows of the uncovered hour are ranked; the others are filtered out before the window.
      const from = D1 / 1000;
      assert.equal(count(`${STORE_SQL.gameObs} SELECT COUNT(*) AS n FROM g`, 110, from), 2 * KEYS);
      assert.equal(count(`${STORE_SQL.gameObs} SELECT COUNT(*) AS n FROM gobs`, 110, from), KEYS);
      const baselineKeyRows = db.prepare(STORE_SQL.baselineKey).all(db.prepare("SELECT id FROM keys WHERE item_key='1000'").get()!.id as number, from);
      assert.equal(baselineKeyRows.length, 25);
    } finally {
      db.close();
    }
    // In every query that ranks game rows, the Blizzard-hour check runs inside the window's input.
    for (const name of ["mediansGame", "rollupDay", "baselineKey"] as const) {
      const db2 = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const sql = STORE_SQL[name];
        const n = new Set(sql.match(/\?\d/g) ?? []).size;
        const nodes = db2.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill(1)) as { id: number; parent: number; detail: string }[];
        const parent = new Map(nodes.map((r) => [r.id, r.parent]));
        const ancestors = (id: number) => {
          const out: number[] = [];
          for (let p = parent.get(id); p !== undefined && p !== 0; p = parent.get(p)) out.push(p);
          return out;
        };
        const windowInput = nodes.find((r) => /SEARCH game_hourly/.test(r.detail))!;
        const detail = new Map(nodes.map((r) => [r.id, r.detail]));
        const check = nodes.find(
          (r) => /SEARCH hourly USING PRIMARY KEY \(key_id=\? AND at_s>\? AND at_s<\?\)/.test(r.detail) && /CORRELATED/.test(detail.get(r.parent) ?? ""),
        )!;
        assert.ok(windowInput && check, `${name}: ${JSON.stringify(nodes)}`);
        assert.ok(ancestors(check.id).includes(ancestors(windowInput.id)[0]), `${name}: ${JSON.stringify(nodes)}`);
      } finally {
        db2.close();
      }
    }
  });
});

test("a late game scan older than the hourly retention adds no hourly rows but can still be current", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", D1 + 1 * HOUR, snap([item("2840", 50, 100)]));
    s.saveSnapshot(110, "commodities", D1 + 2 * HOUR, snap([item("2840", 60, 200)]));
    s.saveSnapshot(110, "commodities", D1 + 2 * DAY + HOUR, snap([item("2840", 70, 300)]));
    s.rollupAndPrune(D1 + 3 * DAY, 1, 0); // D1's hourly rows are gone; D1+2's are kept
    const before = s.allMediansSince(110, D1).get("2840");
    assert.deepEqual(before, { median: 225, days: 2, hours: 25 });
    s.saveGameScan(meta("late", D1 + 5 * HOUR), snap([item("2840", 1, 1)], { "2840": [[1, 1]] }), kindsOf({ "2840": "c" }));
    s.saveGameScan(meta("late111", D1 + 5 * HOUR, 111), snap([item("2840", 2, 2)], { "2840": [[2, 1]] }), kindsOf({ "2840": "c" }));
    assert.deepEqual(s.allMediansSince(110, D1).get("2840"), before);
    assert.deepEqual(s.medianSince(110, ["2840"], D1).get("2840"), before);
    assert.deepEqual(rows(dbPath, "SELECT COUNT(*) AS n FROM game_hourly"), [{ n: 0 }]);
    assert.equal(s.hasGameScan("late"), true);
    // A house with nothing newer: the late scan is its current source and ladder.
    assert.deepEqual(s.currentSource(111, "commodities"), { kind: "game", at: D1 + 5 * HOUR, character: "Tester-Realm" });
    assert.deepEqual(s.allLadders(111).get("2840"), [{ price: 2, quantity: 1 }]);
  });
});

// ---- Cheapest-price captures ----

function capture(captureId: string, startedMs: number, endedMs: number, coverage: "full" | "partial" = "full", house = 110): CaptureMeta {
  return { captureId, house, startedMs, endedMs, coverage, character: "Tester-Realm", items: 1, setAside: 0 };
}

function crow(itemKey: string, minPrice: number, atMs: number, totalQty = 10): MappedRow {
  return { itemKey, minPrice, totalQty, atMs };
}

test("a capture newer than the base list lays its cheapest price over the ladder", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2772", 50, 55)], { "2772": [[50, 3], [60, 2]] }));
    assert.equal(s.saveCheapestCapture(capture("c1", T0 + 5 * MIN, T0 + 15 * MIN), [crow("2772", 55, T0 + 10 * MIN, 7)], T0 + 20 * MIN), true);
    assert.deepEqual(s.ladder(110, "2772"), [{ price: 55, quantity: 1, unknown: true }, { price: 60, quantity: 2 }]);
    assert.deepEqual(s.allLadders(110).get("2772"), s.ladder(110, "2772"));
    assert.deepEqual(s.ladders(110, ["2772"]).get("2772"), s.ladder(110, "2772"));
    const l = s.latest(110, ["2772"]).get("2772")!;
    assert.deepEqual(l, {
      ...item("2772", 55, 55, 7),
      at: T0 + 10 * MIN,
      listedNow: true,
      cheapest: { atMs: T0 + 10 * MIN, coverage: "full", captureId: "c1" },
    });
    // Blizzard's own ladder is still there.
    assert.deepEqual(s.blizzardLadders(110).get("2772"), [{ price: 50, quantity: 3 }, { price: 60, quantity: 2 }]);
    const ov = s.cheapestOverlay(110, ["2772"]);
    assert.deepEqual(ov.rows.get("2772"), { itemKey: "2772", minPrice: 55, totalQty: 7, atMs: T0 + 10 * MIN, coverage: "full", captureId: "c1" });
    assert.deepEqual([...ov.unlisted], []);
  });
});

test("a capture older than the endpoint's current source changes nothing", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2772", 50, 55), item("2589", 7, 7)], { "2772": [[50, 3]], "2589": [[7, 1]] }));
    s.saveSnapshot(110, "main", T0 + HOUR, snap([item("4417", 9, 9)], { "4417": [[9, 1]] }));
    const before = { all: s.allLadders(110), latest: s.latest(110, ["2772", "2589", "4417"]) };
    // A full capture that ended before the commodities snapshot (it lacks 2589 too): nothing changes.
    s.saveCheapestCapture(capture("old", T0 - 20 * MIN, T0 - 10 * MIN), [crow("2772", 40, T0 - 15 * MIN)], T0 + HOUR);
    // Same second as the snapshot: not newer.
    s.saveCheapestCapture(capture("same", T0 - 5 * MIN, T0 + 500, "partial"), [crow("2772", 41, T0 + 500)], T0 + HOUR);
    assert.deepEqual(s.allLadders(110), before.all);
    assert.deepEqual(s.latest(110, ["2772", "2589", "4417"]), before.latest);
    // Newer than commodities but older than main: only the commodity key takes it.
    s.saveCheapestCapture(capture("mid", T0 + 20 * MIN, T0 + 30 * MIN, "partial"), [crow("2589", 6, T0 + 25 * MIN), crow("4417", 8, T0 + 25 * MIN)], T0 + HOUR);
    assert.deepEqual(s.ladder(110, "2772"), [{ price: 50, quantity: 3 }]);
    assert.deepEqual(s.ladder(110, "4417"), [{ price: 9, quantity: 1 }]);
    assert.deepEqual(s.ladder(110, "2589"), [{ price: 6, quantity: 1, unknown: true }, { price: 7, quantity: 1 }]);
    const all = s.allLadders(110);
    assert.deepEqual(all.get("2772"), before.all.get("2772"));
    assert.deepEqual(all.get("4417"), before.all.get("4417"));
    const l = s.latest(110, ["2772", "2589", "4417"]);
    assert.deepEqual(l.get("2772"), before.latest.get("2772"));
    assert.deepEqual(l.get("4417"), before.latest.get("4417"));
    assert.equal(l.get("2589")!.low, 6);
  });
});

test("a newer partial capture without the key keeps the older full capture's row", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2772", 50, 55), item("2589", 7, 7)], { "2772": [[50, 3]], "2589": [[7, 1]] }));
    s.saveCheapestCapture(capture("full", T0 + 5 * MIN, T0 + 15 * MIN), [crow("2772", 52, T0 + 10 * MIN), crow("2589", 8, T0 + 10 * MIN)], T0 + HOUR);
    s.saveCheapestCapture(capture("part", T0 + 20 * MIN, T0 + 25 * MIN, "partial"), [crow("2589", 9, T0 + 22 * MIN)], T0 + HOUR);
    assert.deepEqual(s.ladder(110, "2772"), [{ price: 52, quantity: 1, unknown: true }]);
    assert.deepEqual(s.ladder(110, "2589"), [{ price: 9, quantity: 1, unknown: true }]);
    const l = s.latest(110, ["2772", "2589"]);
    assert.deepEqual(l.get("2772")!.cheapest, { atMs: T0 + 10 * MIN, coverage: "full", captureId: "full" });
    assert.deepEqual(l.get("2589")!.cheapest, { atMs: T0 + 22 * MIN, coverage: "partial", captureId: "part" });
    assert.equal(l.get("2772")!.listedNow, true);
    // A newer full capture without the key: not listed now, whatever the older capture saw.
    s.saveCheapestCapture(capture("full2", T0 + 30 * MIN, T0 + 40 * MIN), [crow("2589", 9, T0 + 35 * MIN)], T0 + HOUR);
    assert.equal(s.allLadders(110).has("2772"), false);
    assert.deepEqual(s.ladder(110, "2772"), []);
    assert.equal(s.latest(110, ["2772"]).get("2772")!.listedNow, false);
    assert.ok(s.cheapestOverlay(110).unlisted.has("2772"));
    assert.equal(s.cheapestOverlay(110).rows.has("2772"), false);
  });
});

test("a full capture without a mappable key marks it not listed; a bonus-id key never is", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(
      110,
      "main",
      T0,
      snap([item("2772", 50, 55), item("2077:12742", 9, 9), item("4417", 3, 3), item("4417:12742", 4, 4), item("2589", 7, 7)], {
        "2772": [[50, 3]],
        "2077:12742": [[9, 1]],
        "4417": [[3, 1]],
        "4417:12742": [[4, 1]],
        "2589": [[7, 1]],
      }),
    );
    s.saveCheapestCapture(capture("full", T0 + 5 * MIN, T0 + 15 * MIN), [crow("2589", 7, T0 + 10 * MIN)], T0 + HOUR);
    const all = s.allLadders(110);
    assert.equal(all.has("2772"), false);
    assert.deepEqual(all.get("2077:12742"), [{ price: 9, quantity: 1 }]);
    // 4417 has a bonus-id version, so a capture could not have mapped it.
    assert.deepEqual(all.get("4417"), [{ price: 3, quantity: 1 }]);
    assert.deepEqual(all.get("2589"), [{ price: 7, quantity: 1 }]);
    const l = s.latest(110, ["2772", "2077:12742", "4417", "2589"]);
    assert.equal(l.get("2772")!.listedNow, false);
    assert.equal(l.get("2772")!.low, 50);
    assert.equal(l.get("2772")!.cheapest, undefined);
    assert.equal(l.get("2077:12742")!.listedNow, true);
    assert.equal(l.get("4417")!.listedNow, true);
    assert.deepEqual(s.ladder(110, "2772"), []);
    assert.deepEqual(s.ladder(110, "4417"), [{ price: 3, quantity: 1 }]);
    assert.deepEqual([...s.cheapestOverlay(110, ["2772", "2077:12742", "4417"]).unlisted], ["2772"]);
    // A partial capture never marks a key not listed.
    s.saveSnapshot(110, "main", T0 + HOUR, snap([item("2772", 50, 55)], { "2772": [[50, 3]] }));
    s.saveCheapestCapture(capture("part", T0 + HOUR + 5 * MIN, T0 + HOUR + 15 * MIN, "partial"), [crow("2589", 7, T0 + HOUR + 10 * MIN)], T0 + 2 * HOUR);
    assert.equal(s.allLadders(110).has("2772"), true);
    assert.equal(s.latest(110, ["2772"]).get("2772")!.listedNow, true);
  });
});

test("captures don't change medians or history", () => {
  withStore((_p, open) => {
    const s = open();
    for (let h = 0; h < 3; h++) s.saveSnapshot(110, "commodities", T0 + h * HOUR, snap([item("2772", 50 + h, 55 + h)], { "2772": [[50 + h, 3]] }));
    s.saveGameScan(meta("g", T0 + 2 * HOUR + 30 * MIN), snap([item("2772", 40, 45)], { "2772": [[40, 1]] }), kindsOf({ "2772": "c" }));
    const read = () => ({
      medians: s.allMediansSince(110, 0),
      median: s.medianSince(110, ["2772"], 0),
      hourly: s.history(110, "2772", 0, "hourly"),
      daily: s.history(110, "2772", 0, "daily"),
      cv: s.hourlyMedianCV(110, 0),
    });
    const before = read();
    s.saveCheapestCapture(capture("c", T0 + 3 * HOUR, T0 + 3 * HOUR + MIN), [crow("2772", 1, T0 + 3 * HOUR), crow("9999", 2, T0 + 3 * HOUR)], T0 + 4 * HOUR);
    assert.deepEqual(read(), before);
    assert.equal(s.ladder(110, "2772")[0].price, 1);
  });
});

test("saveCheapestCapture is idempotent and prunes rows older than 48 h", () => {
  withStore((dbPath, open) => {
    const s = open();
    const a: CaptureMeta = { ...capture("a", T0, T0 + MIN), fullAtMs: T0 + 30_000, fullSource: "self", items: 2, setAside: 1 };
    assert.equal(s.hasCheapestCapture("a"), false);
    assert.equal(s.lastCheapestCapture(110), undefined);
    assert.equal(s.saveCheapestCapture(a, [crow("2772", 5, T0), crow("2589", 6, T0 + 30_000)], T0 + MIN), true);
    assert.equal(s.hasCheapestCapture("a"), true);
    assert.deepEqual(s.lastCheapestCapture(110), a);
    assert.equal(s.lastCheapestCapture(111), undefined);
    // Same id, other data: nothing is stored, from this store or another.
    assert.equal(s.saveCheapestCapture({ ...a, endedMs: T0 + HOUR }, [crow("1", 1, T0)], T0 + HOUR), false);
    assert.equal(open().saveCheapestCapture(a, [crow("2772", 5, T0)], T0 + MIN), false);
    const count = () => Number(rows(dbPath, "SELECT COUNT(*) AS n FROM game_cheapest")[0].n);
    assert.equal(count(), 2);
    // Times are whole seconds; each row keeps its capture's coverage.
    assert.deepEqual(rows(dbPath, "SELECT at_s, min_price, total_qty, coverage, house FROM game_cheapest WHERE item_key='2589'"), [
      { at_s: (T0 + 30_000) / 1000, min_price: 6, total_qty: 10, coverage: "full", house: 110 },
    ]);
    // A capture on another house is never pruned by this one.
    s.saveCheapestCapture(capture("other", T0, T0 + MIN, "full", 111), [crow("2772", 5, T0)], T0 + MIN);
    const b = capture("b", T0 + 49 * HOUR, T0 + 49 * HOUR + MIN, "partial");
    assert.equal(s.saveCheapestCapture(b, [crow("2772", 7, T0 + 49 * HOUR)], T0 + 49 * HOUR + MIN), true);
    assert.equal(s.hasCheapestCapture("a"), false);
    assert.equal(s.hasCheapestCapture("other"), true);
    assert.deepEqual(rows(dbPath, "SELECT capture_id, item_key FROM game_cheapest ORDER BY capture_id"), [
      { capture_id: "b", item_key: "2772" },
      { capture_id: "other", item_key: "2772" },
    ]);
    assert.deepEqual(s.lastCheapestCapture(110), b);
    // A row exactly 48 h old stays.
    s.saveCheapestCapture(capture("c", T0 + 60 * HOUR, T0 + 60 * HOUR), [crow("2772", 8, T0 + 60 * HOUR)], T0 + 49 * HOUR + 48 * HOUR);
    assert.equal(s.hasCheapestCapture("b"), true);
    assert.equal(count(), 3);
  });
});

test("a key only in a capture appears in allLadders when newer than both endpoints", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "commodities", T0, snap([item("2772", 50, 55)], { "2772": [[50, 3]] }));
    s.saveSnapshot(110, "main", T0 + HOUR, snap([item("4417", 9, 9)], { "4417": [[9, 1]] }));
    s.saveCheapestCapture(capture("mid", T0 + 20 * MIN, T0 + 30 * MIN, "partial"), [crow("9999", 5, T0 + 25 * MIN)], T0 + 2 * HOUR);
    s.saveCheapestCapture(capture("new", T0 + 80 * MIN, T0 + 90 * MIN, "partial"), [crow("8888", 6, T0 + 85 * MIN, 4)], T0 + 2 * HOUR);
    const all = s.allLadders(110);
    assert.equal(all.has("9999"), false);
    assert.deepEqual(all.get("8888"), [{ price: 6, quantity: 1, unknown: true }]);
    assert.deepEqual(s.ladder(110, "8888"), [{ price: 6, quantity: 1, unknown: true }]);
    assert.deepEqual(s.ladder(110, "9999"), []);
    const l = s.latest(110, ["8888", "9999"]);
    assert.equal(l.has("9999"), false);
    assert.deepEqual(l.get("8888"), {
      itemKey: "8888",
      itemId: 8888,
      low: 6,
      median: 6,
      quantity: 4,
      listings: 0,
      at: T0 + 85 * MIN,
      listedNow: true,
      cheapest: { atMs: T0 + 85 * MIN, coverage: "partial", captureId: "new" },
    });
    // Tools find a capture-only item by its id.
    assert.deepEqual(s.itemKeysForItem(110, 8888), ["8888"]);
    assert.deepEqual(s.itemKeysForItem(110, 888), []);
    assert.deepEqual(s.itemKeysForItem(111, 8888), []);
  });
});

test("EXPLAIN QUERY PLAN: overlay queries use the capture indexes", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveSnapshot(110, "main", T0, snap([item("2772", 1, 1), item("4417:12742", 2, 2)]));
    s.saveCheapestCapture(capture("c", T0 + MIN, T0 + 2 * MIN), [crow("2772", 1, T0 + MIN), crow("8888", 1, T0 + MIN)], T0 + 3 * MIN);
    s.close();
    const p = (name: keyof typeof STORE_SQL) => plan(dbPath, STORE_SQL[name]);
    const newest = p("cheapestNewest");
    assert.ok(newest.some((d) => /SEARCH game_cheapest USING INDEX game_cheapest_key \(house=\?/.test(d)), JSON.stringify(newest));
    assert.ok(!newest.some((d) => /SCAN game_cheapest|TEMP B-TREE/.test(d)), JSON.stringify(newest));
    const newestKeys = p("cheapestNewestKeys");
    assert.ok(
      newestKeys.some((d) => /SEARCH game_cheapest USING INDEX game_cheapest_key \(house=\? AND item_key=\? AND at_s>\?\)/.test(d)),
      JSON.stringify(newestKeys),
    );
    const caps = p("houseCaptures");
    assert.ok(
      caps.some((d) => /SEARCH game_captures USING INDEX game_captures_house \(house=\?\)/.test(d)) && !caps.some((d) => /TEMP B-TREE/.test(d)),
      JSON.stringify(caps),
    );
    const keysPlan = p("itemKeysForItem");
    assert.ok(keysPlan.some((d) => /SEARCH game_cheapest USING .*INDEX game_cheapest_key \(house=\? AND item_key/.test(d)), JSON.stringify(keysPlan));
    assert.ok(!keysPlan.some((d) => /SCAN game_cheapest/.test(d)), JSON.stringify(keysPlan));
    const bonus = p("bonusItems");
    assert.ok(!bonus.some((d) => /SCAN (hourly|game_hourly|daily|keys|k)\b/.test(d)), JSON.stringify(bonus));
  });
});

test("dayMedians reads the day's daily median", () => {
  withStore((_p, open) => {
    const s = open();
    const d0 = Date.UTC(2026, 1, 1);
    s.saveSnapshot(110, "main", d0 + HOUR, snap([item("2840", 5, 100), item("2589", 1, 7)]));
    s.saveSnapshot(110, "main", d0 + 3 * HOUR, snap([item("2840", 4, 300)]));
    s.saveSnapshot(110, "main", d0 + DAY + HOUR, snap([item("2840", 9, 900)]));
    s.saveSnapshot(111, "main", d0 + HOUR, snap([item("2840", 1, 50)]));
    // Any time in the day picks that UTC day; keys with no point that day are left out.
    assert.deepEqual([...s.dayMedians(110, ["2840", "2589", "999"], d0 + 20 * HOUR)], [["2840", 200], ["2589", 7]]);
    assert.deepEqual([...s.dayMedians(110, ["2840", "2589"], d0 + DAY)], [["2840", 900]]);
    assert.deepEqual([...s.dayMedians(111, ["2840"], d0)], [["2840", 50]]);
    assert.equal(s.dayMedians(110, ["2840"], d0 + 2 * DAY).size, 0);
    // Rolled into the daily table, the same answer.
    s.rollupAndPrune(d0 + 3 * DAY, 1, 0);
    assert.equal(s.history(110, "2840", 0, "hourly").length, 0);
    assert.deepEqual([...s.dayMedians(110, ["2840"], d0)], [["2840", 200]]);
  });
});
