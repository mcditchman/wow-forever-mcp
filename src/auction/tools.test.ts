import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fmt from "../format.js";
import { clearHouseCache } from "./houses.js";
import { LEFT_LABEL } from "./leftAh.js";
import { AuctionStore, type CaptureMeta } from "./store.js";
import {
  characterArg,
  findAuctionDeals,
  findAuctionSnipes,
  findFlips,
  findPriceMovers,
  findGearBySuffix,
  formatCheckValues,
  gameImporter,
  getItemPrices,
  getPriceHistory,
  pricesFrom,
  REJECTED_LIMIT,
  registerAuctionTools,
  findEnchantsAt,
  TREND_DESCRIPTION,
  type AuctionDeps,
} from "./tools.js";
import { ItemNames } from "./items.js";
import { FLIP_DEFAULTS } from "./flips.js";
import { mergeSuffixes } from "./suffixes.js";
import { FLOOD_MIN_QUANTITY } from "./trend.js";

const SELLS_NOTE = "sells: yours = your own AH record; market = left the AH: an estimate. Cancels count in it, and listings bought within an hour of posting don't.";
const INDEX = { auctions: [{ id: 113, name: "Horde Auction House" }, { id: 110, name: "Alliance Auction House" }] };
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
  const items = new ItemNames(api, dir, { table: async () => [{ id: 2840, name: "Copper Bar" }] });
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
  assert.match(r.note, /not enough history yet: an item must be listed in 120 hourly snapshots of the last 7 days \(min_hours\)/);
  const r2: any = await findAuctionDeals(deps, { house: 113, min_hours: 0, flip: true });
  assert.equal(r2.deals.length, 1);
  assert.equal(r2.deals[0].name, "Copper Bar");
  assert.equal(r2.deals[0].discount, "-50%");
  assert.equal(r2.note, SELLS_NOTE);
  assert.equal(r2.deals[0].sells, null);
  assert.ok(r2.deals[0].flip.profit_each);
  const empty: any = await findAuctionDeals(setup().deps, { house: 113 });
  assert.equal(empty.status, "no data yet");
  assert.equal(empty.isError, undefined);
});

test("find_auction_snipes finds a listing far below the next price, with profit after the cut", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const mk = (ladder: [number, number][]) => ({
    items: [{ itemKey: "2840", itemId: 2840, low: ladder[0][0], median: 1000, quantity: 5, listings: ladder.length }],
    ladders: new Map([["2840", ladder.map(([price, quantity]) => ({ price, quantity }))]]),
  });
  for (let h = 31; h >= 2; h--) store.saveSnapshot(113, "commodities", now - h * 3_600_000, mk([[1000, 5]]));
  store.saveSnapshot(113, "commodities", now - 3_600_000, mk([[400, 2], [1000, 5]]));
  const r: any = await findAuctionSnipes(deps, { house: 113 });
  assert.equal(r.snipes.length, 1);
  const s = r.snipes[0];
  assert.equal(s.name, "Copper Bar");
  assert.equal(s.gap, "-60%");
  assert.deepEqual(s.cheap_steps, [{ price: fmt.money(400), quantity: 2 }]);
  assert.equal(s.next_price, fmt.money(1000));
  assert.equal(s.relist_at, fmt.money(1000));
  assert.equal(s.profit_each, fmt.money(550));
  assert.equal(s.group_profit, fmt.money(1100));
  assert.equal(s.median_7d, fmt.money(1000));
  assert.equal(s.sells, null);
  assert.match(r.note, /a snipe may already be bought/);
  const empty: any = await findAuctionSnipes(setup().deps, { house: 113 });
  assert.equal(empty.status, "no data yet");
});

test("find_price_movers reports a sharp rise with its window, anchored on the last observation", async () => {
  const { deps, store } = setup();
  const end = Date.now() - 10 * 3_600_000;
  const mk = (median: number) => ({
    items: [{ itemKey: "2840", itemId: 2840, low: median - 1, median, quantity: 20, listings: 3 }],
    ladders: new Map([["2840", [{ price: median - 1, quantity: 20 }]]]),
  });
  for (let h = 14 * 24 - 1; h >= 0; h--) store.saveSnapshot(113, "commodities", end - h * 3_600_000, mk(h < 3 ? 1500 : 1000));
  const r: any = await findPriceMovers(deps, { house: 113 });
  assert.equal(r.movers.length, 1);
  const m = r.movers[0];
  assert.equal(m.name, "Copper Bar");
  assert.equal(m.change, "+50%");
  assert.ok(["8h", "1d", "3d", "5d"].includes(m.window));
  assert.equal(m.then, fmt.money(1000));
  assert.equal(m.now, fmt.money(1500));
  assert.ok(m.unusual >= 3);
  assert.equal(m.typical_move, "±5%"); // flat history: the 5% floor the score divides by, not ±0%
  assert.equal(Object.keys(m.other_windows).length, 3);
  const down: any = await findPriceMovers(deps, { house: 113, direction: "down" });
  assert.deepEqual(down.movers, []);
  const one: any = await findPriceMovers(deps, { house: 113, window: "1d" });
  assert.equal(one.movers[0].window, "1d");
  assert.equal(one.movers[0].other_windows, undefined);
  const empty: any = await findPriceMovers(setup().deps, { house: 113 });
  assert.equal(empty.status, "no data yet");
});

test("find_price_movers notes the windows with no price history yet", async () => {
  const { deps, store } = setup();
  const end = Date.now() - 3_600_000;
  const mk = (median: number) => ({
    items: [{ itemKey: "2840", itemId: 2840, low: median, median, quantity: 20, listings: 3 }],
    ladders: new Map([["2840", [{ price: median, quantity: 20 }]]]),
  });
  for (let h = 29; h >= 0; h--) store.saveSnapshot(113, "commodities", end - h * 3_600_000, mk(h < 3 ? 1500 : 1000));
  const r: any = await findPriceMovers(deps, { house: 113 });
  assert.equal(r.movers.length, 1);
  assert.match(r.note, /no price history yet for the 3d, 5d windows/);
});

test("find_price_movers prices_from leaves out cheapest-price captures, which movers never read", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  snap(store, now - 38 * MIN, [["2840", 900, 900]]);
  cheapestCapture(store, now, 2, { "2840": [700, 12] });
  const r: any = await findPriceMovers(deps, { house: 113 });
  assert.equal(r.prices_from, "Blizzard snapshot, 38 min ago");
});

test("every registered auction tool records its use; get_auction_houses reports the background job", async () => {
  const { deps, store } = setup();
  const handlers = new Map<string, (a: any) => Promise<unknown>>();
  registerAuctionTools(((name: string, _d: string, _s: unknown, run: (a: any) => Promise<unknown>) => void handlers.set(name, run)) as any, { ...deps, platform: "linux" });
  for (const name of ["get_item_prices", "get_price_history", "find_auction_deals", "find_auction_snipes", "find_price_movers", "find_flips", "find_gear_by_suffix", "get_auction_houses", "plan_profession_leveling", "find_crafting_profit", "get_sales_record"]) {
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

test("find_auction_deals by default needs the item listed in 120 hourly snapshots of the last 7 days", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const mk = (low: number) => ({
    items: [{ itemKey: "2840", itemId: 2840, low, median: low, quantity: 5, listings: 1 }],
    ladders: new Map([["2840", [{ price: low, quantity: 5 }]]]),
  });
  for (let h = 30; h >= 2; h--) store.saveSnapshot(113, "commodities", now - h * 3_600_000, mk(1000));
  store.saveSnapshot(113, "commodities", now - 3_600_000, mk(500));
  const r: any = await findAuctionDeals(deps, { house: 113 });
  assert.equal(r.skipped_short_history, 1);
  assert.deepEqual(r.deals, []);
  assert.match(r.note, /listed in 120 hourly snapshots of the last 7 days/);
  const day: any = await findAuctionDeals(deps, { house: 113, min_hours: 24 });
  assert.equal(day.skipped_short_history, 0);
  assert.equal(day.deals.length, 1);
  assert.equal(day.deals[0].discount, "-50%");
});

const MIN = 60_000;
const HOUR = 3_600_000;
/** An in-game scan of house 113 ending at `atMs` (stored as whole seconds), with a ladder per item; new keys are commodities unless `kinds` says "i". */
function gameScan(store: AuctionStore, id: string, atMs: number, lows: Record<string, number>, character = "Zug", kinds: Record<string, "c" | "i"> = {}) {
  const keys = Object.keys(lows);
  store.saveGameScan(
    { scanId: id, house: 113, atMs, character, auctions: 1234 },
    {
      items: keys.map((k) => ({ itemKey: k, itemId: parseInt(k, 10), low: lows[k], median: lows[k], quantity: 5, listings: 1 })),
      ladders: new Map(keys.map((k) => [k, [{ price: lows[k], quantity: 5 }]])),
    },
    new Map(keys.map((k) => [k, kinds[k] ?? "c"])),
  );
}

function handlersFor(deps: AuctionDeps) {
  const handlers = new Map<string, (a: any) => Promise<unknown>>();
  registerAuctionTools(((name: string, _d: string, _s: unknown, run: (a: any) => Promise<unknown>) => void handlers.set(name, run)) as any, { platform: "linux", ...deps });
  return (name: string, a: any = {}) => handlers.get(name)!(a) as Promise<any>;
}

test("get_item_prices names an in-game scan as the source", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const T = Math.floor((now - HOUR) / 1000) * 1000;
  snap(store, T, [["2840", 900, 900]]);
  gameScan(store, "g1", Math.floor((now - 2 * MIN) / 1000) * 1000, { "2840": 700 });
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(r.prices_from, "in-game scan by Zug, 2 min ago");
  assert.equal(r.items[0].low, "0g 7s 0c");
});

test("get_item_prices says a Blizzard snapshot is the source, in whole minutes", async () => {
  const { deps, store } = setup();
  const at = Date.now() - 41 * MIN - 30_000;
  snap(store, at, [["2840", 900, 900]]);
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(r.prices_from, "Blizzard snapshot, 41 min ago");
  assert.equal(r.next_blizzard_prices, new Date(at + HOUR).toISOString());
});

test("pricesFrom names the newer source, or both when the endpoints' sources differ", () => {
  const { store } = setup();
  const now = Date.UTC(2026, 10, 15, 12);
  assert.equal(pricesFrom(store, 113, now), "no data yet");
  store.saveSnapshot(113, "main", now - 50 * MIN, { items: [], ladders: new Map() });
  store.saveSnapshot(113, "commodities", now - 10 * MIN, { items: [], ladders: new Map() });
  assert.equal(pricesFrom(store, 113, now), "Blizzard snapshot, 10 min ago");
  gameScan(store, "g1", now - 20 * MIN, { "4417": 5 }, "Zug", { "4417": "i" }); // newer than main's snapshot only
  assert.equal(
    pricesFrom(store, 113, now),
    "in-game scan by Zug, 20 min ago (gear and other items); Blizzard snapshot, 10 min ago (materials and other stackables)",
  );
  gameScan(store, "g2", now - 3 * MIN - 59_000, { "4417": 5, "2840": 5 }, "Thrall", { "4417": "i" });
  assert.equal(pricesFrom(store, 113, now), "in-game scan by Thrall, 3 min ago");
});

test("get_item_prices finds an item seen only in an in-game scan", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  snap(store, now - HOUR, [["5", 1, 1]]);
  gameScan(store, "g1", Math.floor((now - 2 * MIN) / 1000) * 1000, { "2840": 700 });
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(r.items[0].low, "0g 7s 0c");
  assert.equal(r.items[0].status, undefined);
  const h: any = await getPriceHistory(deps, { item: 2840, house: 113, days: 1 });
  assert.equal(h.points.length, 1);
});

