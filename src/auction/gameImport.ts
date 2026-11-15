// Imports the in-game addon's scans from WoW's SavedVariables into the auction store. Runs at the
// start of every auction tool call (and from the tray), so an unchanged file costs one stat.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { IncompleteFileError, decodeScanData, parseSavedVariables, type GameScanRecord } from "./gameFormat.js";
import { mapScanToHouse } from "./gameHouse.js";
import { gameSummary } from "./gameSummary.js";
import type { HouseInfo } from "./houses.js";
import type { AuctionStore } from "./store.js";

/** The addon's SavedVariables file name (ADDON_NAME in maintenance.ts, which this module doesn't import). */
const SAVE_FILE = "WoWForeverMCP.lua";
/** Meta key: the last few skipped scans, a JSON array of `{scanId, reason, atMs}`. */
export const LAST_SKIPS = "game_last_skips";
const KEEP_SKIPS = 5;
/** The save format this server reads (`WOWFOREVERMCP_DB.version`, DB_VERSION in the addon's Core.lua). */
const SAVE_FORMAT = 1;
/** Read errors that pass (antivirus, backup or WoW itself holding the file): retried on the next call. */
const TRANSIENT_READ_ERRORS = new Set(["EBUSY", "EPERM", "EACCES"]);

export interface GameImportResult {
  imported: { house: HouseInfo; scanId: string; atMs: number; auctions: number; character: string }[];
  /** Skips found for the first time in this call (each is logged once). */
  skipped: { scanId: string; reason: string }[];
}

export interface GameImportOptions {
  store: AuctionStore;
  houses: HouseInfo[];
  wowDir: string;
  region: string;
  hourlyDays: number;
  dailyDays: number;
  log: (m: string) => void;
  nowMs?: number;
  /** The save files to read, from `changedSaveFiles` (default: stat every save file under `wowDir` now). */
  files?: SaveFileStat[];
  /** Test hook: reads a save file (default: readFileSync as UTF-8). */
  readFile?: (path: string) => string;
}

export interface SaveFileStat {
  path: string;
  mtimeMs: number;
  size: number;
}

const fileKey = (f: SaveFileStat) => `game_file:${f.path}`;
const fileSig = (f: SaveFileStat) => `${f.mtimeMs}:${f.size}`;

