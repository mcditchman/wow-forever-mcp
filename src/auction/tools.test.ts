import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuctionStore } from "./store.js";
import { characterArg, findAuctionDeals, getItemPrices, getPriceHistory, registerAuctionTools, type AuctionDeps } from "./tools.js";
import { ItemNames } from "./items.js";

const INDEX = { auctions: [{ id: 113, name: "Horde Auction House" }, { id: 110, name: "Alliance Auction House" }] };
const IDX = "<sitemapindex><loc>https://zugzugdb.com/sitemap-item-1.xml</loc></sitemapindex>";
const ITEMS = "<urlset><loc>https://zugzugdb.com/item/2840/copper-bar</loc></urlset>";
function setup(hourlyDays = 14) {
  const dir = mkdtempSync(join(tmpdir(), "tools-"));
  const store = new AuctionStore(join(dir, "a.db"));
  const api = {
    get: async (path: string) => {
      if (path.includes("auctions/index")) return INDEX;
      return { name: "Copper Bar" };
    },
  } as any;
  const cfg = { dbPath: "", houses: [113], hourlyDays, dailyDays: 0, pollMinutes: 30, collect: false } as any;
  const items = new ItemNames(api, dir, { sitemap: async (u) => (u.endsWith("index.xml") ? IDX : ITEMS) });
  const deps = { api, store, cfg, cacheDir: dir, items } as unknown as AuctionDeps;
  return { store, deps };
}

test("get_item_prices with an empty store says no data yet and is not an error", async () => {
  const { deps } = setup();
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.match(JSON.stringify(r), /no data yet/);
  assert.equal(r.isError, undefined);
  assert.deepEqual(r.house, { id: 113, name: "Horde Auction House" });
});

test("get_item_prices formats low and median from a saved snapshot", async () => {
  const { deps, store } = setup();
  const at = Math.floor((Date.now() - 3_600_000) / 1000) * 1000; // hourly rows store whole seconds
  store.saveSnapshot(113, "main", at, {
    items: [{ itemKey: "2840", itemId: 2840, low: 1234, median: 25000, quantity: 40, listings: 5 }],
    ladders: new Map(),
  });
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  const it = r.items[0];
  assert.equal(it.name, "Copper Bar");
  assert.equal(it.low, "0g 12s 34c");
  assert.equal(it.median, "2g 50s 0c");
  assert.equal(it.quantity, 40);
  assert.equal(it.as_of, new Date(at).toISOString());
});

test("only one of name/surname is an error, not a silent switch to the default character", async () => {
  const { deps } = setup();
  for (const who of [{ name: "Thrall" }, { surname: "Hellscream" }]) {
    const r: any = await getItemPrices(deps, { items: [2840], house: 113, ...who });
    assert.match(r.error, /Provide both name and surname/);
    assert.equal(r.items, undefined);
  }
  assert.deepEqual(characterArg({ name: " A ", surname: "B" }), { who: { name: "A", surname: "B" } });
  assert.deepEqual(characterArg({}, { name: "D", surname: "C" }), { who: { name: "D", surname: "C" } });
  assert.deepEqual(characterArg({ name: "", surname: "" }), { who: undefined });
});

test("get_item_prices shows an item missing from the newest snapshot as not listed now, with its last-seen price", async () => {
  const { deps, store } = setup();
  const t = Math.floor((Date.now() - 2 * 3_600_000) / 1000) * 1000;
  const row = (itemKey: string, low: number) => ({ itemKey, itemId: parseInt(itemKey, 10), low, median: low, quantity: 3, listings: 1 });
  store.saveSnapshot(113, "main", t, { items: [row("2840", 700), row("2840:12742", 900), row("5", 1)], ladders: new Map() });
  store.saveSnapshot(113, "main", t + 3_600_000, { items: [row("2840:12742", 950), row("5", 1)], ladders: new Map() });
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  const [base, bonus] = r.items[0].variants;
  assert.equal(base.variant, "base");
  assert.equal(base.status, "not listed now");
  assert.equal(base.low, "0g 7s 0c");
  assert.equal(base.last_seen, new Date(t).toISOString());
  assert.equal(base.as_of, undefined);
  assert.equal(base.vs_7d, null);
  assert.equal(bonus.status, undefined);
  assert.equal(bonus.as_of, new Date(t + 3_600_000).toISOString());
  assert.equal(r.items[0].all_variants.low, "0g 9s 50c"); // only listed variants count
  store.saveSnapshot(113, "main", t + 7_200_000, { items: [row("5", 1)], ladders: new Map() });
  const single: any = await getItemPrices(deps, { items: [5, 2840], house: 113 });
  assert.equal(single.items[0].status, undefined);
  assert.equal(single.items[1].all_variants.low, null);
});

