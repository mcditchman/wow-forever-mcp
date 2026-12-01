import { Worker } from "node:worker_threads";
import type { BlizzardClient } from "../blizzard.js";
import type { CollectorWorkerData } from "./collectorWorker.js";
import type { AuctionConfig } from "./config.js";
import { URL_RULESET } from "./houses.js";
import { compareSnapshots, toPrevAuctions } from "./leftAh.js";
import { summarize, type RawListing } from "./summarize.js";
import type { AuctionStore, Endpoint } from "./store.js";

export interface CollectResult {
  house: number;
  endpoint: Endpoint;
  status: "new" | "unchanged" | "duplicate" | "error";
  error?: string;
}

const ENDPOINTS: Endpoint[] = ["main", "commodities"];
const LOG = "[wow-forever-mcp] collector:";

const pathFor = (house: number, endpoint: Endpoint): string =>
  `/data/wow/ruleset/${URL_RULESET}/auctions/${house}${endpoint === "commodities" ? "/commodities" : ""}`;

/**
 * The left-the-AH step for a snapshot just saved as new: compares it with the stored previous one and stores the
 * result (or "first" / "long gap"), always replacing the stored previous snapshot. No gap (the stored one is not older) stores nothing.
 * May throw; collectOnce catches.
 */
export function recordLeft(
  store: Pick<AuctionStore, "leftPrev" | "saveLeftInterval">,
  house: number,
  endpoint: Endpoint,
  atMs: number,
  auctions: RawListing[] | undefined,
): void {
  const current = toPrevAuctions(auctions);
  const prev = store.leftPrev(house, endpoint);
  if (prev === undefined) {
    store.saveLeftInterval(house, endpoint, atMs, current, "first");
    return;
  }
  const out = compareSnapshots(prev, Math.floor(atMs / 1000), current, endpoint);
  if ("skip" in out) {
    if (out.skip === "long gap") store.saveLeftInterval(house, endpoint, atMs, current, "long gap");
    return;
  }
  store.saveLeftInterval(house, endpoint, atMs, current, out);
}

/**
 * Fetch each house's endpoints sequentially (one large body in memory at a time)
 * and store a summary of every new snapshot. Never throws for per-pair failures.
 */
export async function collectOnce(
  api: Pick<BlizzardClient, "getIfModified">,
  store: AuctionStore,
  houses: number[],
  cfg: AuctionConfig,
): Promise<CollectResult[]> {
  const results: CollectResult[] = [];
  for (const house of houses) {
    for (const endpoint of ENDPOINTS) {
      try {
        const res = await api.getIfModified<{ auctions?: any[] }>(
          pathFor(house, endpoint),
          "dynamic",
          store.lastModified(house, endpoint),
        );
        if (res.notModified) {
          results.push({ house, endpoint, status: "unchanged" });
          continue;
        }
        const auctions = res.data?.auctions;
        const saved = store.saveSnapshot(house, endpoint, res.lastModified, summarize(auctions));
        results.push({ house, endpoint, status: saved ? "new" : "duplicate" });
        if (saved) {
          try {
            recordLeft(store, house, endpoint, res.lastModified, auctions);
          } catch (e) {
            console.error(`${LOG} left-AH comparison for house ${house} ${endpoint} failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        console.error(`${LOG} house ${house} ${endpoint}: ${error}`);
        results.push({ house, endpoint, status: "error", error });
      }
    }
  }
  if (results.some((r) => r.status === "new")) {
    try {
      store.rollupAndPrune(Date.now(), cfg.hourlyDays, cfg.dailyDays);
    } catch (e) {
      console.error(`${LOG} rollup failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return results;
}

/** Run now (not awaited), then every `pollMinutes`; ticks are skipped while a run is in flight. */
export function startCollector(run: () => Promise<unknown>, pollMinutes: number): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch (e) {
      console.error(`${LOG} ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), pollMinutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Runs each collection in a worker thread (see collectorWorker.ts). The worker is started
 * lazily and reused; if it crashes or exits, the run in flight fails (logged by
 * `startCollector`) and the next run starts a fresh worker. Nothing here can throw into
 * the MCP server.
 */
export class WorkerCollector {
  private worker: Worker | undefined;
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: CollectResult[]) => void; reject: (e: Error) => void }>();

  constructor(private spawn: () => Worker) {}

  private failAll(w: Worker, why: string): void {
    if (this.worker !== w) return;
    this.worker = undefined;
    for (const p of this.pending.values()) p.reject(new Error(why));
    this.pending.clear();
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = this.spawn();
    w.on("message", (m: { type?: string; id?: number; results?: CollectResult[]; message?: string }) => {
      const p = m?.id === undefined ? undefined : this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id!);
      if (m.type === "done") p.resolve(m.results ?? []);
      else p.reject(new Error(m.message ?? "collector worker failed"));
    });
    w.on("error", (e) => {
      console.error(`${LOG} worker crashed: ${e instanceof Error ? e.message : String(e)}`);
      this.failAll(w, `worker crashed: ${e instanceof Error ? e.message : String(e)}`);
    });
    w.on("exit", (code) => this.failAll(w, `worker exited with code ${code}`));
    w.unref();
    this.worker = w;
    return w;
  }

  run(): Promise<CollectResult[]> {
    let w: Worker;
    try {
      w = this.ensure();
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    const id = this.nextId++;
    return new Promise<CollectResult[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      w.postMessage({ type: "collect", id });
    });
  }

  async stop(): Promise<void> {
    const w = this.worker;
    this.worker = undefined;
    if (w) await w.terminate();
  }
}

/** Spawns the real collector worker (dist/auction/collectorWorker.js) with its own DB connection. */
export function spawnCollectorWorker(data: CollectorWorkerData): Worker {
  return new Worker(new URL("./collectorWorker.js", import.meta.url), { workerData: data });
}
