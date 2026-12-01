import { test } from "node:test";
import assert from "node:assert/strict";
import { autoHouses, clearHouseCache, houseArg, parseHouseIndex, resolveHouses } from "./houses.js";
import type { AuctionConfig } from "./config.js";

const NAMES: Record<string, number[]> = {
  "Alliance Auction House": [110, 111, 112, 119, 123],
  "Horde Auction House": [113, 114, 115, 120, 124],
  "Blackwater Auction House": [116, 117, 118, 121, 125],
};
const INDEX = {
  auctions: Object.entries(NAMES)
    .flatMap(([name, ids]) => ids.map((id) => ({ id, name, key: {} })))
    .sort((a, b) => b.id - a.id), // unsorted on purpose
};

test("parseHouseIndex groups the 15 houses into five sets", () => {
  const houses = parseHouseIndex(INDEX);
  assert.equal(houses.length, 15);
  const sets = new Map<number, number[]>();
  for (const h of houses) sets.set(h.set, [...(sets.get(h.set) ?? []), h.id].sort((a, b) => a - b));
  assert.deepEqual([...sets.values()].sort((a, b) => a[0] - b[0]), [
    [110, 113, 116],
    [111, 114, 117],
    [112, 115, 118],
    [119, 120, 121],
    [123, 124, 125],
  ]);
  assert.equal(houses.find((h) => h.id === 114)?.faction, "horde");
  assert.equal(houses.find((h) => h.id === 117)?.faction, "blackwater");
});

test("autoHouses picks the set with the most listings for the faction", () => {
  const houses = parseHouseIndex(INDEX);
  const counts = new Map([[113, 100208], [114, 98028], [110, 5], [111, 6]]);
  const r = autoHouses(houses, "horde", counts);
  assert.deepEqual(r.ids, [110, 113, 116]);
  assert.match(r.reason, /unconfirmed/i);
  assert.deepEqual(autoHouses(houses, "alliance", counts).ids, [111, 114, 117]);
});

test("autoHouses without a faction uses total listings", () => {
  const houses = parseHouseIndex(INDEX);
  const counts = new Map([[110, 1], [114, 50], [117, 60], [119, 80]]);
  const r = autoHouses(houses, undefined, counts);
  assert.deepEqual(r.ids, [111, 114, 117]);
  assert.match(r.reason, /total/i);
});

test("houseArg resolves ids, factions and the character default", () => {
  const resolved = { ids: [110, 113, 116], all: parseHouseIndex(INDEX) };
  assert.equal(houseArg(undefined, resolved, "alliance"), 110);
  assert.equal(houseArg("horde", resolved), 113);
  assert.equal(houseArg("Blackwater", resolved), 116);
  assert.equal(houseArg(111, resolved), 111);
  assert.equal(houseArg("113", resolved), 113);
  assert.throws(() => houseArg(undefined, resolved), /house/i);
  assert.throws(() => houseArg("elves", resolved), /house/i);
});

const ALL_IDS = Object.values(NAMES).flat();
/** Listing counts with every house seen (0 unless given), as after a complete first run. */
const full = (entries: [number, number][]) => new Map<number, number>([...ALL_IDS.map((id): [number, number] => [id, 0]), ...entries]);

const cfg = (houses: AuctionConfig["houses"]): AuctionConfig => ({
  dbPath: "x",
  houses,
  hourlyDays: 14,
  dailyDays: 0,
  pollMinutes: 15,
  collect: true,
  wowDir: "",
});
const fakeApi = {
  async get(path: string) {
    if (path.includes("/auctions/index")) return INDEX;
    return { faction: { type: "HORDE" } };
  },
} as any;
const fakeStore = (counts: Map<number, number>, last: Map<number, number> = new Map()) => {
  const meta = new Map<string, string>();
  const s = {
    stamp: 0,
    calls: 0,
    meta,
    houseListingCounts: () => (s.calls++, counts),
    lastSnapshot: (id: number) => last.get(id),
    getMeta: (k: string) => meta.get(k),
    setMeta: (k: string, v: string) => void meta.set(k, v),
    changeStamp: () => String(s.stamp),
  };
  return s;
};

/** A profile API whose faction (or failure) can be changed between calls. */
function factionApi(initial: string | Error) {
  const a = {
    faction: initial,
    profileCalls: 0,
    async get(path: string) {
      if (path.includes("/auctions/index")) return INDEX;
      a.profileCalls++;
      if (a.faction instanceof Error) throw a.faction;
      return { faction: { type: a.faction } };
    },
  };
  return a;
}

