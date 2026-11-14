import { test } from "node:test";
import assert from "node:assert/strict";
import { BlizzardClient } from "./blizzard.js";

const LM = "Sat, 14 Nov 2026 17:17:39 GMT";

function makeFake(dataRes: () => Response) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fakeFetch = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push({ url, headers: { ...(init?.headers ?? {}) } });
    if (url.startsWith("https://oauth.battle.net/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
    }
    return dataRes();
  }) as typeof fetch;
  return { calls, fakeFetch };
}

test("getIfModified returns notModified on 304 and sends If-Modified-Since", async () => {
  const { calls, fakeFetch } = makeFake(() => new Response(null, { status: 304 }));
  const client = new BlizzardClient("id", "secret", "us", "en_US", 60_000, fakeFetch);
  const r = await client.getIfModified("/data/wow/auctions/commodities", "dynamic", Date.parse(LM));
  assert.deepEqual(r, { notModified: true });
  const dataCall = calls.find((c) => c.url.includes("api.blizzard.com"))!;
  assert.equal(dataCall.headers["If-Modified-Since"], LM);
  assert.equal(dataCall.headers.Authorization, "Bearer tok");
  assert.ok(dataCall.url.includes("namespace=dynamic-forever-us"));
});

test("getIfModified returns data and parsed Last-Modified on 200", async () => {
  const { calls, fakeFetch } = makeFake(
    () => new Response(JSON.stringify({ auctions: [1] }), { status: 200, headers: { "Last-Modified": LM } }),
  );
  const client = new BlizzardClient("id", "secret", "us", "en_US", 60_000, fakeFetch);
  const r = await client.getIfModified("/data/wow/auctions/commodities", "dynamic");
  assert.deepEqual(r, { notModified: false, data: { auctions: [1] }, lastModified: Date.parse(LM) });
  const dataCall = calls.find((c) => c.url.includes("api.blizzard.com"))!;
  assert.equal(dataCall.headers["If-Modified-Since"], undefined);
});
