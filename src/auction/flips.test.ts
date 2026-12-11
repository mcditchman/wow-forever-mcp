import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CANDIDATE_SAMPLE_HOURS, FLIP_DEFAULTS, MAX_REJECTED, evaluateFlip, isCandidate, rankFlips, screenedOut, topRejections,
  checkFlip, type Flip, type FlipCheck, type FlipInput, type FlipParams, type RejectReason, type Rejection,
} from "./flips.js";
import type { LadderStep } from "./summarize.js";
import type { SeriesPoint } from "./store.js";
import type { Sells } from "./sales.js";
import { trendStats } from "./trend.js";

const H = 3_600_000;
const ANCHOR = Date.UTC(2026, 11, 9, 12);
/** `n` hourly points ending at ANCHOR; point i (oldest first) has median `med(i)` and quantity `qty(i)`. */
const hourly = (n: number, med: (i: number) => number, qty: (i: number) => number = () => 10): SeriesPoint[] =>
  Array.from({ length: n }, (_, i) => ({ at: ANCHOR - (n - 1 - i) * H, low: med(i) - 1, median: med(i), quantity: qty(i) }));
const WEEK = 7 * 24;
const flat = (price = 1000, qty = 10) => hourly(WEEK, () => price, () => qty);
/** Integer quantities 1-2 per point whose running mean is about `m` (a single-listing market's 7-day mean). */
const meanQty = (m: number) => (i: number) => Math.floor((i + 1) * m) - Math.floor(i * m);
const ladder = (...steps: [number, number][]): LadderStep[] => steps.map(([price, quantity]) => ({ price, quantity }));
const market: Sells = { source: "market", per_day: 5, share: 0.3, days: 8, note: "" };
/** Tests use copper amounts of a few hundred, so the 10g default minimum profit is lifted unless a test is about it. */
const P: FlipParams = { ...FLIP_DEFAULTS, minProfit: 0 };

/** Enough history days for the spike check (spike_baseline_days 14), so a default flip has no no_30d_baseline flag. */
const input = (over: Partial<FlipInput> = {}): FlipInput => ({
  itemKey: "2840",
  ladder: ladder([600, 1], [1000, 4]),
  series: flat(),
  median7d: 1100,
  median30d: 1200,
  historyDays: 20,
  sells: market,
  anchorMs: ANCHOR,
  ...over,
});

const isRejection = (r: Flip | Rejection): r is Rejection => "reason" in r;
const flip = (r: Flip | Rejection): Flip => {
  assert.ok(!isRejection(r), `expected a flip, got ${JSON.stringify(r)}`);
  return r;
};
const rejection = (r: Flip | Rejection): Rejection => {
  assert.ok(isRejection(r), `expected a rejection, got ${JSON.stringify(r)}`);
  return r;
};

test("defaults are the Global Constraints values", () => {
  assert.deepEqual(FLIP_DEFAULTS, {
    budget: undefined, minProfit: 100000, maxDaysToSell: 3, minHistoryDays: 5, maxDrop3d: 0.2, maxDrop5d: 0.2,
    maxSupplyGrowth: 2, minDiscount: 0.25, salesAdjust: 0.6, maxSpikeRatio: 1.5, spikeBaselineDays: 14, minSoldCount: 2,
    competingBand: 0.1,
  });
  assert.equal(MAX_REJECTED, 100);
  assert.deepEqual(CANDIDATE_SAMPLE_HOURS, [6, 18, 30, 42, 54]);
});

test("a discounted single listing is a flip relisting at the 48h median", () => {
  const f = flip(evaluateFlip(input(), P));
  assert.equal(f.itemKey, "2840");
  assert.equal(f.relistAt, 999); // next unit 1000 - 1
  assert.equal(f.relistBasis, "recent_48h");
  assert.equal(f.units, 1);
  assert.deepEqual(f.steps, [{ price: 600, qty: 1 }]);
  assert.equal(f.totalCost, 600);
  assert.equal(f.profitTotal, Math.floor(999 * 0.95 - 600));
  assert.equal(f.profitEach, f.profitTotal);
  // The 4 units at 1000 are inside the band above the 999 relist: days = (1 + 4) ÷ adjusted 3.
  assert.equal(f.competingUnits, 4);
  assert.equal(f.daysToSell, 5 / 3);
  assert.equal(f.roi, f.profitTotal / 600);
  assert.equal(f.perDay, 5);
  assert.equal(f.perDayAdjusted, 3);
  assert.equal(f.recent48h, 1000);
  assert.equal(f.median7d, 1100);
  assert.equal(f.median30d, 1200);
  assert.equal(f.historyDays, 20);
  assert.equal(f.trend.change1d, 0);
  assert.deepEqual(f.flags, []);
});

test("relist cap is the lower of the 48h median and the 7-day median", () => {
  const f = flip(evaluateFlip(input({ median7d: 900 }), P));
  assert.ok(f.relistAt <= 900);
  assert.equal(f.relistAt, 900);
  assert.equal(f.relistBasis, "median_7d");
  // a tie goes to the 48h median
  assert.equal(flip(evaluateFlip(input({ median7d: 1000 }), P)).relistBasis, "recent_48h");
  // only the 7-day median known
  const only7d = flip(evaluateFlip(input({ series: [], median7d: 1000 }), P));
  assert.equal(only7d.relistBasis, "median_7d");
  assert.equal(only7d.recent48h, null);
});

test("buy plan buys out cheaper units and picks the most profitable prefix", () => {
  // k=1 relists at 519 (loss), k=2 at 899 (688), k=3 at 999 (927): k=3 wins.
  const f = flip(evaluateFlip(input({ ladder: ladder([500, 1], [520, 1], [900, 1], [1000, 5]) }), P));
  assert.equal(f.units, 3);
  assert.deepEqual(f.steps, [{ price: 500, qty: 1 }, { price: 520, qty: 1 }, { price: 900, qty: 1 }]);
  assert.equal(f.totalCost, 1920);
  assert.equal(f.relistAt, 999);
  assert.equal(f.profitTotal, Math.floor(3 * 999 * 0.95 - 1920));
  assert.equal(f.profitEach, Math.floor(f.profitTotal / 3));
  assert.equal(f.competingUnits, 5); // the 1000s
  assert.equal(f.daysToSell, 8 / 3);
});

test("buy plan groups units of one step and stops at the budget", () => {
  // 3 units at 500: k=1,2 relist at 499 (loss), k=3 relists at 999.
  const f = flip(evaluateFlip(input({ ladder: ladder([500, 3], [1000, 5]) }), P));
  assert.equal(f.units, 3);
  assert.deepEqual(f.steps, [{ price: 500, qty: 3 }]);
  // with a budget of 1000 only k<=2 is affordable, and both lose
  const r = rejection(evaluateFlip(input({ ladder: ladder([500, 3], [1000, 5]) }), { ...P, budget: 1000 }));
  assert.equal(r.reason, "low_profit");
});

test("a plan whose next unit is 1c above is never picked at a loss", () => {
  // k=1 relists at 600 (loss), k=2 relists at the cap 1000.
  const f = flip(evaluateFlip(input({ ladder: ladder([600, 1], [601, 1]) }), P));
  assert.equal(f.units, 2);
  assert.equal(f.relistAt, 1000);
  assert.ok(f.profitTotal > 0);
  // every prefix within the budget relists just above cost: rejected, not a loss-making flip
  const r = rejection(evaluateFlip(input({ ladder: ladder([700, 1], [701, 1000]) }), { ...P, budget: 1000, maxDaysToSell: 1000 }));
  assert.equal(r.reason, "low_profit");
  assert.ok((r.numbers.profit_1 ?? 0) < 0);
});

