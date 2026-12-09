// Requirements §7 acceptance (plus §2's "expected reject (falling); verify" items) on real house-114 data captured
// at the Dec 9 2026 ~1 PM ET evidence time by scripts/capture-flip-fixture.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FLIP_DEFAULTS, evaluateFlip, type Flip, type FlipInput, type RejectReason, type Rejection } from "./flips.js";

interface Fixture {
  house: number;
  anchorMs: number;
  capturedAt: string;
  notes: string;
  items: { label: string; input: FlipInput; expect: ("flip" | RejectReason)[] | "any" }[];
}

// tsc does not copy JSON into dist/, so read the source copy (dist/auction/ -> src/auction/fixtures/).
// Series points carry no `low` and sells no `share`/`note`: evaluateFlip reads neither.
const fixture = JSON.parse(
  readFileSync(new URL("../../src/auction/fixtures/flips-2026-12-09.json", import.meta.url), "utf8"),
) as Fixture;

const isFlip = (r: Flip | Rejection): r is Flip => !("reason" in r);
const outcome = (r: Flip | Rejection) => (isFlip(r) ? "flip" : r.reason);
const pct = (x: number | null | undefined) => (x === null || x === undefined ? "null" : `${(x * 100).toFixed(1)}%`);

/** R§7 rows the real numbers do not meet; defaults are not tuned to them (reported to the user instead). */
const TODO: Record<string, string> = {
  "Stealthman 52":
    "falling, not supply_flooding/short_history: change_3d -39.9%, change_5d -48.5% (the falling gate runs first); " +
    "supply_growth 8.21x with 16 listed would also be supply_flooding; history_days 6 (>= 5)",
};

test("fixture covers every R§7 item", () => {
  const labels = new Set(fixture.items.map((i) => i.label));
  for (const name of [
    "Blade of Hanna", "Girdle of Insight", "Black Dragonscale Shoulders", "High Councillor's Circlet of Shadow Wrath",
    "Steam Tonk Controller", "Pattern: Warden's Leather Belt", "Stealthman 52", "Elegant Leggings of Shadow Wrath",
  ]) assert.ok(labels.has(name), name);
});

for (const item of fixture.items) {
  const todo = TODO[item.label];
  test(`R§7 ${item.label}: ${item.expect === "any" ? "any outcome" : item.expect.join(" or ")}`, todo ? { todo } : {}, () => {
    const r = evaluateFlip(item.input, FLIP_DEFAULTS);
    const numbers = isFlip(r)
      ? `relist ${r.relistAt}, units ${r.units}, cost ${r.totalCost}`
      : `change_3d ${pct(r.numbers.change_3d)}, change_5d ${pct(r.numbers.change_5d)}, supply_growth ${r.numbers.supply_growth}, history_days ${r.numbers.history_days}`;
    if (item.expect !== "any") assert.ok(item.expect.includes(outcome(r)), `${item.label}: got ${outcome(r)} (${numbers})`);
    // Every result shows its trend numbers (R§7: Elegant Leggings "must show trend numbers").
    const change3d = isFlip(r) ? r.trend.change3d : r.numbers.change_3d;
    assert.notEqual(change3d, null, `${item.label}: change_3d is null`);
    assert.equal(typeof change3d, "number");
  });
}

test("R§7 Blade of Hanna: relist ~1,000-1,400g (not 1,500g), 1 unit, cost 735g", () => {
  const item = fixture.items.find((i) => i.label === "Blade of Hanna");
  assert.ok(item);
  const r = evaluateFlip(item.input, FLIP_DEFAULTS);
  assert.ok(isFlip(r), `rejected: ${outcome(r)}`);
  assert.ok(r.relistAt >= 10_000_000 && r.relistAt <= 14_000_000, `relistAt ${r.relistAt}`);
  assert.equal(r.units, 1);
  assert.equal(r.totalCost, 7_350_000);
});