test("resolveHouses auto: the set is picked once and kept even when live counts change", async () => {
  clearHouseCache();
  const counts = full([[110, 169_606], [111, 175_671], [113, 10], [114, 10]]); // set 2 is busier for alliance
  const store = fakeStore(counts);
  const api = factionApi("ALLIANCE");
  const who = { name: "Keep", surname: "Set" };
  const first = await resolveHouses(api as any, store as any, cfg("auto"), who);
  assert.deepEqual(first.ids, [111, 114, 117]);
  assert.match(first.reason, /picked once .* kept until that faction changes/);
  assert.equal(store.meta.get("auto_set"), "2");
  assert.equal(store.meta.get("auto_faction"), "alliance");
  // Set 1 now looks busier (its counts are live, set 2's are frozen), but the choice stays.
  counts.set(110, 200_000);
  store.stamp++;
  clearHouseCache();
  assert.deepEqual((await resolveHouses(api as any, store as any, cfg("auto"), who)).ids, [111, 114, 117]);
});

test("resolveHouses auto: re-evaluates only when the default character's faction changes", async () => {
  clearHouseCache();
  const counts = full([[110, 100], [111, 5], [113, 1], [114, 900]]);
  const store = fakeStore(counts);
  store.meta.set("auto_set", "1");
  store.meta.set("auto_faction", "alliance");
  store.meta.set("auto_reason", "set 1 (stored)");
  // A character on the other faction (or no character any more) is a faction change.
  const horde = await resolveHouses(factionApi("HORDE") as any, store as any, cfg("auto"), { name: "Changed", surname: "Faction" });
  assert.deepEqual(horde.ids, [111, 114, 117]);
  assert.equal(store.meta.get("auto_faction"), "horde");
  clearHouseCache();
  const none = await resolveHouses(fakeApi, store as any, cfg("auto"), undefined);
  assert.equal(store.meta.get("auto_faction"), "none");
  assert.match(none.reason, /no default character/);
});

