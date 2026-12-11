import { test } from "node:test";
import assert from "node:assert/strict";
import { FLOOD_MIN_QUANTITY, recentMedian, trendStats, warningFor, type Trend, type WarnThresholds } from "./trend.js";
import type { SeriesPoint } from "./store.js";

const H = 3_600_000;
const DAY = 24 * H;
const ANCHOR = Date.UTC(2026, 11, 9, 12);
/** `n` hourly points ending at ANCHOR; point i (oldest first) has median `med(i)` and quantity `qty(i)`. */
const hourly = (n: number, med: (i: number) => number, qty: (i: number) => number = () => 20): SeriesPoint[] =>
  Array.from({ length: n }, (_, i) => ({ at: ANCHOR - (n - 1 - i) * H, low: med(i) - 1, median: med(i), quantity: qty(i) }));
const close = (a: number | null, b: number, eps = 1e-9) => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} != ${b}`);

test("change_Nd compares the last 24h median with the 24h window N days earlier", () => {
  const t = trendStats(hourly(144, (i) => (i >= 120 ? 80 : 100)), ANCHOR);
  close(t.change1d, -0.2);
  close(t.change3d, -0.2);
  close(t.change5d, -0.2);
  const short = trendStats(hourly(48, (i) => (i >= 24 ? 80 : 100)), ANCHOR);
  close(short.change1d, -0.2);
  assert.equal(short.change3d, null);
  assert.equal(short.change5d, null);
});

test("supply growth is mean quantity now over 3 days ago", () => {
  const t = trendStats(hourly(144, () => 100, (i) => (i >= 120 ? 10 : 4)), ANCHOR);
  assert.equal(t.supplyNow, 10);
  assert.equal(t.supply3dAgo, 4);
  assert.equal(t.supplyGrowth, 2.5);
  assert.equal(t.quantityLatest, 10);
});

test("no data 3 days ago gives growth null", () => {
  const t = trendStats(hourly(30, () => 100), ANCHOR);
  assert.equal(t.supply3dAgo, null);
  assert.equal(t.supplyGrowth, null);
});

test("recentMedian uses 54h to 6h ago", () => {
  assert.equal(recentMedian(hourly(100, (i) => (i >= 94 ? 10 : 100)), ANCHOR), 100);
  assert.equal(recentMedian(hourly(5, () => 10), ANCHOR), null);
});

test("avgQuantity7d averages the last 7 days", () => {
  // 8 days of data: the oldest day (qty 100) falls outside the 7-day window.
  const t = trendStats(hourly(192, () => 100, (i) => (i < 24 ? 100 : 10)), ANCHOR);
  assert.equal(t.avgQuantity7d, 10);
});

const th: WarnThresholds = { minHistoryDays: 7, maxDrop3d: 0.2, maxDrop5d: 0.2, maxSupplyGrowth: 2 };
const base: Trend = {
  change1d: null, change3d: null, change5d: null,
  supplyNow: null, supply3dAgo: null, supplyGrowth: null, quantityLatest: null, avgQuantity7d: null,
  trendFromPreviousWindow: false,
};

test("warningFor: short_history, then falling, then supply_flooding", () => {
  assert.equal(warningFor({ ...base, change3d: -0.25 }, 4, th), "short_history");
  assert.equal(warningFor({ ...base, change3d: -0.25 }, 10, th), "falling");
  assert.equal(warningFor({ ...base, change5d: -0.21 }, 10, th), "falling");
  assert.equal(warningFor({ ...base, change3d: -0.1, change5d: -0.1 }, 10, th), undefined);
  assert.equal(warningFor({ ...base, supplyGrowth: 3, quantityLatest: 6 }, 10, th), "supply_flooding");
  assert.equal(warningFor({ ...base, supplyGrowth: 3, quantityLatest: 2 }, 10, th), undefined);
  assert.equal(warningFor({ ...base, supplyGrowth: null, quantityLatest: 6 }, 10, th), undefined);
  assert.equal(FLOOD_MIN_QUANTITY, 5);
});

test("warningFor is strict at the thresholds", () => {
  assert.equal(warningFor({ ...base, change3d: -0.2 }, 10, th), undefined);
  assert.equal(warningFor({ ...base, change5d: -0.2 }, 10, th), undefined);
  assert.equal(warningFor({ ...base, supplyGrowth: 2, quantityLatest: 6 }, 10, th), undefined);
  assert.equal(warningFor({ ...base, supplyGrowth: 3, quantityLatest: 5 }, 10, th), "supply_flooding");
});

test("change is null when a window median is zero or a window is empty", () => {
  const zeroThen = trendStats(hourly(48, (i) => (i >= 24 ? 80 : 0)), ANCHOR);
  assert.equal(zeroThen.change1d, null);
  const zeroNow = trendStats(hourly(48, (i) => (i >= 24 ? 0 : 80)), ANCHOR);
  assert.equal(zeroNow.change1d, null);
  const stale = trendStats(hourly(48, () => 100), ANCHOR + 2 * DAY);
  assert.equal(stale.change1d, null);
  assert.equal(stale.supplyNow, null);
});

// 144 hourly points: the last 24 h median is 100, the day before 150, three days ago 200.
const exSeries = () => hourly(144, (i) => (i >= 120 ? 100 : i >= 96 ? 150 : i >= 48 && i < 72 ? 200 : 120));
const L = (...s: ({ price: number; quantity: number; unknown?: true })[]) => s;

test("exclude: nothing at or below the cutoff makes now the ladder median, and leaves supply and the then-windows alone", () => {
  // The stored 24 h median (100) may hold a cheap listing bought since; the ladder (80, 80, 90) is what is listed now.
  const ex = { ladder: L({ price: 80, quantity: 2 }, { price: 90, quantity: 1 }), cutoff: 60 };
  const t = trendStats(exSeries(), ANCHOR, ex);
  const plain = trendStats(exSeries(), ANCHOR);
  close(t.change1d, 80 / 150 - 1);
  close(t.change3d, 80 / 200 - 1);
  close(t.change5d, 80 / 120 - 1);
  close(plain.change3d, 100 / 200 - 1);
  assert.equal(t.trendFromPreviousWindow, false);
  for (const k of ["supplyNow", "supply3dAgo", "supplyGrowth", "quantityLatest", "avgQuantity7d"] as const) {
    assert.equal(t[k], plain[k], k);
  }
});

test("exclude: an empty ladder leaves the trend exactly as without it", () => {
  assert.deepEqual(trendStats(exSeries(), ANCHOR, { ladder: [], cutoff: 60 }), trendStats(exSeries(), ANCHOR));
});

test("exclude: now is the lower qty-weighted median of the ladder units above the cutoff", () => {
  const ex = { ladder: L({ price: 50, quantity: 1 }, { price: 180, quantity: 1 }, { price: 190, quantity: 3 }), cutoff: 60 };
  const t = trendStats(exSeries(), ANCHOR, ex);
  close(t.change3d, 190 / 200 - 1);
  assert.equal(t.trendFromPreviousWindow, false);
  close(trendStats(exSeries(), ANCHOR).change3d, 100 / 200 - 1);
});

test("exclude: the cutoff is inclusive", () => {
  const ex = { ladder: L({ price: 60, quantity: 5 }, { price: 180, quantity: 1 }), cutoff: 60 };
  close(trendStats(exSeries(), ANCHOR, ex).change3d, 180 / 200 - 1);
});

test("exclude: unknown-quantity steps count one unit", () => {
  const ex = { ladder: L({ price: 50, quantity: 99, unknown: true }, { price: 180, quantity: 1 }), cutoff: 60 };
  close(trendStats(exSeries(), ANCHOR, ex).change3d, 180 / 200 - 1);
  const ex2 = { ladder: L({ price: 50, quantity: 99, unknown: true }, { price: 70, quantity: 99, unknown: true }, { price: 180, quantity: 1 }), cutoff: 60 };
  close(trendStats(exSeries(), ANCHOR, ex2).change3d, 70 / 200 - 1); // two units, lower median
});

test("exclude: every unit under the cutoff falls back to the previous 24 h window", () => {
  const ex = { ladder: L({ price: 50, quantity: 3 }, { price: 60, quantity: 1 }), cutoff: 60 };
  const t = trendStats(exSeries(), ANCHOR, ex);
  assert.equal(t.trendFromPreviousWindow, true);
  assert.equal(t.change1d, null);
  close(t.change3d, 150 / 200 - 1);
});

test("exclude: supply figures are unchanged", () => {
  const series = hourly(144, () => 100, (i) => (i >= 120 ? 10 : 4));
  const plain = trendStats(series, ANCHOR);
  for (const ladder of [L({ price: 50, quantity: 3 }), L({ price: 50, quantity: 1 }, { price: 180, quantity: 1 })]) {
    const t = trendStats(series, ANCHOR, { ladder, cutoff: 60 });
    assert.equal(t.supplyNow, plain.supplyNow);
    assert.equal(t.supplyGrowth, plain.supplyGrowth);
    assert.equal(t.avgQuantity7d, plain.avgQuantity7d);
  }
});