test("rejections name the failing gate", () => {
  const cases: [string, FlipInput, FlipParams, Rejection["reason"]][] = [
    ["history", input({ historyDays: 3 }), P, "short_history"],
    ["no medians", input({ series: [], median7d: null }), P, "short_history"],
    // Nothing at or below the cutoff (cap 1000 × 0.75): "now" is the whole ladder's median, 780.
    ["falling", input({ ladder: ladder([760, 1], [780, 4]), series: hourly(WEEK, (i) => (i >= WEEK - 24 ? 750 : 1000)) }), P, "falling"],
    ["flood", input({ series: hourly(WEEK, () => 1000, (i) => (i >= WEEK - 24 ? 10 : 4)) }), P, "supply_flooding"],
    ["discount", input({ ladder: ladder([900, 1], [1000, 4]), median7d: 1000 }), P, "no_discount"],
    ["no sales", input({ sells: null }), P, "no_sales_data"],
    ["zero sales", input({ sells: { ...market, per_day: 0 } }), P, "no_sales_data"],
    ["budget", input(), { ...P, budget: 100 }, "over_budget"],
    ["slow", input({ sells: { ...market, per_day: 0.1 } }), P, "too_slow"],
    ["profit", input(), FLIP_DEFAULTS, "low_profit"],
  ];
  for (const [name, inp, params, reason] of cases) {
    const r = rejection(evaluateFlip(inp, params));
    assert.equal(r.reason, reason, name);
    assert.equal(r.itemKey, "2840", name);
    assert.equal(r.numbers.cheapest, inp.ladder[0].price, name);
    assert.equal(r.numbers.history_days, inp.historyDays, name);
  }
});

test("rejection numbers carry the cap, discount, trend and k=1 plan", () => {
  const nd = rejection(evaluateFlip(input({ ladder: ladder([900, 1], [1000, 4]), median7d: 1000 }), P));
  assert.equal(nd.numbers.relist_cap, 1000);
  assert.ok(nd.discount !== null && Math.abs(nd.discount - 0.1) < 1e-9);
  assert.equal(nd.numbers.per_day, 5);
  assert.equal(nd.numbers.cost_1, undefined);

  const falling = rejection(evaluateFlip(input({ ladder: ladder([760, 1], [780, 4]), series: hourly(WEEK, (i) => (i >= WEEK - 24 ? 750 : 1000)) }), P));
  assert.ok(falling.numbers.change_3d !== null && Math.abs(falling.numbers.change_3d! - (780 / 1000 - 1)) < 1e-9);
  assert.ok("change_5d" in falling.numbers && "supply_growth" in falling.numbers);
  for (const k of ["spike_ratio", "sold_median_30d", "sold_count_30d"]) assert.ok(k in falling.numbers, k);

  const none = rejection(evaluateFlip(input({ series: [], median7d: null }), P));
  assert.equal(none.discount, null);
  assert.equal(none.numbers.relist_cap, null);

  const slow = rejection(evaluateFlip(input({ sells: { ...market, per_day: 0.1 } }), P));
  assert.equal(slow.numbers.per_day, 0.1);
  assert.equal(slow.numbers.cost_1, 600);
  assert.equal(slow.numbers.competing_1, 4);
  assert.ok(Math.abs(slow.numbers.days_1! - 5 / 0.06) < 1e-9);
  assert.equal(slow.numbers.profit_1, Math.floor(999 * 0.95 - 600));
  assert.ok(slow.discount !== null && Math.abs(slow.discount - 0.4) < 1e-9);
});

test("unknown-quantity steps use the Blizzard quantity at that price, else 1 with a flag", () => {
  const overlay: LadderStep[] = [{ price: 600, quantity: 1, unknown: true }, { price: 1000, quantity: 4 }];
  // Blizzard saw 3 at 600: k=1,2 relist at 599 (loss), k=3 relists at 999.
  const known = flip(evaluateFlip(input({ ladder: overlay, blizzardLadder: ladder([600, 3], [1000, 4]) }), P));
  assert.equal(known.units, 3);
  assert.deepEqual(known.steps, [{ price: 600, qty: 3 }]);
  assert.deepEqual(known.flags, []);
  // no Blizzard step at that price: 1 unit, flagged
  for (const blizzardLadder of [undefined, ladder([650, 3], [1000, 4])]) {
    const f = flip(evaluateFlip(input({ ladder: overlay, blizzardLadder }), P));
    assert.equal(f.units, 1);
    assert.equal(f.relistAt, 999);
    assert.deepEqual(f.flags, ["unknown_quantity"]);
  }
});

test("yours sales rate is not adjusted", () => {
  const yours = flip(evaluateFlip(input({ sells: { ...market, source: "yours", per_day: 2 } }), P));
  assert.equal(yours.perDay, 2);
  assert.equal(yours.perDayAdjusted, 2);
  assert.equal(yours.daysToSell, 2.5); // (1 + 4 competing) ÷ 2
  const m = flip(evaluateFlip(input({ sells: { ...market, per_day: 2 } }), { ...P, maxDaysToSell: 10 })); // 5 ÷ 1.2 days
  assert.ok(Math.abs(m.perDayAdjusted - 1.2) < 1e-9);
});

test("flags: single_listing_market and short_sales_window", () => {
  // Sale evidence above the cap: enough for a single-listing market, and it leaves the cap alone.
  const sold = { median: 5000, count: 2 };
  const single = flip(evaluateFlip(input({ series: flat(1000, 1), sold }), P));
  assert.deepEqual(single.flags, ["single_listing_market"]);
  assert.equal(single.relistBasis, "recent_48h");
  const twoLeft = flip(evaluateFlip(input({ series: flat(1000, 2), sold }), P));
  assert.deepEqual(twoLeft.flags, ["single_listing_market"]);
  const shortWindow = flip(evaluateFlip(input({ sells: { ...market, days: 2 } }), P));
  assert.deepEqual(shortWindow.flags, ["short_sales_window"]);
  const ok = flip(evaluateFlip(input({ sells: { ...market, days: 3 } }), P));
  assert.deepEqual(ok.flags, []);
});

test("flags: no_trend_data when the 3-days-ago window is empty; the flip is still returned", () => {
  // A week of hourly points with nothing in the 24 h window ending 3 days before the anchor (72..95 hours ago).
  const gap = flat().filter((pt) => !(pt.at > ANCHOR - 96 * H && pt.at <= ANCHOR - 72 * H));
  const f = flip(evaluateFlip(input({ series: gap }), P));
  assert.equal(f.trend.change3d, null);
  assert.equal(f.trend.supplyGrowth, null);
  assert.ok(f.trend.change5d !== null);
  assert.deepEqual(f.flags, ["no_trend_data"]);
  // No series at all (the 7-day median alone sets the cap): flagged too.
  assert.deepEqual(flip(evaluateFlip(input({ series: [], median7d: 1000 }), P)).flags, ["no_trend_data"]);
  // A full week is not flagged.
  assert.deepEqual(flip(evaluateFlip(input(), P)).flags, []);
});

