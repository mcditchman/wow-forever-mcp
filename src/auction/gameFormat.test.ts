import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { IncompleteFileError, decodeCaptureData, decodeInventoryData, decodeScanData, parseSavedVariables } from "./gameFormat.js";
import { variantKey } from "./summarize.js";

const require = createRequire(import.meta.url);
const fengari = require("fengari");
const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;

const ENCODE_LUA = fileURLToPath(new URL("../../addon/WoWForeverMCP/Encode.lua", import.meta.url));
const SETTINGS_LUA = fileURLToPath(new URL("../../addon/WoWForeverMCP/Settings.lua", import.meta.url));
const CHEAPEST_LUA = fileURLToPath(new URL("../../addon/WoWForeverMCP/Cheapest.lua", import.meta.url));
const SALES_LUA = fileURLToPath(new URL("../../addon/WoWForeverMCP/Sales.lua", import.meta.url));
const INVENTORY_LUA = fileURLToPath(new URL("../../addon/WoWForeverMCP/Inventory.lua", import.meta.url));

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

test("BonusPart, LinkName and SuffixOf pull a suffix name out of a version's link", () => {
  assert.equal(runLua(`return WFM.BonusPart("2077:12701.12742")`), "12701.12742");
  assert.equal(runLua(`return tostring(WFM.BonusPart("2077"))`), "nil");
  assert.equal(runLua(`return WFM.LinkName("|cff1eff00|Hitem:9897::::::::::::1:12718|h[Jazeraint Chestguard of the Defender]|h|r")`), "Jazeraint Chestguard of the Defender");
  assert.equal(runLua(`return tostring(WFM.LinkName("item:9897"))`), "nil");
  assert.equal(runLua(`return WFM.SuffixOf("Jazeraint Chestguard of the Defender", "Jazeraint Chestguard")`), "of the Defender");
  assert.equal(runLua(`return WFM.SuffixOf("Jazeraint Chestguard", "Jazeraint Chestguard")`), "");
  assert.equal(runLua(`return tostring(WFM.SuffixOf("Jazeraint Chestguardian", "Jazeraint Chestguard"))`), "nil");
});

test("StatDiff keeps only what the version adds, under readable names", () => {
  const out = runLua(`
    local d = WFM.StatDiff(
      { ITEM_MOD_STAMINA_SHORT = 12, RESISTANCE0_NAME = 300, ITEM_MOD_DEFENSE_SKILL_RATING_SHORT = 5 },
      { RESISTANCE0_NAME = 300 },
      function(k) return ({ ITEM_MOD_STAMINA_SHORT = "Stamina", ITEM_MOD_DEFENSE_SKILL_RATING_SHORT = "Defense" })[k] or k end)
    local keys = {}
    for k, v in pairs(d) do keys[#keys + 1] = k .. "=" .. v end
    table.sort(keys)
    return table.concat(keys, ",")
  `);
  assert.equal(out, "Defense=5,Stamina=12");
  assert.equal(runLua(`return tostring(next(WFM.StatDiff(nil, nil)))`), "nil");
});

test("BonusItemString builds an item string VariantKey reads back", () => {
  assert.equal(runLua(`return WFM.BonusItemString(9897, { 12718 })`), "item:9897::::::::::::1:12718");
  assert.equal(runLua(`return WFM.VariantKey(9897, WFM.BonusItemString(9897, { 12742, 12701 }))`), "9897:12701.12742");
  assert.equal(runLua(`return WFM.VariantKey(9897, WFM.BonusItemString(9897, {}))`), "9897");
});

test("NoteSuffix saves new names, fills a missing name, and never overwrites a name", () => {
  const out = runLua(`
    local t, r = {}, {}
    r[#r + 1] = tostring(WFM.NoteSuffix(t, "12701", { name = "", stats = {} }))                    -- nothing to save
    r[#r + 1] = tostring(WFM.NoteSuffix(t, "12702", { name = "", item = 1, stats = { Stamina = 1 } })) -- stats only
    r[#r + 1] = tostring(WFM.NoteSuffix(t, "12702", { name = "of the Bear", item = 2, stats = {} }))  -- fills the name
    r[#r + 1] = tostring(WFM.NoteSuffix(t, "12702", { name = "of the Eagle", item = 3, stats = {} })) -- kept
    r[#r + 1] = t["12702"].name .. "/" .. t["12702"].item
    r[#r + 1] = tostring(t["12701"])
    return table.concat(r, " ")
  `);
  assert.equal(out, "false true true false of the Bear/2 nil");
});

test("ParseRange reads from-to within a limit", () => {
  assert.equal(runLua(`local a, b = WFM.ParseRange("12700-12800", 2000) return a .. "," .. b`), "12700,12800");
  assert.equal(runLua(`return tostring(WFM.ParseRange("12800-12700", 2000))`), "nil");
  assert.equal(runLua(`return tostring(WFM.ParseRange("1-5000", 2000))`), "nil");
  assert.equal(runLua(`return tostring(WFM.ParseRange("abc", 2000))`), "nil");
});

test("encoder prints prices above 2^31 copper as plain integers", () => {
  const encoded = runLua(`
    local agg = WFM.NewAggregator()
    agg:Add("19019", "i", 3000000000, 1)
    return agg:Encode()
  `);
  assert.equal(encoded, "19019|i|3000000000:1:1");
});

// ---- Settings.lua: pure defaults, retention and chat rules

/** Runs a Lua chunk after loading Encode.lua, Settings.lua, Cheapest.lua, Sales.lua and Inventory.lua; the chunk returns a string. */
function runSettings(chunk: string): string {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const source = readFileSync(ENCODE_LUA, "utf8") + "\n" + readFileSync(SETTINGS_LUA, "utf8") + "\n" + readFileSync(CHEAPEST_LUA, "utf8") + "\n" + readFileSync(SALES_LUA, "utf8") + "\n" + readFileSync(INVENTORY_LUA, "utf8") + "\n" + chunk;
  const status = lauxlib.luaL_dostring(L, to_luastring(source));
  if (status !== lua.LUA_OK) throw new Error(to_jsstring(lua.lua_tostring(L, -1)));
  return to_jsstring(lua.lua_tostring(L, -1));
}

