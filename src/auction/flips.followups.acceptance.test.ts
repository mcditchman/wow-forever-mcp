// The flip follow-ups' F§7 acceptance (docs/superpowers/specs/2026-12-10-flip-followups-design.md, "Acceptance (F§7)")
// on house 114's newest snapshot when the build ran, captured by `scripts/capture-flip-fixture.mjs --set dec10`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FLIP_DEFAULTS, checkFlip, type Flip, type FlipInput, type RejectReason, type Rejection } from "./flips.js";
import { loadSuffixes, variantLabel } from "./suffixes.js";

type Outcome = "flip" | RejectReason;
interface Fixture {
  house: number;
  anchorMs: number;
  capturedAt: string;
  notes: string;
  /** The suffix catalog (meta suffix_names) at capture time. */
  suffixes: Record<string, unknown>;
  items: { label: string; input: FlipInput; expect: Outcome[] | { not: Outcome[] }; snipe?: true }[];
}

// tsc does not copy JSON into dist/, so read the source copy (dist/auction/ -> src/auction/fixtures/).
const fixture = JSON.parse(
  readFileSync(new URL("../../src/auction/fixtures/flips-2026-12-10.json", import.meta.url), "utf8"),
) as Fixture;

const isFlip = (r: Flip | Rejection): r is Flip => !("reason" in r);
const outcome = (r: Flip | Rejection): Outcome => (isFlip(r) ? "flip" : r.reason);
const pct = (x: number | null | undefined) => (x === null || x === undefined ? "null" : `${(x * 100).toFixed(1)}%`);
const allowed = (e: Fixture["items"][number]["expect"], o: Outcome) => (Array.isArray(e) ? e.includes(o) : !e.not.includes(o));
const describe = (e: Fixture["items"][number]["expect"]) => (Array.isArray(e) ? e.join(" or ") : `not ${e.not.join(" or ")}`);

/**
 * Rows whose market no longer shows the Dec 9 situation, and one (Potent Gloves) whose result follows from a spec rule,
 * with what the fixture shows (anchor 2026-12-10T16:29:53Z; money in copper). The comment on each names the unit test that covers it, from the Dec 9 numbers in F§1–F§4 where they give
 * any. The defaults are not tuned to this data.
 */
const TODO: Record<string, string> = {
  // Covered by flips.test.ts "spike: rejected when the cap is over max_spike_ratio × the 30-day median" (52.19g / 10.04g,
  // 7-day mean 1.23 listed).
  "Battlefell Sabre of the Boar":
    "moved: not listed now (empty ladder); falling on the series alone (change_5d -82.6%), cap 94,999, spike_ratio 0.95",
  // Covered by the same spike test (10.19g / 3.11g).
  "Sacrificial Kris of Agility":
    "moved: not listed now (empty ladder); falling (change_3d -62.1%); it would also be spike (cap 99,000 = 3.24× 30,580)",
  // Not a moved market: a known F§3 limitation. Covered by the same spike test (7.22g / 4.45g, 7-day mean 1.94).
  "Potent Gloves of the Tiger":
    "spec rule, not a moved market: the spike is still there (cap 72,203 = 1.85× the 30-day median 39,100), but falling " +
    "runs first: change_3d -10.9%, change_5d -58.5% from a 'now' of 30,000, a listing that was the hourly median from " +
    "12-09T20 to 12-10T06 and has since gone. Nothing is at or below the cutoff 54,152, so F§3 keeps the 24-hour window, " +
    "and stored hourly medians cannot drop a listing someone else bought. Without it 'now' is 72,203: not falling, so spike",
  // Covered by flips.test.ts "falling ignores the listings being bought, Bonecaster's Crown of the Elder" (F§3's -86% /
  // +55%), "falling ignores the listings being bought" (Ornate Circlet) and tools.test.ts "find_auction_snipes: the
  // snipe's own cheap listing does not make it falling".
  "Bonecaster's Crown of the Elder":
    "moved: no longer a snipe: all 5 listed (19,900-20,000) are at or below the cutoff 20,100 (cap 26,800, 30-day " +
    "median 20,000), so the trend uses the previous 24 hours (121,100 against 171,098 three days ago): falling " +
    "(change_3d -29.2%, change_5d +608.3%), the price coming back down from a spike, not its own cheap listing",
  // Covered by flips.test.ts "competing units: Blackmaw Pouch, 658 bought with 117 competing".
  "Blackmaw Pouch":
    "moved: the cheap units are gone: cheapest 10,000 above the cap 6,671 (no_discount); falling first " +
    "(change_3d -27.9%: the 24-hour median 5,770 against 8,000 three days ago; as for Potent Gloves, the gone cheap " +
    "units still sit in that window)",
  // Covered by flips.test.ts "too_slow: the 1-unit numbers include competing units" (162 units 1c above the relist).
  "Craftsman's Writ: Heavy Mithril Axe":
    "moved: the 162-unit wall 1c above the relist is gone; 26 new listings at 542 make it a flip: 49 units for 44,710, " +
    "relist 3,999, profit 141,443, competing 2, 1.2 days",
  // The unknown_variant flag is checked by the F§5 catalog test in this file (bonus set not in the catalog, shown as
  // bonus N) and by tools.test.ts "find_flips flags unknown_variant for a bonus set the suffix catalog lacks" (bonus
  // 13023); these rows' flip expectation alone does not check it. find_flips only shows the flag on a flip.
  "Unearthed Bands":
    "moved: not a flip, so no row carries the flag: falling (change_3d -60.0%); cheapest 149,900 against the cap 149,999 " +
    "(no_discount)",
  "Blesswind Hammer":
    "moved: not a flip, so no row carries the flag: low_profit (1 unit at 41,400, relist cap 72,489, profit 27,464 < 100,000)",
  // "Still flips" have no Dec 9 numbers in F§1–F§4. That the new gates pass an ordinary multi-listing flip (no sale data,
  // spike_ratio under 1.5, competing units counted) is flips.test.ts "a discounted single listing is a flip relisting at
  // the 48h median".
  "Belt of the Ordained":
    "moved: no cheap listing (cheapest 369,500, cutoff 315,000 from the cap 420,000): falling (change_3d -22.4%), no_discount",
  "Runed Stygian Belt": "moved: cheapest 80,000 above the cap 59,000 (no_discount)",
  "Cat Carrier (Orange Tabby)":
    "moved: the price fell: every listing (6 at 10,000, 3 at 13,099) is at or below the cutoff 13,125 (cap 17,500), so " +
    "the trend uses the previous 24 hours: 17,500 against 24,819 three days ago, -29.5% (falling); buying all 9 for " +
    "99,297 and relisting at 17,500 would make 50,328, under 100,000",
  "Gaea's Handwraps of Frozen Wrath":
    "moved: the cap fell to 39,600; 1 unit at 19,700 makes 17,920 profit (low_profit)",
};