test("a house with only an in-game scan has data", async () => {
  const { deps, store } = setup();
  const at = Math.floor((Date.now() - 2 * MIN) / 1000) * 1000;
  gameScan(store, "g1", at, { "2840": 700 });
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(r.status, undefined);
  assert.equal(r.prices_from, "in-game scan by Zug, 2 min ago");
  const d: any = await findAuctionDeals(deps, { house: 113, min_hours: 0 });
  assert.equal(d.status, undefined);
  assert.equal(d.as_of, new Date(at).toISOString());
});

test("find_auction_deals finds a deal from the game scan", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const mk = (low: number) => ({
    items: [{ itemKey: "2840", itemId: 2840, low, median: low, quantity: 5, listings: 1 }],
    ladders: new Map([["2840", [{ price: low, quantity: 5 }]]]),
  });
  for (let h = 24; h >= 1; h--) store.saveSnapshot(113, "commodities", now - h * HOUR, mk(100));
  const at = Math.floor((now - 2 * MIN) / 1000) * 1000;
  gameScan(store, "g1", at, { "2840": 40 });
  const r: any = await findAuctionDeals(deps, { house: 113, min_hours: 24 });
  assert.equal(r.deals.length, 1);
  assert.equal(r.deals[0].price, fmt.money(40));
  assert.match(r.prices_from, /^in-game scan by /);
  assert.equal(r.next_blizzard_prices, null, "the newest Blizzard snapshot is an hour old: due any minute");
  assert.equal(r.as_of, new Date(at).toISOString());
});

test("find_auction_deals names both sources when main is from a game scan and commodities from Blizzard", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  snap(store, now - HOUR, [["4417", 900, 900]]); // main
  gameScan(store, "g1", Math.floor((now - 10 * MIN) / 1000) * 1000, { "4417": 800, "2840": 40 });
  store.saveSnapshot(113, "commodities", now - 2 * MIN, {
    items: [{ itemKey: "2840", itemId: 2840, low: 50, median: 50, quantity: 5, listings: 1 }],
    ladders: new Map([["2840", [{ price: 50, quantity: 5 }]]]),
  });
  const r: any = await findAuctionDeals(deps, { house: 113 });
  assert.equal(r.next_blizzard_prices, new Date(now - 2 * MIN + HOUR).toISOString());
  assert.equal(
    r.prices_from,
    "in-game scan by Zug, 10 min ago (gear and other items); Blizzard snapshot, 2 min ago (materials and other stackables)",
  );
});

test("a failing importGame does not fail the tool, and its error is logged once", async () => {
  const { deps, store } = setup();
  snap(store, Date.now() - HOUR, [["2840", 900, 900]]);
  let calls = 0;
  const logs: string[] = [];
  const call = handlersFor({
    ...deps,
    log: (m) => logs.push(m),
    importGame: async () => {
      calls++;
      throw new Error("database is locked");
    },
  });
  const r = await call("get_item_prices", { items: [2840], house: 113 });
  assert.equal(r.items[0].low, "0g 9s 0c");
  await call("get_item_prices", { items: [2840], house: 113 });
  assert.equal(calls, 2);
  assert.deepEqual(logs, ["in-game scan import failed: database is locked"]);
});

test("every auction tool imports in-game scans before it answers", async () => {
  const { deps, store } = setup();
  let calls = 0;
  const call = handlersFor({
    ...deps,
    importGame: async () => {
      calls++;
      gameScan(store, `g${calls}`, Math.floor((Date.now() - 2 * MIN) / 1000) * 1000 - calls * 1000, { "2840": 700 });
    },
  });
  const r = await call("get_item_prices", { items: [2840], house: 113 });
  assert.equal(r.items[0].low, "0g 7s 0c");
  await call("find_auction_deals", { house: 113 });
  await call("get_price_history", { item: 2840, house: 113 });
  await call("get_auction_houses");
  assert.equal(calls, 4);
});

test("get_auction_houses reports each house's last in-game scan and the save files", async () => {
  const { deps, store } = setup();
  const dir = mkdtempSync(join(tmpdir(), "wow-"));
  const sv = join(dir, "_forever_", "WTF", "Account", "ACC1", "SavedVariables");
  mkdirSync(sv, { recursive: true });
  writeFileSync(join(sv, "WoWForeverMCP.lua"), "WOWFOREVERMCP_DB = {}\n");
  writeFileSync(join(sv, "WoWForeverMCP.lua.bak"), "WOWFOREVERMCP_DB = {}\n");
  const at = Date.UTC(2026, 10, 15, 11, 58);
  gameScan(store, "g1", at, { "2840": 700 });
  store.setMeta("game_last_skips", JSON.stringify([{ scanId: "s9", reason: "scan cut short (12 read); not imported", atMs: at }, "junk", null]));
  const call = handlersFor({ ...deps, cfg: { ...deps.cfg, wowDir: dir } });
  const r = await call("get_auction_houses");
  const house = (id: number) => r.houses.find((h: any) => h.id === id);
  assert.deepEqual(house(113).last_game_scan, { at: new Date(at).toISOString(), character: "Zug", auctions: 1234 });
  assert.equal(house(110).last_game_scan, null);
  assert.deepEqual(r.game_scans, {
    wow_dir: dir,
    save_files: 1,
    recent_skips: [{ scan_id: "s9", reason: "scan cut short (12 read); not imported", at: new Date(at).toISOString() }],
  });
  store.setMeta("game_last_skips", "{not json");
  const bad = await handlersFor({ ...deps, cfg: { ...deps.cfg, wowDir: "" } })("get_auction_houses");
  assert.deepEqual(bad.game_scans, { wow_dir: null, save_files: 0, recent_skips: [] });
  // With an importer, the count comes from its stat of the save files rather than another one.
  const counted = await handlersFor({ ...deps, cfg: { ...deps.cfg, wowDir: dir }, importGame: async () => ({ saveFiles: 7 }) })("get_auction_houses");
  assert.equal(counted.game_scans.save_files, 7);
});

/** A SavedVariables file with one finished Horde scan on the Normal ruleset (see gameImport.test.ts). */
function saveFile(dir: string, endedAtS: number): void {
  const sv = join(dir, "_forever_", "WTF", "Account", "ACC1", "SavedVariables");
  mkdirSync(sv, { recursive: true });
  const fields: Record<string, string | number | boolean> = {
    id: "e2e", startedAt: endedAtS - 60, endedAt: endedAtS, finished: true, auctions: 3, unloaded: 0,
    region: "us", ruleset: "normal", character: "Zug", playerFaction: "Horde", ahFaction: "Horde",
    zone: "Orgrimmar", subzone: "", mapID: 1454, interface: 11507, addon: "0.1.0", data: "2840|c|50:3:1",
  };
  const body = Object.entries(fields).map(([k, v]) => `\t\t\t["${k}"] = ${typeof v === "string" ? `"${v}"` : String(v)},`).join("\n");
  writeFileSync(join(sv, "WoWForeverMCP.lua"), `WOWFOREVERMCP_DB = {\n\t["version"] = 1,\n\t["scans"] = {\n\t\t{\n${body}\n\t\t}, -- [1]\n\t},\n}\n`);
}

test("gameImporter imports a save file, and looks up houses only when a save file changed", async () => {
  const { deps, store } = setup();
  const horde = { auctions: [{ id: 113, name: "Horde Auction House" }, { id: 114, name: "Horde Auction House" }] };
  let lookups = 0;
  const api = { get: async (p: string) => (p.includes("auctions/index") ? (lookups++, horde) : {}) } as any;
  const dir = mkdtempSync(join(tmpdir(), "wow-"));
  const logs: string[] = [];
  const run = gameImporter({ api, store, cfg: { ...deps.cfg, houses: [114], wowDir: dir }, region: "us", log: (m) => logs.push(m) });
  assert.deepEqual(await run(), { saveFiles: 0 });
  assert.equal(lookups, 0);
  saveFile(dir, Math.floor(Date.now() / 1000) - 120);
  assert.deepEqual(await run(), { saveFiles: 1 });
  assert.equal(lookups, 1);
  assert.equal(store.lastGameScan(114)?.character, "Zug");
  // Nothing changed since: no house lookup, even with the house cache cleared.
  clearHouseCache();
  assert.deepEqual(await run(), { saveFiles: 1 });
  assert.equal(lookups, 1);
  saveFile(dir, Math.floor(Date.now() / 1000) - 60); // rewritten: looked up again
  await run();
  assert.equal(lookups, 2);
  assert.equal(logs.length, 0, logs.join("; "));
  await gameImporter({ api, store, cfg: { ...deps.cfg, wowDir: "" }, region: "us", log: (m) => logs.push(m) })();
  assert.equal(logs.length, 0, logs.join("; "));
});

test("gameImporter never throws and logs each distinct error once", async () => {
  const { deps, store } = setup();
  const dir = mkdtempSync(join(tmpdir(), "wow-"));
  saveFile(dir, Math.floor(Date.now() / 1000) - 120);
  let message = "index unavailable";
  const api = {
    get: async () => {
      throw new Error(message);
    },
  } as any;
  const logs: string[] = [];
  const run = gameImporter({ api, store, cfg: { ...deps.cfg, wowDir: dir }, region: "us", log: (m) => logs.push(m) });
  await run();
  await run();
  message = "database is locked";
  await run();
  await run();
  assert.equal(logs.length, 2);
  assert.match(logs[0], /index unavailable/);
  assert.match(logs[1], /database is locked/);
});

// ---- Cheapest-price captures ----

/** A capture of house 113 ended `agoMin` minutes before `now`, with one row per `lows` entry [low, totalQty]. */
function cheapestCapture(store: AuctionStore, now: number, agoMin: number, lows: Record<string, [number, number]>, over: Partial<CaptureMeta> = {}) {
  const endedMs = Math.floor((now - agoMin * MIN) / 1000) * 1000;
  store.saveCheapestCapture(
    { captureId: "c1", house: 113, startedMs: endedMs - MIN, endedMs, coverage: "partial", character: "Not", items: Object.keys(lows).length, setAside: 0, ...over },
    Object.entries(lows).map(([itemKey, [minPrice, totalQty]]) => ({ itemKey, minPrice, totalQty, atMs: endedMs - 1000 })),
    now,
  );
  return endedMs;
}

test("pricesFrom prefixes the cheapest-price source by who saw the scan", () => {
  const { store } = setup();
  const now = Date.now();
  snap(store, now - 38 * MIN, [["2840", 900, 900]]);
  cheapestCapture(store, now, 2, { "2840": [700, 12] }, { coverage: "full", fullSource: "other", fullAtMs: now - 3 * MIN });
  assert.equal(
    pricesFrom(store, 113, now),
    "cheapest prices from another addon's AH scan seen by Not, 2 min ago; other prices from Blizzard snapshot, 38 min ago",
  );
});

