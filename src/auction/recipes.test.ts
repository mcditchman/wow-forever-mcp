import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FanDbHttpError } from "../fandb.js";
import { parseSkillLevels, parseSpellSitemap, slugify, RecipeBook } from "./recipes.js";

test("parseSkillLevels prefers the Forever line", () => {
  const t = "CHANGED Changed in Forever: skill levels 100 / 112 / 125 (Era: 125 / 137 / 150).";
  assert.deepEqual(parseSkillLevels(t), { yellow: 100, green: 112, gray: 125 });
});

test("parseSkillLevels falls back to the recipe-table pattern", () => {
  assert.deepEqual(parseSkillLevels("BlacksmithingReagents100 / 112 / 125Heavy Grinding Stone"), { yellow: 100, green: 112, gray: 125 });
});

test("parseSkillLevels returns undefined without levels or when not ascending", () => {
  assert.equal(parseSkillLevels("nothing to see"), undefined);
  assert.equal(parseSkillLevels("125 / 112 / 100"), undefined);
});

test("slugify", () => {
  assert.equal(slugify("Veteran's Silvered Chain Helm"), "veterans-silvered-chain-helm");
  assert.equal(slugify("  Smelt Bronze!! "), "smelt-bronze");
});

test("parseSpellSitemap maps slug to all ids ascending", () => {
  const xml = `<urlset>
<url><loc>https://zugzugdb.com/spell/9000/heavy-grinding-stone</loc></url>
<url><loc>https://zugzugdb.com/spell/3337/heavy-grinding-stone</loc></url>
<url><loc>https://zugzugdb.com/spell/2659/smelt-bronze</loc></url></urlset>`;
  const m = parseSpellSitemap(xml);
  assert.equal(m.get("heavy-grinding-stone")?.[0], 3337);
  assert.deepEqual(m.get("heavy-grinding-stone"), [3337, 9000]);
  assert.deepEqual(m.get("smelt-bronze"), [2659]);
});

function setup() {
  const calls = { api: [] as string[], pages: [] as number[], sitemaps: [] as string[] };
  const api = {
    async get(path: string): Promise<any> {
      calls.api.push(path);
      if (path.endsWith("/professions")) {
        return {
          primaries: [
            { profession: { id: 164, name: "Blacksmithing" }, tiers: [{ skill_points: 135, max_skill_points: 150, tier: { id: 1 }, known_recipes: [{ id: 1868, name: "Heavy Grinding Stone" }, { id: 1600, name: "Smelt Bronze" }, { id: 1, name: "Mystery Thing" }] }] },
          ],
          secondaries: [{ profession: { id: 185, name: "Cooking" }, tiers: [{ skill_points: 1, max_skill_points: 75 }] }],
        };
      }
      if (path.endsWith("/recipe/1868")) return { id: 1868, name: "Heavy Grinding Stone", crafted_item: { id: 3486, name: "x" }, reagents: [{ reagent: { id: 2838, name: "Heavy Stone" }, quantity: 3 }], crafted_quantity: { value: 1 } };
      if (path.endsWith("/recipe/1600")) return { id: 1600, name: "Smelt Bronze", crafted_item: { id: 2841, name: "Bronze Bar" }, reagents: [{ reagent: { id: 2840, name: "Copper Bar" }, quantity: 1 }], crafted_quantity: { value: 2 } };
      if (path.endsWith("/recipe/1")) return { id: 1, name: "Mystery Thing", reagents: [] };
      throw new Error(`unexpected ${path}`);
    },
  };
  const fanDb = {
    async sitemap(url: string) {
      calls.sitemaps.push(url);
      if (url.endsWith("sitemap-index.xml")) return "<sitemapindex><loc>https://zugzugdb.com/sitemap-spell-1.xml</loc></sitemapindex>";
      return `<urlset><loc>https://zugzugdb.com/spell/3337/heavy-grinding-stone</loc><loc>https://zugzugdb.com/spell/2659/smelt-bronze</loc></urlset>`;
    },
    async page(_t: string, id: number): Promise<any> {
      calls.pages.push(id);
      return { text: id === 3337 ? "Changed in Forever: skill levels 100 / 112 / 125 (Era: 1 / 2 / 3)." : "no levels here" };
    },
  };
  return { api, fanDb, calls, dir: mkdtempSync(join(tmpdir(), "recipes-")) };
}

