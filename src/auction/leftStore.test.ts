import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AuctionStore, STORE_SQL } from "./store.js";
import type { Comparison, LeftCounts, PrevAuction } from "./leftAh.js";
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

const D0 = Date.UTC(2026, 1, 1);

function counts(c: Partial<LeftCounts>): LeftCounts {
  return { earlyQty: 0, earlyListings: 0, earlyCheapQty: 0, lateQty: 0, lateListings: 0, partialQty: 0, prevQty: 0, ...c };
}

function cmp(gapS: number, perKey: Record<string, Partial<LeftCounts>>, check: Record<string, [number, number]> = {}): Comparison {
  return {
    gapS,
    perKey: new Map(Object.entries(perKey).map(([k, c]) => [k, counts(c)])),
    check: new Map(Object.entries(check)),
  };
}

const auc = (id: number, key = "2840", qty = 5): PrevAuction => ({ id, key, qty, unitPrice: 100, bucket: 2 });

function count(dbPath: string, table: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  } finally {
    db.close();
  }
}

test("saveLeftInterval replaces left_prev and leftPrev round-trips it", () => {
  withStore((_p, open) => {
    const s = open();
    assert.equal(s.leftPrev(110, "main"), undefined);
    const a = [auc(1), auc(2, "7777:1", 3)];
    assert.equal(s.saveLeftInterval(110, "main", D0 + HOUR, a, "first"), true);
    assert.deepEqual(s.leftPrev(110, "main"), { atS: (D0 + HOUR) / 1000, auctions: a });
    assert.equal(s.leftPrev(110, "commodities"), undefined);
    assert.equal(s.leftPrev(111, "main"), undefined);
    const b = [auc(3)];
    assert.equal(s.saveLeftInterval(110, "main", D0 + 2 * HOUR, b, cmp(3600, { "2840": { earlyQty: 1, earlyListings: 1 } })), true);
    assert.deepEqual(s.leftPrev(110, "main"), { atS: (D0 + 2 * HOUR) / 1000, auctions: b });
  });
});

test("an older or equal snapshot changes nothing", () => {
  withStore((_p, open) => {
    const s = open();
    const newer = [auc(1)];
    s.saveLeftInterval(110, "main", D0 + 2 * HOUR, newer, "first");
    const c = cmp(3600, { "2840": { earlyQty: 4, earlyListings: 1 } }, { "SHORT>MEDIUM": [1, 0] });
    assert.equal(s.saveLeftInterval(110, "main", D0 + HOUR, [auc(9)], c), false);
    assert.equal(s.saveLeftInterval(110, "main", D0 + 2 * HOUR + 500, [auc(9)], c), false); // same second
    assert.equal(s.saveLeftInterval(110, "main", D0 + HOUR, [auc(9)], "long gap"), false);
    assert.deepEqual(s.leftPrev(110, "main"), { atS: (D0 + 2 * HOUR) / 1000, auctions: newer });
    const chk = s.leftCheck();
    assert.equal(chk.intervals, 0);
    assert.equal(chk.longGaps, 0);
    assert.equal(chk.checked, 0);
    assert.equal(s.leftEstimate(110, D0).keys.size, 0);
  });
});

test('"first" and "long gap" write no interval but replace left_prev', () => {
  withStore((_p, open) => {
    const s = open();
    s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
    assert.deepEqual(s.leftCheck(), { since: null, intervals: 0, longGaps: 0, checked: 0, inconsistent: 0, byTransition: {} });
    const b = [auc(2)];
    assert.equal(s.saveLeftInterval(110, "main", D0 + 100 * HOUR, b, "long gap"), true);
    assert.deepEqual(s.leftPrev(110, "main"), { atS: (D0 + 100 * HOUR) / 1000, auctions: b });
    const chk = s.leftCheck();
    assert.equal(chk.longGaps, 1);
    assert.equal(chk.intervals, 0);
    assert.equal(chk.since, null);
    assert.equal(s.leftEstimate(110, D0).covered.main.seconds, 0);
  });
});

