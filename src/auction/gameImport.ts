// Imports the in-game addon's scans from WoW's SavedVariables into the auction store. Runs at the
// start of every auction tool call (and from the tray), so an unchanged file costs one stat.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { learnSuffixMap, mapCaptureKeys } from "./cheapest.js";
import {
  IncompleteFileError,
  decodeCaptureData,
  decodeInventoryData,
  decodeScanData,
  parseSavedVariables,
  type GameCaptureRecord,
  type GameCharacterRecord,
  type GameInventoryRecord,
  type GameItem,
  type GameMailRecord,
  type GameOwnedRecord,
  type GamePostRecord,
  type GameScanRecord,
} from "./gameFormat.js";
import { mapScanToHouse } from "./gameHouse.js";
import { mergeSuffixes } from "./suffixes.js";
import { gameSummary } from "./gameSummary.js";
import type { HouseInfo } from "./houses.js";
import type { MailRow, OwnedRow, PostRow } from "./salesStore.js";
import type { AuctionStore, CaptureMeta } from "./store.js";

/** The addon's SavedVariables file name (ADDON_NAME in maintenance.ts, which this module doesn't import). */
const SAVE_FILE = "WoWForeverMCP.lua";
/** Meta key: the last few skipped scans, a JSON array of `{scanId, reason, atMs}`. */
export const LAST_SKIPS = "game_last_skips";
const KEEP_SKIPS = 5;
/** The save formats this server reads (`WOWFOREVERMCP_DB.version`, DB_VERSION in the addon's Core.lua): 2 adds cheapest-price captures. */
const SAVE_FORMATS = new Set([1, 2]);
const NEWEST_FORMAT = 2;
/** The store prunes captures older than this as it saves (CAPTURE_KEEP_MS there), so importing one would be undone at once. */
const CAPTURE_MAX_AGE_MS = 48 * 3_600_000;
/** Meta key: the learned gear-version table, a JSON object `{ "<suffix>": <bonus id> }`. */
export const SUFFIX_BONUS_MAP = "suffix_bonus_map";
/** A capture teaches the table only when it ended this close to the house's newest Blizzard `main` snapshot. */
const LEARN_WINDOW_MS = 60 * 60_000;
const AH_FACTIONS = new Set(["Alliance", "Horde", "Neutral"]);
/** Read errors that pass (antivirus, backup or WoW itself holding the file): retried on the next call. */
const TRANSIENT_READ_ERRORS = new Set(["EBUSY", "EPERM", "EACCES"]);

export interface GameImportResult {
  imported: { house: HouseInfo; scanId: string; atMs: number; auctions: number; character: string }[];
  /** Skips found for the first time in this call (each is logged once). */
  skipped: { scanId: string; reason: string }[];
  /** Cheapest-price captures stored in this call. `setAside`: rows not mapped (gear versions and pets); `gearSetAside`: the gear versions among them. */
  captures: { house: HouseInfo; captureId: string; atMs: number; items: number; coverage: "full" | "partial"; setAside: number; gearSetAside: number; character: string }[];
  /** Gear-version table entries (suffix -> bonus id) new or changed in this call. */
  learned: number;
  /** Sales-record rows new or changed in this call (posts, mail entries, owned lists replaced, characters noted). */
  sales: { posts: number; mail: number; owned: number; characters: number };
  /** Bag and bank snapshots stored in this call (a snapshot not newer than the stored one doesn't count). */
  inventory: number;
  /** Gear suffix names (bonus ids -> "of the Defender") new or filled in by this call; absent when none. */
  suffixNames?: number;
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
/**
 * What `game_file:<path>` holds once the file is read. The `f5` tag (f3: the sales record; f4: suffix names; f5: bags and bank) makes a server
 * that couldn't read it, and so marked the file read, read every file once more; re-importing is a
 * no-op (hasGameScan / hasCheapestCapture, post ids, nearest-time mail matching, owned views).
 */
const fileSig = (f: SaveFileStat) => `${f.mtimeMs}:${f.size}:f5`;

/** The account folder of a save file: the one after `Account` in its path ("" when the path has none). */
export function accountOf(path: string): string {
  const parts = path.split(/[\\/]/);
  const i = parts.lastIndexOf("Account");
  return i >= 0 && i + 1 < parts.length ? parts[i + 1] : "";
}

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
  const result: GameImportResult = { imported: [], skipped: [], captures: [], learned: 0, sales: { posts: 0, mail: 0, owned: 0, characters: 0 }, inventory: 0 };
  let suffixMap: Map<number, number> | undefined; // loaded from meta on first use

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

