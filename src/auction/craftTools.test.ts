import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuctionStore } from "./store.js";
import type { AuctionDeps } from "./tools.js";
import type { ProfessionState, Recipe } from "./recipes.js";
import { findCraftingProfit, planProfessionLeveling, resetProfessionGuard } from "./craftTools.js";

const INDEX = { auctions: [{ id: 113, name: "Horde Auction House" }] };
const LEVELS = { yellow: 50, green: 60, gray: 70 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  recipeId: 1,
  name: "Copper Rod",
  craftedItemId: 900,
  craftedQty: 1,
  reagents: [{ itemId: 500, name: "Copper Bar", quantity: 1 }],
  skill: LEVELS,
  ...over,
});
const state = (recipes: Recipe[], skill = 10, maxSkill = 75): ProfessionState => ({
  professionId: 164,
  name: "Blacksmithing",
  skill,
  maxSkill,
  recipes,
  missingSkill: [],
});

function setup(book: any, guardMs = 1000, vendor: Record<number, number> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "craft-"));
  const store = new AuctionStore(join(dir, "a.db"));
  const api = { defaultRegion: "us", get: async (p: string) => (p.includes("auctions/index") ? INDEX : {}) } as any;
  const cfg = { dbPath: "", houses: [113], hourlyDays: 14, dailyDays: 0, pollMinutes: 30, collect: false } as any;
  const items = {
    names: async (ids: number[]) => new Map(ids.map((i) => [i, `Item ${i}`])),
    name: async (i: number) => `Item ${i}`,
    vendorPrice: async (i: number) => vendor[i],
  } as any;
  const deps = { api, store, cfg, cacheDir: dir, items, recipes: book, guardMs, defaultCharacter: { name: "Test", surname: "Char" } } as unknown as AuctionDeps;
  return { store, deps };
}

const item = (id: number, low: number) => ({ itemKey: String(id), itemId: id, low, median: low, quantity: 10, listings: 2 });
function snap(store: AuctionStore, lows: Record<number, number>, ladders: Record<number, { price: number; quantity: number }[]> = {}) {
  store.saveSnapshot(113, "main", Date.now() - 60_000, {
    items: Object.entries(lows).map(([id, low]) => item(Number(id), low)),
    ladders: new Map(Object.entries(ladders)),
  });
}

test("guard returns loading when the lookup outlasts it, and the next call reuses the result", async () => {
  resetProfessionGuard();
  let calls = 0;
  const book = {
    profession: async (_c: any, _p: string, onProgress: (d: number, t: number) => void) => {
      calls++;
      onProgress(3, 10);
      await sleep(80);
      return state([recipe()]);
    },
    recipesOnly: async () => undefined,
  };
  const { deps, store } = setup(book, 20);
  snap(store, { 500: 100 }, { 500: [{ price: 100, quantity: 50 }] });
  const first: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", name: "Load", surname: "Test", house: 113 });
  assert.equal(first.status, "loading");
  assert.equal(first.fetched, 3);
  assert.equal(first.total, 10);
  assert.match(first.message, /fetches recipe data from Blizzard \(about 1 s per recipe\)\. Ask again in about 10 seconds/);
  await sleep(100);
  const second: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", name: "Load", surname: "Test", house: 113 });
  assert.ok(second.steps.length > 0);
  assert.equal(calls, 1);
});

