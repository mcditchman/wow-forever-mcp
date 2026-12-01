import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuctionStore } from "./store.js";
import type { AuctionDeps } from "./tools.js";
import type { Recipe } from "./recipes.js";
import type { MailRow, OwnedRow, PostRow } from "./salesStore.js";
import { getMarketReport, getSalesRecord, resetSalesGuard } from "./salesTools.js";
import { LEFT_LABEL } from "./leftAh.js";
import type { Comparison, LeftCounts } from "./leftAh.js";
import * as fmt from "../format.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const INDEX = { auctions: [{ id: 110, name: "Alliance Auction House" }, { id: 111, name: "Horde Auction House" }] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Start of the UTC day two days ago: every sale below happens on it (or the day after) at noon. */
const D = Math.floor(Date.now() / DAY) * DAY - 2 * DAY;
const NOON = D + 12 * HOUR;
const PROFIT_NOTE = "profit uses market value at the time of sale; sales with no known cost are counted apart, never as free";
const RECIPE_NOTE = "recipes still loading or unavailable; crafted items show no known cost";
const OWNED_NOTE = "no owned-listings view yet: open the AH's Auctions tab";

function mail(over: Partial<MailRow> = {}): MailRow {
  return {
    account: "acc", character: "Hero", kind: "sold", itemName: "Copper Bar", count: 10, money: 950, sentMs: NOON, house: 110,
    itemId: null, link: null, other: null, bid: null, buyout: 1000, deposit: null, cut: 50, invoice: true, firstSeenMs: NOON,
    ...over,
  };
}

function post(over: Partial<PostRow> = {}): PostRow {
  return {
    postId: "p1", account: "acc", character: "Hero", house: 110, atMs: NOON - 2 * HOUR, itemId: 2840, itemKey: "2840",
    itemName: "Copper Bar", link: "|Hitem:2840|h", quantity: 10, unitPrice: 100, duration: 2, deposit: 20, auctionId: null,
    commodity: true, ...over,
  };
}

const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  recipeId: 1,
  name: "Copper Rod",
  craftedItemId: 900,
  craftedQty: 1,
  reagents: [{ itemId: 500, name: "Reagent 500", quantity: 1 }],
  ...over,
});

interface SetupOpts {
  recipes?: Recipe[];
  allKnown?: (who: { name: string; surname: string }) => Promise<Recipe[]>;
  vendor?: Record<number, number>;
  find?: Record<string, { id: number; name: string }[]>;
  guardMs?: number;
}

function setup(o: SetupOpts = {}) {
  resetSalesGuard();
  const dir = mkdtempSync(join(tmpdir(), "sales-tools-"));
  const store = new AuctionStore(join(dir, "a.db"));
  const api = { defaultRegion: "us", get: async (p: string) => (p.includes("auctions/index") ? INDEX : {}) } as any;
  const cfg = { dbPath: "", houses: [110, 111], hourlyDays: 14, dailyDays: 0, pollMinutes: 30, collect: false } as any;
  const allKnownCalls: string[] = [];
  const book = {
    allKnown:
      o.allKnown ??
      (async (who: { name: string; surname: string }) => {
        allKnownCalls.push(`${who.name} ${who.surname}`);
        return o.recipes ?? [];
      }),
  };
  const items = {
    names: async (ids: number[]) => new Map(ids.map((i) => [i, `Item ${i}`])),
    name: async (i: number) => `Item ${i}`,
    vendorPrice: async (i: number) => o.vendor?.[i],
    find: async (q: string) => o.find?.[q] ?? [],
  } as any;
  const deps = {
    api, store, cfg, cacheDir: dir, items, recipes: book, guardMs: o.guardMs ?? 1000,
    defaultCharacter: { name: "Hero", surname: "Main" },
    characters: [{ name: "Hero", surname: "Main" }],
  } as unknown as AuctionDeps;
  return { store, deps, allKnownCalls };
}

/** One hourly snapshot per entry: [at, { itemId: median }]. */
function prices(store: AuctionStore, house: number, snaps: [number, Record<number, number>][]) {
  for (const [at, medians] of snaps) {
    store.saveSnapshot(house, "main", at, {
      items: Object.entries(medians).map(([id, m]) => ({ itemKey: id, itemId: Number(id), low: m, median: m, quantity: 10, listings: 1 })),
      ladders: new Map(),
    });
  }
}

