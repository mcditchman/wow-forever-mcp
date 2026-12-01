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

/**
 * An eval'd worker that answers each "collect" with the next behaviour in `script`. `startupMs` blocks the worker
 * before it listens, like a slow start on a busy machine (messages sent meanwhile wait in its queue).
 */
function fakeWorker(script: ("ok" | "error" | "crash" | "exit")[], startupMs = 0) {
  return new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     if (workerData.startupMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.startupMs);
     let n = 0;
     parentPort.on("message", (m) => {
       const what = workerData.script[n++] ?? "ok";
       if (what === "crash") throw new Error("boom");
       if (what === "exit") process.exit(3);
       if (what === "error") return parentPort.postMessage({ type: "error", id: m.id, message: "no network" });
       parentPort.postMessage({ type: "done", id: m.id, results: [{ house: 110, endpoint: "main", status: "new" }] });
     });`,
    { eval: true, workerData: { script, startupMs } },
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
    // The replacement worker starts slowly, as real workers do on a busy machine.
    const c = new WorkerCollector(() => (spawned++ === 0 ? fakeWorker(["crash"]) : fakeWorker(["ok", "ok", "ok", "ok", "ok"], 600)));
    let ok = 0;
    const stop = startCollector(() => c.run().then(() => ok++), 0.0005); // 30 ms
    // Wait for the first good run rather than a fixed time: starting a worker thread can take
    // hundreds of milliseconds on a busy machine.
    const deadline = Date.now() + 10_000;
    while (ok < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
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

const vl = (id: number, itemId: number, buyout: number) => ({ id, item: { id: itemId }, buyout, quantity: 1, time_left: "VERY_LONG" });

/** An API whose main endpoint serves each of `snaps` in turn (lastModified in ms); commodities stay unchanged. */
function snapApi(snaps: { at: number; auctions: any[] }[]) {
  let i = 0;
  return {
    getIfModified: async (path: string) => {
      if (path.endsWith("/commodities")) return { notModified: true as const };
      const s = snaps[i++];
      return { notModified: false as const, data: { auctions: s.auctions }, lastModified: s.at };
    },
  } as any;
}

test("two snapshots an hour apart record an early leave", () =>
  withStore(async (store) => {
    const api = snapApi([
      { at: 3_600_000, auctions: [vl(1, 5, 100), vl(2, 5, 120)] },
      { at: 7_200_000, auctions: [vl(2, 5, 120)] },
    ]);
    await collectOnce(api, store, [110], cfg);
    await collectOnce(api, store, [110], cfg);
    assert.equal(store.leftEstimate(110, 0).keys.get("5")!.earlyListings, 1);
  }));

test("a throwing comparison keeps the status new and the prices saved", () =>
  withStore(async (store) => {
    store.saveLeftInterval = () => {
      throw new Error("db busy");
    };
    let rolled = 0;
    const rollup = store.rollupAndPrune.bind(store);
    store.rollupAndPrune = (...a: Parameters<typeof rollup>) => {
      rolled++;
      return rollup(...a);
    };
    const lines: string[] = [];
    const orig = console.error;
    console.error = (m: unknown) => void lines.push(String(m));
    try {
      const r = await collectOnce(snapApi([{ at: 3_600_000, auctions: [vl(1, 5, 100)] }]), store, [110], cfg);
      assert.equal(r[0].status, "new");
    } finally {
      console.error = orig;
    }
    assert.equal(store.lastModified(110, "main"), 3_600_000);
    assert.equal(rolled, 1);
    const hits = lines.filter((l) => l.includes("left-AH comparison"));
    assert.equal(hits.length, 1);
    assert.match(hits[0], /left-AH comparison for house 110 main failed: db busy/);
  }));

test("a duplicate snapshot runs no comparison", () =>
  withStore(async (store) => {
    const api = snapApi([
      { at: 3_600_000, auctions: [vl(1, 5, 100)] },
      { at: 3_600_000, auctions: [vl(1, 5, 100)] },
    ]);
    await collectOnce(api, store, [110], cfg);
    let called = 0;
    const orig = store.leftPrev.bind(store);
    store.leftPrev = (...a: Parameters<typeof orig>) => {
      called++;
      return orig(...a);
    };
    const r = await collectOnce(api, store, [110], cfg);
    assert.equal(r[0].status, "duplicate");
    assert.equal(called, 0);
  }));
