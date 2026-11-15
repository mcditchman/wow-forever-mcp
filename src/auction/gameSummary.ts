import type { CommodityFlag, GameItem, GameStep } from "./gameFormat.js";
import { summarizeLadders, type LadderStep, type SnapshotSummary } from "./summarize.js";

/** Same normalising as summarize(): round price, quantity <= 0 counts as 1, sort ascending, merge equal prices. */
function normalize(steps: GameStep[]): LadderStep[] {
  const sorted = steps
    .map((s) => ({ price: Math.round(s.price), quantity: s.quantity > 0 ? s.quantity : 1 }))
    .sort((a, b) => a.price - b.price);
  const ladder: LadderStep[] = [];
  for (const p of sorted) {
    const last = ladder[ladder.length - 1];
    if (last && last.price === p.price) last.quantity += p.quantity;
    else ladder.push(p);
  }
  return ladder;
}

/** Summarises an in-game scan with the same maths as Blizzard snapshots; kinds picks an endpoint for unseen keys. */
export function gameSummary(items: GameItem[]): { summary: SnapshotSummary; kinds: Map<string, CommodityFlag> } {
  const kinds = new Map<string, CommodityFlag>();
  const entries = items.map((it) => {
    kinds.set(it.itemKey, it.kind);
    return {
      itemKey: it.itemKey,
      itemId: it.itemId,
      ladder: normalize(it.steps),
      listings: it.steps.reduce((n, s) => n + s.listings, 0),
    };
  });
  return { summary: summarizeLadders(entries), kinds };
}