const owned = (auctionId: number, itemId: number): OwnedRow => ({
  auctionId, itemId, itemKey: String(itemId), quantity: 5, buyout: 1200, bid: null, timeLeftS: 7200, status: 0,
});

test("groups per house of the sale and names alts", async () => {
  const { store, deps } = setup();
  store.sales.noteCharacter("acc", "Alt", "Second", NOON);
  store.sales.savePost(post());
  // The alt's post is at the Horde house; its mail says 110 (the character's faction house), but the post wins.
  store.sales.savePost(post({ postId: "p2", character: "Alt", house: 111 }));
  store.sales.saveMailRead("acc", [mail(), mail({ character: "Alt", buyout: 3000, cut: 150, money: 2850 })]);
  store.sales.saveMailRead("acc", [mail({ kind: "bought", character: "Alt", itemName: "Linen Cloth", count: 5, money: 0, buyout: 400, cut: null, house: 111, invoice: true })]);
  store.sales.replaceOwned("acc", "Hero", 110, Date.now() - 5 * 60_000, [owned(77, 2840)]);
  store.sales.replaceOwned("acc", "Alt", 111, Date.now() - 30 * 60_000, []);

  const r: any = await getSalesRecord(deps, { group_by: "character" });
  assert.equal(r.days, 7);
  assert.deepEqual(r.characters, ["Alt Second", "Hero Main"]);
  assert.deepEqual(r.houses.map((h: any) => h.house), [
    { id: 110, name: "Alliance Auction House" },
    { id: 111, name: "Horde Auction House" },
  ]);
  const [a, h] = r.houses;
  assert.equal(a.totals.sales, 1);
  assert.equal(a.totals.gross, "0g 10s 0c");
  assert.equal(a.totals.ah_cut, "0g 0s 50c");
  assert.equal(a.totals.net_received, "0g 9s 50c");
  assert.equal(a.totals.median_time_to_sell_ms, 2 * HOUR);
  assert.deepEqual(a.groups.map((g: any) => g.key), ["Hero Main"]);
  assert.equal(h.totals.gross, "0g 30s 0c");
  assert.equal(h.totals.spent, "0g 4s 0c");
  assert.deepEqual(h.groups.map((g: any) => g.key), ["Alt Second"]);
  assert.equal(h.items[0].name, "Copper Bar");
  assert.equal(h.items[0].id, 2840);
  assert.equal(h.items[0].cost_method, "none");
  assert.equal(h.items[0].estimated_cost, null);

  assert.equal(r.open_listings.length, 2);
  const [alt, hero] = r.open_listings;
  assert.equal(alt.character, "Alt Second");
  assert.deepEqual(alt.house, { id: 111, name: "Horde Auction House" });
  assert.deepEqual(alt.listings, []);
  assert.equal(alt.age_min, 30);
  assert.equal(hero.character, "Hero Main");
  assert.equal(hero.age_min, 5);
  assert.deepEqual(hero.listings, [
    { name: "Item 2840", id: 2840, quantity: 5, buyout: "0g 12s 0c", bid: null, time_left_min: 120, status: "active" },
  ]);
  assert.deepEqual(r.notes, [PROFIT_NOTE]);

  const one: any = await getSalesRecord(deps, { character: "alt" });
  assert.deepEqual(one.characters, ["Alt Second"]);
  assert.deepEqual(one.houses.map((x: any) => x.house.id), [111]);
  assert.deepEqual(one.open_listings.map((x: any) => x.character), ["Alt Second"]);
});

test("a sale with no post still counts and takes its id from the name", async () => {
  const { store, deps } = setup({
    find: { "Linen Cloth": [{ id: 2589, name: "Linen Cloth" }], "Rough Stone": [{ id: 2835, name: "Rough Stone Chunk" }] },
  });
  store.sales.saveMailRead("acc", [
    mail({ itemName: "Linen Cloth", count: 20, buyout: 2000, cut: 100, money: 1900 }),
    mail({ itemName: "Rough Stone", count: 5, buyout: 500, cut: 25, money: 475 }),
  ]);
  const r: any = await getSalesRecord(deps, {});
  assert.equal(r.houses.length, 1);
  const h = r.houses[0];
  assert.equal(h.totals.sales, 2);
  assert.equal(h.totals.sold, 25);
  assert.equal(h.totals.median_time_to_sell_ms, null);
  const linen = h.items.find((i: any) => i.name === "Linen Cloth");
  assert.equal(linen.id, 2589);
  assert.equal(linen.sold, 20);
  assert.equal(linen.proceeds, "0g 19s 0c");
  assert.equal(linen.cost_method, "none");
  // The found name is not the mail's name: no id.
  assert.equal(h.items.find((i: any) => i.name === "Rough Stone").id, null);
  assert.deepEqual(r.open_listings, []);
  assert.deepEqual(r.notes, [OWNED_NOTE, PROFIT_NOTE]);
});

