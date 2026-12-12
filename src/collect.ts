#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { format } from "node:util";
import { fileURLToPath } from "node:url";
import { BlizzardClient, type Region } from "./blizzard.js";
import { loadAuctionConfig } from "./auction/config.js";
import { collectOnce, startCollector, type CollectResult } from "./auction/collector.js";
import { resolveHouses } from "./auction/houses.js";
import { AuctionStore } from "./auction/store.js";
import { IDLE_DAYS, idleDecision, markUnscheduled, noteScheduledRun } from "./auction/schedule.js";
import { findSaveFiles, importGameScans } from "./auction/gameImport.js";
import { gameImportSummary, noteTrayRunEnd, noteTrayRunStart, rotateLog, traySummary, type TraySummary } from "./auction/tray.js";
import { currentPlatform, removeSchedule, SCHEDULED_FLAG } from "./maintenance.js";

// Load .env from the project root, regardless of cwd.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IMPORT_GAME = process.argv.includes("--import-game");
const TRAY = process.argv.includes("--tray") || IMPORT_GAME;
if (TRAY) {
  // Started by the Windows tray app: stdout carries only the final JSON summary; everything else goes to the log.
  const cacheDir = join(root, ".cache");
  mkdirSync(cacheDir, { recursive: true });
  const logPath = join(cacheDir, "collect.log");
  rotateLog(logPath);
  console.error = (...a: unknown[]) => {
    try {
      appendFileSync(logPath, `${new Date().toISOString()} ${format(...a)}
`);
    } catch {
      /* a log write must never stop a collect */
    }
  };
}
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

const run = async (): Promise<{ ids: number[]; results: CollectResult[] }> => {
  const houses = await resolveHouses(api, store, cfg, defaultCharacter);
  console.error(`[wow-forever-mcp] houses ${houses.ids.join(",")}: ${houses.reason}`);
  const results = await collectOnce(api, store, houses.ids, cfg);
  report(results);
  return { ids: houses.ids, results };
};

const newestOf = (ids: number[]): number | undefined => {
  const all = ids.map((id) => store.lastSnapshot(id)).filter((t): t is number => t !== undefined);
  return all.length ? Math.max(...all) : undefined;
};

if (IMPORT_GAME) {
  // Started by the tray when WoW saves the addon's file: one import, one JSON line, no auction collect (house lookup may use the API).
  let code = 0;
  let out: ReturnType<typeof gameImportSummary> = { imported: [], skipped: [], captures: [], sales: { posts: 0, mail: 0 }, inventory: 0 };
  try {
    // No WoW folder or no save files is not an error: the tray reports a missing folder once itself.
    if (cfg.wowDir && findSaveFiles(cfg.wowDir).length > 0) {
      const houses = await resolveHouses(api, store, cfg, defaultCharacter);
      const r = importGameScans({
        store,
        houses: houses.all,
        wowDir: cfg.wowDir,
        region: REGION,
        hourlyDays: cfg.hourlyDays,
        dailyDays: cfg.dailyDays,
        log: (m) => console.error(`[wow-forever-mcp] ${m}`),
      });
      out = gameImportSummary(r, Date.now());
    }
  } catch (e) {
    console.error(`[wow-forever-mcp] in-game import failed: ${e instanceof Error ? e.message : String(e)}`);
    code = 1;
  }
  store.close();
  process.stdout.write(`${JSON.stringify(out)}
`, () => process.exit(code));
} else if (process.argv.includes("--watch")) {
  console.error(`[wow-forever-mcp] collecting every ${cfg.pollMinutes} min (db ${cfg.dbPath})`);
  startCollector(() => run(), cfg.pollMinutes);
  setInterval(() => {}, 1 << 30); // keep the process alive; the collector timer is unref'd
  const quit = () => {
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
} else if (TRAY) {
  let code = 0;
  let summary: TraySummary;
  try {
    noteTrayRunStart(store, cfg.pollMinutes);
    const { ids, results } = await run();
    summary = traySummary(results, newestOf(ids), Date.now());
    if (results.length > 0 && results.every((r) => r.status === "error")) code = 1;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[wow-forever-mcp] collect failed: ${message}`);
    summary = { ...traySummary([], undefined, Date.now()), errors: 1, error: message };
    code = 1;
  }
  try {
    noteTrayRunEnd(store, summary);
  } catch (e) {
    console.error(`[wow-forever-mcp] could not record the tray run: ${e instanceof Error ? e.message : String(e)}`);
  }
  store.close();
  process.stdout.write(`${JSON.stringify(summary)}
`, () => process.exit(code));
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
    const { results } = await run();
    if (results.length > 0 && results.every((r) => r.status === "error")) code = 1;
  } catch (e) {
    console.error(`[wow-forever-mcp] collect failed: ${e instanceof Error ? e.message : String(e)}`);
    code = 1;
  } finally {
    store.close();
  }
  process.exit(code);
}