test("spike: rejected when the cap is over max_spike_ratio × the 30-day median", () => {
  // F§1, the Dec 9 numbers: relist cap, 30-day median, 7-day mean quantity (Battlefell and the Gloves are single-listing
  // markets without sale data: the spike, a positive finding, comes before no_sale_evidence).
  const cases: [string, number, number, number][] = [
    ["Battlefell Sabre of the Boar", 521900, 100400, 1.23],
    ["Sacrificial Kris of Agility", 101900, 31100, 10],
    ["Recipe: Transmute Earth to Life", 229400, 100000, 10],
    ["Potent Gloves of the Tiger", 72200, 44500, 1.94],
  ];
  for (const [name, cap, d30, meanQ] of cases) {
    const series = hourly(WEEK, () => cap, meanQty(meanQ));
    const single = trendStats(series, ANCHOR).avgQuantity7d!;
    assert.ok(meanQ > 2 || Math.abs(single - meanQ) < 0.01, `${name}: mean quantity ${single}`);
    const inp = input({ ladder: ladder([Math.floor(cap / 2), 1], [cap, 1]), series, median7d: cap, median30d: d30, historyDays: 20 });
    const r = rejection(evaluateFlip(inp, P));
    assert.equal(r.reason, "spike", name);
    assert.equal(r.numbers.relist_cap, cap, name);
    assert.ok(Math.abs(r.numbers.spike_ratio! - cap / d30) < 1e-9, `${name}: spike_ratio ${r.numbers.spike_ratio}`);
    assert.equal(r.numbers.sold_median_30d, null, name);
    assert.equal(r.numbers.sold_count_30d, 0, name);
  }
  // At max_spike_ratio exactly (cap 1500, 30-day median 1000): not a spike. The ratio is a parameter.
  const atRatio = input({ ladder: ladder([600, 1], [1500, 4]), series: flat(1500), median7d: 1500, median30d: 1000 });
  assert.equal(flip(evaluateFlip(atRatio, P)).spikeRatio, 1.5);
  assert.equal(rejection(evaluateFlip(atRatio, { ...P, maxSpikeRatio: 1.4 })).reason, "spike");
});

test("spike: not checked below spike_baseline_days; the flip is flagged no_30d_baseline with spike_ratio null", () => {
  // The cap 1000 is 5× the 30-day median 200, but 13 history days are too few to judge it.
  const f = flip(evaluateFlip(input({ median30d: 200, historyDays: 13 }), P));
  assert.equal(f.spikeRatio, null);
  assert.deepEqual(f.flags, ["no_30d_baseline"]);
  const r = rejection(evaluateFlip(input({ median30d: 200, historyDays: 13, sells: null }), P));
  assert.equal(r.reason, "no_sales_data");
  assert.equal(r.numbers.spike_ratio, null);
  // No 30-day median, or a zero one: no baseline either.
  for (const median30d of [null, 0]) {
    const g = flip(evaluateFlip(input({ median30d, historyDays: 20 }), P));
    assert.equal(g.spikeRatio, null, `median30d ${median30d}`);
    assert.deepEqual(g.flags, ["no_30d_baseline"], `median30d ${median30d}`);
  }
  // spike_baseline_days days are enough, and the threshold is a parameter.
  assert.equal(rejection(evaluateFlip(input({ median30d: 200, historyDays: 14 }), P)).reason, "spike");
  assert.equal(rejection(evaluateFlip(input({ median30d: 200, historyDays: 13 }), { ...P, spikeBaselineDays: 13 })).reason, "spike");
  // With a baseline the flip shows its ratio and no flag.
  const ok = flip(evaluateFlip(input(), P));
  assert.ok(Math.abs(ok.spikeRatio! - 1000 / 1200) < 1e-9);
  assert.deepEqual(ok.flags, []);
});

test("no_sale_evidence: a single-listing market with fewer than min_sold_count sales", () => {
  // Rageclaw Bracers of Arcane Wrath (F§2): 356800 on the 48h, 7-day and 30-day medians, one listed, 22 history days.
  const rageclaw = {
    ladder: ladder([200000, 1]), series: flat(356800, 1), median7d: 356800, median30d: 356800, historyDays: 22,
  };
  const r = rejection(evaluateFlip(input({ ...rageclaw, sold: { median: null, count: 0 } }), P));
  assert.equal(r.reason, "no_sale_evidence");
  assert.equal(r.numbers.relist_cap, 356800);
  assert.equal(r.numbers.spike_ratio, 1);
  assert.equal(r.numbers.sold_median_30d, null);
  assert.equal(r.numbers.sold_count_30d, 0);
  // No sale data at all counts as none sold; one sale is fewer than 2.
  assert.equal(rejection(evaluateFlip(input(rageclaw), P)).reason, "no_sale_evidence");
  const one = rejection(evaluateFlip(input({ ...rageclaw, sold: { median: 356800, count: 1 } }), P));
  assert.equal(one.reason, "no_sale_evidence");
  assert.equal(one.numbers.sold_count_30d, 1);
  assert.equal(one.numbers.sold_median_30d, 356800);
  // Two sales are enough (a sold median at the cap leaves the basis), and the count is a parameter.
  const two = flip(evaluateFlip(input({ ...rageclaw, sold: { median: 356800, count: 2 } }), P));
  assert.equal(two.relistBasis, "recent_48h");
  assert.equal(two.relistAt, 356800);
  flip(evaluateFlip(input({ ...rageclaw, sold: { median: 356800, count: 1 } }), { ...P, minSoldCount: 1 }));
  // A market of more than 2 listed on average needs no sale evidence.
  flip(evaluateFlip(input({ ...rageclaw, series: flat(356800, 3) }), P));
});

test("a single-listing market with enough sales relists at the sold median when it is lowest", () => {
  // Cap 1000 (the 48h median; 7-day 1100) is 1.67× the 30-day median 600.
  const single = { ladder: ladder([500, 1]), series: flat(1000, 1), median7d: 1100, median30d: 600 };
  const f = flip(evaluateFlip(input({ ...single, sold: { median: 800, count: 2 } }), P));
  assert.equal(f.relistBasis, "sold_30d");
  assert.ok(f.relistAt <= 800);
  assert.equal(f.relistAt, 800);
  assert.equal(f.profitTotal, Math.floor(800 * 0.95 - 500));
  // The spike is judged on the sold-adjusted cap: 800 / 600, not 1000 / 600.
  assert.ok(Math.abs(f.spikeRatio! - 800 / 600) < 1e-9);
  assert.equal(f.soldMedian30d, 800);
  assert.equal(f.soldCount30d, 2);
  // The one listing is the buy target, under the cutoff 600: the trend falls back to the previous window.
  assert.deepEqual(f.flags, ["single_listing_market", "trend_from_previous_window"]);
  // A sold median above the cap leaves it, so the spike stands.
  const high = rejection(evaluateFlip(input({ ...single, sold: { median: 1100, count: 3 } }), P));
  assert.equal(high.reason, "spike");
  assert.equal(high.numbers.relist_cap, 1000);
  // The sold-adjusted cap also sets the trend cutoff and the discount: 700 is not 25% under 800, so it stays in "now"
  // (700 against 1000 three days ago, falling) and fails no_discount too.
  const { result, checks } = checkFlip(input({ ...single, ladder: ladder([700, 1]), median30d: 1000, sold: { median: 800, count: 2 } }), P);
  const r = rejection(result);
  assert.equal(r.reason, "falling");
  assert.ok(Math.abs(r.numbers.change_3d! - (700 / 1000 - 1)) < 1e-9);
  assert.equal(r.numbers.relist_cap, 800);
  assert.ok(r.discount !== null && Math.abs(r.discount - (1 - 700 / 800)) < 1e-9);
  assert.equal(checks.find((c) => c.gate === "no_discount")!.pass, false);
});

test("sale data outside a single-listing market is information only", () => {
  const sold = { median: 300, count: 5 };
  const f = flip(evaluateFlip(input({ sold }), P)); // 7-day mean quantity 10
  assert.equal(f.relistBasis, "recent_48h");
  assert.equal(f.relistAt, 999);
  assert.equal(f.soldMedian30d, 300);
  assert.equal(f.soldCount30d, 5);
  assert.deepEqual(f.flags, []);
  const r = rejection(evaluateFlip(input({ sold, sells: null }), P));
  assert.equal(r.numbers.relist_cap, 1000);
  assert.equal(r.numbers.sold_median_30d, 300);
  assert.equal(r.numbers.sold_count_30d, 5);
  // Without sale data: null and 0.
  const none = flip(evaluateFlip(input(), P));
  assert.equal(none.soldMedian30d, null);
  assert.equal(none.soldCount30d, 0);
});