test("a crafted sale uses that day's medians; a reagent with no median and no vendor price makes it partial", async () => {
  const { store, deps } = setup({
    recipes: [
      recipe({ recipeId: 1, name: "Rod", craftedItemId: 900, reagents: [{ itemId: 500, name: "Reagent 500", quantity: 1 }, { itemId: 501, name: "Reagent 501", quantity: 1 }] }),
      // Two recipes make 901: three 500 for two (150 each on the sale day) and five 500 for one (500 each). The cheaper wins.
      recipe({ recipeId: 2, name: "Pair of Bolts", craftedItemId: 901, craftedQty: 2, reagents: [{ itemId: 500, name: "Reagent 500", quantity: 3 }] }),
      recipe({ recipeId: 3, name: "Big Bolt", craftedItemId: 901, craftedQty: 1, reagents: [{ itemId: 500, name: "Reagent 500", quantity: 5 }] }),
    ],
  });
  prices(store, 110, [[D + HOUR, { 500: 100 }], [D + DAY + HOUR, { 500: 1000 }]]);
  store.sales.savePost(post({ postId: "a", itemId: 900, itemKey: "900", itemName: "Rod", quantity: 1 }));
  store.sales.savePost(post({ postId: "b", itemId: 901, itemKey: "901", itemName: "Bolt", quantity: 4 }));
  store.sales.saveMailRead("acc", [
    mail({ itemName: "Rod", count: 1, buyout: 5000, cut: 250, money: 4750 }),
    mail({ itemName: "Bolt", count: 4, buyout: 2000, cut: 100, money: 1900 }),
  ]);
  const r: any = await getSalesRecord(deps, {});
  const h = r.houses[0];
  const rod = h.items.find((i: any) => i.name === "Rod");
  assert.equal(rod.cost_method, "mats");
  assert.equal(rod.estimated_cost, null);
  assert.equal(rod.estimated_profit, null);
  assert.deepEqual(rod.cost_partial, ["Reagent 501"]);
  assert.equal(rod.recipe, "Rod");
  const bolt = h.items.find((i: any) => i.name === "Bolt");
  assert.equal(bolt.cost_method, "mats");
  assert.equal(bolt.recipe, "Pair of Bolts");
  assert.equal(bolt.estimated_cost, "0g 6s 0c"); // 4 x 150, at the sale day's median (not the next day's 1000)
  assert.equal(bolt.estimated_profit, "0g 13s 0c");
  assert.equal(bolt.cost_partial, undefined);
  assert.equal(h.totals.no_cost_sales, 1);
  assert.equal(h.totals.no_cost_proceeds, "0g 47s 50c");
  assert.equal(h.totals.cost_known_sales, 1);
  assert.equal(h.totals.estimated_cost, "0g 6s 0c");
  assert.deepEqual(r.notes, [OWNED_NOTE, PROFIT_NOTE]);
});

test("a vendor reagent uses Blizzard's purchase price", async () => {
  const { store, deps } = setup({
    recipes: [recipe({ craftedItemId: 902, name: "Oil", reagents: [{ itemId: 500, name: "Reagent 500", quantity: 1 }, { itemId: 502, name: "Vial", quantity: 2 }] })],
    vendor: { 502: 25 },
  });
  prices(store, 110, [[D + HOUR, { 500: 100 }]]);
  store.sales.savePost(post({ itemId: 902, itemKey: "902", itemName: "Oil", quantity: 1 }));
  store.sales.saveMailRead("acc", [mail({ itemName: "Oil", count: 1, buyout: 1000, cut: 50, money: 950 })]);
  const r: any = await getSalesRecord(deps, {});
  const oil = r.houses[0].items[0];
  assert.equal(oil.cost_method, "mats");
  assert.equal(oil.estimated_cost, "0g 1s 50c");
  assert.equal(oil.estimated_profit, "0g 8s 0c");
  assert.deepEqual(oil.vendor_estimated, ["Vial"]);
  assert.equal(oil.cost_partial, undefined);
});