const SHOW = `local function show(s) return string.format("%s|%s|%s|%.0f|%s|%s|%s|%.0f|%s|%s", tostring(s.autoScan), tostring(s.passive), s.chat, s.keep, tostring(s.recordSearches), tostring(s.cheapOnOpen), tostring(s.showMinimap), s.minimapAngle, tostring(s.windowPos), tostring(s.windowOpen)) end `;

test("NormalizeSettings fills in the defaults", () => {
  const defaults = "nil|true|results|3|true|false|true|200|nil|false";
  assert.equal(runSettings(SHOW + `return show(WFM.DefaultSettings())`), defaults);
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings({}))`), defaults);
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings(nil))`), defaults);
});

test("NormalizeSettings clamps keep to 1-5 and rejects an unknown chat value", () => {
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings({ keep = 9, chat = "loud" }))`), "nil|true|results|5|true|false|true|200|nil|false");
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings({ keep = 0 }))`), "nil|true|results|1|true|false|true|200|nil|false");
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings({ keep = 2.7 }))`), "nil|true|results|2|true|false|true|200|nil|false");
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings({ keep = "x", autoScan = "yes" }))`), "nil|true|results|3|true|false|true|200|nil|false");
});

test("NormalizeSettings keeps valid values and fixes the table in place", () => {
  assert.equal(
    runSettings(SHOW + `return show(WFM.NormalizeSettings({ autoScan = false, passive = false, chat = "none", keep = 4 }))`),
    "nil|false|none|4|true|false|true|200|nil|false",
  );
  assert.equal(runSettings(`local t = {} local r = WFM.NormalizeSettings(t) return tostring(r == t) .. t.chat`), "trueresults");
});

