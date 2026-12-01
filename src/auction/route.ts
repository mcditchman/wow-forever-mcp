import type { Recipe, SkillLevels } from "./recipes.js";
import type { LadderStep } from "./summarize.js";

export interface RouteInput {
  skill: number;
  maxSkill: number;
  target: number;
  recipes: Recipe[];
  /** By itemId, cheapest variant, ascending price (copper). */
  ladders: Map<number, LadderStep[]>;
  /** Recipes (e.g. smelts) that can supply a reagent: buy their inputs instead of the output. */
  conversions?: Recipe[];
  /** Copper per unit for reagents that are not on the AH (e.g. vendor price); supply is unlimited. */
  fallbackPrices?: Map<number, number>;
}
export interface RouteStep {
  from: number;
  to: number;
  recipeId: number;
  name: string;
  color: string;
  crafts: number;
  cost: number;
}
export interface Route {
  steps: RouteStep[];
  shopping: { itemId: number; quantity: number; cost: number; via?: string }[];
  total: number;
  stoppedAt?: { skill: number; reason: "cap" | "shortfall" | "no_recipe"; detail: string };
  /** The skill the route gets to: where it stopped, else the target. */
  reached: number;
  notOnAh: { itemId: number; name: string; quantity: number; estimatedUnitPrice?: number }[];
  notes: string[];
  ranking: { recipeId: number; name: string; color: string; costPerPoint: number | null; unpriced?: string[] }[];
}

const EPS = 1e-9;

export function skillUpChance(skill: number, l: SkillLevels): number {
  if (skill < l.yellow) return 1;
  if (skill >= l.gray) return 0;
  return (l.gray - skill) / (l.gray - l.yellow);
}

/** Skill-up chance, 0 below the learn level of a recipe that would still have to be learned. */
function chanceAt(skill: number, recipe: Recipe): number {
  if (recipe.learn && skill < recipe.learn.at) return 0;
  return skillUpChance(skill, recipe.skill!);
}

export function color(skill: number, l: SkillLevels): "orange" | "yellow" | "green" | "gray" {
  if (skill < l.yellow) return "orange";
  if (skill < l.green) return "yellow";
  if (skill < l.gray) return "green";
  return "gray";
}

/** Mutable purchase state: a cursor into each ladder plus surplus units from conversions. */
interface State {
  cursor: Map<number, { i: number; used: number }>;
  stock: Map<number, number>;
}
interface Purchases {
  buys: Map<string, { itemId: number; quantity: number; cost: number; via?: string }>;
  notOnAh: Map<number, { name: string; quantity: number; estimatedUnitPrice?: number }>;
  cost: number;
}
interface CraftResult {
  ok: boolean;
  /** Cost used for choosing (conversion units amortised over craftedQty). */
  choice: number;
  exhausted: string[];
  /** Reagents that are off the AH with no fallback price (counted as free). */
  unpriced: string[];
}

const cloneState = (s: State): State => ({
  cursor: new Map([...s.cursor].map(([k, v]) => [k, { ...v }])),
  stock: new Map(s.stock),
});
const newPurchases = (): Purchases => ({ buys: new Map(), notOnAh: new Map(), cost: 0 });

class Planner {
  private conv = new Map<number, Recipe>();
  constructor(private input: RouteInput) {
    for (const c of input.conversions ?? []) {
      if (c.craftedItemId !== undefined && !this.conv.has(c.craftedItemId)) this.conv.set(c.craftedItemId, c);
    }
  }

  private listed(id: number): boolean {
    return (this.input.ladders.get(id)?.length ?? 0) > 0;
  }

  /** Cost of the next n units of an item without consuming them; undefined if fewer remain. */
  private costN(st: State, id: number, n: number): number | undefined {
    const steps = this.input.ladders.get(id) ?? [];
    const cur = st.cursor.get(id) ?? { i: 0, used: 0 };
    let i = cur.i;
    let used = cur.used;
    let cost = 0;
    while (n > 0) {
      if (i >= steps.length) return undefined;
      const take = Math.min(n, steps[i].quantity - used);
      cost += take * steps[i].price;
      n -= take;
      used += take;
      if (used >= steps[i].quantity) {
        i++;
        used = 0;
      }
    }
    return cost;
  }

  private takeN(st: State, id: number, n: number): number {
    const cost = this.costN(st, id, n);
    if (cost === undefined) throw new Error("ladder overdrawn");
    const steps = this.input.ladders.get(id)!;
    const cur = st.cursor.get(id) ?? { i: 0, used: 0 };
    let left = n;
    while (left > 0) {
      const take = Math.min(left, steps[cur.i].quantity - cur.used);
      left -= take;
      cur.used += take;
      if (cur.used >= steps[cur.i].quantity) {
        cur.i++;
        cur.used = 0;
      }
    }
    st.cursor.set(id, cur);
    return cost;
  }

