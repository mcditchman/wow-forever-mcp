import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EverlookDb,
  EverlookHttpError,
  everlookThrottle,
  markdownToPage,
  parseRetryAfter,
  resetEverlookThrottle,
  USER_AGENT,
  zoneIdByName,
  type ZoneRow,
} from "./everlook.js";

test("parseRetryAfter handles delta-seconds", () => {
  assert.equal(parseRetryAfter("30"), 30_000);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter("99999"), 600_000);
});

test("parseRetryAfter handles HTTP dates, clamped to [0, 10 min]", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:01:00 GMT", now), 60_000);
  assert.equal(parseRetryAfter("Wed, 31 Dec 2025 23:00:00 GMT", now), 0);
  assert.equal(parseRetryAfter("Thu, 01 Jan 2026 05:00:00 GMT", now), 600_000);
});

test("parseRetryAfter ignores missing or garbage values", () => {
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter("soon"), undefined);
});

interface Call {
  url: string;
  headers: Record<string, string>;
  at: number;
}

/** Replace global fetch for one test; `respond` gets the URL and call index. */
async function withFetch(respond: (url: string, i: number) => Response, fn: (calls: Call[]) => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  const saved = { ...everlookThrottle };
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) }, at: Date.now() });
    return respond(String(url), calls.length - 1);
  }) as typeof fetch;
  resetEverlookThrottle();
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = real;
    Object.assign(everlookThrottle, saved);
    resetEverlookThrottle();
  }
}

const md = (body = "# Hogger\n\n- Page: https://everlookdb.com/npc/448/hogger\n\nLevel 11") => new Response(body, { status: 200 });
const tmp = () => mkdtempSync(join(tmpdir(), "everlook-"));

test("page fetches /{type}/{id}.md with User-Agent and X-API-Key", () =>
  withFetch(
    () => md(),
    async (calls) => {
      const p = await new EverlookDb(tmp(), "k").page("npc", 448);
      assert.equal(calls[0].url, "https://everlookdb.com/npc/448.md");
      assert.equal(calls[0].headers["User-Agent"], USER_AGENT);
      assert.equal(calls[0].headers["X-API-Key"], "k");
      assert.equal(p.title, "Hogger");
      assert.equal(p.url, "https://everlookdb.com/npc/448/hogger");
    },
  ));

test("no key header when unset; key never echoed in errors", () =>
  withFetch(
    () => new Response("boom", { status: 500 }),
    async (calls) => {
      await assert.rejects(new EverlookDb(tmp()).page("npc", 1));
      assert.equal("X-API-Key" in calls[0].headers, false);
      await assert.rejects(new EverlookDb(tmp(), "secret").page("npc", 1), (e: Error) => !e.message.includes("secret"));
    },
  ));

test("markdownToPage takes the title, related links and truncates", () => {
  const text =
    "# Hogger\n\nDrops [Linen Cloth](https://everlookdb.com/item/2589/linen-cloth) in [Elwynn Forest](https://everlookdb.com/zone/1429/elwynn-forest). " +
    "Again [Linen Cloth](https://everlookdb.com/item/2589/linen-cloth).";
  const p = markdownToPage(text, "https://everlookdb.com/npc/448/hogger", 10_000);
  assert.equal(p.source, "EverlookDB");
  assert.equal(p.title, "Hogger");
  assert.deepEqual(p.related, [
    { type: "item", id: 2589, name: "Linen Cloth" },
    { type: "zone", id: 1429, name: "Elwynn Forest" },
  ]);
  assert.equal(p.truncated, undefined);
  const short = markdownToPage(text, "u", 20);
  assert.equal(short.truncated, true);
  assert.ok(short.text.startsWith(text.slice(0, 20)));
});

const CROWD = {
  id: 1731,
  kind: "mining",
  name: "Copper Vein",
  loot: { mining: { items: [{ id: 2770, drops: 5, qty: 7, rate: 1 }], money: null, n: 5 } },
  positions: [{ map: 1426, map_name: "Dun Morogh", cells: [[440, 540, 1]], unknown: 0 }, { map: 189, cells: [], unknown: 3 }],
};
const BASE = { id: 1731, name: "Copper Vein", at: [[1412, 1, 2], [1412, 3, 4], [1411, 5, 6]], at_zones: ["Mulgore", "Mulgore", "Durotar"], source: "classic-db (CMaNGOS, GPL-3.0)" };

