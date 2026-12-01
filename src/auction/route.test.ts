import { test } from "node:test";
import assert from "node:assert/strict";
import { color, planRoute, skillUpChance, type RouteInput } from "./route.js";
import type { Recipe } from "./recipes.js";
import type { LadderStep } from "./summarize.js";

const L = { yellow: 100, green: 112, gray: 125 };

function recipe(id: number, name: string, reagents: [number, number][], skill: Recipe["skill"] = L, extra: Partial<Recipe> = {}): Recipe {
  return {
    recipeId: id,
    name,
    craftedQty: 1,
    reagents: reagents.map(([itemId, quantity]) => ({ itemId, name: `item${itemId}`, quantity })),
    skill,
    ...extra,
  };
}
const lad = (...s: [number, number][]): LadderStep[] => s.map(([price, quantity]) => ({ price, quantity }));
function input(over: Partial<RouteInput>): RouteInput {
  return { skill: 1, maxSkill: 300, target: 2, recipes: [], ladders: new Map(), ...over };
}

test("skillUpChance and color", () => {
  assert.ok(Math.abs(skillUpChance(118, L) - 7 / 25) < 1e-9);
  assert.equal(skillUpChance(50, L), 1);
  assert.equal(skillUpChance(125, L), 0);
  assert.equal(color(130, L), "gray");
  assert.equal(color(90, L), "orange");
  assert.equal(color(100, L), "yellow");
  assert.equal(color(112, L), "green");
});

test("switches recipe when the cheaper one turns gray, merging steps", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 120, green: 130, gray: 140 });
  const B = recipe(2, "B", [[20, 1]], { yellow: 120, green: 140, gray: 160 });
  const r = planRoute(
    input({
      skill: 135,
      target: 150,
      recipes: [A, B],
      ladders: new Map([
        [10, lad([5, 1000])],
        [20, lad([80, 1000])],
      ]),
    }),
  );
  assert.equal(r.steps.length, 2);
  assert.deepEqual([r.steps[0].recipeId, r.steps[0].from, r.steps[0].to], [1, 135, 140]);
  assert.deepEqual([r.steps[1].recipeId, r.steps[1].from, r.steps[1].to], [2, 140, 150]);
  assert.equal(r.stoppedAt, undefined);
});

test("ladder drawdown", () => {
  const A = recipe(1, "A", [[10, 1]]);
  const r = planRoute(input({ skill: 1, target: 11, recipes: [A], ladders: new Map([[10, lad([10, 5], [100, 100])]]) }));
  assert.equal(r.total, 5 * 10 + 5 * 100);
  assert.equal(r.steps[0].crafts, 10);
  assert.deepEqual(r.shopping, [{ itemId: 10, quantity: 10, cost: 550 }]);
});

test("shortfall when ladders run out", () => {
  const A = recipe(1, "A", [[10, 1]]);
  const r = planRoute(input({ skill: 1, target: 11, recipes: [A], ladders: new Map([[10, lad([10, 4])]]) }));
  assert.equal(r.stoppedAt?.reason, "shortfall");
  assert.equal(r.stoppedAt?.skill, 5);
  assert.match(r.stoppedAt!.detail, /item10/);
  assert.equal(r.steps[0].to, 5);
});

test("no_recipe when nothing gives skill-ups", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 1, green: 2, gray: 3 });
  const r = planRoute(input({ skill: 10, target: 12, recipes: [A, { ...recipe(2, "noskill", []), skill: undefined }], ladders: new Map([[10, lad([1, 9])]]) }));
  assert.equal(r.stoppedAt?.reason, "no_recipe");
  assert.equal(r.steps.length, 0);
});

test("reagent not on the AH is listed and costs nothing", () => {
  const A = recipe(1, "A", [[10, 1], [99, 2]]);
  const r = planRoute(input({ skill: 1, target: 4, recipes: [A], ladders: new Map([[10, lad([10, 100])]]) }));
  assert.equal(r.stoppedAt, undefined);
  assert.deepEqual(r.notOnAh, [{ itemId: 99, name: "item99", quantity: 6 }]);
  assert.equal(r.total, 30);
  assert.ok(r.notes.some((n) => n.includes("Not on the AH") && n.includes("item99")));
});

