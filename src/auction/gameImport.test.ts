import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountOf, changedSaveFiles, findSaveFiles, importGameScans } from "./gameImport.js";
import type { GameCaptureRecord, GameScanRecord } from "./gameFormat.js";
import type { HouseInfo } from "./houses.js";
import { AuctionStore } from "./store.js";
import { loadSuffixes } from "./suffixes.js";

const HOUSES: HouseInfo[] = [
  { id: 111, name: "Alliance Auction House", faction: "alliance", set: 2, ruleset: "Normal" },
  { id: 114, name: "Horde Auction House", faction: "horde", set: 2, ruleset: "Normal" },
  { id: 117, name: "Blackwater Auction House", faction: "blackwater", set: 2, ruleset: "Normal" },
];

const NOW = Date.UTC(2026, 10, 15, 12);
const END_S = NOW / 1000 - 120;

const scan = (over: Partial<GameScanRecord> = {}): GameScanRecord => ({
  id: "s1", startedAt: END_S - 60, endedAt: END_S, finished: true, auctions: 1234, unloaded: 0,
  region: "us", ruleset: "normal", character: "Zug", playerFaction: "Horde", ahFaction: "Horde",
  zone: "Orgrimmar", subzone: "", mapID: 1454, interface: 11507, addon: "0.1.0",
  data: "2840|c|50:20:2,55:5:1;2077:12701.12742|i|9000:1:1", ...over,
});

const luaString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
const luaValue = (v: unknown) => (typeof v === "string" ? luaString(v) : String(v));

/** A SavedVariables file laid out the way WoW writes it (see gameFormat.test.ts). */
function savedVariables(scans: GameScanRecord[], version = 1, captures: GameCaptureRecord[] = []): string {
  const table = (rows: object[]) =>
    rows
      .map((s, i) => {
        const fields = Object.entries(s).map(([k, v]) => `\t\t\t["${k}"] = ${luaValue(v)},`).join("\n");
        return `\t\t{\n${fields}\n\t\t}, -- [${i + 1}]`;
      })
      .join("\n");
  const cheapest = captures.length > 0 ? `\t["cheapest"] = {\n${table(captures)}\n\t},\n` : "";
  return `WOWFOREVERMCP_DB = {\n\t["version"] = ${version},\n\t["scans"] = {\n${table(scans)}\n\t},\n${cheapest}}\n`;
}

const capture = (over: Partial<GameCaptureRecord> = {}): GameCaptureRecord => ({
  id: "c1", startedAt: END_S - 600, endedAt: END_S, coverage: "partial", items: 1,
  region: "us", ruleset: "normal", character: "Zug", playerFaction: "Horde", ahFaction: "Horde",
  zone: "Orgrimmar", subzone: "", mapID: 1454, interface: 11507, addon: "0.2.0",
  data: "2840:0:0:0|60|7|100", ...over,
});

/** A Blizzard snapshot of the Horde house three hours before the captures, with a ladder for each key. */
function seedHorde(store: AuctionStore, keys: Record<string, [number, number][]>): void {
  const items = Object.entries(keys).map(([k, steps]) => ({ itemKey: k, itemId: parseInt(k, 10), low: steps[0][0], median: steps[0][0], quantity: 10, listings: 1 }));
  const ladders = new Map(Object.entries(keys).map(([k, steps]) => [k, steps.map(([price, quantity]) => ({ price, quantity }))]));
  store.saveSnapshot(114, "commodities", NOW - 3 * 3_600_000, { items, ladders });
}

interface Ctx {
  wowDir: string;
  store: AuctionStore;
  logs: string[];
  write: (account: string, text: string, name?: string) => string;
  run: (over?: Partial<Parameters<typeof importGameScans>[0]>) => ReturnType<typeof importGameScans>;
}

