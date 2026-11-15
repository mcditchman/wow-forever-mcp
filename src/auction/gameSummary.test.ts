import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize, type RawListing } from "./summarize.js";
import { gameSummary } from "./gameSummary.js";
import type { GameItem } from "./gameFormat.js";

test("gameSummary matches summarize for the same listings", () => {
  const raw: RawListing[] = [
    { id: 1, item: { id: 2840 }, unit_price: 50, quantity: 10 },
    { id: 2, item: { id: 2840 }, unit_price: 50, quantity: 10 },
    { id: 3, item: { id: 2840 }, unit_price: 55, quantity: 5 },
    { id: 4, item: { id: 2077, bonus_lists: [12742, 12701] }, buyout: 9000, quantity: 1 },
  ];
  const game: GameItem[] = [
    { itemKey: "2840", itemId: 2840, kind: "c", steps: [{ price: 50, quantity: 20, listings: 2 }, { price: 55, quantity: 5, listings: 1 }] },
    { itemKey: "2077:12701.12742", itemId: 2077, kind: "i", steps: [{ price: 9000, quantity: 1, listings: 1 }] },
  ];
  const byKey = (a: { itemKey: string }, b: { itemKey: string }) => a.itemKey.localeCompare(b.itemKey);
  const expected = summarize(raw);
  const { summary, kinds } = gameSummary(game);
  assert.deepEqual([...summary.items].sort(byKey), [...expected.items].sort(byKey));
  assert.deepEqual(
    [...summary.ladders].sort(([a], [b]) => a.localeCompare(b)),
    [...expected.ladders].sort(([a], [b]) => a.localeCompare(b)),
  );
  assert.equal(kinds.get("2840"), "c");
  assert.equal(kinds.get("2077:12701.12742"), "i");
});

test("gameSummary sorts, rounds and merges steps like summarize", () => {
  const raw: RawListing[] = [
    { id: 1, item: { id: 2840 }, unit_price: 55, quantity: 5 },
    { id: 2, item: { id: 2840 }, unit_price: 50, quantity: 10 },
    { id: 3, item: { id: 2840 }, unit_price: 50.4, quantity: 10 },
    { id: 4, item: { id: 2840 }, unit_price: 40, quantity: 1 },
  ];
  const game: GameItem[] = [
    {
      itemKey: "2840", itemId: 2840, kind: "c",
      steps: [
        { price: 55, quantity: 5, listings: 1 },
        { price: 50, quantity: 10, listings: 1 },
        { price: 50.4, quantity: 10, listings: 1 },
        { price: 40, quantity: 0, listings: 1 },
      ],
    },
  ];
  const { summary } = gameSummary(game);
  const expected = summarize(raw);
  assert.deepEqual(summary.items, expected.items);
  assert.deepEqual([...summary.ladders], [...expected.ladders]);
  assert.equal(summary.items[0].low, 40);
});
