#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BlizzardClient, type Region } from "./blizzard.js";
import { loadAuctionConfig } from "./auction/config.js";
import { collectOnce, startCollector, type CollectResult } from "./auction/collector.js";
import { resolveHouses } from "./auction/houses.js";
import { AuctionStore } from "./auction/store.js";
import { IDLE_DAYS, idleDecision, markUnscheduled, noteScheduledRun } from "./auction/schedule.js";
import { currentPlatform, removeSchedule, SCHEDULED_FLAG } from "./maintenance.js";

// Load .env from the project root, regardless of cwd.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envPath = resolve(root, ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);

const { BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET } = process.env;
if (!BLIZZARD_CLIENT_ID || !BLIZZARD_CLIENT_SECRET) {
  console.error(`[wow-forever-mcp] Missing BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET (looked in env and ${envPath})`);
  process.exit(1);
}
const REGION = (process.env.BLIZZARD_REGION ?? "us").toLowerCase() as Region;
const LOCALE = process.env.BLIZZARD_LOCALE ?? "en_US";

const api = new BlizzardClient(BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET, REGION, LOCALE);
const cfg = loadAuctionConfig(process.env, root); // AH_COLLECT is deliberately ignored here
const store = new AuctionStore(cfg.dbPath);
const DEFAULT_NAME = process.env.WOW_CHARACTER_NAME?.trim();
const DEFAULT_SURNAME = process.env.WOW_CHARACTER_SURNAME?.trim();
const defaultCharacter = DEFAULT_NAME && DEFAULT_SURNAME ? { name: DEFAULT_NAME, surname: DEFAULT_SURNAME } : undefined;

function report(results: CollectResult[]): void {
  for (const r of results) console.error(`${r.house} ${r.endpoint} ${r.status}${r.error ? ` (${r.error})` : ""}`);
}

const run = async (): Promise<CollectResult[]> => {
  const houses = await resolveHouses(api, store, cfg, defaultCharacter);
  console.error(`[wow-forever-mcp] houses ${houses.ids.join(",")}: ${houses.reason}`);
  const results = await collectOnce(api, store, houses.ids, cfg);
  report(results);
  return results;
};

if (process.argv.includes("--watch")) {
  console.error(`[wow-forever-mcp] collecting every ${cfg.pollMinutes} min (db ${cfg.dbPath})`);
  startCollector(run, cfg.pollMinutes);
  setInterval(() => {}, 1 << 30); // keep the process alive; the collector timer is unref'd
  const quit = () => {
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
} else if (process.argv.includes(SCHEDULED_FLAG) && idleDecision(store).idle) {
  // Started by `npm run schedule`, but no auction tool has been used for IDLE_DAYS: switch the schedule off.
  console.error(`[wow-forever-mcp] no auction tool used in ${IDLE_DAYS} days; removing the scheduled job (npm run schedule turns it back on)`);
  markUnscheduled(store, "idle");
  store.close();
  // Last step: on some systems removing the job also stops this run.
  process.exit(removeSchedule(currentPlatform(), false));
} else {
  let code = 0;
  try {
    if (process.argv.includes(SCHEDULED_FLAG)) noteScheduledRun(store);
    const results = await run();
    if (results.length > 0 && results.every((r) => r.status === "error")) code = 1;
  } catch (e) {
    console.error(`[wow-forever-mcp] collect failed: ${e instanceof Error ? e.message : String(e)}`);
    code = 1;
  } finally {
    store.close();
  }
  process.exit(code);
}