  const importCapture = (cap: GameCaptureRecord) => {
    const id = cap.id;
    if (store.hasCheapestCapture(id)) return;
    // The store would save it and prune it at once, and save it again on the next call.
    if (Number.isFinite(cap.endedAt) && cap.endedAt * 1000 < nowMs - CAPTURE_MAX_AGE_MS) return;
    let mapped, house: HouseInfo;
    let setAside = 0;
    let gearSetAside = 0;
    try {
      if (!Number.isFinite(cap.endedAt)) throw new TypeError("endedAt is not a number");
      if (!Number.isFinite(cap.startedAt)) throw new TypeError("startedAt is not a number");
      if (typeof cap.character !== "string" || !cap.character) throw new TypeError("character is missing");
      if (!AH_FACTIONS.has(cap.ahFaction)) throw new TypeError("ahFaction is not Alliance, Horde or Neutral");
      const rows = decodeCaptureData(cap.data, cap.startedAt).filter(
        (r) => Number.isFinite(r.itemId) && Number.isFinite(r.minPrice) && Number.isFinite(r.totalQty) && Number.isFinite(r.seenAt) && r.minPrice > 0,
      );
      if (rows.length === 0) return skip(id, "capture has no readable rows; not imported");
      const overlap: GameItem[] = rows
        .filter((r) => r.suffix === 0 && r.petSpecies === 0)
        .map((r) => ({ itemKey: String(r.itemId), itemId: r.itemId, kind: "?", steps: [{ price: r.minPrice, quantity: r.totalQty, listings: 1 }] }));
      const h = mapScanToHouse(cap, overlap, o.houses, o.region, (hid) => store.blizzardLadders(hid));
      if ("skip" in h) return skip(id, h.skip);
      house = h.house;
      const memo = new Map<number, string[]>();
      const keysForItem = (itemId: number) => {
        let k = memo.get(itemId);
        if (k === undefined) memo.set(itemId, (k = store.itemKeysForItem(house.id, itemId)));
        return k;
      };
      if (suffixMap === undefined) {
        suffixMap = new Map();
        try {
          const obj: unknown = JSON.parse(store.getMeta(SUFFIX_BONUS_MAP) ?? "{}");
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            for (const [k, v] of Object.entries(obj)) {
              if (Number.isInteger(Number(k)) && typeof v === "number" && Number.isInteger(v)) suffixMap.set(Number(k), v);
            }
          }
        } catch {
          // bad JSON: start empty
        }
      }
      if (cap.coverage === "full") {
        const main = store.lastModified(house.id, "main");
        if (main !== undefined && Math.abs(cap.endedAt * 1000 - main) <= LEARN_WINDOW_MS) {
          let changed = 0;
          for (const [s, b] of learnSuffixMap(rows, keysForItem, store.blizzardLadders(house.id))) {
            if (suffixMap.get(s) !== b) { suffixMap.set(s, b); changed++; }
          }
          if (changed > 0) {
            store.setMeta(SUFFIX_BONUS_MAP, JSON.stringify(Object.fromEntries(suffixMap)));
            result.learned += changed;
          }
        }
      }
      const m = mapCaptureKeys(rows, keysForItem, suffixMap);
      mapped = m.mapped;
      gearSetAside = m.setAside.suffix + m.setAside.bonus;
      setAside = gearSetAside + m.setAside.pets;
    } catch (e) {
      if (isDbBusy(e)) throw e; // retried on the next call; the file's signature isn't recorded
      return skip(id, `capture data unreadable (${errorText(e)}); not imported`);
    }
    try {
      const meta: CaptureMeta = {
        captureId: id,
        house: house.id,
        startedMs: cap.startedAt * 1000,
        endedMs: cap.endedAt * 1000,
        coverage: cap.coverage === "full" ? "full" : "partial",
        character: cap.character,
        items: mapped.length,
        setAside,
      };
      // Full only when the addon saw a blank query's results reach the last page: a search's last
      // page, or a sniff cut short, stays partial. Only a full read has a source and a time, so a
      // partial capture reads as "searches".
      if (meta.coverage === "full" && Number.isFinite(cap.fullAt)) {
        meta.fullAtMs = Number(cap.fullAt) * 1000;
        if (cap.fullSource === "self" || cap.fullSource === "other") meta.fullSource = cap.fullSource;
      }
      if (!store.saveCheapestCapture(meta, mapped, nowMs)) return; // imported meanwhile by another process
      result.captures.push({ house, captureId: id, atMs: meta.endedMs, items: meta.items, coverage: meta.coverage, setAside, gearSetAside, character: cap.character });
    } catch (e) {
      if (isDbBusy(e)) throw e; // retried on the next call; the file's signature isn't recorded
      return skip(id, `capture could not be saved (${errorText(e)}); not imported`);
    }
  };

  const isStr = (v: unknown): v is string => typeof v === "string";
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const optNum = (v: unknown): number | null => (isNum(v) ? v : null);
  const optStr = (v: unknown): string | null => (isStr(v) ? v : null);
  const MAIL_KINDS = new Set(["sold", "bought", "expired", "cancelled"]);
  /** The house of a sales record, or the reason it has none. Faction must be real; region and ruleset must be text. */
  const salesHouse = (faction: unknown, region: unknown, ruleset: unknown): HouseInfo | string => {
    if (typeof faction !== "string" || !AH_FACTIONS.has(faction)) return "faction is not Alliance, Horde or Neutral";
    if (!isStr(region) || !isStr(ruleset)) return "region or ruleset is missing";
    const h = mapScanToHouse({ region, ruleset, ahFaction: faction as GameCaptureRecord["ahFaction"] }, [], o.houses, o.region, () => new Map());
    return "skip" in h ? h.skip : h.house;
  };
  /** Runs one record's save: a busy database is thrown (retried next call), anything else is skipped with its reason. */
  const guarded = (key: string, what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      if (isDbBusy(e)) throw e;
      skip(key, `${what} could not be saved (${errorText(e)}); not imported`);
    }
  };

  const importPost = (account: string, p: GamePostRecord) => {
    if (!nonEmpty(p.id)) return;
    const key = `post:${p.id}`;
    if (
      !nonEmpty(p.character) || !isNum(p.at) || !isNum(p.itemID) || !isNum(p.qty) || p.qty < 1 || !isNum(p.unitPrice) ||
      !isNum(p.duration) || !isStr(p.name) || !isStr(p.link)
    ) return skip(key, "post record is incomplete or has a bad number; not imported");
    const house = salesHouse(p.ahFaction, p.region, p.ruleset);
    if (typeof house === "string") return skip(key, house);
    guarded(key, "post", () => {
      const row: PostRow = {
        postId: p.id, account, character: p.character, house: house.id, atMs: p.at * 1000, itemId: p.itemID,
        // Read per item id: gear versions of one item are not told apart.
        itemKey: String(p.itemID), itemName: p.name, link: p.link, quantity: p.qty, unitPrice: p.unitPrice, duration: p.duration,
        deposit: optNum(p.deposit), auctionId: optNum(p.auctionID), commodity: p.commodity === true,
      };
      if (store.sales.savePost(row)) result.sales.posts++;
    });
  };

  const importMailFile = (path: string, account: string, mails: GameMailRecord[]) => {
    const rows: MailRow[] = [];
    for (const m of mails) {
      const key = `mail:${String(m.character)}|${String(m.kind)}|${String(m.item)}|${String(m.count)}|${String(m.money)}|${String(m.sentAt)}`;
      if (
        !nonEmpty(m.character) || !MAIL_KINDS.has(m.kind) || !isStr(m.item) || !isNum(m.count) || m.count < 1 || !isNum(m.money) ||
        !isNum(m.sentAt)
      ) {
        skip(key, "mail record is incomplete or has a bad value; not imported");
        continue;
      }
      const house = salesHouse(m.faction, m.region, m.ruleset);
      if (typeof house === "string") {
        skip(key, house);
        continue;
      }
      rows.push({
        account, character: m.character, kind: m.kind, itemName: m.item, count: m.count, money: m.money, sentMs: m.sentAt * 1000,
        house: house.id, itemId: optNum(m.itemID), link: optStr(m.link), other: optStr(m.other), bid: optNum(m.bid), buyout: optNum(m.buyout),
        deposit: optNum(m.deposit), cut: optNum(m.cut), invoice: m.invoice === true, firstSeenMs: (isNum(m.seenAt) ? m.seenAt : m.sentAt) * 1000,
      });
    }
    if (rows.length === 0) return;
    guarded(`mail-read:${path}`, "mail", () => {
      const r = store.sales.saveMailRead(account, rows);
      result.sales.mail += r.added + r.filled;
    });
  };

  const importOwned = (account: string, ow: GameOwnedRecord) => {
    const key = `owned:${String(ow.character)}`;
    if (!nonEmpty(ow.character) || !isNum(ow.at) || !Array.isArray(ow.items)) return skip(key, "owned record is incomplete; not imported");
    const house = salesHouse(ow.ahFaction, ow.region, ow.ruleset);
    if (typeof house === "string") return skip(key, house);
    const items: OwnedRow[] = [];
    for (const it of ow.items) {
      if (!it || !isNum(it.id) || !isNum(it.itemID) || !isNum(it.qty) || it.qty < 1 || !isNum(it.status)) continue;
      items.push({
        auctionId: it.id, itemId: it.itemID, itemKey: String(it.itemID), quantity: it.qty, buyout: optNum(it.buyout), bid: optNum(it.bid),
        timeLeftS: optNum(it.timeLeftS), status: it.status,
      });
    }
    guarded(key, "owned list", () => {
      if (store.sales.replaceOwned(account, ow.character, house.id, ow.at * 1000, items)) result.sales.owned++;
    });
  };

  const importInventory = (account: string, rec: GameInventoryRecord) => {
    const key = `inventory:${String(rec.character)}:${String(rec.location)}`;
    if (!nonEmpty(rec.character) || !isNum(rec.at) || (rec.location !== "bags" && rec.location !== "bank") || !isStr(rec.data)) {
      return skip(key, "inventory record is incomplete; not imported");
    }
    const house = salesHouse(rec.faction, rec.region, rec.ruleset);
    if (typeof house === "string") return skip(key, house);
    const location = rec.location;
    guarded(key, "inventory snapshot", () => {
      if (store.sales.replaceInventory(account, rec.character, location, house.id, rec.at * 1000, decodeInventoryData(rec.data))) result.inventory++;
    });
  };

  const importCharacters = (account: string, chars: GameCharacterRecord[]) => {
    const known = new Map(store.sales.characters().filter((c) => c.account === account).map((c) => [c.name, c.surname]));
    for (const c of chars) {
      if (!nonEmpty(c.name) || !isStr(c.surname) || !isNum(c.at)) continue;
      guarded(`character:${c.name}`, "character", () => {
        store.sales.noteCharacter(account, c.name, c.surname, c.at * 1000);
        if (known.get(c.name) !== c.surname) result.sales.characters++;
        known.set(c.name, c.surname);
      });
    }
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
    if (!SAVE_FORMATS.has(parsed.version)) {
      o.log(
        parsed.version > NEWEST_FORMAT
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
    for (const cap of parsed.cheapest) {
      if (typeof cap.id !== "string" || !cap.id) continue;
      importCapture(cap);
    }
    const account = accountOf(f.path);
    for (const p of parsed.posts) importPost(account, p);
    importMailFile(f.path, account, parsed.mail);
    for (const ow of parsed.owned) importOwned(account, ow);
    for (const rec of parsed.inventory) importInventory(account, rec);
    importCharacters(account, parsed.characters);
    const named = mergeSuffixes(store, parsed.suffixes);
    if (named > 0) result.suffixNames = (result.suffixNames ?? 0) + named;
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
