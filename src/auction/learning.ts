// Approach C for leveling with recipes the character doesn't know yet: start from the known-recipes route, add the
// learnable recipe that improves it most (further first, then cheaper including what learning costs), and repeat
// until nothing improves. A route is never worse than the known-recipes route.

import type { Recipe } from "./recipes.js";
import { planRoute, type Route, type RouteInput } from "./route.js";

export interface LearningOptions {
  /** Most recipes to add (default 10). */
  maxAdds?: number;
  /**
   * After the first round, only this many of its best candidates are tried again (default: all). A recipe learnable
   * only above the first route's reach ties with doing nothing in round 1, so a shortlist can drop exactly the
   * recipes that carry the route past the next gray-out; the time budget bounds the search instead.
   */
  shortlist?: number;
  /** Stop searching after this long and return the best route so far (default 20 s). */
  budgetMs?: number;
  /** Items vendors really sell: only these count as priced by a vendor estimate for a candidate's reagents. */
  vendorSold?: Set<number>;
  now?: () => number;
}

export interface LearningResult {
  route: Route;
  /** Recipes to learn, in the order they were added; each is used by the route. */
  learned: Recipe[];
  /** What learning them costs (copper), not included in route.total. */
  learnCost: number;
  stoppedEarly: boolean;
}

interface Scored {
  route: Route;
  learnCost: number;
  added?: Recipe;
}

const learnCostOf = (rs: Recipe[]) => rs.reduce((sum, r) => sum + (r.learn?.cost ?? 0), 0);

/** Further first; at the same skill, cheaper including learning. */
const beats = (a: Scored, b: Scored) =>
  a.route.reached > b.route.reached || (a.route.reached === b.route.reached && a.route.total + a.learnCost < b.route.total + b.learnCost);

/**
 * Every reagent has a real price: listed on the AH, sold by a vendor (and vendor-priced), or made by a conversion (smelt)
 * whose inputs are listed. A vendor estimate alone isn't enough: Blizzard gives drop-only items a purchase price too.
 */
function priceable(recipe: Recipe, input: RouteInput, vendorSold: Set<number>): boolean {
  const listed = (id: number) => (input.ladders.get(id)?.length ?? 0) > 0;
  return recipe.reagents.every(
    (r) =>
      listed(r.itemId) ||
      (vendorSold.has(r.itemId) && input.fallbackPrices?.has(r.itemId)) ||
      (input.conversions ?? []).some((c) => c.craftedItemId === r.itemId && c.reagents.every((x) => listed(x.itemId))),
  );
}

export function planWithLearning(input: RouteInput, candidates: Recipe[], opts: LearningOptions = {}): LearningResult {
  const maxAdds = opts.maxAdds ?? 10;
  const shortlist = opts.shortlist ?? Number.POSITIVE_INFINITY;
  const vendorSold = opts.vendorSold ?? new Set<number>();
  const budgetMs = opts.budgetMs ?? 20_000;
  const now = opts.now ?? Date.now;
  const start = now();

  const plan = (chosen: Recipe[]) => planRoute({ ...input, recipes: [...input.recipes, ...chosen] });
  let best: Scored = { route: planRoute(input), learnCost: 0 };
  let chosen: Recipe[] = [];
  const all = candidates.filter((c) => c.skill && priceable(c, input, vendorSold));
  let pool = all;
  let reached = best.route.reached;
  let stoppedEarly = false;

  for (let round = 0; round < maxAdds && pool.length; round++) {
    const scored: Scored[] = [];
    for (const c of pool) {
      if (chosen.includes(c)) continue;
      if (now() - start > budgetMs) {
        stoppedEarly = true;
        break;
      }
      const next = [...chosen, c];
      scored.push({ route: plan(next), learnCost: learnCostOf(next), added: c });
    }
    if (round === 0) {
      scored.sort((a, b) => (beats(a, b) ? -1 : beats(b, a) ? 1 : 0));
      pool = scored.slice(0, shortlist).map((s) => s.added!);
    }
    const top = scored.reduce<Scored | undefined>((acc, s) => (!acc || beats(s, acc) ? s : acc), undefined);
    if (top && beats(top, best)) {
      best = top;
      chosen = [...chosen, top.added!];
      // Getting further brings recipes with higher learn levels into play: try every candidate again.
      if (best.route.reached > reached) {
        reached = best.route.reached;
        pool = all;
      }
    } else break;
    if (stoppedEarly) break;
  }

  // A recipe added early may no longer be used once a better one was added: don't pay for it.
  const used = new Set(best.route.steps.map((s) => s.recipeId));
  const kept = chosen.filter((r) => used.has(r.recipeId));
  if (kept.length !== chosen.length) best = { route: plan(kept), learnCost: learnCostOf(kept) };
  return { route: best.route, learned: kept, learnCost: best.learnCost, stoppedEarly };
}