test("pricesFrom names a partial capture's source as searches, whatever full read it once saw", () => {
  const { store } = setup();
  const now = Date.now();
  snap(store, now - 38 * MIN, [["2840", 900, 900]]);
  // A search that reached its last page (no blank full read): the addon recorded fullSource "other", fullBlank false.
  cheapestCapture(store, now, 2, { "2840": [700, 12] }, { coverage: "partial", fullSource: "other", fullAtMs: now - 3 * MIN });
  assert.equal(pricesFrom(store, 113, now), "cheapest prices from searches by Not, 2 min ago; other prices from Blizzard snapshot, 38 min ago");
});

test("pricesFrom prefixes a capture older than one endpoint's source when its rows still apply", () => {
  const { store } = setup();
  const now = Date.now();
  store.saveSnapshot(113, "commodities", now - 50 * MIN, {
    items: [{ itemKey: "2840", itemId: 2840, low: 900, median: 900, quantity: 9, listings: 1 }],
    ladders: new Map([["2840", [{ price: 900, quantity: 9 }]]]),
  });
  store.saveSnapshot(113, "main", now - 10 * MIN, {
    items: [{ itemKey: "4417", itemId: 4417, low: 9, median: 9, quantity: 9, listings: 1 }],
    ladders: new Map([["4417", [{ price: 9, quantity: 9 }]]]),
  });
  cheapestCapture(store, now, 20, { "2840": [700, 12] });
  assert.equal(pricesFrom(store, 113, now), "cheapest prices from searches by Not, 20 min ago; other prices from Blizzard snapshot, 10 min ago");
});

test("find_auction_deals and get_item_prices look up the whole-house overlay at most once", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  for (let h = 26; h >= 2; h--) {
    store.saveSnapshot(113, "commodities", now - h * HOUR, {
      items: [{ itemKey: "2840", itemId: 2840, low: 1000, median: 1000, quantity: 5, listings: 1 }],
      ladders: new Map([["2840", [{ price: 1000, quantity: 5 }]]]),
    });
  }
  cheapestCapture(store, now, 2, { "2840": [500, 23] });
  const s = store as unknown as { overlay: (house: number, keys: string[] | undefined, sources: unknown) => unknown };
  const orig = s.overlay;
  let whole = 0;
  s.overlay = function (this: unknown, house, keys, sources) {
    if (keys === undefined) whole++;
    return orig.call(this, house, keys, sources);
  };
  const deals: any = await findAuctionDeals(deps, { house: 113, min_hours: 24 });
  assert.equal(deals.deals.length, 1);
  assert.match(deals.prices_from, /^cheapest prices from searches by Not/);
  assert.equal(whole, 1);
  whole = 0;
  const prices: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.match(prices.prices_from, /^cheapest prices from searches by Not/);
  assert.equal(whole, 1);
});

test("pricesFrom labels a self scan and a plain search capture", () => {
  const a = setup();
  const now = Date.now();
  snap(a.store, now - 38 * MIN, [["2840", 900, 900]]);
  cheapestCapture(a.store, now, 2, { "2840": [700, 12] }, { coverage: "full", fullSource: "self", fullAtMs: now - 3 * MIN });
  assert.equal(pricesFrom(a.store, 113, now), "cheapest prices from in-game scan by Not, 2 min ago; other prices from Blizzard snapshot, 38 min ago");
  const b = setup();
  snap(b.store, now - 38 * MIN, [["2840", 900, 900]]);
  cheapestCapture(b.store, now, 2, { "2840": [700, 12] });
  assert.equal(pricesFrom(b.store, 113, now), "cheapest prices from searches by Not, 2 min ago; other prices from Blizzard snapshot, 38 min ago");
});

test("pricesFrom ignores a capture older than the endpoint sources or with no overlay row", () => {
  const { store } = setup();
  const now = Date.now();
  snap(store, now - 38 * MIN, [["2840", 900, 900]]);
  cheapestCapture(store, now, 60, { "2840": [700, 12] });
  assert.equal(pricesFrom(store, 113, now), "Blizzard snapshot, 38 min ago");
});

test("get_item_prices shows unknown quantity and the capture's time for a cheapest row", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  snap(store, now - 38 * MIN, [["2840", 900, 900]]);
  const ended = cheapestCapture(store, now, 2, { "2840": [700, 12] }, { coverage: "full", fullSource: "other" });
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(r.prices_from, "cheapest prices from another addon's AH scan seen by Not, 2 min ago; other prices from Blizzard snapshot, 38 min ago");
  assert.equal(r.items[0].low, "0g 7s 0c");
  assert.equal(r.items[0].quantity, "unknown at 0g 7s 0c; 12 listed in all");
  assert.equal(r.items[0].as_of, new Date(ended - 1000).toISOString());
});

test("find_auction_deals shows unknown quantity and the listed-in-all count", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const mk = (low: number) => ({
    items: [{ itemKey: "2840", itemId: 2840, low, median: low, quantity: 5, listings: 1 }],
    ladders: new Map([["2840", [{ price: low, quantity: 5 }]]]),
  });
  for (let h = 26; h >= 2; h--) store.saveSnapshot(113, "commodities", now - h * HOUR, mk(1000));
  cheapestCapture(store, now, 2, { "2840": [500, 23] });
  const r: any = await findAuctionDeals(deps, { house: 113, min_hours: 24 });
  assert.equal(r.deals.length, 1);
  assert.equal(r.deals[0].quantity_at_price, "unknown");
  assert.equal(r.deals[0].listed_in_all, 23);
});

test("get_auction_houses reports each house's last cheapest capture", async () => {
  const { deps, store } = setup();
  const now = Date.now();
  const ended = cheapestCapture(store, now, 5, { "2840": [700, 12], "2589": [5, 1] }, { coverage: "full" });
  const r = await handlersFor(deps)("get_auction_houses");
  const house = (id: number) => r.houses.find((h: any) => h.id === id);
  assert.deepEqual(house(113).last_cheapest_capture, { at: new Date(ended).toISOString(), character: "Not", coverage: "full", items: 2 });
  assert.equal(house(110).last_cheapest_capture, null);
});

test("pricesFrom puts the cheapest prefix before the mixed-source label", () => {
  const { store } = setup();
  const now = Date.now();
  store.saveSnapshot(113, "commodities", now - 10 * MIN, { items: [], ladders: new Map() });
  gameScan(store, "g1", now - 20 * MIN, { "4417": 5 }, "Zug", { "4417": "i" });
  snap(store, now - 50 * MIN, [["4417", 9, 9]]);
  cheapestCapture(store, now, 2, { "2840": [700, 12] });
  assert.equal(
    pricesFrom(store, 113, now),
    "cheapest prices from searches by Not, 2 min ago; other prices from in-game scan by Zug, 20 min ago (gear and other items); Blizzard snapshot, 10 min ago (materials and other stackables)",
  );
});

test("pricesFrom has no prefix when a newer capture's rows apply to no key", () => {
  const { store } = setup();
  const now = Date.now();
  snap(store, now - 38 * MIN, [["2840", 900, 900]]);
  cheapestCapture(store, now, 2, {});
  assert.equal(pricesFrom(store, 113, now), "Blizzard snapshot, 38 min ago");
});

test("get_auction_houses shows the left-the-AH status with the label", async () => {
  const { deps, store } = setup();
  const empty = await handlersFor(deps)("get_auction_houses");
  assert.deepEqual(empty.left_ah_estimate, {
    label: LEFT_LABEL,
    since: null,
    intervals: 0,
    skipped_long_gaps: 0,
    bucket_check: { checked: 0, inconsistent: 0, by_transition: {} },
  });
  store.setMeta("left_long_gaps", "2");
  store.setMeta("left_bucket_check", JSON.stringify({ "LONG>MEDIUM": [10, 0], "VERY_LONG>LONG": [8, 2] }));
  const r = await handlersFor(deps)("get_auction_houses");
  assert.equal(r.left_ah_estimate.skipped_long_gaps, 2);
  assert.deepEqual(r.left_ah_estimate.bucket_check, { checked: 20, inconsistent: 2, by_transition: { "VERY_LONG>LONG": [8, 2] } });
});

function priced(store: AuctionStore) {
  const at = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
  store.saveSnapshot(113, "commodities", at, {
    items: [{ itemKey: "2840", itemId: 2840, low: 1234, median: 1500, quantity: 40, listings: 5 }],
    ladders: new Map(),
  });
}
const fakeEstimate = (keys: Map<string, any>) => () => ({
  covered: { main: { seconds: 0, days: 0 }, commodities: { seconds: 7 * 86400, days: 7 } },
  keys,
});
const counts = { endpoint: "commodities", earlyQty: 14, earlyCheapQty: 0, partialQty: 0, earlyListings: 2, lateListings: 2, prevQty: 0 };

test("get_item_prices shows market sells with the label", async () => {
  const { deps, store } = setup();
  priced(store);
  (store as any).leftEstimate = fakeEstimate(new Map([["2840", counts]]));
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.deepEqual(r.items[0].sells, { source: "market", per_day: 2, share: 0.5, days: 7, note: LEFT_LABEL });
});

test("get_item_prices gives every variant row its own sells, null without covered hours", async () => {
  const { deps, store } = setup();
  const at = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
  store.saveSnapshot(113, "main", at, {
    items: [
      { itemKey: "2840", itemId: 2840, low: 100, median: 100, quantity: 1, listings: 1 },
      { itemKey: "2840:r5", itemId: 2840, low: 200, median: 200, quantity: 1, listings: 1 },
    ],
    ladders: new Map(),
  });
  let calls = 0;
  (store as any).leftEstimate = (...a: unknown[]) => {
    calls++;
    return fakeEstimate(new Map([["2840", { ...counts, endpoint: "main" }], ["2840:r5", { ...counts, endpoint: "main" }]]))(...a as []);
  };
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(calls, 1);
  assert.equal(r.items[0].variants.length, 2);
  for (const v of r.items[0].variants) assert.equal(v.sells, null); // main has no covered hours
});

test("three of your listings switch it to yours", async () => {
  const { deps, store } = setup();
  priced(store);
  (store as any).leftEstimate = fakeEstimate(new Map([["2840", counts]]));
  const now = Date.now();
  store.sales.saveMailRead(
    "acc",
    [0, 1, 2].map((i) => ({
      account: "acc", character: "Hero", kind: "sold" as const, itemName: "Copper Bar", count: 10, money: 950,
      sentMs: Math.floor((now - 2 * 86_400_000 - i * 3_600_000) / 1000) * 1000, house: 113, itemId: 2840, link: null, other: null,
      bid: null, buyout: 1000, deposit: null, cut: 50, invoice: true, firstSeenMs: now,
    })),
  );
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(r.items[0].sells.source, "yours");
  assert.equal(r.items[0].sells.per_day, 10);
  assert.equal(r.items[0].sells.share, 1);
});

test("a failing sales lookup still answers with sells null", async () => {
  const { deps, store } = setup();
  priced(store);
  (store as any).leftEstimate = () => {
    throw new Error("boom");
  };
  const r: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(r.items[0].name, "Copper Bar");
  assert.equal(r.items[0].sells, null);
  (store.sales as any).posts = () => {
    throw new Error("boom");
  };
  const again: any = await getItemPrices(deps, { items: [2840], house: 113 });
  assert.equal(again.items[0].sells, null);
});

