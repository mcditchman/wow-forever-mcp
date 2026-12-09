import { AH_CUT } from "./config.js";
import type { MedianStat } from "./store.js";
import type { LadderStep } from "./summarize.js";

/** The most ladder steps that may sit below a snipe's gap. */
export const SNIPE_MAX_STEPS = 3;

export interface Snipe {
  itemKey: string;
  itemId: number;
  /** Ascending, 1..SNIPE_MAX_STEPS steps below the gap. */
  cheapSteps: LadderStep[];
  /** The first price above the gap. */
  nextPrice: number;
  /** Where to relist: nextPrice, capped at the 7-day median when the item has enough history. */
  relistAt: number;
  /** 1 - dearest cheap price / relistAt (over the steps that still profit). */
  gap: number;
  /** Relisting at relistAt: relistAt after the AH cut minus the cheapest price. */
  profitEach: number;
  /** Profit over every cheap step; a step of unknown quantity counts one unit. */
  groupProfit: number;
  /** The 7-day median, when the item has enough history. */
  median7d?: number;
}

export interface SnipeOpts {
  threshold: number;
  /** Hours of history needed before the 7-day median is trusted (and the inflation guard applies). */
  minHours: number;
  medians: Map<string, MedianStat>;
  /** Cap on the cheapest price, copper. */
  maxPrice?: number;
  /** Minimum profit each at the cheapest step, copper. */
  minProfit?: number;
}

const EPS = 1e-9;

/**
 * Items whose cheapest 1..SNIPE_MAX_STEPS ladder steps sit at least `threshold` under the next price up. With enough
 * history the relist price is capped at the 7-day median (an overpriced next listing is not a resale price), and the gap
 * and profit are measured to that.
 */
export function findSnipes(ladders: Map<string, LadderStep[]>, opts: SnipeOpts): Snipe[] {
  const out: Snipe[] = [];
  const keep = 1 - AH_CUT;
  for (const [itemKey, ladder] of ladders) {
    const steps = ladder.filter((s) => s.price > 0);
    let gapAt = -1;
    for (let i = 0; i < Math.min(SNIPE_MAX_STEPS, steps.length - 1); i++) {
      if (steps[i + 1].price * (1 - opts.threshold) >= steps[i].price - EPS) {
        gapAt = i;
        break;
      }
    }
    if (gapAt < 0) continue;
    const cheapSteps = steps.slice(0, gapAt + 1);
    const nextPrice = steps[gapAt + 1].price;
    const cheapest = cheapSteps[0].price;
    const m = opts.medians.get(itemKey);
    const trusted = m !== undefined && m.hours >= opts.minHours && m.median > 0;
    const relistAt = trusted ? Math.min(nextPrice, m.median) : nextPrice;
    const gap = 1 - cheapSteps[gapAt].price / relistAt;
    if (gap < opts.threshold - EPS) continue;
    if (opts.maxPrice !== undefined && cheapest > opts.maxPrice) continue;
    // Below a 5% threshold a dearer cheap step can lose money after the cut: it is not part of the snipe.
    const profitable = cheapSteps.filter((s) => relistAt * keep - s.price > 0);
    if (profitable.length === 0) continue;
    const profitEach = relistAt * keep - cheapest;
    if (opts.minProfit !== undefined && profitEach < opts.minProfit) continue;
    const snipe: Snipe = {
      itemKey,
      itemId: parseInt(itemKey, 10),
      cheapSteps: profitable,
      nextPrice,
      relistAt,
      gap: 1 - profitable[profitable.length - 1].price / relistAt,
      profitEach,
      groupProfit: profitable.reduce((a, s) => a + (relistAt * keep - s.price) * (s.unknown ? 1 : s.quantity), 0),
    };
    if (trusted) snipe.median7d = m.median;
    out.push(snipe);
  }
  return out.sort((a, b) => b.groupProfit - a.groupProfit || b.gap - a.gap);
}
