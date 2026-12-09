import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CANDIDATE_SAMPLE_HOURS, FLIP_DEFAULTS, MAX_REJECTED, evaluateFlip, isCandidate, rankFlips, screenedOut, topRejections,
  type Flip, type FlipInput, type FlipParams, type Rejection,
} from "./flips.js";
import type { LadderStep } from "./summarize.js";
import type { SeriesPoint } from "./store.js";
import type { Sells } from "./sales.js";

const H = 3_600_000;
const ANCHOR = Date.UTC(2026, 11, 9, 12);
/** `n` hourly points ending at ANCHOR; point i (oldest first) has median `med(i)` and quantity `qty(i)`. */
const hourly = (n: number, med: (i: number) => number, qty: (i: number) => number = () => 10): SeriesPoint[] =>
  Array.from({ length: n }, (_, i) => ({ at: ANCHOR - (n - 1 - i) * H, low: med(i) - 1, median: med(i), quantity: qty(i) }));
const WEEK = 7 * 24;
const flat = (price = 1000, qty = 10) => hourly(WEEK, () => price, () => qty);
const ladder = (...steps: [number, number][]): LadderStep[] => steps.map(([price, quantity]) => ({ price, quantity }));
const market: Sells = { source: "market", per_day: 5, share: 0.3, days: 8, note: "" };
/** Tests use copper amounts of a few hundred, so the 10g default minimum profit is lifted unless a test is about it. */
const P: FlipParams = { ...FLIP_DEFAULTS, minProfit: 0 };

const input = (over: Partial<FlipInput> = {}): FlipInput => ({
  itemKey: "2840",
  ladder: ladder([600, 1], [1000, 4]),
  series: flat(),
  median7d: 1100,
  median30d: 1200,
  historyDays: 7,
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
    maxSupplyGrowth: 2, minDiscount: 0.25, salesAdjust: 0.6,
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
  assert.equal(f.daysToSell, 1 / 3);
  assert.equal(f.roi, f.profitTotal / 600);
  assert.equal(f.perDay, 5);
  assert.equal(f.perDayAdjusted, 3);
  assert.equal(f.recent48h, 1000);
  assert.equal(f.median7d, 1100);
  assert.equal(f.median30d, 1200);
  assert.equal(f.historyDays, 7);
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
  assert.equal(f.daysToSell, 1);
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
  // every prefix within 3 days relists just above cost: rejected, not a loss-making flip
  const r = rejection(evaluateFlip(input({ ladder: ladder([700, 1], [701, 1000]) }), P));
  assert.equal(r.reason, "low_profit");
  assert.ok((r.numbers.profit_1 ?? 0) < 0);
});