test("price tools name gear versions by suffix and take a suffixed item name", async () => {
  const { deps, store } = setup();
  const now = Date.now() - 1000;
  snap(store, now, [["2840", 500, 600], ["2840:12742", 300, 900], ["2840:12743", 400, 800]]);
  store.setMeta("suffix_names", JSON.stringify({
    "12742": { name: "of the Bear", item: 2840, stats: { Strength: 4, Stamina: 4 } },
    "12743": { name: "of the Owl", item: 9897, stats: { Intellect: 3 } },
  }));
  const r: any = await getItemPrices(deps, { items: ["Copper Bar"], house: 113 });
  assert.deepEqual(r.items[0].variants.map((v: any) => v.variant).sort(), ["base", "of the Bear (Stamina +4, Strength +4)", "of the Owl (Intellect)"]);
  const one: any = await getItemPrices(deps, { items: ["Copper Bar of the Bear"], house: 113 });
  assert.equal(one.items[0].id, 2840);
  assert.equal(one.items[0].variant, "of the Bear (Stamina +4, Strength +4)");
  assert.equal(one.items[0].low, fmt.money(300));
  const h: any = await getPriceHistory(deps, { item: "copper bar OF THE OWL", house: 113 });
  assert.ok(h.notes.some((n: string) => n.startsWith('showing variant "of the Owl (Intellect)"')), JSON.stringify(h.notes));
  const missing: any = await getItemPrices(deps, { items: ["Copper Bar of the Owl"], house: 113 });
  assert.equal(missing.items[0].note, undefined); // of the Owl is listed
  store.setMeta("suffix_names", JSON.stringify({ "12742": { name: "of the Bear", stats: {} }, "12799": { name: "of the Whale", stats: {} } }));
  const none: any = await getItemPrices(deps, { items: ["Copper Bar of the Whale"], house: 113 });
  assert.equal(none.items[0].note, 'no "of the Whale" version of this item has been seen; showing every version');
  assert.equal(none.items[0].variants.length, 3);
  const hNone: any = await getPriceHistory(deps, { item: "Copper Bar of the Whale", house: 113 });
  assert.ok(hNone.notes.includes('no "of the Whale" version of this item has been seen; showing every version'), JSON.stringify(hNone.notes));
});

// ---- Gear by suffix ----

const GEAR_SUFFIXES = {
  "12754": { name: "of the Defender", item: 9897, stats: { Stamina: 12, Defense: 5, "Spell Power": 6 } },
  "12760": { name: "of Defense", item: 9897, stats: { Defense: 7 } },
  "12718": { name: "of the Eagle", item: 9897, stats: { Intellect: 11, Stamina: 11 } },
  "12770": { name: "of Fire Protection", item: 9897, stats: { ITEM_MOD_FIRE_RESISTANCE_SHORT: 7 } },
};

/** A Blizzard main snapshot of house 113 at `at`, each key with a one-step ladder [price, quantity]. */
function gearSnap(store: AuctionStore, at: number, steps: Record<string, [number, number]>) {
  const keys = Object.keys(steps);
  store.saveSnapshot(113, "main", at, {
    items: keys.map((k) => ({ itemKey: k, itemId: parseInt(k, 10), low: steps[k][0], median: steps[k][0], quantity: steps[k][1], listings: 1 })),
    ladders: new Map(keys.map((k) => [k, [{ price: steps[k][0], quantity: steps[k][1] }]])),
  });
}

function gearSetup() {
  const s = setup();
  s.store.setMeta("suffix_names", JSON.stringify(GEAR_SUFFIXES));
  gearSnap(s.store, Date.now() - 38 * MIN, {
    "9897:12754": [50_000, 1],
    "10058:12754": [30_000, 2],
    "10058:12760": [20_000, 1],
    "10058:12718": [1_000, 1],
    "10059:12770": [4_000, 1],
    "10060": [10, 1],
  });
  return s;
}

test("find_gear_by_suffix lists the cheapest versions with a suffix across items, cheapest first", async () => {
  const { deps } = gearSetup();
  const r: any = await findGearBySuffix(deps, { suffix: "of the Defender", house: 113 });
  assert.deepEqual(r.house, { id: 113, name: "Horde Auction House" });
  assert.deepEqual(r.suffixes, ["of the Defender"]);
  assert.equal(r.listed_versions, 2);
  assert.match(r.prices_from, /^Blizzard snapshot, 38 min ago$/);
  assert.deepEqual(r.results, [
    { name: "Copper Bar", id: 10058, variant: "of the Defender (Defense, Spell Power, Stamina)", price: fmt.money(30_000), quantity_at_price: 2 },
    { name: "Copper Bar", id: 9897, variant: "of the Defender (Defense +5, Spell Power +6, Stamina +12)", price: fmt.money(50_000), quantity_at_price: 1 },
  ]);
  const bare: any = await findGearBySuffix(deps, { suffix: "defender", house: 113 });
  assert.equal(bare.listed_versions, 2);
});

test("find_gear_by_suffix finds versions by a stat they add, with a price cap and a limit", async () => {
  const { deps } = gearSetup();
  const r: any = await findGearBySuffix(deps, { stat: "defense", house: 113 });
  assert.deepEqual(r.suffixes, ["of Defense", "of the Defender"]);
  assert.deepEqual(r.results.map((x: any) => [x.id, x.price]), [[10058, fmt.money(20_000)], [10058, fmt.money(30_000)], [9897, fmt.money(50_000)]]);
  const capped: any = await findGearBySuffix(deps, { stat: "Defense", max_price_copper: 30_000, limit: 1, house: 113 });
  assert.equal(capped.listed_versions, 2);
  assert.deepEqual(capped.results.map((x: any) => x.variant), ["of Defense (Defense)"]);
  const both: any = await findGearBySuffix(deps, { suffix: "of the Defender", stat: "Spell Power", house: 113 });
  assert.deepEqual(both.results.map((x: any) => x.id), [10058, 9897]);
  // A stat the game named only by its key is found by its name.
  const fire: any = await findGearBySuffix(deps, { stat: "Fire Resistance", house: 113 });
  assert.deepEqual(fire.results.map((x: any) => x.variant), ["of Fire Protection (Fire Resistance)"]);
  const none: any = await findGearBySuffix(deps, { stat: "Defense", max_price_copper: 100, house: 113 });
  assert.deepEqual(none.results, []);
  assert.equal(none.note, "none of these versions is listed at or below max_price_copper");
});

test("find_gear_by_suffix uses the cheapest-price capture: unknown quantity and the listed-in-all count", async () => {
  const { deps, store } = gearSetup();
  const now = Date.now();
  cheapestCapture(store, now, 2, { "9897:12754": [25_000, 3] });
  const r: any = await findGearBySuffix(deps, { suffix: "of the Defender", house: 113 });
  assert.match(r.prices_from, /^cheapest prices from searches by Not, 2 min ago/);
  assert.deepEqual(r.results[0], {
    name: "Copper Bar",
    id: 9897,
    variant: "of the Defender (Defense +5, Spell Power +6, Stamina +12)",
    price: fmt.money(25_000),
    quantity_at_price: "unknown",
    listed_in_all: 3,
  });
  assert.equal(r.results[1].id, 10058);
});

test("find_gear_by_suffix explains a missing query, unknown names, an empty table and no data", async () => {
  const { deps } = gearSetup();
  assert.match(((await findGearBySuffix(deps, { house: 113 })) as any).error, /^Provide suffix/);
  const unknown: any = await findGearBySuffix(deps, { suffix: "of the Banana", house: 113 });
  assert.equal(unknown.status, 'no known suffix named "of the Banana"');
  assert.deepEqual(unknown.known_suffixes, ["of Defense", "of Fire Protection", "of the Defender", "of the Eagle"]);
  assert.equal(unknown.known_stats, undefined);
  const stat: any = await findGearBySuffix(deps, { suffix: "of the Eagle", stat: "Defense", house: 113 });
  assert.equal(stat.status, 'no known suffix named "of the Eagle" adds Defense');
  assert.ok(stat.known_stats.includes("Fire Resistance"), JSON.stringify(stat.known_stats));
  const empty: any = await findGearBySuffix(setup().deps, { suffix: "of the Defender", house: 113 });
  assert.equal(empty.status, "no suffix names learned yet");
  const fresh = setup();
  fresh.store.setMeta("suffix_names", JSON.stringify(GEAR_SUFFIXES));
  assert.equal(((await findGearBySuffix(fresh.deps, { suffix: "of the Defender", house: 113 })) as any).status, "no data yet");
});

test("find_gear_by_suffix is registered and looks up the whole-house overlay once", async () => {
  const { deps, store } = gearSetup();
  const s = store as unknown as { overlay: (house: number, keys: string[] | undefined, sources: unknown) => unknown };
  const orig = s.overlay;
  let whole = 0;
  s.overlay = function (this: unknown, house, keys, sources) {
    if (keys === undefined) whole++;
    return orig.call(this, house, keys, sources);
  };
  const r = await handlersFor(deps)("find_gear_by_suffix", { suffix: "of the Defender", house: 113 });
  assert.equal(r.listed_versions, 2);
  assert.equal(whole, 1);
});


test("find_enchants adds reagent cost at the house's current prices and names unlisted reagents", async () => {
  const { deps, store } = setup();
  const at = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
  store.saveSnapshot(113, "main", at, {
    items: [{ itemKey: "10940", itemId: 10940, low: 50, median: 60, quantity: 9, listings: 2 }],
    ladders: new Map(),
  });
  (deps as any).fanDb = {
    table: async () => [
      { id: 1, name: "Stamina +2", slot: "chest", sta: 2, skillrank: 15, yellow: 70, green: 90, gray: 110, reagents: "Strange Dust x2, Rare Thing", reagent_ids: "10940:2,99999:1" },
    ],
  };
  const r: any = await findEnchantsAt(deps, { slot: "chest", house: 113 });
  assert.equal(r.enchants[0].reagent_cost, "0g 1s 0c");
  assert.deepEqual(r.enchants[0].not_listed, ["Rare Thing"]);
  assert.deepEqual(r.house, { id: 113, name: "Horde Auction House" });
  // An enchant-name filter is not a character name: costs still come back.
  const byName: any = await findEnchantsAt(deps, { name: "stamina", house: 113 });
  assert.equal(byName.enchants[0].reagent_cost, "0g 1s 0c");
  // Without auction data the enchants still come back, just without costs.
  const empty = setup();
  (empty.deps as any).fanDb = (deps as any).fanDb;
  const r2: any = await findEnchantsAt(empty.deps, { slot: "chest", house: 113 });
  assert.equal(r2.enchants[0].name, "Stamina +2");
  assert.equal(r2.enchants[0].reagent_cost, undefined);
});

// ---- find_flips and trend warnings ----

