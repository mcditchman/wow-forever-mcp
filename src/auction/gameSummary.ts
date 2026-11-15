import type { CommodityFlag, GameItem } from "./gameFormat.js";
import { summarizeLadders, type SnapshotSummary } from "./summarize.js";

/** Summarises an in-game scan with the same maths as Blizzard snapshots; kinds picks an endpoint for unseen keys. */
export function gameSummary(items: GameItem[]): { summary: SnapshotSummary; kinds: Map<string, CommodityFlag> } {
  const kinds = new Map<string, CommodityFlag>();
  const entries = items.map((it) => {
    kinds.set(it.itemKey, it.kind);
    return {
      itemKey: it.itemKey,
      itemId: it.itemId,
      ladder: it.steps.map((s) => ({ price: s.price, quantity: s.quantity })),
      listings: it.steps.reduce((n, s) => n + s.listings, 0),
    };
  });
  return { summary: summarizeLadders(entries), kinds };
}
