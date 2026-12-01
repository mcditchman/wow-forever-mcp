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
  suffixMap?: Map<number, number>,
): { mapped: MappedRow[]; setAside: { suffix: number; bonus: number; pets: number } } {
  const mapped: MappedRow[] = [];
  const setAside = { suffix: 0, bonus: 0, pets: 0 };
  for (const r of rows) {
    if (r.petSpecies > 0) { setAside.pets++; continue; }
    if (r.suffix !== 0) {
      const b = suffixMap?.get(r.suffix);
      if (b === undefined) { setAside.suffix++; continue; }
      const keys = keysForItem(r.itemId);
      const key = `${r.itemId}:${b}`;
      // The item has keys and only multi-bonus ones contain this bonus id: can't tell the version.
      if (keys.length > 0 && !keys.includes(key) && keys.some((k) => k.startsWith(`${r.itemId}:`) && k.slice(String(r.itemId).length + 1).split(".").includes(String(b)))) {
        setAside.bonus++;
        continue;
      }
      mapped.push({ itemKey: key, minPrice: r.minPrice, totalQty: r.totalQty, atMs: r.seenAt * 1000 });
      continue;
    }
    if (keysForItem(r.itemId).some((k) => k.includes(":"))) { setAside.bonus++; continue; }
    mapped.push({ itemKey: String(r.itemId), minPrice: r.minPrice, totalQty: r.totalQty, atMs: r.seenAt * 1000 });
  }
  return { mapped, setAside };
}

const MIN_VOTES = 3;
const MIN_AGREEMENT = 0.9;

/**
 * Learn the suffix -> bonus id table. A suffix row votes for bonus `b` when exactly one of its item's
 * single-bonus keys `<id>:<b>` has a Blizzard ladder with the row's cheapest price and total quantity.
 * A suffix is accepted with at least 3 votes and a winner holding at least 90% of them.
 */
export function learnSuffixMap(
  rows: CheapestRaw[],
  keysForItem: (itemId: number) => string[],
  ladders: Map<string, LadderStep[]>,
): Map<number, number> {
  const votes = new Map<number, Map<number, number>>();
  for (const r of rows) {
    if (r.suffix === 0 || r.petSpecies > 0) continue;
    const prefix = `${r.itemId}:`;
    const hits: number[] = [];
    for (const k of keysForItem(r.itemId)) {
      if (!k.startsWith(prefix) || !/^\d+$/.test(k.slice(prefix.length))) continue;
      const steps = ladders.get(k);
      if (!steps || steps.length === 0) continue;
      const cheapest = Math.min(...steps.map((s) => s.price));
      const qty = steps.reduce((n, s) => n + s.quantity, 0);
      if (cheapest === r.minPrice && qty === r.totalQty) hits.push(Number(k.slice(prefix.length)));
    }
    if (hits.length !== 1) continue;
    let m = votes.get(r.suffix);
    if (!m) votes.set(r.suffix, (m = new Map()));
    m.set(hits[0], (m.get(hits[0]) ?? 0) + 1);
  }
  const out = new Map<number, number>();
  for (const [suffix, m] of votes) {
    let total = 0, best = 0, bestB = 0;
    for (const [b, n] of m) { total += n; if (n > best) { best = n; bestB = b; } }
    if (total >= MIN_VOTES && best / total >= MIN_AGREEMENT) out.set(suffix, bestB);
  }
  return out;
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