test("NormalizeSettings clamps the minimap angle and drops a broken window position", () => {
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings({ minimapAngle = 900, windowPos = { point = "x" } }))`), "nil|true|results|3|true|false|true|360|nil|false");
  assert.equal(runSettings(SHOW + `return show(WFM.NormalizeSettings({ minimapAngle = -5 }))`), "nil|true|results|3|true|false|true|0|nil|false");
  assert.equal(runSettings(`return WFM.NormalizeSettings({ windowPos = { point = "TOPLEFT", x = 3, y = -4 } }).windowPos.point`), "TOPLEFT");
});

test("RawKey and IsBlankQuery", () => {
  assert.equal(runSettings(`return WFM.RawKey({ itemID = 2772, itemLevel = 15, itemSuffix = 0 })`), "2772:15:0:0");
  assert.equal(runSettings(`return tostring(WFM.RawKey({}))`), "nil");
  assert.equal(runSettings(`return tostring(WFM.IsBlankQuery({ searchString = "", sorts = { {} }, filters = {}, itemClassFilters = {} }))`), "true");
  assert.equal(runSettings(`return tostring(WFM.IsBlankQuery({ searchString = "ore" }))`), "false");
  assert.equal(runSettings(`return tostring(WFM.IsBlankQuery({ searchString = "", filters = { 1 } }))`), "false");
});

test("a capture keeps the newest row per key and encodes offsets from startedAt", () => {
  const out = runSettings(`
    local c = WFM.NewCapture(1000)
    c:Add("2772:15:0:0", 500, 40, 1010)
    c:Add("2772:15:0:0", 450, 38, 1030)
    c:Add("2589:5:0:0", 0, 9, 1031) -- ignored: no price
    c:MarkFull(1020, "other", true)
    local r = c:Record({ region = "us", character = "Not", ahFaction = "Horde" })
    return r.coverage .. "|" .. r.items .. "|" .. r.fullSource .. "|" .. r.data`);
  assert.equal(out, "full|1|other|2772:15:0:0|450|38|30");
});

test("a capture marked full by an unseen query stays partial but keeps fullAt", () => {
  const out = runSettings(`
    local c = WFM.NewCapture(1000) c:Add("2772:15:0:0", 500, 40, 1001) c:MarkFull(1002, "other", false)
    local r = c:Record({}) return r.coverage .. "|" .. string.format("%.0f", r.fullAt) .. "|" .. tostring(r.fullBlank)`);
  assert.equal(out, "partial|1002|false");
});

test("an older row never replaces a newer one, and an empty capture has no record", () => {
  assert.equal(runSettings(`local c = WFM.NewCapture(1000) c:Add("1:0:0:0", 5, 1, 1020) c:Add("1:0:0:0", 9, 2, 1010) return c:Record({}).data`), "1:0:0:0|5|1|20");
  assert.equal(runSettings(`return tostring(WFM.NewCapture(1):Record({}))`), "nil");
});

test("a later search does not downgrade a full blank read", () => {
  const out = runSettings(`
    local c = WFM.NewCapture(1000) c:Add("1:0:0:0", 5, 1, 1001) c:MarkFull(1002, "self", true) c:MarkFull(1003, "other", false)
    local r = c:Record({}) return r.coverage .. "|" .. r.fullSource`);
  assert.equal(out, "full|self");
});

/** Runs ScanStep events on one new scan state; returns the actions, then the status and the page count. */
function scanSteps(chunk: string): string {
  return runSettings(`
    local s = WFM.NewScanState() local out = {}
    local function step(e, now) out[#out + 1] = WFM.ScanStep(s, e, now) end
    ${chunk}
    return table.concat(out, ",") .. "|" .. s.status .. "|" .. string.format("%.0f", s.pages)`);
}

test("ScanStep sends the blank query, then asks for more after each page until the results are full", () => {
  assert.equal(scanSteps(`step("start", 0)`), "send-first|waiting|0");
  assert.equal(scanSteps(`step("start", 0) step({ name = "answer", full = false }, 2)`), "send-first,send-more|waiting|1");
  assert.equal(
    scanSteps(`step("start", 0) step({ name = "answer", full = false }, 2) step({ name = "answer", full = true }, 3)`),
    "send-first,send-more,finish|done|2",
  );
  // A finished scan ignores late answers; a new start begins again from page 0.
  assert.equal(
    scanSteps(`step("start", 0) step({ name = "answer", full = true }, 1) step({ name = "answer", full = false }, 2) step("start", 5)`),
    "send-first,finish,none,send-first|waiting|0",
  );
});

test("ScanStep steps aside for any other search, and only while it waits", () => {
  assert.equal(scanSteps(`step("start", 0) step("other-query", 1)`), "send-first,stop-search|stopped|0");
  assert.equal(scanSteps(`step("other-query", 1)`), "none|idle|0");
  assert.equal(scanSteps(`step("start", 0) step({ name = "answer", full = true }, 1) step("other-query", 2)`), "send-first,finish,none|done|1");
  assert.equal(scanSteps(`step("start", 0) step("other-query", 1) step({ name = "answer", full = false }, 2)`), "send-first,stop-search,none|stopped|0");
});

test("ScanStep stops 30 s after the last send without an answer", () => {
  assert.equal(scanSteps(`step("start", 0) step("tick", 29)`), "send-first,none|waiting|0");
  assert.equal(scanSteps(`step("start", 0) step("tick", 30)`), "send-first,stop-timeout|stopped|0");
  // The clock restarts with each send.
  assert.equal(
    scanSteps(`step("start", 0) step({ name = "answer", full = false }, 20) step("tick", 49) step("tick", 50)`),
    "send-first,send-more,none,stop-timeout|stopped|1",
  );
  assert.equal(scanSteps(`step("tick", 100)`), "none|idle|0");
});

test("UpgradeDB keeps a version-1 table's unsent scans and settings", () => {
  const out = runSettings(`
    local t = WFM.UpgradeDB({ version = 1, scans = { { id = "a" } }, settings = { chat = "all", autoScan = false }, lastCopy = 5 })
    return string.format("%.0f|%s|%s|%.0f|%s|%s|%.0f", t.version, t.scans[1].id, t.settings.chat, #t.cheapest, tostring(t.settings.autoScan), tostring(t.settings.recordSearches), t.lastCopy)`);
  assert.equal(out, "2|a|all|0|nil|true|5");
});

test("UpgradeDB starts empty from nothing or garbage", () => {
  const f = (arg: string) => runSettings(`local t = WFM.UpgradeDB(${arg}) return string.format("%.0f|%.0f|%.0f|%s", t.version, #t.scans, #t.cheapest, t.settings.chat)`);
  assert.equal(f("nil"), "2|0|0|results");
  assert.equal(f(`"junk"`), "2|0|0|results");
});

test("TrimCaptures keeps the newest captures", () => {
  assert.equal(runSettings(`local l = { {id="1"}, {id="2"}, {id="3"}, {id="4"} } WFM.TrimCaptures(l, 3) return l[1].id .. l[3].id .. #l`), "243");
});

test("TrimScans keeps one unfinished scan and counts only finished scans against the limit", () => {
  const run = (list: string, keep: number) =>
    runSettings(`
      local scans = {}
      for id, fin in string.gmatch("${list}", "(%a+)(.)") do scans[#scans + 1] = { id = id, finished = fin == "+" } end
      WFM.TrimScans(scans, ${keep})
      local out = {}
      for i, s in ipairs(scans) do out[i] = s.id end
      return table.concat(out, ",")`);
  // a+ b+ c+ d+: oldest finished go first
  assert.equal(run("a+b+c+d+", 3), "b,c,d");
  // an unfinished scan does not evict a finished one
  assert.equal(run("a+b+c+d-", 3), "a,b,c,d");
  // only the newest unfinished scan stays
  assert.equal(run("a-b+c-d+", 3), "b,c,d");
  assert.equal(run("a-b-c-", 3), "c");
  assert.equal(run("a+b+c+d+e-", 2), "c,d,e");
});

test("ChatAllows follows the chat setting; replies to slash commands always print", () => {
  const f = (chat: string, kind: string) => runSettings(`return tostring(WFM.ChatAllows("${chat}", "${kind}"))`);
  assert.equal(f("all", "progress"), "true");
  assert.equal(f("all", "result"), "true");
  assert.equal(f("results", "progress"), "false");
  assert.equal(f("results", "result"), "true");
  assert.equal(f("none", "result"), "false");
  assert.equal(f("none", "progress"), "false");
  assert.equal(f("none", "reply"), "true");
  assert.equal(f("all", "reply"), "true");
});

test("every addon Lua file listed in the .toc compiles", () => {
  const dir = fileURLToPath(new URL("../../addon/WoWForeverMCP/", import.meta.url));
  const files = readFileSync(dir + "WoWForeverMCP.toc", "utf8")
    .split(/\r?\n/)
    .filter((line) => /\.lua$/.test(line.trim()))
    .map((line) => line.trim());
  assert.deepEqual(files, ["Encode.lua", "Settings.lua", "Cheapest.lua", "Sales.lua", "Inventory.lua", "Core.lua", "Spike.lua", "InventoryRecord.lua", "Window.lua", "Minimap.lua", "Options.lua"]);
  for (const file of files) {
    const L = lauxlib.luaL_newstate();
    const status = lauxlib.luaL_loadstring(L, to_luastring(readFileSync(dir + file, "utf8")));
    assert.equal(status, lua.LUA_OK, `${file}: ${status === lua.LUA_OK ? "" : to_jsstring(lua.lua_tostring(L, -1))}`);
  }
});

test("PanelStatus gives the compact status lines", () => {
  const f = (chunk: string) => runSettings(`local l = ${chunk} return table.concat(l, string.char(10))`);
  assert.equal(
    f(`WFM.PanelStatus({ last = { ahFaction = "Horde", auctions = 190944, startedAt = 820 }, now = 1000, unsent = 1, cooldownLeft = 601 })`),
    "Last scan: Horde AH \u00b7 190,944 auctions \u00b7 3 min ago\nCheapest prices: none yet\nUnsent scans: 1   (/wf send or the button below)\nNext full scan allowed in: 11 min",
  );
  assert.equal(
    f(`WFM.PanelStatus({ now = 1000, unsent = 0, cooldownLeft = 0, reading = { next = 500, total = 1200 } })`),
    "Last scan: none yet\nCheapest prices: none yet\nUnsent scans: 0   (/wf send or the button below)\nNext full scan allowed in: now\nReading now: 500/1,200",
  );
  assert.equal(runSettings(`return WFM.AgeText(45)`), "45 s ago");
  assert.equal(runSettings(`return WFM.Thousands(1234567) .. WFM.Thousands(12)`), "1,234,56712");
});

test("LoadWait keeps waiting while item info arrives, and stops when it stalls or runs too long", () => {
  const w = (unloaded: number, progressAt: number, now: number) =>
    runSettings(`return WFM.LoadWait({ unloaded = ${unloaded}, startedAt = 0, progressAt = ${progressAt} }, ${now})`);
  assert.equal(w(0, 0, 5), "done");
  assert.equal(w(33667, 10, 25), "wait"); // 15 s since the last item loaded
  assert.equal(w(33667, 10, 30), "stalled"); // 20 s without progress
  assert.equal(w(100, 170, 175), "wait");
  assert.equal(w(100, 179, 180), "stalled"); // 3 min in all
});

test("PanelStatus says when the read is waiting for item info", () => {
  assert.equal(
    runSettings(`local l = WFM.PanelStatus({ now = 1000, unsent = 0, cooldownLeft = 0, reading = { next = 221385, total = 221385, waiting = 33667 } }) return l[5]`),
    "Reading now: 221,385/221,385 · loading item info, 33,667 left",
  );
});

test("parseSavedVariables reads cheapest captures", () => {
  const text = `WOWFOREVERMCP_DB = {
	["version"] = 2,
	["scans"] = {
		{ ["id"] = "s1", ["startedAt"] = 1, ["endedAt"] = 2, ["finished"] = true, ["data"] = "" },
	},
	["cheapest"] = {
		{
			["id"] = "c1000-Not",
			["startedAt"] = 1000,
			["endedAt"] = 1030,
			["coverage"] = "full",
			["fullAt"] = 1020,
			["fullSource"] = "other",
			["fullBlank"] = true,
			["items"] = 1,
			["data"] = "2772:15:0:0|450|38|30",
		},
	},
}
`;
  const parsed = parseSavedVariables(text);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.scans.length, 1);
  assert.equal(parsed.cheapest.length, 1);
  assert.equal(parsed.cheapest[0].coverage, "full");
  assert.equal(parseSavedVariables(FIXTURE).cheapest.length, 0);
});