test("falling ignores the listings being bought", () => {
  // Ornate Circlet of the Boar (F§3): the one cheap listing (150) is the lower median of the 2 listed, so the last
  // 24 hours' median is 150, −85% against 1000 three days ago; the other listing (980) is near that median.
  const series = hourly(WEEK, (i) => (i >= WEEK - 24 ? 150 : 1000), (i) => (i >= WEEK - 24 ? 2 : 3));
  assert.ok(Math.abs(trendStats(series, ANCHOR).change3d! + 0.85) < 1e-9, "falling on the 24-hour median");
  const inp = input({ ladder: ladder([150, 1], [980, 1]), series, median7d: 1000 });
  const f = flip(evaluateFlip(inp, P));
  assert.ok(Math.abs(f.trend.change3d! - (980 / 1000 - 1)) < 1e-9, `change3d ${f.trend.change3d}`);
  assert.equal(f.trend.trendFromPreviousWindow, false);
  assert.equal(f.units, 1);
  assert.equal(f.relistAt, 979);
  for (const week of [true, false]) assert.equal(screenedOut(inp.ladder, series, ANCHOR, P, week), undefined, `week ${week}`);
});

test("falling ignores the listings being bought, Bonecaster's Crown of the Elder", () => {
  // F§3, Dec 9 (its F§7 row moved by Dec 10): the one cheap listing (20,000) was the last 24 hours' median, -86% on
  // 3 days and +55% on 5 days; the other listing sits near the median of 3 days ago.
  const then3d = 142_857; // 20,000 ÷ 0.14
  const then5d = 12_903; // 20,000 ÷ 1.55
  const series = hourly(WEEK, (i) => (i >= WEEK - 24 ? 20_000 : i >= WEEK - 120 ? then3d : then5d), (i) => (i >= WEEK - 24 ? 2 : 1));
  const raw = trendStats(series, ANCHOR);
  assert.ok(Math.abs(raw.change3d! - (20_000 / then3d - 1)) < 1e-9 && raw.change3d! < -0.85, `change3d ${raw.change3d}`);
  assert.ok(Math.abs(raw.change5d! - (20_000 / then5d - 1)) < 1e-9 && raw.change5d! > 0.54, `change5d ${raw.change5d}`);
  const inp = input({ ladder: ladder([20_000, 1], [140_000, 1]), series, median7d: then3d, median30d: 20_000, historyDays: 25 });
  // Cap 142,857 (the 48h median), cutoff 107,142.75: the 20,000 is left out and "now" is the 140,000 listing.
  const { result, checks } = checkFlip(inp, P);
  assert.notEqual(rejection(result).reason, "falling"); // it may fail another check: here the spike (7.1× the 30-day median)
  const falling = checks.find((c) => c.gate === "falling")!;
  assert.equal(falling.pass, true);
  assert.ok(Math.abs(falling.values.change_3d! - (140_000 / then3d - 1)) < 1e-9, `change_3d ${falling.values.change_3d}`);
  assert.ok(Math.abs(falling.values.change_5d! - (140_000 / then5d - 1)) < 1e-9, `change_5d ${falling.values.change_5d}`);
  for (const week of [true, false]) assert.equal(screenedOut(inp.ladder, series, ANCHOR, P, week), undefined, `week ${week}`);
});

test("trend_from_previous_window: flagged when every listing is under the cutoff", () => {
  // Cap 1000, cutoff 750: both units are left out, so "now" is the 24 hours before the last 24.
  const f = flip(evaluateFlip(input({ ladder: ladder([600, 2]) }), P));
  assert.deepEqual(f.flags, ["trend_from_previous_window"]);
  assert.equal(f.trend.trendFromPreviousWindow, true);
  assert.equal(f.trend.change1d, null);
  assert.equal(f.trend.change3d, 0);
  assert.equal(f.relistAt, 1000);
  // The cutoff is inclusive: a unit at 750 is left out too.
  assert.deepEqual(flip(evaluateFlip(input({ ladder: ladder([600, 1], [750, 1]) }), P)).flags, ["trend_from_previous_window"]);
  // A unit above it keeps the ladder's "now".
  const kept = flip(evaluateFlip(input({ ladder: ladder([600, 2], [990, 1]) }), P));
  assert.deepEqual(kept.flags, []);
  assert.ok(Math.abs(kept.trend.change1d! - (990 / 1000 - 1)) < 1e-9);
  // The falling check says where its "now" came from, only when it is the previous window.
  const falling = (l: LadderStep[]) => checkFlip(input({ ladder: l }), P).checks.find((c) => c.gate === "falling")!.values;
  assert.equal(falling(ladder([600, 2])).trend_from_previous_window, 1);
  assert.ok(!("trend_from_previous_window" in falling(ladder([600, 2], [990, 1]))));
});

test("rejection order: spike after supply_flooding and before no_sale_evidence and no_discount", () => {
  const spiky = { median30d: 500 }; // the cap 1000 is 2× the 30-day median
  const flooding = hourly(WEEK, () => 1000, (i) => (i >= WEEK - 24 ? 10 : 4));
  const falling = hourly(WEEK, (i) => (i >= WEEK - 24 ? 750 : 1000));
  const cases: [string, FlipInput, Rejection["reason"]][] = [
    ["short history and a spike", input({ ...spiky, historyDays: 3 }), "short_history"],
    ["falling and a spike", input({ ...spiky, series: falling, ladder: ladder([760, 1], [780, 4]) }), "falling"],
    ["flooding and a spike", input({ ...spiky, series: flooding }), "supply_flooding"],
    ["a spike in a single-listing market without sales", input({ ...spiky, series: flat(1000, 1) }), "spike"],
    ["a spike without a discount", input({ ...spiky, ladder: ladder([900, 1], [1000, 4]) }), "spike"],
    ["no sale evidence without a discount", input({ series: flat(1000, 1), ladder: ladder([900, 1], [1000, 4]) }), "no_sale_evidence"],
    ["no sale evidence without sales data", input({ series: flat(1000, 1), sells: null }), "no_sale_evidence"],
  ];
  for (const [name, inp, reason] of cases) assert.equal(rejection(evaluateFlip(inp, P)).reason, reason, name);
});

test("rankFlips orders by profit per day of waiting", () => {
  const base = flip(evaluateFlip(input(), P));
  const mk = (itemKey: string, profitTotal: number, daysToSell: number): Flip => ({ ...base, itemKey, profitTotal, daysToSell });
  const flips = [mk("a", 1000, 5), mk("b", 300, 0.5), mk("c", 600, 3), mk("d", 250, 0.2)];
  // per day of waiting: a 200, b 300 (days floored at 1), c 200, d 250
  assert.deepEqual(rankFlips(flips).map((f) => f.itemKey), ["b", "d", "a", "c"]);
  assert.deepEqual(flips.map((f) => f.itemKey), ["a", "b", "c", "d"], "input not mutated");
});

test("isCandidate compares the cheapest with the highest sample", () => {
  assert.equal(isCandidate(ladder([700, 1]), [800, 1000, 900], 0.25), true);
  assert.equal(isCandidate(ladder([750, 1]), [800, 1000, 900], 0.25), true);
  assert.equal(isCandidate(ladder([760, 1]), [800, 1000, 900], 0.25), false);
  assert.equal(isCandidate(ladder([700, 1]), [], 0.25), false);
  assert.equal(isCandidate([], [1000], 0.25), false);
});

