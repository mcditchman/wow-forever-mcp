import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpellRow } from "../everlook.js";
import { matchSpell, RecipeBook } from "./recipes.js";

const row = (r: Partial<SpellRow> & Pick<SpellRow, "id" | "name" | "skill">): SpellRow => ({
  skilltype: "profession",
  skillrank: 1,
  yellow: 1,
  green: 2,
  gray: 3,
  creates: 0,
  source: "trainer",
  train_cost: 0,
  recipe: 0,
  reagent_ids: "",
  reagents: "",
  yield: 1,
  ...r,
});

const SPELLS: SpellRow[] = [
  row({ id: 3337, name: "Heavy Grinding Stone", skill: "Blacksmithing", skillrank: 100, yellow: 100, green: 112, gray: 125, creates: 3486 }),
  row({ id: 2659, name: "Smelt Bronze", skill: "Mining", skillrank: 65, yellow: 65, green: 90, gray: 115, creates: 2841 }),
];

test("matchSpell is case-insensitive on name and profession", () => {
  assert.equal(matchSpell(SPELLS, "heavy grinding stone", "blacksmithing")?.id, 3337);
  assert.equal(matchSpell(SPELLS, "Smelt Bronze", "Blacksmithing"), undefined);
});

test("collision prefers creates === craftedItemId, else the lowest id", () => {
  const rows = [row({ id: 11, name: "Thing", skill: "Tailoring", creates: 6 }), row({ id: 10, name: "Thing", skill: "Tailoring", creates: 5 })];
  assert.equal(matchSpell(rows, "Thing", "Tailoring", 6)?.id, 11);
  assert.equal(matchSpell(rows, "Thing", "Tailoring")?.id, 10);
  assert.equal(matchSpell(rows, "Thing", "Tailoring", 999)?.id, 10);
});

test("rows with missing names or professions are skipped, not a crash", () => {
  const bad = { ...row({ id: 1, name: "x", skill: "y" }), name: null, skill: null } as unknown as SpellRow;
  assert.equal(matchSpell([bad, ...SPELLS], "Heavy Grinding Stone", "Blacksmithing")?.id, 3337);
});

test("rows without yellow > 0 don't match", () => {
  assert.equal(matchSpell([row({ id: 1, name: "Thing", skill: "Tailoring", yellow: 0 })], "Thing", "Tailoring"), undefined);
});

function setup() {
  const calls = { api: [] as string[], tables: 0 };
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
  const spells = {
    async table(_name: "spells"): Promise<SpellRow[]> {
      calls.tables++;
      return SPELLS;
    },
  };
  return { api, spells, calls, dir: mkdtempSync(join(tmpdir(), "recipes-")) };
}
const who = { name: "Test", surname: "Char" };

test("RecipeBook.profession resolves recipes, reports missingSkill, and caches", async () => {
  const { api, spells, calls, dir } = setup();
  const book = new RecipeBook(api, spells, dir);
  const progress: [number, number][] = [];
  const s = await book.profession(who, "blacksmithing", (d, t) => progress.push([d, t]));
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
  // Smelt Bronze is a Mining spell, so it has no Blacksmithing skill levels.
  assert.deepEqual([...s.missingSkill].sort(), ["Mystery Thing", "Smelt Bronze"]);
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  assert.equal(calls.tables, 1); // the table is loaded once per book

  const recipeCalls = () => calls.api.filter((p) => p.includes("/recipe/")).length;
  const before = recipeCalls();
  const s2 = await book.profession(who, "Blacksmithing");
  assert.equal(s2.recipes.length, 3);
  // Heavy Grinding Stone has skill levels, so it comes from the cache; the two without are looked up again.
  assert.equal(recipeCalls() - before, 2);
});

test("cached recipe without skill is re-resolved", async () => {
  const { api, spells, dir } = setup();
  mkdirSync(join(dir, "recipes"), { recursive: true });
  writeFileSync(join(dir, "recipes", "1868.json"), JSON.stringify({ recipeId: 1868, name: "Heavy Grinding Stone", craftedQty: 1, reagents: [] }));
  const s = await new RecipeBook(api, spells, dir).profession(who, "Blacksmithing");
  assert.deepEqual(s.recipes.find((r) => r.recipeId === 1868)!.skill, { yellow: 100, green: 112, gray: 125 });
});

