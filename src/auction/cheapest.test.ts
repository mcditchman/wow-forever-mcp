import { test } from "node:test";
import assert from "node:assert/strict";
import { mapCaptureKeys, overlayLadder, type CheapestRow } from "./cheapest.js";
import type { CheapestRaw } from "./gameFormat.js";
import type { LadderStep } from "./summarize.js";

const raw = (over: Partial<CheapestRaw> = {}): CheapestRaw => ({
  rawKey: "k", itemId: 2772, itemLevel: 0, suffix: 0, petSpecies: 0, minPrice: 500, totalQty: 7, seenAt: 1000, ...over,
});

test("a plain item maps to its id", () => {
  const r = mapCaptureKeys([raw()], () => ["2772"]);
  assert.deepEqual(r.mapped, [{ itemKey: "2772", minPrice: 500, totalQty: 7, atMs: 1_000_000 }]);
  assert.deepEqual(r.setAside, { suffix: 0, bonus: 0, pets: 0 });
});

test("an item with no keys yet maps to its id", () => {
  assert.equal(mapCaptureKeys([raw()], () => []).mapped[0].itemKey, "2772");
});

test("an item with bonus-id keys is set aside", () => {
  const r = mapCaptureKeys([raw({ itemId: 2077 })], () => ["2077", "2077:12742"]);
  assert.equal(r.mapped.length, 0);
  assert.deepEqual(r.setAside, { suffix: 0, bonus: 1, pets: 0 });
});

test("suffix gear is set aside", () => {
  const r = mapCaptureKeys([raw({ suffix: 1203 })], () => ["2772"]);
  assert.equal(r.mapped.length, 0);
  assert.deepEqual(r.setAside, { suffix: 1, bonus: 0, pets: 0 });
});

test("pets are set aside", () => {
  const r = mapCaptureKeys([raw({ petSpecies: 40 })], () => []);
  assert.equal(r.mapped.length, 0);
  assert.deepEqual(r.setAside, { suffix: 0, bonus: 0, pets: 1 });
});

const base: LadderStep[] = [{ price: 100, quantity: 5 }, { price: 120, quantity: 3 }, { price: 150, quantity: 10 }];
const row = (minPrice: number): CheapestRow => ({
  itemKey: "1", minPrice, totalQty: 18, atMs: 1, coverage: "full", captureId: "c",
});

test("overlay: higher min equal to a step drops the cheaper steps", () => {
  assert.deepEqual(overlayLadder(base, row(120)), [{ price: 120, quantity: 3 }, { price: 150, quantity: 10 }]);
});

test("overlay: higher min between steps adds an unknown step", () => {
  assert.deepEqual(overlayLadder(base, row(130)), [{ price: 130, quantity: 1, unknown: true }, { price: 150, quantity: 10 }]);
});

test("overlay: lower min adds an unknown step at the bottom", () => {
  assert.deepEqual(overlayLadder(base, row(80)), [{ price: 80, quantity: 1, unknown: true }, ...base]);
});

test("overlay: equal min leaves the list unchanged", () => {
  assert.deepEqual(overlayLadder(base, row(100)), base);
});

test("overlay: min above every step leaves just the unknown step", () => {
  assert.deepEqual(overlayLadder(base, row(200)), [{ price: 200, quantity: 1, unknown: true }]);
});

test("overlay: no base list gives just the unknown step", () => {
  assert.deepEqual(overlayLadder(undefined, row(70)), [{ price: 70, quantity: 1, unknown: true }]);
});

test("overlay does not mutate the base list", () => {
  const copy = structuredClone(base);
  overlayLadder(base, row(130));
  assert.deepEqual(base, copy);
});