/** Hourly commodity snapshots for `hours` hours ending an hour ago, one row per item: `median(h)` per hours-before-the-last; the last has `lastLadder`. */
function hourlyItems(store: AuctionStore, hours: number, items: { key: string; median: (h: number) => number; lastLadder: [number, number][] }[], quantity = 10) {
  const end = Math.floor((Date.now() - HOUR) / 1000) * 1000;
  for (let h = hours; h >= 0; h--) {
    const rows = items.map((it) => {
      const m = it.median(h);
      const ladder: [number, number][] = h === 0 ? it.lastLadder : [[m, quantity]];
      return { key: it.key, m, ladder };
    });
    store.saveSnapshot(113, "commodities", end - h * HOUR, {
      items: rows.map((r) => ({ itemKey: r.key, itemId: parseInt(r.key, 10), low: r.ladder[0][0], median: r.m, quantity, listings: r.ladder.length })),
      ladders: new Map(rows.map((r) => [r.key, r.ladder.map(([price, q]) => ({ price, quantity: q }))])),
    });
  }
  return end;
}

/** hourlyItems for "2840" alone. */
const hourlySeries = (store: AuctionStore, hours: number, median: (h: number) => number, lastLadder: [number, number][], quantity = 10) =>
  hourlyItems(store, hours, [{ key: "2840", median, lastLadder }], quantity);

test("find_flips envelope: a discounted candidate with no sales record is rejected as no_sales_data", async () => {
  const { deps, store } = setup();
  const end = hourlySeries(store, 7 * 24, () => 1000, [[600, 1], [1000, 9]]);
  const r: any = await findFlips(deps, { house: 113 });
  assert.deepEqual(r.house, { id: 113, name: "Horde Auction House" });
  assert.equal(r.as_of, new Date(end).toISOString());
  assert.match(r.prices_from, /^Blizzard snapshot/);
  assert.ok("next_blizzard_prices" in r);
  assert.equal(r.params.min_discount, 0.25);
  assert.equal(r.params.sales_adjust, 0.6);
  assert.equal(r.params.budget_copper, null);
  assert.deepEqual(r.flips, []);
  assert.equal(r.rejected, undefined);
  assert.match(r.note, /sales_adjust/);
  assert.match(r.note, /market/);
  assert.match(r.note, /deposit/);
  const w: any = await findFlips(deps, { house: 113, include_rejected: true, compact: false });
  assert.equal(w.rejected.length, 1);
  assert.equal(w.rejected[0].name, "Copper Bar");
  assert.equal(w.rejected[0].id, 2840);
  assert.equal(w.rejected[0].reason, "no_sales_data");
  assert.equal(w.rejected[0].key_numbers.cheapest, fmt.money(600));
  assert.equal(w.rejected[0].key_numbers.relist_cap, fmt.money(1000));
  assert.equal(w.rejected[0].key_numbers.discount, "-40%");
  const empty: any = await findFlips(setup().deps, { house: 113 });
  assert.equal(empty.status, "no data yet");
});

test("find_flips rejects a falling item with include_rejected", async () => {
  const { deps, store } = setup();
  // 1000 until five days ago, then a steady fall to 600 now.
  hourlySeries(store, 7 * 24, (h) => (h >= 120 ? 1000 : Math.round(600 + (400 * h) / 120)), [[400, 1], [700, 9]]);
  const r: any = await findFlips(deps, { house: 113, include_rejected: true, compact: false });
  assert.deepEqual(r.flips, []);
  assert.equal(r.rejected[0].reason, "falling");
  assert.match(r.rejected[0].key_numbers.change_5d, /^-\d+%$/);
});

test("deals and snipes rows carry change_3d, change_5d, supply_growth and warning", async () => {
  const { deps, store } = setup();
  // 1000 until three days ago, 700 since; the last snapshot lists 2 at 300 under 5 at 700 (the snipe leaves out the 300s; the deal's cutoff of 700 covers every listing, so its trend is from the previous window).
  hourlySeries(store, 7 * 24, (h) => (h > 72 ? 1000 : 700), [[300, 2], [700, 5]], 5);
  const d: any = await findAuctionDeals(deps, { house: 113 });
  assert.equal(d.deals.length, 1);
  assert.equal(d.deals[0].trend_from_previous_window, true);
  const s: any = await findAuctionSnipes(deps, { house: 113 });
  assert.equal(s.snipes.length, 1);
  for (const row of [d.deals[0], s.snipes[0]]) {
    assert.equal(row.change_3d, "-30%");
    assert.equal(row.change_5d, "-30%");
    assert.equal(row.supply_growth, "×1.0");
    assert.equal(row.warning, "falling");
  }
  // Short history: null changes, the short_history warning, and the row is still returned.
  const short = setup();
  hourlySeries(short.store, 30, () => 1000, [[300, 2], [1000, 5]], 5);
  const sn: any = await findAuctionSnipes(short.deps, { house: 113 });
  assert.equal(sn.snipes.length, 1);
  assert.equal(sn.snipes[0].change_3d, null);
  assert.equal(sn.snipes[0].supply_growth, null);
  assert.equal(sn.snipes[0].warning, "short_history");
});

/** 1000 for six days, then `low` for the last 24 hours: the series median follows the cheap listing. */
const dipSeries = (store: AuctionStore, lastLadder: [number, number][], low = 600) =>
  hourlySeries(store, 7 * 24, (h) => (h < 24 ? low : 1000), lastLadder, 10);

test("find_auction_snipes: the snipe's own cheap listing does not make it falling", async () => {
  const { deps, store } = setup();
  // The last 24 h median is the one cheap listing (600); the rest sit at the 3-days-ago median (1000).
  hourlySeries(store, 7 * 24, (h) => (h > 72 ? 1000 : 600), [[600, 1], [1000, 9]]);
  const s: any = await findAuctionSnipes(deps, { house: 113 });
  assert.equal(s.snipes.length, 1);
  assert.equal(s.snipes[0].change_3d, "+0%");
  assert.notEqual(s.snipes[0].warning, "falling");
  assert.equal(s.snipes[0].trend_from_previous_window, undefined);
});

test("find_auction_deals: the qualifying steps are left out of the warning's trend", async () => {
  const { deps, store } = setup();
  // median_7d 1000, threshold 0.3: cutoff 700, inclusive, so the 600 and 700 listings are left out of "now".
  hourlySeries(store, 7 * 24, (h) => (h > 72 ? 1000 : 600), [[600, 1], [700, 1], [1000, 8]]);
  const d: any = await findAuctionDeals(deps, { house: 113 });
  assert.equal(d.deals.length, 1);
  assert.equal(d.deals[0].change_3d, "+0%");
  assert.notEqual(d.deals[0].warning, "falling");
  assert.equal(d.deals[0].trend_from_previous_window, undefined);
  // A listing just over the cutoff stays in: now is the median of 710 and 1000 listings, still falling.
  const over = setup();
  hourlySeries(over.store, 7 * 24, (h) => (h > 72 ? 1000 : 600), [[600, 1], [710, 9]]);
  const o: any = await findAuctionDeals(over.deps, { house: 113 });
  assert.equal(o.deals[0].change_3d, "-29%");
  assert.equal(o.deals[0].warning, "falling");
});

test("trend_from_previous_window appears only when every listing is under the cutoff", async () => {
  const everyUnder = setup();
  dipSeries(everyUnder.store, [[600, 5]]);
  const d: any = await findAuctionDeals(everyUnder.deps, { house: 113 });
  assert.equal(d.deals.length, 1);
  assert.equal(d.deals[0].trend_from_previous_window, true);
  assert.notEqual(d.deals[0].warning, "falling");
  // No snipe case: a snipe's cutoff is its dearest cheap step and the next price up always stays in, so it never takes this path.
  const some = setup();
  dipSeries(some.store, [[600, 1], [1000, 9]]);
  const d2: any = await findAuctionDeals(some.deps, { house: 113 });
  assert.equal(d2.deals.length, 1);
  assert.ok(!("trend_from_previous_window" in d2.deals[0]));
});

test("TREND_DESCRIPTION states the warning thresholds find_flips' defaults use, and no_trend_data", () => {
  const d = FLIP_DEFAULTS;
  assert.ok(TREND_DESCRIPTION.includes(`under ${d.minHistoryDays} days`));
  assert.ok(TREND_DESCRIPTION.includes(`${Math.round(d.maxDrop3d * 100)}%`));
  assert.ok(TREND_DESCRIPTION.includes(`×${d.maxSupplyGrowth} with ${FLOOD_MIN_QUANTITY}+ listed`));
  assert.ok(TREND_DESCRIPTION.includes("no_trend_data"));
});

test("deals and snipes rows with no data 3 days ago warn no_trend_data", async () => {
  const { deps, store } = setup();
  // A steady week, but nothing in the 24 h window ending 3 days before the last snapshot (72..95 hours before it).
  const end = Math.floor((Date.now() - HOUR) / 1000) * 1000;
  for (let h = 7 * 24; h >= 0; h--) {
    if (h >= 72 && h < 96) continue;
    const ladder: [number, number][] = h === 0 ? [[300, 2], [1000, 5]] : [[1000, 5]];
    store.saveSnapshot(113, "commodities", end - h * HOUR, {
      items: [{ itemKey: "2840", itemId: 2840, low: ladder[0][0], median: 1000, quantity: 5, listings: ladder.length }],
      ladders: new Map([["2840", ladder.map(([price, quantity]) => ({ price, quantity }))]]),
    });
  }
  const d: any = await findAuctionDeals(deps, { house: 113 });
  const s: any = await findAuctionSnipes(deps, { house: 113 });
  assert.equal(d.deals.length, 1);
  assert.equal(s.snipes.length, 1);
  for (const row of [d.deals[0], s.snipes[0]]) {
    assert.equal(row.change_3d, null);
    assert.equal(row.supply_growth, null);
    assert.equal(row.change_5d, "+0%");
    assert.equal(row.warning, "no_trend_data");
  }
});

