import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuctionStore } from "./store.js";
import type { AuctionDeps } from "./tools.js";
import { getInventory } from "./inventoryTools.js";
import * as fmt from "../format.js";

const HOUR = 3_600_000;
const NOW = Date.now();
const BAGS_NOTE = "bags are as of each character's last /reload or logout; bank as of their last bank visit";
const VALUE_NOTE =
  "value: each stack at the latest median on that character's faction house; items with no price there are counted in unpriced_items, never as 0";
const EMPTY_NOTE = "update the addon (npm run install-addon), log in on each character, and /reload; open the bank once to record it";

function setup(find: Record<string, { id: number; name: string }[]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inv-tools-"));
  const store = new AuctionStore(join(dir, "a.db"));
  const items = {
    names: async (ids: number[]) => new Map(ids.map((i) => [i, `Item ${i}`])),
    name: async (i: number) => `Item ${i}`,
    find: async (q: string) => find[q] ?? [],
  } as any;
  const deps = { store, items } as unknown as AuctionDeps;
  return { store, deps };
}

function prices(store: AuctionStore, house: number, medians: Record<string, number>) {
  store.saveSnapshot(house, "main", NOW - HOUR, {
    items: Object.entries(medians).map(([k, m]) => ({ itemKey: k, itemId: parseInt(k, 10), low: m, median: m, quantity: 10, listings: 1 })),
    ladders: new Map(),
  });
}

const it = (itemKey: string, count: number) => ({ itemKey, itemId: parseInt(itemKey, 10), count });

function seed() {
  const s = setup();
  prices(s.store, 110, { "100": 1000, "200": 50, "9000": 100, "9000:12701.12742": 7000 });
  prices(s.store, 111, { "100": 3000 });
  s.store.sales.replaceInventory("acc", "Hero", "bags", 110, NOW - 2 * HOUR, [it("100", 3), it("200", 10), it("300", 1)]);
  s.store.sales.replaceInventory("acc", "Hero", "bank", 110, NOW - 5 * HOUR, [it("100", 2), it("9000:12701.12742", 1)]);
  s.store.sales.replaceInventory("acc", "Alt", "bags", 111, NOW - HOUR, [it("100", 1)]);
  return s;
}

test("counts per character and location, valued at the latest median, highest first", async () => {
  const { deps } = seed();
  const r: any = await getInventory(deps, {});
  assert.deepEqual(r.snapshots.map((x: any) => [x.character, x.location, x.house]), [["Alt", "bags", 111], ["Hero", "bags", 110], ["Hero", "bank", 110]]);
  assert.equal(r.snapshots[1].age_hours, 2);
  assert.equal(r.snapshots[2].age_hours, 5);
  assert.equal(r.snapshots[1].as_of, new Date(r.snapshots[1].as_of).toISOString());
  const names = r.items.map((x: any) => x.item_key);
  assert.deepEqual(names, ["100", "9000:12701.12742", "200", "300"]);
  const a = r.items[0];
  assert.equal(a.total, 6);
  assert.equal(a.name, "Item 100");
  assert.equal(a.total_value, fmt.money(3 * 1000 + 2 * 1000 + 1 * 3000));
  assert.deepEqual(a.where, [
    { character: "Alt", location: "bags", count: 1, value: fmt.money(3000) },
    { character: "Hero", location: "bags", count: 3, value: fmt.money(3000) },
    { character: "Hero", location: "bank", count: 2, value: fmt.money(2000) },
  ]);
  assert.equal(r.total_value, fmt.money(8000 + 7000 + 500));
  assert.deepEqual(r.notes, [BAGS_NOTE, VALUE_NOTE]);
});

test("a gear version is valued by its own key", async () => {
  const { deps } = seed();
  const r: any = await getInventory(deps, { item: 9000 });
  assert.equal(r.items.length, 1);
  const g = r.items[0];
  assert.equal(g.item_key, "9000:12701.12742");
  assert.notEqual(g.version, undefined);
  assert.equal(g.where[0].value, fmt.money(7000));
  const base = (await getInventory(deps, {}) as any).items.find((x: any) => x.item_key === "100");
  assert.equal(base.version, undefined);
});

test("unpriced items are null and counted apart; each character is valued on their own house", async () => {
  const { deps } = seed();
  const r: any = await getInventory(deps, {});
  const soul = r.items.find((x: any) => x.item_key === "300");
  assert.equal(soul.total_value, null);
  assert.equal(soul.where[0].value, null);
  assert.equal(r.unpriced_items, 1);
  assert.equal(r.total_value, fmt.money(15500));
  const alt = r.items.find((x: any) => x.item_key === "100").where.find((w: any) => w.character === "Alt");
  assert.equal(alt.value, fmt.money(3000));
});

