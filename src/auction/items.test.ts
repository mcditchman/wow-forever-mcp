import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlizzardApiError } from "../blizzard.js";
import { ItemNames } from "./items.js";

const ROWS = [
  { id: 3486, name: "Heavy Grinding Stone" },
  { id: 2840, name: "Copper Bar" },
  { id: 2841, name: "Bronze Bar" },
];

function fakeTable(log: string[] = [], rows = ROWS) {
  return {
    async table(name: "items") {
      log.push(name);
      return rows;
    },
  };
}
const api404 = {
  get: async (path: string) => {
    throw new BlizzardApiError(404, path, "not found");
  },
} as any;
const tmp = () => mkdtempSync(join(tmpdir(), "items-"));

test("name() falls back to the items table on 404, loading it once", async () => {
  const log: string[] = [];
  const items = new ItemNames(api404, tmp(), fakeTable(log));
  assert.equal(await items.name(3486), "Heavy Grinding Stone");
  assert.equal(await items.name(999999), "item 999999");
  assert.deepEqual(log, ["items"]);
});

test("name() prefers Blizzard and persists names to disk", async () => {
  const dir = tmp();
  const api = { get: async () => ({ name: "Copper Bar" }) } as any;
  const items = new ItemNames(api, dir, fakeTable());
  assert.equal(await items.name(2840), "Copper Bar");
  assert.equal(JSON.parse(readFileSync(join(dir, "item-names.json"), "utf8"))["2840"], "Copper Bar");
  const again = new ItemNames(api404, dir, fakeTable());
  assert.equal(await again.name(2840), "Copper Bar");
});

test("find() orders exact, prefix, then substring", async () => {
  const src = fakeTable([], [
    { id: 1, name: "Big Copper Bar" },
    { id: 2, name: "Copper Bar Mold" },
    { id: 3, name: "Copper Bar" },
  ]);
  const items = new ItemNames(api404, tmp(), src);
  assert.deepEqual(
    (await items.find("Copper Bar")).map((r) => r.id),
    [3, 2, 1],
  );
  assert.deepEqual(await items.find("copper bar", 1), [{ id: 3, name: "Copper Bar" }]);
});

test("find() falls back to Blizzard search when the items table has no exact match", async () => {
  let calls = 0;
  const api = {
    get: async () => {
      calls++;
      return { results: [{ data: { id: 777, name: { en_US: "Moonsteel Ingot" } } }] };
    },
  } as any;
  const items = new ItemNames(api, tmp(), fakeTable());
  assert.deepEqual(await items.find("moonsteel ingot", 1), [{ id: 777, name: "Moonsteel Ingot" }]);
  assert.equal(calls, 1);
  // an exact items-table match does not call the search
  assert.deepEqual(await items.find("copper bar", 1), [{ id: 2840, name: "Copper Bar" }]);
  assert.equal(calls, 1);
});

test("find() still returns table results when the Blizzard search throws, and searches when the table fails", async () => {
  const bad = { get: async () => { throw new Error("boom"); } } as any;
  const items = new ItemNames(bad, tmp(), fakeTable());
  assert.deepEqual(await items.find("bronze", 5), [{ id: 2841, name: "Bronze Bar" }]);

  const api = { get: async () => ({ results: [{ data: { id: 5, name: { en_US: "Linen Cloth" } } }] }) } as any;
  const down = new ItemNames(api, tmp(), { table: async () => { throw new Error("offline"); } });
  assert.deepEqual(await down.find("linen cloth"), [{ id: 5, name: "Linen Cloth" }]);
});

test("name() falls back to the items table on a non-Blizzard error too", async () => {
  const bad = { get: async () => { throw new Error("network"); } } as any;
  assert.equal(await new ItemNames(bad, tmp(), fakeTable()).name(2840), "Copper Bar");
});

test("vendorPrice reads purchase_price, caches it with the name, and old string entries still load", async () => {
  const dir = tmp();
  let calls = 0;
  const api = { get: async () => (calls++, { name: "Flux", purchase_price: 250 }) } as any;
  const items = new ItemNames(api, dir, fakeTable());
  assert.equal(await items.vendorPrice(2880), 250);
  assert.equal(await items.name(2880), "Flux");
  const again = new ItemNames(api404, dir, fakeTable());
  assert.equal(await again.vendorPrice(2880), 250);
  assert.equal(await again.name(2880), "Flux");
  assert.equal(calls, 1);
  const old = tmp();
  writeFileSync(join(old, "item-names.json"), JSON.stringify({ "2840": "Copper Bar" }));
  assert.equal(await new ItemNames(api404, old, fakeTable()).name(2840), "Copper Bar");
});