test("leftEstimate sums hourly rows and covered seconds per endpoint", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveSnapshot(110, "main", D0 + HOUR, snap([item("5555", 1, 1)])); // a key with no left rows
    s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
    s.saveLeftInterval(
      110,
      "main",
      D0 + 2 * HOUR,
      [auc(2)],
      cmp(3600, { "2840": { earlyQty: 3, earlyListings: 1, earlyCheapQty: 2, partialQty: 1, prevQty: 9 } }),
    );
    s.saveLeftInterval(
      110,
      "main",
      D0 + 3 * HOUR,
      [auc(3)],
      cmp(3600, { "2840": { earlyQty: 2, earlyListings: 1, lateQty: 4, lateListings: 2 }, "7777:1": { lateQty: 1, lateListings: 1 } }),
    );
    s.saveLeftInterval(110, "commodities", D0 + HOUR, [auc(1, "6000")], "first");
    s.saveLeftInterval(110, "commodities", D0 + 2 * HOUR, [auc(1, "6000")], cmp(3600, { "6000": { partialQty: 7 } }));

    const e = s.leftEstimate(110, D0);
    assert.deepEqual(e.covered, { main: { seconds: 7200, days: 1 }, commodities: { seconds: 3600, days: 1 } });
    assert.deepEqual(
      { ...e.keys.get("2840")! },
      { endpoint: "main", earlyQty: 5, earlyListings: 2, earlyCheapQty: 2, lateQty: 4, lateListings: 2, partialQty: 1, prevQty: 0 },
    );
    assert.equal(e.keys.get("7777:1")!.lateQty, 1);
    assert.equal(e.keys.get("6000")!.endpoint, "commodities");
    assert.equal(e.keys.get("6000")!.partialQty, 7);
    assert.equal(e.keys.has("5555"), false); // no keys filter: only keys with rows

    const f = s.leftEstimate(110, D0, ["5555", "2840", "nope"]);
    assert.deepEqual([...f.keys.keys()].sort(), ["2840", "5555"]);
    assert.deepEqual({ ...f.keys.get("5555")! }, { endpoint: "main", ...counts({}) });
    assert.equal(f.keys.get("2840")!.earlyQty, 5);
    // A later window start drops earlier days.
    assert.equal(s.leftEstimate(110, D0 + DAY).covered.main.seconds, 0);
    assert.equal(s.leftEstimate(111, D0).covered.main.seconds, 0);
  });
});

function seedTwoDays(s: AuctionStore): void {
  s.saveSnapshot(110, "main", D0 + HOUR, snap([item("2840", 1, 1)]));
  s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
  s.saveLeftInterval(110, "main", D0 + 2 * HOUR, [auc(2)], cmp(3600, { "2840": { earlyQty: 3, earlyListings: 1, earlyCheapQty: 1, prevQty: 8 } }));
  s.saveLeftInterval(110, "main", D0 + 3 * HOUR, [auc(3)], cmp(3600, { "2840": { lateQty: 2, lateListings: 1, partialQty: 2 } }));
  // Day two stays open.
  s.saveLeftInterval(110, "main", D0 + DAY + HOUR, [auc(4)], cmp(3600, { "2840": { earlyQty: 10, earlyListings: 2 } }));
}

test("after the day closes, rollupAndPrune rolls left rows and the estimate is unchanged", () => {
  withStore((dbPath, open) => {
    const s = open();
    seedTwoDays(s);
    const before = s.leftEstimate(110, D0);
    assert.equal(before.covered.main.seconds, 3 * 3600);
    assert.equal(before.covered.main.days, 2);
    s.rollupAndPrune(D0 + DAY + 2 * HOUR, 14, 0); // day 1 closed, day 2 open
    assert.equal(count(dbPath, "left_days"), 1);
    assert.equal(count(dbPath, "left_daily"), 1);
    const after = s.leftEstimate(110, D0);
    assert.deepEqual(after.covered, before.covered);
    assert.deepEqual([...after.keys], [...before.keys]);
    assert.equal(after.keys.get("2840")!.earlyQty, 13);
    // Window starting on the open day, then mid rolled day: no day counts twice or is lost.
    assert.equal(s.leftEstimate(110, D0 + DAY).keys.get("2840")!.earlyQty, 10);
    assert.equal(s.leftEstimate(110, D0 + HOUR * 12).keys.get("2840")!.earlyQty, 13); // whole UTC days from dayNum
  });
});

