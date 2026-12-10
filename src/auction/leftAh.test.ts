import test from "node:test";
import assert from "node:assert/strict";
import {
  compareSnapshots,
  decodePrev,
  encodePrev,
  leftFigure,
  toPrevAuctions,
  type Bucket,
  type Comparison,
  type PrevAuction,
} from "./leftAh.js";
import { summarize } from "./summarize.js";

function a(id: number, bucket: Bucket, qty = 1, unitPrice = 100, key = "5"): PrevAuction {
  return { id, key, qty, unitPrice, bucket };
}

function cmp(
  prev: PrevAuction[],
  cur: PrevAuction[],
  gapS: number,
  endpoint: "main" | "commodities" = "main",
): Comparison {
  const r = compareSnapshots({ atS: 1000, auctions: prev }, 1000 + gapS, cur, endpoint);
  assert.ok(!("skip" in r), "expected a comparison");
  return r;
}

test("encodePrev round-trips", () => {
  const input: PrevAuction[] = [
    { id: 2 ** 40 + 7, key: "2077:12701.12742", qty: 3, unitPrice: 12345.5, bucket: 0 },
    { id: 1, key: "5", qty: 200, unitPrice: 99, bucket: 4 },
    { id: 4294967296 * 3 + 1, key: "5", qty: 1, unitPrice: 1, bucket: 2 },
  ];
  assert.deepEqual(decodePrev(encodePrev(input)), input);
  assert.deepEqual(decodePrev(encodePrev([])), []);
});

test("a 1 h gap: gone LONG and VERY_LONG left early, gone SHORT and MEDIUM late", () => {
  const prev = [a(1, 1), a(2, 2), a(3, 3), a(4, 4)];
  const c = cmp(prev, [], 3600).perKey.get("5")!;
  assert.equal(c.earlyListings, 2);
  assert.equal(c.lateListings, 2);
  assert.equal(c.earlyQty, 2);
  assert.equal(c.lateQty, 2);
});

test("compareSnapshots records early leavers' unit prices as sold, not late or partial ones", () => {
  const prev = [
    a(1, 3, 2, 100, "2840"),
    a(2, 4, 1, 100, "2840"),
    a(3, 1, 1, 150, "2840"),
    a(4, 3, 10, 5, "6000"),
  ];
  const cur = [a(4, 3, 4, 5, "6000")];
  const c = cmp(prev, cur, 3600, "commodities");
  assert.deepEqual(c.sold!.get("2840"), new Map([[100, { qty: 3, auctions: 2 }]]));
  assert.equal(c.sold!.has("6000"), false);
});

test("a gap equal to a bucket minimum is late", () => {
  const c = cmp([a(1, 3)], [], 7200).perKey.get("5")!;
  assert.equal(c.earlyListings, 0);
  assert.equal(c.lateListings, 1);
});

test("a 10 h gap counts only VERY_LONG as early", () => {
  const prev = [a(1, 1), a(2, 2), a(3, 3), a(4, 4)];
  const c = cmp(prev, [], 36000).perKey.get("5")!;
  assert.equal(c.earlyListings, 1);
  assert.equal(c.earlyQty, 1);
  assert.equal(c.lateListings, 3);
});

test("a gap over 48 h is skipped", () => {
  const p = { atS: 1000, auctions: [a(1, 4)] };
  assert.deepEqual(compareSnapshots(p, 1000 + 172801, [], "main"), { skip: "long gap" });
  assert.ok(!("skip" in compareSnapshots(p, 1000 + 172800, [], "main")));
  assert.deepEqual(compareSnapshots(p, 1000, [], "main"), { skip: "no gap" });
  assert.deepEqual(compareSnapshots(p, 900, [], "main"), { skip: "no gap" });
});

test("a commodity partial buy counts the drop", () => {
  const prev = [a(9, 4, 20)];
  const cur = [a(9, 4, 12)];
  const c = cmp(prev, cur, 3600, "commodities").perKey.get("5")!;
  assert.equal(c.partialQty, 8);
  assert.equal(c.earlyQty, 0);
  assert.equal(c.lateQty, 0);
  assert.equal(c.prevQty, 20);
  const m = cmp(prev, cur, 3600, "main");
  assert.equal(m.perKey.size, 0);
});

test("early cheap quantity uses the previous median", () => {
  const prev = [a(1, 4, 1, 100), a(2, 4, 1, 200), a(3, 4, 1, 300)];
  const median = summarize(
    prev.map((p) => ({ id: p.id, item: { id: 5 }, unit_price: p.unitPrice, quantity: p.qty })),
  ).items[0].median;
  assert.equal(median, 200);
  const c = cmp(prev, [], 3600).perKey.get("5")!;
  assert.equal(c.earlyQty, 3);
  assert.equal(c.earlyCheapQty, 2);
});

test("prevQty sums the key's previous quantity", () => {
  const prev = [a(1, 4, 5), a(2, 4, 7), a(3, 4, 11, 100, "6")];
  const r = cmp(prev, [a(2, 4, 7), a(3, 4, 11, 100, "6")], 3600);
  assert.equal(r.perKey.get("5")!.prevQty, 12);
  assert.equal(r.perKey.get("6"), undefined);
});

test("bucket check", () => {
  const r1 = cmp([a(1, 3)], [a(1, 1)], 3600);
  assert.deepEqual(r1.check.get("LONG>SHORT"), [0, 1]);
  const r2 = cmp([a(1, 4)], [a(1, 3)], 3600);
  assert.deepEqual(r2.check.get("VERY_LONG>LONG"), [1, 0]);
  const r3 = cmp([a(1, 0)], [a(1, 3)], 3600);
  assert.equal(r3.check.size, 0);
});

test("leftFigure", () => {
  const base = { earlyQty: 30, earlyCheapQty: 12, partialQty: 6, earlyListings: 3, lateListings: 1 };
  const f = leftFigure(base, 12 * 3600, 2)!;
  assert.equal(f.per_day, 72);
  assert.equal(f.cheap_per_day, 24);
  assert.equal(f.share, 0.75);
  assert.equal(f.days, 2);
  assert.equal(leftFigure({ ...base, earlyListings: 0, lateListings: 0 }, 3600, 1)!.share, null);
  assert.equal(leftFigure(base, 0, 1), undefined);
});

test("toPrevAuctions skips bid-only auctions and maps time_left", () => {
  const out = toPrevAuctions([
    { id: 1, item: { id: 5 }, buyout: 1000, quantity: 2, time_left: "VERY_LONG" },
    { id: 2, item: { id: 5 }, bid: 50, quantity: 1, time_left: "LONG" },
    { id: 3, item: { id: 6, bonus_lists: [9, 3] }, unit_price: 70, quantity: 0, time_left: "ODD" },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { id: 1, key: "5", qty: 2, unitPrice: 500, bucket: 4 });
  assert.deepEqual(out[1], { id: 3, key: "6:3.9", qty: 1, unitPrice: 70, bucket: 0 });
  assert.deepEqual(toPrevAuctions(undefined), []);
});
