import { test } from "node:test";
import assert from "node:assert/strict";
import { findDeals } from "./deals.js";

const L = (...s: [number, number][]) => s.map(([price, quantity]) => ({ price, quantity }));
const opts = { threshold: 0.3, minHours: 24 };

test("a step at or below median x (1 - threshold) is a deal", () => {
  const d = findDeals(new Map([["2840", L([60, 5], [95, 10])]]), new Map([["2840", { median: 100, hours: 120 }]]), opts);
  assert.equal(d.length, 1);
  assert.equal(d[0].price, 60);
  assert.equal(d[0].quantityAtPrice, 5);
  assert.ok(Math.abs(d[0].discount - 0.4) < 1e-9);
  assert.equal(d[0].deeperSteps, 0);
  assert.equal(d[0].itemId, 2840);
});

test("one item contributes its cheapest step and counts deeper qualifying steps", () => {
  const d = findDeals(new Map([["1", L([0, 9], [50, 1], [60, 2], [95, 3])]]), new Map([["1", { median: 100, hours: 120 }]]), opts);
  assert.equal(d.length, 1);
  assert.equal(d[0].price, 50);
  assert.equal(d[0].deeperSteps, 1);
});

test("flip: profit each is resale after the cut minus price, with supply and stability", () => {
  const d = findDeals(
    new Map([["1", L([60, 5], [90, 3], [100, 8])]]),
    new Map([["1", { median: 100, hours: 120 }]]),
    { ...opts, flip: true, stability: new Map([["1", 0.12]]) },
  );
  assert.equal(d[0].flip?.resale, 100);
  assert.ok(Math.abs(d[0].flip!.profitEach - 35) < 1e-9);
  assert.equal(d[0].flip?.supplyBelowResale, 8);
  assert.equal(d[0].flip?.stability, 0.12);
});

test("flip drops steps without profit", () => {
  const d = findDeals(new Map([["1", L([60, 5])]]), new Map([["1", { median: 100, hours: 120 }]]), { threshold: 0.3, minHours: 24, flip: true });
  assert.equal(d.length, 1);
  assert.equal(d[0].flip?.stability, undefined);
  const none = findDeals(new Map([["1", L([97, 5])]]), new Map([["1", { median: 100, hours: 120 }]]), { threshold: 0, minHours: 24, flip: true });
  assert.equal(none.length, 0);
});

test("short history is skipped; maxPrice filters per unit; sorted by discount x price x quantity", () => {
  const ladders = new Map([
    ["1", L([10, 1])],
    ["2", L([60, 5])],
    ["3", L([50, 100])],
    ["4", L([1, 1])],
  ]);
  const med = new Map([
    ["1", { median: 100, hours: 120 }],
    ["2", { median: 100, hours: 120 }],
    ["3", { median: 100, hours: 120 }],
    ["4", { median: 100, hours: 23 }],
  ]);
  const d = findDeals(ladders, med, opts);
  assert.deepEqual(d.map((x) => x.itemKey), ["3", "2", "1"]);
  assert.deepEqual(findDeals(ladders, med, { ...opts, maxPrice: 50 }).map((x) => x.itemKey), ["3", "1"]);
});

const U = (price: number) => ({ price, quantity: 1, unknown: true as const });

test("an unknown best step is a deal with unknown quantity and the listed-in-all count", () => {
  const d = findDeals(
    new Map([["1", [U(50), { price: 60, quantity: 2 }, { price: 70, quantity: 4 }]]]),
    new Map([["1", { median: 100, hours: 120 }]]),
    { ...opts, listedInAll: new Map([["1", 17]]) },
  );
  assert.equal(d[0].price, 50);
  assert.equal(d[0].quantityUnknown, true);
  assert.equal(d[0].listedInAll, 17);
  assert.equal(d[0].deeperSteps, 2);
});

test("a known best step has quantityUnknown false and no listedInAll", () => {
  const d = findDeals(new Map([["1", L([50, 3])]]), new Map([["1", { median: 100, hours: 120 }]]), { ...opts, listedInAll: new Map([["1", 9]]) });
  assert.equal(d[0].quantityUnknown, false);
  assert.equal(d[0].listedInAll, undefined);
});

test("flip supply below resale leaves unknown steps out", () => {
  const d = findDeals(
    new Map([["1", [U(50), { price: 60, quantity: 2 }, { price: 90, quantity: 3 }]]]),
    new Map([["1", { median: 100, hours: 120 }]]),
    { ...opts, flip: true },
  );
  assert.equal(d[0].flip?.supplyBelowResale, 5);
});
