import { AH_CUT } from "./config.js";
import type { LadderStep } from "./summarize.js";

export interface Deal {
  itemKey: string;
  itemId: number;
  price: number;
  quantityAtPrice: number;
  /** The best step comes from a cheapest-price capture: its real quantity is unknown (quantityAtPrice is a placeholder 1). */
  quantityUnknown: boolean;
  /** Units listed across the whole item, when the best step's quantity is unknown and the count is known. */
  listedInAll?: number;
  /** Further ladder steps (dearer than `price`) that also qualify. */
  deeperSteps: number;
  median7d: number;
  discount: number;
  flip?: { resale: number; profitEach: number; supplyBelowResale: number; stability?: number };
}

export interface DealOpts {
  threshold: number;
  /** Hours of price history an item needs: the snapshots it was listed in since the medians' start (one per hourly snapshot, 24 per daily rollup). */
  minHours: number;
  /** Per-unit price cap in copper. */
  maxPrice?: number;
  flip?: boolean;
  /** Coefficient of variation of 7-day hourly medians, per item key. */
  stability?: Map<string, number>;
  /** Total units listed per item key (from the cheapest-price capture), shown when the best step's quantity is unknown. */
  listedInAll?: Map<string, number>;
}

/** Ladder steps priced at or below median x (1 - threshold); each item yields its cheapest such step. */
export function findDeals(
  latestLadders: Map<string, LadderStep[]>,
  medians: Map<string, { median: number; hours: number }>,
  opts: DealOpts,
): Deal[] {
  const deals: Deal[] = [];
  for (const [itemKey, steps] of latestLadders) {
    const m = medians.get(itemKey);
    if (!m || m.hours < opts.minHours || m.median <= 0) continue;
    const limit = m.median * (1 - opts.threshold);
    const qualifying = steps
      .filter((s) => s.price > 0 && s.price <= limit)
      .filter((s) => opts.maxPrice === undefined || s.price <= opts.maxPrice)
      .filter((s) => !opts.flip || m.median * (1 - AH_CUT) - s.price > 0)
      .sort((a, b) => a.price - b.price);
    if (qualifying.length === 0) continue;
    const best = qualifying[0];
    const deal: Deal = {
      itemKey,
      itemId: parseInt(itemKey, 10),
      price: best.price,
      quantityAtPrice: best.quantity,
      quantityUnknown: best.unknown === true,
      deeperSteps: qualifying.filter((s) => !s.unknown).length - (best.unknown ? 0 : 1),
      median7d: m.median,
      discount: (m.median - best.price) / m.median,
    };
    const listed = best.unknown ? opts.listedInAll?.get(itemKey) : undefined;
    if (listed !== undefined) deal.listedInAll = listed;
    if (opts.flip) {
      deal.flip = {
        resale: m.median,
        profitEach: m.median * (1 - AH_CUT) - best.price,
        supplyBelowResale: steps.filter((s) => !s.unknown && s.price < m.median).reduce((a, s) => a + s.quantity, 0),
        stability: opts.stability?.get(itemKey),
      };
    }
    deals.push(deal);
  }
  const score = (d: Deal) => d.discount * d.price * d.quantityAtPrice;
  return deals.sort((a, b) => score(b) - score(a));
}
