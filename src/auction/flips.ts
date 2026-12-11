import { AH_CUT } from "./config.js";
import type { Sells } from "./sales.js";
import type { SeriesPoint } from "./store.js";
import type { LadderStep } from "./summarize.js";
import { isFalling, isFlooding, isShortHistory, noTrendData, recentMedian, trendStats, warningFor, type Trend } from "./trend.js";

export interface FlipParams {
  budget?: number;
  minProfit: number;
  maxDaysToSell: number;
  minHistoryDays: number;
  maxDrop3d: number;
  maxDrop5d: number;
  maxSupplyGrowth: number;
  minDiscount: number;
  salesAdjust: number;
  /** Reject `spike` when the relist cap is above this multiple of the 30-day median. */
  maxSpikeRatio: number;
  /** History days the spike check needs; with fewer the flip is flagged no_30d_baseline. */
  spikeBaselineDays: number;
  /** Probably-sold auctions in 30 days a single-listing market needs. */
  minSoldCount: number;
  /** Competing units are those priced in [relist_at, relist_at × (1 + band)]. */
  competingBand: number;
}

export const FLIP_DEFAULTS: FlipParams = {
  budget: undefined,
  minProfit: 100000,
  maxDaysToSell: 3,
  minHistoryDays: 5,
  maxDrop3d: 0.2,
  maxDrop5d: 0.2,
  maxSupplyGrowth: 2,
  minDiscount: 0.25,
  salesAdjust: 0.6,
  maxSpikeRatio: 1.5,
  spikeBaselineDays: 14,
  minSoldCount: 2,
  competingBand: 0.1,
};

export const MAX_REJECTED = 100;

/** Hours before the anchor whose baseline medians bound the relist price in the cheap candidate pass. */
export const CANDIDATE_SAMPLE_HOURS = [6, 18, 30, 42, 54];

export interface FlipInput {
  itemKey: string;
  /** Current ladder, ascending by price (may start with an unknown-quantity capture step). */
  ladder: LadderStep[];
  /** Newest Blizzard ladder, for the real quantity behind an unknown-quantity step. */
  blizzardLadder?: LadderStep[];
  series: SeriesPoint[];
  median7d: number | null;
  median30d: number | null;
  historyDays: number;
  sells: Sells | null;
  anchorMs: number;
  /** Probably-sold auctions over the last 30 days: their median unit price and count. Absent: no sale data (count 0). */
  sold?: { median: number | null; count: number };
}

export type RejectReason =
  | "short_history" | "falling" | "supply_flooding" | "spike" | "no_sale_evidence" | "no_discount" | "no_sales_data"
  | "over_budget" | "too_slow" | "low_profit";

/**
 * no_trend_data: no change_3d or supply_growth (nothing listed 3 days ago), so the falling and flooding gates had no
 * evidence. no_30d_baseline: too few history days (or no 30-day median) for the spike check, so it was skipped.
 * trend_from_previous_window: every listed unit is at or below the trend cutoff (the buy target), so the trend's "now"
 * is the previous 24 hours and change_1d is unknown.
 */
export type FlipFlag =
  | "unknown_quantity" | "single_listing_market" | "short_sales_window" | "no_trend_data" | "no_30d_baseline"
  | "trend_from_previous_window";

export interface Flip {
  itemKey: string;
  units: number;
  steps: { price: number; qty: number }[];
  totalCost: number;
  relistAt: number;
  relistBasis: "recent_48h" | "median_7d" | "sold_30d";
  profitTotal: number;
  profitEach: number;
  roi: number;
  daysToSell: number;
  perDay: number;
  perDayAdjusted: number;
  trend: Trend;
  recent48h: number | null;
  median7d: number | null;
  median30d: number | null;
  historyDays: number;
  /** relist cap ÷ 30-day median; null when the spike check was skipped (no_30d_baseline). */
  spikeRatio: number | null;
  /** Units left on the ladder after the plan priced in [relistAt, relistAt × (1 + competingBand)]; they sell before ours do. */
  competingUnits: number;
  /** Median unit price and count of the probably-sold auctions over 30 days (information only outside single-listing markets). */
  soldMedian30d: number | null;
  soldCount30d: number;
  flags: FlipFlag[];
}

