import type { SeriesPoint } from "./store.js";

export type MoverWindow = "8h" | "1d" | "3d" | "5d";
export const WINDOW_HOURS: Record<MoverWindow, number> = { "8h": 8, "1d": 24, "3d": 72, "5d": 120 };
/** A move at least this many typical moves is unusual. */
export const UNUSUAL_SCORE = 3;
/** Pairs W apart an item needs before its typical move is trusted. */
export const MIN_PAIRS = 24;
/** Smallest typical move used as a divisor, so a flat history does not divide by zero or make every small move unusual. */
export const TYPICAL_FLOOR = 0.05;
/**
 * The percentile of an item's past moves taken as its typical move. Not the median: most items keep the same median for
 * hours, so their median move is 0 even when they jump now and then.
 */
export const TYPICAL_PERCENTILE = 0.9;

const H = 3_600_000;

export interface WindowMove {
  window: MoverWindow;
  then: number;
  now: number;
  /** now / then - 1 */
  change: number;
  /** |ln(now/then)| / max(typical, TYPICAL_FLOOR); null with fewer than MIN_PAIRS pairs. */
  unusual: number | null;
  /** TYPICAL_PERCENTILE of |ln(b/a)| over observation pairs W apart; null with fewer than MIN_PAIRS pairs. */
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

/** Nearest-rank percentile `p` (0..1) of a non-empty list. */
function percentile(v: number[], p: number): number {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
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

/** The observations of the last 3 hours and of the 3 hours around anchor - w, with their medians; undefined when either is empty or not positive. */
function ends(series: SeriesPoint[], w: number, anchorMs: number) {
  const nowSet = series.filter((p) => p.at > anchorMs - 3 * H && p.at <= anchorMs);
  const thenSet = series.filter((p) => Math.abs(p.at - (anchorMs - w)) <= 1.5 * H);
  if (nowSet.length === 0 || thenSet.length === 0) return undefined;
  const now = median(nowSet.map((p) => p.median));
  const then = median(thenSet.map((p) => p.median));
  return now > 0 && then > 0 ? { nowSet, thenSet, now, then } : undefined;
}

const passesChange = (change: number, opts: Pick<MoverOpts, "direction" | "minChange">) =>
  opts.direction === "up" ? change >= opts.minChange : opts.direction === "down" ? change <= -opts.minChange : Math.abs(change) >= opts.minChange;

/**
 * The time spans [from, to) (ms) that hold every observation `ends` reads for these windows: the last 3 hours, then
 * 3 hours around each anchor - W. The upper ends have a second of slack for whole-second storage.
 */
export function moverRanges(windows: MoverWindow[], anchorMs: number): [number, number][] {
  return [
    [anchorMs - 3 * H, anchorMs + 1000],
    ...windows.map((w): [number, number] => {
      const at = anchorMs - WINDOW_HOURS[w] * H;
      return [at - 1.5 * H, at + 1.5 * H + 1000];
    }),
  ];
}

/**
 * Keys with a window whose change passes direction and min_change and with min_quantity listed at either end, from series
 * holding the moverRanges spans, so a caller can read full history for these keys only. Nearly a superset of findMovers'
 * keys: it misses only an item below min_quantity at both ends whose average over the window still reaches it.
 */
export function moverCandidates(series: Map<string, SeriesPoint[]>, opts: MoverOpts): string[] {
  const out: string[] = [];
  for (const [key, pts] of series) {
    if (!pts.some((p) => p.quantity >= opts.minQuantity)) continue;
    const ok = opts.windows.some((w) => {
      const e = ends(pts, WINDOW_HOURS[w] * H, opts.anchorMs);
      return e !== undefined && passesChange(e.now / e.then - 1, opts);
    });
    if (ok) out.push(key);
  }
  return out;
}

/** The move of one key's ascending series over `window`, ending at `anchorMs`; undefined when either end has no data. */
export function windowMove(series: SeriesPoint[], window: MoverWindow, anchorMs: number): WindowMove | undefined {
  const w = WINDOW_HOURS[window] * H;
  const e = ends(series, w, anchorMs);
  if (!e) return undefined;
  const { nowSet, thenSet, now, then } = e;
  const inWindow = series.filter((p) => p.at >= anchorMs - w && p.at <= anchorMs);
  const pairs = pairMoves(series, w);
  const typical = pairs.length >= MIN_PAIRS ? percentile(pairs, TYPICAL_PERCENTILE) : null;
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
        passesChange(m.change, opts) &&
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
