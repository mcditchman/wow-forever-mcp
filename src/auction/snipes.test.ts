import { test } from "node:test";
import assert from "node:assert/strict";
import { findSnipes } from "./snipes.js";
import type { LadderStep } from "./summarize.js";

const L = (...s: [number, number][]): LadderStep[] => s.map(([price, quantity]) => ({ price, quantity }));
const M = (median: number, hours = 120) => ({ median, days: Math.ceil(hours / 24), hours });
const run = (ladders: [string, LadderStep[]][], medians: [string, number | ReturnType<typeof M>][] = [], extra = {}) =>
  findSnipes(new Map(ladders), {
    threshold: 0.3,
    minHours: 24,
    medians: new Map(medians.map(([k, m]) => [k, typeof m === "number" ? M(m) : m])),
    ...extra,
  });
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("a gap of at least threshold after the cheapest step is a snipe", () => {
  const s = run([["2840", L([50, 2], [100, 5])]], [["2840", 100]]);
  assert.equal(s.length, 1);
  assert.equal(s[0].itemId, 2840);
  assert.deepEqual(s[0].cheapSteps, L([50, 2]));
  assert.equal(s[0].nextPrice, 100);
  close(s[0].gap, 0.5);
  close(s[0].profitEach, 45);
  close(s[0].groupProfit, 90);
  assert.equal(s[0].relistAt, 100);
  assert.equal(s[0].median7d, 100);
});

test("up to three cheap steps sit below the gap; a fourth means no snipe", () => {
  const s = run([["1", L([40, 1], [42, 1], [44, 1], [100, 3])]]);
  assert.equal(s.length, 1);
  assert.equal(s[0].cheapSteps.length, 3);
  close(s[0].gap, 0.56);
  assert.deepEqual(run([["1", L([40, 1], [42, 1], [44, 1], [46, 1], [100, 3])]]), []);
});

test("no gap, single step, or empty ladder gives no snipe", () => {
  assert.deepEqual(run([["1", L([90, 1], [100, 1])], ["2", L([50, 1])], ["3", []]]), []);
});

test("inflation guard: cheapest not below the 7-day median is dropped; short history keeps it without median7d", () => {
  assert.deepEqual(run([["1", L([50, 1], [100, 1])]], [["1", 50]]), []);
  const short = run([["1", L([50, 1], [100, 1])]], [["1", M(50, 10)]]);
  assert.equal(short.length, 1);
  assert.equal(short[0].median7d, undefined);
  assert.equal(run([["1", L([50, 1], [100, 1])]]).length, 1);
});

test("unknown-quantity steps count one unit", () => {
  const s = run([["1", [{ price: 50, quantity: 1, unknown: true }, { price: 100, quantity: 4 }]]]);
  close(s[0].groupProfit, 45);
});

test("maxPrice and minProfit filter; ranked by groupProfit then gap", () => {
  const ladders: [string, LadderStep[]][] = [
    ["A", L([50, 2], [100, 5])],
    ["B", L([50, 10], [100, 1])],
    ["C", L([30, 1], [100, 1])],
  ];
  const med: [string, number][] = [["A", 90], ["B", 90], ["C", 90]];
  assert.deepEqual(run(ladders, med).map((x) => x.itemKey), ["B", "A", "C"]);
  assert.deepEqual(run(ladders, med, { maxPrice: 49 }).map((x) => x.itemKey), ["C"]);
  assert.deepEqual(run(ladders, med, { minProfit: 46 }).map((x) => x.itemKey), ["C"]);
});

test("threshold boundary is inclusive", () => {
  assert.equal(run([["1", L([70, 1], [100, 1])]]).length, 1);
});

test("an overpriced next listing: relist at the 7-day median, with the gap and profit measured to it", () => {
  assert.deepEqual(run([["2723", L([74, 79], [80, 1254], [85, 40], [290000, 1])]], [["2723", 86]]), []);
  const s = run([["1", L([50, 2], [100, 5])]], [["1", 90]]);
  assert.equal(s[0].nextPrice, 100);
  assert.equal(s[0].relistAt, 90);
  close(s[0].gap, 1 - 50 / 90);
  close(s[0].profitEach, 90 * 0.95 - 50);
  close(s[0].groupProfit, 2 * (90 * 0.95 - 50));
});

test("a cheap step that would lose money after the cut is left out of the group", () => {
  const s = run([["1", L([940, 1], [955, 1], [1000, 1])]], [], { threshold: 0.02 });
  assert.deepEqual(s[0].cheapSteps, L([940, 1]));
  close(s[0].groupProfit, 10);
});
