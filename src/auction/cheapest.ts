import type { CheapestRaw } from "./gameFormat.js";
import type { LadderStep } from "./summarize.js";

export type MappedRow = { itemKey: string; minPrice: number; totalQty: number; atMs: number };
export type CheapestRow = MappedRow & { coverage: "full" | "partial"; captureId: string };

/**
 * Turn raw capture rows into our item keys. Pets, suffix gear and items whose
 * house has bonus-id keys are set aside: we can't tell which version is cheapest.
 */
export function mapCaptureKeys(
  rows: CheapestRaw[],
  keysForItem: (itemId: number) => string[],
): { mapped: MappedRow[]; setAside: { suffix: number; bonus: number; pets: number } } {
  const mapped: MappedRow[] = [];
  const setAside = { suffix: 0, bonus: 0, pets: 0 };
  for (const r of rows) {
    if (r.petSpecies > 0) { setAside.pets++; continue; }
    if (r.suffix !== 0) { setAside.suffix++; continue; }
    if (keysForItem(r.itemId).some((k) => k.includes(":"))) { setAside.bonus++; continue; }
    mapped.push({ itemKey: String(r.itemId), minPrice: r.minPrice, totalQty: r.totalQty, atMs: r.seenAt * 1000 });
  }
  return { mapped, setAside };
}

/**
 * Correct the cheap end of a price ladder with a newer cheapest price.
 * Steps below the new minimum sold or expired; a step at the minimum is kept,
 * otherwise an unknown-quantity step (counted as 1 unit) is added at the bottom.
 */
export function overlayLadder(steps: LadderStep[] | undefined, row: CheapestRow): LadderStep[] {
  const rest = (steps ?? []).filter((s) => s.price >= row.minPrice);
  if (rest.length > 0 && rest[0].price === row.minPrice) return rest;
  return [{ price: row.minPrice, quantity: 1, unknown: true }, ...rest];
}
