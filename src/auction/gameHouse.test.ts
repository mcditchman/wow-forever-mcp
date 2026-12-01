import { test } from "node:test";
import assert from "node:assert/strict";
import { mapScanToHouse } from "./gameHouse.js";
import type { GameItem, GameScanRecord } from "./gameFormat.js";
import type { HouseInfo } from "./houses.js";
import type { LadderStep } from "./summarize.js";

const HOUSES: HouseInfo[] = [
  { id: 111, name: "Alliance Auction House", faction: "alliance", set: 2, ruleset: "Normal" },
  { id: 114, name: "Horde Auction House", faction: "horde", set: 2, ruleset: "Normal" },
  { id: 117, name: "Blackwater Auction House", faction: "blackwater", set: 2, ruleset: "Normal" },
  { id: 110, name: "Alliance Auction House", faction: "alliance", set: 1, ruleset: null },
];

const scan = (over: Partial<GameScanRecord> = {}): GameScanRecord => ({
  id: "s", startedAt: 1, endedAt: 2, finished: true, auctions: 10, unloaded: 0,
  region: "us", ruleset: "normal", character: "C", playerFaction: "Horde", ahFaction: "Horde",
  zone: "", subzone: "", mapID: 0, interface: 0, addon: "", data: "", ...over,
});

const items: GameItem[] = Array.from({ length: 10 }, (_, i) => ({
  itemKey: `i${i}`, itemId: i, kind: "i" as const, steps: [{ price: 100 + i, quantity: 1, listings: 1 }],
}));
const none = () => new Map<string, LadderStep[]>();
const ladderMatching = (n: number) => new Map<string, LadderStep[]>(
  items.map((it, i): [string, LadderStep[]] => [it.itemKey, [{ price: i < n ? it.steps[0].price : 1, quantity: 1 }]]));

test("a Normal Horde scan maps to house 114", () => {
  const r = mapScanToHouse(scan(), items, HOUSES, "us", none);
  assert.ok("house" in r);
  assert.equal(r.house.id, 114);
  assert.equal(r.overlap, "not checked");
});

test("Neutral maps to Blackwater 117", () => {
  const r = mapScanToHouse(scan({ ahFaction: "Neutral" }), items, HOUSES, "us", none);
  assert.ok("house" in r && r.house.id === 117);
});

test("an unconfirmed ruleset is skipped", () => {
  assert.deepEqual(mapScanToHouse(scan({ ruleset: "rp" }), items, HOUSES, "us", none), { skip: "scan from rp ruleset: no confirmed house set yet" });
});

test("a different region is skipped, case-insensitively otherwise", () => {
  assert.deepEqual(mapScanToHouse(scan({ region: "EU" }), items, HOUSES, "us", none), { skip: "scan from region EU, this server uses us" });
  assert.ok("house" in mapScanToHouse(scan({ region: "US" }), items, HOUSES, "us", none));
});

test("a scan matching another house's prices is skipped", () => {
  const r = mapScanToHouse(scan(), items, HOUSES, "us", (h) => (h === 111 ? ladderMatching(9) : h === 114 ? ladderMatching(2) : new Map()));
  assert.deepEqual(r, { skip: "scan looks like house 111 (90%) not 114 (20%); not imported" });
});

test("a matching house passes the overlap check", () => {
  const r = mapScanToHouse(scan(), items, HOUSES, "us", (h) => (h === 114 ? ladderMatching(9) : h === 111 ? ladderMatching(2) : new Map()));
  assert.ok("house" in r);
  assert.equal(r.house.id, 114);
  assert.equal(r.overlap, "checked");
});