test("decodeCaptureData decodes rows", () => {
  assert.deepEqual(decodeCaptureData("2772:15:0:0|450|38|30;15000:30:1203:0|99000|1|2", 1000), [
    { rawKey: "2772:15:0:0", itemId: 2772, itemLevel: 15, suffix: 0, petSpecies: 0, minPrice: 450, totalQty: 38, seenAt: 1030 },
    { rawKey: "15000:30:1203:0", itemId: 15000, itemLevel: 30, suffix: 1203, petSpecies: 0, minPrice: 99000, totalQty: 1, seenAt: 1002 },
  ]);
  assert.deepEqual(decodeCaptureData("", 1000), []);
});

test("Lua capture encoder round-trips through decodeCaptureData", () => {
  const data = runSettings(`
    local c = WFM.NewCapture(1000)
    c:Add("2772:15:0:0", 450, 38, 1030)
    c:Add("15000:30:1203:0", 99000, 1, 1002)
    return c:Record({}).data`);
  assert.deepEqual(decodeCaptureData(data, 1000).map((r) => [r.rawKey, r.minPrice, r.totalQty, r.seenAt]), [
    ["15000:30:1203:0", 99000, 1, 1002],
    ["2772:15:0:0", 450, 38, 1030],
  ]);
});

test("WindowLines gives the WF window's status lines", () => {
  const f = (info: string) => runSettings(`local l = WFM.WindowLines(${info}) return table.concat(l, string.char(10))`);
  const base = `now = 10000, unsent = 2, cooldownLeft = 0, ahFaction = "Horde"`;
  assert.equal(
    f(`{ ${base}, lastFullAt = 10000 - 3 * 3600, capture = { endedAt = 10000 - 120, items = 19741, coverage = "full", fullSource = "other" } }`),
    "Horde AH\nCheapest prices: 2 min ago \u00b7 19,741 items (another addon)\nFull scan: 3 h ago \u00b7 next allowed now\nUnsent: 2",
  );
  assert.equal(
    f(`{ ${base}, cooldownLeft = 601, lastFullAt = 10000 - 600, capture = { endedAt = 9955, items = 5, coverage = "partial", fullSource = "self" } }`),
    "Horde AH\nCheapest prices: 45 s ago \u00b7 5 items (searches) (partial)\nFull scan: 10 min ago \u00b7 next allowed in 11 min\nUnsent: 2",
  );
  // a search that reached its last page is recorded with a source but no blank full read: still searches
  assert.equal(
    runSettings(`return WFM.WindowLines({ ${base}, capture = { endedAt = 9955, items = 5, coverage = "partial", fullSource = "other" } })[2]`),
    "Cheapest prices: 45 s ago \u00b7 5 items (searches) (partial)",
  );
  assert.equal(
    runSettings(`return WFM.WindowLines({ ${base}, capture = { endedAt = 9955, items = 5, coverage = "full", fullSource = "self" } })[2]`),
    "Cheapest prices: 45 s ago \u00b7 5 items (your scan)",
  );
  assert.equal(
    f(`{ ${base}, capture = { endedAt = 9000, items = 300, coverage = "partial" } }`),
    "Horde AH\nCheapest prices: 16 min ago \u00b7 300 items (searches) (partial)\nFull scan: none yet \u00b7 next allowed now\nUnsent: 2",
  );
  assert.equal(
    f(`{ ${base} }`),
    "Horde AH\nCheapest prices: none yet\nFull scan: none yet \u00b7 next allowed now\nUnsent: 2",
  );
  // an open capture counts as now
  assert.equal(
    runSettings(`return WFM.WindowLines({ ${base}, capture = { open = true, items = 1200, coverage = "partial" } })[2]`),
    "Cheapest prices: now \u00b7 1,200 items (searches) (partial)",
  );
  // under 120 minutes keeps the minutes form, from 120 on whole hours
  assert.equal(runSettings(`return WFM.WindowLines({ ${base}, lastFullAt = 10000 - 7199 })[3]`), "Full scan: 119 min ago \u00b7 next allowed now");
  assert.equal(runSettings(`return WFM.WindowLines({ ${base}, lastFullAt = 10000 - 7200 })[3]`), "Full scan: 2 h ago \u00b7 next allowed now");
});