/**
 * One gate of evaluateFlip, in the rejection order, with the values it read (output names, its limits included). A gate
 * that cannot be computed (no cap, no sales, so no plan) fails with null values for what it lacks.
 */
export interface FlipCheck {
  gate: RejectReason;
  pass: boolean;
  values: Record<string, number | null>;
}

export interface Rejection {
  itemKey: string;
  reason: RejectReason;
  /** 1 − cheapest / relist cap; null when the cap is unknown. */
  discount: number | null;
  numbers: Record<string, number | null>;
  /** The first failing check: the one `reason` names. */
  check: FlipCheck;
}

/** A 7-day average of at most this many listings means the market is one or two sellers. */
const SINGLE_LISTING_MAX_AVG = 2;
/** Sales rates measured over fewer days than this are shaky. */
const SHORT_SALES_DAYS = 3;

interface ExpandedLadder {
  /** Ascending runs of equal-priced units, kept as runs so a big commodity ladder is not materialised. */
  runs: { price: number; qty: number; guessed: boolean }[];
}

/** Real quantity per step: an unknown step takes the Blizzard quantity at the same price, else 1 (guessed). */
function expand(ladder: LadderStep[], blizzard: LadderStep[] | undefined): ExpandedLadder {
  const runs = ladder.map((s) => {
    if (!s.unknown) return { price: s.price, qty: s.quantity, guessed: false };
    const b = blizzard?.find((x) => x.price === s.price && !x.unknown);
    return b ? { price: s.price, qty: b.quantity, guessed: false } : { price: s.price, qty: 1, guessed: true };
  });
  return { runs: runs.filter((r) => r.qty > 0) };
}

/** Unit prices in order, each with the price of the unit after it (undefined for the last). */
function* unitsWithNext(l: ExpandedLadder): Generator<{ price: number; next: number | undefined; guessed: boolean }> {
  for (let r = 0; r < l.runs.length; r++) {
    const run = l.runs[r];
    for (let j = 1; j <= run.qty; j++) {
      const next = j < run.qty ? run.price : l.runs[r + 1]?.price;
      yield { price: run.price, next, guessed: run.guessed };
    }
  }
}

interface Plan {
  k: number;
  cost: number;
  relist: number;
  profit: number;
  /** Days to sell the k units and the competing ones ahead of them in the band. */
  days: number;
  /** Units left on the ladder priced in [relist, relist × (1 + band)]. */
  competing: number;
  /** Some bought unit comes from an unknown-quantity step counted as 1. */
  guessed: boolean;
}

/** The relist price of a prefix: 1c under the next unit (or the cap when none is left), never above the cap. */
const relistFor = (next: number | undefined, cap: number): number => Math.floor(next === undefined ? cap : Math.min(cap, next - 1));

/** Prefix of k units costing `cost` relisted at `relist`, with `competing` units left in the band ahead of the sale. */
const planAt = (k: number, cost: number, relist: number, competing: number, adjusted: number, guessed: boolean): Plan => ({
  k, cost, relist, competing, profit: Math.floor(k * relist * (1 - AH_CUT) - cost), days: (k + competing) / adjusted, guessed,
});

/** Mean quantity listed over the 7 days up to the anchor: trendStats' avgQuantity7d, which its exclusion leaves alone. */
function avgQuantity7d(series: SeriesPoint[], anchorMs: number): number | null {
  const xs = series.filter((pt) => pt.at <= anchorMs && pt.at > anchorMs - 7 * 86_400_000);
  return xs.length ? xs.reduce((a, pt) => a + pt.quantity, 0) / xs.length : null;
}

/** The gates that read the buy plan; a rejection by one of them carries the 1-unit plan's numbers. */
const PLAN_GATES = new Set<RejectReason>(["over_budget", "too_slow", "low_profit"]);

export function evaluateFlip(input: FlipInput, p: FlipParams): Flip | Rejection {
  return checkFlip(input, p).result;
}

/**
 * The result of evaluateFlip and every check it makes, from one pass: the result is the first failing check's rejection,
 * else the flip. Each check is computed whatever an earlier one found, where its inputs allow.
 */
