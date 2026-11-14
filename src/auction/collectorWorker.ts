// Worker-thread entry for the in-server collector. Fetching, JSON.parse of ~10 MB bodies,
// summarizing, saving and the rollup all run here, on the worker's own DB connection,
// so collection can never block the MCP server's stdio loop.
import { parentPort, workerData } from "node:worker_threads";
import { BlizzardClient, type Region } from "../blizzard.js";
import type { AuctionConfig } from "./config.js";
import { collectOnce, type CollectResult } from "./collector.js";
import { resolveHouses } from "./houses.js";
import { AuctionStore } from "./store.js";

export interface CollectorWorkerData {
  clientId: string;
  clientSecret: string;
  region: Region;
  locale: string;
  cfg: AuctionConfig;
  defaultCharacter?: { name: string; surname: string };
}

/** Messages: main → worker `{ type: "collect", id }`; worker → main `{ type: "done", id, results }` or `{ type: "error", id, message }`. */
export type WorkerReply = { type: "done"; id: number; results: CollectResult[] } | { type: "error"; id: number; message: string };

if (parentPort) {
  const port = parentPort;
  const d = workerData as CollectorWorkerData;
  const api = new BlizzardClient(d.clientId, d.clientSecret, d.region, d.locale);
  const store = new AuctionStore(d.cfg.dbPath);
  port.on("message", async (m: { type?: string; id?: number }) => {
    if (m?.type !== "collect" || typeof m.id !== "number") return;
    let reply: WorkerReply;
    try {
      const houses = await resolveHouses(api, store, d.cfg, d.defaultCharacter);
      reply = { type: "done", id: m.id, results: await collectOnce(api, store, houses.ids, d.cfg) };
    } catch (e) {
      reply = { type: "error", id: m.id, message: e instanceof Error ? e.message : String(e) };
    }
    port.postMessage(reply);
  });
}
