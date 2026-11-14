import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlizzardApiError } from "../blizzard.js";
import { ItemNames, parseItemSitemap } from "./items.js";

const ITEM_XML = `<?xml version="1.0"?><urlset>
<url><loc>https://zugzugdb.com/item/3486/heavy-grinding-stone</loc></url>
<url><loc>https://zugzugdb.com/item/2840/copper-bar</loc></url>
<url><loc>https://zugzugdb.com/item/2841/bronze-bar</loc></url>
</urlset>`;
const INDEX_XML = `<sitemapindex>
<sitemap><loc>https://zugzugdb.com/sitemap-item-1.xml</loc></sitemap>
<sitemap><loc>https://zugzugdb.com/sitemap-item-priced-1.xml</loc></sitemap>
<sitemap><loc>https://zugzugdb.com/sitemap-quest-1.xml</loc></sitemap>
</sitemapindex>`;

function fakeSitemaps(log: string[] = []) {
  return {
    async sitemap(url: string) {
      log.push(url);
      if (url.endsWith("sitemap-index.xml")) return INDEX_XML;
      if (url.endsWith("sitemap-item-1.xml")) return ITEM_XML;
      if (url.endsWith("sitemap-item-priced-1.xml")) return "<urlset></urlset>";
      throw new Error(`unexpected sitemap ${url}`);
    },
  };
}
const api404 = {
  get: async () => {
    throw new BlizzardApiError(404, "/x", "not found");
  },
} as any;
const tmp = () => mkdtempSync(join(tmpdir(), "items-"));

test("parseItemSitemap maps id to slug", () => {
  const m = parseItemSitemap(ITEM_XML);
  assert.equal(m.size, 3);
  assert.equal(m.get(3486), "heavy-grinding-stone");
  assert.equal(m.get(2840), "copper-bar");
});

test("name() falls back to the title-cased sitemap slug on 404, only item sitemaps are read", async () => {
  const log: string[] = [];
  const items = new ItemNames(api404, tmp(), fakeSitemaps(log));
  assert.equal(await items.name(3486), "Heavy Grinding Stone");
  assert.deepEqual(log, [
    "https://zugzugdb.com/sitemap-index.xml",
    "https://zugzugdb.com/sitemap-item-1.xml",
    "https://zugzugdb.com/sitemap-item-priced-1.xml",
  ]);
  assert.equal(await items.name(999999), "item 999999");
});

test("name() prefers Blizzard and persists names to disk", async () => {
  const dir = tmp();
  const api = { get: async () => ({ name: "Copper Bar" }) } as any;
  const items = new ItemNames(api, dir, fakeSitemaps());
  assert.equal(await items.name(2840), "Copper Bar");
  assert.equal(JSON.parse(readFileSync(join(dir, "item-names.json"), "utf8"))["2840"], "Copper Bar");
  const again = new ItemNames(api404, dir, fakeSitemaps());
  assert.equal(await again.name(2840), "Copper Bar");
});

test("find() orders exact, prefix, then substring", async () => {
  const xml = `<urlset>
<loc>https://zugzugdb.com/item/1/big-copper-bar</loc>
<loc>https://zugzugdb.com/item/2/copper-bar-mold</loc>
<loc>https://zugzugdb.com/item/3/copper-bar</loc></urlset>`;
  const src = { sitemap: async (u: string) => (u.endsWith("index.xml") ? INDEX_XML : xml) };
  const items = new ItemNames(api404, tmp(), src);
  assert.deepEqual(
    (await items.find("Copper Bar")).map((r) => r.id),
    [3, 2, 1],
  );
  assert.deepEqual(await items.find("copper bar", 1), [{ id: 3, name: "Copper Bar" }]);
});

test("find() falls back to Blizzard search when the sitemap has no exact match", async () => {
  let calls = 0;
  const api = {
    get: async () => {
      calls++;
      return { results: [{ data: { id: 777, name: { en_US: "Moonsteel Ingot" } } }] };
    },
  } as any;
  const items = new ItemNames(api, tmp(), fakeSitemaps());
  assert.deepEqual(await items.find("moonsteel ingot", 1), [{ id: 777, name: "Moonsteel Ingot" }]);
  assert.equal(calls, 1);
  // an exact sitemap match does not call the search
  assert.deepEqual(await items.find("copper bar", 1), [{ id: 2840, name: "Copper Bar" }]);
  assert.equal(calls, 1);
});

test("find() still returns sitemap results when the Blizzard search throws, and searches when the sitemap fails", async () => {
  const bad = { get: async () => { throw new Error("boom"); } } as any;
  const items = new ItemNames(bad, tmp(), fakeSitemaps());
  assert.deepEqual(await items.find("bronze", 5), [{ id: 2841, name: "Bronze Bar" }]);

  const api = { get: async () => ({ results: [{ data: { id: 5, name: { en_US: "Linen Cloth" } } }] }) } as any;
  const down = new ItemNames(api, tmp(), { sitemap: async () => { throw new Error("offline"); } });
  assert.deepEqual(await down.find("linen cloth"), [{ id: 5, name: "Linen Cloth" }]);
});

test("name() falls back to the slug on a non-Blizzard error too", async () => {
  const bad = { get: async () => { throw new Error("network"); } } as any;
  assert.equal(await new ItemNames(bad, tmp(), fakeSitemaps()).name(2840), "Copper Bar");
});

test("vendorPrice reads purchase_price, caches it with the name, and old string entries still load", async () => {
  const dir = tmp();
  let calls = 0;
  const api = { get: async () => (calls++, { name: "Flux", purchase_price: 250 }) } as any;
  const items = new ItemNames(api, dir, fakeSitemaps());
  assert.equal(await items.vendorPrice(2880), 250);
  assert.equal(await items.name(2880), "Flux");
  const again = new ItemNames(api404, dir, fakeSitemaps());
  assert.equal(await again.vendorPrice(2880), 250);
  assert.equal(await again.name(2880), "Flux");
  assert.equal(calls, 1);
  const old = tmp();
  writeFileSync(join(old, "item-names.json"), JSON.stringify({ "2840": "Copper Bar" }));
  assert.equal(await new ItemNames(api404, old, fakeSitemaps()).name(2840), "Copper Bar");
});