test("find_flips returns a flip with its buy plan, your deposit per unit and the vendor sell price", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, () => 2_000_000, [[1_000_000, 1], [2_000_000, 9]]);
  // Your record on house 113: three sold mails (1.5 a day over 2 days) and three posts with deposits of 300, 250 and 400 a unit.
  const now = Date.now();
  const base = { account: "acc", character: "Hero", house: 113, itemId: 2840, itemKey: "2840", itemName: "Copper Bar", link: "|Hitem:2840|h", unitPrice: 2_000_000, duration: 2, auctionId: null, commodity: true };
  const posts: [string, number, number][] = [["p1", 1, 300], ["p2", 2, 500], ["p3", 1, 400]];
  for (const [i, [postId, quantity, deposit]] of posts.entries()) store.sales.savePost({ ...base, postId, quantity, deposit, atMs: now - 2 * DAYMS + (i + 1) * HOUR });
  store.sales.savePost({ ...base, postId: "p4", quantity: 1, deposit: null, atMs: now - DAYMS }); // no deposit recorded: ignored
  store.sales.saveMailRead("acc", [0, 1, 2].map((i) => ({
    account: "acc", character: "Hero", kind: "sold" as const, itemName: "Copper Bar", count: 1, money: 1_900_000, sentMs: now - DAYMS + i * HOUR, house: 113,
    itemId: 2840, link: null, other: null, bid: null, buyout: 2_000_000, deposit: null, cut: 100_000, invoice: true, firstSeenMs: now - DAYMS + i * HOUR,
  })));
  const api = { get: async (path: string) => (path.includes("auctions/index") ? INDEX : { name: "Copper Bar", sell_price: 25 }) } as any;
  const items = new ItemNames(api, deps.cacheDir, { table: async () => [] });
  // The 9 units at 2,000,000 are inside the band above the relist: (1 + 9) ÷ 1.5 days, so allow a week.
  const r: any = await findFlips({ ...deps, api, items }, { house: 113, max_days_to_sell: 7 });
  assert.equal(r.flips.length, 1);
  const f = r.flips[0];
  assert.equal(f.name, "Copper Bar");
  assert.equal(f.variant, undefined);
  assert.deepEqual(f.buy, { units: 1, steps: [{ price: fmt.money(1_000_000), qty: 1 }], total_cost: fmt.money(1_000_000) });
  assert.equal(f.relist_at, fmt.money(1_999_999)); // 1c under the next listing
  assert.equal(f.relist_basis, "recent_48h");
  assert.equal(f.profit_total, fmt.money(899_999));
  assert.equal(f.roi, "+90%");
  assert.deepEqual(f.sells_per_day, { raw: 1.5, adjusted: 1.5, source: "yours" }); // your own rate is not adjusted
  assert.equal(f.days_to_sell, 6.7);
  assert.deepEqual(f.trend, { change_1d: "+0%", change_3d: "+0%", change_5d: "+0%" });
  assert.deepEqual(f.supply, { now: 10, three_days_ago: 10, growth: "×1.0" });
  assert.equal(f.medians.d7, fmt.money(2_000_000));
  assert.ok(f.history_days >= 7);
  assert.equal(f.vendor_sell_price, fmt.money(25));
  assert.equal(f.deposit_per_unit, fmt.money(300));
  // 7 history days are under spike_baseline_days (14): the spike check is skipped and flagged.
  assert.deepEqual(f.flags, ["short_sales_window", "no_30d_baseline"]);
  // Without a recorded deposit or a vendor price: the fields are left out and the flag says so.
  const bare = setup();
  hourlySeries(bare.store, 7 * 24, () => 2_000_000, [[1_000_000, 1], [2_000_000, 9]]);
  for (const [i, [postId, quantity]] of posts.entries()) bare.store.sales.savePost({ ...base, postId, quantity, deposit: null, atMs: now - 2 * DAYMS + (i + 1) * HOUR });
  bare.store.sales.saveMailRead("acc", [0, 1, 2].map((i) => ({
    account: "acc", character: "Hero", kind: "sold" as const, itemName: "Copper Bar", count: 1, money: 1_900_000, sentMs: now - DAYMS + i * HOUR, house: 113,
    itemId: 2840, link: null, other: null, bid: null, buyout: 2_000_000, deposit: null, cut: 100_000, invoice: true, firstSeenMs: now - DAYMS + i * HOUR,
  })));
  const b: any = await findFlips(bare.deps, { house: 113, max_days_to_sell: 7 });
  assert.equal(b.flips[0].deposit_per_unit, undefined);
  assert.equal(b.flips[0].vendor_sell_price, undefined);
  assert.deepEqual(b.flips[0].flags, ["short_sales_window", "no_30d_baseline", "no_deposit_data"]);
});

test("find_flips gives the same answer when hourly rows may be pruned inside the week (no series shortcut)", async () => {
  for (const hourlyDays of [14, 3]) {
    const { deps, store } = setup(hourlyDays);
    hourlySeries(store, 7 * 24, () => 1000, [[600, 1], [1000, 9]]);
    const ok: any = await findFlips(deps, { house: 113, include_rejected: true });
    assert.equal(ok.rejected[0].reason, "no_sales_data", `hourlyDays ${hourlyDays}`);
    const none: any = await findFlips(deps, { house: 113, include_rejected: true, min_discount: 0.5 });
    assert.deepEqual(none.rejected, [], `hourlyDays ${hourlyDays}: 40% off is no candidate at min_discount 0.5`);
  }
});

test("find_flips lists rejections most discounted first", async () => {
  const { deps, store } = setup();
  const falling = (h: number) => (h >= 120 ? 1000 : Math.round(600 + (400 * h) / 120));
  hourlyItems(store, 7 * 24, [
    { key: "2841", median: falling, lastLadder: [[300, 1], [700, 9]] },
    { key: "2843", median: falling, lastLadder: [[400, 1], [700, 9]] },
    { key: "2840", median: falling, lastLadder: [[100, 1], [700, 9]] },
    { key: "2842", median: falling, lastLadder: [[200, 1], [700, 9]] },
    { key: "2844", median: () => 1000, lastLadder: [[950, 1], [1000, 9]] }, // no candidate
  ]);
  const r: any = await findFlips(deps, { house: 113, include_rejected: true });
  assert.deepEqual(r.rejected.map((x: any) => x.id), [2840, 2842, 2841, 2843]);
  assert.ok(r.rejected.every((x: any) => x.reason === "falling"));
  const ds = r.rejected.map((x: any) => -parseInt(x.discount, 10));
  assert.deepEqual(ds, [...ds].sort((a, b) => b - a));
});

test("find_flips finds your deposit for a suffix variant from posts of the plain item id", async () => {
  const { deps, store } = setup();
  hourlyItems(store, 7 * 24, [{ key: "2840:12742", median: () => 2_000_000, lastLadder: [[1_000_000, 1], [2_000_000, 9]] }]);
  const now = Date.now();
  // The addon records posts under the plain id, whatever the suffix.
  const base = { account: "acc", character: "Hero", house: 113, itemId: 2840, itemKey: "2840", itemName: "Copper Bar", link: "|Hitem:2840|h", unitPrice: 2_000_000, duration: 2, auctionId: null, commodity: true };
  for (const [i, deposit] of [300, 500, 400].entries()) store.sales.savePost({ ...base, postId: `p${i}`, quantity: 1, deposit, atMs: now - 2 * DAYMS + (i + 1) * HOUR });
  store.sales.savePost({ ...base, postId: "other", itemId: 2841, itemKey: "2841", quantity: 1, deposit: 9999, atMs: now - DAYMS }); // another item
  store.sales.savePost({ ...base, postId: "elsewhere", house: 110, quantity: 1, deposit: 9999, atMs: now - DAYMS }); // another house
  store.sales.saveMailRead("acc", [0, 1, 2].map((i) => ({
    account: "acc", character: "Hero", kind: "sold" as const, itemName: "Copper Bar", count: 1, money: 1_900_000, sentMs: now - DAYMS + i * HOUR, house: 113,
    itemId: 2840, link: null, other: null, bid: null, buyout: 2_000_000, deposit: null, cut: 100_000, invoice: true, firstSeenMs: now - DAYMS + i * HOUR,
  })));
  const r: any = await findFlips(deps, { house: 113, max_days_to_sell: 7 }); // 9 competing units at 1.5 a day
  assert.equal(r.flips.length, 1);
  assert.equal(r.flips[0].variant, "bonus 12742");
  assert.equal(r.flips[0].deposit_per_unit, fmt.money(400));
  assert.ok(!r.flips[0].flags.includes("no_deposit_data"));
});

/** Early leavers of `key` on house 113 `daysAgo` days back: `auctions` probably-sold auctions at `price`, recorded through saveLeftInterval. */
function seedSold(store: AuctionStore, key: string, price: number, auctions: number, daysAgo = 2) {
  const at = Date.now() - daysAgo * DAYMS;
  store.saveLeftInterval(113, "commodities", at, [], "first");
  const comparison = {
    gapS: 3600,
    perKey: new Map([[key, { earlyQty: auctions, earlyListings: auctions, earlyCheapQty: 0, lateQty: 0, lateListings: 0, partialQty: 0, prevQty: 0 }]]),
    check: new Map(),
    sold: new Map([[key, new Map([[price, { qty: auctions, auctions }]])]]),
  };
  store.saveLeftInterval(113, "commodities", at + HOUR, [], comparison as any);
}

/** Your record on house 113: three sold mails of item 2840 (1.5 a day over 2 days). */
function seedYourSales(store: AuctionStore) {
  const now = Date.now();
  store.sales.saveMailRead("acc", [0, 1, 2].map((i) => ({
    account: "acc", character: "Hero", kind: "sold" as const, itemName: "Copper Bar", count: 1, money: 1_900_000, sentMs: now - DAYMS + i * HOUR, house: 113,
    itemId: 2840, link: null, other: null, bid: null, buyout: 2_000_000, deposit: null, cut: 100_000, invoice: true, firstSeenMs: now - DAYMS + i * HOUR,
  })));
}

test("find_flips shows spike_ratio, sold figures and competing_units on a flip", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 20 * 24, () => 2_000_000, [[1_000_000, 1], [2_000_000, 9]]);
  seedYourSales(store);
  seedSold(store, "2840", 1_900_000, 3);
  const r: any = await findFlips(deps, { house: 113, max_days_to_sell: 7, max_spike_ratio: 1.2, spike_baseline_days: 10, min_sold_count: 3, competing_band: 0.2 });
  assert.equal(r.flips.length, 1);
  const f = r.flips[0];
  assert.equal(f.spike_ratio, 1);
  assert.equal(f.sold_median_30d, fmt.money(1_900_000));
  assert.equal(f.sold_count_30d, 3);
  assert.equal(f.competing_units, 9);
  assert.ok(!f.flags.includes("no_30d_baseline"));
  assert.equal(r.params.max_spike_ratio, 1.2);
  assert.equal(r.params.spike_baseline_days, 10);
  assert.equal(r.params.min_sold_count, 3);
  assert.equal(r.params.competing_band, 0.2);
  const d: any = await findFlips(deps, { house: 113, max_days_to_sell: 7 });
  assert.equal(d.params.max_spike_ratio, 1.5);
  assert.equal(d.params.spike_baseline_days, 14);
  assert.equal(d.params.min_sold_count, 2);
  assert.equal(d.params.competing_band, 0.1);
  assert.match(d.note, /competing/);
});

test("find_flips relists a single-listing item at its recorded sale price", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 20 * 24, () => 2_000_000, [[1_000_000, 1]], 1);
  seedYourSales(store);
  seedSold(store, "2840", 1_500_000, 1, 3);
  seedSold(store, "2840", 1_500_000, 1, 2);
  const r: any = await findFlips(deps, { house: 113, max_days_to_sell: 7 });
  assert.equal(r.flips.length, 1);
  assert.equal(r.flips[0].relist_basis, "sold_30d");
  assert.equal(r.flips[0].relist_at, fmt.money(1_500_000));
  assert.equal(r.flips[0].sold_count_30d, 2);
  assert.ok(r.flips[0].flags.includes("single_listing_market"));
});

