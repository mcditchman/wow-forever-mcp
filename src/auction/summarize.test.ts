import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize, variantKey } from "./summarize.js";

test("undefined and empty input", () => {
  for (const input of [undefined, []]) {
    const s = summarize(input);
    assert.deepEqual(s.items, []);
    assert.equal(s.ladders.size, 0);
  }
});

test("commodities summary and ladder", () => {
  const s = summarize([
    { id: 1, item: { id: 2840 }, unit_price: 50, quantity: 18 },
    { id: 2, item: { id: 2840 }, unit_price: 60, quantity: 2 },
  ]);
  assert.deepEqual(s.items, [
    { itemKey: "2840", itemId: 2840, low: 50, median: 50, quantity: 20, listings: 2 },
  ]);
  assert.deepEqual(s.ladders.get("2840"), [
    { price: 50, quantity: 18 },
    { price: 60, quantity: 2 },
  ]);
});

test("main listings use buyout per unit; bid-only excluded", () => {
  const s = summarize([
    { id: 1, item: { id: 7 }, buyout: 1000, quantity: 4 },
    { id: 2, item: { id: 7 }, bid: 500, quantity: 1 },
    { id: 3, item: { id: 8 }, bid: 500, quantity: 1 },
  ]);
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].low, 250);
  assert.equal(s.items[0].listings, 1);
  assert.equal(s.items[0].quantity, 4);
  assert.deepEqual(s.ladders.get("7"), [{ price: 250, quantity: 4 }]);
  assert.equal(s.ladders.has("8"), false);
});

test("per-unit price rounds to integer copper", () => {
  const s = summarize([{ id: 1, item: { id: 9 }, buyout: 10, quantity: 3 }]);
  assert.equal(s.items[0].low, 3);
});

test("variantKey is keyed by sorted bonus_lists", () => {
  assert.equal(variantKey({ id: 2840 }), "2840");
  assert.equal(variantKey({ id: 2840, bonus_lists: [] }), "2840");
  assert.equal(variantKey({ id: 2077, bonus_lists: [12742] }), "2077:12742");
  assert.equal(variantKey({ id: 2077, bonus_lists: [12742, 12701] }), "2077:12701.12742");
  assert.equal(variantKey({ id: 2077, bonus_lists: [9, 100] }), "2077:9.100");
});

test("variantKey ignores modifiers", () => {
  assert.equal(variantKey({ id: 1789, modifiers: [{ type: 28, value: 5256 }] }), "1789");
  assert.equal(
    variantKey({ id: 2077, bonus_lists: [12742], modifiers: [{ type: 28, value: 5256 }] }),
    "2077:12742",
  );
});

test("listings differing only by modifiers merge into one item", () => {
  const s = summarize([
    { id: 1, item: { id: 1789, modifiers: [{ type: 28, value: 5256 }] }, buyout: 100, quantity: 1 },
    { id: 2, item: { id: 1789, modifiers: [{ type: 28, value: 6874 }] }, buyout: 200, quantity: 1 },
    { id: 3, item: { id: 1789 }, buyout: 300, quantity: 1 },
  ]);
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].itemKey, "1789");
  assert.equal(s.items[0].listings, 3);
});

test("listings with different bonus_lists stay separate", () => {
  const s = summarize([
    { id: 1, item: { id: 2077 }, buyout: 100, quantity: 1 },
    { id: 2, item: { id: 2077, bonus_lists: [12742] }, buyout: 900, quantity: 1 },
    { id: 3, item: { id: 2077, bonus_lists: [12918] }, buyout: 500, quantity: 1 },
  ]);
  assert.deepEqual(s.items.map((i) => i.itemKey).sort(), ["2077", "2077:12742", "2077:12918"]);
});

test("median is quantity-weighted (lower median); no p10 is stored", () => {
  const s = summarize([
    { id: 1, item: { id: 5 }, unit_price: 10, quantity: 1 },
    { id: 2, item: { id: 5 }, unit_price: 20, quantity: 1 },
    { id: 3, item: { id: 5 }, unit_price: 100, quantity: 8 },
  ]);
  const it = s.items[0];
  assert.equal(it.low, 10);
  assert.equal("p10" in it, false);
  assert.equal(it.median, 100);
  const even = summarize([
    { id: 1, item: { id: 6 }, unit_price: 1, quantity: 1 },
    { id: 2, item: { id: 6 }, unit_price: 3, quantity: 1 },
  ]);
  assert.equal(even.items[0].median, 1);
});

test("equal prices merge into one ladder step", () => {
  const s = summarize([
    { id: 1, item: { id: 5 }, unit_price: 10, quantity: 2 },
    { id: 2, item: { id: 5 }, unit_price: 10, quantity: 3 },
  ]);
  assert.deepEqual(s.ladders.get("5"), [{ price: 10, quantity: 5 }]);
  assert.equal(s.items[0].listings, 2);
});