test("resolveHouses auto: a failing faction lookup keeps the stored set and says why", async () => {
  clearHouseCache();
  const store = fakeStore(full([[110, 100], [114, 900]]));
  store.meta.set("auto_set", "1");
  store.meta.set("auto_faction", "alliance");
  store.meta.set("auto_reason", "set 1 (stored)");
  const api = factionApi(new Error("Blizzard API 503 for /profile/wow/character/fail-lookup"));
  const r = await resolveHouses(api as any, store as any, cfg("auto"), { name: "Fail", surname: "Lookup" });
  assert.deepEqual(r.ids, [110, 113, 116]);
  assert.match(r.reason, /faction lookup failed this time \(Blizzard API 503/);
  assert.equal(store.meta.get("auto_faction"), "alliance");
});

test("resolveHouses auto: with no stored set, a failed lookup is named in the reason and re-evaluated later", async () => {
  clearHouseCache();
  const store = fakeStore(full([[110, 100], [111, 5], [114, 900]]));
  const api = factionApi(new Error("network down"));
  const who = { name: "Later", surname: "Lookup" };
  const r = await resolveHouses(api as any, store as any, cfg("auto"), who);
  assert.match(r.reason, /faction could not be looked up \(network down\), so chosen by most total listings/);
  assert.deepEqual(r.ids, [111, 114, 117]);
  assert.equal(store.meta.get("auto_faction"), "unknown");
  api.faction = "ALLIANCE";
  clearHouseCache();
  const ok = await resolveHouses(api as any, store as any, cfg("auto"), who);
  assert.deepEqual(ok.ids, [110, 113, 116]);
  assert.equal(store.meta.get("auto_faction"), "alliance");
});

test("resolveHouses is cached for 5 minutes per store, and any DB change invalidates it", async () => {
  clearHouseCache();
  const store = fakeStore(new Map([[110, 10], [113, 4]]));
  const t = Date.UTC(2026, 10, 14, 12);
  const c = cfg("auto");
  await resolveHouses(fakeApi, store as any, c, undefined, t);
  await resolveHouses(fakeApi, store as any, c, undefined, t + 60_000);
  assert.equal(store.calls, 1);
  store.stamp++; // e.g. the collector saved a snapshot
  await resolveHouses(fakeApi, store as any, c, undefined, t + 61_000);
  assert.equal(store.calls, 2);
  await resolveHouses(fakeApi, store as any, c, undefined, t + 61_000 + 5 * 60_000);
  assert.equal(store.calls, 3);
  await resolveHouses(fakeApi, store as any, cfg("all"), undefined, t + 61_000 + 5 * 60_000); // other config, own entry
  assert.equal(store.calls, 4);
});

test("resolveHouses: first run collects every house for auto and all", async () => {
  for (const mode of ["auto", "all"] as const) {
    const r = await resolveHouses(fakeApi, fakeStore(new Map()), cfg(mode), { name: "A", surname: "B" });
    assert.equal(r.ids.length, 15);
    assert.match(r.reason, /first run/);
  }
});

test("resolveHouses: explicit list as-is; all skips empty houses; auto picks a set", async () => {
  const list = await resolveHouses(fakeApi, fakeStore(new Map()), cfg([112]), undefined);
  assert.deepEqual(list.ids, [112]);
  assert.match(list.reason, /AH_HOUSES/);
  const counts = new Map([[110, 10], [112, 0], [113, 4]]);
  const all = await resolveHouses(fakeApi, fakeStore(counts, new Map([[112, Date.now()]])), cfg("all"), undefined);
  assert.ok(!all.ids.includes(112));
  assert.ok(all.ids.includes(110) && all.ids.includes(111)); // 111 has no count yet
  const auto = await resolveHouses(fakeApi, fakeStore(full([...counts])), cfg("auto"), { name: "A", surname: "B" });
  assert.deepEqual(auto.ids, [110, 113, 116]);
});

test("resolveHouses all: empty houses are rechecked once their snapshot is over 24h old", async () => {
  const HOUR = 3_600_000;
  const now = Date.UTC(2026, 10, 14, 12);
  const counts = new Map([[110, 10], [112, 0]]);
  const recent = await resolveHouses(fakeApi, fakeStore(counts, new Map([[112, now - HOUR]])), cfg("all"), undefined, now);
  assert.ok(!recent.ids.includes(112));
  assert.match(recent.reason, /rechecked daily/);
  const old = await resolveHouses(fakeApi, fakeStore(counts, new Map([[112, now - 25 * HOUR]])), cfg("all"), undefined, now);
  assert.ok(old.ids.includes(112));
});

test("resolveHouses auto: no set is picked or kept until every house has a snapshot", async () => {
  clearHouseCache();
  // Mid first run: only two houses downloaded so far (e.g. a tool was called during the first download).
  const counts = new Map([[110, 5], [111, 9]]);
  const store = fakeStore(counts);
  const who = { name: "Mid", surname: "Download" };
  const early = await resolveHouses(factionApi("ALLIANCE") as any, store as any, cfg("auto"), who);
  assert.equal(early.ids.length, 15);
  assert.match(early.reason, /first run/);
  assert.equal(store.meta.get("auto_set"), undefined);
  // Every house downloaded: now the busiest set for the faction is picked and kept.
  for (const [id, n] of full([[110, 500], [111, 9]])) counts.set(id, n);
  store.stamp++;
  clearHouseCache();
  const done = await resolveHouses(factionApi("ALLIANCE") as any, store as any, cfg("auto"), who);
  assert.deepEqual(done.ids, [110, 113, 116]);
  assert.equal(store.meta.get("auto_set"), "1");
});

/** A profile API for a character on a given faction and ruleset. */
const rulesetApi = (faction: string, ruleset: { id: number; name: string }) => ({
  async get(path: string) {
    if (path.includes("/auctions/index")) return INDEX;
    return { faction: { type: faction }, ruleset };
  },
});
const NORMAL = { id: 2, name: "Normal" };
const PVP = { id: 1, name: "PvP" };

test("parseHouseIndex names the ruleset of confirmed sets only (Normal = 111, 114, 117)", () => {
  const houses = parseHouseIndex(INDEX);
  for (const id of [111, 114, 117]) assert.equal(houses.find((h) => h.id === id)?.ruleset, "Normal");
  for (const id of [110, 113, 116, 112, 119, 123]) assert.equal(houses.find((h) => h.id === id)?.ruleset, null);
});

test("resolveHouses auto: a character on a confirmed ruleset gets that ruleset's houses, replacing a guessed set", async () => {
  clearHouseCache();
  const store = fakeStore(full([[113, 196_112], [114, 180_000]])); // set 1 is busier for horde
  store.meta.set("auto_set", "1");
  store.meta.set("auto_faction", "horde");
  store.meta.set("auto_reason", "set 1 (guessed)");
  const r = await resolveHouses(rulesetApi("HORDE", NORMAL) as any, store as any, cfg("auto"), { name: "Not", surname: "Prot" });
  assert.deepEqual(r.ids, [111, 114, 117]);
  assert.match(r.reason, /Normal ruleset .*confirmed/);
  assert.equal(store.meta.get("auto_set"), "2");
});

test("resolveHouses auto: a confirmed ruleset needs no first run of every house", async () => {
  clearHouseCache();
  const r = await resolveHouses(rulesetApi("ALLIANCE", NORMAL) as any, fakeStore(new Map()) as any, cfg("auto"), { name: "First", surname: "Run" });
  assert.deepEqual(r.ids, [111, 114, 117]);
});

test("resolveHouses auto: a character on an unconfirmed ruleset never gets another ruleset's confirmed houses", async () => {
  clearHouseCache();
  const store = fakeStore(full([[113, 100], [114, 900], [120, 50]])); // Normal's horde house is the busiest
  const r = await resolveHouses(rulesetApi("HORDE", PVP) as any, store as any, cfg("auto"), { name: "Pvp", surname: "Char" });
  assert.deepEqual(r.ids, [110, 113, 116]);
  assert.match(r.reason, /PvP.*unconfirmed/);
});

test("autoHouses skips excluded sets", () => {
  const counts = new Map([[113, 100], [114, 900]]);
  assert.deepEqual(autoHouses(parseHouseIndex(INDEX), "horde", counts, undefined, [2]).ids, [110, 113, 116]);
});