const DAY = 24 * H;
/** The 7-day median the store's medianSince would give for this series: every point of the last 7 days. */
const weekMedian = (series: SeriesPoint[]) => {
  const xs = series.filter((p) => p.at >= ANCHOR - 7 * DAY).map((p) => p.median).sort((a, b) => a - b);
  const m = xs.length >> 1;
  return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2;
};

test("screenedOut: whenever it screens a key out, evaluateFlip rejects it with a discount at most the bound; real flips pass", () => {
  const shapes: Record<string, SeriesPoint[]> = {
    flat: flat(),
    falling: hourly(WEEK, (i) => (i < WEEK - 120 ? 1000 : Math.round(1000 - (400 * (i - (WEEK - 120))) / 120))),
    flooding: hourly(WEEK, () => 1000, (i) => (i >= WEEK - 24 ? 12 : 3)),
    rising: hourly(WEEK, (i) => (i < WEEK - 54 ? 500 : 1000)), // recent 48h median 1000, 7-day median 500
    thin: hourly(30, () => 1000),
    dip: hourly(WEEK, (i) => (i >= WEEK - 6 ? 700 : 1000)), // only the last 6 hours are low: the 48h median ignores them
    // The cheap listing being bought drags the last 24 hours' median down (the Ornate Circlet case).
    dragged: hourly(WEEK, (i) => (i >= WEEK - 24 ? 300 : 1000)),
    // Single-listing markets (7-day mean quantity at most 2), steady and falling.
    single: flat(1000, 1),
    singleFalling: hourly(WEEK, (i) => (i < WEEK - 120 ? 1000 : Math.round(1000 - (400 * (i - (WEEK - 120))) / 120)), () => 1),
  };
  const ladders: Record<string, (cheapest: number) => LadderStep[]> = {
    above: (c) => ladder([c, 1], [2000, 4]), // the rest well above
    target: (c) => ladder([c, 1], [980, 4]), // the cheap unit is the buy target, the rest near the old median
    low: (c) => ladder([c, 1], [620, 4]), // the rest is low too
    allCheap: (c) => ladder([c, 3]), // every unit at one price: entirely under the cutoff when it is cheap
  };
  const solds: (FlipInput["sold"])[] = [undefined, { median: null, count: 0 }, { median: 700, count: 3 }, { median: 1500, count: 2 }];
  let screened = 0;
  let checked = 0;
  for (const [shape, series] of Object.entries(shapes)) {
    for (const [ladderName, mk] of Object.entries(ladders)) {
      for (const cheapest of [300, 600, 740, 760, 900, 1200]) {
        for (const historyDays of [2, 7, 20]) {
          for (const week of [true, false]) {
            for (const minDiscount of [0.1, 0.25, 0.5]) {
              const p = { ...P, minDiscount };
              // week: the 7-day median is what the series holds (the condition screenedOut's caller guarantees).
              const median7d = week ? weekMedian(series) : 1100;
              const l = mk(cheapest);
              const bound = screenedOut(l, series, ANCHOR, p, week);
              for (const sold of solds) {
                const r = evaluateFlip(input({ ladder: l, series, median7d, historyDays, sold }), p);
                checked++;
                if (bound === undefined) continue;
                screened++;
                const what = `${shape} ${ladderName} cheapest ${cheapest} history ${historyDays} week ${week} min_discount ${minDiscount} sold ${JSON.stringify(sold)}`;
                const rej = rejection(r);
                assert.ok(rej.reason !== "no_sales_data" && rej.reason !== "low_profit" && rej.reason !== "too_slow" && rej.reason !== "over_budget", `${what}: ${rej.reason} needs the full evaluation`);
                assert.ok(rej.discount === null || rej.discount <= bound + 1e-12, `${what}: discount ${rej.discount} > bound ${bound}`);
              }
            }
          }
        }
      }
    }
  }
  assert.ok(screened > 500 && screened < checked, `screened ${screened} of ${checked}`);
  // Each kind of screen fires: falling, flooding, no discount vs the 48h median, and vs the 7-day median (week only).
  const sOut = (series: SeriesPoint[], l: LadderStep[] | number, week = true) =>
    screenedOut(typeof l === "number" ? ladder([l, 1], [2000, 4]) : l, series, ANCHOR, P, week);
  assert.notEqual(sOut(shapes.falling, ladder([300, 1], [620, 4])), undefined);
  assert.notEqual(sOut(shapes.flooding, 300), undefined);
  assert.notEqual(sOut(shapes.flat, 800), undefined);
  assert.notEqual(sOut(shapes.rising, 600), undefined);
  assert.equal(sOut(shapes.rising, 600, false), undefined, "without the week the 7-day median is unknown");
  // The cheap unit being bought does not make the key falling, for the screen either.
  assert.equal(sOut(shapes.falling, 300), undefined, "the rest of the ladder (2000) is not falling");
  assert.equal(sOut(shapes.dragged, ladder([300, 1], [980, 4])), undefined);
  // Every unit under the cutoff: the screen leaves falling to evaluateFlip, but still screens flooding.
  assert.equal(sOut(shapes.falling, ladder([300, 3])), undefined);
  assert.equal(rejection(evaluateFlip(input({ ladder: ladder([300, 3]), series: shapes.falling, median7d: weekMedian(shapes.falling) }), P)).reason, "falling");
  assert.notEqual(sOut(shapes.flooding, ladder([300, 3])), undefined);
  // Nothing at or below the cutoff: "now" is the whole ladder (980, not the dragged 300), so the key is not falling but
  // fails no_discount, in the screen and in evaluateFlip alike.
  assert.notEqual(sOut(shapes.dragged, ladder([900, 1], [980, 4])), undefined);
  const undiscounted = checkFlip(input({ ladder: ladder([900, 1], [980, 4]), series: shapes.dragged, median7d: weekMedian(shapes.dragged) }), P);
  assert.equal(rejection(undiscounted.result).reason, "no_discount");
  assert.ok(Math.abs(undiscounted.checks.find((c) => c.gate === "falling")!.values.change_3d! - (980 / 1000 - 1)) < 1e-9);
  // A real flip is never screened out.
  for (const week of [true, false]) {
    const inp = input({ median7d: week ? weekMedian(flat()) : 1100 });
    flip(evaluateFlip(inp, P));
    assert.equal(screenedOut(inp.ladder, inp.series, ANCHOR, P, week), undefined);
  }
});

test("topRejections: most discounted first, unknown discounts last, at most MAX_REJECTED", () => {
  const rej = (itemKey: string, discount: number | null): Rejection => ({ itemKey, reason: "falling", discount, numbers: {}, check: { gate: "falling", pass: false, values: {} } });
  const top = topRejections([rej("a", 0.3), rej("n", null), rej("b", 0.9), rej("c", -0.2), rej("d", 0.5)]);
  assert.deepEqual(top.map((r) => r.itemKey), ["b", "d", "a", "c", "n"]);
  const many = Array.from({ length: MAX_REJECTED + 20 }, (_, i) => rej(`k${i}`, i / 1000));
  const capped = topRejections([rej("n", null), ...many]);
  assert.equal(capped.length, MAX_REJECTED);
  assert.equal(capped[0].itemKey, `k${MAX_REJECTED + 19}`);
  assert.ok(capped.every((r) => r.discount !== null));
});