export function checkFlip(input: FlipInput, p: FlipParams): { result: Flip | Rejection; checks: FlipCheck[] } {
  const { itemKey, ladder, series, anchorMs, historyDays, sells } = input;
  const soldMedian = input.sold?.median ?? null;
  const soldCount = input.sold?.count ?? 0;
  const recent48h = recentMedian(series, anchorMs);
  const caps = [recent48h, input.median7d].filter((x): x is number => x !== null);
  let cap = caps.length ? Math.min(...caps) : null;
  let relistBasis: Flip["relistBasis"] = recent48h !== null && (input.median7d === null || recent48h <= input.median7d)
    ? "recent_48h"
    : "median_7d";
  // A single-listing market is relisted no higher than what its probably-sold auctions fetched.
  const avgQty = avgQuantity7d(series, anchorMs);
  const singleListing = avgQty !== null && avgQty <= SINGLE_LISTING_MAX_AVG;
  if (singleListing && soldCount >= p.minSoldCount && soldMedian !== null && cap !== null && soldMedian < cap) {
    cap = soldMedian;
    relistBasis = "sold_30d";
  }
  // The discount line: the no_discount gate buys at or below it, so the trend leaves those units out of "now".
  const cutoff = cap !== null ? cap * (1 - p.minDiscount) : null;
  const trend = trendStats(series, anchorMs, cutoff !== null ? { ladder, cutoff } : undefined);
  const spikeRatio = cap !== null && historyDays >= p.spikeBaselineDays && input.median30d !== null && input.median30d > 0
    ? cap / input.median30d
    : null;
  const cheapest = ladder.length ? ladder[0].price : null;
  const discount = cap !== null && cap > 0 && cheapest !== null ? 1 - cheapest / cap : null;
  const adjusted = sells && sells.per_day > 0 ? (sells.source === "yours" ? sells.per_day : sells.per_day * p.salesAdjust) : null;

  // The buy plan, wherever there is a cap and a sales rate to plan with.
  let planned = false;
  let expanded: ExpandedLadder = { runs: [] };
  let first: Plan | undefined;
  let best: Plan | undefined;
  if (cap !== null && adjusted !== null) {
    planned = true;
    expanded = expand(ladder, input.blizzardLadder);
    const qualifies = (pl: Plan) =>
      (p.budget === undefined || pl.cost <= p.budget) && pl.days <= p.maxDaysToSell && pl.profit >= p.minProfit;
    let k = 0;
    let cost = 0;
    let guessed = false;
    // The relist only rises with k, so the band's upper edge does too: one forward pointer over the runs counts the units
    // priced at or below it.
    let edge = 0;
    let atOrBelowEdge = 0;
    for (const u of unitsWithNext(expanded)) {
      k++;
      cost += u.price;
      guessed ||= u.guessed;
      const relist = relistFor(u.next, cap);
      const bandTop = relist * (1 + p.competingBand);
      while (edge < expanded.runs.length && expanded.runs[edge].price <= bandTop) atOrBelowEdge += expanded.runs[edge++].qty;
      const plan = planAt(k, cost, relist, Math.max(0, atOrBelowEdge - k), adjusted, guessed);
      first ??= plan;
      // Cost and days only grow with k: once either limit is passed no longer prefix qualifies.
      if ((p.budget !== undefined && cost > p.budget) || plan.days > p.maxDaysToSell) break;
      if (u.price >= cap) break; // only units below the cap are buyable
      if (qualifies(plan) && (!best || plan.profit > best.profit)) best = plan; // ties keep fewer units
    }
  }
  // The plan gates read the best plan, else the 1-unit plan; without a cap or sales there is no plan to read.
  const shown = best ?? first;

  const checks: FlipCheck[] = [
    {
      gate: "short_history",
      // Also fails with no relist cap (nothing 6-54 hours back and no 7-day median): relist_cap null says so.
      pass: !isShortHistory(historyDays, p) && cap !== null,
      values: { history_days: historyDays, min_history_days: p.minHistoryDays, relist_cap: cap },
    },
    {
      gate: "falling",
      pass: !isFalling(trend, p),
      values: {
        change_3d: trend.change3d,
        max_drop_3d: p.maxDrop3d,
        change_5d: trend.change5d,
        max_drop_5d: p.maxDrop5d,
        // Values are numbers: 1 marks a "now" taken from the previous 24 hours (every listing is at or below the cutoff).
        ...(trend.trendFromPreviousWindow ? { trend_from_previous_window: 1 } : {}),
      },
    },
    {
      gate: "supply_flooding",
      pass: !isFlooding(trend, p),
      values: { supply_growth: trend.supplyGrowth, quantity_latest: trend.quantityLatest, max_supply_growth: p.maxSupplyGrowth },
    },
    {
      // A spike (a positive finding) before no sale evidence (an absence). Without a 30-day baseline it is not judged.
      gate: "spike",
      pass: cap !== null && (spikeRatio === null || spikeRatio <= p.maxSpikeRatio),
      values: { spike_ratio: spikeRatio, relist_cap: cap, median_30d: input.median30d, max_spike_ratio: p.maxSpikeRatio },
    },
    {
      gate: "no_sale_evidence",
      pass: !(singleListing && soldCount < p.minSoldCount),
      values: { sold_count_30d: soldCount, min_sold_count: p.minSoldCount, avg_quantity_7d: avgQty },
    },
    {
      gate: "no_discount",
      pass: cutoff !== null && cheapest !== null && cheapest <= cutoff,
      values: { cheapest, relist_cap: cap, min_discount: p.minDiscount },
    },
    { gate: "no_sales_data", pass: adjusted !== null, values: { per_day: sells?.per_day ?? null } },
    // With nothing to buy (only zero-quantity steps) no plan is over budget or slow; low_profit rejects it.
    {
      gate: "over_budget",
      pass: planned && (shown === undefined || p.budget === undefined || shown.cost <= p.budget),
      values: { cost: shown?.cost ?? null, budget: p.budget ?? null },
    },
    {
      gate: "too_slow",
      pass: planned && (shown === undefined || shown.days <= p.maxDaysToSell),
      values: { days_to_sell: shown?.days ?? null, competing_units: shown?.competing ?? null, max_days_to_sell: p.maxDaysToSell },
    },
    // Only a qualifying plan passes: when none does though the 1-unit plan passes the two gates above, it is low_profit.
    { gate: "low_profit", pass: best !== undefined, values: { profit: shown?.profit ?? null, min_profit: p.minProfit } },
  ];

  const failing = checks.find((c) => !c.pass);
  if (failing) {
    const numbers: Record<string, number | null> = {
      cheapest,
      relist_cap: cap,
      change_3d: trend.change3d,
      change_5d: trend.change5d,
      supply_growth: trend.supplyGrowth,
      history_days: historyDays,
      per_day: sells?.per_day ?? null,
      spike_ratio: spikeRatio,
      sold_median_30d: soldMedian,
      sold_count_30d: soldCount,
    };
    // A plan rejection carries the 1-unit plan.
    if (first && PLAN_GATES.has(failing.gate)) {
      Object.assign(numbers, { cost_1: first.cost, days_1: first.days, profit_1: first.profit, competing_1: first.competing });
    }
    return { result: { itemKey, reason: failing.gate, discount, numbers, check: failing }, checks };
  }
  // Every check passed: low_profit only does with a best plan, no_sales_data only with sales.
  const plan = best!;
  const s = sells!;

  const steps: Flip["steps"] = [];
  let left = plan.k;
  for (const run of expanded.runs) {
    if (left <= 0) break;
    const qty = Math.min(run.qty, left);
    steps.push({ price: run.price, qty });
    left -= qty;
  }
  const flags: FlipFlag[] = [];
  if (plan.guessed) flags.push("unknown_quantity");
  if (singleListing) flags.push("single_listing_market");
  if (s.days < SHORT_SALES_DAYS) flags.push("short_sales_window");
  if (noTrendData(trend)) flags.push("no_trend_data");
  if (spikeRatio === null) flags.push("no_30d_baseline");
  if (trend.trendFromPreviousWindow) flags.push("trend_from_previous_window");

  const flip: Flip = {
    itemKey,
    units: plan.k,
    steps,
    totalCost: plan.cost,
    relistAt: plan.relist,
    relistBasis,
    profitTotal: plan.profit,
    profitEach: Math.floor(plan.profit / plan.k),
    roi: plan.profit / plan.cost,
    daysToSell: plan.days,
    perDay: s.per_day,
    perDayAdjusted: adjusted!,
    trend,
    recent48h,
    median7d: input.median7d,
    median30d: input.median30d,
    historyDays,
    competingUnits: plan.competing,
    spikeRatio,
    soldMedian30d: soldMedian,
    soldCount30d: soldCount,
    flags,
  };
  return { result: flip, checks };
}