test("hourly left rows are pruned with AH_HOURLY_DAYS, daily ones kept with AH_DAILY_DAYS 0", () => {
  withStore((dbPath, open) => {
    const s = open();
    seedTwoDays(s);
    const before = s.leftEstimate(110, D0);
    s.rollupAndPrune(D0 + 3 * DAY, 0, 0); // 0 = forever: nothing pruned
    assert.equal(count(dbPath, "left_hourly"), 3);
    assert.equal(count(dbPath, "left_intervals"), 3);
    assert.equal(count(dbPath, "left_days"), 2);
    s.rollupAndPrune(D0 + 3 * DAY + HOUR, 1, 0); // cutoff = day 3 minus one: both days' hourly go
    assert.equal(count(dbPath, "left_hourly"), 0);
    assert.equal(count(dbPath, "left_intervals"), 0);
    assert.equal(count(dbPath, "left_daily"), 2);
    assert.equal(count(dbPath, "left_days"), 2);
    const kept = s.leftEstimate(110, D0);
    assert.deepEqual(kept.covered, before.covered);
    assert.deepEqual([...kept.keys], [...before.keys]);
    s.rollupAndPrune(D0 + 3 * DAY + 2 * HOUR, 1, 2); // daily: the first day (before today - 2) goes
    assert.equal(count(dbPath, "left_daily"), 1);
    assert.equal(count(dbPath, "left_days"), 1);
    assert.equal(s.leftEstimate(110, D0).keys.get("2840")!.earlyQty, 10);
  });
});

test("an interval saved for a day already rolled re-rolls that day", () => {
  withStore((dbPath, open) => {
    const s = open();
    seedTwoDays(s);
    s.rollupAndPrune(D0 + DAY + 2 * HOUR, 14, 0);
    const mid = s.leftEstimate(110, D0);
    assert.equal(mid.keys.get("2840")!.earlyQty, 13);
    // Main's prev is already on day 2, so an older snapshot is refused and changes nothing.
    assert.equal(s.saveLeftInterval(110, "main", D0 + 5 * HOUR, [auc(5)], cmp(7200, { "2840": { earlyQty: 4, earlyListings: 1 } })), false);
    assert.equal(s.leftEstimate(110, D0).keys.get("2840")!.earlyQty, 13);
    // Commodities has its own prev, so its late interval for day 1 is accepted and re-rolls day 1.
    s.saveLeftInterval(110, "commodities", D0 + 4 * HOUR, [auc(1, "6000")], "first");
    assert.equal(
      s.saveLeftInterval(110, "commodities", D0 + 5 * HOUR, [auc(2, "6000")], cmp(3600, { "6000": { earlyQty: 4, earlyListings: 1 } })),
      true,
    );
    const e = s.leftEstimate(110, D0);
    assert.equal(e.keys.get("6000")!.earlyQty, 4); // once, not from both the hourly and the rolled rows
    assert.equal(e.keys.get("2840")!.earlyQty, 13);
    assert.deepEqual(e.covered, { main: mid.covered.main, commodities: { seconds: 3600, days: 1 } });
    assert.equal(count(dbPath, "left_days"), 2); // main + commodities for day 1
    s.rollupAndPrune(D0 + 2 * DAY, 14, 0);
    assert.equal(s.leftEstimate(110, D0).keys.get("6000")!.earlyQty, 4);
    assert.equal(s.leftEstimate(110, D0).keys.get("2840")!.earlyQty, 13);
  });
});

test("the bucket check accumulates across intervals", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
    s.saveLeftInterval(110, "main", D0 + 2 * HOUR, [auc(2)], cmp(3600, {}, { "SHORT>MEDIUM": [3, 1], "LONG>LONG": [2, 0] }));
    s.saveLeftInterval(110, "main", D0 + 3 * HOUR, [auc(3)], cmp(3600, {}, { "SHORT>MEDIUM": [4, 2] }));
    const chk = s.leftCheck();
    assert.equal(chk.intervals, 2);
    assert.equal(chk.since, D0 + 2 * HOUR);
    assert.equal(chk.checked, 12);
    assert.equal(chk.inconsistent, 3);
    assert.deepEqual(chk.byTransition, { "SHORT>MEDIUM": [7, 3], "LONG>LONG": [2, 0] });
  });
});

test("a schema rebuild drops left tables", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
    s.saveLeftInterval(110, "main", D0 + 2 * HOUR, [auc(2)], cmp(3600, { "2840": { earlyQty: 1, earlyListings: 1 } }));
    s.close();
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE meta SET v='1' WHERE k='schema_version'");
    db.close();
    const err = console.error;
    console.error = () => {};
    let s2: AuctionStore;
    try {
      s2 = open();
    } finally {
      console.error = err;
    }
    assert.equal(s2.leftPrev(110, "main"), undefined);
    assert.equal(s2.leftCheck().intervals, 0);
    for (const t of ["left_prev", "left_intervals", "left_hourly", "left_daily", "left_days"]) assert.equal(count(dbPath, t), 0, t);
  });
});