test("sellPrice reads sell_price and caches it", async () => {
  const dir = tmp();
  let calls = 0;
  const api = { get: async () => (calls++, { name: "Flux", purchase_price: 250, sell_price: 62 }) } as any;
  const items = new ItemNames(api, dir, fakeTable());
  const [a, b] = await Promise.all([items.sellPrice(2880), items.sellPrice(2880)]); // one fetch for both
  assert.equal(a, 62);
  assert.equal(b, 62);
  assert.equal(await items.vendorPrice(2880), 250); // the same item response
  assert.equal(await items.name(2880), "Flux");
  assert.equal(calls, 1);
  const again = new ItemNames(api404, dir, fakeTable());
  assert.equal(await again.sellPrice(2880), 62);
  assert.equal(await again.vendorPrice(2880), 250);
  // An entry cached before sell prices were kept fetches once, keeping the name and purchase price.
  const old = tmp();
  writeFileSync(join(old, "item-names.json"), JSON.stringify({ "2880": { name: "Flux", purchasePrice: 250 } }));
  const upgraded = new ItemNames(api, old, fakeTable());
  assert.equal(await upgraded.sellPrice(2880), 62);
  assert.equal(calls, 2);
  assert.deepEqual(JSON.parse(readFileSync(join(old, "item-names.json"), "utf8"))["2880"], { name: "Flux", purchasePrice: 250, sellPrice: 62 });
  assert.equal(await new ItemNames(api404, tmp(), fakeTable()).sellPrice(2880), undefined); // lookup failure
});

test("a Blizzard 404 is remembered on disk, so a new process does not ask again; other failures are not", async () => {
  const dir = tmp();
  let calls = 0;
  const api = { get: async (path: string) => (calls++, Promise.reject(new BlizzardApiError(404, path, "not found"))) } as any;
  assert.equal(await new ItemNames(api, dir, fakeTable()).name(2840), "Copper Bar"); // the table's name
  const again = new ItemNames(api, dir, fakeTable());
  assert.equal(await again.name(2840), "Copper Bar");
  assert.equal(await again.sellPrice(2840), undefined);
  assert.equal(calls, 1);
  // A found item replaces the mark.
  const found = { get: async () => ({ name: "Copper Bar", sell_price: 25 }) } as any;
  const dir2 = tmp();
  writeFileSync(join(dir2, "item-names.json"), JSON.stringify({ "2840": { missingAt: Date.now() - 8 * 86_400_000 } })); // expired
  assert.equal(await new ItemNames(found, dir2, fakeTable()).sellPrice(2840), 25);
  assert.deepEqual(JSON.parse(readFileSync(join(dir2, "item-names.json"), "utf8"))["2840"], { name: "Copper Bar", sellPrice: 25 });
  let other = 0;
  const flaky = { get: async () => (other++, Promise.reject(new Error("network"))) } as any;
  const dir3 = tmp();
  await new ItemNames(flaky, dir3, fakeTable()).name(2840);
  await new ItemNames(flaky, dir3, fakeTable()).name(2840);
  assert.equal(other, 2);
});

test("only a 404 from the item endpoint marks an item missing; a 404 from /token or elsewhere is not cached", async () => {
  for (const path of ["/token", "/data/wow/search/item", "/x"]) {
    const dir = tmp();
    let calls = 0;
    const api = { get: async () => (calls++, Promise.reject(new BlizzardApiError(404, path, "not found"))) } as any;
    await new ItemNames(api, dir, fakeTable()).name(2840);
    await new ItemNames(api, dir, fakeTable()).name(2840);
    assert.equal(calls, 2, path);
    assert.equal(existsSync(join(dir, "item-names.json")), false, path);
  }
  const dir = tmp();
  let calls = 0;
  const api = { get: async (path: string) => (calls++, Promise.reject(new BlizzardApiError(404, path, "not found"))) } as any;
  await new ItemNames(api, dir, fakeTable()).name(2840);
  await new ItemNames(api, dir, fakeTable()).name(2840);
  assert.equal(calls, 1);
  assert.ok("missingAt" in JSON.parse(readFileSync(join(dir, "item-names.json"), "utf8"))["2840"]);
});

test("names() looks items up concurrently and keeps the ids' order", async () => {
  let inFlight = 0;
  let most = 0;
  const api = {
    get: async (path: string) => {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { name: `n${path.split("/").pop()}` };
    },
  } as any;
  const ids = [9, 3, 7, 1, 5, 2, 8, 4, 6];
  const names = await new ItemNames(api, tmp(), fakeTable()).names(ids);
  assert.deepEqual([...names.keys()], ids);
  assert.deepEqual([...names.values()], ids.map((i) => `n${i}`));
  assert.ok(most > 1 && most <= 5, `at most 5 in flight, saw ${most}`);
});
