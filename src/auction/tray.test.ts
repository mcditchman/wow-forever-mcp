import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleStatus } from "./schedule.js";
import { backgroundJobStatus, nextPricesExpected, noteTrayRunEnd, noteTrayRunStart, gameImportSummary, rotateLog, startWindowsCollection, trayActive, trayFresh, traySummary, withTrayStandDown } from "./tray.js";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 1, 12);
const metaStore = () => {
  const meta = new Map<string, string>();
  return { meta, getMeta: (k: string) => meta.get(k), setMeta: (k: string, v: string) => void meta.set(k, v) };
};

test("trayFresh: within 2×interval+5 min, not stale, not far future", () => {
  const s = metaStore();
  noteTrayRunStart(s, 15, T0);
  assert.equal(trayFresh(s, T0 + 35 * MIN - 1), true);
  assert.equal(trayFresh(s, T0 + 35 * MIN + 1), false);
  assert.equal(trayFresh(s, T0 - 6 * MIN), false); // heartbeat 6 min in the future
  assert.equal(trayFresh(metaStore(), T0), false);
});

test("trayActive: a run where everything failed doesn't stand the server down", () => {
  const s = metaStore();
  noteTrayRunStart(s, 15, T0);
  assert.equal(trayActive(s, T0 + MIN), true); // first run in flight
  noteTrayRunEnd(s, traySummary([{ house: 1, endpoint: "main", status: "error", error: "401" }], undefined, T0 + MIN));
  assert.equal(trayActive(s, T0 + 2 * MIN), false);
  noteTrayRunEnd(s, traySummary([{ house: 1, endpoint: "main", status: "unchanged" }], T0, T0 + 3 * MIN));
  assert.equal(trayActive(s, T0 + 4 * MIN), true);
});

test("withTrayStandDown skips while the tray is active, logs once per stretch, resumes", async () => {
  const s = metaStore();
  const logs: string[] = [];
  let runs = 0;
  let now = T0;
  const run = withTrayStandDown(s, async () => void runs++, (m) => logs.push(m), () => now);
  await run();
  assert.equal(runs, 1);
  noteTrayRunStart(s, 15, now);
  await run();
  await run();
  assert.equal(runs, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /paused/);
  now += 40 * MIN; // heartbeat stale
  await run();
  assert.equal(runs, 2);
  assert.match(logs[1], /resumed/);
});

test("traySummary counts duplicate as unchanged and keeps the first error", () => {
  const r = traySummary(
    [
      { house: 1, endpoint: "main", status: "new" },
      { house: 1, endpoint: "commodities", status: "duplicate" },
      { house: 2, endpoint: "main", status: "error", error: "a" },
      { house: 2, endpoint: "commodities", status: "error", error: "b" },
    ],
    T0,
    T0 + 1000,
  );
  assert.deepEqual(r, { finishedAt: new Date(T0 + 1000).toISOString(), newest: new Date(T0).toISOString(), new: 1, unchanged: 1, errors: 2, error: "a" });
});

test("backgroundJobStatus: win32 reports the tray, others the schedule", () => {
  const s = metaStore();
  assert.equal(backgroundJobStatus("linux", s, T0).note, scheduleStatus(s, T0).note);
  const off = backgroundJobStatus("win32", s, T0);
  assert.equal(off.status, "off");
  assert.match(String(off.note), /npm run tray/);
  noteTrayRunStart(s, 15, T0);
  const on = backgroundJobStatus("win32", s, T0 + MIN);
  assert.equal(on.status, "on");
  assert.equal(on.via, "tray app");
  assert.equal(on.every, "15 min");
  assert.equal(on.last_error, undefined);
  s.setMeta("schedule_state", "on");
  assert.match(String(backgroundJobStatus("win32", s, T0 + MIN).legacy_task), /npm run unschedule/);
});

test("trayStatus shows the last error only when the last run failed", () => {
  const s = metaStore();
  noteTrayRunStart(s, 15, T0);
  noteTrayRunEnd(s, traySummary([{ house: 1, endpoint: "main", status: "error", error: "401 Unauthorized" }], undefined, T0 + MIN));
  const st = backgroundJobStatus("win32", s, T0 + 2 * MIN);
  assert.equal(st.status, "on");
  assert.equal(st.last_error, "401 Unauthorized");
  assert.equal(st.last_check, new Date(T0 + MIN).toISOString());
});

