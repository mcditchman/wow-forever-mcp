import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FanDb, FanDbHttpError, fanDbThrottle, parseRetryAfter, resetFanDbThrottle, USER_AGENT } from "./fandb.js";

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

test("FanDbHttpError carries status and retryAfterMs", () => {
  const e = new FanDbHttpError("x", 429, 5000);
  assert.ok(e instanceof Error);
  assert.equal(e.status, 429);
  assert.equal(e.retryAfterMs, 5000);
});

/** Replace global fetch for one test; `respond` gets the call index. Records each request's start time. */
async function withFetch(respond: (i: number) => Response, fn: (starts: number[]) => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  const saved = { ...fanDbThrottle };
  const starts: number[] = [];
  let i = 0;
  globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
    starts.push(Date.now());
    assert.equal((init?.headers as Record<string, string>)["User-Agent"], USER_AGENT);
    return respond(i++);
  }) as typeof fetch;
  fanDbThrottle.crawlDelayMs = 10;
  resetFanDbThrottle();
  try {
    await fn(starts);
  } finally {
    globalThis.fetch = real;
    Object.assign(fanDbThrottle, saved);
    resetFanDbThrottle();
  }
}

const page = () => new Response("<main><h1>X</h1>text</main>", { status: 200 });
const tmp = () => mkdtempSync(join(tmpdir(), "fandb-"));

test("a 429 holds every queued and later ZugZugDB request until Retry-After has passed", () =>
  withFetch(
    (i) => (i === 0 ? new Response("", { status: 429, headers: { "retry-after": "0.4" } }) : page()),
    async (starts) => {
      const db = new FanDb(tmp());
      // Both requests are queued before the 429 arrives; the second must still wait out the cool-down.
      const [a, b] = await Promise.allSettled([db.page("quest", 1), db.page("quest", 2)]);
      assert.equal(a.status, "rejected");
      assert.equal(((a as PromiseRejectedResult).reason as FanDbHttpError).status, 429);
      assert.equal(b.status, "fulfilled");
      assert.ok(starts[1] - starts[0] >= 380, `second request started ${starts[1] - starts[0]} ms after the 429`);
      // Once the cool-down is over, the next request only waits the crawl delay.
      await db.page("quest", 3);
      assert.ok(starts[2] - starts[1] < 300, `third request waited ${starts[2] - starts[1]} ms`);
    },
  ));

test("a 429 without Retry-After uses the default cool-down, also for sitemaps", () =>
  withFetch(
    (i) => (i === 0 ? new Response("", { status: 429 }) : new Response("<urlset/>", { status: 200 })),
    async (starts) => {
      fanDbThrottle.coolDownMs = 300;
      const db = new FanDb(tmp());
      await assert.rejects(db.sitemap("https://zugzugdb.com/sitemap-index.xml"), (e: FanDbHttpError) => e.status === 429 && e.retryAfterMs === undefined);
      await db.sitemap("https://zugzugdb.com/sitemap-item-1.xml");
      assert.ok(starts[1] - starts[0] >= 280, `waited ${starts[1] - starts[0]} ms`);
    },
  ));

test("User-Agent is honest and names the repository", () => {
  assert.equal(USER_AGENT, "wow-forever-mcp/0.1 (+https://github.com/mcditchman/wow-forever-mcp; on-demand lookups, 2s spacing)");
});