test("ContainerIDs reads the game's globals with classic defaults", () => {
  const f = (g: string) => runSettings(`local c = WFM.ContainerIDs(${g}) return table.concat(c.bags, ",") .. "|" .. table.concat(c.bank, ",")`);
  assert.equal(f("{}"), "0,1,2,3,4|-1,5,6,7,8,9,10");
  assert.equal(
    f("{ NUM_REAGENTBAG_SLOTS = 1, NUM_BANKBAGSLOTS = 7, REAGENTBANK_CONTAINER = -3 }"),
    "0,1,2,3,4,5|-1,6,7,8,9,10,11,12,-3",
  );
});

const CHEST = `"|cff1eff00|Hitem:9000::::::::20::::2:12742:12701:::|h[x]|h|r"`;

test("InventoryData sums stacks per version key, sorted", () => {
  assert.equal(
    runSettings(`return WFM.InventoryData({ { itemID = 9000, count = 1, link = ${CHEST} }, { itemID = 2840, count = 20 }, { itemID = 2840, count = 5 } }, 16)`),
    "2840|25;9000:12701.12742|1",
  );
});

test("a read of 0 slots saves nothing; empty bags with slots save an empty snapshot", () => {
  assert.equal(runSettings(`return tostring(WFM.InventoryData({}, 0))`), "nil");
  assert.equal(runSettings(`return WFM.InventoryData({}, 16)`), "");
});

test("InventoryData skips slots with no item or no count", () => {
  assert.equal(runSettings(`return WFM.InventoryData({ { count = 3 }, { itemID = 2840, count = 0 }, { itemID = 2840, count = 2 } }, 4)`), "2840|2");
});

test("PutInventory replaces one character's location and says when it changed", () => {
  const out = runSettings(`
    local l = {}
    local function put(c, loc, at, data) return tostring(WFM.PutInventory(l, { character = c, location = loc, at = at, data = data })) end
    local r = { put("Hero", "bags", 1, "a|1") }
    r[#r + 1] = put("Hero", "bags", 2, "a|1")
    r[#r + 1] = l[1].at
    r[#r + 1] = put("Hero", "bags", 3, "a|2")
    r[#r + 1] = #l
    r[#r + 1] = put("Hero", "bank", 3, "a|2")
    r[#r + 1] = #l
    r[#r + 1] = put("Other", "bags", 3, "a|2")
    r[#r + 1] = #l
    return table.concat(r, ",")`);
  assert.equal(out, "true,false,2,true,1,true,2,true,3");
});

test("WindowLines adds the inventory line only when given", () => {
  const f = (extra: string) =>
    runSettings(`local l = WFM.WindowLines({ now = 10000, unsent = 0, ahFaction = "Horde", ${extra} }) return table.concat(l, string.char(10))`);
  assert.equal(
    f(`inventory = { bagsAt = 10000 - 120 }`),
    "Horde AH\nCheapest prices: none yet\nFull scan: none yet \u00b7 next allowed now\nUnsent: 0\nInventory: bags 2 min ago \u00b7 bank not seen yet",
  );
  assert.equal(
    f(`salesNew = 3, inventory = { bagsAt = 10000 - 120, bankAt = 10000 - 7200 }`),
    "Horde AH\nCheapest prices: none yet\nFull scan: none yet \u00b7 next allowed now\nUnsent: 0\nSales record: 3 new since last send\nInventory: bags 2 min ago \u00b7 bank 2 h ago",
  );
  assert.equal(runSettings(`return #WFM.WindowLines({ now = 1, unsent = 0 })`), "4");
});

test("UpgradeDB adds the inventory table and keeps the rest", () => {
  assert.equal(
    runSettings(`local t = WFM.UpgradeDB({ version = 2, inventory = { { character = "A" } }, owned = { 1 } }) return #t.inventory .. "|" .. #t.owned`),
    "1|1",
  );
  assert.equal(runSettings(`return #WFM.UpgradeDB({ version = 2 }).inventory`), "0");
});

test("NormalizeSettings defaults recordInventory to true and keeps an explicit false", () => {
  assert.equal(runSettings(`return tostring(WFM.DefaultSettings().recordInventory) .. tostring(WFM.NormalizeSettings({}).recordInventory)`), "truetrue");
  assert.equal(runSettings(`return tostring(WFM.NormalizeSettings({ recordInventory = false }).recordInventory)`), "false");
  assert.equal(runSettings(`return tostring(WFM.NormalizeSettings({ recordInventory = "no" }).recordInventory)`), "true");
});

test("WindowLines adds the running scan's line", () => {
  const f = (extra: string) =>
    runSettings(`local l = WFM.WindowLines({ now = 1, unsent = 0, ahFaction = "Alliance", ${extra} }) return #l .. "|" .. l[5]`);
  assert.equal(f(`cheapScan = { pages = 14, items = 9800 }`), "5|Cheapest scan: page 14 \u00b7 9,800 items");
  assert.equal(f(`fullReading = { next = 500, total = 1200 }`), "5|Reading now: 500/1,200");
  assert.equal(
    f(`fullReading = { next = 221385, total = 221385, waiting = 33667 }`),
    "5|Reading now: 221,385/221,385 \u00b7 loading item info, 33,667 left",
  );
  assert.equal(runSettings(`return #WFM.WindowLines({ now = 1, unsent = 0 })`), "4");
});

test("PanelStatus shows the cheapest prices line in the window's wording", () => {
  const base = `now = 1000, unsent = 0, cooldownLeft = 0`;
  const cap = `capture = { endedAt = 880, items = 1200, coverage = "partial", fullSource = "self" }`;
  assert.equal(
    runSettings(`return WFM.PanelStatus({ ${base}, ${cap} })[2]`),
    "Cheapest prices: 2 min ago · 1,200 items (searches) (partial)",
  );
  assert.equal(
    runSettings(`return WFM.PanelStatus({ ${base}, capture = { open = true, items = 5 } })[2]`),
    "Cheapest prices: now · 5 items (searches)",
  );
  assert.equal(
    runSettings(`return tostring(WFM.PanelStatus({ ${base}, ${cap} })[2] == WFM.WindowLines({ ${base}, ${cap} })[2])`),
    "true",
  );
});