test("house that is not collected returns an error message, not isError", async () => {
  const { deps } = setup();
  const r: any = await getItemPrices(deps, { items: [2840], house: 110 });
  assert.match(r.error, /not being collected/);
  assert.equal(r.isError, undefined);
});

test("get_price_history returns formatted points with min, max and change", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  for (const [h, low] of [[3, 1000], [2, 500], [1, 800]]) {
    store.saveSnapshot(113, "main", now - h * 3_600_000, {
      items: [{ itemKey: "2840", itemId: 2840, low, median: low * 2, quantity: 10, listings: 1 }],
      ladders: new Map(),
    });
  }
  const r: any = await getPriceHistory(deps, { item: 2840, house: 113, days: 1 });
  assert.equal(r.points.length, 3);
  assert.equal(r.min, "0g 5s 0c");
  assert.equal(r.max, "0g 10s 0c");
  assert.equal(r.change, "-20%");
});

const snap = (store: AuctionStore, at: number, items: [string, number, number][]) =>
  store.saveSnapshot(113, "main", at, {
    items: items.map(([itemKey, low, median]) => ({ itemKey, itemId: parseInt(itemKey, 10), low, median, quantity: 5, listings: 1 })),
    ladders: new Map(),
  });
const DAYMS = 86_400_000;

test("get_item_prices reports median_7d, median_30d and vs_7d", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  snap(store, now - 10 * DAYMS, [["2840", 900, 10000]]);
  snap(store, now - 3 * DAYMS, [["2840", 900, 20000]]);
  snap(store, now - 3_600_000, [["2840", 900, 15000]]);
  const it = ((await getItemPrices(deps, { item: "2840", house: 113 })) as any).items[0];
  assert.equal(it.median, "1g 50s 0c");
  assert.equal(it.median_7d, "1g 75s 0c"); // median of 20000 and 15000
  assert.equal(it.median_30d, "1g 50s 0c"); // median of 10000, 20000, 15000
  assert.equal(it.vs_7d, "-14%");
});

test("get_item_prices resolves names via find, reports variants, not_found and items without rows", async () => {
  const { deps, store } = setup();
  const now = Date.now() - 1000;
  snap(store, now, [["2840", 500, 600], ["2840:12742", 300, 900]]);
  const r: any = await getItemPrices(deps, { items: ["Copper Bar", "Nonexistent Thing", 99999], house: 113 });
  const [a, b, c] = r.items;
  assert.equal(a.id, 2840);
  assert.equal(a.variants.length, 2);
  assert.deepEqual(a.variants.map((v: any) => v.variant).sort(), ["base", "bonus 12742"]);
  assert.equal(a.all_variants.low, "0g 3s 0c");
  assert.deepEqual(b, { input: "Nonexistent Thing", status: "not_found" });
  assert.equal(c.status, "no data yet for this item");
  assert.equal(c.collecting_since, new Date(now).toISOString());
});

test("get_price_history retention note and default granularity follow cfg.hourlyDays", async () => {
  const { deps, store } = setup(3);
  snap(store, Date.now() - 3_600_000, [["2840", 500, 600]]);
  const long: any = await getPriceHistory(deps, { item: 2840, house: 113, days: 5, granularity: "hourly" });
  assert.equal(long.granularity, "hourly");
  assert.ok(long.notes.includes("hourly data is kept for 3 days"));
  assert.equal(((await getPriceHistory(deps, { item: 2840, house: 113, days: 5 })) as any).granularity, "daily");
  const short: any = await getPriceHistory(deps, { item: 2840, house: 113, days: 2 });
  assert.equal(short.granularity, "hourly");
  assert.equal(short.notes, undefined);
});