const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Whether the series alone already decides that evaluateFlip rejects the key, whatever its 30-day stats and sale data:
 * it is falling or flooding (too little history, a spike or no sale evidence can only change the reason), or its
 * cheapest listing is not `minDiscount` below the 48-hour median or, when `week` (the caller guarantees `series` holds
 * every point of the 7-day median evaluateFlip would get), the 7-day median of the series: evaluateFlip's cap is the
 * lower of the two, lowered further by a sold median. Returns an upper bound on the rejection's discount (Infinity when
 * unknown), or undefined when the key needs evaluateFlip. Mirrors evaluateFlip's gates, so a change there needs one here
 * (flips.test.ts checks they agree).
 *
 * The trend leaves out units at or below this cap × (1 − minDiscount), as evaluateFlip's does with its own cap, and its
 * "now" is the ladder median of the units above the cutoff even when none is left out (trendStats). This cap is never
 * below evaluateFlip's (it lacks only the sold median, which can only lower the cap), so neither is its cutoff. When
 * nothing is left out here, nothing is there either, and both reject the key as no_discount at the latest (the test
 * below here). Otherwise, with a lower cutoff evaluateFlip keeps every unit kept here plus perhaps some cheaper ones, so
 * its ladder "now" is at or below the one here and so are its price changes: a key falling here with units left above
 * the cutoff falls there too. When no unit is left above the cutoff here (or the cap is unknown, so the cutoff is),
 * "now" falls back to the previous window (or the stored 24 h median), which evaluateFlip's may not, so falling is not
 * screened then. Supply figures do not depend on the cutoff, so flooding always is.
 */
