import { test } from "node:test";
import assert from "node:assert/strict";
import { EverlookHttpError, type FanPage, type ZoneRow } from "./everlook.js";
import { zoneFanPage } from "./zoneGuide.js";

const ZONES = [{ id: 1429, name: "Elwynn Forest", min_level: 1, max_level: 14, faction: "alliance", continent: "Eastern Kingdoms" }] as ZoneRow[];
const PAGE = { source: "EverlookDB", url: "https://everlookdb.com/zone/1429/elwynn-forest", text: "# Elwynn Forest", related: [], note: "n" } as FanPage;

function fakeDb(page: (type: string, id: number) => Promise<FanPage>) {
  const calls: [string, number, number | undefined][] = [];
  return {
    calls,
    db: {
      table: async (_name: "zones") => ZONES,
      page: async (type: string, id: number, maxChars?: number) => {
        calls.push([type, id, maxChars]);
        return page(type, id);
      },
    } as any,
  };
}

test("maps a quest-index zone name to the EverlookDB page", async () => {
  const { db, calls } = fakeDb(async () => PAGE);
  assert.deepEqual(await zoneFanPage(db, "Elwynn Forest", 1500), PAGE);
  assert.deepEqual(calls, [["zone", 1429, 1500]]);
});

test("unknown zone gives fan_db error", async () => {
  const { db, calls } = fakeDb(async () => PAGE);
  assert.deepEqual(await zoneFanPage(db, "Deadmines", 1500), { error: 'EverlookDB has no zone named "Deadmines".' });
  assert.equal(calls.length, 0);
});

test("page errors become { error }", async () => {
  const { db } = fakeDb(async () => {
    throw new EverlookHttpError("EverlookDB returned 503 for zone 1429.", 503);
  });
  assert.deepEqual(await zoneFanPage(db, "Elwynn Forest", 1500), { error: "EverlookDB returned 503 for zone 1429." });
});

test("a failed zones download becomes { error }", async () => {
  const db = { table: async () => Promise.reject(new Error("EverlookDB returned 500 for the zones table.")), page: async () => PAGE } as any;
  assert.deepEqual(await zoneFanPage(db, "Elwynn Forest", 1500), { error: "EverlookDB returned 500 for the zones table." });
});