test("find_auction_deals skips short history and says so, then finds a deal with min_hours 0", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const mk = (low: number) => ({
    items: [{ itemKey: "2840", itemId: 2840, low, median: low, quantity: 5, listings: 1 }],
    ladders: new Map([["2840", [{ price: low, quantity: 5 }]]]),
  });
  store.saveSnapshot(113, "commodities", now - 3 * 3_600_000, mk(1000));
  store.saveSnapshot(113, "commodities", now - 2 * 3_600_000, mk(1000));
  store.saveSnapshot(113, "commodities", now - 3_600_000, mk(500));
  const r: any = await findAuctionDeals(deps, { house: 113 });
  assert.equal(r.skipped_short_history, 1);
  assert.deepEqual(r.deals, []);
  assert.match(r.note, /not enough history yet \(need 24 hours\)/);
  const r2: any = await findAuctionDeals(deps, { house: 113, min_hours: 0, flip: true });
  assert.equal(r2.deals.length, 1);
  assert.equal(r2.deals[0].name, "Copper Bar");
  assert.equal(r2.deals[0].discount, "-50%");
  assert.equal(r2.note, "Blizzard provides no sales data; resale speed is unknown.");
  assert.ok(r2.deals[0].flip.profit_each);
  const empty: any = await findAuctionDeals(setup().deps, { house: 113 });
  assert.equal(empty.status, "no data yet");
  assert.equal(empty.isError, undefined);
});

test("every registered auction tool records its use; get_auction_houses reports the background job", async () => {
  const { deps, store } = setup();
  const handlers = new Map<string, (a: any) => Promise<unknown>>();
  registerAuctionTools(((name: string, _d: string, _s: unknown, run: (a: any) => Promise<unknown>) => void handlers.set(name, run)) as any, { ...deps, platform: "linux" });
  for (const name of ["get_item_prices", "get_price_history", "find_auction_deals", "get_auction_houses", "plan_profession_leveling", "find_crafting_profit"]) {
    assert.ok(handlers.has(name), name);
  }
  assert.equal(store.getMeta("last_tool_use"), undefined);
  const r: any = await handlers.get("get_auction_houses")!({});
  assert.ok(Number(store.getMeta("last_tool_use")) > Date.now() - 60_000);
  assert.equal(r.background_job.status, "off");
  assert.match(r.background_job.note, /^Not scheduled/);
});

test("on Windows get_auction_houses reports the tray app", async () => {
  const { deps } = setup();
  const handlers = new Map<string, (a: any) => Promise<unknown>>();
  registerAuctionTools(((name: string, _d: string, _s: unknown, run: (a: any) => Promise<unknown>) => void handlers.set(name, run)) as any, { ...deps, platform: "win32" });
  const r: any = await handlers.get("get_auction_houses")!({});
  assert.equal(r.background_job.status, "off");
  assert.match(r.background_job.note, /npm run tray/);
});

test("get_auction_houses names each house's ruleset where it is confirmed", async () => {
  const { deps } = setup();
  const horde = { auctions: [{ id: 113, name: "Horde Auction House" }, { id: 114, name: "Horde Auction House" }] };
  const api = { get: async (path: string) => (path.includes("auctions/index") ? horde : { name: "Copper Bar" }) } as any;
  const handlers = new Map<string, (a: any) => Promise<unknown>>();
  registerAuctionTools(((name: string, _d: string, _s: unknown, run: (a: any) => Promise<unknown>) => void handlers.set(name, run)) as any, { ...deps, api, platform: "linux" });
  const r: any = await handlers.get("get_auction_houses")!({});
  const house = (id: number) => r.houses.find((h: any) => h.id === id);
  assert.equal(house(114)?.ruleset, "Normal");
  assert.equal(house(113)?.ruleset, "unconfirmed");
});

test("find_auction_deals needs only a day of hourly snapshots by default", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const mk = (low: number) => ({
    items: [{ itemKey: "2840", itemId: 2840, low, median: low, quantity: 5, listings: 1 }],
    ladders: new Map([["2840", [{ price: low, quantity: 5 }]]]),
  });
  for (let h = 24; h >= 2; h--) store.saveSnapshot(113, "commodities", now - h * 3_600_000, mk(1000));
  store.saveSnapshot(113, "commodities", now - 3_600_000, mk(500));
  const r: any = await findAuctionDeals(deps, { house: 113 });
  assert.equal(r.skipped_short_history, 0);
  assert.equal(r.deals.length, 1);
  assert.equal(r.deals[0].discount, "-50%");
});
