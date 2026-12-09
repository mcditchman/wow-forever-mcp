import { test } from "node:test";
import assert from "node:assert/strict";
import { findMovers, windowMove, type MoverOpts } from "./movers.js";
import type { SeriesPoint } from "./store.js";

const H = 3_600_000;
const ANCHOR = Date.UTC(2026, 11, 9, 12);
/** `n` hourly points ending at ANCHOR; point i (oldest first) has median `med(i)`. */
const hourly = (n: number, med: (i: number) => number, qty = 20): SeriesPoint[] =>
  Array.from({ length: n }, (_, i) => ({ at: ANCHOR - (n - 1 - i) * H, low: med(i) - 1, median: med(i), quantity: qty }));
/** `n` points of a repeating pattern, the last `jumpHours` at `jump`. */
const patterned = (n: number, pattern: number[], jumpHours = 0, jump = 0) =>
  hourly(n, (i) => (i >= n - jumpHours ? jump : pattern[i % pattern.length]));
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const opts = (o: Partial<MoverOpts> = {}): MoverOpts => ({
  windows: ["8h", "1d", "3d", "5d"],
  direction: "both",
  minChange: 0.2,
  minQuantity: 10,
  anchorMs: ANCHOR,
  ...o,
});
const DAYS14 = 14 * 24;

test("windowMove compares the last 3 hours with the same span W ago", () => {
  const m = windowMove(patterned(30, [100], 3, 150), "1d", ANCHOR)!;
  assert.equal(m.then, 100);
  assert.equal(m.now, 150);
  close(m.change, 0.5);
  assert.equal(m.lowNow, 149);
  assert.equal(m.quantityNow, 20);
  assert.equal(m.unusual, null);
});

test("missing then or zero price gives undefined", () => {
  assert.equal(windowMove(patterned(5, [100]), "1d", ANCHOR), undefined);
  assert.equal(windowMove(patterned(30, [0]), "1d", ANCHOR), undefined);
});

test("unusual: a 50% jump on a calm item scores high, on a noisy item low", () => {
  const calm = windowMove(patterned(DAYS14, [100, 102, 99, 101, 100], 3, 150), "1d", ANCHOR)!;
  assert.ok(calm.unusual! >= 3, String(calm.unusual));
  const noisy = windowMove(patterned(DAYS14, [100, 150, 90, 160, 110], 3, 150), "1d", ANCHOR)!;
  assert.ok(noisy.unusual! < 3, String(noisy.unusual));
});

test("flat history uses the 1% floor", () => {
  const m = windowMove(patterned(DAYS14, [100], 3, 130), "1d", ANCHOR)!;
  assert.equal(m.typical, 0);
  close(m.unusual!, Math.log(1.3) / 0.01);
});

test("fewer than MIN_PAIRS pairs gives unusual null", () => {
  const m = windowMove(patterned(132, [100], 3, 150), "5d", ANCHOR)!;
  assert.equal(m.unusual, null);
  close(m.change, 0.5);
});

test("findMovers filters by min_quantity, direction, min_change and max price", () => {
  const series = new Map([
    ["1", hourly(30, (i) => (i >= 27 ? 150 : 100), 5)],
    ["2", patterned(30, [100], 3, 130)],
    ["3", patterned(30, [100], 3, 110)],
  ]);
  assert.deepEqual(findMovers(series, opts({ windows: ["1d"] })).map((m) => m.itemKey), ["2"]);
  assert.deepEqual(findMovers(series, opts({ windows: ["1d"], direction: "down" })), []);
  assert.deepEqual(findMovers(series, opts({ windows: ["1d"], maxPrice: 129 })), []);
  const down = findMovers(new Map([["4", patterned(30, [100], 3, 70)]]), opts({ windows: ["1d"], direction: "down" }));
  assert.equal(down[0].itemId, 4);
});

test("all windows: each item once under its most unusual window, with others", () => {
  const n = DAYS14;
  const s = hourly(n, (i) => Math.round(1000 * 1.001 ** i * (i >= n - 4 ? 1.3 : 1)));
  const movers = findMovers(new Map([["9", s]]), opts());
  assert.equal(movers.length, 1);
  assert.equal(movers[0].window, "8h");
  assert.deepEqual(Object.keys(movers[0].others).sort(), ["1d", "3d", "5d"]);
});

test("unusualOnly drops low and null scores", () => {
  const series = new Map([
    ["1", patterned(30, [100], 3, 150)],
    ["2", patterned(DAYS14, [100, 150, 90, 160, 110], 3, 150)],
  ]);
  assert.ok(findMovers(series, opts({ windows: ["1d"], minChange: 0 })).length >= 1);
  assert.deepEqual(findMovers(series, opts({ windows: ["1d"], minChange: 0, unusualOnly: true })), []);
});