test("MinimapPosition puts the button on a circle, rounded to whole pixels", () => {
  const f = (angle: number, radius: number) =>
    runSettings(`local x, y = WFM.MinimapPosition(${angle}, ${radius}) return string.format("%.0f,%.0f", x, y)`);
  assert.equal(f(0, 80), "80,0");
  assert.equal(f(90, 80), "0,80");
  assert.equal(f(180, 80), "-80,0");
  assert.equal(f(270, 80), "0,-80");
  assert.equal(f(45, 80), "57,57");
  assert.equal(f(360, 80), "80,0");
});

test("MinimapAngle turns a cursor offset into an angle in 0-360", () => {
  const f = (dx: number, dy: number) => runSettings(`return string.format("%.0f", WFM.MinimapAngle(${dx}, ${dy}))`);
  assert.equal(f(10, 0), "0");
  assert.equal(f(0, 10), "90");
  assert.equal(f(-10, 0), "180");
  assert.equal(f(0, -10), "270");
});

test("SendGuard decides what the minimap button's send does", () => {
  const f = (unsent: number, reading: boolean, warned: boolean) =>
    runSettings(`return WFM.SendGuard({ unsent = ${unsent}, reading = ${reading}, warned = ${warned} })`);
  assert.equal(f(0, false, false), "nothing");
  assert.equal(f(0, true, false), "warn");
  assert.equal(f(3, true, false), "warn");
  assert.equal(f(0, true, true), "send");
  assert.equal(f(3, true, true), "send");
  assert.equal(f(2, false, false), "send");
  assert.equal(f(2, false, true), "send");
});

test("WindowAge words long ages in hours", () => {
  assert.equal(runSettings(`return WFM.WindowAge(7200)`), "2 h ago");
  assert.equal(runSettings(`return WFM.WindowAge(300)`), "5 min ago");
});

// ---- Sales.lua: mail kinds, nearest-time dedupe, retention

const FORMATS = `{ sold = "Auction successful: %s", won = "Auction won: %s", expired = "Auction expired: %s", removed = "Auction cancelled: %s" }`;

test("MailKind reads the game's subject formats", () => {
  const f = (subject: string) =>
    runSettings(`local k, n = WFM.MailKind(${JSON.stringify(subject)}, WFM.SubjectPatterns(${FORMATS})) return tostring(k) .. "|" .. tostring(n)`);
  assert.equal(f("Auction won: Copper Ore"), "bought|Copper Ore");
  assert.equal(f("Auction successful: Copper Ore"), "sold|Copper Ore");
  assert.equal(f("Auction expired: Copper Ore"), "expired|Copper Ore");
  assert.equal(f("Auction cancelled: Copper Ore"), "cancelled|Copper Ore");
  assert.equal(f("Outbid on Copper Ore"), "nil|nil");
  assert.equal(f("Auction won: Sword (of) the-Bear 100% [x]+*?."), "bought|Sword (of) the-Bear 100% [x]+*?.");
  assert.equal(runSettings(`return #WFM.SubjectPatterns({ won = "Auction won: %s" })`), "1");
});

test("MailSentAt floors to the second", () => {
  assert.equal(runSettings(`return string.format("%.0f", WFM.MailSentAt(100000, 29.99))`), "99136");
});

const MAIL = (extra = "") => `{ kind = "sold", character = "Ann", item = "Copper Ore", count = 20, money = 500, ${extra} }`;

test("identical mails are one entry each, matched by nearest time across reads", () => {
  const out = runSettings(`
    local list, out = {}, {}
    local function mails(n, at)
      local r = {}
      for i = 1, n do local m = ${MAIL()} m.sentAt = at r[i] = m end
      return r
    end
    out[#out + 1] = WFM.MergeMailRead(list, mails(5, 1000), 5000)
    out[#out + 1] = WFM.MergeMailRead(list, mails(3, 1020), 5100)
    out[#out + 1] = WFM.MergeMailRead(list, mails(6, 1000), 5200)
    out[#out + 1] = #list
    local l2 = {}
    local a, b = ${MAIL()}, ${MAIL()}
    a.sentAt, b.sentAt = 1000, 1600
    out[#out + 1] = WFM.MergeMailRead(l2, { a, b }, 5000)
    local a2, b2 = ${MAIL()}, ${MAIL()}
    a2.sentAt, b2.sentAt = 1030, 1630
    out[#out + 1] = WFM.MergeMailRead(l2, { a2, b2 }, 5100)
    out[#out + 1] = #l2
    return table.concat(out, ",")`);
  assert.equal(out, "5,0,1,6,2,0,2");
});

test("a matched entry fills its empty invoice fields, an added one gets seenAt", () => {
  const out = runSettings(`
    local list = {}
    local m = ${MAIL("sentAt = 1000")}
    WFM.MergeMailRead(list, { m }, 7)
    local m2 = ${MAIL("sentAt = 1010, cut = 25, itemID = 2770")}
    WFM.MergeMailRead(list, { m2 }, 8)
    return string.format("%.0f|%.0f|%.0f|%.0f", #list, list[1].seenAt, list[1].cut, list[1].itemID)`);
  assert.equal(out, "1|7|25|2770");
});

test("two characters' equal mails stay apart", () => {
  const out = runSettings(`
    local list = {}
    local a, b = ${MAIL("sentAt = 1000")}, ${MAIL("sentAt = 1000")}
    b.character = "Bob"
    WFM.MergeMailRead(list, { a, b }, 5000)
    return #list .. "|" .. WFM.MailGroup(a) .. "|" .. WFM.MailGroup(b)`);
  assert.equal(out, "2|Ann|sold|Copper Ore|20|500|Bob|sold|Copper Ore|20|500");
});

test("AttachAuctionID picks the newest unattached post within 10 s", () => {
  const out = runSettings(`
    local posts = { { at = 100 }, { at = 105 } }
    local r1 = WFM.AttachAuctionID(posts, 77, 108)
    local r2 = WFM.AttachAuctionID(posts, 78, 109)
    local r3 = WFM.AttachAuctionID(posts, 79, 116)
    local r4 = WFM.AttachAuctionID(posts, 80, 130)
    return string.format("%s|%s|%s|%s|%.0f|%.0f", tostring(r1), tostring(r2), tostring(r3), tostring(r4), posts[2].auctionID, posts[1].auctionID)`);
  assert.equal(out, "true|true|false|false|77|78");
  assert.equal(runSettings(`local p = { { at = 100 } } return tostring(WFM.AttachAuctionID(p, 1, 110)) .. tostring(WFM.AttachAuctionID({ { at = 100 } }, 1, 111))`), "truefalse");
});