/** Reference for the competing-units rule: every prefix k of the unit list, scanned from scratch. */
function bruteForcePlans(runs: [number, number][], cap: number, band: number, adjusted: number) {
  const prices = runs.flatMap(([price, qty]) => Array<number>(qty).fill(price));
  const plans: { k: number; competing: number; relist: number; profit: number; days: number }[] = [];
  let cost = 0;
  for (let k = 1; k <= prices.length; k++) {
    cost += prices[k - 1];
    if (prices[k - 1] >= cap) break;
    const relist = Math.floor(k === prices.length ? cap : Math.min(cap, prices[k] - 1));
    const threshold = relist * (1 + band);
    let lo = 0, hi = prices.length; // first index priced above the threshold, by bisection
    while (lo < hi) { const mid = (lo + hi) >> 1; if (prices[mid] <= threshold) lo = mid + 1; else hi = mid; }
    const atOrBelow = lo;
    const competing = Math.max(0, atOrBelow - k);
    plans.push({ k, competing, relist, profit: Math.floor(k * relist * 0.95 - cost), days: (k + competing) / adjusted });
  }
  return plans;
}

test("competing units: units left in [relist_at, relist_at × (1 + competing_band)] after the plan", () => {
  const f = flip(evaluateFlip(input({ ladder: ladder([100, 2], [200, 3], [215, 4], [230, 5]), median7d: 1000 }), P));
  assert.equal(f.units, 2);
  assert.equal(f.relistAt, 199);
  assert.equal(f.competingUnits, 7); // 3 at 200 and 4 at 215 (≤ 218.9); the 230s are out of the band
  assert.equal(f.daysToSell, (2 + 7) / f.perDayAdjusted);
});

test("competing units: k + competing never falls as k grows", () => {
  let seed = 12345;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return 1 + (seed >> 8) % n; };
  const wide: FlipParams = { ...P, maxDaysToSell: 10 };
  for (let round = 0; round < 25; round++) {
    let price = 50;
    const runs: [number, number][] = Array.from({ length: 4 + rnd(8) }, () => [price += rnd(120), rnd(4)]);
    const cap = 1000;
    const plans = bruteForcePlans(runs, cap, wide.competingBand, 3);
    for (let i = 1; i < plans.length; i++) {
      assert.ok(plans[i].k + plans[i].competing >= plans[i - 1].k + plans[i - 1].competing, `round ${round}, k ${plans[i].k}`);
    }
    const ok = plans.filter((pl) => pl.days <= wide.maxDaysToSell && pl.profit >= 0);
    const best = ok.reduce<(typeof ok)[number] | undefined>((b, pl) => (!b || pl.profit > b.profit ? pl : b), undefined);
    const got = evaluateFlip(input({ ladder: ladder(...runs), median7d: cap, series: flat(cap) }), wide);
    if (!best) { assert.ok(isRejection(got), `round ${round}`); continue; }
    const f = flip(got);
    assert.equal(f.units, best.k, `round ${round}`);
    assert.equal(f.competingUnits, best.competing, `round ${round}`);
    assert.equal(f.relistAt, best.relist, `round ${round}`);
    assert.equal(f.daysToSell, best.days, `round ${round}`);
  }
});

test("too_slow: the 1-unit numbers include competing units", () => {
  // Craftsman's Writ shape: one cheap unit under a wall of 162 at 5000.
  const r = rejection(evaluateFlip(input({
    ladder: ladder([4000, 1], [5000, 162]), series: flat(6000), median7d: 6000, median30d: 6000, sells: { ...market, per_day: 50 },
  }), P));
  assert.equal(r.reason, "too_slow");
  assert.equal(r.numbers.competing_1, 162);
  assert.equal(r.numbers.days_1, 163 / 30);
});

test("competing units: Blackmaw Pouch, 658 bought with 117 competing", () => {
  // F§4, Dec 9 (its F§7 row moved by Dec 10): the plan bought 658 of about 980 listed at 0.5 days to sell; 117 units sat
  // within competing_band above the relist, so days to sell are (658 + 117) ÷ the same adjusted rate, about 0.6.
  const adjusted = 658 / 0.5; // 1316 a day
  const inp = input({
    // The relist is 1c under the 7,000s, which are at the cap (7,000), so not bought: the plan stops at 658.
    ladder: ladder([3000, 300], [3500, 358], [7000, 117], [9000, 205]),
    series: flat(7000, 980), median7d: 7000, median30d: 7000,
    sells: { ...market, per_day: adjusted / FLIP_DEFAULTS.salesAdjust },
  });
  const f = flip(evaluateFlip(inp, FLIP_DEFAULTS));
  assert.equal(f.units, 658);
  assert.equal(f.relistAt, 6999);
  assert.equal(f.competingUnits, 117); // the 9,000s are above 6,999 × 1.1
  assert.ok(Math.abs(f.perDayAdjusted - adjusted) < 1e-9);
  assert.ok(Math.abs(f.daysToSell - 775 / adjusted) < 1e-9, `days ${f.daysToSell}`);
  assert.ok(Math.abs(f.daysToSell - 0.6) < 0.05, `days ${f.daysToSell}`); // 0.59, up from 658 ÷ 1316 = 0.5
});

test("competing units on a commodity ladder of 50,000 units in one pass", () => {
  const runs: [number, number][] = Array.from({ length: 500 }, (_, i) => [1000 + 2 * i, 100]);
  const inp = input({
    ladder: ladder(...runs), series: flat(1_000_000), median7d: 1_000_000, median30d: 1_000_000,
    sells: { ...market, per_day: 1_000_000 },
  });
  const wide: FlipParams = { ...P, maxDaysToSell: 1000 };
  const t0 = performance.now();
  const f = flip(evaluateFlip(inp, wide));
  assert.ok(performance.now() - t0 < 1000, "O(n) scan");
  const plans = bruteForcePlans(runs, 1_000_000, wide.competingBand, 600_000);
  const best = plans.reduce((b, pl) => (pl.profit > b.profit ? pl : b));
  assert.equal(f.units, best.k);
  assert.equal(f.competingUnits, best.competing);
});

const GATES: RejectReason[] = [
  "short_history", "falling", "supply_flooding", "spike", "no_sale_evidence", "no_discount", "no_sales_data",
  "over_budget", "too_slow", "low_profit",
];
/** The value names of each gate's check (output names, limits included). */
const GATE_VALUES: Record<RejectReason, string[]> = {
  short_history: ["history_days", "min_history_days", "relist_cap"],
  falling: ["change_3d", "max_drop_3d", "change_5d", "max_drop_5d"],
  supply_flooding: ["supply_growth", "quantity_latest", "max_supply_growth"],
  spike: ["spike_ratio", "relist_cap", "median_30d", "max_spike_ratio"],
  no_sale_evidence: ["sold_count_30d", "min_sold_count", "avg_quantity_7d"],
  no_discount: ["cheapest", "relist_cap", "min_discount"],
  no_sales_data: ["per_day"],
  over_budget: ["cost", "budget"],
  too_slow: ["days_to_sell", "competing_units", "max_days_to_sell"],
  low_profit: ["profit", "min_profit"],
};
const checkOf = (checks: FlipCheck[], gate: RejectReason): FlipCheck => {
  const c = checks.find((x) => x.gate === gate);
  assert.ok(c, gate);
  return c;
};

