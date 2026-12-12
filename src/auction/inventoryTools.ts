import { z } from "zod";
import * as fmt from "../format.js";
import type { ToolFn } from "../toolkit.js";
import { characterDisplay, itemMatcher } from "./salesTools.js";
import { loadSuffixes, variantLabel } from "./suffixes.js";
import type { AuctionDeps } from "./tools.js";

export const BAGS_NOTE = "bags are as of each character's last /reload or logout; bank as of their last bank visit";
export const VALUE_NOTE =
  "value: each stack at the latest median on that character's faction house; items with no price there are counted in unpriced_items, never as 0";
export const EMPTY_NOTE = "update the addon (npm run install-addon), log in on each character, and /reload; open the bank once to record it";

export interface InventoryArgs {
  item?: number | string;
  character?: string;
  location?: "bags" | "bank";
  limit?: number;
}

type Where = { character: string; account?: string; location: string; count: number; raw: number | null };

/** What the user's characters carry: per character and location, valued at the latest median on each one's own house. */
export async function getInventory(deps: AuctionDeps, args: InventoryArgs): Promise<unknown> {
  const { store, items } = deps;
  const all = store.sales.inventory();
  if (all.length === 0) return { status: "no inventory yet", notes: [EMPTY_NOTE] };

  const now = Date.now();
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 500);
  const who = args.character?.trim().toLowerCase();
  const display = characterDisplay(deps);
  const shown_ = (v: { account: string; character: string }) => display(v.account, v.character);
  // A display name shared by several accounts still needs the account to tell the rows apart.
  const accountsOf = new Map<string, Set<string>>();
  for (const v of all) {
    const d = shown_(v);
    if (!accountsOf.has(d)) accountsOf.set(d, new Set());
    accountsOf.get(d)!.add(v.account);
  }
  const who_ = (v: { account: string; character: string }) => {
    const d = shown_(v);
    return { character: d, ...((accountsOf.get(d)?.size ?? 0) > 1 ? { account: v.account } : {}) };
  };
  const known = [...new Set(all.map(shown_))].sort((a, b) => a.localeCompare(b));
  const byWho = all.filter((v) => !who || v.character.toLowerCase() === who || shown_(v).toLowerCase() === who);
  const views = byWho.filter((v) => !args.location || v.location === args.location);

  const ids = [...new Set(views.flatMap((v) => v.items.map((i) => i.itemId)))];
  const names = ids.length > 0 ? await items.names(ids) : new Map<number, string>();
  const nameOf = (id: number) => names.get(id) ?? `Item ${id}`;
  const wanted = await itemMatcher(deps, args.item);
  const suffixes = loadSuffixes(store);

  const medians = new Map<number, Map<string, number>>();
  for (const house of new Set(views.map((v) => v.house))) {
    const keys = [...new Set(views.filter((v) => v.house === house).flatMap((v) => v.items.map((i) => i.itemKey)))];
    const m = new Map<string, number>();
    for (const [k, row] of store.latest(house, keys)) m.set(k, row.median);
    medians.set(house, m);
  }

  type Acc = { itemId: number; itemKey: string; total: number; where: Where[] };
  const byKey = new Map<string, Acc>();
  for (const v of views) {
    for (const i of v.items) {
      if (!wanted({ itemId: i.itemId, itemName: nameOf(i.itemId) })) continue;
      const median = medians.get(v.house)?.get(i.itemKey);
      const raw = median !== undefined && median > 0 ? i.count * median : null;
      let a = byKey.get(i.itemKey);
      if (!a) byKey.set(i.itemKey, (a = { itemId: i.itemId, itemKey: i.itemKey, total: 0, where: [] }));
      a.total += i.count;
      a.where.push({ ...who_(v), location: v.location, count: i.count, raw });
    }
  }

  const rows = [...byKey.values()].map((a) => {
    const priced = a.where.filter((w) => w.raw !== null);
    const sum = priced.reduce((s, w) => s + (w.raw as number), 0);
    return { a, sum: priced.length > 0 ? sum : null, unpriced: priced.length < a.where.length };
  });
  rows.sort((x, y) => {
    if ((x.sum === null) !== (y.sum === null)) return x.sum === null ? 1 : -1;
    return (y.sum ?? 0) - (x.sum ?? 0) || nameOf(x.a.itemId).localeCompare(nameOf(y.a.itemId));
  });
  const shown = rows.slice(0, limit);
  const version = (k: string) => {
    const v = variantLabel(k, suffixes);
    return v === "base" ? {} : { version: v };
  };
  const shownSum = shown.some((r) => r.sum !== null) ? shown.reduce((s, r) => s + (r.sum ?? 0), 0) : null;
  const notes = [BAGS_NOTE, VALUE_NOTE];
  if (args.character && byWho.length === 0) notes.push(`no snapshot for character "${args.character}"; known: ${known.join(", ")}`);
  else if (args.location && views.length === 0) notes.push(`no snapshot for location "${args.location}"; known: ${known.join(", ")}`);
  else if (args.item !== undefined && args.item !== "" && rows.length === 0) notes.push(`no "${args.item}" in any bags or bank`);

  return {
    snapshots: views.map((v) => ({
      ...who_(v),
      location: v.location,
      house: v.house,
      as_of: new Date(v.atMs).toISOString(),
      age_hours: Math.round((Math.max(0, now - v.atMs) / 3_600_000) * 10) / 10,
    })),
    items: shown.map((r) => ({
      item_id: r.a.itemId,
      item_key: r.a.itemKey,
      name: nameOf(r.a.itemId),
      ...version(r.a.itemKey),
      total: r.a.total,
      total_value: r.sum === null ? null : fmt.money(r.sum),
      where: r.a.where.map((w) => ({ character: w.character, ...(w.account ? { account: w.account } : {}), location: w.location, count: w.count, value: w.raw === null ? null : fmt.money(w.raw) })),
    })),
    ...(rows.length > shown.length ? { truncated: true } : {}),
    total_value: shownSum === null ? null : fmt.money(shownSum),
    unpriced_items: shown.filter((r) => r.unpriced).length,
    notes,
  };
}

export function registerInventoryTools(tool: ToolFn, deps: AuctionDeps): void {
  tool(
    "get_inventory",
    "Your characters' bags and bank from the in-game addon: counts per character and location, how old each snapshot is, and what each stack is worth at the latest median on that character's faction house.",
    {
      item: z.union([z.number().int(), z.string()]).optional().describe("Only this item: an id or a name"),
      character: z.string().optional().describe("Only this character, by first name or full name (default: all your characters)"),
      location: z.enum(["bags", "bank"]).optional().describe("Only bags or only bank (default: both)"),
      limit: z.number().int().min(1).max(500).optional().describe("Most items to list (default 50)"),
    },
    async (a) => getInventory(deps, a),
  );
}