test("TrimSales keeps unsent records and drops sent ones by age, then caps", () => {
  const now = 10000000;
  const run = (setup: string) =>
    runSettings(`
      local t = { posts = { { at = ${now} - 3 * 86400 } }, mail = { { seenAt = ${now} - 40 * 86400, sentAt = ${now} - 40 * 86400 } } }
      ${setup}
      WFM.TrimSales(t, ${now})
      return #t.posts .. "|" .. #t.mail`);
  assert.equal(run(""), "1|1");
  assert.equal(run(`t.salesSentAt = ${now}`), "0|0");
  assert.equal(
    runSettings(`
      local t = { posts = {}, mail = {}, salesSentAt = 0 }
      for i = 1, 501 do t.posts[i] = { at = ${now} - 600 + i } end
      for i = 1, 1001 do t.mail[i] = { seenAt = ${now}, sentAt = ${now} - i } end
      WFM.TrimSales(t, ${now})
      return string.format("%.0f|%.0f|%.0f|%.0f", #t.posts, t.posts[1].at - ${now}, #t.mail, t.mail[1].sentAt - ${now})`),
    "500|-598|1000|-2",
  );
});

test("SalesNewCount counts records since the last send", () => {
  assert.equal(
    runSettings(`return string.format("%.0f|%.0f", WFM.SalesNewCount({ salesSentAt = 10, posts = { { at = 10 }, { at = 11 } }, mail = { { seenAt = 12 }, { seenAt = 5 } } }), WFM.SalesNewCount({ posts = { { at = 1 } } }))`),
    "2|1",
  );
});

test("UpgradeDB keeps a v2 table's captures and adds the sales tables", () => {
  const out = runSettings(`
    local t = WFM.UpgradeDB({ version = 2, scans = {}, cheapest = { { id = "c" } }, settings = {}, lastCopy = 5 })
    return string.format("%s|%s|%s|%s|%s|%s|%.0f", t.cheapest[1].id, type(t.posts), type(t.mail), type(t.owned), type(t.characters), tostring(t.settings.recordSales), t.lastCopy)`);
  assert.equal(out, "c|table|table|table|table|true|5");
  assert.equal(
    runSettings(`local t = WFM.UpgradeDB({ version = 2, suffixes = { ["12718"] = { name = "of the Defender" } } }) return t.suffixes["12718"].name .. "|" .. type(WFM.UpgradeDB({}).suffixes)`),
    "of the Defender|table",
  );
  assert.equal(runSettings(`return tostring(WFM.NormalizeSettings({ recordSales = "x" }).recordSales) .. tostring(WFM.NormalizeSettings({ recordSales = false }).recordSales)`), "truefalse");
});

test("WindowLines adds the sales line only when given", () => {
  assert.equal(
    runSettings(`return WFM.WindowLines({ now = 1, unsent = 2, ahFaction = "Horde", salesNew = 4 })[5]`),
    "Sales record: 4 new since last send",
  );
  assert.equal(runSettings(`return #WFM.WindowLines({ now = 1, unsent = 2, salesNew = 0 })`), "5");
  assert.equal(runSettings(`return #WFM.WindowLines({ now = 1, unsent = 2 })`), "4");
});

// ---- Sales record (save format 2, additive keys)

const SALES_FIXTURE = String.raw`WOWFOREVERMCP_DB = {
	["version"] = 2,
	["scans"] = {},
	["cheapest"] = {},
	["posts"] = {
		{
			["id"] = "1763200000-Zuggy-4242", ["at"] = 1763200000, ["character"] = "Zuggy", ["itemID"] = 2840,
			["rawKey"] = "2840:0:0:0", ["link"] = "|cff1eff00|Hitem:2840::::::::|h[Copper Bar]|h|r", ["name"] = "Copper Bar",
			["qty"] = 20, ["unitPrice"] = 50, ["duration"] = 2, ["deposit"] = 12, ["auctionID"] = 99,
			["commodity"] = true, ["ahFaction"] = "Horde", ["region"] = "us", ["ruleset"] = "Classic Anniversary",
		},
		"junk",
	},
	["mail"] = {
		{
			["kind"] = "sold", ["character"] = "Zuggy", ["item"] = "Copper Bar", ["count"] = 20, ["money"] = 950,
			["sentAt"] = 1763201000, ["seenAt"] = 1763201100, ["invoice"] = true, ["bid"] = 0, ["buyout"] = 1000, ["cut"] = 50,
			["other"] = "Bob", ["faction"] = "Horde",
		},
		{
			["kind"] = "expired", ["character"] = "Zuggy", ["item"] = "Linen Cloth", ["count"] = 5, ["money"] = 0,
			["sentAt"] = 1763202000, ["seenAt"] = 1763202100,
		},
		42,
	},
	["owned"] = {
		{
			["character"] = "Zuggy", ["at"] = 1763203000, ["ahFaction"] = "Horde", ["region"] = "us", ["ruleset"] = "Classic Anniversary",
			["items"] = {
				{ ["id"] = 7, ["itemID"] = 2840, ["rawKey"] = "2840:0:0:0", ["qty"] = 20, ["buyout"] = 1000, ["timeLeftS"] = 3600, ["status"] = 0 },
			},
		},
		{ ["character"] = "NoItems", ["at"] = 1 },
	},
	["characters"] = {
		{ ["name"] = "Zuggy", ["surname"] = "Smith", ["faction"] = "Horde", ["at"] = 1763204000 },
	},
	["spike"] = { "whatever" },
}
`;

test("a v2 file with posts, mail, owned and characters parses them", () => {
  const r = parseSavedVariables(SALES_FIXTURE);
  assert.equal(r.version, 2);
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].qty, 20);
  assert.equal(r.posts[0].commodity, true);
  assert.equal(r.posts[0].auctionID, 99);
  assert.equal(r.posts[0].name, "Copper Bar");
  assert.equal(r.mail.length, 2);
  assert.equal(r.mail[0].kind, "sold");
  assert.equal(r.mail[0].invoice, true);
  assert.equal(r.mail[0].money, 950);
  assert.equal(r.mail[1].kind, "expired");
  assert.equal(r.mail[1].invoice, undefined);
  assert.equal(r.owned.length, 2);
  assert.equal(r.owned[0].items.length, 1);
  assert.equal(r.owned[0].items[0].timeLeftS, 3600);
  assert.deepEqual(r.owned[1].items, []);
  assert.equal(r.characters[0].surname, "Smith");
});

