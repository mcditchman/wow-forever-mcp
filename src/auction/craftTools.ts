import { z } from "zod";
import * as fmt from "../format.js";
import type { ToolFn } from "../toolkit.js";
import { AH_CUT } from "./config.js";
import type { ProfessionState, Recipe } from "./recipes.js";
import { planWithLearning } from "./learning.js";
import { sellsFor, SELLS_DESCRIPTION, SELLS_NOTE } from "./salesTools.js";
import type { LadderStep } from "./summarize.js";
import { characterArg, nextBlizzardPrices, pickHouse, pricesFrom, type AuctionDeps, type HouseArgs, type Who } from "./tools.js";

const DAY = 86_400_000;
const GUARD_MS = 45_000;
const KEEP_MS = 10 * 60_000;
const SECONDS_PER_RECIPE = 1;

const inflight = new Map<string, Promise<ProfessionState>>();
const progress = new Map<string, { done: number; total: number }>();

/** Test hook: forget every in-flight or cached profession lookup. */
export function resetProfessionGuard(): void {
  inflight.clear();
  progress.clear();
}

type Loaded = { state: ProfessionState } | { loading: Record<string, unknown> } | { error: string };

/**
 * Start (or reuse) the slow RecipeBook lookup and wait at most the guard time for it.
 * The lookup keeps running after a timeout so the next call finds it done.
 */