  private convCost(c: Recipe, st: State): number | undefined {
    let total = 0;
    for (const r of c.reagents) {
      const cost = this.costN(st, r.itemId, r.quantity);
      if (cost === undefined) return undefined;
      total += cost;
    }
    return total;
  }

  private convListed(c: Recipe): boolean {
    return c.reagents.every((r) => this.listed(r.itemId));
  }

  private record(p: Purchases, itemId: number, quantity: number, cost: number, via?: string): void {
    const key = `${itemId}|${via ?? ""}`;
    const e = p.buys.get(key) ?? { itemId, quantity: 0, cost: 0, ...(via ? { via } : {}) };
    e.quantity += quantity;
    e.cost += cost;
    p.buys.set(key, e);
    p.cost += cost;
  }

  /** Buy the reagents for one craft, mutating `st` and `p`. */
  craftOnce(recipe: Recipe, st: State, p: Purchases): CraftResult {
    const res: CraftResult = { ok: true, choice: 0, exhausted: [], unpriced: [] };
    for (const r of recipe.reagents) {
      for (let n = 0; n < r.quantity; n++) {
        const stocked = st.stock.get(r.itemId) ?? 0;
        if (stocked > 0) {
          st.stock.set(r.itemId, stocked - 1);
          continue;
        }
        const direct = this.costN(st, r.itemId, 1);
        const c = this.conv.get(r.itemId);
        const cc = c ? this.convCost(c, st) : undefined;
        const convUnit = c && cc !== undefined ? cc / Math.max(1, c.craftedQty) : undefined;
        if (direct !== undefined && (convUnit === undefined || direct <= convUnit)) {
          res.choice += direct;
          this.record(p, r.itemId, 1, this.takeN(st, r.itemId, 1));
        } else if (c && convUnit !== undefined) {
          res.choice += convUnit;
          for (const cr of c.reagents) this.record(p, cr.itemId, cr.quantity, this.takeN(st, cr.itemId, cr.quantity), c.name);
          st.stock.set(r.itemId, Math.max(1, c.craftedQty) - 1);
        } else if (!this.listed(r.itemId) && !(c && this.convListed(c))) {
          const price = this.input.fallbackPrices?.get(r.itemId);
          const e = p.notOnAh.get(r.itemId) ?? { name: r.name, quantity: 0 };
          e.quantity += 1;
          if (price !== undefined) {
            e.estimatedUnitPrice = price;
            res.choice += price;
            this.record(p, r.itemId, 1, price, "vendor (estimated)");
          } else if (!res.unpriced.includes(r.name)) res.unpriced.push(r.name);
          p.notOnAh.set(r.itemId, e);
        } else {
          res.ok = false;
          if (!res.exhausted.includes(r.name)) res.exhausted.push(r.name);
          return res;
        }
      }
    }
    return res;
  }

  /** Price one more craft against `st` without consuming it. */
  marginal(recipe: Recipe, st: State): CraftResult {
    return this.craftOnce(recipe, cloneState(st), newPurchases());
  }

  /** Can `n` whole crafts be bought from `st`? */
  canBuy(recipe: Recipe, st: State, n: number): CraftResult {
    const c = cloneState(st);
    const p = newPurchases();
    let last: CraftResult = { ok: true, choice: 0, exhausted: [], unpriced: [] };
    for (let i = 0; i < n; i++) {
      last = this.craftOnce(recipe, c, p);
      if (!last.ok) return last;
    }
    return last;
  }
}

interface Candidate {
  recipe: Recipe;
  chance: number;
  marginal: number;
  perPoint: number;
  unpriced: string[];
}

function better(a: Candidate, b: Candidate): boolean {
  if (a.perPoint !== b.perPoint) return a.perPoint < b.perPoint;
  if (a.marginal !== b.marginal) return a.marginal < b.marginal;
  if (a.chance !== b.chance) return a.chance > b.chance;
  return a.recipe.recipeId < b.recipe.recipeId;
}

