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
  /** 1 - dearest cheap price / nextPrice. */
  gap: number;
  /** Relisting just under nextPrice: nextPrice after the AH cut minus the cheapest price. */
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
 * Items whose cheapest 1..SNIPE_MAX_STEPS ladder steps sit at least `threshold` under the next price up. An item
 * with enough history whose cheapest price is not below its 7-day median is left out: its next listing is overpriced.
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
    if (trusted && cheapest >= m.median) continue;
    if (opts.maxPrice !== undefined && cheapest > opts.maxPrice) continue;
    const profitEach = nextPrice * keep - cheapest;
    if (opts.minProfit !== undefined && profitEach < opts.minProfit) continue;
    const snipe: Snipe = {
      itemKey,
      itemId: parseInt(itemKey, 10),
      cheapSteps,
      nextPrice,
      gap: 1 - cheapSteps[gapAt].price / nextPrice,
      profitEach,
      groupProfit: cheapSteps.reduce((a, s) => a + (nextPrice * keep - s.price) * (s.unknown ? 1 : s.quantity), 0),
    };
    if (trusted) snipe.median7d = m.median;
    out.push(snipe);
  }
  return out.sort((a, b) => b.groupProfit - a.groupProfit || b.gap - a.gap);
}