test("a rejected lookup returns its message and is not cached", async () => {
  resetProfessionGuard();
  let calls = 0;
  const book = {
    profession: async () => {
      calls++;
      throw new Error("Test Char doesn't know Alchemy. Known: Mining");
    },
    recipesOnly: async () => undefined,
  };
  const { deps, store } = setup(book);
  snap(store, { 500: 100 });
  const a: any = await planProfessionLeveling(deps, { profession: "Alchemy", house: 113 });
  assert.match(a.error, /doesn't know Alchemy/);
  const b: any = await findCraftingProfit(deps, { profession: "Alchemy", house: 113 });
  assert.match(b.error, /doesn't know Alchemy/);
  assert.equal(calls, 2);
});

test("plan_profession_leveling prices the route from the ladder", async () => {
  resetProfessionGuard();
  const book = { profession: async () => state([recipe()], 10, 75), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  snap(store, { 500: 100, 900: 1000 }, { 500: [{ price: 100, quantity: 100 }] });
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", target: 12, house: 113 });
  assert.equal(r.skill, "10/75");
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].range, "10→12");
  assert.equal(r.steps[0].crafts, 2);
  assert.equal(r.steps[0].cost, "0g 2s 0c");
  assert.equal(r.total, "0g 2s 0c");
  assert.equal(r.shopping[0].item, "Item 500");
  assert.equal(r.shopping[0].quantity, 2);
  assert.equal(r.resale_fyi[0].total, "0g 20s 0c");
  assert.equal(r.top_choices_now[0].cost_per_point, "0g 1s 0c");
  assert.equal(r.prices_from, "Blizzard snapshot, 1 min ago");
  assert.equal(r.next_blizzard_prices, new Date(store.lastSnapshot(113)! + 3_600_000).toISOString());
});

test("plan_profession_leveling prices reagents from a newer in-game scan's ladder", async () => {
  resetProfessionGuard();
  const book = { profession: async () => state([recipe()], 10, 75), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  snap(store, { 500: 100, 900: 1000 }, { 500: [{ price: 100, quantity: 100 }] });
  const at = Math.floor((Date.now() - 30_000) / 1000) * 1000;
  store.saveGameScan(
    { scanId: "g1", house: 113, atMs: at, character: "Zug", auctions: 10 },
    { items: [item(500, 40)], ladders: new Map([["500", [{ price: 40, quantity: 100 }]]]) },
    new Map([["500", "i" as const]]),
  );
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", target: 12, house: 113 });
  assert.equal(r.total, "0g 0s 80c");
  assert.equal(r.prices_from, "in-game scan by Zug, 0 min ago");
  assert.equal(r.as_of, new Date(at).toISOString());
});

test("plan_profession_leveling prices a reagent from a cheapest-capture overlay step", async () => {
  resetProfessionGuard();
  const book = { profession: async () => state([recipe()], 10, 75), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  snap(store, { 500: 100, 900: 1000 }, { 500: [{ price: 100, quantity: 100 }] });
  const at = Math.floor((Date.now() - 30_000) / 1000) * 1000;
  store.saveCheapestCapture(
    { captureId: "c1", house: 113, startedMs: at - 10_000, endedMs: at, coverage: "partial", character: "Not", items: 1, setAside: 0 },
    [{ itemKey: "500", minPrice: 40, totalQty: 60, atMs: at }],
    Date.now(),
  );
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", target: 12, house: 113 });
  // Two crafts: the overlay step (40, one unit) then Blizzard's 100.
  assert.equal(r.total, "0g 1s 40c");
});

test("plan_profession_leveling with no house data says so", async () => {
  resetProfessionGuard();
  const { deps } = setup({ profession: async () => state([]), recipesOnly: async () => undefined });
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", house: 113 });
  assert.equal(r.status, "no data yet");
});

test("find_crafting_profit: 1000 product, 500 reagents, 5% cut gives 450", async () => {
  resetProfessionGuard();
  const book = { profession: async () => state([recipe()]), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  snap(store, { 500: 500, 900: 1000 });
  const r: any = await findCraftingProfit(deps, { profession: "Blacksmithing", house: 113 });
  assert.equal(r.recipes[0].recipe, "Copper Rod");
  assert.equal(r.recipes[0].material_cost, "0g 5s 0c");
  assert.equal(r.recipes[0].profit, "0g 4s 50c");
  assert.equal(r.recipes[0].profit_copper, 450);
  assert.equal(r.prices_from, "Blizzard snapshot, 1 min ago");
  assert.equal(r.next_blizzard_prices, new Date(store.lastSnapshot(113)! + 3_600_000).toISOString());
});

test("find_crafting_profit lists an unpriced reagent as profit null, last", async () => {
  resetProfessionGuard();
  const rare = recipe({ recipeId: 2, name: "Rare Thing", craftedItemId: 901, reagents: [{ itemId: 777, name: "Mystery Dust", quantity: 1 }] });
  const book = { profession: async () => state([rare, recipe()]), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  snap(store, { 500: 500, 900: 1000, 901: 5000 });
  const r: any = await findCraftingProfit(deps, { profession: "Blacksmithing", house: 113 });
  assert.equal(r.recipes.length, 2);
  assert.equal(r.recipes[1].recipe, "Rare Thing");
  assert.equal(r.recipes[1].profit, null);
  assert.deepEqual(r.recipes[1].unpriced, ["Mystery Dust"]);
});

test("both craft tools name the character, and reject a name without a surname", async () => {
  resetProfessionGuard();
  const book = { profession: async () => state([recipe()]), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  snap(store, { 500: 500, 900: 1000 }, { 500: [{ price: 500, quantity: 10 }] });
  const plan: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", target: 11, house: 113 });
  assert.equal(plan.character, "Test Char");
  const profit: any = await findCraftingProfit(deps, { profession: "Blacksmithing", house: 113, name: "Other", surname: "Person" });
  assert.equal(profit.character, "Other Person");
  for (const f of [planProfessionLeveling, findCraftingProfit]) {
    const r: any = await f(deps, { profession: "Blacksmithing", house: 113, name: "Other" });
    assert.match(r.error, /Provide both name and surname/);
  }
});

test("find_crafting_profit treats items missing from the newest snapshot as not listed", async () => {
  resetProfessionGuard();
  const book = { profession: async () => state([recipe()]), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  const t = Math.floor((Date.now() - 2 * 3_600_000) / 1000) * 1000;
  store.saveSnapshot(113, "main", t, { items: [item(500, 500), item(900, 1000)], ladders: new Map() });
  store.saveSnapshot(113, "main", t + 3_600_000, { items: [item(500, 400)], ladders: new Map() }); // product 900 gone
  const r: any = await findCraftingProfit(deps, { profession: "Blacksmithing", house: 113 });
  assert.equal(r.recipes[0].product_low, null);
  assert.equal(r.recipes[0].profit, null);
  assert.equal(r.recipes[0].note, "product not listed on the AH");
  assert.equal(r.recipes[0].material_cost, "0g 4s 0c");
});

test("resale_fyi counts crafted quantity", async () => {
  resetProfessionGuard();
  const book = { profession: async () => state([recipe({ craftedQty: 5 })], 10, 75), recipesOnly: async () => undefined };
  const { deps, store } = setup(book);
  snap(store, { 500: 100, 900: 1000 }, { 500: [{ price: 100, quantity: 100 }] });
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", target: 12, house: 113 });
  assert.equal(r.resale_fyi[0].crafts, 2);
  assert.equal(r.resale_fyi[0].items_made, 10);
  assert.equal(r.resale_fyi[0].total, "1g 0s 0c");
});

test("find_crafting_profit estimates an off-AH reagent from its vendor price", async () => {
  resetProfessionGuard();
  const r1 = recipe({ reagents: [{ itemId: 777, name: "Flux", quantity: 2 }] });
  const book = { profession: async () => state([r1]), recipesOnly: async () => undefined };
  const { deps, store } = setup(book, 1000, { 777: 50 });
  snap(store, { 900: 1000 });
  const r: any = await findCraftingProfit(deps, { profession: "Blacksmithing", house: 113 });
  assert.equal(r.recipes[0].profit_copper, 850);
  assert.deepEqual(r.recipes[0].vendor_estimated, ["Flux"]);
});

test("find_crafting_profit keeps its order and shows sells beside profit", async () => {
  resetProfessionGuard();
  const book = {
    profession: async () =>
      state([recipe({ recipeId: 1, name: "Cheap", craftedItemId: 900 }), recipe({ recipeId: 2, name: "Rich", craftedItemId: 901 })]),
    recipesOnly: async () => undefined,
  };
  const { store, deps } = setup(book);
  snap(store, { 500: 100, 900: 1000, 901: 5000 });
  const before: any = await findCraftingProfit(deps, { profession: "Blacksmithing", house: 113 });
  (store as any).leftEstimate = () => ({
    covered: { main: { seconds: 7 * 86400, days: 7 }, commodities: { seconds: 0, days: 0 } },
    keys: new Map([["900", { endpoint: "main", earlyQty: 7, earlyCheapQty: 0, partialQty: 0, earlyListings: 1, lateListings: 1, prevQty: 0 }]]),
  });
  const r: any = await findCraftingProfit(deps, { profession: "Blacksmithing", house: 113 });
  assert.deepEqual(r.recipes.map((x: any) => x.recipe), before.recipes.map((x: any) => x.recipe));
  assert.deepEqual(r.recipes.map((x: any) => x.recipe), ["Rich", "Cheap"]);
  assert.equal(r.recipes[1].sells.per_day, 1);
  assert.equal(r.recipes[1].sells.source, "market");
  assert.equal(r.recipes[0].sells, null);
  assert.match(r.note, /sells: yours = your own AH record; market = left the AH: an estimate\. Cancels count in it, and listings bought within an hour of posting don't\.$/);
});

// ---------- learnable recipes ----------

const BRONZE = { recipeId: -77, name: "Bronze Rod", spellId: 77, craftedItemId: 901, craftedQty: 1, reagents: [{ itemId: 501, name: "Bronze Bar", quantity: 1 }], skill: { yellow: 65, green: 75, gray: 85 } };
const learnBook = (cands: unknown[]) => ({
  profession: async () => state([recipe()], 65, 75),
  recipesOnly: async () => undefined,
  learnable: async () => cands,
});

test("leveling output lists what to learn and includes its cost", async () => {
  resetProfessionGuard();
  const { deps, store } = setup(learnBook([{ recipe: BRONZE, at: 65, trainerCost: 300 }]));
  snap(store, { 500: 100, 501: 50 }, { 500: [{ price: 100, quantity: 100 }], 501: [{ price: 50, quantity: 100 }] });
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", house: 113 });
  assert.deepEqual(r.learn, [{ recipe: "Bronze Rod", at_skill: 65, via: "trainer", cost: "0g 3s 0c" }]);
  assert.equal(r.learning_cost, "0g 3s 0c");
  assert.equal(r.stopped, undefined); // the learned recipe carries the route to 75
  const stepCost = r.steps.reduce((s: number, x: any) => s + Number(x.cost.match(/(\d+)c$/)[1]) + 100 * Number(x.cost.match(/(\d+)s/)[1]), 0);
  assert.equal(r.total, `0g ${Math.floor((stepCost + 300) / 100)}s ${(stepCost + 300) % 100}c`);
  assert.ok(r.steps.some((s: any) => s.recipe === "Bronze Rod" && s.learn === "trainer"));
  assert.ok(r.notes.includes("Trainer recipes assume your faction's trainer teaches them."));
});

test("a recipe item listed on the AH is a candidate, bought there", async () => {
  resetProfessionGuard();
  const { deps, store } = setup(learnBook([{ recipe: BRONZE, at: 65, recipeItemId: 7000 }]));
  snap(store, { 500: 100, 501: 50, 7000: 2000 }, { 500: [{ price: 100, quantity: 100 }], 501: [{ price: 50, quantity: 100 }], 7000: [{ price: 2000, quantity: 1 }] });
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", house: 113 });
  assert.deepEqual(r.learn, [{ recipe: "Bronze Rod", at_skill: 65, via: "AH", item: "Item 7000", cost: "0g 20s 0c" }]);
});

test("recipe items not listed on the AH are not candidates", async () => {
  resetProfessionGuard();
  const { deps, store } = setup(learnBook([{ recipe: BRONZE, at: 65, recipeItemId: 7000 }]));
  snap(store, { 500: 100, 501: 50 }, { 500: [{ price: 100, quantity: 100 }], 501: [{ price: 50, quantity: 100 }] });
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", house: 113 });
  assert.equal(r.learn, undefined);
  assert.equal(r.stopped.at_skill, 70);
});

test("a learnable lookup failure still plans with known recipes", async () => {
  resetProfessionGuard();
  const book = { ...learnBook([]), learnable: async () => Promise.reject(new Error("EverlookDB returned 503 for the spells table.")) };
  const { deps, store } = setup(book);
  snap(store, { 500: 100 }, { 500: [{ price: 100, quantity: 100 }] });
  const r: any = await planProfessionLeveling(deps, { profession: "Blacksmithing", house: 113 });
  assert.ok(r.steps.length > 0);
  assert.ok(r.notes.some((n: string) => /recipes to learn/.test(n)));
});

test("a candidate whose reagent vendors sell is learnable; a drop-only one is not", async () => {
  resetProfessionGuard();
  const run = async (source: string) => {
    const { deps, store } = setup(learnBook([{ recipe: BRONZE, at: 65, trainerCost: 300 }]), 1000, { 501: 50 });
    (deps as any).fanDb = { table: async () => [{ id: 501, name: "Bronze Bar", source }] };
    snap(store, { 500: 100 }, { 500: [{ price: 100, quantity: 100 }] }); // 501 is not on the AH
    return (await planProfessionLeveling(deps, { profession: "Blacksmithing", house: 113 })) as any;
  };
  assert.deepEqual((await run("vendor")).learn?.map((l: any) => l.recipe), ["Bronze Rod"]);
  resetProfessionGuard();
  assert.equal((await run("drop")).learn, undefined);
});
