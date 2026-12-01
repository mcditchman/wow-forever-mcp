import { test } from "node:test";
import assert from "node:assert/strict";
import type { EnchantRow, NpcRow } from "./everlook.js";
import { findEnchants, findNpcs, parseReagents } from "./finders.js";

const NPCS: NpcRow[] = [
  { id: 1, name: "Meilosh", zone: "Felwood", services: "quests, vendor, trainer", trains: "Tailoring", sells: "Leatherworking patterns, Tailoring patterns" },
  { id: 295, name: "Innkeeper Farley", zone: "Elwynn Forest", services: "innkeeper, vendor" },
  { id: 514, name: "Smith Argus", zone: "Elwynn Forest", services: "vendor, trainer", trains: "Blacksmithing" },
];

test("find_npc requires a filter", () => {
  assert.deepEqual(findNpcs(NPCS, {}), { error: "Give at least one of name, zone, service, trains or sells." });
});

test("find_npc matches every given filter, case-insensitively", () => {
  const names = (r: ReturnType<typeof findNpcs>) => ("error" in r ? r.error : r.npcs.map((n: any) => n.name));
  assert.deepEqual(names(findNpcs(NPCS, { service: "trainer", zone: "elwynn" })), ["Smith Argus"]);
  assert.deepEqual(names(findNpcs(NPCS, { sells: "tailoring patterns" })), ["Meilosh"]);
  assert.deepEqual(names(findNpcs(NPCS, { trains: "blacksmithing" })), ["Smith Argus"]);
});

test("find_npc puts exact names first and caps at limit", () => {
  const rows: NpcRow[] = [{ id: 2, name: "Innkeeper Farley" }, { id: 3, name: "Farley" }];
  const r = findNpcs(rows, { name: "farley", limit: 1 });
  assert.ok(!("error" in r));
  assert.equal(r.total, 2);
  assert.deepEqual(r.npcs.map((n: any) => n.name), ["Farley"]);
  assert.match(r.note, /get_npc/);
});

test("parseReagents pairs ids with names and quantities", () => {
  const r = parseReagents("3860:10,6037:8,7909:3,3864:3,5966:1,7966:2", "Mithril Bar x10, Truesilver Bar x8, Aquamarine x3, Citrine x3, Guardian Gloves, Solid Grinding Stone x2");
  assert.equal(r.length, 6);
  assert.deepEqual(r[0], { itemId: 3860, name: "Mithril Bar", quantity: 10 });
  assert.deepEqual(r[4], { itemId: 5966, name: "Guardian Gloves", quantity: 1 });
  assert.deepEqual(parseReagents("3860:10", "Mithril Bar x10, Extra x2")[0], { itemId: 3860, name: "item 3860", quantity: 10 });
  assert.deepEqual(parseReagents("", ""), []);
});

const ENCHANTS = [
  { id: 41, name: "Stamina +2", slot: "chest", sta: 2, skillrank: 15, yellow: 70, green: 90, gray: 110, reagents: "Strange Dust", reagent_ids: "10940:1", learn: "trainer" },
  { id: 50, name: "Agility +1", slot: "bracer", agi: 1, skillrank: 80, yellow: 100, green: 120, gray: 140, reagents: "", reagent_ids: "" },
  { id: 60, name: "Stamina +3", slot: "bracer", sta: 3, skillrank: 120, yellow: 140, green: 160, gray: 180, reagents: "", reagent_ids: "" },
] as unknown as EnchantRow[];

test("find_enchants requires a filter", () => {
  assert.deepEqual(findEnchants(ENCHANTS, {}), { error: "Give at least one of name, slot, stat or max_skill." });
});

test("find_enchants filters by slot, stat alias and skill", () => {
  const names = (r: ReturnType<typeof findEnchants>) => ("error" in r ? r.error : r.enchants.map((e) => e.name));
  assert.deepEqual(names(findEnchants(ENCHANTS, { slot: "bracer", stat: "stamina" })), ["Stamina +3"]);
  assert.deepEqual(names(findEnchants(ENCHANTS, { stat: "sta", max_skill: 100 })), ["Stamina +2"]);
  assert.deepEqual(names(findEnchants(ENCHANTS, { slot: "bracer" })), ["Agility +1", "Stamina +3"]);
  const r = findEnchants(ENCHANTS, { name: "stamina +2" });
  assert.ok(!("error" in r));
  assert.deepEqual(r.enchants[0].skill, { orange: 15, yellow: 70, green: 90, gray: 110 });
  assert.deepEqual(r.enchants[0].reagents, [{ itemId: 10940, name: "Strange Dust", quantity: 1 }]);
});
