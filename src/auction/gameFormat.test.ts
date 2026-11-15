import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { IncompleteFileError, decodeScanData, parseSavedVariables } from "./gameFormat.js";
import { variantKey } from "./summarize.js";

const require = createRequire(import.meta.url);
const fengari = require("fengari");
const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;

const ENCODE_LUA = fileURLToPath(new URL("../../addon/WoWForeverMCP/Encode.lua", import.meta.url));

/** Runs a Lua chunk after loading Encode.lua; the chunk's `return` value (a string) comes back. */
function runLua(chunk: string): string {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const source = readFileSync(ENCODE_LUA, "utf8") + "\n" + chunk;
  const status = lauxlib.luaL_dostring(L, to_luastring(source));
  if (status !== lua.LUA_OK) throw new Error(to_jsstring(lua.lua_tostring(L, -1)));
  return to_jsstring(lua.lua_tostring(L, -1));
}

const FIXTURE = String.raw`WOWFOREVERMCP_DB = {
	["version"] = 1,
	["scans"] = {
		{
			["id"] = "scan-1",
			["startedAt"] = 1763200000,
			["endedAt"] = 1763200060,
			["finished"] = true,
			["auctions"] = 12345,
			["unloaded"] = 0,
			["region"] = "us",
			["ruleset"] = "Classic Anniversary",
			["character"] = "Zug\"gy",
			["playerFaction"] = "Horde",
			["ahFaction"] = "Horde",
			["zone"] = "Orgrimmar",
			["subzone"] = "",
			["mapID"] = 1454,
			["interface"] = 16001,
			["addon"] = "0.1.0",
			["data"] = "2840|c|50:20:2,55:5:1;2077:12701.12742|i|9000:1:1",
		}, -- [1]
		{
			["id"] = "scan-2",
			["startedAt"] = 1763210000,
			["endedAt"] = 1763210030,
			["finished"] = false,
			["auctions"] = 99,
			["unloaded"] = 400,
			["region"] = "us",
			["ruleset"] = "Classic Anniversary",
			["character"] = "Other",
			["playerFaction"] = "Alliance",
			["ahFaction"] = "Neutral",
			["zone"] = "Booty Bay",
			["subzone"] = "",
			["mapID"] = 1434,
			["interface"] = 16001,
			["addon"] = "0.1.0",
			["data"] = "line1\nback\\slash\065",
		}, -- [2]
	},
}
`;

test("parseSavedVariables reads a WoW-written file", () => {
  const { version, scans } = parseSavedVariables(FIXTURE);
  assert.equal(version, 1);
  assert.equal(scans.length, 2);
  assert.equal(scans[0].character, 'Zug"gy');
  assert.equal(scans[0].ahFaction, "Horde");
  assert.equal(scans[0].auctions, 12345);
  assert.equal(scans[0].finished, true);
  assert.equal(scans[1].finished, false);
  assert.equal(scans[1].data, "line1\nback\\slashA");
});

test("parseSavedVariables throws IncompleteFileError on a cut-off file", () => {
  const cut = FIXTURE.slice(0, FIXTURE.indexOf("Booty") + 3);
  assert.throws(() => parseSavedVariables(cut), IncompleteFileError);
  assert.throws(() => parseSavedVariables(""), IncompleteFileError);
});

test("decodeScanData decodes steps", () => {
  assert.deepEqual(decodeScanData("2840|c|50:20:2,55:5:1;2077:12701.12742|i|9000:1:1"), [
    { itemKey: "2840", itemId: 2840, kind: "c", steps: [{ price: 50, quantity: 20, listings: 2 }, { price: 55, quantity: 5, listings: 1 }] },
    { itemKey: "2077:12701.12742", itemId: 2077, kind: "i", steps: [{ price: 9000, quantity: 1, listings: 1 }] },
  ]);
  assert.deepEqual(decodeScanData(""), []);
});

test("Lua encoder round-trips through the TS decoder", () => {
  const encoded = runLua(`
    local agg = WFM.NewAggregator()
    agg:Add("2840", "c", 50, 10)
    agg:Add("2840", "c", 50, 10)
    agg:Add("2840", "c", 55, 5)
    agg:Add("2077:12701.12742", "i", 9000, 1)
    return agg:Encode()
  `);
  assert.equal(encoded, "2077:12701.12742|i|9000:1:1;2840|c|50:20:2,55:5:1");
  const items = decodeScanData(encoded);
  assert.deepEqual(items.find((i) => i.itemId === 2840)?.steps, [
    { price: 50, quantity: 20, listings: 2 },
    { price: 55, quantity: 5, listings: 1 },
  ]);
});

test("VariantKey sorts bonus ids and ignores modifiers", () => {
  const key = runLua(`return WFM.VariantKey(2077, "|cff1eff00|Hitem:2077::::::::20::::2:12742:12701:::|h[x]|h|r")`);
  assert.equal(key, "2077:12701.12742");
  const bare = runLua(`return WFM.VariantKey(2077, "|cff1eff00|Hitem:2077::::::::20::::::|h[x]|h|r")`);
  assert.equal(bare, "2077");
  const zero = runLua(`return WFM.VariantKey(2077, "|Hitem:2077::::::::20::::0|h[x]|h")`);
  assert.equal(zero, "2077");
});

test("Lua VariantKey agrees with the server's variantKey for the same bonus ids", () => {
  const cases: { bonus: number[]; link: string }[] = [
    { bonus: [12742, 12701], link: "|cff1eff00|Hitem:2077::::::::20::::2:12742:12701:::|h[x]|h|r" },
    { bonus: [12701], link: "|cff1eff00|Hitem:2077::::::::20::::1:12701:::|h[x]|h|r" },
    { bonus: [], link: "|cff1eff00|Hitem:2077::::::::20::::::|h[x]|h|r" },
  ];
  for (const { bonus, link } of cases) {
    const lua = runLua(`return WFM.VariantKey(2077, "${link}")`);
    assert.equal(lua, variantKey({ id: 2077, bonus_lists: bonus }), link);
  }
  assert.equal(runLua(`return WFM.VariantKey(2077, nil)`), variantKey({ id: 2077 }));
});

test("encoder prints prices above 2^31 copper as plain integers", () => {
  const encoded = runLua(`
    local agg = WFM.NewAggregator()
    agg:Add("19019", "i", 3000000000, 1)
    return agg:Encode()
  `);
  assert.equal(encoded, "19019|i|3000000000:1:1");
});