export function planRoute(input: RouteInput): Route {
  const planner = new Planner(input);
  const st: State = { cursor: new Map(), stock: new Map() };
  const p = newPurchases();
  const usable = input.recipes.filter((r) => r.skill);
  const target = Math.min(input.target, input.maxSkill);
  const clipped = input.target > input.maxSkill;

  const route: Route = { steps: [], shopping: [], total: 0, reached: target, notOnAh: [], notes: [], ranking: [] };

  const rank = (skill: number): Candidate[] => {
    const out: Candidate[] = [];
    for (const recipe of usable) {
      const chance = chanceAt(skill, recipe);
      if (chance <= 0) continue;
      const m = planner.marginal(recipe, st);
      if (m.ok) out.push({ recipe, chance, marginal: m.choice, perPoint: m.choice / chance, unpriced: m.unpriced });
    }
    const cmp = (a: Candidate, b: Candidate) => (better(a, b) ? -1 : better(b, a) ? 1 : 0);
    return [...out.filter((c) => !c.unpriced.length).sort(cmp), ...out.filter((c) => c.unpriced.length).sort(cmp)];
  };

  route.ranking = rank(input.skill).map((c) => ({
    recipeId: c.recipe.recipeId,
    name: c.recipe.name,
    color: color(input.skill, c.recipe.skill!),
    costPerPoint: c.unpriced.length ? null : Math.round(c.perPoint),
    ...(c.unpriced.length ? { unpriced: c.unpriced } : {}),
  }));

  let stopped: Route["stoppedAt"];
  const frac = new Map<number, number>();
  const bought = new Map<number, number>();
  let current: RouteStep | undefined;

  for (let s = input.skill; s < target; s++) {
    let best: Candidate | undefined;
    let bestUnpriced: Candidate | undefined;
    const exhausted: string[] = [];
    let anyChance = false;
    for (const recipe of usable) {
      const chance = chanceAt(s, recipe);
      if (chance <= 0) continue;
      anyChance = true;
      const need = Math.ceil((frac.get(recipe.recipeId) ?? 0) + 1 / chance - EPS) - (bought.get(recipe.recipeId) ?? 0);
      const m = planner.marginal(recipe, st);
      const whole = m.ok ? planner.canBuy(recipe, st, need) : m;
      if (!whole.ok) {
        for (const x of whole.exhausted) if (!exhausted.includes(x)) exhausted.push(x);
        continue;
      }
      const cand = { recipe, chance, marginal: m.choice, perPoint: m.choice / chance, unpriced: m.unpriced };
      if (cand.unpriced.length) {
        if (!bestUnpriced || better(cand, bestUnpriced)) bestUnpriced = cand;
      } else if (!best || better(cand, best)) best = cand;
    }
    best ??= bestUnpriced;
    if (!best) {
      stopped = anyChance
        ? { skill: s, reason: "shortfall", detail: `Auction listings ran out for: ${exhausted.join(", ")}` }
        : { skill: s, reason: "no_recipe", detail: `No known recipe still gives skill-ups at ${s}` };
      break;
    }

    const recipe = best.recipe;
    if (current?.recipeId !== recipe.recipeId) {
      current = {
        from: s,
        to: s,
        recipeId: recipe.recipeId,
        name: recipe.name,
        color: color(s, recipe.skill!),
        crafts: 0,
        cost: 0,
      };
      route.steps.push(current);
    }
    const total = (frac.get(recipe.recipeId) ?? 0) + 1 / best.chance;
    frac.set(recipe.recipeId, total);
    const need = Math.ceil(total - EPS) - (bought.get(recipe.recipeId) ?? 0);
    const before = p.cost;
    for (let i = 0; i < need; i++) planner.craftOnce(recipe, st, p);
    bought.set(recipe.recipeId, (bought.get(recipe.recipeId) ?? 0) + need);
    current.crafts += need;
    current.cost += p.cost - before;
    current.to = s + 1;
  }

  if (!stopped && clipped) {
    stopped = { skill: input.maxSkill, reason: "cap", detail: `Train the next rank to go past ${input.maxSkill}` };
  }
  if (stopped) {
    route.stoppedAt = stopped;
    route.reached = stopped.skill;
  }

  route.total = p.cost;
  route.shopping = [...p.buys.values()].sort((a, b) => b.cost - a.cost || a.itemId - b.itemId);
  route.notOnAh = [...p.notOnAh]
    .sort((a, b) => a[0] - b[0])
    .map(([itemId, v]) => ({
      itemId,
      name: v.name,
      quantity: v.quantity,
      ...(v.estimatedUnitPrice !== undefined ? { estimatedUnitPrice: v.estimatedUnitPrice } : {}),
    }));
  if (route.notOnAh.length) {
    const names = (xs: typeof route.notOnAh) => xs.map((n) => n.name).join(", ");
    const unpriced = route.notOnAh.filter((n) => n.estimatedUnitPrice === undefined);
    const tail = [
      route.notOnAh.length > unpriced.length ? "priced at vendor estimate where known" : "",
      unpriced.length ? `${names(unpriced)} unpriced` : "",
    ].filter(Boolean);
    route.notes.push(`Not on the AH: ${names(route.notOnAh)} (${tail.join("; ")})`);
  }
  return route;
}