test("the rolled-day probes seek on the full left_days primary key", () => {
  withStore((dbPath, open) => {
    open().close();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const cases: [string, unknown[]][] = [
      [STORE_SQL.leftKeysHourly, [1, 1]],
      [STORE_SQL.leftKeysHourlyOnly, [1, 1, "[]"]],
      [STORE_SQL.leftCoveredHourly, [1, 1]],
    ];
    for (const [sql, args] of cases) {
      const plan = (db.prepare("EXPLAIN QUERY PLAN " + sql).all(...(args as [])) as { detail: string }[]).map((r) => r.detail).join(" | ");
      assert.ok(plan.includes("SEARCH x USING PRIMARY KEY (house=? AND ep=? AND day=?)"), plan);
    }
    db.close();
  });
});

/** A comparison whose only content is the early leavers' sale prices of one key. */
function soldCmp(key: string, sold: [price: number, qty: number, auctions: number][]): Comparison {
  return {
    ...cmp(3600, { [key]: { earlyQty: 1, earlyListings: 1 } }),
    sold: new Map([[key, new Map(sold.map(([p, qty, auctions]) => [p, { qty, auctions }]))]]),
  };
}

test("soldSince gives the lower quantity-weighted median and auction count since a day", () => {
  withStore((_p, open) => {
    const s = open();
    s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
    s.saveLeftInterval(110, "main", D0 + 2 * HOUR, [auc(2)], soldCmp("2840", [[100, 1, 1]]));
    s.saveLeftInterval(110, "main", D0 + 3 * HOUR, [auc(3)], soldCmp("2840", [[300, 3, 1]]));
    s.saveLeftInterval(110, "main", D0 + DAY + HOUR, [auc(4)], soldCmp("2840", [[200, 1, 1]]));
    const d = Math.floor(D0 / DAY);
    assert.deepEqual(s.soldSince(110, ["2840"], d).get("2840"), { median: 300, count: 3 });
    assert.deepEqual(s.soldSince(110, ["2840"], d + 1).get("2840"), { median: 200, count: 1 });
    assert.equal(s.soldSince(110, ["2840", "9999"], d).has("9999"), false);
    assert.equal(s.soldSince(111, ["2840"], d).size, 0);
  });
});

test("oldestSoldDay is the house's first UTC day with a recorded sale price, else null", () => {
  withStore((_p, open) => {
    const s = open();
    assert.equal(s.oldestSoldDay(110), null);
    s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
    s.saveLeftInterval(110, "main", D0 + DAY + HOUR, [auc(2)], soldCmp("2840", [[100, 1, 1]]));
    s.saveLeftInterval(110, "main", D0 + 3 * DAY, [auc(3)], soldCmp("6000", [[300, 3, 1]]));
    assert.equal(s.oldestSoldDay(110), Math.floor(D0 / DAY) + 1);
    assert.equal(s.oldestSoldDay(111), null);
  });
});

test("a re-rolled day does not double-count sold rows", () => {
  withStore((_p, open) => {
    const s = open();
    seedTwoDays(s);
    s.rollupAndPrune(D0 + DAY + 2 * HOUR, 14, 0);
    s.saveLeftInterval(110, "commodities", D0 + 4 * HOUR, [auc(1, "6000")], "first");
    s.saveLeftInterval(110, "commodities", D0 + 5 * HOUR, [auc(2, "6000")], soldCmp("6000", [[50, 4, 2]]));
    s.rollupAndPrune(D0 + 2 * DAY, 14, 0);
    assert.deepEqual(s.soldSince(110, ["6000"], Math.floor(D0 / DAY)).get("6000"), { median: 50, count: 2 });
  });
});

test("left_sold_daily is pruned with left_daily", () => {
  withStore((dbPath, open) => {
    const s = open();
    s.saveLeftInterval(110, "main", D0 + HOUR, [auc(1)], "first");
    s.saveLeftInterval(110, "main", D0 + 2 * HOUR, [auc(2)], soldCmp("2840", [[100, 1, 1]]));
    s.saveLeftInterval(110, "main", D0 + 2 * DAY, [auc(3)], soldCmp("2840", [[200, 1, 1]]));
    assert.equal(count(dbPath, "left_sold_daily"), 2);
    s.rollupAndPrune(D0 + 3 * DAY + HOUR, 0, 2); // days before today - 2 go
    assert.equal(count(dbPath, "left_sold_daily"), 1);
    assert.deepEqual(s.soldSince(110, ["2840"], 0).get("2840"), { median: 200, count: 1 });
  });
});