/** Every rejection this file's other tests build, with the reason they expect, plus a grid of any outcome. */
const REJECTION_CASES = (): [string, FlipInput, FlipParams, RejectReason | "any"][] => {
  const fallingSeries = hourly(WEEK, (i) => (i >= WEEK - 24 ? 750 : 1000));
  const flooding = hourly(WEEK, () => 1000, (i) => (i >= WEEK - 24 ? 10 : 4));
  const steepFall = hourly(WEEK, (i) => (i < WEEK - 120 ? 1000 : Math.round(1000 - (400 * (i - (WEEK - 120))) / 120)));
  const rageclaw = { ladder: ladder([200000, 1]), series: flat(356800, 1), median7d: 356800, median30d: 356800, historyDays: 22 };
  const single = { ladder: ladder([500, 1]), series: flat(1000, 1), median7d: 1100, median30d: 600 };
  const spiky = { median30d: 500 };
  const cases: [string, FlipInput, FlipParams, RejectReason | "any"][] = [
    ["history", input({ historyDays: 3 }), P, "short_history"],
    ["no medians", input({ series: [], median7d: null }), P, "short_history"],
    ["falling", input({ ladder: ladder([760, 1], [780, 4]), series: fallingSeries }), P, "falling"],
    ["flood", input({ series: flooding }), P, "supply_flooding"],
    ["discount", input({ ladder: ladder([900, 1], [1000, 4]), median7d: 1000 }), P, "no_discount"],
    ["no sales", input({ sells: null }), P, "no_sales_data"],
    ["zero sales", input({ sells: { ...market, per_day: 0 } }), P, "no_sales_data"],
    ["budget", input(), { ...P, budget: 100 }, "over_budget"],
    ["slow", input({ sells: { ...market, per_day: 0.1 } }), P, "too_slow"],
    ["profit", input(), FLIP_DEFAULTS, "low_profit"],
    ["budget below every profitable prefix", input({ ladder: ladder([500, 3], [1000, 5]) }), { ...P, budget: 1000 }, "low_profit"],
    ["relists just above cost", input({ ladder: ladder([700, 1], [701, 1000]) }), { ...P, budget: 1000, maxDaysToSell: 1000 }, "low_profit"],
    ["only zero-quantity steps", input({ ladder: ladder([600, 0]) }), P, "low_profit"],
    ["spike at a lower ratio", input({ ladder: ladder([600, 1], [1500, 4]), series: flat(1500), median7d: 1500, median30d: 1000 }), { ...P, maxSpikeRatio: 1.4 }, "spike"],
    ["no baseline, no sales", input({ median30d: 200, historyDays: 13, sells: null }), P, "no_sales_data"],
    ["spike at spike_baseline_days", input({ median30d: 200, historyDays: 14 }), P, "spike"],
    ["spike_baseline_days lowered", input({ median30d: 200, historyDays: 13 }), { ...P, spikeBaselineDays: 13 }, "spike"],
    ["rageclaw, none sold", input({ ...rageclaw, sold: { median: null, count: 0 } }), P, "no_sale_evidence"],
    ["rageclaw, no sale data", input(rageclaw), P, "no_sale_evidence"],
    ["rageclaw, one sold", input({ ...rageclaw, sold: { median: 356800, count: 1 } }), P, "no_sale_evidence"],
    ["sold median above the cap", input({ ...single, sold: { median: 1100, count: 3 } }), P, "spike"],
    ["sold-adjusted cap", input({ ...single, ladder: ladder([700, 1]), median30d: 1000, sold: { median: 800, count: 2 } }), P, "falling"],
    ["sale data, no sales", input({ sold: { median: 300, count: 5 }, sells: null }), P, "no_sales_data"],
    ["short history and a spike", input({ ...spiky, historyDays: 3 }), P, "short_history"],
    ["falling and a spike", input({ ...spiky, series: fallingSeries, ladder: ladder([760, 1], [780, 4]) }), P, "falling"],
    ["flooding and a spike", input({ ...spiky, series: flooding }), P, "supply_flooding"],
    ["a spike in a single-listing market without sales", input({ ...spiky, series: flat(1000, 1) }), P, "spike"],
    ["a spike without a discount", input({ ...spiky, ladder: ladder([900, 1], [1000, 4]) }), P, "spike"],
    ["no sale evidence without a discount", input({ series: flat(1000, 1), ladder: ladder([900, 1], [1000, 4]) }), P, "no_sale_evidence"],
    ["no sale evidence without sales data", input({ series: flat(1000, 1), sells: null }), P, "no_sale_evidence"],
    ["every unit under the cutoff, falling", input({ ladder: ladder([300, 3]), series: steepFall, median7d: weekMedian(steepFall) }), P, "falling"],
    ["a wall of competing units", input({ ladder: ladder([4000, 1], [5000, 162]), series: flat(6000), median7d: 6000, median30d: 6000, sells: { ...market, per_day: 50 } }), P, "too_slow"],
    // Falling on the series, but no cap (nothing 6-54 hours back, no 7-day median): too little history comes first.
    ["falling without a cap", input({ series: hourly(WEEK, (i) => (i >= WEEK - 6 ? 500 : 1000)).filter((pt) => pt.at > ANCHOR - 6 * H || pt.at < ANCHOR - 54 * H), median7d: null }), P, "short_history"],
  ];
  // The screenedOut shapes and ladders, with and without sales, a slow market and the default minimum profit.
  const shapes = { falling: steepFall, flooding, flat: flat(), single: flat(1000, 1), dragged: hourly(WEEK, (i) => (i >= WEEK - 24 ? 300 : 1000)) };
  const params: [string, FlipParams][] = [["P", P], ["defaults", FLIP_DEFAULTS], ["budget", { ...P, budget: 700 }]];
  const sellsOf: Sells[] = [market, { ...market, per_day: 0.5 }];
  for (const [shape, series] of Object.entries(shapes)) {
    for (const cheapest of [300, 600, 740, 760, 900]) {
      for (const rest of [980, 2000]) {
        for (const historyDays of [2, 7, 20]) {
          for (const sells of [null, ...sellsOf]) {
            for (const [pn, pp] of params) {
              const inp = input({ ladder: ladder([cheapest, 1], [rest, 4]), series, historyDays, sells, sold: { median: 700, count: 2 } });
              cases.push([`${shape} cheapest ${cheapest} rest ${rest} history ${historyDays} per_day ${sells?.per_day} ${pn}`, inp, pp, "any"]);
            }
          }
        }
      }
    }
  }
  return cases;
};

test("checkFlip: the first failing check is the rejection reason", () => {
  let rejections = 0;
  const seen = new Set<RejectReason>();
  for (const [name, inp, params, reason] of REJECTION_CASES()) {
    const { result, checks } = checkFlip(inp, params);
    assert.deepEqual(result, evaluateFlip(inp, params), name);
    if (reason !== "any") assert.equal(rejection(result).reason, reason, name);
    if (!isRejection(result)) {
      assert.ok(checks.every((c) => c.pass), name);
      continue;
    }
    rejections++;
    seen.add(result.reason);
    const failing = checks.find((c) => !c.pass);
    assert.ok(failing, name);
    assert.equal(failing.gate, result.reason, name);
    assert.deepEqual(result.check, failing, name);
  }
  assert.ok(rejections > 1000, `rejections ${rejections}`);
  assert.deepEqual([...seen].sort(), [...GATES].sort());
});

test("checkFlip: a flip passes every check", () => {
  const sold = { median: 800, count: 2 };
  const flips: [string, FlipInput][] = [
    ["default", input()],
    ["no 30-day baseline", input({ median30d: 200, historyDays: 13 })],
    ["single-listing market at the sold median", input({ ladder: ladder([500, 1]), series: flat(1000, 1), median7d: 1100, median30d: 600, sold })],
    ["three units", input({ ladder: ladder([500, 1], [520, 1], [900, 1], [1000, 5]) })],
    ["no trend data", input({ series: [], median7d: 1000 })],
  ];
  for (const [name, inp] of flips) {
    const { result, checks } = checkFlip(inp, P);
    const f = flip(result);
    for (const c of checks) assert.ok(c.pass, `${name}: ${c.gate} ${JSON.stringify(c.values)}`);
    // The plan checks show the chosen plan.
    assert.equal(checkOf(checks, "over_budget").values.cost, f.totalCost, name);
    assert.equal(checkOf(checks, "too_slow").values.days_to_sell, f.daysToSell, name);
    assert.equal(checkOf(checks, "too_slow").values.competing_units, f.competingUnits, name);
    assert.equal(checkOf(checks, "low_profit").values.profit, f.profitTotal, name);
    assert.equal(checkOf(checks, "spike").values.spike_ratio, f.spikeRatio, name);
  }
});