test("a v2 file without them gives empty lists and the same scans and captures", () => {
  const old = parseSavedVariables(FIXTURE);
  assert.deepEqual([old.posts, old.mail, old.owned, old.characters], [[], [], [], []]);
  assert.equal(old.scans.length, 2);
  const v2 = parseSavedVariables(`WOWFOREVERMCP_DB = { ["version"] = 2, ["scans"] = {}, ["cheapest"] = {} }`);
  assert.deepEqual([v2.posts, v2.mail, v2.owned, v2.characters], [[], [], [], []]);
});

test("extra keys don't change what an older reader sees", () => {
  const base = parseSavedVariables(FIXTURE);
  const extra = parseSavedVariables(FIXTURE.replace(`["version"] = 1,`, `["version"] = 2, ["posts"] = { { ["id"] = "x" } }, ["mail"] = { { ["kind"] = "sold" } }, ["spike"] = { "e" },`));
  assert.deepEqual(extra.scans, base.scans);
  assert.deepEqual(extra.cheapest, base.cheapest);
  assert.equal(extra.posts.length, 1);
});

test("a Lua sales record round-trips", () => {
  const lua = runSettings(`
    local function ser(v)
      if type(v) == "table" then
        local parts = {}
        for k, x in pairs(v) do parts[#parts + 1] = "[" .. ser(k) .. "]=" .. ser(x) end
        return "{" .. table.concat(parts, ",") .. "}"
      elseif type(v) == "string" then return string.format("%q", v)
      else return tostring(v) end
    end
    local db = WFM.UpgradeDB({ version = 1, scans = {}, cheapest = {} })
    db.posts[1] = { id = "100-Zug-1", at = 100, character = "Zug", itemID = 2840, rawKey = "2840:0:0:0", link = "[Copper Bar]", name = "Copper Bar",
      qty = 5, unitPrice = 30, duration = 2, commodity = true, ahFaction = "Horde", region = "us", ruleset = "R" }
    local read = {
      { kind = "sold", character = "Zug", item = "Copper Bar", count = 5, money = 140, sentAt = 150, invoice = true, buyout = 150, cut = 10 },
      { kind = "bought", character = "Zug", item = "Tin Bar", count = 1, money = 20, sentAt = 160, itemID = 3576, link = "[Tin Bar]" },
    }
    WFM.MergeMailRead(db.mail, read, 200)
    WFM.TrimSales(db, 300)
    db.owned[1] = { character = "Zug", at = 250, ahFaction = "Horde", region = "us", ruleset = "R",
      items = { { id = 1, itemID = 2840, rawKey = "2840:0:0:0", qty = 5, buyout = 150, status = 0 } } }
    db.characters[1] = { name = "Zug", surname = "Gee", faction = "Horde", at = 1 }
    return "WOWFOREVERMCP_DB = " .. ser(db) .. string.char(10)
  `);
  const r = parseSavedVariables(lua);
  assert.equal(r.version, 2);
  assert.equal(r.posts[0].unitPrice, 30);
  assert.equal(r.posts[0].commodity, true);
  assert.equal(r.mail.length, 2);
  assert.equal(r.mail[0].kind, "sold");
  assert.equal(r.mail[0].seenAt, 200);
  assert.equal(r.mail[0].invoice, true);
  assert.equal(r.mail[1].itemID, 3576);
  assert.equal(r.owned[0].items[0].buyout, 150);
  assert.equal(r.characters[0].surname, "Gee");
});

// ---- Inventory (save format 2, additive key)

test("a v2 file with inventory parses it", () => {
  const r = parseSavedVariables(`WOWFOREVERMCP_DB = {
	["version"] = 2,
	["inventory"] = {
		{ ["character"] = "Zuggy", ["location"] = "bags", ["at"] = 1763205000, ["faction"] = "Horde", ["region"] = "us", ["ruleset"] = "Classic Anniversary", ["data"] = "2840|25;9000:12701.12742|1" },
		{ ["character"] = "Zuggy", ["location"] = "bank", ["at"] = 1763205100, ["faction"] = "Horde", ["region"] = "us", ["ruleset"] = "Classic Anniversary", ["data"] = "" },
		"junk",
	},
}
`);
  assert.equal(r.inventory.length, 2);
  assert.deepEqual(r.inventory[0], {
    character: "Zuggy", location: "bags", at: 1763205000, faction: "Horde", region: "us", ruleset: "Classic Anniversary", data: "2840|25;9000:12701.12742|1",
  });
  assert.equal(r.inventory[1].location, "bank");
  assert.equal(r.inventory[1].data, "");
});

test("a file without inventory gives an empty list", () => {
  assert.deepEqual(parseSavedVariables(SALES_FIXTURE).inventory, []);
  assert.deepEqual(parseSavedVariables(`WOWFOREVERMCP_DB = { ["version"] = 2, ["scans"] = {}, ["cheapest"] = {} }`).inventory, []);
});

test("decodeInventoryData decodes rows and drops broken ones", () => {
  assert.deepEqual(decodeInventoryData(""), []);
  assert.deepEqual(decodeInventoryData("2840|25;9000:12701.12742|1;x|3;2841|0"), [
    { itemKey: "2840", itemId: 2840, count: 25 },
    { itemKey: "9000:12701.12742", itemId: 9000, count: 1 },
  ]);
});

test("a Lua inventory snapshot round-trips", () => {
  const data = runSettings(`return WFM.InventoryData({ { itemID = 9000, count = 1, link = ${CHEST} }, { itemID = 2840, count = 20 }, { itemID = 2840, count = 5 } }, 16)`);
  const rows = decodeInventoryData(data);
  assert.deepEqual(rows.map((x) => [x.itemKey, x.count]), [["2840", 25], [variantKey({ id: 9000, bonus_lists: [12742, 12701] }), 1]]);
  assert.equal(rows[1].itemId, 9000);
});
