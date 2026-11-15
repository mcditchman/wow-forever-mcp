import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { AuctionStore } from "./store.js";
import { collectOnce, startCollector, WorkerCollector } from "./collector.js";
import type { AuctionConfig } from "./config.js";

const cfg: AuctionConfig = { dbPath: "", houses: [110], hourlyDays: 14, dailyDays: 365, pollMinutes: 60, collect: true, wowDir: "" };

function withStore(fn: (store: AuctionStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "auction-collector-"));
  const store = new AuctionStore(join(dir, "auction.db"));
  return fn(store).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

const listing = (id: number, itemId: number, buyout: number) => ({ id, item: { id: itemId }, buyout, quantity: 1, time_left: "LONG" });

test("new then unchanged, sending ifModifiedSince", () =>
  withStore(async (store) => {
    const seen: (number | undefined)[] = [];
    let call = 0;
    const api = {
      getIfModified: async (path: string, _ns: string, since?: number) => {
        seen.push(since);
        if (path.endsWith("/commodities")) return { notModified: true as const };
        return call++ === 0
          ? { notModified: false as const, data: { auctions: [listing(1, 5, 100)] }, lastModified: 1000 }
          : { notModified: true as const };
      },
    } as any;
    const r1 = await collectOnce(api, store, [110], cfg);
    assert.deepEqual(r1.map((r) => [r.house, r.endpoint, r.status]), [[110, "main", "new"], [110, "commodities", "unchanged"]]);
    const r2 = await collectOnce(api, store, [110], cfg);
    assert.equal(r2[0].status, "unchanged");
    assert.equal(seen[2], 1000);
  }));

test("error on one house does not stop others", () =>
  withStore(async (store) => {
    const api = {
      getIfModified: async (path: string) => {
        if (path.includes("/113")) throw new Error("boom");
        return { notModified: false as const, data: { auctions: [listing(1, 5, 100)] }, lastModified: 1000 };
      },
    } as any;
    const r = await collectOnce(api, store, [110, 113], cfg);
    const by = (h: number, e: string) => r.find((x) => x.house === h && x.endpoint === e)!;
    assert.equal(by(110, "main").status, "new");
    assert.equal(by(113, "main").status, "error");
    assert.equal(by(113, "main").error, "boom");
  }));

test("missing auctions array is new with zero items; same lastModified is duplicate", () =>
  withStore(async (store) => {
    const api = {
      getIfModified: async () => ({ notModified: false as const, data: { auctions: undefined }, lastModified: 2000 }),
    } as any;
    const r = await collectOnce(api, store, [110], cfg);
    assert.equal(r[0].status, "new");
    const r2 = await collectOnce(api, store, [110], cfg);
    assert.equal(r2[0].status, "duplicate");
  }));

test("startCollector runs immediately, skips overlapping ticks, stops", async () => {
  let calls = 0;
  let release!: () => void;
  const run = () => {
    calls++;
    return new Promise<void>((res) => (release = res));
  };
  const stop = startCollector(run, 0.0005); // 30 ms
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls, 1);
  release();
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(calls >= 2);
  stop();
  release();
});

/** An eval'd worker that answers each "collect" with the next behaviour in `script`. */
function fakeWorker(script: ("ok" | "error" | "crash" | "exit")[]) {
  return new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     let n = 0;
     parentPort.on("message", (m) => {
       const what = workerData[n++] ?? "ok";
       if (what === "crash") throw new Error("boom");
       if (what === "exit") process.exit(3);
       if (what === "error") return parentPort.postMessage({ type: "error", id: m.id, message: "no network" });
       parentPort.postMessage({ type: "done", id: m.id, results: [{ house: 110, endpoint: "main", status: "new" }] });
     });`,
    { eval: true, workerData: script },
  );
}

test("WorkerCollector reuses one worker and relays results and errors", async () => {
  let spawned = 0;
  const c = new WorkerCollector(() => (spawned++, fakeWorker(["ok", "error", "ok"])));
  assert.deepEqual(await c.run(), [{ house: 110, endpoint: "main", status: "new" }]);
  await assert.rejects(c.run(), /no network/);
  assert.equal((await c.run()).length, 1);
  assert.equal(spawned, 1);
  await c.stop();
});

test("a crashed or exited worker fails only its run; the next run starts a fresh worker", async () => {
  const err = console.error;
  const logged: string[] = [];
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    const scripts: ("ok" | "crash" | "exit")[][] = [["crash"], ["exit"], ["ok"]];
    let spawned = 0;
    const c = new WorkerCollector(() => fakeWorker(scripts[spawned++]));
    await assert.rejects(c.run(), /worker crashed: boom/);
    await assert.rejects(c.run(), /worker exited with code 3/);
    assert.equal((await c.run())[0].status, "new");
    assert.equal(spawned, 3);
    assert.ok(logged.some((l) => /collector: worker crashed: boom/.test(l)));
    await c.stop();
  } finally {
    console.error = err;
  }
});

test("startCollector with a WorkerCollector survives a crashing worker", async () => {
  const err = console.error;
  console.error = () => {};
  try {
    let spawned = 0;
    const c = new WorkerCollector(() => fakeWorker(spawned++ === 0 ? ["crash"] : ["ok", "ok", "ok", "ok", "ok"]));
    let ok = 0;
    const stop = startCollector(() => c.run().then(() => ok++), 0.0005); // 30 ms
    await new Promise((r) => setTimeout(r, 500));
    stop();
    assert.ok(spawned >= 2, `spawned ${spawned}`);
    assert.ok(ok >= 1, `ok runs ${ok}`);
    await c.stop();
  } finally {
    console.error = err;
  }
});

test("the real worker entry is built next to the collector", () => {
  assert.ok(existsSync(fileURLToPath(new URL("./collectorWorker.js", import.meta.url))));
});
