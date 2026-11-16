import { z } from "zod";
import * as fmt from "../format.js";
import type { ToolFn } from "../toolkit.js";
import { surnameFor } from "./config.js";
import { resolveHouses } from "./houses.js";
import type { Recipe } from "./recipes.js";
import {
  costSales,
  expandMail,
  ledger,
  matchPosts,
  type CostedSale,
  type CraftCost,
  type GroupBy,
  type LedgerTotals,
  type Outcome,
  type Purchase,
} from "./sales.js";
import type { PostRow } from "./salesStore.js";
import type { AuctionDeps, Who } from "./tools.js";

const DAY = 86_400_000;
const GUARD_MS = 45_000;
const KEEP_MS = 10 * 60_000;

export const RECIPES_NOTE = "recipes still loading or unavailable; crafted items show no known cost";
export const NO_OWNED_NOTE = "no owned-listings view yet: open the AH's Auctions tab";
export const PROFIT_NOTE = "profit uses market value at the time of sale; sales with no known cost are counted apart, never as free";

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The user's whole record: every mail expanded and matched to its post. Item ids come from the mail, else from a post of
 * the same name, else from `items.find(name, 1)` when the found name equals it ignoring case (otherwise null).
 */
export async function userRecord(
  deps: AuctionDeps,
  nowMs: number,
): Promise<{ outcomes: Outcome[]; purchases: Purchase[]; posts: PostRow[] }> {
  const { store, items } = deps;
  const posts = store.sales.posts().filter((p) => p.atMs <= nowMs);
  const expanded = expandMail(store.sales.mail().filter((m) => m.sentMs <= nowMs));
  const matched = matchPosts(expanded.outcomes, posts);
  const fromPosts = new Map<string, number>();
  for (const p of posts) fromPosts.set(p.itemName.toLowerCase(), p.itemId);
  const found = new Map<string, number | null>();
  const idFor = async (name: string): Promise<number | null> => {
    const k = name.toLowerCase();
    const p = fromPosts.get(k);
    if (p !== undefined) return p;
    if (!found.has(k)) {
      let id: number | null = null;
      try {
        const [hit] = await items.find(name, 1);
        if (hit && hit.name.toLowerCase() === k) id = hit.id;
      } catch {
        /* no id: the item still counts by name */
      }
      found.set(k, id);
    }
    return found.get(k)!;
  };
  const fill = async <T extends { itemId: number | null; itemName: string }>(xs: T[]): Promise<T[]> => {
    const out: T[] = [];
    for (const x of xs) out.push(x.itemId !== null ? x : { ...x, itemId: await idFor(x.itemName) });
    return out;
  };
  return { outcomes: await fill(matched), purchases: await fill(expanded.purchases), posts };
}

const inflight = new Map<string, Promise<Recipe[]>>();

/** Test hook: forget every in-flight or cached recipe lookup. */
export function resetSalesGuard(): void {
  inflight.clear();
}

/** The configured characters (WOW_CHARACTERS plus the default), else the default character alone. */
function configured(deps: AuctionDeps): Who[] {
  return deps.characters ?? (deps.defaultCharacter ? [deps.defaultCharacter] : []);
}

/** The characters whose recipes count: the configured ones, plus every character seen in a save with a surname. */
function crafters(deps: AuctionDeps): Who[] {
  const conf = configured(deps);
  const seen = deps.store.sales.characters();
  const out = new Map<string, Who>();
  const add = (w: Who) => {
    const k = `${w.name} ${w.surname}`.toLowerCase();
    if (!out.has(k)) out.set(k, w);
  };
  for (const c of conf) add(c);
  for (const s of seen) {
    const surname = surnameFor(s.account, s.name, conf, seen);
    if (surname) add({ name: s.name, surname });
  }
  return [...out.values()];
}

/** One character's known recipes: started once, kept 10 min after it resolves, forgotten at once when it fails. */
function lookup(deps: AuctionDeps, who: Who): Promise<Recipe[]> {
  const key = [deps.api.defaultRegion, who.name, who.surname].join("|").toLowerCase();
  const cur = inflight.get(key);
  if (cur) return cur;
  const started = deps.recipes.allKnown(who);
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
  return started;
}