async function loadProfession(deps: AuctionDeps, who: Who, profession: string): Promise<Loaded> {
  const key = [deps.api.defaultRegion, who.name, who.surname, profession].join("|").toLowerCase();
  let p = inflight.get(key);
  if (!p) {
    const prog = { done: 0, total: 0 };
    progress.set(key, prog);
    const started = deps.recipes.profession(who, profession, (done, total) => {
      prog.done = done;
      prog.total = total;
    });
    p = started;
    inflight.set(key, started);
    started.then(
      () => {
        const t = setTimeout(() => {
          if (inflight.get(key) === started) inflight.delete(key);
        }, KEEP_MS);
        t.unref?.();
      },
      () => {
        if (inflight.get(key) === started) inflight.delete(key);
      },
    );
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((res) => {
    timer = setTimeout(() => res("timeout"), deps.guardMs ?? GUARD_MS);
  });
  try {
    const r = await Promise.race([p, timeout]);
    if (r === "timeout") {
      const { done, total } = progress.get(key) ?? { done: 0, total: 0 };
      const wait = Math.max(10, (total - done) * SECONDS_PER_RECIPE);
      return {
        loading: {
          status: "loading",
          fetched: done,
          total,
          message: `First run fetches recipe data from Blizzard (about 1 s per recipe). Ask again in about ${wait} seconds.`,
        },
      };
    }
    return { state: r };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

export interface LevelingArgs extends HouseArgs {
  profession: string;
  target?: number;
}

/** Name and surname given together, or the default character; exactly one of them is an error. */
function character(deps: AuctionDeps, args: HouseArgs): { who: Who } | { error: string } {
  const c = characterArg(args, deps.defaultCharacter);
  if ("error" in c) return c;
  if (!c.who) return { error: "No character: pass name and surname, or set a default character." };
  return { who: c.who };
}

export async function planProfessionLeveling(deps: AuctionDeps, args: LevelingArgs): Promise<unknown> {
  const c = character(deps, args);
  if ("error" in c) return c;
  const who = c.who;
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items, recipes } = deps;
  const houseOut = { id: house.id, name: house.name };
  const last = store.lastObservation(house.id);
  if (last === undefined) return { house: houseOut, status: "no data yet" };

  const loaded = await loadProfession(deps, who, args.profession);
  if ("loading" in loaded) return loaded.loading;
  if ("error" in loaded) return { error: loaded.error };
  const st = loaded.state;

  const target = args.target ?? st.maxSkill;
  const notes: string[] = [];

  // Recipes the character could still learn (trainer, or a recipe item listed on this house's AH now).
  const candidates: Recipe[] = [];
  try {
    const learnable = typeof recipes.learnable === "function" ? await recipes.learnable(st.name, st.recipes, st.skill, Math.min(target, st.maxSkill)) : [];
    const itemIds = learnable.map((c) => c.recipeItemId).filter((x): x is number => x !== undefined);
    const recipeLadders = itemIds.length ? store.ladders(house.id, itemIds.map(String)) : new Map<string, LadderStep[]>();
    for (const c of learnable) {
      const ah = c.recipeItemId !== undefined ? recipeLadders.get(String(c.recipeItemId))?.[0]?.price : undefined;
      const ways: NonNullable<Recipe["learn"]>[] = [];
      if (c.trainerCost !== undefined) ways.push({ via: "trainer", cost: c.trainerCost, at: c.at });
      if (ah !== undefined) ways.push({ via: "ah", cost: ah, at: c.at, itemId: c.recipeItemId });
      if (!ways.length) continue;
      ways.sort((a, b) => a.cost - b.cost);
      candidates.push({ ...c.recipe, learn: ways[0] });
    }
  } catch {
    notes.push("Couldn't load recipes to learn from EverlookDB, so the route only uses known recipes.");
  }

  let conversions: Recipe[] = [];
  try {
    const mining = await recipes.recipesOnly(who, "Mining");
    conversions = (mining ?? []).filter((r) => r.craftedItemId !== undefined && r.reagents.length > 0);
  } catch {
    /* smelts are an optimisation of the route */
  }

  const reagentIds = new Set<number>();
  const knownReagents = new Set<number>();
  for (const r of [...st.recipes, ...conversions]) for (const x of r.reagents) knownReagents.add(x.itemId);
  for (const r of [...st.recipes, ...conversions, ...candidates]) for (const x of r.reagents) reagentIds.add(x.itemId);
  // Which candidate reagents vendors really sell (EverlookDB's item table): only those may be costed at a vendor estimate.
  const vendorSold = new Set<number>();
  if (candidates.length) {
    try {
      const wanted = new Set([...reagentIds].filter((id) => !knownReagents.has(id)));
      for (const row of (await deps.fanDb?.table("items")) ?? []) {
        if (wanted.has(row.id) && /\bvendor\b/.test(String(row.source ?? ""))) vendorSold.add(row.id);
      }
    } catch {
      /* without the item table, candidates need AH-listed reagents */
    }
  }
  const ladders = new Map<number, LadderStep[]>();
  const fallbackPrices = new Map<number, number>();
  const current = store.ladders(house.id, [...reagentIds].map(String)); // the current sources, looked up once
  for (const id of reagentIds) {
    const ladder = current.get(String(id));
    if (ladder) {
      ladders.set(id, ladder);
      continue;
    }
    if (!knownReagents.has(id) && !vendorSold.has(id)) continue; // a candidate reagent no vendor sells: no estimate
    const v = await items.vendorPrice(id);
    if (v !== undefined && v > 0) fallbackPrices.set(id, v);
  }

  const learning = planWithLearning(
    { skill: st.skill, maxSkill: st.maxSkill, target, recipes: st.recipes, ladders, conversions, fallbackPrices },
    candidates,
    { vendorSold },
  );
  const route = learning.route;
  const learnedById = new Map(learning.learned.map((r) => [r.recipeId, r]));
  const viaText = (r: Recipe) => (r.learn?.via === "ah" ? "AH" : "trainer");

  const learnItemIds = learning.learned.map((r) => r.learn?.itemId).filter((x): x is number => x !== undefined);
  const names = await items.names([...new Set([...route.shopping.map((s) => s.itemId), ...learnItemIds])]);
  const byRecipe = new Map([...st.recipes, ...learning.learned].map((r) => [r.recipeId, r]));
  const out: Record<string, unknown> = {
    house: houseOut,
    character: `${who.name} ${who.surname}`,
    profession: st.name,
    skill: `${st.skill}/${st.maxSkill}`,
    target,
    as_of: iso(last),
    prices_from: pricesFrom(store, house.id, Date.now()),
    next_blizzard_prices: nextBlizzardPrices(store, house.id, Date.now()),
    steps: route.steps.map((s) => {
      const learned = learnedById.get(s.recipeId);
      return {
        range: `${s.from}→${s.to}`,
        recipe: s.name,
        color: s.color,
        crafts: s.crafts,
        cost: fmt.money(s.cost),
        ...(learned ? { learn: viaText(learned) } : {}),
      };
    }),
    shopping: route.shopping.map((s) => ({
      item: names.get(s.itemId) ?? `item ${s.itemId}`,
      quantity: s.quantity,
      cost: fmt.money(s.cost),
      ...(s.via ? { via: s.via } : {}),
    })),
    total: fmt.money(route.total + learning.learnCost),
  };
  if (learning.learned.length) {
    out.learn = learning.learned.map((r) => ({
      recipe: r.name,
      at_skill: r.learn!.at,
      via: viaText(r),
      ...(r.learn!.itemId !== undefined ? { item: names.get(r.learn!.itemId) ?? `item ${r.learn!.itemId}` } : {}),
      cost: fmt.money(r.learn!.cost),
    }));
    out.learning_cost = fmt.money(learning.learnCost);
    if (learning.learned.some((r) => r.learn!.via === "trainer")) notes.push("Trainer recipes assume your faction's trainer teaches them.");
  }
  if (learning.stoppedEarly) notes.push("Stopped looking for recipes to learn after 20 s; the route may not be the cheapest.");
  if (route.stoppedAt) {
    out.stopped = { at_skill: route.stoppedAt.skill, reason: route.stoppedAt.reason, explanation: `Route stops at skill ${route.stoppedAt.skill}: ${route.stoppedAt.detail}` };
  }
  if (route.notOnAh.length) {
    out.not_on_ah = route.notOnAh.map((n) => ({
      name: n.name,
      quantity: n.quantity,
      ...(n.estimatedUnitPrice !== undefined ? { estimated_unit_price: fmt.money(n.estimatedUnitPrice) } : {}),
    }));
  }
  if (route.notes.length || notes.length) out.notes = [...route.notes, ...notes];
  if (st.missingSkill.length) out.missing_skill_data = st.missingSkill;
  out.top_choices_now = route.ranking.slice(0, 5).map((r) => ({
    recipe: r.name,
    color: r.color,
    cost_per_point: r.costPerPoint === null ? `unpriced (needs: ${(r.unpriced ?? []).join(", ")})` : fmt.money(r.costPerPoint),
  }));

  const resaleIds = route.steps.map((s) => byRecipe.get(s.recipeId)?.craftedItemId).filter((x): x is number => x !== undefined);
  const lows = store.latest(house.id, [...new Set(resaleIds)].map(String));
  const resale: unknown[] = [];
  for (const s of route.steps) {
    const rec = byRecipe.get(s.recipeId);
    const id = rec?.craftedItemId;
    const row = id === undefined ? undefined : lows.get(String(id));
    if (!rec || !row || !row.listedNow) continue;
    const made = s.crafts * rec.craftedQty;
    resale.push({ item: s.name, crafts: s.crafts, items_made: made, unit_low: fmt.money(row.low), total: fmt.money(row.low * made) });
  }
  if (resale.length) out.resale_fyi = resale;
  return out;
}

export interface ProfitArgs extends HouseArgs {
  profession: string;
  limit?: number;
}

export async function findCraftingProfit(deps: AuctionDeps, args: ProfitArgs): Promise<unknown> {
  const c = character(deps, args);
  if ("error" in c) return c;
  const who = c.who;
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items } = deps;
  const houseOut = { id: house.id, name: house.name };
  const last = store.lastObservation(house.id);
  if (last === undefined) return { house: houseOut, status: "no data yet" };

  const loaded = await loadProfession(deps, who, args.profession);
  if ("loading" in loaded) return loaded.loading;
  if ("error" in loaded) return { error: loaded.error };
  const st = loaded.state;

  const crafts = st.recipes.filter((r) => r.craftedItemId !== undefined && r.reagents.length > 0);
  const keys = new Set<string>();
  for (const r of crafts) {
    keys.add(String(r.craftedItemId));
    for (const x of r.reagents) keys.add(String(x.itemId));
  }
  // Rows from an older snapshot than the newest one are items no longer listed: treat them as unlisted.
  const latest = new Map([...store.latest(house.id, [...keys])].filter(([, l]) => l.listedNow));
  const m7 = store.medianSince(house.id, [...keys], Date.now() - 7 * DAY);

  const rows: { recipe: string; profit: number | null; productId: number; row: Record<string, unknown> }[] = [];
  for (const r of crafts) {
    const unpriced: string[] = [];
    const vendor: string[] = [];
    let cost = 0;
    for (const x of r.reagents) {
      const low = latest.get(String(x.itemId))?.low;
      if (low !== undefined) {
        cost += low * x.quantity;
        continue;
      }
      const v = await items.vendorPrice(x.itemId);
      if (v !== undefined && v > 0) {
        cost += v * x.quantity;
        vendor.push(x.name);
      } else unpriced.push(x.name);
    }
    const productKey = String(r.craftedItemId);
    const product = latest.get(productKey);
    const row: Record<string, unknown> = { recipe: r.name, craftedQty: r.craftedQty };
    if (product) {
      row.product_low = fmt.money(product.low);
      row.product_median_7d = m7.has(productKey) ? fmt.money(m7.get(productKey)!.median) : null;
    } else {
      row.product_low = null;
    }
    row.material_cost = unpriced.length ? null : fmt.money(cost);
    if (vendor.length) row.vendor_estimated = vendor;
    if (unpriced.length) row.unpriced = unpriced;
    if (!product) row.note = "product not listed on the AH";
    if (unpriced.length || !product) {
      row.profit = null;
      rows.push({ recipe: r.name, profit: null, productId: r.craftedItemId!, row });
    } else {
      const profit = Math.round(product.low * (1 - AH_CUT) * r.craftedQty - cost);
      row.profit = fmt.money(profit);
      row.profit_copper = profit;
      rows.push({ recipe: r.name, profit, productId: r.craftedItemId!, row });
    }
  }
  const priced = rows.filter((x) => x.profit !== null).sort((a, b) => b.profit! - a.profit!);
  const unknown = rows.filter((x) => x.profit === null);
  const limit = args.limit ?? 20;
  const shown = [...priced, ...unknown].slice(0, limit);
  const sells = await sellsFor(
    deps,
    house.id,
    shown.map((x) => ({ itemId: x.productId, itemKey: String(x.productId) })),
    Date.now(),
  );
  return {
    house: houseOut,
    character: `${who.name} ${who.surname}`,
    profession: st.name,
    as_of: iso(last),
    prices_from: pricesFrom(store, house.id, Date.now()),
    next_blizzard_prices: nextBlizzardPrices(store, house.id, Date.now()),
    recipes: shown.map((x) => ({ ...x.row, sells: sells.get(String(x.productId)) ?? null })),
    note: "profit = product low x (1 - 5% AH cut) x crafted quantity - cheapest current reagent lows (base item key). " + SELLS_NOTE,
  };
}

export function registerCraftTools(tool: ToolFn, deps: AuctionDeps): void {
  const houseShape = {
    house: z.union([z.string(), z.number()]).optional().describe('House id, or "alliance"/"horde"/"blackwater" (default: the default character\'s faction)'),
    name: z.string().optional().describe("Character first name; give it together with surname (default: the default character)"),
    surname: z.string().optional().describe("Character surname; give it together with name"),
  };
  tool(
    "plan_profession_leveling",
    "Plan the cheapest route to level a profession from the character's current skill to a target using current auction prices: crafting steps, a shopping list, total cost, where the route stops and why, reagents not on the AH, and the best recipes right now. The first run for a profession fetches recipe data and can take a minute; it then returns status 'loading' with a retry hint.",
    {
      profession: z.string().describe('Profession name, e.g. "Blacksmithing"'),
      target: z.number().int().min(1).optional().describe("Target skill (default: the current maximum)"),
      ...houseShape,
    },
    async (a) => planProfessionLeveling(deps, a),
  );
  tool(
    "find_crafting_profit",
    "Rank the character's known recipes by crafting profit: product low x (1 - 5% AH cut) x crafted quantity minus the cheapest current reagent prices. Shows product low and 7-day median. Recipes with unpriced reagents are listed last with profit null. The first run for a profession can return status 'loading'. " + SELLS_DESCRIPTION,
    {
      profession: z.string().describe('Profession name, e.g. "Blacksmithing"'),
      limit: z.number().int().min(1).optional().describe("Max recipes (default 20)"),
      ...houseShape,
    },
    async (a) => findCraftingProfit(deps, a),
  );
}