test("RecipeBook.profession resolves recipes, reports missingSkill, and caches", async () => {
  const { api, fanDb, calls, dir } = setup();
  const book = new RecipeBook(api, fanDb, dir);
  const progress: [number, number][] = [];
  const s = await book.profession({ name: "Test", surname: "Char" }, "blacksmithing", (d, t) => progress.push([d, t]));
  assert.equal(s.professionId, 164);
  assert.equal(s.name, "Blacksmithing");
  assert.equal(s.skill, 135);
  assert.equal(s.maxSkill, 150);
  assert.equal(s.recipes.length, 3);
  const hgs = s.recipes.find((r) => r.recipeId === 1868)!;
  assert.deepEqual(hgs.skill, { yellow: 100, green: 112, gray: 125 });
  assert.equal(hgs.spellId, 3337);
  assert.equal(hgs.craftedItemId, 3486);
  assert.deepEqual(hgs.reagents, [{ itemId: 2838, name: "Heavy Stone", quantity: 3 }]);
  assert.equal(s.recipes.find((r) => r.recipeId === 1600)!.craftedQty, 2);
  assert.deepEqual([...s.missingSkill].sort(), ["Mystery Thing", "Smelt Bronze"]);
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);

  const apiBefore = calls.api.filter((p) => p.includes("/recipe/")).length;
  const pagesBefore = calls.pages.length;
  const s2 = await book.profession({ name: "Test", surname: "Char" }, "Blacksmithing");
  assert.equal(s2.recipes.length, 3);
  assert.equal(calls.api.filter((p) => p.includes("/recipe/")).length, apiBefore);
  assert.equal(calls.pages.length, pagesBefore);
});

test("RecipeBook retries a 429 from ZugZugDB", async () => {
  const { api, fanDb, dir } = setup();
  let first = true;
  const flaky = {
    sitemap: fanDb.sitemap,
    async page(t: "spell", id: number): Promise<any> {
      if (first) {
        first = false;
        throw new FanDbHttpError("ZugZugDB returned 429 for spell 3337.", 429);
      }
      return fanDb.page(t, id);
    },
  };
  const s = await new RecipeBook(api, flaky, dir, 1).profession({ name: "Test", surname: "Char" }, "Blacksmithing");
  assert.deepEqual(s.recipes.find((r) => r.recipeId === 1868)!.skill, { yellow: 100, green: 112, gray: 125 });
});

function flakyBook(errFor: (id: number, n: number) => Error | undefined, backoff = 1) {
  const { api, fanDb, dir } = setup();
  const attempts = new Map<number, number>();
  const flaky = {
    sitemap: fanDb.sitemap,
    async page(t: "spell", id: number): Promise<any> {
      const n = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, n);
      const e = errFor(id, n);
      if (e) throw e;
      return fanDb.page(t, id);
    },
  };
  return { book: new RecipeBook(api, flaky, dir, backoff), attempts };
}
const who = { name: "Test", surname: "Char" };

test("a 429 with retryAfterMs waits at least that long", async () => {
  const { book } = flakyBook((id, n) => (id === 3337 && n === 1 ? new FanDbHttpError("429", 429, 60) : undefined));
  const t0 = Date.now();
  await book.profession(who, "Blacksmithing");
  assert.ok(Date.now() - t0 >= 55, `elapsed ${Date.now() - t0}`);
});

test("a 500 whose message mentions 429 is not retried", async () => {
  const { book, attempts } = flakyBook((id) => (id === 3337 ? new FanDbHttpError("ZugZugDB returned 500 for spell 3337 (not 429).", 500) : undefined));
  await assert.rejects(book.profession(who, "Blacksmithing"), /500/);
  assert.equal(attempts.get(3337), 1);
});

