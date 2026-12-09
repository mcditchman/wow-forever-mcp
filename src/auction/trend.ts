import type { SeriesPoint } from "./store.js";

const H = 3_600_000;
const DAY = 24 * H;

export interface Trend {
  change1d: number | null;
  change3d: number | null;
  change5d: number | null;
  supplyNow: number | null;
  supply3dAgo: number | null;
  supplyGrowth: number | null;
  quantityLatest: number | null;
  avgQuantity7d: number | null;
}

export type Warning = "short_history" | "falling" | "supply_flooding";

export interface WarnThresholds {
  minHistoryDays: number;
  maxDrop3d: number;
  maxDrop5d: number;
  maxSupplyGrowth: number;
}

/** A flood needs at least this many listings now, so a 1 -> 3 jump on a rare item is not one. */
export const FLOOD_MIN_QUANTITY = 5;

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const mean = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);

/** Points in the 24 h window ending at `end`: end - 24h < at <= end. */
const window24 = (series: SeriesPoint[], end: number): SeriesPoint[] =>
  series.filter((p) => p.at > end - DAY && p.at <= end);

const ratio = (now: number | null, then: number | null): number | null =>
  now === null || then === null || then === 0 ? null : now / then;

export function trendStats(series: SeriesPoint[], anchorMs: number): Trend {
  const med = (daysAgo: number) => median(window24(series, anchorMs - daysAgo * DAY).map((p) => p.median));
  const qty = (daysAgo: number) => mean(window24(series, anchorMs - daysAgo * DAY).map((p) => p.quantity));
  const now = med(0);
  const change = (d: number) => {
    const then = med(d);
    return now === null || then === null || now <= 0 || then <= 0 ? null : now / then - 1;
  };
  const supplyNow = qty(0);
  const supply3dAgo = qty(3);
  const upToAnchor = series.filter((p) => p.at <= anchorMs);
  return {
    change1d: change(1),
    change3d: change(3),
    change5d: change(5),
    supplyNow,
    supply3dAgo,
    supplyGrowth: ratio(supplyNow, supply3dAgo),
    quantityLatest: upToAnchor.length ? upToAnchor[upToAnchor.length - 1].quantity : null,
    avgQuantity7d: mean(upToAnchor.filter((p) => p.at > anchorMs - 7 * DAY).map((p) => p.quantity)),
  };
}

/** Median of the point medians from 54 h to 6 h before the anchor: the price the item "usually" has, before any fresh dip. */
export function recentMedian(series: SeriesPoint[], anchorMs: number): number | null {
  return median(series.filter((p) => p.at >= anchorMs - 54 * H && p.at <= anchorMs - 6 * H).map((p) => p.median));
}

/**
 * The trend lacks the evidence its gates need: no 24-hour median 3 days ago (so no change_3d) or no quantity then (so no
 * supply_growth). warningFor passes such an item; callers flag it as no_trend_data rather than reject it.
 */
export const noTrendData = (t: Trend): boolean => t.change3d === null || t.supplyGrowth === null;

export function warningFor(t: Trend, historyDays: number, th: WarnThresholds): Warning | undefined {
  if (historyDays < th.minHistoryDays) return "short_history";
  if ((t.change3d !== null && t.change3d < -th.maxDrop3d) || (t.change5d !== null && t.change5d < -th.maxDrop5d)) return "falling";
  if (t.supplyGrowth !== null && t.supplyGrowth > th.maxSupplyGrowth && (t.quantityLatest ?? 0) >= FLOOD_MIN_QUANTITY)
    return "supply_flooding";
  return undefined;
}