test("cap clips target", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 200, green: 300, gray: 400 });
  const r = planRoute(input({ skill: 148, maxSkill: 150, target: 175, recipes: [A], ladders: new Map([[10, lad([1, 100])]]) }));
  assert.equal(r.stoppedAt?.reason, "cap");
  assert.equal(r.stoppedAt?.skill, 150);
  assert.equal(r.stoppedAt?.detail, "Train the next rank to go past 150");
  assert.equal(r.steps[r.steps.length - 1].to, 150);
});

test("an earlier shortfall wins over the cap", () => {
  const A = recipe(1, "A", [[10, 1]]);
  const r = planRoute(input({ skill: 1, maxSkill: 5, target: 9, recipes: [A], ladders: new Map([[10, lad([1, 2])]]) }));
  assert.equal(r.stoppedAt?.reason, "shortfall");
});

test("conversion: buy inputs via smelt when cheaper than the output", () => {
  const A = recipe(1, "Make Thing", [[50, 1]]);
  const smelt = recipe(9, "Smelt Bronze", [[1, 1], [2, 1]], undefined, { craftedItemId: 50, craftedQty: 2 });
  const r = planRoute(
    input({
      skill: 1,
      target: 5,
      recipes: [A],
      conversions: [smelt],
      ladders: new Map([
        [50, lad([200, 100])],
        [1, lad([40, 100])],
        [2, lad([40, 100])],
      ]),
    }),
  );
  const via = r.shopping.filter((s) => s.via === "Smelt Bronze").map((s) => s.itemId).sort();
  assert.deepEqual(via, [1, 2]);
  assert.ok(!r.shopping.some((s) => s.itemId === 50));
  // 4 bars = 2 smelts = 2 copper + 2 tin at 40 each
  assert.equal(r.total, 4 * 40);
});

test("whole crafts are bought: 1.5 + 3 expected crafts buys 5", () => {
  const A = recipe(1, "A", [[10, 2]], { yellow: 49, green: 50, gray: 52 });
  const r = planRoute(input({ skill: 50, target: 52, recipes: [A], ladders: new Map([[10, lad([7, 1000])]]) }));
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].crafts, 5);
  assert.equal(r.shopping[0].quantity, 10);
  assert.equal(r.total, 5 * 2 * 7);
});

test("ranking at the starting skill, cheapest per point first", () => {
  const A = recipe(1, "A", [[10, 1]]);
  const B = recipe(2, "B", [[20, 1]], { yellow: 1, green: 2, gray: 3 });
  const C = recipe(3, "C", [[30, 1]]);
  const r = planRoute(
    input({ skill: 5, target: 6, recipes: [A, B, C], ladders: new Map([[10, lad([10, 5])], [20, lad([1, 5])], [30, lad([4, 5])]]) }),
  );
  assert.deepEqual(r.ranking.map((x) => x.recipeId), [3, 1]);
  assert.equal(r.ranking[0].costPerPoint, 4);
});

test("deterministic, ties go to the lower recipeId", () => {
  const A = recipe(1, "A", [[10, 1]]);
  const B = recipe(2, "B", [[10, 1]]);
  const mk = () => input({ skill: 1, target: 6, recipes: [B, A], ladders: new Map([[10, lad([3, 100])]]) });
  assert.deepEqual(planRoute(mk()), planRoute(mk()));
  assert.equal(planRoute(mk()).steps[0].recipeId, 1);
});

test("ruling 1: chance 0.5 buys exactly 2 crafts per level", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 100, green: 101, gray: 102 });
  const r = planRoute(input({ skill: 101, target: 102, recipes: [A], ladders: new Map([[10, lad([7, 1000])]]) }));
  assert.equal(r.steps[0].crafts, 2);
  assert.equal(r.shopping[0].quantity, 2);
});

test("ruling 1: running total rounds once, not per level (3 crafts, not 4)", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 100, green: 102, gray: 105 });
  const r = planRoute(input({ skill: 101, target: 103, recipes: [A], ladders: new Map([[10, lad([7, 1000])]]) }));
  assert.equal(r.steps[0].crafts, 3);
  assert.equal(r.total, 21);
});