test("exhausted 429 retries rethrow", async () => {
  const { book, attempts } = flakyBook((id) => (id === 3337 ? new FanDbHttpError("ZugZugDB returned 429", 429) : undefined));
  await assert.rejects(book.profession(who, "Blacksmithing"), /429/);
  assert.equal(attempts.get(3337), 5);
});

test("a 404 on the first spell candidate falls through to the next", async () => {
  const { api, fanDb, dir } = setup();
  const book = new RecipeBook(
    api,
    {
      sitemap: async (url: string) =>
        url.endsWith("sitemap-index.xml")
          ? fanDb.sitemap(url)
          : `<urlset><loc>https://zugzugdb.com/spell/3000/heavy-grinding-stone</loc><loc>https://zugzugdb.com/spell/3337/heavy-grinding-stone</loc></urlset>`,
      page: async (t: "spell", id: number): Promise<any> => {
        if (id === 3000) throw new FanDbHttpError("ZugZugDB has no spell 3000.", 404);
        return fanDb.page(t, id);
      },
    },
    dir,
    1,
  );
  const s = await book.profession(who, "Blacksmithing");
  assert.equal(s.recipes.find((r) => r.recipeId === 1868)!.spellId, 3337);
});

test("a 404 on every candidate lands in missingSkill", async () => {
  const { book } = flakyBook((id) => (id === 3337 ? new FanDbHttpError("ZugZugDB has no spell 3337.", 404) : undefined));
  const s = await book.profession(who, "Blacksmithing");
  assert.ok(s.missingSkill.includes("Heavy Grinding Stone"));
});

test("RecipeBook.profession rejects unknown professions", async () => {
  const { api, fanDb, dir } = setup();
  await assert.rejects(
    new RecipeBook(api, fanDb, dir).profession({ name: "Test", surname: "Char" }, "Alchemy"),
    /Test Char doesn't know Alchemy\. Known: Blacksmithing, Cooking/,
  );
});

test("allKnown reads every profession", async () => {
  const { api, fanDb, calls, dir } = setup();
  const twoTiers = {
    async get(path: string): Promise<any> {
      if (!path.endsWith("/professions")) return api.get(path);
      calls.api.push(path);
      return {
        primaries: [
          {
            profession: { id: 164, name: "Blacksmithing" },
            tiers: [
              { tier: { id: 1 }, known_recipes: [{ id: 1868, name: "Heavy Grinding Stone" }] },
              { tier: { id: 2 }, known_recipes: [{ id: 1600, name: "Smelt Bronze" }, { id: 1868, name: "Heavy Grinding Stone" }] },
            ],
          },
          { profession: { id: 186, name: "Mining" }, tiers: [{ tier: { id: 3 } }] },
        ],
        secondaries: [{ profession: { id: 185, name: "Cooking" }, tiers: [{ tier: { id: 4 }, known_recipes: [{ id: 1, name: "Mystery Thing" }] }] }],
      };
    },
  };
  const book = new RecipeBook(twoTiers, fanDb, dir);
  const all = await book.allKnown({ name: "Test", surname: "Char" });
  assert.deepEqual(all.map((r) => r.recipeId), [1868, 1600, 1]);
  assert.equal(all.find((r) => r.recipeId === 1600)!.craftedQty, 2);
  assert.equal(all.find((r) => r.recipeId === 1600)!.craftedItemId, 2841);
  assert.equal(calls.pages.length, 0); // Blizzard only: no ZugZugDB lookups
  assert.equal(existsSync(join(dir, "recipes")), false); // never writes the cache
  // So a later profession() still looks up skill levels.
  const s = await book.profession({ name: "Test", surname: "Char" }, "Blacksmithing");
  assert.deepEqual(s.recipes.find((r) => r.recipeId === 1868)!.skill, { yellow: 100, green: 112, gray: 125 });
  assert.ok(calls.pages.length > 0);
});
