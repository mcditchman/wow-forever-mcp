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
