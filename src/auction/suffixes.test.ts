import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSuffix, statName, keysWithSuffix, loadSuffixes, mergeSuffixes, splitSuffix, variantLabel, type SuffixInfo, type SuffixTable } from "./suffixes.js";

/** A stand-in for the store's meta. */
function metaStore(initial: Record<string, string> = {}) {
  const m = new Map(Object.entries(initial));
  return { getMeta: (k: string) => m.get(k), setMeta: (k: string, v: string) => void m.set(k, v), m };
}

const TABLE: SuffixTable = new Map<string, SuffixInfo>([
  ["12718", { name: "of the Defender", item: 9897, stats: { Stamina: 5, Defense: 3 } }],
  ["12719", { name: "of the Bear", item: 9897, stats: { Strength: 4, Stamina: 4 } }],
  ["12720", { name: "of the Bear", item: 9897, stats: { Strength: 6, Stamina: 6 } }],
  ["12701", { name: "", stats: { Armor: 10 } }],
]);

test("checkSuffix drops empty entries and bad stats", () => {
  assert.equal(checkSuffix({ name: "", stats: {} }), null);
  assert.equal(checkSuffix({}), null);
  assert.deepEqual(checkSuffix({ name: " of the Owl ", item: 5, stats: { Intellect: 3, Spirit: 0, Bad: "x" } }), {
    name: "of the Owl", item: 5, stats: { Intellect: 3 },
  });
  assert.deepEqual(checkSuffix({ stats: { Armor: 10 }, item: 1.5 }), { name: "", stats: { Armor: 10 } });
});

test("mergeSuffixes adds new sets, fills a missing name, and never renames", () => {
  const s = metaStore();
  assert.equal(mergeSuffixes(s, { "12701": { stats: { Armor: 10 } }, "12718": { name: "of the Defender", item: 9897, stats: {} } }), 2);
  assert.equal(mergeSuffixes(s, { "12718": { name: "of the Eagle" }, "12701": { name: "of Power" }, "x": { name: "of Nothing" } }), 1);
  const t = loadSuffixes(s);
  assert.equal(t.get("12718")?.name, "of the Defender");
  assert.equal(t.get("12701")?.name, "of Power");
  assert.equal(t.size, 2);
  assert.equal(mergeSuffixes(s, {}), 0);
});

test("loadSuffixes starts empty from bad JSON", () => {
  assert.equal(loadSuffixes(metaStore({ suffix_names: "{nope" })).size, 0);
  assert.equal(loadSuffixes(metaStore({ suffix_names: "[1]" })).size, 0);
});

test("variantLabel names the suffix, with amounts only on the item they were read on", () => {
  assert.equal(variantLabel("9897", TABLE), "base");
  assert.equal(variantLabel("9897:12718", TABLE), "of the Defender (Defense +3, Stamina +5)");
  assert.equal(variantLabel("10058:12718", TABLE), "of the Defender (Defense, Stamina)");
  assert.equal(variantLabel("10058:12701", TABLE), "bonus 12701 (Armor)");
  assert.equal(variantLabel("10058:12799", TABLE), "bonus 12799");
});

test("splitSuffix finds a known suffix at the end of a name", () => {
  assert.deepEqual(splitSuffix("Jazeraint Chestguard of the Defender", TABLE), { base: "Jazeraint Chestguard", suffix: "of the Defender" });
  assert.deepEqual(splitSuffix("  jazeraint chestguard OF THE BEAR ", TABLE), { base: "jazeraint chestguard", suffix: "of the Bear" });
  assert.equal(splitSuffix("Jazeraint Chestguard", TABLE), undefined);
  assert.equal(splitSuffix("of the Bear", TABLE), undefined);
});

test("keysWithSuffix keeps every version with that name", () => {
  const keys = ["9897", "9897:12718", "9897:12719", "9897:12720"];
  assert.deepEqual(keysWithSuffix(keys, "of the bear", TABLE), ["9897:12719", "9897:12720"]);
  assert.deepEqual(keysWithSuffix(keys, "of the owl", TABLE), []);
});

test("raw stat constants read as words, and a resistance reported twice counts once", () => {
  assert.equal(statName("ITEM_MOD_ARCANE_RESISTANCE_SHORT"), "Arcane Resistance");
  assert.equal(statName("RESISTANCE0_NAME"), "Resistance0 Name");
  assert.equal(statName("Stamina"), "Stamina");
  assert.deepEqual(checkSuffix({ name: "of Arcane Protection", stats: { ITEM_MOD_ARCANE_RESISTANCE_SHORT: 11, "Arcane Resistance": 11, Stamina: 11 } })?.stats, {
    "Arcane Resistance": 11, Stamina: 11,
  });
  assert.deepEqual(checkSuffix({ stats: { ITEM_MOD_NATURE_RESISTANCE_SHORT: 9 } })?.stats, { "Nature Resistance": 9 });
});
