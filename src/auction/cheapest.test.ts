import { test } from "node:test";
import assert from "node:assert/strict";
import { learnSuffixMap, mapCaptureKeys, overlayLadder, type CheapestRow } from "./cheapest.js";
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

// Gear-version table.
const steps1 = (price: number, quantity: number): LadderStep[] => [{ price, quantity }];

test("learnSuffixMap learns a table from rows that match one bonus key each", () => {
  const keys: Record<number, string[]> = {
    10058: ["10058:12718", "10058:12719", "10058:12720"],
    10060: ["10060:12720"], 10061: ["10061:12718"], 10062: ["10062:12719"],
  };
  const ladders = new Map<string, LadderStep[]>([
    ["10058:12718", steps1(17600, 1)], ["10058:12719", steps1(17600, 3)], ["10058:12720", steps1(17600, 2)],
    ["10060:12720", steps1(10000, 1)], ["10061:12718", steps1(300, 4)], ["10062:12719", steps1(200, 5)],
  ]);
  const rows = [
    raw({ itemId: 10058, suffix: 14299, minPrice: 17600, totalQty: 2 }),
    raw({ itemId: 10058, suffix: 14300, minPrice: 17600, totalQty: 1 }),
    raw({ itemId: 10058, suffix: 14301, minPrice: 17600, totalQty: 3 }),
    raw({ itemId: 10060, suffix: 14299, minPrice: 10000, totalQty: 1 }),
    raw({ itemId: 10061, suffix: 14300, minPrice: 300, totalQty: 4 }),
    raw({ itemId: 10062, suffix: 14301, minPrice: 200, totalQty: 5 }),
  ];
  // A third agreeing vote for each suffix.
  for (const [id, suffix, b] of [[10070, 14299, 12720], [10071, 14300, 12718], [10072, 14301, 12719]]) {
    keys[id] = [`${id}:${b}`]; ladders.set(`${id}:${b}`, steps1(9, 1)); rows.push(raw({ itemId: id, suffix, minPrice: 9, totalQty: 1 }));
  }
  const m = learnSuffixMap(rows, (id) => keys[id] ?? [], ladders);
  assert.deepEqual([...m].sort(), [[14299, 12720], [14300, 12718], [14301, 12719]]);
});

function voteRows(n: number, bonusFor: (i: number) => number): { rows: CheapestRaw[]; keys: (id: number) => string[]; ladders: Map<string, LadderStep[]> } {
  const rows: CheapestRaw[] = [];
  const ladders = new Map<string, LadderStep[]>();
  for (let i = 0; i < n; i++) {
    const id = 100 + i;
    ladders.set(`${id}:${bonusFor(i)}`, steps1(50 + i, 2));
    rows.push(raw({ itemId: id, suffix: 7, minPrice: 50 + i, totalQty: 2 }));
  }
  return { rows, keys: (id) => [...ladders.keys()].filter((k) => k.startsWith(`${id}:`)), ladders };
}

test("learnSuffixMap needs 3 votes", () => {
  const v = voteRows(2, () => 5);
  assert.equal(learnSuffixMap(v.rows, v.keys, v.ladders).size, 0);
  const w = voteRows(3, () => 5);
  assert.deepEqual([...learnSuffixMap(w.rows, w.keys, w.ladders)], [[7, 5]]);
});

test("learnSuffixMap needs 90% agreement", () => {
  const v = voteRows(10, (i) => (i < 8 ? 5 : 6));
  assert.equal(learnSuffixMap(v.rows, v.keys, v.ladders).size, 0);
  const w = voteRows(10, (i) => (i < 9 ? 5 : 6));
  assert.deepEqual([...learnSuffixMap(w.rows, w.keys, w.ladders)], [[7, 5]]);
});

test("learnSuffixMap: a row matching two bonus keys casts no vote", () => {
  const v = voteRows(3, () => 5);
  v.ladders.set("100:6", steps1(50, 2)); // item 100 now matches two keys
  assert.equal(learnSuffixMap(v.rows, v.keys, v.ladders).size, 0);
});

test("learnSuffixMap ignores multi-bonus keys, plain rows and pets", () => {
  const v = voteRows(3, () => 5);
  const multi = new Map([["100:5.9", steps1(50, 2)], ["101:5.9", steps1(51, 2)], ["102:5.9", steps1(52, 2)]]);
  assert.equal(learnSuffixMap(v.rows, v.keys, multi).size, 0);
  assert.equal(learnSuffixMap(v.rows.map((r) => ({ ...r, suffix: 0 })), v.keys, v.ladders).size, 0);
  assert.equal(learnSuffixMap(v.rows.map((r) => ({ ...r, petSpecies: 3 })), v.keys, v.ladders).size, 0);
});

test("mapCaptureKeys with a table maps a suffix row to its bonus key", () => {
  const map = new Map([[14310, 12730]]);
  const row = raw({ itemId: 10104, suffix: 14310 });
  const a = mapCaptureKeys([row], () => ["10104:12730", "10104:12745"], map);
  assert.equal(a.mapped[0].itemKey, "10104:12730");
  const b = mapCaptureKeys([raw({ itemId: 2077, suffix: 14310 })], () => ["2077:12730.12701"], map);
  assert.equal(b.mapped.length, 0);
  assert.deepEqual(b.setAside, { suffix: 0, bonus: 1, pets: 0 });
  assert.equal(mapCaptureKeys([row], () => [], map).mapped[0].itemKey, "10104:12730");
  const c = mapCaptureKeys([raw({ suffix: 999 })], () => [], map);
  assert.equal(c.mapped.length, 0);
  assert.deepEqual(c.setAside, { suffix: 1, bonus: 0, pets: 0 });
});