test("a failed spells download is retried by the next call", async () => {
  const { api, dir } = setup();
  let n = 0;
  const flaky = {
    async table(): Promise<SpellRow[]> {
      if (++n === 1) throw new Error("EverlookDB returned 503 for the spells table.");
      return SPELLS;
    },
  };
  const book = new RecipeBook(api, flaky, dir);
  await assert.rejects(book.profession(who, "Blacksmithing"), /503/);
  const s = await book.profession(who, "Blacksmithing");
  assert.equal(s.recipes.find((r) => r.recipeId === 1868)!.spellId, 3337);
});

test("RecipeBook.profession rejects unknown professions", async () => {
  const { api, spells, dir } = setup();
  await assert.rejects(new RecipeBook(api, spells, dir).profession(who, "Alchemy"), /Test Char doesn't know Alchemy\. Known: Blacksmithing, Cooking/);
});

test("allKnown reads every profession", async () => {
  const { api, spells, calls, dir } = setup();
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
  const book = new RecipeBook(twoTiers, spells, dir);
  const all = await book.allKnown(who);
  assert.deepEqual(all.map((r) => r.recipeId), [1868, 1600, 1]);
  assert.equal(all.find((r) => r.recipeId === 1600)!.craftedQty, 2);
  assert.equal(all.find((r) => r.recipeId === 1600)!.craftedItemId, 2841);
  assert.equal(calls.tables, 0); // Blizzard only: no EverlookDB lookups
  assert.equal(existsSync(join(dir, "recipes")), false); // never writes the cache
  // So a later profession() still looks up skill levels.
  const s = await book.profession(who, "Blacksmithing");
  assert.deepEqual(s.recipes.find((r) => r.recipeId === 1868)!.skill, { yellow: 100, green: 112, gray: 125 });
  assert.equal(calls.tables, 1);
});

test("learnable lists unknown trainer and recipe-item spells in range", async () => {
  const { api, dir } = setup();
  const more = [
    ...SPELLS,
    row({ id: 9954, name: "Truesilver Gauntlets", skill: "Blacksmithing", skillrank: 225, yellow: 225, green: 235, gray: 245, creates: 7938, source: "trainer", train_cost: 10000, reagent_ids: "3860:10,5966:1", reagents: "Mithril Bar x10, Guardian Gloves" }),
    row({ id: 9933, name: "Heavy Mithril Pants", skill: "Blacksmithing", skillrank: 185, yellow: 185, green: 200, gray: 220, source: "recipe", recipe: 7975 }),
    row({ id: 9964, name: "Mithril Spurs", skill: "Blacksmithing", skillrank: 215, yellow: 215, green: 235, gray: 255, creates: 7969, source: "recipe", recipe: 7989, reagent_ids: "3860:4", reagents: "Mithril Bar x4", yield: 2 }),
    row({ id: 9999, name: "Drop Only", skill: "Blacksmithing", skillrank: 210, yellow: 210, green: 230, gray: 250, source: "", recipe: 0 }),
    row({ id: 9998, name: "Daily Bar", skill: "Blacksmithing", skillrank: 210, yellow: 210, green: 230, gray: 250, source: "trainer", cooldown_ms: 86_400_000 }),
  ];
  const book = new RecipeBook(api, { table: async () => more }, dir);
  const known = [{ recipeId: 1868, name: "Heavy Grinding Stone", craftedQty: 1, reagents: [], spellId: 3337 }];
  const got = await book.learnable("blacksmithing", known, 221, 225);
  assert.deepEqual(
    got.map((c) => [c.recipe.recipeId, c.recipe.name, c.at, c.trainerCost, c.recipeItemId]),
    [
      [-9964, "Mithril Spurs", 215, undefined, 7989],
      [-9954, "Truesilver Gauntlets", 225, 10000, undefined],
    ],
  );
  const gauntlets = got.find((c) => c.recipe.recipeId === -9954)!.recipe;
  assert.equal(gauntlets.spellId, 9954);
  assert.equal(gauntlets.craftedItemId, 7938);
  assert.deepEqual(gauntlets.skill, { yellow: 225, green: 235, gray: 245 });
  assert.deepEqual(gauntlets.reagents, [
    { itemId: 3860, name: "Mithril Bar", quantity: 10 },
    { itemId: 5966, name: "Guardian Gloves", quantity: 1 },
  ]);
  assert.equal(got.find((c) => c.recipe.recipeId === -9964)!.recipe.craftedQty, 2);
});