test("trayStatus says Blizzard publishes hourly and when the next prices are expected", () => {
  const s = metaStore();
  noteTrayRunStart(s, 15, T0);
  noteTrayRunEnd(s, traySummary([{ house: 1, endpoint: "main", status: "unchanged" }], T0 - 20 * MIN, T0 + MIN));
  const st = backgroundJobStatus("win32", s, T0 + 2 * MIN);
  assert.equal(st.blizzard_publishes, "new auction data about once an hour");
  assert.equal(st.next_prices_expected, new Date(T0 + 40 * MIN).toISOString());
  assert.equal(nextPricesExpected(T0, T0 + 30 * MIN), T0 + 60 * MIN);
  assert.equal(nextPricesExpected(T0, T0 + 61 * MIN), undefined, "overdue: due any minute");
  assert.equal(nextPricesExpected(undefined, T0), undefined);
});

test("rotateLog renames an oversized log and ignores a missing one", () => {
  const dir = mkdtempSync(join(tmpdir(), "tray-"));
  const p = join(dir, "collect.log");
  writeFileSync(p, "01234567890");
  rotateLog(p, 10);
  assert.equal(existsSync(`${p}.1`), true);
  assert.equal(existsSync(p), false);
  assert.doesNotThrow(() => rotateLog(join(dir, "missing.log"), 10));
});

test("startWindowsCollection launches the tray and leaves collecting to it", async () => {
  const logs: string[] = [];
  let server = 0;
  const via = await startWindowsCollection(async () => true, () => void server++, (m) => logs.push(m));
  assert.equal(via, "tray");
  assert.equal(server, 0, "the server never collects out of sight");
  assert.match(logs.join("\n"), /tray app/);
});

test("startWindowsCollection falls back to the server's collector if the tray can't start", async () => {
  const launches = [async () => false, async () => Promise.reject(new Error("no powershell"))];
  for (const launch of launches) {
    const logs: string[] = [];
    let server = 0;
    const via = await startWindowsCollection(launch, () => void server++, (m) => logs.push(m));
    assert.equal(via, "server");
    assert.equal(server, 1);
    assert.match(logs.join("\n"), /couldn't start the tray app/);
  }
});

test("gameImportSummary: faction capitalised, age in minutes", () => {
  const r = {
    imported: [{ house: { id: 114, name: "blackwater", faction: "horde" as const, set: 1, ruleset: null }, scanId: "s1", atMs: T0 - 2 * MIN, auctions: 190944, character: "Bob" }],
    skipped: [{ scanId: "s2", reason: "incomplete" }],
    captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0,
  };
  const s = gameImportSummary(r, T0);
  assert.deepEqual(s.imported, [{ faction: "Horde", house: 114, auctions: 190944, ageMin: 2 }]);
  assert.deepEqual(s.skipped, [{ reason: "incomplete" }]);
  assert.ok(!("lines" in s));
  assert.deepEqual(s.captures, []);
});

test("gameImportSummary: captures carry faction, house, items, age, partial and the gear versions not matched", () => {
  const house = { id: 114, name: "blackwater", faction: "horde" as const, set: 1, ruleset: null };
  const r = {
    imported: [],
    skipped: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0,
    captures: [
      { house, captureId: "c1", atMs: T0 - 3 * MIN, items: 1234, coverage: "partial" as const, setAside: 9, gearSetAside: 7, character: "Bob" },
      { house, captureId: "c2", atMs: T0 - 1 * MIN, items: 50, coverage: "full" as const, setAside: 2, gearSetAside: 0, character: "Bob" },
    ],
  };
  assert.deepEqual(gameImportSummary(r, T0).captures, [
    { faction: "Horde", house: 114, items: 1234, ageMin: 3, partial: true, gearNotMatched: 7 },
    { faction: "Horde", house: 114, items: 50, ageMin: 1, partial: false, gearNotMatched: 0 },
  ]);
});

test("gameImportSummary has sales counts", () => {
  const r = { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 3, mail: 5, owned: 2, characters: 1 }, inventory: 4 };
  assert.deepEqual(gameImportSummary(r, T0).sales, { posts: 3, mail: 5 });
});

test("gameImportSummary has the inventory snapshot count", () => {
  const r = { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 4 };
  assert.equal(gameImportSummary(r, T0).inventory, 4);
});