/** Every account's save file with its stat (one stat per file); [] when any directory is missing. */
function saveFileStats(wowDir: string): SaveFileStat[] {
  const root = join(wowDir, "_forever_", "WTF", "Account");
  let accounts;
  try {
    accounts = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SaveFileStat[] = [];
  for (const a of accounts) {
    if (!a.isDirectory()) continue;
    const path = join(root, a.name, "SavedVariables", SAVE_FILE);
    let st;
    try {
      st = statSync(path, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (st?.isFile()) out.push({ path, mtimeMs: st.mtimeMs, size: st.size });
  }
  return out;
}

/** Every `_forever_/WTF/Account/<account>/SavedVariables/WoWForeverMCP.lua` (never `.bak`). */
export function findSaveFiles(wowDir: string): string[] {
  return saveFileStats(wowDir).map((f) => f.path);
}

/**
 * One stat per save file: how many there are, and those whose size or mtime differs from the last
 * import (pass them to `importGameScans` as `files`). Nothing changed means nothing to import.
 */
export function changedSaveFiles(store: Pick<AuctionStore, "getMeta">, wowDir: string): { count: number; changed: SaveFileStat[] } {
  const all = saveFileStats(wowDir);
  return { count: all.length, changed: all.filter((f) => store.getMeta(fileKey(f)) !== fileSig(f)) };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const errorCode = (e: unknown) => (e && typeof e === "object" && "code" in e ? String(e.code) : undefined);
/** SQLite is busy (another process is writing): the whole import should be retried, so it is thrown. */
function isDbBusy(e: unknown): boolean {
  const errcode = e && typeof e === "object" && "errcode" in e ? Number(e.errcode) : NaN;
  return (errcode & 0xff) === 5 || /database is locked/i.test(errorText(e));
}

export function importGameScans(o: GameImportOptions): GameImportResult {
  const { store } = o;
  const nowMs = o.nowMs ?? Date.now();
  const result: GameImportResult = { imported: [], skipped: [] };

  const skip = (scanId: string, reason: string) => {
    const key = `game_skip:${scanId}`;
    if (store.getMeta(key) !== undefined) return;
    store.setMeta(key, reason);
    o.log(`in-game scan ${scanId} skipped: ${reason}`);
    result.skipped.push({ scanId, reason });
  };

  const importScan = (scan: GameScanRecord) => {
    const scanId = scan.id;
    if (store.hasGameScan(scanId)) return;
    // Lua doesn't write unset fields, so a scan that never set `finished = true` is partial too.
    if (scan.finished !== true) return skip(scanId, `scan cut short (${scan.auctions ?? 0} read); not imported`);
    let mapped, built;
    try {
      if (!Number.isFinite(scan.endedAt)) throw new TypeError("endedAt is not a number");
      if (typeof scan.character !== "string" || !scan.character) throw new TypeError("character is missing");
      if (!Number.isFinite(scan.auctions)) throw new TypeError("auctions is not a number");
      const items = decodeScanData(scan.data);
      // Saved as current, an empty scan would make every item look "not listed now".
      if (items.length === 0) return skip(scanId, "scan has no listings; not imported");
      mapped = mapScanToHouse(scan, items, o.houses, o.region, (h) => store.blizzardLadders(h));
      if ("skip" in mapped) return skip(scanId, mapped.skip);
      built = gameSummary(items);
    } catch (e) {
      return skip(scanId, `scan data unreadable (${errorText(e)}); not imported`);
    }
    const meta = { scanId, house: mapped.house.id, atMs: scan.endedAt * 1000, character: scan.character, auctions: scan.auctions };
    try {
      if (!store.saveGameScan(meta, built.summary, built.kinds)) return; // imported meanwhile by another process
    } catch (e) {
      if (isDbBusy(e)) throw e; // retried on the next call; the file's signature isn't recorded
      // Anything else (say a NOT NULL from malformed numbers) fails the same way every time.
      return skip(scanId, `scan could not be saved (${errorText(e)}); not imported`);
    }
    result.imported.push({ house: mapped.house, scanId, atMs: meta.atMs, auctions: meta.auctions, character: meta.character });
  };

  for (const f of o.files ?? saveFileStats(o.wowDir)) {
    const key = fileKey(f);
    const sig = fileSig(f);
    if (store.getMeta(key) === sig) continue;
    let parsed: ReturnType<typeof parseSavedVariables>;
    try {
      parsed = parseSavedVariables((o.readFile ?? ((p: string) => readFileSync(p, "utf8")))(f.path));
    } catch (e) {
      if (e instanceof IncompleteFileError) continue; // WoW is still writing it: retry next call, quietly
      if (TRANSIENT_READ_ERRORS.has(errorCode(e) ?? "")) {
        // Held open for a moment (say by an antivirus scan): retry next call, logging once per file version.
        const busyKey = `game_file_busy:${f.path}`;
        if (store.getMeta(busyKey) !== sig) {
          store.setMeta(busyKey, sig);
          o.log(`in-game scans: could not read ${f.path}: ${errorText(e)}; will retry`);
        }
        continue;
      }
      o.log(`in-game scans: could not read ${f.path}: ${errorText(e)}`);
      store.setMeta(key, sig);
      continue;
    }
    if (parsed.version !== SAVE_FORMAT) {
      o.log(
        parsed.version > SAVE_FORMAT
          ? `in-game scans: ${f.path} was written by a newer addon (format ${parsed.version}); update this server`
          : `in-game scans: ${f.path} has an unknown save format (${parsed.version}); not imported`,
      );
      store.setMeta(key, sig);
      continue;
    }
    const scans = parsed.scans;
    for (const scan of scans) {
      if (typeof scan.id !== "string" || !scan.id) continue;
      importScan(scan);
    }
    store.setMeta(key, sig);
  }

  if (result.skipped.length > 0) {
    let prev: unknown;
    try {
      prev = JSON.parse(store.getMeta(LAST_SKIPS) ?? "[]");
    } catch {
      prev = [];
    }
    const fresh = result.skipped.map((s) => ({ ...s, atMs: nowMs }));
    store.setMeta(LAST_SKIPS, JSON.stringify([...(Array.isArray(prev) ? prev : []), ...fresh].slice(-KEEP_SKIPS)));
  }
  if (result.imported.length > 0) store.rollupAndPrune(nowMs, o.hourlyDays, o.dailyDays);
  return result;
}
