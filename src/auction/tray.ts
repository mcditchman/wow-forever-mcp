/**
 * Bookkeeping for the Windows tray companion (tray/tray.ps1), kept in the auction DB's meta table.
 * Each `collect.js --tray` run records a heartbeat; while it is fresh and the tray's last run worked,
 * the MCP server's own collector stands down so the same data isn't fetched twice.
 */
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import type { CollectResult } from "./collector.js";
import type { GameImportResult } from "./gameImport.js";
import { scheduleStatus, type MetaStore } from "./schedule.js";

export const TRAY_GRACE_MS = 5 * 60_000;

export interface TraySummary {
  finishedAt: string;
  newest: string | null;
  new: number;
  unchanged: number;
  errors: number;
  error: string | null;
}

const num = (s: MetaStore, k: string): number | undefined => {
  const raw = s.getMeta(k);
  const v = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(v) ? v : undefined;
};
const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

export function noteTrayRunStart(store: MetaStore, minutes: number, nowMs: number = Date.now()): void {
  store.setMeta("tray_last_run", String(nowMs));
  store.setMeta("tray_interval", String(minutes));
}

export function noteTrayRunEnd(store: MetaStore, s: TraySummary): void {
  store.setMeta("tray_last_ok", s.new + s.unchanged > 0 || s.errors === 0 ? "1" : "0");
  store.setMeta("tray_last_error", s.error ?? "");
  store.setMeta("tray_finished_at", String(Date.parse(s.finishedAt)));
  store.setMeta("tray_newest", s.newest === null ? "" : String(Date.parse(s.newest)));
}

/** The tray ran recently: within two of its intervals plus a grace period, and not from the future. */
export function trayFresh(store: MetaStore, nowMs: number = Date.now()): boolean {
  const last = num(store, "tray_last_run");
  if (last === undefined) return false;
  const minutes = num(store, "tray_interval") ?? 15;
  return last >= nowMs - (2 * minutes * 60_000 + TRAY_GRACE_MS) && last <= nowMs + TRAY_GRACE_MS;
}

/** The tray is collecting: fresh, and its last finished run got at least some data (unset = first run in flight). */
export function trayActive(store: MetaStore, nowMs: number = Date.now()): boolean {
  return trayFresh(store, nowMs) && store.getMeta("tray_last_ok") !== "0";
}

/** Wraps the server's collector run so it is skipped while the tray is collecting. */
export function withTrayStandDown(
  store: MetaStore,
  run: () => Promise<unknown>,
  log: (m: string) => void,
  now: () => number = Date.now,
): () => Promise<unknown> {
  let paused = false;
  return async () => {
    let active = false;
    try {
      active = trayActive(store, now());
    } catch {
      /* a DB read problem must not stop collection */
    }
    if (active) {
      if (!paused) log("auction collector paused: the tray app is collecting");
      paused = true;
      return;
    }
    if (paused) log("auction collector resumed");
    paused = false;
    return run();
  };
}

export function traySummary(results: CollectResult[], newestMs: number | undefined, finishedMs: number): TraySummary {
  const count = (...st: CollectResult["status"][]) => results.filter((r) => st.includes(r.status)).length;
  return {
    finishedAt: new Date(finishedMs).toISOString(),
    newest: iso(newestMs),
    new: count("new"),
    unchanged: count("unchanged", "duplicate"),
    errors: count("error"),
    error: results.find((r) => r.status === "error")?.error ?? null,
  };
}

/** Blizzard publishes a new auction snapshot about once an hour. */
export const PUBLISH_INTERVAL_MS = 60 * 60_000;

/** When the next snapshot should appear, or undefined if unknown or already overdue (due any minute). */
export function nextPricesExpected(newestMs: number | undefined, nowMs: number = Date.now()): number | undefined {
  if (newestMs === undefined) return undefined;
  const next = newestMs + PUBLISH_INTERVAL_MS;
  return next > nowMs ? next : undefined;
}

/** The `background_job` block of get_auction_houses on Windows. */
export function trayStatus(store: MetaStore, nowMs: number = Date.now()): Record<string, unknown> {
  const out: Record<string, unknown> = trayFresh(store, nowMs)
    ? {
        status: "on",
        via: "tray app",
        every: `${num(store, "tray_interval") ?? 15} min`,
        last_check: iso(num(store, "tray_finished_at")),
        newest_prices: iso(num(store, "tray_newest")),
        blizzard_publishes: "new auction data about once an hour",
        ...(num(store, "tray_newest") === undefined
          ? {}
          : { next_prices_expected: iso(nextPricesExpected(num(store, "tray_newest"), nowMs)) ?? "any minute (an hour has passed since the newest snapshot)" }),
        ...(store.getMeta("tray_last_ok") === "0" ? { last_error: store.getMeta("tray_last_error") || "unknown error" } : {}),
        note: "The WoW Forever tray app (icon by the clock) collects prices while it runs. Quit it from its menu to stop.",
      }
    : {
        status: "off",
        note: "The tray app isn't running, probably because it was quit, so prices aren't being collected. The next new chat starts it again; npm run tray starts it now, and npm run schedule also starts it with Windows.",
      };
  if (store.getMeta("schedule_state") === "on") {
    out.legacy_task = "An old Task Scheduler job from an earlier version may still exist; npm run unschedule removes it.";
  }
  return out;
}

/**
 * On Windows the server never collects out of sight: it starts the tray (a no-op if one is already
 * running) so collecting always shows by the clock and Quit stops it. Only if the tray can't be
 * started does the server collect itself, so prices don't silently stop.
 */
export async function startWindowsCollection(
  launchTray: () => Promise<boolean>,
  startServerCollector: () => void,
  log: (m: string) => void,
): Promise<"tray" | "server"> {
  let why = "the launch failed";
  try {
    if (await launchTray()) {
      log("auction prices are collected by the tray app (icon by the clock; Quit there stops it)");
      return "tray";
    }
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }
  log(`couldn't start the tray app (${why}); this server collects prices instead while it runs`);
  startServerCollector();
  return "server";
}

export function backgroundJobStatus(platform: NodeJS.Platform, store: MetaStore, nowMs: number = Date.now()): Record<string, unknown> {
  return platform === "win32" ? trayStatus(store, nowMs) : scheduleStatus(store, nowMs);
}

/** Renames an oversized log to `<path>.1` (replacing an older one). */
export function rotateLog(path: string, maxBytes = 1_000_000): void {
  try {
    if (!existsSync(path) || statSync(path).size <= maxBytes) return;
    rmSync(`${path}.1`, { force: true });
    renameSync(path, `${path}.1`);
  } catch {
    /* logging must never stop a collect */
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const ageMin = (atMs: number, nowMs: number) => Math.max(0, Math.round((nowMs - atMs) / 60_000));

/** The tray log lines for an in-game import, one per imported scan. */
export function gameImportLines(r: GameImportResult, nowMs: number): string[] {
  return r.imported.map(
    (i) => `Imported in-game scan · ${cap(i.house.faction)} (${i.house.id}) · ${i.auctions.toLocaleString("en-US")} auctions · ${ageMin(i.atMs, nowMs)} min old`,
  );
}

/** What `collect.js --import-game` prints to stdout; `lines` is what the tray logs. */
export function gameImportSummary(r: GameImportResult, nowMs: number) {
  return {
    imported: r.imported.map((i) => ({ faction: cap(i.house.faction), house: i.house.id, auctions: i.auctions, ageMin: ageMin(i.atMs, nowMs) })),
    skipped: r.skipped.map((k) => ({ reason: k.reason })),
    lines: gameImportLines(r, nowMs),
  };
}