test("rejections name the failing gate", () => {
  const cases: [string, FlipInput, FlipParams, Rejection["reason"]][] = [
    ["history", input({ historyDays: 3 }), P, "short_history"],
    ["no medians", input({ series: [], median7d: null }), P, "short_history"],
    ["falling", input({ series: hourly(WEEK, (i) => (i >= WEEK - 24 ? 750 : 1000)) }), P, "falling"],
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

  const falling = rejection(evaluateFlip(input({ series: hourly(WEEK, (i) => (i >= WEEK - 24 ? 750 : 1000)) }), P));
  assert.ok(falling.numbers.change_3d !== null && Math.abs(falling.numbers.change_3d! + 0.25) < 1e-9);
  assert.ok("change_5d" in falling.numbers && "supply_growth" in falling.numbers);

  const none = rejection(evaluateFlip(input({ series: [], median7d: null }), P));
  assert.equal(none.discount, null);
  assert.equal(none.numbers.relist_cap, null);

  const slow = rejection(evaluateFlip(input({ sells: { ...market, per_day: 0.1 } }), P));
  assert.equal(slow.numbers.per_day, 0.1);
  assert.equal(slow.numbers.cost_1, 600);
  assert.ok(Math.abs(slow.numbers.days_1! - 1 / 0.06) < 1e-9);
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
  assert.equal(yours.daysToSell, 0.5);
  const m = flip(evaluateFlip(input({ sells: { ...market, per_day: 2 } }), P));
  assert.ok(Math.abs(m.perDayAdjusted - 1.2) < 1e-9);
});

test("flags: single_listing_market and short_sales_window", () => {
  const single = flip(evaluateFlip(input({ series: flat(1000, 1) }), P));
  assert.deepEqual(single.flags, ["single_listing_market"]);
  const twoLeft = flip(evaluateFlip(input({ series: flat(1000, 2) }), P));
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
  };
  let screened = 0;
  let checked = 0;
  for (const [shape, series] of Object.entries(shapes)) {
    for (const cheapest of [300, 600, 740, 760, 900, 1200]) {
      for (const historyDays of [2, 7]) {
        for (const week of [true, false]) {
          for (const minDiscount of [0.1, 0.25, 0.5]) {
            const p = { ...P, minDiscount };
            // week: the 7-day median is what the series holds (the condition screenedOut's caller guarantees).
            const median7d = week ? weekMedian(series) : 1100;
            const inp = input({ ladder: ladder([cheapest, 1], [2000, 4]), series, median7d, historyDays });
            const bound = screenedOut(inp.ladder, series, ANCHOR, p, week);
            const r = evaluateFlip(inp, p);
            checked++;
            if (bound === undefined) continue;
            screened++;
            const what = `${shape} cheapest ${cheapest} history ${historyDays} week ${week} min_discount ${minDiscount}`;
            const rej = rejection(r);
            assert.ok(rej.reason !== "no_sales_data" && rej.reason !== "low_profit" && rej.reason !== "too_slow" && rej.reason !== "over_budget", `${what}: ${rej.reason} needs the full evaluation`);
            assert.ok(rej.discount === null || rej.discount <= bound + 1e-12, `${what}: discount ${rej.discount} > bound ${bound}`);
          }
        }
      }
    }
  }
  assert.ok(screened > 50 && screened < checked, `screened ${screened} of ${checked}`);
  // Each kind of screen fires: falling, flooding, no discount vs the 48h median, and vs the 7-day median (week only).
  const sOut = (series: SeriesPoint[], cheapest: number, week = true) => screenedOut(ladder([cheapest, 1], [2000, 4]), series, ANCHOR, P, week);
  assert.notEqual(sOut(shapes.falling, 300), undefined);
  assert.notEqual(sOut(shapes.flooding, 300), undefined);
  assert.notEqual(sOut(shapes.flat, 800), undefined);
  assert.notEqual(sOut(shapes.rising, 600), undefined);
  assert.equal(sOut(shapes.rising, 600, false), undefined, "without the week the 7-day median is unknown");
  // A real flip is never screened out.
  for (const week of [true, false]) {
    const inp = input({ median7d: week ? weekMedian(flat()) : 1100 });
    flip(evaluateFlip(inp, P));
    assert.equal(screenedOut(inp.ladder, inp.series, ANCHOR, P, week), undefined);
  }
});

test("topRejections: most discounted first, unknown discounts last, at most MAX_REJECTED", () => {
  const rej = (itemKey: string, discount: number | null): Rejection => ({ itemKey, reason: "falling", discount, numbers: {} });
  const top = topRejections([rej("a", 0.3), rej("n", null), rej("b", 0.9), rej("c", -0.2), rej("d", 0.5)]);
  assert.deepEqual(top.map((r) => r.itemKey), ["b", "d", "a", "c", "n"]);
  const many = Array.from({ length: MAX_REJECTED + 20 }, (_, i) => rej(`k${i}`, i / 1000));
  const capped = topRejections([rej("n", null), ...many]);
  assert.equal(capped.length, MAX_REJECTED);
  assert.equal(capped[0].itemKey, `k${MAX_REJECTED + 19}`);
  assert.ok(capped.every((r) => r.discount !== null));
});