test("fixture covers every F§7 row", () => {
  const labels = new Set(fixture.items.map((i) => i.label));
  for (const name of [
    "Battlefell Sabre of the Boar", "Sacrificial Kris of Agility", "Recipe: Transmute Earth to Life", "Potent Gloves of the Tiger",
    "Rageclaw Bracers of Arcane Wrath", "Ornate Circlet of the Boar", "Bonecaster's Crown of the Elder", "Blackmaw Pouch",
    "Craftsman's Writ: Heavy Mithril Axe", "Unearthed Bands", "Blesswind Hammer", "Belt of the Ordained", "Runed Stygian Belt",
    "Cat Carrier (Orange Tabby)", "Gaea's Handwraps of Frozen Wrath",
  ]) assert.ok(labels.has(name), name);
});

for (const item of fixture.items) {
  const todo = TODO[item.label];
  test(`F§7 ${item.label}: ${describe(item.expect)}`, todo ? { todo } : {}, () => {
    const { result: r, checks } = checkFlip(item.input, FLIP_DEFAULTS);
    const numbers = isFlip(r)
      ? `relist ${r.relistAt}, units ${r.units}, cost ${r.totalCost}, days ${r.daysToSell.toFixed(2)}, competing ${r.competingUnits}`
      : `change_3d ${pct(r.numbers.change_3d)}, change_5d ${pct(r.numbers.change_5d)}, cap ${r.numbers.relist_cap}, ` +
        `cheapest ${r.numbers.cheapest}, spike_ratio ${r.numbers.spike_ratio}, sold_count_30d ${r.numbers.sold_count_30d}`;
    assert.ok(item.input.ladder.length > 0, `${item.label}: not listed`);
    if (item.snipe) {
      // The Dec 9 situation: a cheap listing (the buy target, at or below the trend cutoff) under dearer ones.
      const cap = checks.find((c) => c.gate === "spike")!.values.relist_cap;
      assert.notEqual(cap, null, `${item.label}: no relist cap`);
      const cutoff = cap! * (1 - FLIP_DEFAULTS.minDiscount);
      assert.ok(item.input.ladder.some((s) => s.price <= cutoff), `${item.label}: nothing at or below the cutoff ${cutoff}`);
      assert.ok(item.input.ladder.some((s) => s.price > cutoff), `${item.label}: every listing is at or below the cutoff ${cutoff}`);
    }
    assert.ok(allowed(item.expect, outcome(r)), `${item.label}: got ${outcome(r)} (${numbers})`);
    if (item.label === "Blackmaw Pouch") {
      assert.ok(isFlip(r));
      assert.ok(r.competingUnits > 0, `competing ${r.competingUnits}`);
      assert.ok(Math.abs(r.daysToSell - 0.6) <= 0.1, `days_to_sell ${r.daysToSell}`);
    }
  });
}

test("F§5 Unearthed Bands and Blesswind Hammer: bonus sets the suffix catalog lacks, shown as bonus N", () => {
  // find_flips flags a flip unknown_variant exactly when its key's bonus set is not in the catalog (loadSuffixes).
  const suffixes = loadSuffixes({ getMeta: () => JSON.stringify(fixture.suffixes) });
  assert.ok(suffixes.size > 0, "catalog loaded");
  for (const [label, bonus] of [["Unearthed Bands", "13023"], ["Blesswind Hammer", "12912"]]) {
    const rows = fixture.items.filter((i) => i.label === label || i.label.startsWith(`${label} [`));
    assert.ok(rows.length > 0, label);
    for (const row of rows) {
      assert.equal(row.input.itemKey.split(":")[1], bonus, row.label);
      assert.equal(suffixes.has(bonus), false, `${row.label}: ${bonus} is in the catalog`);
      assert.equal(variantLabel(row.input.itemKey, suffixes), `bonus ${bonus}`, row.label);
    }
  }
});