test("checkFlip: every gate is listed once, in the rejection order", () => {
  const inputs: [FlipInput, FlipParams][] = [
    [input(), P],
    [input({ series: [], median7d: null }), P],
    [input({ sells: null }), P],
    [input(), FLIP_DEFAULTS],
  ];
  for (const [inp, params] of inputs) {
    const { checks } = checkFlip(inp, params);
    assert.deepEqual(checks.map((c) => c.gate), GATES);
    for (const c of checks) assert.deepEqual(Object.keys(c.values), GATE_VALUES[c.gate], c.gate);
  }
  // The limits are the parameters.
  const { checks } = checkFlip(input(), { ...P, budget: 5000 });
  assert.deepEqual(checkOf(checks, "short_history").values, { history_days: 20, min_history_days: 5, relist_cap: 1000 });
  assert.deepEqual(checkOf(checks, "falling").values, { change_3d: 0, max_drop_3d: 0.2, change_5d: 0, max_drop_5d: 0.2 });
  assert.deepEqual(checkOf(checks, "supply_flooding").values, { supply_growth: 1, quantity_latest: 10, max_supply_growth: 2 });
  assert.deepEqual(checkOf(checks, "spike").values, { spike_ratio: 1000 / 1200, relist_cap: 1000, median_30d: 1200, max_spike_ratio: 1.5 });
  assert.deepEqual(checkOf(checks, "no_sale_evidence").values, { sold_count_30d: 0, min_sold_count: 2, avg_quantity_7d: 10 });
  assert.deepEqual(checkOf(checks, "no_discount").values, { cheapest: 600, relist_cap: 1000, min_discount: 0.25 });
  assert.deepEqual(checkOf(checks, "no_sales_data").values, { per_day: 5 });
  assert.deepEqual(checkOf(checks, "over_budget").values, { cost: 600, budget: 5000 });
  assert.deepEqual(checkOf(checks, "too_slow").values, { days_to_sell: 5 / 3, competing_units: 4, max_days_to_sell: 3 });
  assert.deepEqual(checkOf(checks, "low_profit").values, { profit: Math.floor(999 * 0.95 - 600), min_profit: 0 });
  // No budget: no limit.
  assert.equal(checkOf(checkFlip(input(), P).checks, "over_budget").values.budget, null);
});

test("checkFlip: gates after a failure are still computed where they can be", () => {
  // Falling, with sales: the discount and the 1-unit plan are still known. This key's units are all above the cutoff 750,
  // so "now" is the ladder's median, 780.
  const falling = input({ ladder: ladder([760, 1], [780, 4]), series: hourly(WEEK, (i) => (i >= WEEK - 24 ? 750 : 1000)) });
  const { result, checks } = checkFlip(falling, P);
  assert.equal(rejection(result).reason, "falling");
  assert.deepEqual(checkOf(checks, "no_discount"), { gate: "no_discount", pass: false, values: { cheapest: 760, relist_cap: 1000, min_discount: 0.25 } });
  assert.equal(checkOf(checks, "no_sales_data").pass, true);
  // The plan gates read the best plan: all five units, relisted at the cap 1000.
  const slow = checkOf(checks, "too_slow");
  assert.deepEqual(slow.values, { days_to_sell: 5 / 3, competing_units: 0, max_days_to_sell: 3 });
  assert.equal(slow.pass, true);
  assert.equal(checkOf(checks, "over_budget").values.cost, 760 + 4 * 780);
  // Falling with every unit under the cutoff: it has a discount.
  const steepFall = hourly(WEEK, (i) => (i < WEEK - 120 ? 1000 : Math.round(1000 - (400 * (i - (WEEK - 120))) / 120)));
  const under = checkFlip(input({ ladder: ladder([300, 3]), series: steepFall, median7d: weekMedian(steepFall) }), P);
  const r = rejection(under.result);
  assert.equal(r.reason, "falling");
  assert.deepEqual(checkOf(under.checks, "no_discount"), { gate: "no_discount", pass: true, values: { cheapest: 300, relist_cap: r.numbers.relist_cap, min_discount: 0.25 } });
  assert.ok(checkOf(under.checks, "low_profit").values.profit! > 0);

  // No cap: the gates that need it are not computed (fail, null value); the others are.
  const noCap = checkFlip(input({ series: [], median7d: null }), P).checks;
  // Enough history days but no cap: relist_cap null explains the failure.
  assert.deepEqual(checkOf(noCap, "short_history"), { gate: "short_history", pass: false, values: { history_days: 20, min_history_days: 5, relist_cap: null } });
  for (const gate of ["spike", "no_discount", "over_budget", "too_slow", "low_profit"] as const) assert.equal(checkOf(noCap, gate).pass, false, gate);
  assert.equal(checkOf(noCap, "spike").values.spike_ratio, null);
  assert.equal(checkOf(noCap, "no_discount").values.relist_cap, null);
  assert.equal(checkOf(noCap, "too_slow").values.days_to_sell, null);
  assert.equal(checkOf(noCap, "no_sale_evidence").pass, true);
  assert.equal(checkOf(noCap, "no_sales_data").pass, true);

  // No sales: the plan is not computed.
  const noSales = checkFlip(input({ sells: null }), P).checks;
  assert.deepEqual(checkOf(noSales, "no_sales_data"), { gate: "no_sales_data", pass: false, values: { per_day: null } });
  assert.deepEqual(checkOf(noSales, "low_profit"), { gate: "low_profit", pass: false, values: { profit: null, min_profit: 0 } });

  // A 1-unit plan at a loss fails low_profit with its numbers.
  const loss = checkFlip(input({ ladder: ladder([700, 1], [701, 1000]) }), { ...P, budget: 1000, maxDaysToSell: 1000 }).checks;
  assert.equal(checkOf(loss, "over_budget").pass, true);
  assert.equal(checkOf(loss, "too_slow").pass, true);
  assert.deepEqual(checkOf(loss, "low_profit"), { gate: "low_profit", pass: false, values: { profit: Math.floor(700 * 0.95 - 700), min_profit: 0 } });
  // No plan qualifies though the 1-unit plan passes every plan gate (its unit is at the cap, so not buyable): low_profit
  // fails, today's fallback.
  const atCap = checkFlip(input({ ladder: ladder([1000, 1]) }), { ...P, minDiscount: 0, minProfit: -1000 });
  assert.equal(rejection(atCap.result).reason, "low_profit");
  assert.equal(checkOf(atCap.checks, "over_budget").pass, true);
  assert.equal(checkOf(atCap.checks, "too_slow").pass, true);
  assert.deepEqual(checkOf(atCap.checks, "low_profit"), { gate: "low_profit", pass: false, values: { profit: Math.floor(1000 * 0.95 - 1000), min_profit: -1000 } });
  // Nothing to buy (only zero-quantity steps): no plan; low_profit fails with no profit, the other plan gates pass.
  const none = checkFlip(input({ ladder: ladder([600, 0]) }), P);
  assert.equal(rejection(none.result).reason, "low_profit");
  assert.deepEqual(checkOf(none.checks, "over_budget"), { gate: "over_budget", pass: true, values: { cost: null, budget: null } });
  assert.deepEqual(checkOf(none.checks, "low_profit"), { gate: "low_profit", pass: false, values: { profit: null, min_profit: 0 } });
});