test("find_flips gives sales_recorded_since and notes a sale record younger than 30 days", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, () => 2_000_000, [[1_000_000, 1], [2_000_000, 9]]);
  const none: any = await findFlips(deps, { house: 113 });
  assert.equal(none.sales_recorded_since, null);
  assert.ok("sales_recorded_since" in none);
  assert.match(none.note, /No sale prices are recorded for this house yet, so sold_count_30d/);
  seedSold(store, "2840", 1_500_000, 1, 3);
  const day = new Date(Math.floor((Date.now() - 3 * DAYMS + HOUR) / DAYMS) * DAYMS).toISOString().slice(0, 10);
  for (const args of [{ house: 113 }, { house: 113, items: [2840] }]) {
    const r: any = await findFlips(deps, args);
    assert.equal(r.sales_recorded_since, day, JSON.stringify(args));
    assert.ok(r.note.includes(`recorded only since ${day}`), r.note);
    assert.match(r.note, /sold_count_30d and no_sale_evidence/);
    assert.match(r.note, /2 recorded sales of that exact variant/);
  }
  const strict: any = await findFlips(deps, { house: 113, min_sold_count: 3 });
  assert.match(strict.note, /3 recorded sales of that exact variant/);
  // A record reaching back 30 days or more: no such note.
  const back = setup();
  hourlySeries(back.store, 7 * 24, () => 2_000_000, [[1_000_000, 1], [2_000_000, 9]]);
  seedSold(back.store, "2840", 1_500_000, 1, 31);
  const old: any = await findFlips(back.deps, { house: 113 });
  assert.equal(old.sales_recorded_since, new Date(Math.floor((Date.now() - 31 * DAYMS + HOUR) / DAYMS) * DAYMS).toISOString().slice(0, 10));
  assert.ok(!old.note.includes("recorded only since"), old.note);
});

test("find_flips flags unknown_variant for a bonus set the suffix catalog lacks", async () => {
  const { deps, store } = setup();
  mergeSuffixes(store, { "12718": { name: "of the Defender", stats: { Stamina: 5 } } });
  const ladder: [number, number][] = [[1_000_000, 1], [2_000_000, 9]];
  hourlyItems(store, 7 * 24, [
    { key: "2840:13023", median: () => 2_000_000, lastLadder: ladder },
    { key: "2840:12718", median: () => 2_000_000, lastLadder: ladder },
    { key: "2840", median: () => 2_000_000, lastLadder: ladder },
  ]);
  seedYourSales(store);
  const r: any = await findFlips(deps, { house: 113, max_days_to_sell: 7 });
  assert.equal(r.flips.length, 3);
  const by = (v: string | undefined) => r.flips.find((f: any) => f.variant === v);
  assert.equal(by("bonus 13023").flags.includes("unknown_variant"), true);
  assert.equal(by("of the Defender (Stamina)")?.flags.includes("unknown_variant"), false);
  assert.equal(by(undefined).flags.includes("unknown_variant"), false);
});

test("find_flips rejects a spike with include_rejected", async () => {
  const { deps, store } = setup();
  // 1,000,000 until six days ago, 2,000,000 since: the cap is twice the 30-day median.
  hourlySeries(store, 20 * 24, (h) => (h >= 6 * 24 ? 1_000_000 : 2_000_000), [[1_000_000, 1], [2_000_000, 9]]);
  seedYourSales(store);
  const r: any = await findFlips(deps, { house: 113, include_rejected: true, max_days_to_sell: 7, compact: false });
  assert.deepEqual(r.flips, []);
  assert.equal(r.rejected[0].reason, "spike");
  assert.ok(r.rejected[0].key_numbers.spike_ratio > 1.5);
  assert.equal(r.rejected[0].key_numbers.sold_count_30d, 0);
  const loose: any = await findFlips(deps, { house: 113, max_spike_ratio: 3, max_days_to_sell: 7 });
  assert.equal(loose.flips.length, 1);
});

/** Your sold mails of an item on house 113: three over 2 days (1.5 a day), and a post with a deposit when `deposit` is given. */
function seedSalesOf(store: AuctionStore, itemId: number, deposit?: number) {
  const now = Date.now();
  store.sales.saveMailRead("acc", [0, 1, 2].map((i) => ({
    account: "acc", character: "Hero", kind: "sold" as const, itemName: `Item ${itemId}`, count: 1, money: 570_000, sentMs: now - 2 * DAYMS + i * 16 * HOUR, house: 113,
    itemId, link: null, other: null, bid: null, buyout: 600_000, deposit: null, cut: 30_000, invoice: true, firstSeenMs: now - 2 * DAYMS + i * 16 * HOUR,
  })));
  if (deposit !== undefined) {
    store.sales.savePost({ account: "acc", character: "Hero", house: 113, itemId, itemKey: String(itemId), itemName: `Item ${itemId}`, link: `|Hitem:${itemId}|h`, unitPrice: 600_000, duration: 2, auctionId: null, commodity: true, postId: `p${itemId}`, quantity: 1, deposit, atMs: now - DAYMS });
  }
}

/** An 8-step ladder (1,000,000 up by 1,000 a step) under two units at the 2,000,000 median. */
const EIGHT_STEPS: [number, number][] = [...Array.from({ length: 8 }, (_, i): [number, number] => [1_000_000 + i * 1000, 1]), [2_000_000, 2]];

test("compact buy plans show 5 steps and one summary step", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, () => 2_000_000, EIGHT_STEPS);
  seedYourSales(store);
  const r: any = await findFlips(deps, { house: 113, max_days_to_sell: 30 });
  assert.equal(r.flips.length, 1);
  const steps = r.flips[0].buy.steps;
  assert.equal(r.flips[0].buy.units, 8);
  assert.equal(steps.length, 6);
  assert.deepEqual(steps[0], { price: fmt.money(1_000_000), qty: 1 });
  assert.equal(steps[5], `+3 more steps, 3 units, up to ${fmt.money(1_007_000)}`);
  const full: any = await findFlips(deps, { house: 113, max_days_to_sell: 30, compact: false });
  assert.equal(full.flips[0].buy.steps.length, 8);
  assert.equal(full.flips[0].buy.steps[7].price, fmt.money(1_007_000));
  assert.equal(r.params.compact, true);
  assert.equal(full.params.compact, false);
});

test("compact rejected rows keep reason, discount and the failing check's values", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 20 * 24, (h) => (h >= 6 * 24 ? 1_000_000 : 2_000_000), [[1_000_000, 1], [2_000_000, 9]]);
  seedYourSales(store);
  const r: any = await findFlips(deps, { house: 113, include_rejected: true, max_days_to_sell: 7 });
  assert.equal(r.rejected[0].reason, "spike");
  assert.deepEqual(Object.keys(r.rejected[0]), ["name", "id", "reason", "discount", "spike_ratio", "relist_cap", "median_30d", "max_spike_ratio"]);
  assert.equal(r.rejected[0].discount, "-50%");
  assert.equal(r.rejected[0].relist_cap, fmt.money(2_000_000));
  assert.match(r.rejected[0].median_30d, /g/);
  assert.equal(r.rejected[0].max_spike_ratio, 1.5);
  assert.equal(r.rejected[0].key_numbers, undefined);
  const full: any = await findFlips(deps, { house: 113, include_rejected: true, max_days_to_sell: 7, compact: false });
  assert.equal(full.rejected[0].values, undefined);
  assert.ok("sold_count_30d" in full.rejected[0].key_numbers && "spike_ratio" in full.rejected[0].key_numbers && "cheapest" in full.rejected[0].key_numbers);
});

test("compact rows print falling limits as percents, and a no_sales_data row shows a null per_day", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, (h) => (h >= 120 ? 1000 : Math.round(600 + (400 * h) / 120)), [[400, 1], [700, 9]]);
  const r: any = await findFlips(deps, { house: 113, include_rejected: true });
  assert.equal(r.rejected[0].reason, "falling");
  assert.equal(r.rejected[0].max_drop_3d, "-20%");
  assert.equal(r.rejected[0].max_drop_5d, "-20%");
  assert.match(r.rejected[0].change_5d, /^-\d+%$/);
  const none = setup();
  hourlySeries(none.store, 7 * 24, () => 1000, [[600, 1], [1000, 9]]);
  const n: any = await findFlips(none.deps, { house: 113, include_rejected: true });
  assert.equal(n.rejected[0].reason, "no_sales_data");
  assert.equal(n.rejected[0].per_day, null);
  // A no_sale_evidence row leaves out the 7-day mean listed (context, not the decision).
  const single = setup();
  hourlySeries(single.store, 7 * 24, () => 2_000_000, [[1_000_000, 1]], 1);
  const s: any = await findFlips(single.deps, { house: 113, include_rejected: true });
  assert.equal(s.rejected[0].reason, "no_sale_evidence");
  assert.deepEqual(Object.keys(s.rejected[0]), ["name", "id", "reason", "discount", "sold_count_30d", "min_sold_count"]);
});

test("rejected_limit caps the rejected list; compact defaults to 25, full to 100", async () => {
  const { deps, store } = setup();
  const falling = (h: number) => (h >= 120 ? 1000 : Math.round(600 + (400 * h) / 120));
  hourlyItems(store, 7 * 24, Array.from({ length: 110 }, (_, i) => ({ key: String(4000 + i), median: falling, lastLadder: [[100 + i, 1], [700, 9]] as [number, number][] })));
  const a: any = await findFlips(deps, { house: 113, include_rejected: true });
  assert.equal(a.rejected.length, 25);
  assert.equal(a.params.rejected_limit, 25);
  const b: any = await findFlips(deps, { house: 113, include_rejected: true, compact: false });
  assert.equal(b.rejected.length, 100);
  assert.equal(b.params.rejected_limit, 100);
  const c: any = await findFlips(deps, { house: 113, include_rejected: true, rejected_limit: 3 });
  assert.equal(c.rejected.length, 3);
  assert.equal(c.params.rejected_limit, 3);
  assert.deepEqual(c.rejected.map((x: any) => x.id), a.rejected.slice(0, 3).map((x: any) => x.id));
  const off: any = await findFlips(deps, { house: 113, rejected_limit: 3 });
  assert.equal(off.rejected, undefined);
  assert.equal(off.params.rejected_limit, 3);
  assert.ok(REJECTED_LIMIT.safeParse(100).success);
  assert.ok(!REJECTED_LIMIT.safeParse(101).success);
  assert.ok(!REJECTED_LIMIT.safeParse(0).success);
});

test("no flip row carries a sells note", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, () => 2_000_000, EIGHT_STEPS);
  seedYourSales(store);
  for (const compact of [true, false]) {
    const r: any = await findFlips(deps, { house: 113, max_days_to_sell: 30, compact });
    assert.equal(r.flips.length, 1);
    assert.ok(!JSON.stringify(r.flips).includes('"note"'));
    assert.equal(r.flips[0].sells_per_day.note, undefined);
  }
});

