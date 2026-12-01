import { test } from "node:test";
import assert from "node:assert/strict";
import { planWithLearning } from "./learning.js";
import { planRoute, type RouteInput } from "./route.js";
import type { Recipe } from "./recipes.js";
import type { LadderStep } from "./summarize.js";

function recipe(id: number, reagents: [number, number][], skill: Recipe["skill"], learn?: Recipe["learn"]): Recipe {
  return { recipeId: id, name: `R${id}`, craftedQty: 1, reagents: reagents.map(([itemId, quantity]) => ({ itemId, name: `item${itemId}`, quantity })), skill, ...(learn ? { learn } : {}) };
}
const lad = (price: number, quantity = 10_000): LadderStep[] => [{ price, quantity }];
const trainer = (cost: number, at = 1): Recipe["learn"] => ({ via: "trainer", cost, at });

test("adds a trainer recipe that carries the route further", () => {
  const A = recipe(1, [[10, 1]], { yellow: 110, green: 115, gray: 120 });
  const T = recipe(-2, [[20, 1]], { yellow: 115, green: 130, gray: 140 }, trainer(100, 100));
  const input: RouteInput = { skill: 110, maxSkill: 300, target: 130, recipes: [A], ladders: new Map([[10, lad(100)], [20, lad(50)]]) };
  assert.equal(planRoute(input).reached, 120);
  const r = planWithLearning(input, [T]);
  assert.deepEqual(r.learned.map((x) => x.recipeId), [-2]);
  assert.equal(r.route.reached, 130);
  assert.equal(r.learnCost, 100);
  assert.equal(r.stoppedEarly, false);
});

test("no candidate is added when none helps", () => {
  const A = recipe(1, [[10, 1]], { yellow: 200, green: 250, gray: 300 });
  const C = recipe(-2, [[20, 1]], { yellow: 200, green: 250, gray: 300 }, trainer(0));
  const input: RouteInput = { skill: 100, maxSkill: 300, target: 120, recipes: [A], ladders: new Map([[10, lad(10)], [20, lad(50)]]) };
  const r = planWithLearning(input, [C]);
  assert.deepEqual(r.learned, []);
  assert.equal(r.learnCost, 0);
  assert.deepEqual(r.route, planRoute(input));
});

test("picks the bigger saving and stops when nothing improves", () => {
  const A = recipe(1, [[10, 1]], { yellow: 200, green: 250, gray: 300 }); // 1000 per craft
  const C1 = recipe(-2, [[20, 1]], { yellow: 200, green: 250, gray: 300 }, trainer(500)); // 100 per craft
  const C2 = recipe(-3, [[30, 1]], { yellow: 200, green: 250, gray: 300 }, trainer(0)); // 300 per craft
  const input: RouteInput = { skill: 100, maxSkill: 300, target: 110, recipes: [A], ladders: new Map([[10, lad(1000)], [20, lad(100)], [30, lad(300)]]) };
  const r = planWithLearning(input, [C2, C1]);
  assert.deepEqual(r.learned.map((x) => x.recipeId), [-2]);
  assert.equal(r.route.total + r.learnCost, 10 * 100 + 500);
});

test("skips candidates with unpriceable reagents", () => {
  const A = recipe(1, [[10, 1]], { yellow: 110, green: 115, gray: 120 });
  const U = recipe(-2, [[99, 1]], { yellow: 115, green: 130, gray: 140 }, trainer(0));
  const input: RouteInput = { skill: 110, maxSkill: 300, target: 130, recipes: [A], ladders: new Map([[10, lad(100)]]) };
  const r = planWithLearning(input, [U]);
  assert.deepEqual(r.learned, []);
  assert.equal(r.route.reached, 120);
  // A vendor estimate alone (Blizzard's purchase_price, which drop-only items have too) is not enough...
  const estimated = planWithLearning({ ...input, fallbackPrices: new Map([[99, 5]]) }, [U]);
  assert.deepEqual(estimated.learned, []);
  // ...but an item vendors really sell is.
  const vendorSold = planWithLearning({ ...input, fallbackPrices: new Map([[99, 5]]) }, [U], { vendorSold: new Set([99]) });
  assert.deepEqual(vendorSold.learned.map((x) => x.recipeId), [-2]);
});

test("stops at the time budget", () => {
  const A = recipe(1, [[10, 1]], { yellow: 110, green: 115, gray: 120 });
  const cands = [2, 3, 4].map((i) => recipe(-i, [[20, 1]], { yellow: 115, green: 130, gray: 140 }, trainer(i)));
  const input: RouteInput = { skill: 110, maxSkill: 300, target: 130, recipes: [A], ladders: new Map([[10, lad(100)], [20, lad(50)]]) };
  let t = 0;
  const r = planWithLearning(input, cands, { now: () => (t += 25_000) });
  assert.equal(r.stoppedEarly, true);
  assert.ok(r.route.reached >= planRoute(input).reached);
});

test("recipes learnable only above the first route's reach are still tried in later rounds", () => {
  const A = recipe(1, [[10, 1]], { yellow: 110, green: 115, gray: 120 });
  const T1 = recipe(-2, [[20, 1]], { yellow: 115, green: 130, gray: 140 }, trainer(10, 100));
  const T2 = recipe(-3, [[20, 1]], { yellow: 135, green: 150, gray: 165 }, trainer(10, 135));
  const fillers = [4, 5, 6, 7].map((i) => recipe(-i, [[30, 1]], { yellow: 115, green: 130, gray: 140 }, trainer(1000, 100)));
  const input: RouteInput = { skill: 110, maxSkill: 300, target: 160, recipes: [A], ladders: new Map([[10, lad(100)], [20, lad(50)], [30, lad(5000)]]) };
  const r = planWithLearning(input, [...fillers, T1, T2], { shortlist: 2 });
  assert.equal(r.route.reached, 160);
  assert.deepEqual(r.learned.map((x) => x.recipeId).sort((a, b) => a - b), [-3, -2]);
});