test("recipes still loading gives the note and no known cost", async () => {
  let calls = 0;
  const { store, deps } = setup({
    guardMs: 10,
    allKnown: async () => {
      calls++;
      await sleep(150);
      return [recipe()];
    },
  });
  prices(store, 110, [[D + HOUR, { 500: 100 }]]);
  store.sales.savePost(post({ itemId: 900, itemKey: "900", itemName: "Rod", quantity: 1 }));
  store.sales.saveMailRead("acc", [mail({ itemName: "Rod", count: 1, buyout: 1000, cut: 50, money: 950 })]);
  const first: any = await getSalesRecord(deps, {});
  assert.equal(first.houses[0].items[0].cost_method, "none");
  assert.equal(first.houses[0].totals.no_cost_sales, 1);
  assert.deepEqual(first.notes, [OWNED_NOTE, RECIPE_NOTE, PROFIT_NOTE]);
  // The lookup kept running: the next call finds it done, without starting another.
  await sleep(200);
  const second: any = await getSalesRecord(deps, {});
  assert.equal(second.houses[0].items[0].cost_method, "mats");
  assert.equal(second.houses[0].items[0].estimated_cost, "0g 1s 0c");
  assert.deepEqual(second.notes, [OWNED_NOTE, PROFIT_NOTE]);
  assert.equal(calls, 1);
});

test("the item filter and group_by day", async () => {
  const { store, deps } = setup();
  store.sales.saveMailRead("acc", [
    mail({ itemName: "Copper Bar", itemId: 2840 }),
    mail({ itemName: "Copper Bar", itemId: 2840, sentMs: NOON + DAY, buyout: 2000, cut: 100, money: 1900 }),
    mail({ itemName: "Tin Bar", itemId: 3576 }),
    mail({ itemName: "Copper Bar", itemId: 2840, sentMs: NOON - 10 * DAY }), // outside the 7-day window
  ]);
  const r: any = await getSalesRecord(deps, { item: "copper bar", group_by: "day" });
  const h = r.houses[0];
  assert.equal(h.totals.sales, 2);
  assert.deepEqual(h.items.map((i: any) => i.name), ["Copper Bar"]);
  assert.deepEqual(
    h.groups.map((g: any) => [g.key, g.totals.gross]),
    [
      [new Date(D).toISOString().slice(0, 10), "0g 10s 0c"],
      [new Date(D + DAY).toISOString().slice(0, 10), "0g 20s 0c"],
    ],
  );
  const byId: any = await getSalesRecord(deps, { item: 3576 });
  assert.deepEqual(byId.houses[0].items.map((i: any) => i.name), ["Tin Bar"]);
  const longer: any = await getSalesRecord(deps, { item: "2840", days: 30 });
  assert.equal(longer.houses[0].totals.sales, 3);
});

test("a flip costs the same whatever the window: the whole record takes part", async () => {
  const { store, deps } = setup();
  const t0 = Math.floor((Date.now() - HOUR) / 1000) * 1000;
  const at = (d: number) => t0 + d * DAY;
  // Purchases at days -30 (100) and -20 (200); sales at -22, -16 and -6. Over the whole record the -22 sale takes the
  // -30 purchase, the -16 sale the -20 one, and the -6 sale finds nothing within 14 days: no known cost.
  store.sales.saveMailRead("acc", [
    mail({ kind: "bought", itemName: "Copper Bar", count: 10, money: 0, buyout: 100, cut: null, sentMs: at(-30) }),
    mail({ kind: "bought", itemName: "Copper Bar", count: 10, money: 0, buyout: 200, cut: null, sentMs: at(-20) }),
    mail({ itemId: 2840, sentMs: at(-22) }),
    mail({ itemId: 2840, sentMs: at(-16) }),
    mail({ itemId: 2840, sentMs: at(-6) }),
  ]);
  const week: any = await getSalesRecord(deps, { days: 7 });
  const month: any = await getSalesRecord(deps, { days: 40 });
  assert.equal(week.houses[0].totals.sales, 1);
  assert.deepEqual(
    week.houses[0].items.map((i: any) => [i.cost_method, i.estimated_cost]),
    [["none", null]],
  );
  const none = month.houses[0].items.find((i: any) => i.cost_method === "none");
  assert.equal(none.sold, 10);
  assert.equal(month.houses[0].totals.cost_known_sales, 2);
  assert.equal(month.houses[0].totals.estimated_cost, "0g 3s 0c");
});