export function screenedOut(ladder: LadderStep[], series: SeriesPoint[], anchorMs: number, p: FlipParams, week: boolean): number | undefined {
  if (ladder.length === 0) return undefined;
  const recent = recentMedian(series, anchorMs);
  const week7d = week ? median(series.filter((pt) => pt.at >= anchorMs - 7 * 86_400_000 && pt.at <= anchorMs).map((pt) => pt.median)) : null;
  const caps = [recent, week7d].filter((c): c is number => c !== null);
  const cap = caps.length ? Math.min(...caps) : null;
  const cheapest = ladder[0].price;
  // evaluateFlip's cap is this cap (week) or at most it (the 48h median alone, the sold median), so its discount is at most this.
  const bound = cap !== null && cap > 0 ? 1 - cheapest / cap : Infinity;
  const t = trendStats(series, anchorMs, cap !== null ? { ladder, cutoff: cap * (1 - p.minDiscount) } : undefined);
  const fallingKnown = cap !== null && !t.trendFromPreviousWindow;
  // Without a trustworthy "now", ask warningFor about flooding alone (no drop is large enough to count as falling).
  const w = warningFor(t, Number.POSITIVE_INFINITY, fallingKnown ? p : { ...p, maxDrop3d: Infinity, maxDrop5d: Infinity });
  if (w === "falling" || w === "supply_flooding") return bound;
  if (cap !== null && cheapest > cap * (1 - p.minDiscount)) return bound;
  return undefined;
}

/** The rejections to show: most discounted first, an unknown discount last, at most `max`. */
export function topRejections(rs: Rejection[], max = MAX_REJECTED): Rejection[] {
  return [...rs].sort((a, b) => (b.discount ?? -Infinity) - (a.discount ?? -Infinity)).slice(0, max);
}

const perDayOfWaiting = (f: Flip) => f.profitTotal / Math.max(f.daysToSell, 1);

/** Best first: profit per day of waiting (a sale within a day counts as a day), then total profit. */
export function rankFlips(flips: Flip[]): Flip[] {
  return [...flips].sort((a, b) => perDayOfWaiting(b) - perDayOfWaiting(a) || b.profitTotal - a.profitTotal);
}

/** Cheap pre-filter: the cheapest listing is at least `minDiscount` below the highest sampled baseline median. */
export function isCandidate(ladder: LadderStep[], sampleMedians: number[], minDiscount: number): boolean {
  if (ladder.length === 0 || sampleMedians.length === 0) return false;
  return ladder[0].price <= Math.max(...sampleMedians) * (1 - minDiscount);
}
