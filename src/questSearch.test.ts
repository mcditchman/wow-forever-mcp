import { test } from "node:test";
import assert from "node:assert/strict";
import type { QuestRow } from "./everlook.js";
import { searchQuests } from "./questSearch.js";

const q = (r: Partial<QuestRow> & Pick<QuestRow, "id" | "name">): QuestRow => ({ level: 0, reqlevel: 0, ...r });
const ids = (r: ReturnType<typeof searchQuests>) => r.quests.map((x: any) => x.id);

test("filters by level range, using reqlevel when level is 0", () => {
  const rows = [q({ id: 1, name: "A", level: 25 }), q({ id: 2, name: "B", level: 0, reqlevel: 24 }), q({ id: 3, name: "C", level: 40 })];
  assert.deepEqual(ids(searchQuests(rows, undefined, { name: "", min_level: 20, max_level: 30, limit: 25 })).sort(), [1, 2]);
});

test("faction filter keeps both-faction quests", () => {
  const rows = [q({ id: 1, name: "H", faction: "horde" }), q({ id: 2, name: "A", faction: "alliance" }), q({ id: 3, name: "Both", faction: "" })];
  assert.deepEqual(ids(searchQuests(rows, undefined, { name: "", faction: "horde", limit: 25 })).sort(), [1, 3]);
});

test("reputation filter matches the reputation column", () => {
  const rows = [q({ id: 1, name: "Rep", reputation: "Thorium Brotherhood +250" }), q({ id: 2, name: "None" })];
  assert.deepEqual(ids(searchQuests(rows, undefined, { name: "", reputation: "thorium", limit: 25 })), [1]);
});

test("merges zones and categories from the Blizzard index by id", () => {
  const rows = [q({ id: 7, name: "Seven", zone: "Westfall", level: 12, giver: "Gryan", reputation: "Stormwind +100", xp: 500, faction: "alliance" })];
  const index = [{ id: 7, name: "Seven", zones: ["Westfall", "Elwynn Forest"], categories: ["Seasonal"] }];
  const r = searchQuests(rows, index, { name: "", zone: "elwynn", limit: 25 });
  assert.deepEqual(r.quests, [
    { id: 7, name: "Seven", zones: ["Westfall", "Elwynn Forest"], categories: ["Seasonal"], level: 12, faction: "alliance", giver: "Gryan", reputation: "Stormwind +100", xp: 500 },
  ]);
  // The table's zone is added when the index doesn't have it.
  const r2 = searchQuests([q({ id: 8, name: "Eight", zone: "Duskwood" })], [{ id: 8, name: "Eight", zones: [], categories: [] }], { name: "eight", limit: 25 });
  assert.deepEqual((r2.quests[0] as any).zones, ["Duskwood"]);
});

test("sorts exact name first, then level, then name", () => {
  const rows = [q({ id: 1, name: "Wolves b", level: 10 }), q({ id: 2, name: "Wolves a", level: 10 }), q({ id: 3, name: "Wolves", level: 30 }), q({ id: 4, name: "Wolves c", level: 5 })];
  assert.deepEqual(ids(searchQuests(rows, undefined, { name: "wolves", limit: 25 })), [3, 4, 2, 1]);
});

test("falls back to the index without the table", () => {
  const index = [
    { id: 1, name: "The X Files", zones: ["Duskwood"], categories: [] },
    { id: 2, name: "Other", zones: [], categories: [] },
  ];
  const r = searchQuests(undefined, index, { name: "x", min_level: 5, limit: 25 });
  assert.deepEqual(ids(r), [1]);
  assert.equal(r.note, "EverlookDB's quest table was unavailable, so the level, faction and reputation filters were not applied.");
  assert.equal(searchQuests(undefined, index, { name: "x", limit: 25 }).note, undefined);
});

test("total counts every match beyond the limit", () => {
  const rows = [q({ id: 1, name: "Kill a" }), q({ id: 2, name: "Kill b" }), q({ id: 3, name: "Kill c" })];
  const r = searchQuests(rows, undefined, { name: "kill", limit: 2 });
  assert.equal(r.total, 3);
  assert.equal(r.quests.length, 2);
});

test("quests only in the Blizzard index still match name searches without table filters", () => {
  const rows = [q({ id: 1, name: "Kill Wolves", level: 5 })];
  const index = [
    { id: 1, name: "Kill Wolves", zones: [], categories: [] },
    { id: 9, name: "Kill More Wolves", zones: ["Elwynn Forest"], categories: [] },
  ];
  assert.deepEqual(ids(searchQuests(rows, index, { name: "wolves", limit: 25 })).sort(), [1, 9]);
  // With a level filter only quests with known levels can match.
  assert.deepEqual(ids(searchQuests(rows, index, { name: "wolves", max_level: 10, limit: 25 })), [1]);
});

test("faction filter keeps quests marked both", () => {
  const rows = [q({ id: 1, name: "H", faction: "horde" }), q({ id: 2, name: "A", faction: "alliance" }), q({ id: 3, name: "Both", faction: "both" })];
  assert.deepEqual(ids(searchQuests(rows, undefined, { name: "", faction: "horde", limit: 25 })).sort(), [1, 3]);
});
