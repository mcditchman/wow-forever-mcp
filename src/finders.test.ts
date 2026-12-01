import { test } from "node:test";
import assert from "node:assert/strict";
import type { EnchantRow, NpcRow } from "./everlook.js";
import { findEnchants, findNpcs, formatStatus, parseReagents } from "./finders.js";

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
  { id: 41, name: "Stamina +2", slot: "chest", profession: "Enchanting", sta: 2, skillrank: 15, yellow: 70, green: 90, gray: 110, reagents: "Strange Dust", reagent_ids: "10940:1", learn: "trainer" },
  { id: 50, name: "Agility +1", slot: "wrist", profession: "Enchanting", agi: 1, skillrank: 80, yellow: 100, green: 120, gray: 140, reagents: "", reagent_ids: "" },
  { id: 60, name: "Stamina +3", slot: "wrist", profession: "Enchanting", sta: 3, skillrank: 120, yellow: 140, green: 160, gray: 180, reagents: "", reagent_ids: "" },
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

const RAW = {
  pill: { kind: "up", level: "green" },
  updated: 1796129558,
  newest: { version: "1.60.1.71139" },
  regions: [
    {
      region: "US",
      kind: "up",
      level: "green",
      version: "1.60.1.71139",
      new_build: null,
      groups_down: [],
      auctions: { state: "fresh", groups: [{ group: "PvP ≈", minutes_ago: 26, stalled: false }] },
    },
    { region: "EU", kind: "down", level: "red", version: "1.60.1.71139", new_build: { version: "1.60.2.1" }, groups_down: ["PvP"], auctions: { state: "stalled", groups: [] } },
  ],
};

test("formatStatus summarises each region", () => {
  const r: any = formatStatus(RAW);
  assert.equal(r.overall, "up");
  assert.equal(r.updated, new Date(1796129558 * 1000).toISOString());
  assert.equal(r.source, "https://everlookdb.com");
  assert.deepEqual(r.regions[0], { region: "US", status: "up", version: "1.60.1.71139", auctions: "fresh", auction_groups: [{ group: "PvP ≈", minutes_ago: 26 }] });
  assert.equal(r.regions[1].status, "down");
  assert.equal(r.regions[1].patch_rolling_out, "1.60.2.1");
  assert.deepEqual(r.regions[1].groups_down, ["PvP"]);
});

test("a region filter keeps one region", () => {
  const r: any = formatStatus(RAW, "eu");
  assert.equal(r.regions.length, 1);
  assert.equal(r.regions[0].region, "EU");
});

test("unknown region says so", () => {
  assert.deepEqual(formatStatus(RAW, "kr"), { error: 'EverlookDB has no status for region "kr". Known: US, EU.' });
});

test("find_enchants understands everyday slot names", () => {
  const rows = [
    { id: 1, name: "Boots", slot: "feet", skillrank: 1, yellow: 1, green: 2, gray: 3 },
    { id: 2, name: "Gloves", slot: "hands", skillrank: 1, yellow: 1, green: 2, gray: 3 },
    { id: 3, name: "Cloak", slot: "back", skillrank: 1, yellow: 1, green: 2, gray: 3 },
    { id: 4, name: "2H", slot: "twohand", skillrank: 1, yellow: 1, green: 2, gray: 3 },
  ] as unknown as EnchantRow[];
  const one = (slot: string) => {
    const r = findEnchants(rows, { slot });
    return "error" in r ? r.error : r.enchants.map((e) => e.name);
  };
  assert.deepEqual(one("boots"), ["Boots"]);
  assert.deepEqual(one("gloves"), ["Gloves"]);
  assert.deepEqual(one("cloak"), ["Cloak"]);
  assert.deepEqual(one("two-hand"), ["2H"]);
  assert.deepEqual(one("2h weapon"), ["2H"]);
});

test("find_enchants applies max_skill only to profession enchants and lists item enchants last", () => {
  const rows = [
    { id: 1, name: "Scope +2", slot: "ranged", profession: "", skillrank: 0, yellow: 0, green: 0, gray: 0, source: "item", sta: 0 },
    { id: 2, name: "Stamina +1", slot: "wrist", profession: "Enchanting", skillrank: 100, yellow: 120, green: 140, gray: 160, sta: 1, learn: "trainer" },
    { id: 3, name: "Armor Kit Stamina", slot: "chest", profession: "", skillrank: 0, yellow: 0, green: 0, gray: 0, source: "item", sta: 3 },
  ] as unknown as EnchantRow[];
  const r = findEnchants(rows, { max_skill: 150 });
  assert.ok(!("error" in r));
  assert.deepEqual(r.enchants.map((e) => e.name), ["Stamina +1"]);
  assert.equal(r.enchants[0].profession, "Enchanting");
  const all = findEnchants(rows, { stat: "stamina" });
  assert.ok(!("error" in all));
  assert.deepEqual(all.enchants.map((e) => e.name), ["Stamina +1", "Armor Kit Stamina"]);
  assert.equal(all.enchants[1].skill, undefined);
  assert.equal(all.enchants[1].source, "item");
});