test("object page combines crowd and base JSON", () =>
  withFetch(
    (url) => new Response(JSON.stringify(url.includes("/crowd/") ? CROWD : BASE), { status: 200 }),
    async (calls) => {
      const p = await new EverlookDb(tmp()).page("object", 1731);
      assert.deepEqual(
        calls.map((c) => c.url).sort(),
        ["https://everlookdb.com/api/v1/base/object/1731", "https://everlookdb.com/api/v1/crowd/object/1731"],
      );
      assert.equal(p.url, "https://everlookdb.com/api/v1/crowd/object/1731"); // objects have no page
      assert.equal(p.title, "Copper Vein");
      for (const s of ["Copper Vein", "Dun Morogh", "Mulgore", "Durotar"]) assert.match(p.text, new RegExp(s));
      assert.deepEqual(p.related, [{ type: "item", id: 2770, name: "item 2770" }]);
    },
  ));

test("404 says EverlookDB has no npc 1", () =>
  withFetch(
    () => new Response("", { status: 404 }),
    async () => {
      await assert.rejects(new EverlookDb(tmp()).page("npc", 1), (e: EverlookHttpError) => e.status === 404 && e.message === "EverlookDB has no npc 1.");
    },
  ));

test("non-OK statuses become EverlookHttpError", () =>
  withFetch(
    () => new Response("Just a moment...", { status: 403 }),
    async () => {
      await assert.rejects(
        new EverlookDb(tmp()).page("npc", 1),
        (e: EverlookHttpError) => e instanceof EverlookHttpError && e.status === 403 && e.message === "EverlookDB returned 403 for npc 1.",
      );
    },
  ));

test("a 429 holds later requests until Retry-After", () =>
  withFetch(
    (_u, i) => (i === 0 ? new Response("", { status: 429, headers: { "retry-after": "0.4" } }) : md()),
    async (calls) => {
      const db = new EverlookDb(tmp());
      await assert.rejects(db.page("quest", 1), (e: EverlookHttpError) => e.status === 429 && e.retryAfterMs === 400);
      await db.page("quest", 2);
      assert.ok(calls[1].at - calls[0].at >= 380, `second request started ${calls[1].at - calls[0].at} ms after the 429`);
    },
  ));

test("a 429 without Retry-After uses the default cool-down", () =>
  withFetch(
    (_u, i) => (i === 0 ? new Response("", { status: 429 }) : md()),
    async (calls) => {
      everlookThrottle.coolDownMs = 300;
      const db = new EverlookDb(tmp());
      await assert.rejects(db.page("quest", 1));
      await db.page("quest", 2);
      assert.ok(calls[1].at - calls[0].at >= 280, `waited ${calls[1].at - calls[0].at} ms`);
    },
  ));

test("pages are cached on disk", () =>
  withFetch(
    () => md(),
    async (calls) => {
      const dir = tmp();
      await new EverlookDb(dir).page("quest", 65);
      const again = await new EverlookDb(dir).page("quest", 65);
      assert.equal(calls.length, 1);
      assert.equal(again.title, "Hogger");
    },
  ));

test("table downloads /downloads/{name}.json once and returns its data rows", () =>
  withFetch(
    () => new Response(JSON.stringify({ build: "x", data: [{ id: 1, name: "A" }] }), { status: 200 }),
    async (calls) => {
      const dir = tmp();
      assert.deepEqual(await new EverlookDb(dir).table("items"), [{ id: 1, name: "A" }]);
      assert.deepEqual(await new EverlookDb(dir).table("items"), [{ id: 1, name: "A" }]);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://everlookdb.com/downloads/items.json");
    },
  ));

test("zoneIdByName matches case-insensitively and ignores a leading 'The'", () => {
  const zones = [
    { id: 1429, name: "Elwynn Forest" },
    { id: 1413, name: "The Barrens" },
  ] as ZoneRow[];
  assert.equal(zoneIdByName(zones, "elwynn forest"), 1429);
  assert.equal(zoneIdByName(zones, "Barrens"), 1413);
  assert.equal(zoneIdByName(zones, "Deadmines"), undefined);
});

test("User-Agent names the repository", () => {
  assert.equal(USER_AGENT, "wow-forever-mcp/0.1 (+https://github.com/mcditchman/wow-forever-mcp)");
});

// ---------- final-review fixes ----------

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });

test("a table with an unexpected shape throws and is not cached", () =>
  withFetch(
    (_u, i) => (i === 0 ? json({ build: "x", rows: [{ id: 1 }] }) : json({ build: "x", data: [{ id: 1, name: "A" }] })),
    async (calls) => {
      const dir = tmp();
      await assert.rejects(new EverlookDb(dir).table("items"), /EverlookDB returned an unexpected response for the items table/);
      assert.deepEqual(await new EverlookDb(dir).table("items"), [{ id: 1, name: "A" }]);
      assert.equal(calls.length, 2);
    },
  ));