function withWow(fn: (c: Ctx) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "game-import-"));
  const wowDir = join(dir, "World of Warcraft");
  const store = new AuctionStore(join(dir, "auction.db"));
  const logs: string[] = [];
  const write = (account: string, text: string, name = "WoWForeverMCP.lua") => {
    const sv = join(wowDir, "_forever_", "WTF", "Account", account, "SavedVariables");
    mkdirSync(sv, { recursive: true });
    const p = join(sv, name);
    writeFileSync(p, text);
    return p;
  };
  const run = (over: Partial<Parameters<typeof importGameScans>[0]> = {}) =>
    importGameScans({ store, houses: HOUSES, wowDir, region: "us", hourlyDays: 30, dailyDays: 365, log: (m) => logs.push(m), nowMs: NOW, ...over });
  try {
    fn({ wowDir, store, logs, write, run });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("changedSaveFiles lists only save files changed since their last import", () => {
  withWow(({ wowDir, store, write, run }) => {
    assert.deepEqual(changedSaveFiles(store, wowDir), { count: 0, changed: [] });
    const a = write("ACC1", savedVariables([scan()]));
    write("ACC1", savedVariables([scan()]), "WoWForeverMCP.lua.bak");
    const first = changedSaveFiles(store, wowDir);
    assert.equal(first.count, 1);
    assert.deepEqual(first.changed.map((f) => f.path), [a]);
    importGameScans({ store, houses: HOUSES, wowDir, region: "us", hourlyDays: 30, dailyDays: 365, log: () => {}, nowMs: NOW, files: first.changed });
    assert.equal(store.hasGameScan("s1"), true);
    assert.deepEqual(changedSaveFiles(store, wowDir), { count: 1, changed: [] });
    const b = write("ACC2", savedVariables([scan({ id: "s2" })]));
    assert.deepEqual(changedSaveFiles(store, wowDir).changed.map((f) => f.path), [b]);
    run();
    assert.deepEqual(changedSaveFiles(store, wowDir), { count: 2, changed: [] });
  });
});

test("imports finished scans from every account folder once", () => {
  withWow(({ wowDir, store, logs, write, run }) => {
    const a = write("A", savedVariables([scan({ id: "s1" })]));
    const b = write("B", savedVariables([scan({ id: "s2", ahFaction: "Alliance", character: "Bob", auctions: 99, endedAt: END_S - 600 })]));
    assert.deepEqual(findSaveFiles(wowDir).sort(), [a, b].sort());

    const r = run();
    assert.equal(r.imported.length, 2);
    assert.deepEqual(r.skipped, []);
    const s1 = r.imported.find((i) => i.scanId === "s1");
    const s2 = r.imported.find((i) => i.scanId === "s2");
    assert.deepEqual(s1 && { house: s1.house.id, atMs: s1.atMs, auctions: s1.auctions, character: s1.character }, {
      house: 114, atMs: END_S * 1000, auctions: 1234, character: "Zug",
    });
    assert.deepEqual(s2 && { house: s2.house.id, atMs: s2.atMs, auctions: s2.auctions, character: s2.character }, {
      house: 111, atMs: (END_S - 600) * 1000, auctions: 99, character: "Bob",
    });
    assert.ok(store.hasGameScan("s1") && store.hasGameScan("s2"));
    assert.equal(store.lastGameScan(114)?.character, "Zug");

    const again = run();
    assert.deepEqual(again, { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.deepEqual(logs, []);
  });
});

test("the same scan id in two files is stored once", () => {
  withWow(({ store, write, run }) => {
    write("A", savedVariables([scan({ id: "dup" })]));
    write("B", savedVariables([scan({ id: "dup" })]));
    const r = run();
    assert.deepEqual(r.imported.map((i) => i.scanId), ["dup"]);
    assert.deepEqual(r.skipped, []);
    assert.ok(store.hasGameScan("dup"));
  });
});

test("an unfinished scan is skipped with its reason and logged once", () => {
  withWow(({ store, logs, write, run }) => {
    const cut = scan({ id: "cut", finished: false, auctions: 400 });
    write("A", savedVariables([cut]));
    const r = run();
    assert.deepEqual(r.imported, []);
    assert.deepEqual(r.skipped, [{ scanId: "cut", reason: "scan cut short (400 read); not imported" }]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /scan cut short \(400 read\); not imported/);
    assert.equal(store.hasGameScan("cut"), false);
    const last = JSON.parse(store.getMeta("game_last_skips") ?? "[]") as { scanId: string; reason: string }[];
    assert.deepEqual(last.map((s) => [s.scanId, s.reason]), [["cut", "scan cut short (400 read); not imported"]]);

    // The file changes (a new scan is added): the old skip is not logged or reported again.
    write("A", savedVariables([cut, scan({ id: "next" })]));
    const r2 = run();
    assert.deepEqual(r2.imported.map((i) => i.scanId), ["next"]);
    assert.deepEqual(r2.skipped, []);
    assert.equal(logs.length, 1);
  });
});

test("a scan with no finished field is skipped as cut short", () => {
  withWow(({ store, write, run }) => {
    const partial: Partial<GameScanRecord> = scan({ id: "nofin", auctions: 250 });
    delete partial.finished;
    write("A", savedVariables([partial as GameScanRecord]));
    const r = run();
    assert.deepEqual(r.imported, []);
    assert.deepEqual(r.skipped, [{ scanId: "nofin", reason: "scan cut short (250 read); not imported" }]);
    assert.equal(store.hasGameScan("nofin"), false);
  });
});

test("a record with a bad character or auctions is skipped and later scans still import", () => {
  withWow(({ store, write, run }) => {
    const noChar: Partial<GameScanRecord> = scan({ id: "noChar" });
    delete noChar.character;
    const badCount = scan({ id: "badCount", auctions: "lots" as unknown as number });
    const path = write("A", savedVariables([noChar as GameScanRecord, badCount, scan({ id: "after" })]));
    const r = run();
    assert.deepEqual(r.imported.map((i) => i.scanId), ["after"]);
    assert.deepEqual(r.skipped.map((s) => s.scanId), ["noChar", "badCount"]);
    for (const s of r.skipped) assert.match(s.reason, /^scan data unreadable \(.+\); not imported$/);
    assert.notEqual(store.getMeta(`game_file:${path}`), undefined);
  });
});

test("the last 5 skips are kept", () => {
  withWow(({ store, write, run }) => {
    write("A", savedVariables(Array.from({ length: 7 }, (_, i) => scan({ id: `c${i}`, finished: false, auctions: i }))));
    assert.equal(run().skipped.length, 7);
    const last = JSON.parse(store.getMeta("game_last_skips") ?? "[]") as { scanId: string }[];
    assert.deepEqual(last.map((s) => s.scanId), ["c2", "c3", "c4", "c5", "c6"]);
  });
});

test("unreadable scan data is skipped and the file's other scans still import", () => {
  withWow(({ logs, write, run }) => {
    const noEnd: Partial<GameScanRecord> = scan({ id: "noEnd" });
    delete noEnd.endedAt;
    write("A", savedVariables([scan({ id: "bad", data: "2840|c" }), noEnd as GameScanRecord, scan({ id: "good" })]));
    const r = run();
    assert.deepEqual(r.imported.map((i) => i.scanId), ["good"]);
    assert.deepEqual(r.skipped.map((s) => s.scanId), ["bad", "noEnd"]);
    for (const s of r.skipped) assert.match(s.reason, /^scan data unreadable \(.+\); not imported$/);
    assert.equal(logs.length, 2);
  });
});

test("a scan mapped to no house is skipped with mapScanToHouse's reason", () => {
  withWow(({ write, run }) => {
    write("A", savedVariables([scan({ id: "rp", ruleset: "rp" })]));
    assert.deepEqual(run().skipped, [{ scanId: "rp", reason: "scan from rp ruleset: no confirmed house set yet" }]);
  });
});

test("a truncated file is retried later without logging", () => {
  withWow(({ store, logs, write, run }) => {
    const full = savedVariables([scan({ id: "s1" })]);
    const path = write("A", full.slice(0, full.indexOf('["data"]') + 3));
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.deepEqual(logs, []);
    assert.equal(store.getMeta(`game_file:${path}`), undefined);

    write("A", full);
    assert.deepEqual(run().imported.map((i) => i.scanId), ["s1"]);
    assert.deepEqual(logs, []);
  });
});

test("a corrupt file is logged once and not re-read until it changes", () => {
  withWow(({ logs, write, run }) => {
    write("A", "WOWFOREVERMCP_DB = { oops }\n");
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.equal(logs.length, 1);
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.equal(logs.length, 1);

    write("A", savedVariables([scan({ id: "s1" })]));
    assert.deepEqual(run().imported.map((i) => i.scanId), ["s1"]);
  });
});

test("an unchanged file is not read again", () => {
  withWow(({ logs, write, run }) => {
    const text = savedVariables([scan({ id: "s1" })]);
    const path = write("A", text);
    const t = END_S; // whole seconds, so the mtime survives being set again exactly
    utimesSync(path, t, t);
    assert.equal(run().imported.length, 1);
    // Same size and mtime but unparseable contents: reading it would log an error.
    writeFileSync(path, "x".repeat(Buffer.byteLength(text)));
    utimesSync(path, t, t);
    assert.equal(statSync(path).size, Buffer.byteLength(text));
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.deepEqual(logs, []);
  });
});

test("a .bak alone is ignored", () => {
  withWow(({ wowDir, logs, write, run }) => {
    write("A", savedVariables([scan()]), "WoWForeverMCP.lua.bak");
    assert.deepEqual(findSaveFiles(wowDir), []);
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.deepEqual(logs, []);
  });
});

test("missing WoW dir returns nothing quietly", () => {
  withWow(({ wowDir, logs, run }) => {
    assert.deepEqual(findSaveFiles(wowDir), []);
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.deepEqual(logs, []);
  });
});

test("a finished scan with no listings is skipped", () => {
  withWow(({ store, write, run }) => {
    write("A", savedVariables([scan({ id: "empty", data: "" }), scan({ id: "after" })]));
    const r = run();
    assert.deepEqual(r.skipped, [{ scanId: "empty", reason: "scan has no listings; not imported" }]);
    assert.deepEqual(r.imported.map((i) => i.scanId), ["after"]);
    assert.equal(store.hasGameScan("empty"), false);
  });
});

test("a save file locked for a moment is retried, and logged once per file version", () => {
  for (const code of ["EBUSY", "EPERM", "EACCES"]) {
    withWow(({ store, logs, write, run }) => {
      const path = write("A", savedVariables([scan({ id: "s1" })]));
      const locked = () => {
        throw Object.assign(new Error(`${code}: resource busy or locked, open 'x'`), { code });
      };
      assert.deepEqual(run({ readFile: locked }), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 }, code);
      assert.deepEqual(run({ readFile: locked }), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 }, code);
      assert.equal(logs.length, 1, code);
      assert.match(logs[0], new RegExp(`could not read .*${code}`));
      assert.equal(store.getMeta(`game_file:${path}`), undefined, code);
      assert.deepEqual(run().imported.map((i) => i.scanId), ["s1"], code);
      assert.equal(logs.length, 1, code);
    });
  }
});

test("a scan that can't be saved is skipped and the file's later scans still import", () => {
  withWow(({ store, logs, write, run }) => {
    const path = write("A", savedVariables([scan({ id: "nan", data: "2840|c|50:20:2;3000|c|x:1:1" }), scan({ id: "after" })]));
    const r = run();
    assert.deepEqual(r.imported.map((i) => i.scanId), ["after"]);
    assert.deepEqual(r.skipped.map((s) => s.scanId), ["nan"]);
    assert.match(r.skipped[0].reason, /^scan could not be saved \(.*NOT NULL.*\); not imported$/);
    assert.equal(store.hasGameScan("nan"), false);
    assert.notEqual(store.getMeta(`game_file:${path}`), undefined);
    assert.equal(logs.length, 1);
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
  });
});

test("a locked database while saving a scan is thrown, not recorded as a skip", () => {
  withWow(({ store, write, run }) => {
    const path = write("A", savedVariables([scan({ id: "s1" })]));
    const save = store.saveGameScan;
    store.saveGameScan = () => {
      throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    };
    try {
      assert.throws(() => run(), /database is locked/);
    } finally {
      store.saveGameScan = save;
    }
    assert.equal(store.getMeta("game_skip:s1"), undefined);
    assert.equal(store.getMeta(`game_file:${path}`), undefined);
    assert.deepEqual(run().imported.map((i) => i.scanId), ["s1"]);
  });
});

test("a save file from a newer addon format is skipped, logged once", () => {
  withWow(({ wowDir, store, logs, write, run }) => {
    const path = write("A", savedVariables([scan({ id: "s1" })], 3));
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.deepEqual(logs, [`in-game scans: ${path} was written by a newer addon (format 3); update this server`]);
    assert.deepEqual(run(), { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 });
    assert.equal(logs.length, 1);
    assert.equal(store.hasGameScan("s1"), false);
    assert.deepEqual(changedSaveFiles(store, wowDir).changed, []);
  });
});

test("imports a capture into the house and lays it over the ladder", () => {
  withWow(({ store, write, run }) => {
    seedHorde(store, { "2840": [[50, 3], [55, 10]] });
    write("A", savedVariables([], 2, [capture()]));
    const r = run();
    assert.deepEqual(r.captures.map((c) => ({ id: c.captureId, house: c.house.id, items: c.items, coverage: c.coverage, setAside: c.setAside, character: c.character })), [
      { id: "c1", house: 114, items: 1, coverage: "partial", setAside: 0, character: "Zug" },
    ]);
    assert.equal(r.captures[0].atMs, END_S * 1000);
    assert.equal(store.hasCheapestCapture("c1"), true);
    assert.equal(store.ladder(114, "2840")[0].price, 60);
  });
});

test("a capture with only suffix gear imports with 0 rows and marks nothing unlisted", () => {
  withWow(({ store, write, run }) => {
    seedHorde(store, { "4417:12742": [[9, 1]] });
    write("A", savedVariables([], 2, [capture({ id: "c2", coverage: "full", fullAt: END_S - 10, fullSource: "self", data: "4417:0:77:0|500|1|10;4417:0:78:0|600|2|20;9999:0:0:12|70|1|5" })]));
    const r = run();
    assert.equal(r.captures.length, 1);
    assert.equal(r.captures[0].items, 0);
    assert.equal(r.captures[0].setAside, 3);
    assert.equal(r.captures[0].gearSetAside, 2); // the pet isn't a gear version
    assert.equal(r.captures[0].coverage, "full");
    assert.deepEqual(r.skipped, []);
    assert.equal(store.cheapestOverlay(114).unlisted.size, 0);
    assert.equal(store.ladder(114, "4417:12742")[0].price, 9);
  });
});

test("a capture is full only when the addon recorded a blank full read", () => {
  const keys: Record<string, [number, number][]> = { "1": [[10, 1]], "2": [[10, 1]], "3": [[10, 1]], "4": [[10, 1]], "5": [[10, 1]] };
  const row = (id: number) => `${id}:0:0:0|20|1|10`;
  withWow(({ store, write, run }) => {
    seedHorde(store, keys);
    // A search (or a cut-short sniff) that reached its last page, covering every Blizzard key: still partial.
    write("A", savedVariables([], 2, [capture({ id: "hi", coverage: "partial", fullAt: END_S - 30, fullSource: "other", fullBlank: false, data: [1, 2, 3, 4, 5].map(row).join(";") })]));
    assert.equal(run().captures[0].coverage, "partial");
    assert.equal(store.lastCheapestCapture(114)?.coverage, "partial");
    assert.equal(store.cheapestOverlay(114).unlisted.size, 0);
  });
  withWow(({ store, write, run }) => {
    seedHorde(store, keys);
    write("A", savedVariables([], 2, [capture({ id: "full", coverage: "full", fullAt: END_S - 30, fullSource: "other", fullBlank: true, data: [1, 2, 3].map(row).join(";") })]));
    assert.equal(run().captures[0].coverage, "full");
    assert.equal(store.lastCheapestCapture(114)?.coverage, "full");
  });
});

test("a partial capture keeps no full-read source or time", () => {
  withWow(({ store, write, run }) => {
    write("A", savedVariables([], 2, [capture({ id: "p", coverage: "partial", fullAt: END_S - 30, fullSource: "other", fullBlank: false })]));
    run();
    const meta = store.lastCheapestCapture(114);
    assert.equal(meta?.coverage, "partial");
    assert.equal(meta?.fullSource, undefined);
    assert.equal(meta?.fullAtMs, undefined);
  });
  withWow(({ store, write, run }) => {
    write("A", savedVariables([], 2, [capture({ id: "f", coverage: "full", fullAt: END_S - 30, fullSource: "self", fullBlank: true })]));
    run();
    const meta = store.lastCheapestCapture(114);
    assert.equal(meta?.fullSource, "self");
    assert.equal(meta?.fullAtMs, (END_S - 30) * 1000);
  });
});

test("a file marked read under the old signature format is read once more", () => {
  withWow(({ store, write, run }) => {
    const path = write("A", savedVariables([scan({ id: "s1" })], 2, [capture()]));
    const st = statSync(path);
    // What the server before captures recorded on reading a format-2 file it couldn't import.
    store.setMeta(`game_file:${path}`, `${st.mtimeMs}:${st.size}`);
    const r = run();
    assert.deepEqual(r.imported.map((i) => i.scanId), ["s1"]);
    assert.equal(r.captures.length, 1);
    const again = run();
    assert.deepEqual(again.imported, []);
    assert.deepEqual(again.captures, []);
  });
});

test("a version-1 file still imports its scans", () => {
  withWow(({ store, write, run }) => {
    write("A", savedVariables([scan({ id: "s1" })], 1));
    const r = run();
    assert.deepEqual(r.imported.map((i) => i.scanId), ["s1"]);
    assert.deepEqual(r.captures, []);
    assert.equal(store.hasGameScan("s1"), true);
  });
});

test("the same capture in a rewritten file imports once", () => {
  withWow(({ write, run }) => {
    write("A", savedVariables([], 2, [capture()]));
    assert.equal(run().captures.length, 1);
    write("A", savedVariables([scan({ id: "s9" })], 2, [capture()]));
    const r = run();
    assert.deepEqual(r.captures, []);
    assert.deepEqual(r.skipped, []);
    assert.deepEqual(r.imported.map((i) => i.scanId), ["s9"]);
  });
});

test("bad captures are skipped with a reason, old ones silently, and a busy database is thrown", () => {
  withWow(({ store, write, run }) => {
    write("A", savedVariables([], 2, [
      capture({ id: "nochar", character: "" }),
      capture({ id: "norows", data: "2840:0:0:0|0|1|5" }),
      capture({ id: "nan", data: "2840:0:0:0|x|1|5" }),
      capture({ id: "badfaction", ahFaction: "Pirate" as never }),
      capture({ id: "old", endedAt: NOW / 1000 - 49 * 3600 }),
    ]));
    const r = run();
    assert.deepEqual(r.captures, []);
    assert.deepEqual(r.skipped.map((s) => s.scanId).sort(), ["badfaction", "nan", "nochar", "norows"]);
    assert.equal(store.hasCheapestCapture("old"), false);
    assert.equal(store.getMeta("game_skip:old"), undefined);
  });
  withWow(({ store, write, run }) => {
    const path = write("A", savedVariables([], 2, [capture()]));
    const save = store.saveCheapestCapture;
    store.saveCheapestCapture = () => {
      throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    };
    try {
      assert.throws(() => run(), /database is locked/);
    } finally {
      store.saveCheapestCapture = save;
    }
    assert.equal(store.getMeta("game_skip:c1"), undefined);
    assert.equal(store.getMeta(`game_file:${path}`), undefined);
    assert.equal(run().captures.length, 1);
  });
});

test("a locked database while reading for a capture is thrown, not recorded as a skip", () => {
  for (const method of ["blizzardLadders", "itemKeysForItem"] as const) {
    withWow(({ store, write, run }) => {
      const path = write("A", savedVariables([], 2, [capture()]));
      const orig = store[method];
      (store as unknown as Record<string, unknown>)[method] = () => {
        throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
      };
      try {
        assert.throws(() => run(), /database is locked/);
      } finally {
        (store as unknown as Record<string, unknown>)[method] = orig;
      }
      assert.equal(store.getMeta("game_skip:c1"), undefined);
      assert.equal(store.getMeta(`game_file:${path}`), undefined);
      assert.equal(run().captures.length, 1);
    });
  }
});

/** A Blizzard `main` snapshot of the Horde house at `atMs`, with a ladder for each key. */
function seedMain(store: AuctionStore, atMs: number, keys: Record<string, [number, number][]>): void {
  const items = Object.entries(keys).map(([k, steps]) => ({ itemKey: k, itemId: parseInt(k, 10), low: steps[0][0], median: steps[0][0], quantity: 10, listings: 1 }));
  const ladders = new Map(Object.entries(keys).map(([k, steps]) => [k, steps.map(([price, quantity]) => ({ price, quantity }))]));
  store.saveSnapshot(114, "main", atMs, { items, ladders });
}

const GEAR = { "5001:12720": [[100, 2]], "5002:12720": [[200, 1]], "5003:12720": [[300, 4]], "5003:12718": [[900, 1]] } as Record<string, [number, number][]>;
const gearRows = "5001:0:14299:0|100|2|1;5002:0:14299:0|200|1|2;5003:0:14299:0|300|4|3";

test("a full capture near a Blizzard main snapshot learns the gear table and imports suffix rows", () => {
  withWow(({ store, write, run }) => {
    seedMain(store, END_S * 1000 - 10 * 60_000, GEAR);
    write("A", savedVariables([], 2, [capture({ id: "g1", coverage: "full", data: gearRows })]));
    const r = run();
    assert.equal(r.learned, 1);
    assert.deepEqual(JSON.parse(store.getMeta("suffix_bonus_map") ?? "{}"), { 14299: 12720 });
    assert.equal(r.captures[0].items, 3);
    assert.equal(r.captures[0].setAside, 0);
    assert.equal(store.ladder(114, "5003:12720")[0].price, 300);
  });
});

test("a capture long after the snapshot learns nothing but uses the stored table", () => {
  withWow(({ store, write, run }) => {
    seedMain(store, END_S * 1000 - 2 * 3_600_000, GEAR);
    store.setMeta("suffix_bonus_map", JSON.stringify({ 14299: 12720 }));
    write("A", savedVariables([], 2, [capture({ id: "g2", coverage: "full", data: gearRows })]));
    const r = run();
    assert.equal(r.learned, 0);
    assert.equal(r.captures[0].items, 3);
    assert.equal(store.getMeta("suffix_bonus_map"), JSON.stringify({ 14299: 12720 }));
  });
});

test("a partial capture never learns; a corrupt stored table counts as empty", () => {
  withWow(({ store, write, run }) => {
    seedMain(store, END_S * 1000 - 10 * 60_000, GEAR);
    store.setMeta("suffix_bonus_map", "{not json");
    write("A", savedVariables([], 2, [capture({ id: "g3", coverage: "partial", data: gearRows })]));
    const r = run();
    assert.equal(r.learned, 0);
    assert.equal(r.captures[0].items, 0);
    assert.equal(r.captures[0].setAside, 3);
    assert.equal(store.getMeta("suffix_bonus_map"), "{not json");
  });
});

test("learned counts only new or changed entries", () => {
  withWow(({ store, write, run }) => {
    seedMain(store, END_S * 1000 - 10 * 60_000, GEAR);
    store.setMeta("suffix_bonus_map", JSON.stringify({ 14299: 12720 }));
    write("A", savedVariables([], 2, [capture({ id: "g4", coverage: "full", data: gearRows })]));
    assert.equal(run().learned, 0);
  });
});

// ---- the sales record ----

/** A save file holding only the sales-record tables (nested tables allowed), version 2. */
function salesFile(extra: Record<string, object[]>): string {
  const lua = (v: unknown, ind: string): string => {
    if (Array.isArray(v)) return `{\n${v.map((x) => `${ind}\t${lua(x, ind + "\t")},`).join("\n")}\n${ind}}`;
    if (v && typeof v === "object") return `{\n${Object.entries(v).map(([k, x]) => `${ind}\t["${k}"] = ${lua(x, ind + "\t")},`).join("\n")}\n${ind}}`;
    return luaValue(v);
  };
  const body = Object.entries(extra).map(([k, rows]) => `\t["${k}"] = ${lua(rows, "\t")},\n`).join("");
  return `WOWFOREVERMCP_DB = {\n\t["version"] = 2,\n\t["scans"] = {\n\t},\n${body}}\n`;
}

const post = (over: Record<string, unknown> = {}) => ({
  id: "p1", at: END_S - 300, character: "Zug", itemID: 2840, rawKey: "2840:0:0:0", link: "|Hitem:2840|h[Copper Bar]|h", name: "Copper Bar",
  qty: 20, unitPrice: 55, duration: 2, deposit: 11, auctionID: 77, commodity: true, ahFaction: "Horde", region: "us", ruleset: "normal", ...over,
});
const mail = (over: Record<string, unknown> = {}) => ({
  kind: "sold", character: "Zug", item: "Copper Bar", count: 20, money: 1000, sentAt: END_S - 200, seenAt: END_S - 100,
  itemID: 2840, cut: 50, invoice: true, faction: "Horde", region: "us", ruleset: "normal", ...over,
});
const owned = (over: Record<string, unknown> = {}) => ({
  character: "Zug", at: END_S - 50, ahFaction: "Horde", region: "us", ruleset: "normal",
  items: [{ id: 77, itemID: 2840, rawKey: "2840:0:0:0", qty: 20, buyout: 55, timeLeftS: 3600, status: 0 }], ...over,
});
const toon = { name: "Zug", surname: "Orc", faction: "Horde", at: END_S - 10 };

test("accountOf is the folder after Account", () => {
  assert.equal(accountOf("C:\\wow\\_forever_\\WTF\\Account\\ACC1\\SavedVariables\\WoWForeverMCP.lua"), "ACC1");
  assert.equal(accountOf("/x/WTF/Account/ACC2/SavedVariables/WoWForeverMCP.lua"), "ACC2");
});

test("imports posts and mail into the character's house", () => {
  withWow(({ store, write, run }) => {
    write("ACC1", salesFile({ posts: [post()], mail: [mail()], owned: [owned()], characters: [toon] }));
    const r = run();
    assert.deepEqual(r.sales, { posts: 1, mail: 1, owned: 1, characters: 1 });
    const p = store.sales.posts();
    assert.equal(p.length, 1);
    assert.equal(p[0].house, 114);
    assert.equal(p[0].account, "ACC1");
    assert.equal(p[0].itemKey, "2840");
    assert.equal(p[0].unitPrice, 55);
    assert.equal(p[0].commodity, true);
    const m = store.sales.mail();
    assert.equal(m.length, 1);
    assert.equal(m[0].house, 114);
    assert.equal(m[0].kind, "sold");
    assert.equal(m[0].money, 1000);
    const o = store.sales.owned();
    assert.equal(o.length, 1);
    assert.equal(o[0].house, 114);
    assert.equal(o[0].items[0].auctionId, 77);
    assert.deepEqual(store.sales.characters(), [{ account: "ACC1", name: "Zug", surname: "Orc" }]);
  });
});

test("an Alliance post maps to the Alliance house", () => {
  withWow(({ store, write, run }) => {
    write("ACC1", salesFile({ posts: [post({ ahFaction: "Alliance" })], mail: [mail({ faction: "Alliance" })] }));
    run();
    assert.equal(store.sales.posts()[0].house, 111);
    assert.equal(store.sales.mail()[0].house, 111);
  });
});

test("the same file read twice adds nothing", () => {
  withWow(({ store, write, run }) => {
    const path = write("ACC1", salesFile({ posts: [post()], mail: [mail()], owned: [owned()], characters: [toon] }));
    run();
    store.setMeta(`game_file:${path}`, "stale"); // force a second read of the same content
    const again = run();
    assert.deepEqual(again.sales, { posts: 0, mail: 0, owned: 0, characters: 0 });
    assert.equal(store.sales.posts().length, 1);
    assert.equal(store.sales.mail().length, 1);
  });
});

test("a file already read as f2 is read again once", () => {
  withWow(({ store, wowDir, write, run }) => {
    const path = write("ACC1", salesFile({ posts: [post()] }));
    const st = statSync(path);
    store.setMeta(`game_file:${path}`, `${st.mtimeMs}:${st.size}:f2`);
    assert.equal(changedSaveFiles(store, wowDir).changed.length, 1);
    assert.equal(run().sales.posts, 1);
    assert.equal(run().sales.posts, 0);
    assert.equal(changedSaveFiles(store, wowDir).changed.length, 0);
  });
});

test("an unmapped record is skipped with a reason, once", () => {
  withWow(({ store, write, run, logs }) => {
    const path = write("ACC1", salesFile({ posts: [post({ region: "eu" })], mail: [mail({ ruleset: "hardcore" })], owned: [owned({ ahFaction: "Orc" })] }));
    const r = run();
    assert.deepEqual(r.sales, { posts: 0, mail: 0, owned: 0, characters: 0 });
    assert.equal(r.skipped.length, 3);
    assert.ok(r.skipped.some((k) => /region eu/.test(k.reason)));
    assert.equal(logs.filter((l) => /skipped/.test(l)).length, 3);
    store.setMeta(`game_file:${path}`, "stale");
    const again = run();
    assert.equal(again.skipped.length, 0);
    assert.equal(logs.filter((l) => /skipped/.test(l)).length, 3);
    assert.equal(store.sales.posts().length, 0);
  });
});

test("invalid fields are skipped, valid records beside them still import", () => {
  withWow(({ store, write, run }) => {
    write("ACC1", salesFile({
      posts: [post({ id: "bad1", character: "" }), post({ id: "bad2", qty: 0 }), post({ id: "bad3", unitPrice: "x" }), post({ id: "ok" })],
      mail: [mail({ kind: "weird" }), mail({ count: 0 }), mail({ money: "lots" }), mail({ character: "" }), mail({ sentAt: "soon" }), mail()],
      owned: [owned({ character: "" }), owned({ items: [{ id: 1, itemID: 5, qty: 0, status: 0 }, { id: 2, itemID: 6, qty: 3, status: 0 }] })],
    }));
    const r = run();
    assert.deepEqual(store.sales.posts().map((p) => p.postId), ["ok"]);
    assert.equal(store.sales.mail().length, 1);
    assert.equal(r.sales.owned, 1);
    assert.equal(store.sales.owned()[0].items.length, 1);
    assert.ok(r.skipped.length >= 8);
  });
});

test("equal mails sent at once stay separate entries", () => {
  withWow(({ store, write, run }) => {
    write("ACC1", salesFile({ mail: [mail(), mail(), mail()] }));
    assert.equal(run().sales.mail, 3);
    assert.equal(store.sales.mail().length, 3);
  });
});

test("a locked database while saving the record is thrown", () => {
  withWow(({ store, write, run }) => {
    write("ACC1", salesFile({ posts: [post()] }));
    store.sales.savePost = () => {
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    };
    assert.throws(() => run(), /locked/);
  });
});

// ---- Suffix names (WOWFOREVERMCP_DB.suffixes)

const SUFFIX_FILE = String.raw`WOWFOREVERMCP_DB = {
	["version"] = 2,
	["scans"] = {
	},
	["suffixes"] = {
		["12718"] = {
			["name"] = "of the Defender",
			["item"] = 9897,
			["stats"] = {
				["Stamina"] = 5,
				["Defense"] = 3,
			},
		},
		["12701.12742"] = {
			["name"] = "of the Bear",
			["item"] = 2077,
			["stats"] = {
			},
		},
		["bad key"] = {
			["name"] = "of Nothing",
		},
	},
}
`;

test("suffix names in a save file are stored once and survive another read", () => {
  withWow(({ store, write, run }) => {
    const path = write("ACC1", SUFFIX_FILE);
    assert.equal(run().suffixNames, 2);
    const t = loadSuffixes(store);
    assert.deepEqual(t.get("12718"), { name: "of the Defender", item: 9897, stats: { Stamina: 5, Defense: 3 } });
    assert.equal(t.get("12701.12742")?.name, "of the Bear");
    assert.equal(t.has("bad key"), false);
    store.setMeta(`game_file:${path}`, "stale");
    assert.equal(run().suffixNames, undefined);
  });
});

test("a file already read as f3 is read again once for its suffix names", () => {
  withWow(({ store, wowDir, write, run }) => {
    const path = write("ACC1", SUFFIX_FILE);
    const st = statSync(path);
    store.setMeta(`game_file:${path}`, `${st.mtimeMs}:${st.size}:f3`);
    assert.equal(changedSaveFiles(store, wowDir).changed.length, 1);
    assert.equal(run().suffixNames, 2);
    assert.equal(changedSaveFiles(store, wowDir).changed.length, 0);
  });
});

// ---- bags and bank ----

const inv = (over: Record<string, unknown> = {}) => ({
  character: "Zug", location: "bags", at: END_S - 60, faction: "Horde", region: "us", ruleset: "normal", data: "2840|25;9000:12701.12742|1", ...over,
});

test("imports bags and bank into the character's faction house", () => {
  withWow(({ store, write, run }) => {
    const path = write("ACC1", salesFile({ inventory: [inv(), inv({ location: "bank", data: "2841|3" })] }));
    const r = run();
    assert.equal(r.inventory, 2);
    const v = store.sales.inventory();
    assert.deepEqual(v.map((x) => [x.account, x.character, x.location, x.house]), [["ACC1", "Zug", "bags", 114], ["ACC1", "Zug", "bank", 114]]);
    assert.equal(v[0].atMs, (END_S - 60) * 1000);
    assert.deepEqual(v[0].items.map((i) => [i.itemKey, i.count]), [["2840", 25], ["9000:12701.12742", 1]]);
    store.setMeta(`game_file:${path}`, "stale");
    assert.equal(run().inventory, 0);
    assert.equal(store.sales.inventory().length, 2);
  });
});

test("a newer file's snapshot replaces the bags; an older one doesn't", () => {
  withWow(({ store, write, run }) => {
    const path = write("ACC1", salesFile({ inventory: [inv()] }));
    assert.equal(run().inventory, 1);
    write("ACC1", salesFile({ inventory: [inv({ at: END_S + 100, data: "2841|7" })] }));
    assert.equal(run().inventory, 1);
    assert.deepEqual(store.sales.inventory()[0].items.map((i) => [i.itemKey, i.count]), [["2841", 7]]);
    write("ACC1", salesFile({ inventory: [inv({ at: END_S - 500, data: "2842|1" })] }));
    store.setMeta(`game_file:${path}`, "stale");
    assert.equal(run().inventory, 0);
    assert.deepEqual(store.sales.inventory()[0].items.map((i) => i.itemKey), ["2841"]);
  });
});

test("a bad inventory record is skipped with its reason; the file's other records still import", () => {
  withWow(({ store, write, run }) => {
    const noAt: Record<string, unknown> = inv();
    delete noAt.at;
    write("ACC1", salesFile({ inventory: [inv({ location: "mail" }), noAt, inv({ character: "Orcy", faction: "Orc" }), inv({ location: "bank" })], posts: [post()] }));
    const r = run();
    assert.equal(r.inventory, 1);
    assert.equal(r.sales.posts, 1);
    assert.deepEqual(store.sales.inventory().map((x) => x.location), ["bank"]);
    assert.equal(r.skipped.filter((k) => k.scanId.startsWith("inventory:")).length, 3);
    assert.ok(r.skipped.some((k) => k.scanId === "inventory:Zug:mail" && k.reason === "inventory record is incomplete; not imported"));
    assert.ok(r.skipped.some((k) => /faction/.test(k.reason)));
  });
});

test("a file already read as f4 is read again once", () => {
  withWow(({ store, wowDir, write, run }) => {
    const path = write("ACC1", salesFile({ inventory: [inv()] }));
    const st = statSync(path);
    store.setMeta(`game_file:${path}`, `${st.mtimeMs}:${st.size}:f4`);
    assert.equal(changedSaveFiles(store, wowDir).changed.length, 1);
    assert.equal(run().inventory, 1);
    assert.equal(run().inventory, 0);
    assert.equal(changedSaveFiles(store, wowDir).changed.length, 0);
  });
});