test("A to B to A keeps A's running total and does not re-buy surplus", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 49, green: 50, gray: 54 });
  const B = recipe(2, "B", [[20, 1]], { yellow: 40, green: 41, gray: 52 });
  const r = planRoute(
    input({
      skill: 50,
      target: 53,
      recipes: [A, B],
      ladders: new Map([
        [10, lad([1, 2], [1000, 100])],
        [20, lad([100, 1000])],
      ]),
    }),
  );
  assert.deepEqual(r.steps.map((s) => s.recipeId), [1, 2, 1]);
  // A: 1.25 then 2.5 expected crafts = 3.75 -> 4 in total (2 + 2); resetting would buy 5
  assert.equal(r.steps[0].crafts + r.steps[2].crafts, 4);
  assert.equal(r.steps[2].crafts, 2);
});

test("farm recipe with an unpriceable reagent loses to a costlier AH recipe", () => {
  const farm = recipe(1, "Farm", [[99, 1]]);
  const ah = recipe(2, "AH", [[10, 1]]);
  const r = planRoute(input({ skill: 1, target: 4, recipes: [farm, ah], ladders: new Map([[10, lad([50, 100])]]) }));
  assert.ok(r.steps.every((s) => s.recipeId === 2));
  assert.equal(r.total, 150);
  assert.deepEqual(r.ranking.map((x) => x.recipeId), [2, 1]);
  assert.equal(r.ranking[1].costPerPoint, null);
  assert.deepEqual(r.ranking[1].unpriced, ["item99"]);
});

test("farm recipe is chosen when it is the only candidate", () => {
  const farm = recipe(1, "Farm", [[99, 1]]);
  const r = planRoute(input({ skill: 1, target: 4, recipes: [farm] }));
  assert.equal(r.steps[0].recipeId, 1);
  assert.equal(r.total, 0);
  assert.match(r.notes[0], /item99 unpriced/);
});

test("fallback-priced reagent counts toward total and shopping", () => {
  const A = recipe(1, "A", [[10, 1], [99, 2]]);
  const r = planRoute(
    input({ skill: 1, target: 4, recipes: [A], ladders: new Map([[10, lad([10, 100])]]), fallbackPrices: new Map([[99, 5]]) }),
  );
  assert.equal(r.total, 30 + 3 * 2 * 5);
  assert.deepEqual(r.shopping.find((s) => s.itemId === 99), { itemId: 99, quantity: 6, cost: 30, via: "vendor (estimated)" });
  assert.deepEqual(r.notOnAh, [{ itemId: 99, name: "item99", quantity: 6, estimatedUnitPrice: 5 }]);
  assert.match(r.notes[0], /priced at vendor estimate where known/);
  assert.doesNotMatch(r.notes[0], /unpriced/);
});

test("fallback-priced recipe competes on cost and ranks normally", () => {
  const vendor = recipe(1, "Vendor", [[99, 1]]);
  const ah = recipe(2, "AH", [[10, 1]]);
  const r = planRoute(
    input({ skill: 1, target: 3, recipes: [vendor, ah], ladders: new Map([[10, lad([50, 100])]]), fallbackPrices: new Map([[99, 8]]) }),
  );
  assert.deepEqual(r.ranking.map((x) => [x.recipeId, x.costPerPoint]), [[1, 8], [2, 50]]);
  assert.equal(r.total, 16);
});

test("a recipe is not used below its learn level", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 100, green: 105, gray: 110 });
  const B = recipe(-2, "B", [[20, 1]], { yellow: 100, green: 110, gray: 120 }, { learn: { via: "trainer", cost: 0, at: 105 } });
  const r = planRoute(
    input({ skill: 100, target: 110, recipes: [A, B], ladders: new Map([[10, lad([100, 100])], [20, lad([10, 100])]]) }),
  );
  assert.deepEqual(
    r.steps.map((s) => [s.name, s.from, s.to]),
    [
      ["A", 100, 105],
      ["B", 105, 110],
    ],
  );
});

test("reached reports how far the route got", () => {
  const A = recipe(1, "A", [[10, 1]], { yellow: 110, green: 115, gray: 120 });
  const ladders = new Map([[10, lad([100, 1000])]]);
  const stopped = planRoute(input({ skill: 115, target: 130, recipes: [A], ladders }));
  assert.equal(stopped.stoppedAt?.reason, "no_recipe");
  assert.equal(stopped.reached, 120);
  assert.equal(planRoute(input({ skill: 110, target: 118, recipes: [A], ladders })).reached, 118);
});