test("an empty table is not cached", () =>
  withFetch(
    () => json({ build: "x", data: [] }),
    async (calls) => {
      const dir = tmp();
      await assert.rejects(new EverlookDb(dir).table("zones"), /unexpected response for the zones table/);
      await assert.rejects(new EverlookDb(dir).table("zones"));
      assert.equal(calls.length, 2);
    },
  ));

test("a network failure names EverlookDB", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  resetEverlookThrottle();
  try {
    await assert.rejects(new EverlookDb(tmp()).page("npc", 1), (e: Error) => e.message === "Could not reach EverlookDB for npc 1 (fetch failed).");
  } finally {
    globalThis.fetch = real;
  }
});

test("an HTML page instead of Markdown is an error and is not cached", () =>
  withFetch(
    (_u, i) =>
      i === 0
        ? new Response("<!doctype html><title>Just a moment...</title>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })
        : new Response("# Hogger", { status: 200, headers: { "content-type": "text/markdown" } }),
    async (calls) => {
      const dir = tmp();
      await assert.rejects(new EverlookDb(dir).page("npc", 448), /EverlookDB returned an unexpected response for npc 448/);
      assert.equal((await new EverlookDb(dir).page("npc", 448)).title, "Hogger");
      assert.equal(calls.length, 2);
    },
  ));

test("HTML on a JSON endpoint is an error, not a JSON parse failure", () =>
  withFetch(
    () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }),
    async () => {
      await assert.rejects(new EverlookDb(tmp()).table("spells"), /EverlookDB returned an unexpected response for the spells table/);
      await assert.rejects(new EverlookDb(tmp()).page("object", 1731), /EverlookDB returned an unexpected response for object 1731/);
    },
  ));

test("a long cool-down fails fast instead of hanging the tool call", () =>
  withFetch(
    (_u, i) => (i === 0 ? new Response("", { status: 429, headers: { "retry-after": "120" } }) : md()),
    async (calls) => {
      const db = new EverlookDb(tmp());
      await assert.rejects(db.page("quest", 1));
      const t = Date.now();
      await assert.rejects(db.page("quest", 2), /EverlookDB is rate-limiting; try again in about 120 s\./);
      assert.ok(Date.now() - t < 1000);
      assert.equal(calls.length, 1);
    },
  ));

test("same-site redirects are followed with the key; other sites are refused", () =>
  withFetch(
    (url) =>
      url.endsWith("/npc/1.md")
        ? new Response("", { status: 301, headers: { location: "/npc/2.md" } })
        : url.endsWith("/npc/3.md")
          ? new Response("", { status: 302, headers: { location: "https://elsewhere.example/steal" } })
          : md(),
    async (calls) => {
      const db = new EverlookDb(tmp(), "k");
      assert.equal((await db.page("npc", 1)).title, "Hogger");
      assert.equal(calls[1].url, "https://everlookdb.com/npc/2.md");
      assert.equal(calls[1].headers["X-API-Key"], "k");
      await assert.rejects(db.page("npc", 3), /EverlookDB redirected npc 3 to another site/);
      assert.ok(!calls.some((c) => c.url.startsWith("https://elsewhere.example")));
    },
  ));

// ---------- extras: more tables, server status ----------

test("table accepts npcs, quests and enchants", () =>
  withFetch(
    () => json({ build: "x", data: [{ id: 1, name: "A" }] }),
    async (calls) => {
      const db = new EverlookDb(tmp());
      assert.deepEqual(await db.table("npcs"), [{ id: 1, name: "A" }]);
      assert.deepEqual(await db.table("quests"), [{ id: 1, name: "A" }]);
      assert.deepEqual(await db.table("enchants"), [{ id: 1, name: "A" }]);
      assert.deepEqual(
        calls.map((c) => c.url),
        ["npcs", "quests", "enchants"].map((n) => `https://everlookdb.com/downloads/${n}.json`),
      );
    },
  ));

test("status fetches /api/v1/status without caching", () =>
  withFetch(
    (_u, i) => (i < 2 ? json({ pill: { kind: "up" }, regions: [] }) : new Response("", { status: 503 })),
    async (calls) => {
      const db = new EverlookDb(tmp());
      assert.deepEqual(await db.status(), { pill: { kind: "up" }, regions: [] });
      await db.status();
      assert.deepEqual(calls.map((c) => c.url), ["https://everlookdb.com/api/v1/status", "https://everlookdb.com/api/v1/status"]);
      await assert.rejects(db.status(), (e: EverlookHttpError) => e.message === "EverlookDB returned 503 for server status.");
    },
  ));