/**
 * Recipes (with reagents) known to the user's characters, by crafted item. Waits at most the guard time; the lookups keep
 * running so the next call finds them done. On a timeout the map is empty; a character whose lookup failed adds nothing.
 * Either way the note says so.
 */
export async function knownProducts(deps: AuctionDeps): Promise<{ byItem: Map<number, Recipe[]>; note?: string }> {
  const all = Promise.all(
    crafters(deps).map((w) =>
      lookup(deps, w).then(
        (recipes) => ({ ok: true, recipes }),
        () => ({ ok: false, recipes: [] as Recipe[] }),
      ),
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((res) => {
    timer = setTimeout(() => res("timeout"), deps.guardMs ?? GUARD_MS);
  });
  try {
    const r = await Promise.race([all, timeout]);
    if (r === "timeout") return { byItem: new Map(), note: RECIPES_NOTE };
    const byItem = new Map<number, Recipe[]>();
    const seen = new Set<number>();
    for (const { recipes } of r) {
      for (const rec of recipes) {
        if (rec.craftedItemId === undefined || rec.reagents.length === 0 || seen.has(rec.recipeId)) continue;
        seen.add(rec.recipeId);
        const list = byItem.get(rec.craftedItemId) ?? [];
        list.push(rec);
        byItem.set(rec.craftedItemId, list);
      }
    }
    return r.every((x) => x.ok) ? { byItem } : { byItem, note: RECIPES_NOTE };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The craft cost of one unit of each sold item at one house on its sale day: each recipe's reagents at that day's median
 * (a reagent with none uses its vendor price when above 0, marked vendorEstimated; else it is missing), divided by the
 * units the recipe makes. The cheapest complete recipe wins; with none complete, the one missing the fewest reagents.
 * Keyed `${itemId}|${dayMs}` with dayMs the start of the UTC day, as costSales asks.
 */
async function craftCosts(
  deps: AuctionDeps,
  house: number,
  byItem: Map<number, Recipe[]>,
  sales: Outcome[],
  vendor: Map<number, number | undefined>,
): Promise<Map<string, CraftCost>> {
  const out = new Map<string, CraftCost>();
  const vendorPrice = async (id: number) => {
    if (!vendor.has(id)) vendor.set(id, await deps.items.vendorPrice(id).catch(() => undefined));
    return vendor.get(id);
  };
  for (const s of sales) {
    if (!s.invoice || s.itemId === null) continue;
    const recipes = byItem.get(s.itemId);
    if (!recipes) continue;
    const day = Math.floor(s.sentMs / DAY) * DAY;
    const key = `${s.itemId}|${day}`;
    if (out.has(key)) continue;
    const reagentKeys = [...new Set(recipes.flatMap((r) => r.reagents.map((x) => String(x.itemId))))];
    const medians = deps.store.dayMedians(house, reagentKeys, day);
    let best: CraftCost | undefined;
    for (const r of recipes) {
      let cost = 0;
      const missing: string[] = [];
      const vendorEstimated: string[] = [];
      for (const x of r.reagents) {
        const m = medians.get(String(x.itemId));
        if (m !== undefined) {
          cost += m * x.quantity;
          continue;
        }
        const v = await vendorPrice(x.itemId);
        if (v !== undefined && v > 0) {
          cost += v * x.quantity;
          vendorEstimated.push(x.name);
        } else missing.push(x.name);
      }
      const c: CraftCost = { cost: missing.length > 0 ? null : cost / (r.craftedQty || 1), missing, vendorEstimated, recipe: r.name };
      const better =
        !best ||
        (c.cost !== null && (best.cost === null || c.cost < best.cost)) ||
        (c.cost === null && best.cost === null && c.missing.length < best.missing.length);
      if (better) best = c;
    }
    if (best) out.set(key, best);
  }
  return out;
}

const MONEY_FIELDS = [
  "gross", "ah_cut", "net_received", "spent", "deposits_lost", "estimated_cost", "estimated_profit", "no_cost_proceeds",
] as const;

function formatTotals(t: LedgerTotals): Record<string, unknown> {
  const out: Record<string, unknown> = { ...t };
  for (const k of MONEY_FIELDS) out[k] = fmt.money(t[k]);
  out.share_sold = t.share_sold === null ? null : Math.round(t.share_sold * 100) / 100;
  return out;
}

/** One row per item and cost method, with known and unknown costs never summed together. Highest proceeds first. */
function itemRows(costed: CostedSale[]): Record<string, unknown>[] {
  type Acc = {
    name: string; id: number | null; method: CostedSale["method"]; known: boolean; sold: number; proceeds: number;
    cost: number; partial: Set<string>; vendor: Set<string>; recipes: Set<string>;
  };
  const rows = new Map<string, Acc>();
  for (const s of costed) {
    const known = s.cost !== null;
    const key = JSON.stringify([s.itemName.toLowerCase(), s.method, known]);
    let a = rows.get(key);
    if (!a) {
      a = { name: s.itemName, id: null, method: s.method, known, sold: 0, proceeds: 0, cost: 0, partial: new Set(), vendor: new Set(), recipes: new Set() };
      rows.set(key, a);
    }
    a.id ??= s.itemId;
    a.sold += s.count;
    a.proceeds += s.proceeds;
    if (s.cost !== null) a.cost += s.cost;
    for (const x of s.costPartial ?? []) a.partial.add(x);
    for (const x of s.vendorEstimated ?? []) a.vendor.add(x);
    if (s.recipe) a.recipes.add(s.recipe);
  }
  return [...rows.values()]
    .sort((a, b) => b.proceeds - a.proceeds || a.name.localeCompare(b.name))
    .map((a) => ({
      name: a.name,
      id: a.id,
      sold: a.sold,
      proceeds: fmt.money(a.proceeds),
      cost_method: a.method,
      estimated_cost: a.known ? fmt.money(a.cost) : null,
      estimated_profit: a.known ? fmt.money(a.proceeds - a.cost) : null,
      ...(a.partial.size > 0 ? { cost_partial: [...a.partial] } : {}),
      ...(a.vendor.size > 0 ? { vendor_estimated: [...a.vendor] } : {}),
      ...(a.recipes.size > 0 ? { recipe: [...a.recipes].join(", ") } : {}),
    }));
}

type Named = { itemId: number | null; itemName: string };

/** An id (or digits) matches the item id; a name matches the name ignoring case, or the id `items.find` gives for it. */
async function itemMatcher(deps: AuctionDeps, item: number | string | undefined): Promise<(x: Named) => boolean> {
  if (item === undefined) return () => true;
  if (typeof item === "number" || /^\d+$/.test(item.trim())) {
    const id = Number(typeof item === "number" ? item : item.trim());
    return (x) => x.itemId === id;
  }
  const name = item.trim().toLowerCase();
  let id: number | undefined;
  try {
    const [hit] = await deps.items.find(item, 1);
    if (hit && hit.name.toLowerCase() === name) id = hit.id;
  } catch {
    /* match by name only */
  }
  return (x) => x.itemName.toLowerCase() === name || (id !== undefined && x.itemId === id);
}

export interface SalesRecordArgs {
  days?: number;
  item?: number | string;
  character?: string;
  group_by?: GroupBy;
}

export async function getSalesRecord(deps: AuctionDeps, args: SalesRecordArgs): Promise<unknown> {
  const { store, items } = deps;
  const now = Date.now();
  const days = args.days ?? 7;
  const from = now - days * DAY;
  const groupBy = args.group_by ?? "item";
  const record = await userRecord(deps, now);
  const wantItem = await itemMatcher(deps, args.item);
  const who = args.character?.trim().toLowerCase();
  const wantWho = (character: string) => !who || character.toLowerCase() === who;
  const keep = (x: Named & { character: string; sentMs: number }) => x.sentMs >= from && wantWho(x.character) && wantItem(x);

  const conf = configured(deps);
  const seen = store.sales.characters();
  const display = (account: string, name: string) => {
    const surname = surnameFor(account, name, conf, seen);
    return surname ? `${name} ${surname}` : name;
  };
  const named = <T extends { account: string; character: string }>(x: T): T => ({ ...x, character: display(x.account, x.character) });

  const sold = record.outcomes.filter((o) => o.kind === "sold");
  const shownSold = sold.filter(keep);
  const shownOther = record.outcomes.filter((o) => o.kind !== "sold" && keep(o));
  const shownBought = record.purchases.filter(keep);

  const notes: string[] = [];
  const views = store.sales.owned();
  if (views.length === 0) notes.push(NO_OWNED_NOTE);
  // Recipes are looked up only when a shown sale could be a craft.
  const known = shownSold.some((s) => s.invoice && s.itemId !== null) ? await knownProducts(deps) : { byItem: new Map<number, Recipe[]>() };
  if (known.note) notes.push(known.note);
  notes.push(PROFIT_NOTE);

  let houseInfo: { id: number; name: string }[] = [];
  try {
    houseInfo = (await resolveHouses(deps.api, store, deps.cfg, deps.defaultCharacter)).all;
  } catch {
    /* names are informational */
  }
  const houseOut = (id: number) => ({ id, name: houseInfo.find((h) => h.id === id)?.name ?? `house ${id}` });

  const houseIds = [...new Set([...shownSold, ...shownOther, ...shownBought].map((x) => x.house))].sort((a, b) => a - b);
  const vendor = new Map<number, number | undefined>();
  const houses: unknown[] = [];
  for (const h of houseIds) {
    const crafts = await craftCosts(deps, h, known.byItem, shownSold.filter((s) => s.house === h), vendor);
    // Costed per house of the sale, so flips stay within one market. The house's whole record takes part, so the
    // purchases a flip consumes are the same ones whatever the window or filter (any cut-off can shift a chain of
    // consumption). Craft costs exist only for the shown sales; any other sale comes out "none", which is harmless
    // because crafts never consume purchases, and it is not shown.
    const costed = costSales(
      sold.filter((s) => s.house === h),
      record.purchases.filter((p) => p.house === h),
      (itemId, dayMs) => crafts.get(`${itemId}|${dayMs}`),
    );
    const c = costed.filter(keep).map(named);
    const o = shownOther.filter((x) => x.house === h).map(named);
    const p = shownBought.filter((x) => x.house === h).map(named);
    const { totals, groups } = ledger(c, o, p, groupBy);
    houses.push({
      house: houseOut(h),
      totals: formatTotals(totals),
      groups: groups.map((g) => ({ key: g.key, totals: formatTotals(g.totals), methods: g.methods })),
      items: itemRows(c),
    });
  }

  const characters = new Set<string>();
  for (const x of [...shownSold, ...shownOther, ...shownBought]) characters.add(display(x.account, x.character));
  const openListings: unknown[] = [];
  for (const v of views) {
    if (!wantWho(v.character)) continue;
    const listings: unknown[] = [];
    for (const it of v.items) {
      const name = await items.name(it.itemId);
      if (!wantItem({ itemId: it.itemId, itemName: name })) continue;
      listings.push({
        name,
        id: it.itemId,
        quantity: it.quantity,
        buyout: it.buyout === null ? null : fmt.money(it.buyout),
        bid: it.bid === null ? null : fmt.money(it.bid),
        time_left_min: it.timeLeftS === null ? null : Math.round(it.timeLeftS / 60),
        status: it.status === 0 ? "active" : it.status === 1 ? "sold" : it.status,
      });
    }
    const character = display(v.account, v.character);
    characters.add(character);
    openListings.push({
      character,
      house: houseOut(v.house),
      as_of: iso(v.atMs),
      age_min: Math.max(0, Math.floor((now - v.atMs) / 60_000)),
      listings,
    });
  }

  return { days, characters: [...characters].sort(), houses, open_listings: openListings, notes };
}

export function registerSalesTools(tool: ToolFn, deps: AuctionDeps): void {
  tool(
    "get_sales_record",
    "Your own auction record from the in-game addon: what you sold and bought, AH cut, deposits lost, estimated cost (flip: what you paid; craft: reagents at that day's median; otherwise no known cost) and estimated profit, per item, day or character, per house; the share of your listings that sold, median time to sell, and your open listings.",
    {
      days: z.number().int().min(1).optional().describe("Days back (default 7)"),
      item: z.union([z.number().int(), z.string()]).optional().describe("Only this item: an id or a name"),
      character: z.string().optional().describe("Only this character, by first name (default: all your characters)"),
      group_by: z.enum(["item", "day", "character"]).optional().describe("Group the totals by item, day or character (default item)"),
    },
    async (a) => getSalesRecord(deps, a),
  );
}