/** One hourly snapshot per entry: [at, itemId, median, quantity]. */
function series(store: AuctionStore, house: number, rows: [number, number, number, number][]) {
  for (const [at, id, m, q] of rows) {
    store.saveSnapshot(house, "main", at, {
      items: [{ itemKey: String(id), itemId: id, low: m - 10, median: m, quantity: q, listings: 1 }],
      ladders: new Map(),
    });
  }
}

const leftCmp = (gapS: number, perKey: Record<string, Partial<LeftCounts>>): Comparison => ({
  gapS,
  perKey: new Map(
    Object.entries(perKey).map(([k, c]) => [k, { earlyQty: 0, earlyListings: 0, earlyCheapQty: 0, lateQty: 0, lateListings: 0, partialQty: 0, prevQty: 0, ...c }]),
  ),
  check: new Map(),
});

test("a report of two items", async () => {
  const { store, deps } = setup();
  const t0 = Math.floor((Date.now() - 3 * HOUR) / 1000) * 1000;
  const d0 = Math.floor(t0 / DAY) * DAY - 3 * DAY;
  // 2840: three days at 100, 150, 120 (quantity 10, 30, 20); 3000: one day only.
  series(store, 110, [
    [d0 + HOUR, 2840, 100, 10],
    [d0 + DAY + HOUR, 2840, 150, 30],
  ]);
  store.saveSnapshot(110, "main", d0 + 2 * DAY + HOUR, {
    items: [
      { itemKey: "2840", itemId: 2840, low: 110, median: 120, quantity: 20, listings: 1 },
      { itemKey: "3000", itemId: 3000, low: 490, median: 500, quantity: 5, listings: 1 },
    ],
    ladders: new Map(),
  });
  store.saveLeftInterval(110, "main", d0 + 2 * DAY + HOUR, [], "first");
  store.saveLeftInterval(110, "main", d0 + 2 * DAY + 2 * HOUR, [], leftCmp(3600, { "2840": { earlyQty: 10, earlyListings: 2, earlyCheapQty: 4, partialQty: 2, lateListings: 2 } }));
  const r: any = await getMarketReport(deps, { items: [2840, 3000, 777777, "nothing here"], days: 30, house: 110 });
  assert.equal(r.left_label, LEFT_LABEL);
  const a = r.items[0];
  assert.deepEqual(
    [a.name, a.id, a.low_now, a.median_now, a.median_start, a.change, a.daily_median_min, a.daily_median_max, a.avg_daily_quantity],
    ["Item 2840", 2840, fmt.money(110), fmt.money(120), fmt.money(100), "+20%", fmt.money(100), fmt.money(150), 20],
  );
  assert.equal(a.left_per_day, 288);
  assert.equal(a.cheap_left_per_day, 96);
  assert.equal(a.left_share, 0.5);
  assert.equal(a.left_days, 1);
  const b = r.items[1];
  assert.equal(b.change, "+0%");
  assert.equal(b.left_per_day, 0); // covered, nothing left
  assert.deepEqual(r.items[2], { name: "Item 777777", id: 777777, status: "no data yet for this item" });
  assert.deepEqual(r.items[3], { input: "nothing here", status: "not_found" });
  assert.deepEqual(r.totals, { items: 4, with_data: 2, rising: 1, falling: 0, median_change: "+10%", left_per_day_sum: 288 });
});

test("26 items is an error", async () => {
  const { deps } = setup();
  const r: any = await getMarketReport(deps, { items: Array.from({ length: 26 }, (_, i) => i + 1), house: 110 });
  assert.deepEqual(r, { error: "Up to 25 items per report; use search_items to pick them." });
});

test("an item with no left intervals has left_per_day null", async () => {
  const { store, deps } = setup();
  series(store, 110, [[Date.now() - 2 * HOUR, 2840, 100, 10]]);
  const r: any = await getMarketReport(deps, { items: [2840], house: 110 });
  assert.equal(r.items[0].left_per_day, null);
  assert.equal(r.items[0].cheap_left_per_day, null);
  assert.equal(r.items[0].left_share, null);
  assert.equal(r.items[0].left_days, null);
  assert.equal(r.totals.left_per_day_sum, 0);
});