test("filters by item, character and location; limit truncates", async () => {
  const { deps } = seed();
  const hero: any = await getInventory(deps, { character: "hero", location: "bank" });
  assert.deepEqual(hero.snapshots.map((x: any) => [x.character, x.location]), [["Hero", "bank"]]);
  assert.deepEqual(hero.items.map((x: any) => x.item_key), ["9000:12701.12742", "100"]);
  const one: any = await getInventory(deps, { item: "100" });
  assert.deepEqual(one.items.map((x: any) => x.item_key), ["100"]);
  const lim: any = await getInventory(deps, { limit: 2 });
  assert.equal(lim.items.length, 2);
  assert.equal(lim.truncated, true);
  assert.equal(lim.total_value, fmt.money(15000));
  const full: any = await getInventory(deps, { limit: 50 });
  assert.equal(full.truncated, undefined);
});

test("no inventory yet", async () => {
  const { deps } = setup();
  assert.deepEqual(await getInventory(deps, {}), { status: "no inventory yet", notes: [EMPTY_NOTE] });
});

function twoAccounts() {
  const s = setup();
  s.deps.characters = [{ name: "Hero", surname: "Main" }, { name: "Hero", surname: "Other" }] as any;
  prices(s.store, 110, { "100": 1000 });
  s.store.sales.noteCharacter("acc1", "Hero", "Main", NOW);
  s.store.sales.replaceInventory("acc1", "Hero", "bags", 110, NOW - HOUR, [it("100", 1)]);
  s.store.sales.replaceInventory("acc2", "Hero", "bags", 110, NOW - HOUR, [it("100", 2)]);
  s.store.sales.replaceInventory("acc1", "Twin", "bags", 110, NOW - HOUR, [it("100", 3)]);
  s.store.sales.replaceInventory("acc2", "Twin", "bags", 110, NOW - HOUR, [it("100", 4)]);
  return s;
}

test("same-named characters on two accounts stay distinguishable", async () => {
  const { deps } = twoAccounts();
  const r: any = await getInventory(deps, {});
  const snap = r.snapshots.map((x: any) => [x.character, x.account]);
  assert.deepEqual(snap, [["Hero Main", undefined], ["Twin", "acc1"], ["Hero", undefined], ["Twin", "acc2"]]);
  const where = r.items[0].where.map((w: any) => [w.character, w.account, w.count]);
  assert.deepEqual(where, [["Hero Main", undefined, 1], ["Twin", "acc1", 3], ["Hero", undefined, 2], ["Twin", "acc2", 4]]);
  const full: any = await getInventory(deps, { character: "hero main" });
  assert.deepEqual(full.snapshots.map((x: any) => x.character), ["Hero Main"]);
  const first: any = await getInventory(deps, { character: "Hero" });
  assert.deepEqual(first.snapshots.map((x: any) => x.character), ["Hero Main", "Hero"]);
});

test("all-unpriced result has null total_value; a partly priced item counts as unpriced", async () => {
  const { store, deps } = setup();
  store.sales.replaceInventory("acc", "Hero", "bags", 110, NOW - HOUR, [it("300", 1)]);
  const none: any = await getInventory(deps, {});
  assert.equal(none.total_value, null);
  assert.equal(none.unpriced_items, 1);
  prices(store, 110, { "100": 1000 });
  store.sales.replaceInventory("acc", "Hero", "bags", 110, NOW, [it("100", 2)]);
  store.sales.replaceInventory("acc", "Alt", "bags", 112, NOW - HOUR, [it("100", 5)]);
  const part: any = await getInventory(deps, {});
  assert.equal(part.unpriced_items, 1);
  assert.equal(part.items[0].total_value, fmt.money(2000));
  assert.equal(part.total_value, fmt.money(2000));
});

test("a filter that matches nothing says which and who is known", async () => {
  const { deps } = seed();
  const c: any = await getInventory(deps, { character: "Nobody" });
  assert.ok(c.notes.includes('no snapshot for character "Nobody"; known: Alt, Hero'));
  const i: any = await getInventory(deps, { item: "100", character: "Alt", location: "bank" });
  assert.ok(i.notes.some((n: string) => n.startsWith("no snapshot for")));
  const x: any = await getInventory(deps, { item: 777 });
  assert.ok(x.notes.includes('no "777" in any bags or bank'));
});
