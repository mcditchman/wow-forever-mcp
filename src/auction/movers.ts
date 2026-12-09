import type { SeriesPoint } from "./store.js";

export type MoverWindow = "8h" | "1d" | "3d" | "5d";
export const WINDOW_HOURS: Record<MoverWindow, number> = { "8h": 8, "1d": 24, "3d": 72, "5d": 120 };
/** A move at least this many typical moves is unusual. */
export const UNUSUAL_SCORE = 3;
/** Pairs W apart an item needs before its typical move is trusted. */
export const MIN_PAIRS = 24;
/** Smallest typical move used as a divisor, so a flat history does not divide by zero. */
export const TYPICAL_FLOOR = 0.01;

const H = 3_600_000;

export interface WindowMove {
  window: MoverWindow;
  then: number;
  now: number;
  /** now / then - 1 */
  change: number;
  /** |ln(now/then)| / max(typical, TYPICAL_FLOOR); null with fewer than MIN_PAIRS pairs. */
  unusual: number | null;
  /** Median |ln(b/a)| over observation pairs W apart; null with fewer than MIN_PAIRS pairs. */
  typical: number | null;
  avgQuantity: number;
  quantityThen: number;
  quantityNow: number;
  lowNow: number;
}

export interface Mover extends WindowMove {
  itemKey: string;
  itemId: number;
  /** Change over every other window that could be computed. */
  others: Partial<Record<MoverWindow, number>>;
}

export interface MoverOpts {
  windows: MoverWindow[];
  direction: "up" | "down" | "both";
  minChange: number;
  minQuantity: number;
  /** "Now": normally the house's last observation, so stale data still answers. */
  anchorMs: number;
  maxPrice?: number;
  unusualOnly?: boolean;
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** |ln(b/a)| for each observation a and the observation b nearest a.at + w (within an hour); `series` ascending. */
function pairMoves(series: SeriesPoint[], w: number): number[] {
  const out: number[] = [];
  let j = 0;
  for (const a of series) {
    const target = a.at + w;
    while (j < series.length && series[j].at < target - H) j++;
    let best: SeriesPoint | undefined;
    for (let k = j; k < series.length && series[k].at <= target + H; k++) {
      if (!best || Math.abs(series[k].at - target) < Math.abs(best.at - target)) best = series[k];
    }
    if (best && a.median > 0 && best.median > 0) out.push(Math.abs(Math.log(best.median / a.median)));
  }
  return out;
}

/** The move of one key's ascending series over `window`, ending at `anchorMs`; undefined when either end has no data. */
export function windowMove(series: SeriesPoint[], window: MoverWindow, anchorMs: number): WindowMove | undefined {
  const w = WINDOW_HOURS[window] * H;
  const nowSet = series.filter((p) => p.at > anchorMs - 3 * H && p.at <= anchorMs);
  const thenSet = series.filter((p) => Math.abs(p.at - (anchorMs - w)) <= 1.5 * H);
  if (nowSet.length === 0 || thenSet.length === 0) return undefined;
  const now = median(nowSet.map((p) => p.median));
  const then = median(thenSet.map((p) => p.median));
  if (now <= 0 || then <= 0) return undefined;
  const inWindow = series.filter((p) => p.at >= anchorMs - w && p.at <= anchorMs);
  const pairs = pairMoves(series, w);
  const typical = pairs.length >= MIN_PAIRS ? median(pairs) : null;
  return {
    window,
    then,
    now,
    change: now / then - 1,
    unusual: typical === null ? null : Math.abs(Math.log(now / then)) / Math.max(typical, TYPICAL_FLOOR),
    typical,
    avgQuantity: inWindow.reduce((a, p) => a + p.quantity, 0) / inWindow.length,
    quantityThen: median(thenSet.map((p) => p.quantity)),
    quantityNow: median(nowSet.map((p) => p.quantity)),
    lowNow: Math.min(...nowSet.map((p) => p.low)),
  };
}

/** Higher unusual first (null lowest), then larger |change|. */
const rank = (a: WindowMove, b: WindowMove) => (b.unusual ?? -1) - (a.unusual ?? -1) || Math.abs(b.change) - Math.abs(a.change);

/** Each key once, under its best passing window, ranked by how unusual the move is. */
export function findMovers(series: Map<string, SeriesPoint[]>, opts: MoverOpts): Mover[] {
  const out: Mover[] = [];
  for (const [itemKey, pts] of series) {
    const moves = opts.windows.map((w) => windowMove(pts, w, opts.anchorMs)).filter((m): m is WindowMove => m !== undefined);
    const passing = moves.filter(
      (m) =>
        m.avgQuantity >= opts.minQuantity &&
        (opts.direction === "up" ? m.change >= opts.minChange : opts.direction === "down" ? m.change <= -opts.minChange : Math.abs(m.change) >= opts.minChange) &&
        (opts.maxPrice === undefined || m.now <= opts.maxPrice) &&
        (!opts.unusualOnly || (m.unusual !== null && m.unusual >= UNUSUAL_SCORE)),
    );
    if (passing.length === 0) continue;
    const best = passing.sort(rank)[0];
    const others: Partial<Record<MoverWindow, number>> = {};
    for (const m of moves) if (m.window !== best.window) others[m.window] = m.change;
    out.push({ ...best, itemKey, itemId: parseInt(itemKey, 10), others });
  }
  return out.sort(rank);
}
