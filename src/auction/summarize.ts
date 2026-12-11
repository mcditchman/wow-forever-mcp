export interface RawListing {
  id: number;
  item: {
    id: number;
    /** Random-suffix / variant ids. These (and only these) determine the variant key. */
    bonus_lists?: number[];
    /** Present in the data (only type 28, which does not affect price) but ignored by variantKey. */
    modifiers?: { type: number; value: number }[];
  };
  buyout?: number;
  bid?: number;
  unit_price?: number;
  quantity: number;
  time_left?: string;
}

export interface ItemSummary {
  itemKey: string;
  itemId: number;
  low: number;
  median: number;
  quantity: number;
  listings: number;
}

/** One step of the price ladder; ladders are ascending by price. */
export interface LadderStep {
  price: number;
  quantity: number;
  /** Overlay step from a cheapest-price capture: real quantity unknown, cost walks count 1 unit. */
  unknown?: true;
}

export interface SnapshotSummary {
  items: ItemSummary[];
  ladders: Map<string, LadderStep[]>;
}

/**
 * "2840" or "2077:12742" / "2077:12701.12742" (bonus_lists sorted numerically).
 * Modifiers are ignored: type 28 does not affect price and would split identical items.
 */
export function variantKey(item: RawListing["item"]): string {
  const bonus = item.bonus_lists;
  if (!bonus || bonus.length === 0) return String(item.id);
  const sorted = [...bonus].sort((a, b) => a - b);
  return `${item.id}:${sorted.join(".")}`;
}

interface Group {
  itemId: number;
  listings: number;
  prices: { price: number; quantity: number }[];
}

/**
 * Value at a quantity-weighted percentile of ascending steps, using the
 * nearest-rank method over the conceptually expanded list. For even totals
 * the 50th percentile therefore yields the lower median.
 */
export function weightedPercentile(steps: LadderStep[], total: number, p: number): number {
  const rank = Math.max(1, Math.ceil(total * p));
  let seen = 0;
  for (const s of steps) {
    seen += s.quantity;
    if (seen >= rank) return s.price;
  }
  return steps[steps.length - 1].price;
}

/** Builds a summary from ladders that are already ascending with equal prices merged. */
export function summarizeLadders(
  entries: { itemKey: string; itemId: number; ladder: LadderStep[]; listings: number }[],
): SnapshotSummary {
  const items: ItemSummary[] = [];
  const ladders = new Map<string, LadderStep[]>();
  for (const e of entries) {
    if (e.ladder.length === 0) continue;
    const total = e.ladder.reduce((n, s) => n + s.quantity, 0);
    ladders.set(e.itemKey, e.ladder);
    items.push({
      itemKey: e.itemKey,
      itemId: e.itemId,
      low: e.ladder[0].price,
      median: weightedPercentile(e.ladder, total, 0.5),
      quantity: total,
      listings: e.listings,
    });
  }
  return { items, ladders };
}

export function summarize(auctions: RawListing[] | undefined): SnapshotSummary {
  const groups = new Map<string, Group>();
  for (const a of auctions ?? []) {
    const quantity = a.quantity > 0 ? a.quantity : 1;
    const raw = a.unit_price ?? (a.buyout !== undefined ? a.buyout / quantity : undefined);
    if (raw === undefined) continue;
    const key = variantKey(a.item);
    let g = groups.get(key);
    if (!g) {
      g = { itemId: a.item.id, listings: 0, prices: [] };
      groups.set(key, g);
    }
    g.listings++;
    g.prices.push({ price: Math.round(raw), quantity });
  }

  const entries: { itemKey: string; itemId: number; ladder: LadderStep[]; listings: number }[] = [];
  for (const [itemKey, g] of groups) {
    g.prices.sort((a, b) => a.price - b.price);
    const ladder: LadderStep[] = [];
    for (const p of g.prices) {
      const last = ladder[ladder.length - 1];
      if (last && last.price === p.price) last.quantity += p.quantity;
      else ladder.push({ price: p.price, quantity: p.quantity });
    }
    entries.push({ itemKey, itemId: g.itemId, ladder, listings: g.listings });
  }
  return summarizeLadders(entries);
}