test("compact output of a large call stays near the measured size (37.9 KB bound)", async () => {
  const { deps, store } = setup();
  const api = { get: async (path: string) => (path.includes("auctions/index") ? INDEX : { name: "Copper Bar", sell_price: 2500 }) } as any;
  const items = new ItemNames(api, deps.cacheDir, { table: async () => [] });
  // Gold-range prices: flips relist near 60g, bought from 30g up; 12-step ladders.
  const flipKeys = Array.from({ length: 24 }, (_, i) => String(3000 + i));
  const flipLadder = [...Array.from({ length: 12 }, (_, i): [number, number] => [300_000 + i * 2000, 1]), [600_000, 2]] as [number, number][];
  // 26 candidates of each rejected kind, discounts interleaved so the 25 shown mix them.
  const cap = 500_000;
  const kinds = ["falling", "spike", "too_slow", "no_discount", "no_sales_data"] as const;
  const cheapAt = (k: number, i: number) => Math.round(cap * (1 - (0.5 + i * 0.0075 + k * 0.0015)));
  const rej = kinds.flatMap((kind, k) =>
    Array.from({ length: 26 }, (_, i) => {
      const key = String(4000 + k * 100 + i);
      const cheap = cheapAt(k, i);
      switch (kind) {
        case "falling": return { key, median: (h: number) => (h >= 120 ? cap * 1.6 : Math.round(cap + (cap * 0.6 * h) / 120)), lastLadder: [[cheap, 1], [cap, 9]] as [number, number][] };
        case "spike": return { key, median: (h: number) => (h >= 6 * 24 ? cap / 2 : cap), lastLadder: [[cheap, 1], [cap, 9]] as [number, number][] };
        case "too_slow": return { key, median: () => cap, lastLadder: [[cheap, 1], [cap, 300]] as [number, number][] };
        case "no_discount": return { key, median: (h: number) => (h % 12 === 6 ? cap * 2 : cap), lastLadder: [[Math.round(cap * 0.9), 1], [cap, 9]] as [number, number][] };
        default: return { key, median: () => cap, lastLadder: [[cheap, 1], [cap, 9]] as [number, number][] };
      }
    }),
  );
  hourlyItems(store, 20 * 24, [...flipKeys.map((key) => ({ key, median: () => 600_000, lastLadder: flipLadder })), ...rej]);
  flipKeys.forEach((k, i) => seedSalesOf(store, parseInt(k, 10), i % 2 ? 4000 : undefined)); // half have a recorded deposit
  for (const r of rej.filter((x) => parseInt(x.key, 10) % 100 < 26 && Math.floor((parseInt(x.key, 10) - 4000) / 100) === 2)) seedSalesOf(store, parseInt(r.key, 10)); // too_slow ones have sales
  const r: any = await findFlips({ ...deps, api, items }, { house: 113, include_rejected: true, max_days_to_sell: 30, min_profit_copper: 1000 });
  assert.equal(r.flips.length, 20);
  assert.ok(r.flips.every((f: any) => f.buy.units === 12 && f.buy.steps.length === 6 && f.vendor_sell_price));
  assert.ok(r.flips.some((f: any) => f.flags.length > 0) && r.flips.some((f: any) => f.deposit_per_unit));
  assert.equal(r.rejected.length, 25);
  const reasons = new Set(r.rejected.map((x: any) => x.reason));
  // no_discount rows are rejected too but never reach the top 25: their discount is under min_discount, below every other row's.
  for (const reason of ["falling", "spike", "too_slow", "no_sales_data"]) assert.ok(reasons.has(reason), `no ${reason} row`);
  const size = JSON.stringify(r, null, 2).length;
  console.log(`compact large find_flips result: ${size} bytes`);
  // Measured 36,089 bytes on this realistic mix (20 flips of ~1.4 KB each, 25 mixed rejected rows). The spec's "about 30 KB / 35 KB"
  // target does not hold for it; by decision only buy plans and rejected rows are trimmed, so the bound is the measured size + 5%.
  assert.ok(size < 37_900, `${size} bytes`);
});

test("formatCheckValues prints supply growth and its limit alike", () => {
  assert.deepEqual(formatCheckValues({ supply_growth: 2.44, quantity_latest: 6, max_supply_growth: 2 }), {
    supply_growth: "×2.4",
    quantity_latest: 6,
    max_supply_growth: "×2.0",
  });
  assert.deepEqual(formatCheckValues({ history_days: 3, min_history_days: 5, relist_cap: null }), { history_days: 3, min_history_days: 5, relist_cap: null });
});

test("items: every check of a named item, pass or fail", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, (h) => (h >= 120 ? 1000 : Math.round(600 + (400 * h) / 120)), [[400, 1], [700, 9]]);
  const r: any = await findFlips(deps, { house: 113, items: ["Copper Bar"] });
  assert.equal(r.flips, undefined);
  assert.equal(r.rejected, undefined);
  assert.deepEqual(r.params.items, ["Copper Bar"]);
  assert.ok("as_of" in r && "prices_from" in r && "next_blizzard_prices" in r && r.note);
  assert.equal(r.items.length, 1);
  const e = r.items[0];
  assert.equal(e.name, "Copper Bar");
  assert.equal(e.id, 2840);
  assert.equal(e.result, "falling");
  assert.equal(e.checks.length, 10);
  assert.equal(e.checks.find((c: any) => !c.pass).gate, "falling");
  assert.match(e.checks.find((c: any) => c.gate === "falling").change_5d, /^-\d+%$/);
});

test("items: a flip by id gives its row and all checks passing", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, () => 2_000_000, [[1_000_000, 1], [2_000_000, 9]]);
  seedYourSales(store);
  const r: any = await findFlips(deps, { house: 113, items: [2840], max_days_to_sell: 7 });
  const e = r.items[0];
  assert.equal(e.result, "flip");
  assert.equal(e.name, "Copper Bar");
  // The entry head names the item; the flip row does not repeat it.
  for (const k of ["name", "id", "variant"]) assert.ok(!(k in e.flip), k);
  assert.equal(e.flip.relist_at, fmt.money(1_999_999));
  assert.ok(e.flip.buy.steps.length >= 1);
  assert.equal(e.checks.length, 10);
  assert.ok(e.checks.every((c: any) => c.pass));
  const compact: any = await findFlips(deps, { house: 113, items: [2840], max_days_to_sell: 7, compact: false });
  assert.equal(compact.items[0].result, "flip");
});

test("items: every variant of an item, or only the named suffix", async () => {
  const { deps, store } = setup();
  mergeSuffixes(store, { "12718": { name: "of the Defender", stats: { Stamina: 5 } }, "12719": { name: "of the Bear", stats: { Stamina: 5 } } });
  const ladder: [number, number][] = [[1_000_000, 1], [2_000_000, 9]];
  hourlyItems(store, 7 * 24, [
    { key: "2840:12718", median: () => 2_000_000, lastLadder: ladder },
    { key: "2840", median: () => 2_000_000, lastLadder: ladder },
  ]);
  seedYourSales(store);
  const all: any = await findFlips(deps, { house: 113, items: [2840], max_days_to_sell: 7 });
  assert.equal(all.items.length, 2);
  assert.deepEqual(all.items.map((e: any) => e.variant).sort(), ["of the Defender (Stamina)", undefined].sort());
  const one: any = await findFlips(deps, { house: 113, items: ["Copper Bar of the Defender"], max_days_to_sell: 7 });
  assert.equal(one.items.length, 1);
  assert.equal(one.items[0].variant, "of the Defender (Stamina)");
  assert.equal(one.items[0].note, undefined);
  const unseen: any = await findFlips(deps, { house: 113, items: ["Copper Bar of the Bear"], max_days_to_sell: 7 });
  assert.equal(unseen.items.length, 2);
  assert.match(unseen.items[0].note, /no "of the bear" version/i);
  assert.equal(unseen.items[1].note, undefined, "the note appears once per item");
});

/** One commodities snapshot well before hourlyItems' series: its keys are seen on the house but not listed now. */
const seenEarlier = (store: AuctionStore, keys: string[]) =>
  store.saveSnapshot(113, "commodities", Date.now() - 400 * HOUR, {
    items: keys.map((k) => ({ itemKey: k, itemId: parseInt(k, 10), low: 500, median: 500, quantity: 1, listings: 1 })),
    ladders: new Map(keys.map((k) => [k, [{ price: 500, quantity: 1 }]])),
  });

test("items: only listed variants get an entry; the first counts the unlisted ones", async () => {
  const { deps, store } = setup();
  mergeSuffixes(store, { "12718": { name: "of the Defender", stats: { Stamina: 5 } }, "12719": { name: "of the Bear", stats: { Stamina: 5 } } });
  seenEarlier(store, ["2840:12719", "2840:12720"]);
  const ladder: [number, number][] = [[1_000_000, 1], [2_000_000, 9]];
  hourlyItems(store, 7 * 24, [
    { key: "2840:12718", median: () => 2_000_000, lastLadder: ladder },
    { key: "2840", median: () => 2_000_000, lastLadder: ladder },
  ]);
  seedYourSales(store);
  // The key is known on the house (keysFor returns it) but has no current ladder.
  assert.ok(store.itemKeysForItem(113, 2840).includes("2840:12719"));
  assert.equal(store.ladders(113, ["2840:12719"]).get("2840:12719"), undefined);
  const r: any = await findFlips(deps, { house: 113, items: [2840], max_days_to_sell: 7 });
  assert.equal(r.items.length, 2);
  assert.ok(r.items.every((e: any) => e.result !== "not_listed"));
  assert.equal(r.items[0].not_listed_variants, 2);
  assert.equal(r.items[1].not_listed_variants, undefined);
  // A named suffix seen on the house but not listed now: one not_listed entry for the item.
  const bear: any = await findFlips(deps, { house: 113, items: ["Copper Bar of the Bear"], max_days_to_sell: 7 });
  assert.deepEqual(bear.items, [{ name: "Copper Bar", id: 2840, result: "not_listed" }]);
});

test("items: an item none of whose variants is listed gives one not_listed entry", async () => {
  const { deps, store } = setup();
  mergeSuffixes(store, { "12718": { name: "of the Defender", stats: { Stamina: 5 } }, "12799": { name: "of the Bear", stats: { Stamina: 5 } } });
  seenEarlier(store, ["2840", "2840:12718", "2840:12719"]);
  hourlyItems(store, 7 * 24, [{ key: "5", median: () => 1000, lastLadder: [[1000, 1]] }]);
  const r: any = await findFlips(deps, { house: 113, items: [2840] });
  assert.deepEqual(r.items, [{ name: "Copper Bar", id: 2840, result: "not_listed" }]);
  const named: any = await findFlips(deps, { house: 113, items: ["Copper Bar of the Bear"] });
  assert.equal(named.items.length, 1);
  assert.equal(named.items[0].result, "not_listed");
  assert.equal(named.items[0].variant, undefined);
  assert.match(named.items[0].note, /no "of the bear" version/i);
});

test("items: unknown names, unlisted items and unseen suffixes give an entry, not an error", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, () => 2_000_000, [[1_000_000, 1], [2_000_000, 9]]);
  const r: any = await findFlips(deps, { house: 113, items: ["No Such Thing", 99999, 2840] });
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.items[0], { input: "No Such Thing", result: "unresolved" });
  assert.equal(r.items[1].id, 99999);
  assert.equal(r.items[1].result, "not_listed");
  assert.equal(r.items[1].checks, undefined);
  assert.equal(r.items[2].id, 2840);
});

test("items skips the candidate pass and limit", async () => {
  const { deps, store } = setup();
  hourlySeries(store, 7 * 24, () => 1000, [[1000, 1], [1000, 9]]);
  const none: any = await findFlips(deps, { house: 113, include_rejected: true });
  assert.deepEqual(none.rejected, []);
  const r: any = await findFlips(deps, { house: 113, items: [2840], limit: 1, include_rejected: true, rejected_limit: 1 });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].result, "no_discount");
  assert.equal(r.flips, undefined);
  assert.equal(r.rejected, undefined);
  assert.equal(r.items[0].checks.length, 10);
});
