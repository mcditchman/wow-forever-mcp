import { AH_CUT } from "./config.js";
import type { Sells } from "./sales.js";
import type { SeriesPoint } from "./store.js";
import type { LadderStep } from "./summarize.js";
import { noTrendData, recentMedian, trendStats, warningFor, type Trend } from "./trend.js";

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
}

export type RejectReason =
  | "short_history" | "falling" | "supply_flooding" | "no_discount" | "no_sales_data"
  | "over_budget" | "too_slow" | "low_profit";

/** no_trend_data: no change_3d or supply_growth (nothing listed 3 days ago), so the falling and flooding gates had no evidence. */
export type FlipFlag = "unknown_quantity" | "single_listing_market" | "short_sales_window" | "no_trend_data";

export interface Flip {
  itemKey: string;
  units: number;
  steps: { price: number; qty: number }[];
  totalCost: number;
  relistAt: number;
  relistBasis: "recent_48h" | "median_7d";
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
  flags: FlipFlag[];
}

export interface Rejection {
  itemKey: string;
  reason: RejectReason;
  /** 1 − cheapest / relist cap; null when the cap is unknown. */
  discount: number | null;
  numbers: Record<string, number | null>;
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
  days: number;
  /** Some bought unit comes from an unknown-quantity step counted as 1. */
  guessed: boolean;
}

/** Prefix of k units costing `cost`, relisted 1c under the next unit (or at the cap when none is left). */
const planAt = (k: number, cost: number, next: number | undefined, cap: number, adjusted: number, guessed: boolean): Plan => {
  const relist = Math.floor(next === undefined ? cap : Math.min(cap, next - 1));
  return { k, cost, relist, profit: Math.floor(k * relist * (1 - AH_CUT) - cost), days: k / adjusted, guessed };
};

export function evaluateFlip(input: FlipInput, p: FlipParams): Flip | Rejection {
  const { itemKey, ladder, series, anchorMs, historyDays, sells } = input;
  const trend = trendStats(series, anchorMs);
  const recent48h = recentMedian(series, anchorMs);
  const caps = [recent48h, input.median7d].filter((x): x is number => x !== null);
  const cap = caps.length ? Math.min(...caps) : null;
  const relistBasis: Flip["relistBasis"] = recent48h !== null && (input.median7d === null || recent48h <= input.median7d)
    ? "recent_48h"
    : "median_7d";
  const cheapest = ladder.length ? ladder[0].price : null;
  const discount = cap !== null && cap > 0 && cheapest !== null ? 1 - cheapest / cap : null;
  const numbers: Record<string, number | null> = {
    cheapest,
    relist_cap: cap,
    change_3d: trend.change3d,
    change_5d: trend.change5d,
    supply_growth: trend.supplyGrowth,
    history_days: historyDays,
    per_day: sells?.per_day ?? null,
  };
  const reject = (reason: RejectReason, extra: Record<string, number | null> = {}): Rejection =>
    ({ itemKey, reason, discount, numbers: { ...numbers, ...extra } });

  const warning = warningFor(trend, historyDays, p);
  if (warning) return reject(warning);
  if (cap === null) return reject("short_history");
  if (cheapest === null || cheapest > cap * (1 - p.minDiscount)) return reject("no_discount");
  if (!sells || !(sells.per_day > 0)) return reject("no_sales_data");

  const adjusted = sells.source === "yours" ? sells.per_day : sells.per_day * p.salesAdjust;
  const qualifies = (pl: Plan) =>
    (p.budget === undefined || pl.cost <= p.budget) && pl.days <= p.maxDaysToSell && pl.profit >= p.minProfit;

  const expanded = expand(ladder, input.blizzardLadder);
  let first: Plan | undefined;
  let best: Plan | undefined;
  let k = 0;
  let cost = 0;
  let guessed = false;
  for (const u of unitsWithNext(expanded)) {
    k++;
    cost += u.price;
    guessed ||= u.guessed;
    const plan = planAt(k, cost, u.next, cap, adjusted, guessed);
    first ??= plan;
    // Cost and days only grow with k: once either limit is passed no longer prefix qualifies.
    if ((p.budget !== undefined && cost > p.budget) || plan.days > p.maxDaysToSell) break;
    if (u.price >= cap) break; // only units below the cap are buyable
    if (qualifies(plan) && (!best || plan.profit > best.profit)) best = plan; // ties keep fewer units
  }

  if (!best) {
    if (!first) return reject("low_profit"); // only zero-quantity steps: nothing to buy
    const f = first;
    const extra = { cost_1: f.cost, days_1: f.days, profit_1: f.profit };
    if (p.budget !== undefined && f.cost > p.budget) return reject("over_budget", extra);
    if (f.days > p.maxDaysToSell) return reject("too_slow", extra);
    return reject("low_profit", extra);
  }

  const steps: Flip["steps"] = [];
  let left = best.k;
  for (const run of expanded.runs) {
    if (left <= 0) break;
    const qty = Math.min(run.qty, left);
    steps.push({ price: run.price, qty });
    left -= qty;
  }
  const flags: FlipFlag[] = [];
  if (best.guessed) flags.push("unknown_quantity");
  if (trend.avgQuantity7d !== null && trend.avgQuantity7d <= SINGLE_LISTING_MAX_AVG) flags.push("single_listing_market");
  if (sells.days < SHORT_SALES_DAYS) flags.push("short_sales_window");
  if (noTrendData(trend)) flags.push("no_trend_data");

  return {
    itemKey,
    units: best.k,
    steps,
    totalCost: best.cost,
    relistAt: best.relist,
    relistBasis,
    profitTotal: best.profit,
    profitEach: Math.floor(best.profit / best.k),
    roi: best.profit / best.cost,
    daysToSell: best.days,
    perDay: sells.per_day,
    perDayAdjusted: adjusted,
    trend,
    recent48h,
    median7d: input.median7d,
    median30d: input.median30d,
    historyDays,
    flags,
  };
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Whether the series alone already decides that evaluateFlip rejects the key, whatever its 30-day stats: it is
 * falling or flooding (too little history can only change the reason to short_history), or its cheapest listing is not
 * `minDiscount` below the 48-hour median or, when `week` (the caller guarantees `series` holds every point of the
 * 7-day median evaluateFlip would get), the 7-day median of the series: evaluateFlip's cap is the lower of the two.
 * Returns an upper bound on the rejection's discount (Infinity when unknown), or undefined when the key needs
 * evaluateFlip. Mirrors evaluateFlip's gates, so a change there needs one here (flips.test.ts checks they agree).
 */
export function screenedOut(ladder: LadderStep[], series: SeriesPoint[], anchorMs: number, p: FlipParams, week: boolean): number | undefined {
  if (ladder.length === 0) return undefined;
  const recent = recentMedian(series, anchorMs);
  const week7d = week ? median(series.filter((pt) => pt.at >= anchorMs - 7 * 86_400_000 && pt.at <= anchorMs).map((pt) => pt.median)) : null;
  const caps = [recent, week7d].filter((c): c is number => c !== null);
  const cap = caps.length ? Math.min(...caps) : null;
  const cheapest = ladder[0].price;
  // evaluateFlip's cap is this cap (week) or at most it (the 48h median alone), so its discount is at most this.
  const bound = cap !== null && cap > 0 ? 1 - cheapest / cap : Infinity;
  const w = warningFor(trendStats(series, anchorMs), Number.POSITIVE_INFINITY, p);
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
