import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync, existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { weightedPercentile, type ItemSummary, type LadderStep, type SnapshotSummary } from "./summarize.js";
import type { CommodityFlag } from "./gameFormat.js";
import { overlayLadder, type CheapestRow, type MappedRow } from "./cheapest.js";
import { SALES_DDL, SalesTables } from "./salesStore.js";
import { decodePrev, encodePrev, type Comparison, type LeftCounts, type PrevAuction, type PrevSnapshot } from "./leftAh.js";

export type Endpoint = "main" | "commodities";

/** `at` is epoch ms (snapshot data time for hourly, start of UTC day for daily). */
export interface PricePoint {
  at: number;
  low: number;
  median: number;
  quantity: number;
}

/**
 * A key's newest hourly row (Blizzard or in-game); `listedNow` is false when its endpoint's current source no longer had
 * it. `cheapest` is set when a capture row newer than the base list supplies `low`, `quantity` and `at` (see cheapestOverlay).
 */
export type LatestRow = ItemSummary & {
  at: number;
  listedNow: boolean;
  cheapest?: { atMs: number; coverage: "full" | "partial"; captureId: string };
};

/** Where an endpoint's current prices come from; `at` is its data time in ms. */
export type PriceSource = { kind: "game" | "blizzard"; at: number; character?: string };

const DAY = 86_400_000;
const DAY_S = 86_400;
/** A daily rollup summarises a day of hourly snapshots, so it counts as 24 hours of history. */
const HOURS_PER_DAILY = 24;
/** A median over a window: its value, distinct UTC days with data, and hours of history. */
/** One baseline observation of a key: its hour's low, median and quantity (at in epoch ms). */
export interface SeriesPoint {
  at: number;
  low: number;
  median: number;
  quantity: number;
}

export type MedianStat = { median: number; days: number; hours: number };
const ENDPOINTS: Endpoint[] = ["main", "commodities"];
const EP_CODE: Record<Endpoint, number> = { main: 0, commodities: 1 };
const EP_NAME: Endpoint[] = ["main", "commodities"]; // indexed by EP_CODE
/**
 * Bump when the schema changes; an older DB is dropped and recreated. Additive tables are
 * created in place instead (GAME_DDL), so existing history survives without a bump.
 */
export const SCHEMA_VERSION = "2";
const OUR_TABLES = ["meta", "snapshots", "keys", "hourly", "daily", "ladder", "game_scans", "game_hourly", "game_ladder", "game_captures", "game_cheapest", "left_prev", "left_intervals", "left_hourly", "left_daily", "left_days", "left_sold_daily"];
/**
 * In-game AH scans, beside the Blizzard tables; run on every open so a v2 DB gains them in place.
 * `main_keys`/`commodity_keys` count the scan's keys per endpoint: a scan observed only the endpoints it
 * has keys for (GAME_SCAN_KEY_COLUMNS adds them to a DB from before they existed). `game_captures`/`game_cheapest` hold
 * in-game cheapest-price captures (one row per item key per capture, `at_s` when it was seen, with its capture's coverage),
 * kept CAPTURE_KEEP_MS; they never feed history or medians.
 */
const GAME_DDL = `
  CREATE TABLE IF NOT EXISTS game_scans (
    scan_id TEXT PRIMARY KEY, house INTEGER NOT NULL, at_s INTEGER NOT NULL, character TEXT NOT NULL, auctions INTEGER NOT NULL,
    main_keys INTEGER NOT NULL DEFAULT 0, commodity_keys INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS game_hourly (
    key_id INTEGER NOT NULL, at_s INTEGER NOT NULL,
    low INTEGER NOT NULL, median INTEGER NOT NULL, quantity INTEGER NOT NULL, listings INTEGER NOT NULL,
    PRIMARY KEY (key_id, at_s)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS game_ladder (
    house INTEGER NOT NULL, endpoint TEXT NOT NULL, item_key TEXT NOT NULL,
    price INTEGER NOT NULL, quantity INTEGER NOT NULL,
    PRIMARY KEY (house, endpoint, item_key, price)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS game_scans_house ON game_scans (house, at_s);
  CREATE TABLE IF NOT EXISTS game_captures (
    capture_id TEXT PRIMARY KEY, house INTEGER NOT NULL, started_s INTEGER NOT NULL, ended_s INTEGER NOT NULL,
    full_at_s INTEGER, full_source TEXT, coverage TEXT NOT NULL, character TEXT NOT NULL, items INTEGER NOT NULL, set_aside INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS game_cheapest (
    capture_id TEXT NOT NULL, house INTEGER NOT NULL, item_key TEXT NOT NULL, at_s INTEGER NOT NULL,
    min_price INTEGER NOT NULL, total_qty INTEGER NOT NULL, coverage TEXT NOT NULL,
    PRIMARY KEY (capture_id, item_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS game_cheapest_key ON game_cheapest (house, item_key, at_s);
  CREATE INDEX IF NOT EXISTS game_captures_house ON game_captures (house, ended_s);
`;
/** Capture rows (and captures) are kept this long: the overlay only uses rows newer than the base list. */
const CAPTURE_KEEP_MS = 48 * 3_600_000;
/** game_scans' per-endpoint key-count column. */
const KEYS_COLUMN: Record<Endpoint, "main_keys" | "commodity_keys"> = { main: "main_keys", commodities: "commodity_keys" };
/**
 * Columns added to game_scans after it first shipped, each with the backfill for existing scans: the
 * keys of that endpoint among the scan's hourly rows (a scan whose rows were pruned counts 0, and is
 * too old to be current anyway).
 */
const GAME_SCAN_KEY_COLUMNS = ENDPOINTS.map((ep) => ({
  column: KEYS_COLUMN[ep],
  backfill: `UPDATE game_scans SET ${KEYS_COLUMN[ep]} = (SELECT COUNT(*) FROM keys k JOIN game_hourly gh ON gh.key_id=k.id AND gh.at_s=game_scans.at_s
    WHERE k.house=game_scans.house AND k.ep=${EP_CODE[ep]})`,
}));

/**
 * Market-wide "left the AH" estimate, beside the Blizzard tables; run on every open like GAME_DDL, and dropped with
 * the rest on a schema bump (they are in OUR_TABLES). `left_prev` is the last snapshot's auctions per endpoint (see
 * encodePrev); `left_intervals` one row per compared interval; `left_hourly` its per-key counts; `left_daily` and
 * `left_days` the same summed per UTC day (a day with a `left_days` row reads from them, not from the hourly rows).
 * `left_sold_daily` is what early leavers were listed at, per key, UTC day and unit price; it is written once per
 * interval and never rolled, so a re-rolled day cannot double-count it.
 */
const LEFT_DDL = `
  CREATE TABLE IF NOT EXISTS left_prev (
    house INTEGER NOT NULL, endpoint TEXT NOT NULL, at_s INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (house, endpoint)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS left_intervals (
    house INTEGER NOT NULL, ep INTEGER NOT NULL, at_s INTEGER NOT NULL, gap_s INTEGER NOT NULL, PRIMARY KEY (house, ep, at_s)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS left_hourly (
    key_id INTEGER NOT NULL, at_s INTEGER NOT NULL, early_qty INTEGER NOT NULL, early_listings INTEGER NOT NULL,
    early_cheap_qty INTEGER NOT NULL, late_qty INTEGER NOT NULL, late_listings INTEGER NOT NULL, partial_qty INTEGER NOT NULL,
    prev_qty INTEGER NOT NULL, PRIMARY KEY (key_id, at_s)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS left_daily (
    key_id INTEGER NOT NULL, day INTEGER NOT NULL, early_qty INTEGER NOT NULL, early_listings INTEGER NOT NULL,
    early_cheap_qty INTEGER NOT NULL, late_qty INTEGER NOT NULL, late_listings INTEGER NOT NULL, partial_qty INTEGER NOT NULL,
    PRIMARY KEY (key_id, day)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS left_days (
    house INTEGER NOT NULL, ep INTEGER NOT NULL, day INTEGER NOT NULL, covered_s INTEGER NOT NULL, intervals INTEGER NOT NULL,
    PRIMARY KEY (house, ep, day)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS left_sold_daily (
    key_id INTEGER NOT NULL, day INTEGER NOT NULL, price INTEGER NOT NULL, qty INTEGER NOT NULL, auctions INTEGER NOT NULL,
    PRIMARY KEY (key_id, day, price)
  ) WITHOUT ROWID;
`;

/** The estimate of a window: covered time per endpoint, and the counts per item key (prevQty is not kept in the daily rollup, so it is 0 here). */
export interface LeftEstimate {
  covered: Record<Endpoint, { seconds: number; days: number }>;
  keys: Map<string, LeftCounts & { endpoint: Endpoint }>;
}

/** One imported in-game scan; `atMs` is when it ended (stored as whole seconds). */
export interface GameScanMeta {
  scanId: string;
  house: number;
  atMs: number;
  character: string;
  auctions: number;
}
/**
 * One imported cheapest-price capture (one AH visit); times are ms, stored as whole seconds. `fullAtMs`/`fullSource`
 * are set when browse results reached the full list (by our own query or another's).
 */
export interface CaptureMeta {
  captureId: string;
  house: number;
  startedMs: number;
  endedMs: number;
  fullAtMs?: number;
  fullSource?: "self" | "other";
  coverage: "full" | "partial";
  character: string;
  items: number;
  setAside: number;
}

/** What cheapestOverlay lays over the base list: per key its capture row, and the keys a full capture marks not listed now. */
export interface CheapestOverlay {
  rows: Map<string, CheapestRow>;
  unlisted: Set<string>;
}
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
/** Meta key: first UTC day whose hourly rows have never been pruned. */
const HOURLY_KEPT_FROM = "hourly_kept_from_day";
const BLIZZARD_LADDERS = "SELECT item_key, price, quantity FROM ladder WHERE house=?1 AND endpoint=?2 ORDER BY item_key, price";

const dayStart = (ms: number): number => Math.floor(ms / DAY) * DAY;
const dayNum = (ms: number): number => Math.floor(ms / DAY);
/** First whole second at or after `ms`, so `at_s >= toS(fromMs)` keeps exactly the rows with at >= fromMs. */
const toS = (ms: number): number => Math.ceil(ms / 1000);

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

const numbers = (csv: unknown): number[] => String(csv).split(",").map(Number);

/** The LatestRow fields a capture row sets: its time, listed now, and where it came from. */
const fromCapture = (c: CheapestRow): Pick<LatestRow, "at" | "listedNow" | "cheapest"> => ({
  at: c.atMs,
  listedNow: true,
  cheapest: { atMs: c.atMs, coverage: c.coverage, captureId: c.captureId },
});

interface HourlyAgg {
  low: number;
  medians: number[];
  maxQuantity: number;
}

interface Row {
  [k: string]: number | string | null;
}

const HOUR_S = 3600;
/** Whether key row `k` still has rows in any history table (Blizzard hourly, daily, in-game hourly). */
const HAS_ROWS = (k: string) => `(EXISTS (SELECT 1 FROM hourly WHERE hourly.key_id=${k}.id) OR EXISTS (SELECT 1 FROM daily WHERE daily.key_id=${k}.id)
      OR EXISTS (SELECT 1 FROM game_hourly WHERE game_hourly.key_id=${k}.id))`;
/** The clock hour of a row's `at_s`, as a range on `hourly`'s primary key. */
const IN_HOUR = (t: string) => `hourly.at_s>=${t}.at_s/${HOUR_S}*${HOUR_S} AND hourly.at_s<${t}.at_s/${HOUR_S}*${HOUR_S}+${HOUR_S}`;
/**
 * Baseline observations: at most one per key per clock hour, its Blizzard row if it has one, else the
 * hour's newest game row, so several in-game scans in an evening weigh no more than an hour of
 * Blizzard data. `gameCte` is the game half for house ?1 since ?2 (and before ?3 with `upper`), as CTE
 * `gobs(key_id, at_s, low, median, quantity)`: the game rows that count. Rows in an hour with a
 * Blizzard row are dropped before they are ranked (the check depends only on key and hour, the
 * window's partition, so the rule is the same), so a game scan in a Blizzard hour costs an index probe
 * per row rather than a place in the window's sort.
 */
const gameCte = (upper: boolean) => `WITH g AS (
    SELECT game_hourly.key_id AS key_id, game_hourly.at_s AS at_s, game_hourly.low AS low, game_hourly.median AS median, game_hourly.quantity AS quantity,
      ROW_NUMBER() OVER (PARTITION BY game_hourly.key_id, game_hourly.at_s/${HOUR_S} ORDER BY game_hourly.at_s DESC) AS rn
    FROM keys k JOIN game_hourly ON game_hourly.key_id=k.id AND game_hourly.at_s>=?2${upper ? " AND game_hourly.at_s<?3" : ""}
    WHERE k.house=?1 AND NOT EXISTS (SELECT 1 FROM hourly WHERE hourly.key_id=game_hourly.key_id AND ${IN_HOUR("game_hourly")})
  ), gobs AS (
    SELECT key_id, at_s, low, median, quantity FROM g WHERE rn=1
  )`;
/** Both halves as CTE `obs(key_id, at_s, low, median, quantity)` (see gameCte). */
const baselineCte = (upper: boolean) => `${gameCte(upper)}, obs AS (
    SELECT k.id AS key_id, hourly.at_s AS at_s, hourly.low AS low, hourly.median AS median, hourly.quantity AS quantity
    FROM keys k JOIN hourly ON hourly.key_id=k.id AND hourly.at_s>=?2${upper ? " AND hourly.at_s<?3" : ""} WHERE k.house=?1
    UNION ALL
    SELECT key_id, at_s, low, median, quantity FROM gobs
  ) `;

/**
 * Every key's baseline observations of house ?1 in [?2, ?3) that fall in one of `n` spans [?4, ?5), [?6, ?7), ...: one
 * index range per key with the spans filtered in SQL, much cheaper than one query per span.
 */
export const baselineSpansSql = (n: number) =>
  `${baselineCte(true)}SELECT kk.item_key AS item_key, obs.at_s AS at_s, obs.low AS low, obs.median AS median, obs.quantity AS quantity
    FROM obs JOIN keys kk ON kk.id=obs.key_id
    WHERE ${Array.from({ length: n }, (_, i) => `(obs.at_s>=?${4 + 2 * i} AND obs.at_s<?${5 + 2 * i})`).join(" OR ")}`;

/**
 * Hot-path SQL, exported so tests can assert their query plans (no full `SCAN hourly`).
 * `hourly` is never aliased, so a scan of it shows up as "SCAN hourly" in EXPLAIN QUERY PLAN.
 */
export const STORE_SQL = {
  /** Newest snapshot per (house, endpoint) with its stored listing total (bare-column MAX). */
  listingCounts: "SELECT house, endpoint, MAX(last_modified) AS m, listings FROM snapshots GROUP BY house, endpoint",
  /**
   * Sargable on (house, item_id); sorted in JS, because ORDER BY item_key would tempt the planner into the (house, item_key)
   * index. Also the keys of the item in game_cheapest (a capture-only item has no keys row): `<id>` and `<id>:...`, with
   * ?3 the item id as text (a JS number binds as REAL, so a cast of ?2 would read "8888.0").
   */
  itemKeysForItem: `SELECT k.item_key AS item_key FROM keys k INDEXED BY keys_item WHERE k.house=?1 AND k.item_id=?2 AND ${HAS_ROWS("k")}
    UNION SELECT item_key FROM game_cheapest WHERE house=?1 AND item_key=?3
    UNION SELECT item_key FROM game_cheapest WHERE house=?1 AND item_key>=?3||':' AND item_key<?3||';'`,
  /** Item ids of house ?1 with a bonus-id key that still has rows: itemKeysForItem's ":" test for every item at once. */
  bonusItems: `SELECT DISTINCT k.item_id AS item_id FROM keys k WHERE k.house=?1 AND instr(k.item_key, ':')>0 AND ${HAS_ROWS("k")}`,
  /** The house's (?1) captures, newest end first (a tie on the second broken by capture id). */
  houseCaptures: "SELECT capture_id, started_s, ended_s, coverage FROM game_captures WHERE house=?1 ORDER BY ended_s DESC, capture_id DESC",
  /** Per key of house ?1: its newest capture row seen at or after ?2 (bare-column MAX). */
  cheapestNewest: `SELECT item_key, MAX(at_s) AS at_s, capture_id, min_price, total_qty, coverage FROM game_cheapest
    WHERE house=?1 AND at_s>=?2 GROUP BY item_key`,
  /** cheapestNewest for the keys in JSON array ?3 only. */
  cheapestNewestKeys: `SELECT item_key, MAX(at_s) AS at_s, capture_id, min_price, total_qty, coverage FROM game_cheapest
    WHERE house=?1 AND item_key IN (SELECT value FROM json_each(?3)) AND at_s>=?2 GROUP BY item_key`,
  /** CTE prefix `g` (game rows ranked per key and hour) and `gobs` (those that count) of house ?1 since ?2 (see gameCte). */
  gameObs: gameCte(false),
  /** CTE prefix `obs`: the house's (?1) baseline observations since ?2, one per key per hour (see gameCte). */
  baselineObs: baselineCte(false),
  /** Every key's baseline observations of house ?1 since ?2, one per key per hour, unordered (sorted in JS). */
  baselineSeries: `${baselineCte(false)}SELECT kk.item_key AS item_key, obs.at_s AS at_s, obs.low AS low, obs.median AS median, obs.quantity AS quantity
    FROM obs JOIN keys kk ON kk.id=obs.key_id`,
  /** One key's (?1) baseline observations since ?2, one per hour, in time order. */
  baselineKey: `WITH g AS (
      SELECT game_hourly.at_s AS at_s, game_hourly.low AS low, game_hourly.median AS median, game_hourly.quantity AS quantity,
        ROW_NUMBER() OVER (PARTITION BY game_hourly.at_s/${HOUR_S} ORDER BY game_hourly.at_s DESC) AS rn
      FROM game_hourly WHERE game_hourly.key_id=?1 AND game_hourly.at_s>=?2
        AND NOT EXISTS (SELECT 1 FROM hourly WHERE hourly.key_id=?1 AND ${IN_HOUR("game_hourly")})
    )
    SELECT hourly.at_s AS at_s, hourly.low AS low, hourly.median AS median, hourly.quantity AS quantity
    FROM hourly WHERE hourly.key_id=?1 AND hourly.at_s>=?2
    UNION ALL
    SELECT at_s, low, median, quantity FROM g WHERE rn=1
    ORDER BY at_s`,
  /** A key's (?1) oldest row in either hourly table. */
  oldestObs: `SELECT MIN(m) AS m FROM (SELECT MIN(hourly.at_s) AS m FROM hourly WHERE hourly.key_id=?1
    UNION ALL SELECT MIN(game_hourly.at_s) FROM game_hourly WHERE game_hourly.key_id=?1)`,
  /** One closed UTC day [?2, ?3) of one house, aggregated per key from its baseline observations; medians come back as a list for JS. */
  rollupDay: `${baselineCte(true)}SELECT key_id, MIN(low) AS low, MAX(quantity) AS max_quantity, group_concat(median) AS medians
    FROM obs GROUP BY key_id`,
  /** Drops one day's (?2) daily rows of a house's keys, before that day is rolled again. */
  dropDailyDay: "DELETE FROM daily WHERE key_id IN (SELECT id FROM keys WHERE house=?1) AND day=?2",
  /** Whether any key of house ?1 has a daily row for day ?2. */
  dayRolled: "SELECT 1 AS x FROM keys k JOIN daily ON daily.key_id=k.id AND daily.day=?2 WHERE k.house=?1 LIMIT 1",
  pruneHourly: "DELETE FROM hourly WHERE key_id IN (SELECT id FROM keys WHERE house=?1) AND at_s<?2",
  pruneDaily: "DELETE FROM daily WHERE key_id IN (SELECT id FROM keys WHERE house=?1) AND day<?2",
  pruneGameHourly: "DELETE FROM game_hourly WHERE key_id IN (SELECT id FROM keys WHERE house=?1) AND at_s<?2",
  /** The house's newest game scan; tie on the second broken by scan id. */
  lastGameScan: "SELECT scan_id, at_s, character, auctions FROM game_scans WHERE house=?1 ORDER BY at_s DESC, scan_id DESC LIMIT 1",
  /** The house's newest game scan with main keys (its newest game observation of main), like lastGameScan. */
  lastGameScanMain: "SELECT scan_id, at_s, character, auctions FROM game_scans WHERE house=?1 AND main_keys>0 ORDER BY at_s DESC, scan_id DESC LIMIT 1",
  /** The house's newest game scan with commodity keys, like lastGameScan. */
  lastGameScanCommodities:
    "SELECT scan_id, at_s, character, auctions FROM game_scans WHERE house=?1 AND commodity_keys>0 ORDER BY at_s DESC, scan_id DESC LIMIT 1",
  /** One key's newest in-game row. */
  latestGameHourly: "SELECT at_s, low, median, quantity, listings FROM game_hourly WHERE key_id=?1 ORDER BY at_s DESC LIMIT 1",
  /** Every game ladder step of one endpoint of a house. */
  gameLadders: "SELECT item_key, price, quantity FROM game_ladder WHERE house=?1 AND endpoint=?2 ORDER BY item_key, price",
  /**
   * Per key: the Blizzard half of the baseline since ?2 (seconds): its hourly medians and the UTC days
   * they cover. Grouped apart from mediansGame (and merged in JS) because grouping their union needs a
   * sort of every row, several times slower on a large house.
   */
  mediansHourly: `SELECT k.item_key AS item_key, group_concat(hourly.median) AS medians, group_concat(DISTINCT hourly.at_s/${DAY_S}) AS days
    FROM keys k JOIN hourly ON hourly.key_id=k.id AND hourly.at_s>=?2
    WHERE k.house=?1 GROUP BY k.item_key`,
  /** Per key: the game half of the baseline since ?2 (one per hour without a Blizzard row), like mediansHourly. */
  mediansGame: `${gameCte(false)} SELECT k.item_key AS item_key, group_concat(gobs.median) AS medians, group_concat(DISTINCT gobs.at_s/${DAY_S}) AS days
    FROM gobs JOIN keys k ON k.id=gobs.key_id GROUP BY gobs.key_id`,
  /** Per key: daily medians since day ?2, only for days before the key's oldest row in either hourly table (no day counts twice). */
  mediansDaily: `SELECT k.item_key AS item_key, group_concat(daily.median) AS medians, COUNT(*) AS days
    FROM keys k JOIN daily ON daily.key_id=k.id AND daily.day>=?2
    WHERE k.house=?1 AND daily.day < MIN(
      COALESCE((SELECT MIN(hourly.at_s) FROM hourly WHERE hourly.key_id=k.id), ${MAX_SAFE}),
      COALESCE((SELECT MIN(game_hourly.at_s) FROM game_hourly WHERE game_hourly.key_id=k.id), ${MAX_SAFE}))/${DAY_S}
    GROUP BY k.item_key`,
  pruneLeftHourly: "DELETE FROM left_hourly WHERE key_id IN (SELECT id FROM keys WHERE house=?1) AND at_s<?2",
  pruneLeftIntervals: "DELETE FROM left_intervals WHERE house=?1 AND at_s<?2",
  pruneLeftDaily: "DELETE FROM left_daily WHERE key_id IN (SELECT id FROM keys WHERE house=?1) AND day<?2",
  pruneLeftSoldDaily: "DELETE FROM left_sold_daily WHERE key_id IN (SELECT id FROM keys WHERE house=?1) AND day<?2",
  /** Sale prices of the keys in JSON array ?3 since day ?2, ascending by price. */
  soldSince: `SELECT k.item_key AS item_key, s.price AS price, SUM(s.qty) AS qty, SUM(s.auctions) AS auctions
    FROM keys k JOIN left_sold_daily s ON s.key_id=k.id AND s.day>=?2
    WHERE k.house=?1 AND k.item_key IN (SELECT value FROM json_each(?3)) GROUP BY k.id, s.price ORDER BY k.id, s.price`,
  oldestSoldDay: "SELECT MIN(s.day) AS d FROM keys k JOIN left_sold_daily s ON s.key_id=k.id WHERE k.house=?1",
  pruneLeftDays: "DELETE FROM left_days WHERE house=?1 AND day<?2",
  /** Rolls closed day ?2 (rows in [?3, ?4)) of house ?1 into left_daily / left_days; replaces what is there. */
  leftRollDaily: `INSERT OR REPLACE INTO left_daily (key_id, day, early_qty, early_listings, early_cheap_qty, late_qty, late_listings, partial_qty)
    SELECT h.key_id, ?2, ${"SUM(h.early_qty), SUM(h.early_listings), SUM(h.early_cheap_qty), SUM(h.late_qty), SUM(h.late_listings), SUM(h.partial_qty)"}
    FROM keys k JOIN left_hourly h ON h.key_id=k.id AND h.at_s>=?3 AND h.at_s<?4 WHERE k.house=?1 GROUP BY h.key_id`,
  leftRollDays: `INSERT OR REPLACE INTO left_days (house, ep, day, covered_s, intervals)
    SELECT house, ep, ?2, SUM(gap_s), COUNT(*) FROM left_intervals WHERE house=?1 AND at_s>=?3 AND at_s<?4 GROUP BY ep`,
  /** Per key (restricted to JSON array ?3 for leftKeysRows): the window's counts since day ?2: rolled days from left_daily, then hourly rows of days with no left_days row (of any endpoint). */
  leftKeysRolled: `SELECT k.item_key AS item_key, k.ep AS ep, SUM(d.early_qty) AS early_qty, SUM(d.early_listings) AS early_listings, SUM(d.early_cheap_qty) AS early_cheap_qty,
      SUM(d.late_qty) AS late_qty, SUM(d.late_listings) AS late_listings, SUM(d.partial_qty) AS partial_qty
    FROM keys k JOIN left_daily d ON d.key_id=k.id AND d.day>=?2 WHERE k.house=?1 GROUP BY k.id`,
  leftKeysHourly: `SELECT k.item_key AS item_key, k.ep AS ep, SUM(h.early_qty) AS early_qty, SUM(h.early_listings) AS early_listings, SUM(h.early_cheap_qty) AS early_cheap_qty,
      SUM(h.late_qty) AS late_qty, SUM(h.late_listings) AS late_listings, SUM(h.partial_qty) AS partial_qty
    FROM keys k JOIN left_hourly h ON h.key_id=k.id AND h.at_s>=?2*${DAY_S}
    WHERE k.house=?1 AND NOT EXISTS (SELECT 1 FROM left_days x WHERE x.house=k.house AND x.ep IN (0,1) AND x.day=h.at_s/${DAY_S}) GROUP BY k.id`,
  leftKeysRolledOnly: `SELECT k.item_key AS item_key, k.ep AS ep, SUM(d.early_qty) AS early_qty, SUM(d.early_listings) AS early_listings, SUM(d.early_cheap_qty) AS early_cheap_qty,
      SUM(d.late_qty) AS late_qty, SUM(d.late_listings) AS late_listings, SUM(d.partial_qty) AS partial_qty
    FROM keys k JOIN left_daily d ON d.key_id=k.id AND d.day>=?2 WHERE k.house=?1 AND k.item_key IN (SELECT value FROM json_each(?3)) GROUP BY k.id`,
  leftKeysHourlyOnly: `SELECT k.item_key AS item_key, k.ep AS ep, SUM(h.early_qty) AS early_qty, SUM(h.early_listings) AS early_listings, SUM(h.early_cheap_qty) AS early_cheap_qty,
      SUM(h.late_qty) AS late_qty, SUM(h.late_listings) AS late_listings, SUM(h.partial_qty) AS partial_qty
    FROM keys k JOIN left_hourly h ON h.key_id=k.id AND h.at_s>=?2*${DAY_S}
    WHERE k.house=?1 AND k.item_key IN (SELECT value FROM json_each(?3))
      AND NOT EXISTS (SELECT 1 FROM left_days x WHERE x.house=k.house AND x.ep IN (0,1) AND x.day=h.at_s/${DAY_S}) GROUP BY k.id`,
  /** Covered time per endpoint since day ?2: rolled days, then the intervals of days with no left_days row (of any endpoint). */
  leftCoveredRolled: "SELECT ep, SUM(covered_s) AS s, COUNT(*) AS days FROM left_days WHERE house=?1 AND day>=?2 GROUP BY ep",
  leftCoveredHourly: `SELECT i.ep AS ep, SUM(i.gap_s) AS s, COUNT(DISTINCT i.at_s/${DAY_S}) AS days FROM left_intervals i
    WHERE i.house=?1 AND i.at_s>=?2*${DAY_S} AND NOT EXISTS (SELECT 1 FROM left_days x WHERE x.house=i.house AND x.ep IN (0,1) AND x.day=i.at_s/${DAY_S}) GROUP BY i.ep`,
} as const;

/**
 * Persistent auction price history. Public times are epoch ms; hourly rows store seconds
 * and daily rows store the UTC day number. Safe for several processes sharing one file
 * (WAL, busy timeout, one IMMEDIATE transaction per save).
 */
export class AuctionStore {
  private db: DatabaseSync;
  private dbPath: string;
  private stmts = new Map<string, StatementSync>();
  /** house -> item key -> {id, endpoint code}; only ever extended, and dropped on a failed save. */
  private keyCache = new Map<number, Map<string, { id: number; ep: number }>>();
  private localWrites = 0;
  /** The user's own sales record (ah_* tables; never dropped by a schema rebuild). */
  readonly sales: SalesTables;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout=5000");
    // Must precede the first CREATE TABLE of a new file; lets incremental_vacuum free disk after a prune.
    this.db.exec("PRAGMA auto_vacuum=INCREMENTAL");
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec("PRAGMA synchronous=NORMAL");
    this.ensureSchema();
    this.sales = new SalesTables(this.db, () => {
      this.localWrites++;
    });
  }

  private ensureSchema(): void {
    let rebuilt = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const tables = new Set(
        (this.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as Row[]).map((r) => String(r.name)),
      );
      const version = tables.has("meta")
        ? (this.db.prepare("SELECT v FROM meta WHERE k='schema_version'").get() as Row | undefined)?.v
        : undefined;
      if (version === SCHEMA_VERSION) {
        this.db.exec(GAME_DDL);
        this.db.exec(LEFT_DDL);
      this.db.exec(SALES_DDL);
        this.addGameScanColumns();
        this.db.exec("COMMIT");
        return;
      }
      const ours = OUR_TABLES.filter((t) => tables.has(t));
      if (ours.length > 0) {
        console.error("[wow-forever-mcp] auction DB schema changed; starting fresh history");
        for (const t of ours) this.db.exec(`DROP TABLE ${t}`);
        rebuilt = true;
      }
      this.db.exec(`
        CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE snapshots (
          house INTEGER NOT NULL, endpoint TEXT NOT NULL, last_modified INTEGER NOT NULL, listings INTEGER NOT NULL,
          PRIMARY KEY (house, endpoint, last_modified)
        ) WITHOUT ROWID;
        CREATE TABLE keys (
          id INTEGER PRIMARY KEY, house INTEGER NOT NULL, item_key TEXT NOT NULL, item_id INTEGER NOT NULL,
          ep INTEGER NOT NULL DEFAULT 0,
          UNIQUE (house, item_key)
        );
        CREATE INDEX keys_item ON keys (house, item_id);
        CREATE TABLE hourly (
          key_id INTEGER NOT NULL, at_s INTEGER NOT NULL,
          low INTEGER NOT NULL, median INTEGER NOT NULL, quantity INTEGER NOT NULL, listings INTEGER NOT NULL,
          PRIMARY KEY (key_id, at_s)
        ) WITHOUT ROWID;
        CREATE TABLE daily (
          key_id INTEGER NOT NULL, day INTEGER NOT NULL,
          low INTEGER NOT NULL, median INTEGER NOT NULL, avg_median INTEGER NOT NULL, max_quantity INTEGER NOT NULL,
          PRIMARY KEY (key_id, day)
        ) WITHOUT ROWID;
        CREATE TABLE ladder (
          house INTEGER NOT NULL, endpoint TEXT NOT NULL, item_key TEXT NOT NULL,
          price INTEGER NOT NULL, quantity INTEGER NOT NULL,
          PRIMARY KEY (house, endpoint, item_key, price)
        ) WITHOUT ROWID;
      `);
      this.db.exec(GAME_DDL);
      this.db.exec(LEFT_DDL);
      this.db.exec(SALES_DDL);
      this.db.prepare("INSERT INTO meta (k, v) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
      this.db.exec("COMMIT");
    } catch (e) {
      this.rollback();
      throw e;
    }
    if (rebuilt) {
      // An existing file only switches auto_vacuum mode on VACUUM; the tables are empty now, so it is cheap.
      try {
        this.db.exec("PRAGMA auto_vacuum=INCREMENTAL");
        this.db.exec("VACUUM");
      } catch (e) {
        console.error(`[wow-forever-mcp] auction DB vacuum skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** Adds (and backfills) game_scans columns a DB from before them lacks; history is kept. Call inside ensureSchema's transaction. */
  private addGameScanColumns(): void {
    const have = new Set((this.db.prepare("PRAGMA table_info(game_scans)").all() as Row[]).map((r) => String(r.name)));
    for (const { column, backfill } of GAME_SCAN_KEY_COLUMNS) {
      if (have.has(column)) continue;
      this.db.exec(`ALTER TABLE game_scans ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
      this.db.exec(backfill);
    }
  }

  private rollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      /* no transaction active */
    }
  }

  private st(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) this.stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }

  getMeta(k: string): string | undefined {
    const r = this.st("SELECT v FROM meta WHERE k=?").get(k) as Row | undefined;
    return r === undefined ? undefined : String(r.v);
  }

  setMeta(k: string, v: string): void {
    this.st("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
    this.localWrites++;
  }

  /** Changes whenever this or any other connection commits; cheap enough to call per tool call. */
  changeStamp(): string {
    const r = this.st("PRAGMA data_version").get() as Row;
    return `${Object.values(r)[0]}:${this.localWrites}`;
  }

  hasSnapshot(house: number, endpoint: Endpoint, lastModified: number): boolean {
    const r = this.st("SELECT 1 AS x FROM snapshots WHERE house=? AND endpoint=? AND last_modified=?").get(house, endpoint, lastModified);
    return r !== undefined;
  }

  private houseKeys(house: number): Map<string, { id: number; ep: number }> {
    let m = this.keyCache.get(house);
    if (!m) {
      m = new Map();
      for (const r of this.st("SELECT id, item_key, ep FROM keys WHERE house=?").iterate(house) as Iterable<Row>) {
        m.set(String(r.item_key), { id: Number(r.id), ep: Number(r.ep) });
      }
      this.keyCache.set(house, m);
    }
    return m;
  }

  private keyId(house: number, itemKey: string): number | undefined {
    const r = this.st("SELECT id FROM keys WHERE house=? AND item_key=?").get(house, itemKey) as Row | undefined;
    return r === undefined ? undefined : Number(r.id);
  }

  /** Returns false (and stores nothing) if this snapshot is already stored. */
  saveSnapshot(house: number, endpoint: Endpoint, lastModified: number, s: SnapshotSummary): boolean {
    const listings = s.items.reduce((n, i) => n + i.listings, 0);
    const ep = EP_CODE[endpoint];
    const atS = Math.floor(lastModified / 1000);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ins = this.st("INSERT OR IGNORE INTO snapshots (house, endpoint, last_modified, listings) VALUES (?,?,?,?)").run(
        house,
        endpoint,
        lastModified,
        listings,
      );
      if (Number(ins.changes) === 0) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const keys = this.houseKeys(house);
      const newKey = this.st(
        "INSERT INTO keys (house, item_key, item_id, ep) VALUES (?,?,?,?) ON CONFLICT(house, item_key) DO UPDATE SET ep=excluded.ep RETURNING id",
      );
      const setEp = this.st("UPDATE keys SET ep=? WHERE id=?");
      // Blizzard knows a key's endpoint; a game scan may have filed its ladder under the other one.
      const dropGameLadder = this.st("DELETE FROM game_ladder WHERE house=? AND endpoint=? AND item_key=?");
      const otherEndpoint = EP_NAME[1 - ep];
      const hourly = this.st("INSERT OR REPLACE INTO hourly (key_id, at_s, low, median, quantity, listings) VALUES (?,?,?,?,?,?)");
      for (const i of s.items) {
        let k = keys.get(i.itemKey);
        if (!k) {
          // Unknown to this cache, but another connection's game scan may have created it under the other endpoint.
          const r = newKey.get(house, i.itemKey, i.itemId, ep) as Row;
          k = { id: Number(r.id), ep };
          keys.set(i.itemKey, k);
          dropGameLadder.run(house, otherEndpoint, i.itemKey);
        } else if (k.ep !== ep) {
          setEp.run(ep, k.id);
          k.ep = ep;
          dropGameLadder.run(house, otherEndpoint, i.itemKey);
        }
        hourly.run(k.id, atS, i.low, i.median, i.quantity, i.listings);
      }
      this.st("DELETE FROM ladder WHERE house=? AND endpoint=?").run(house, endpoint);
      const lad = this.st("INSERT OR REPLACE INTO ladder (house, endpoint, item_key, price, quantity) VALUES (?,?,?,?,?)");
      for (const [key, steps] of s.ladders) {
        for (const st of steps) lad.run(house, endpoint, key, st.price, st.quantity);
      }
      this.db.exec("COMMIT");
      this.localWrites++;
      return true;
    } catch (e) {
      this.rollback();
      this.keyCache.delete(house);
      throw e;
    }
  }

  /**
   * Stores an in-game scan in the `game_*` tables (never `snapshots`, so `lastModified` stays
   * Blizzard-only). Returns false (and stores nothing) for a known scan id. A key keeps the endpoint
   * it already has; a new one takes it from `kinds` ("c" = commodities, else main). The scan observed
   * only the endpoints it has keys for: an endpoint's game ladder is replaced only by a scan with keys
   * of it that is newer than the last such scan, so an older scan imported late (or one without that
   * endpoint) adds history but no current prices for it. A scan from before the hourly retention (a
   * day already pruned) adds no hourly rows, which would bring back a pruned day's history.
   */
  saveGameScan(meta: GameScanMeta, s: SnapshotSummary, kinds: Map<string, CommodityFlag>): boolean {
    const { house } = meta;
    const atS = Math.floor(meta.atMs / 1000);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prev = ENDPOINTS.map((ep) => {
        const r = this.st(`SELECT MAX(at_s) AS m FROM game_scans WHERE house=? AND ${KEYS_COLUMN[ep]}>0`).get(house) as Row;
        return r.m === null || r.m === undefined ? undefined : Number(r.m);
      });
      const ins = this.st("INSERT OR IGNORE INTO game_scans (scan_id, house, at_s, character, auctions) VALUES (?,?,?,?,?)").run(
        meta.scanId,
        house,
        atS,
        meta.character,
        meta.auctions,
      );
      if (Number(ins.changes) === 0) {
        this.db.exec("ROLLBACK");
        return false;
      }
      // Read from the DB rather than the cache (another connection's snapshot may have corrected an
      // endpoint); an existing key keeps its ep. Entries already cached are refreshed, never dropped.
      const key = this.st(
        "INSERT INTO keys (house, item_key, item_id, ep) VALUES (?,?,?,?) ON CONFLICT(house, item_key) DO UPDATE SET ep=keys.ep RETURNING id, ep",
      );
      const cached = this.keyCache.get(house);
      const keys = new Map<string, { id: number; ep: number }>();
      const resolve = (itemKey: string, itemId: number) => {
        const r = key.get(house, itemKey, itemId, kinds.get(itemKey) === "c" ? EP_CODE.commodities : EP_CODE.main) as Row;
        const k = { id: Number(r.id), ep: Number(r.ep) };
        keys.set(itemKey, k);
        cached?.set(itemKey, { ...k });
        return k;
      };
      const writeHourly = atS >= this.hourlyKeptFrom() * DAY_S;
      const hourly = this.st("INSERT OR REPLACE INTO game_hourly (key_id, at_s, low, median, quantity, listings) VALUES (?,?,?,?,?,?)");
      for (const i of s.items) {
        const k = resolve(i.itemKey, i.itemId);
        if (writeHourly) hourly.run(k.id, atS, i.low, i.median, i.quantity, i.listings);
      }
      for (const itemKey of s.ladders.keys()) if (!keys.has(itemKey)) resolve(itemKey, parseInt(itemKey, 10));
      const counts = ENDPOINTS.map(() => 0);
      for (const k of keys.values()) counts[k.ep]++;
      this.st("UPDATE game_scans SET main_keys=?, commodity_keys=? WHERE scan_id=?").run(counts[EP_CODE.main], counts[EP_CODE.commodities], meta.scanId);
      const lad = this.st("INSERT OR REPLACE INTO game_ladder (house, endpoint, item_key, price, quantity) VALUES (?,?,?,?,?)");
      for (const ep of ENDPOINTS) {
        const code = EP_CODE[ep];
        const p = prev[code];
        if (counts[code] === 0 || (p !== undefined && atS <= p)) continue;
        this.st("DELETE FROM game_ladder WHERE house=? AND endpoint=?").run(house, ep);
        for (const [itemKey, steps] of s.ladders) {
          if (keys.get(itemKey)!.ep !== code) continue;
          for (const st of steps) lad.run(house, ep, itemKey, st.price, st.quantity);
        }
      }
      this.rerollIfRolled(house, atS);
      this.db.exec("COMMIT");
      this.localWrites++;
      return true;
    } catch (e) {
      this.rollback();
      this.keyCache.delete(house);
      throw e;
    }
  }

  /** The house's newest in-game scan by scan time (not import order), whatever it contained. */
  lastGameScan(house: number): GameScanMeta | undefined {
    return this.gameScanRow(STORE_SQL.lastGameScan, house);
  }

  /** The house's newest in-game scan with keys of `endpoint`: its newest game observation of that endpoint. */
  private lastGameScanOf(house: number, endpoint: Endpoint): GameScanMeta | undefined {
    return this.gameScanRow(endpoint === "main" ? STORE_SQL.lastGameScanMain : STORE_SQL.lastGameScanCommodities, house);
  }

  private gameScanRow(sql: string, house: number): GameScanMeta | undefined {
    const r = this.st(sql).get(house) as Row | undefined;
    if (!r) return undefined;
    return { scanId: String(r.scan_id), house, atMs: Number(r.at_s) * 1000, character: String(r.character), auctions: Number(r.auctions) };
  }

  /**
   * Where the endpoint's current prices come from: the newest game scan with keys of that endpoint,
   * when its second is strictly later than the newest Blizzard snapshot's (or there is none), else that
   * snapshot. A scan without keys of an endpoint did not observe it.
   */
  currentSource(house: number, endpoint: Endpoint): PriceSource | undefined {
    return this.currentSources(house)[EP_CODE[endpoint]];
  }

  /** `currentSource` of both endpoints (indexed by EP_CODE). */
  private currentSources(house: number): (PriceSource | undefined)[] {
    return ENDPOINTS.map((ep) => {
      const g = this.lastGameScanOf(house, ep);
      const b = this.lastModified(house, ep);
      if (g && (b === undefined || g.atMs / 1000 > Math.floor(b / 1000))) return { kind: "game", at: g.atMs, character: g.character };
      return b === undefined ? undefined : { kind: "blizzard", at: b };
    });
  }

  hasGameScan(scanId: string): boolean {
    return this.st("SELECT 1 AS x FROM game_scans WHERE scan_id=?").get(scanId) !== undefined;
  }

  /** Newest data time of the house from either source: Blizzard snapshot or in-game scan. */
  lastObservation(house: number): number | undefined {
    const b = this.lastSnapshot(house);
    const g = this.lastGameScan(house)?.atMs;
    if (b === undefined) return g;
    if (g === undefined) return b;
    return Math.max(b, g);
  }

  /**
   * Each key's newest row across Blizzard (`hourly`) and in-game (`game_hourly`) history; on a tie
   * the Blizzard row. `listedNow` says whether it comes from the current source of the key's endpoint.
   * The capture overlay (cheapestOverlay) is laid over it: a capture row gives `low`, `quantity`, `at` and `cheapest`
   * (and `listedNow`; the median is kept), a key a full capture marks unlisted is not listed now, and a key known only
   * from a capture gets a row of its own (its median is unknown, so the capture's min stands in, with no listings).
   */
  latest(house: number, itemKeys: string[]): Map<string, LatestRow> {
    const out = new Map<string, LatestRow>();
    const sources = this.currentSources(house);
    const current = sources.map((src) => (src === undefined ? undefined : Math.floor(src.at / 1000)));
    const overlay = this.overlay(house, itemKeys, sources);
    const keyStmt = this.st("SELECT id, ep FROM keys WHERE house=? AND item_key=?");
    const rowStmt = this.st("SELECT at_s, low, median, quantity, listings FROM hourly WHERE key_id=? ORDER BY at_s DESC LIMIT 1");
    const gameStmt = this.st(STORE_SQL.latestGameHourly);
    for (const key of itemKeys) {
      const c = overlay.rows.get(key);
      const k = keyStmt.get(house, key) as Row | undefined;
      const b = k && (rowStmt.get(Number(k.id)) as Row | undefined);
      const g = k && (gameStmt.get(Number(k.id)) as Row | undefined);
      const r = b && (!g || Number(b.at_s) >= Number(g.at_s)) ? b : g;
      if (!k || !r) {
        if (c) out.set(key, { itemKey: key, itemId: parseInt(key, 10), low: c.minPrice, median: c.minPrice, quantity: c.totalQty, listings: 0, ...fromCapture(c) });
        continue;
      }
      const row: LatestRow = {
        itemKey: key,
        itemId: parseInt(key, 10),
        low: Number(r.low),
        median: Number(r.median),
        quantity: Number(r.quantity),
        listings: Number(r.listings),
        at: Number(r.at_s) * 1000,
        listedNow: Number(r.at_s) === current[Number(k.ep)],
      };
      if (c) Object.assign(row, { low: c.minPrice, quantity: c.totalQty, ...fromCapture(c) });
      else if (overlay.unlisted.has(key)) row.listedNow = false;
      out.set(key, row);
    }
    return out;
  }

  /**
   * Stores a cheapest-price capture in game_captures/game_cheapest (nothing else: history, medians, ladders and
   * snapshots are untouched). Returns false (and stores nothing) for a known capture id. Rows sharing an item key
   * (one item seen at several item levels) merge: lowest min, summed quantity, latest time. Prunes the house's capture
   * rows and captures older than `nowMs` - 48 h in the same transaction.
   */
  saveCheapestCapture(meta: CaptureMeta, rows: MappedRow[], nowMs: number): boolean {
    const s = (ms: number) => Math.floor(ms / 1000);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ins = this.st(
        `INSERT OR IGNORE INTO game_captures (capture_id, house, started_s, ended_s, full_at_s, full_source, coverage, character, items, set_aside)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        meta.captureId,
        meta.house,
        s(meta.startedMs),
        s(meta.endedMs),
        meta.fullAtMs === undefined ? null : s(meta.fullAtMs),
        meta.fullSource ?? null,
        meta.coverage,
        meta.character,
        meta.items,
        meta.setAside,
      );
      if (Number(ins.changes) === 0) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const row = this.st(
        `INSERT INTO game_cheapest (capture_id, house, item_key, at_s, min_price, total_qty, coverage) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT (capture_id, item_key) DO UPDATE SET
           min_price=MIN(min_price, excluded.min_price), total_qty=total_qty+excluded.total_qty, at_s=MAX(at_s, excluded.at_s)`,
      );
      for (const r of rows) row.run(meta.captureId, meta.house, r.itemKey, s(r.atMs), r.minPrice, r.totalQty, meta.coverage);
      const cutoff = toS(nowMs - CAPTURE_KEEP_MS);
      this.st("DELETE FROM game_cheapest WHERE house=? AND at_s<?").run(meta.house, cutoff);
      this.st("DELETE FROM game_captures WHERE house=? AND ended_s<?").run(meta.house, cutoff);
      this.db.exec("COMMIT");
      this.localWrites++;
      return true;
    } catch (e) {
      this.rollback();
      throw e;
    }
  }

  hasCheapestCapture(captureId: string): boolean {
    return this.st("SELECT 1 AS x FROM game_captures WHERE capture_id=?").get(captureId) !== undefined;
  }

  /** The house's newest capture by end time (not import order), whatever its coverage. */
  lastCheapestCapture(house: number): CaptureMeta | undefined {
    const r = this.st(
      `SELECT capture_id, started_s, ended_s, full_at_s, full_source, coverage, character, items, set_aside FROM game_captures
       WHERE house=?1 ORDER BY ended_s DESC, capture_id DESC LIMIT 1`,
    ).get(house) as Row | undefined;
    if (!r) return undefined;
    const meta: CaptureMeta = {
      captureId: String(r.capture_id),
      house,
      startedMs: Number(r.started_s) * 1000,
      endedMs: Number(r.ended_s) * 1000,
      coverage: r.coverage === "full" ? "full" : "partial",
      character: String(r.character),
      items: Number(r.items),
      setAside: Number(r.set_aside),
    };
    if (r.full_at_s !== null && r.full_at_s !== undefined) meta.fullAtMs = Number(r.full_at_s) * 1000;
    if (r.full_source === "self" || r.full_source === "other") meta.fullSource = r.full_source;
    return meta;
  }

  /**
   * The capture rows that correct the house's current prices, for `keys` (default: every key). A key's base time is
   * its endpoint's current source (`currentSources`, whole seconds); a key with no `keys` row (seen only in captures)
   * uses the later of both endpoints'. `rows`: each key's newest capture row seen strictly after its base time.
   * `unlisted`: keys the newest full capture says are not listed now: that capture ended after the key's base time,
   * neither it nor a later capture has a row for the key, and a capture could have mapped the key (no ":" in it and
   * no bonus-id key for its item). An unlisted key is never in `rows`, even when an older capture saw it.
   */
  cheapestOverlay(house: number, keys?: string[]): CheapestOverlay {
    return this.overlay(house, keys, this.currentSources(house));
  }

  /**
   * cheapestOverlay with the current sources already looked up. Grouped queries only (allLadders runs it over a
   * whole house): the house's captures, each key's newest row since the oldest base time, and the keys' endpoints.
   * "Neither the full capture nor a later one has a row" is read off the key's newest row: its capture ended before
   * the full capture's end (one capture per AH visit, so captures don't overlap and later rows are newer).
   */
  private overlay(house: number, keys: string[] | undefined, sources: (PriceSource | undefined)[]): CheapestOverlay {
    const rows = new Map<string, CheapestRow>();
    const unlisted = new Set<string>();
    if (keys !== undefined && keys.length === 0) return { rows, unlisted };
    const captures = this.st(STORE_SQL.houseCaptures).all(house) as Row[];
    const baseS = sources.map((src) => (src === undefined ? 0 : Math.floor(src.at / 1000)));
    // Rows are seen before their capture ends: if every capture ended by the oldest base time, none applies.
    if (captures.length === 0 || Number(captures[0].ended_s) <= Math.min(...baseS)) return { rows, unlisted };
    const endedOf = new Map(captures.map((c) => [String(c.capture_id), Number(c.ended_s)]));
    const full = captures.find((c) => c.coverage === "full");
    const fullEnded = full === undefined ? undefined : Number(full.ended_s);
    const newKeyBase = Math.max(...baseS);
    // Rows newer than the oldest base time, and every row of the full capture or a later one.
    const from = Math.min(Math.min(...baseS) + 1, full === undefined ? Infinity : Number(full.started_s));
    const json = keys === undefined ? undefined : JSON.stringify(keys);
    const eps = new Map<string, number>();
    const epRows =
      json === undefined
        ? this.st("SELECT item_key, ep FROM keys WHERE house=?1").iterate(house)
        : this.st("SELECT item_key, ep FROM keys WHERE house=?1 AND item_key IN (SELECT value FROM json_each(?2))").iterate(house, json);
    for (const r of epRows as Iterable<Row>) eps.set(String(r.item_key), Number(r.ep));
    const newest = new Map<string, Row>();
    const newestRows =
      json === undefined
        ? this.st(STORE_SQL.cheapestNewest).iterate(house, from)
        : this.st(STORE_SQL.cheapestNewestKeys).iterate(house, from, json);
    for (const r of newestRows as Iterable<Row>) newest.set(String(r.item_key), r);
    let bonus: Set<number> | undefined;
    const bonusMemo = new Map<number, boolean>();
    const hasBonus = (itemId: number): boolean => {
      if (json === undefined) {
        bonus ??= new Set((this.st(STORE_SQL.bonusItems).all(house) as Row[]).map((r) => Number(r.item_id)));
        return bonus.has(itemId);
      }
      let b = bonusMemo.get(itemId);
      if (b === undefined) bonusMemo.set(itemId, (b = this.itemKeysForItem(house, itemId).some((k) => k.includes(":"))));
      return b;
    };
    for (const key of new Set([...eps.keys(), ...newest.keys()])) {
      const ep = eps.get(key);
      const base = ep === undefined ? newKeyBase : baseS[ep];
      const r = newest.get(key);
      if (
        fullEnded !== undefined &&
        fullEnded > base &&
        (r === undefined || (endedOf.get(String(r.capture_id)) ?? -Infinity) < fullEnded) &&
        !key.includes(":") &&
        !hasBonus(parseInt(key, 10))
      ) {
        unlisted.add(key);
      } else if (r !== undefined && Number(r.at_s) > base) {
        rows.set(key, {
          itemKey: key,
          minPrice: Number(r.min_price),
          totalQty: Number(r.total_qty),
          atMs: Number(r.at_s) * 1000,
          coverage: r.coverage === "full" ? "full" : "partial",
          captureId: String(r.capture_id),
        });
      }
    }
    return { rows, unlisted };
  }

  /** Lays an overlay over base ladders (in place): capture rows corrected by overlayLadder (or added), unlisted keys dropped. */
  private withOverlay(ladders: Map<string, LadderStep[]>, overlay: CheapestOverlay): Map<string, LadderStep[]> {
    for (const key of overlay.unlisted) ladders.delete(key);
    for (const [key, row] of overlay.rows) ladders.set(key, overlayLadder(ladders.get(key), row));
    return ladders;
  }

  /**
   * `"hourly"`: every row of both sources since `fromMs`, merged by time (each game scan shows; a
   * Blizzard row first on a tie). `"daily"`: daily rollups, plus days not rolled yet aggregated
   * from baseline observations (one per hour) like the rollup.
   */
  history(house: number, itemKey: string, fromMs: number, granularity: "hourly" | "daily"): PricePoint[] {
    const id = this.keyId(house, itemKey);
    if (id === undefined) return [];
    if (granularity === "hourly") {
      const rows = this.st(
        `SELECT at_s, low, median, quantity, 0 AS src FROM hourly WHERE key_id=?1 AND at_s>=?2
         UNION ALL SELECT at_s, low, median, quantity, 1 AS src FROM game_hourly WHERE key_id=?1 AND at_s>=?2 ORDER BY at_s, src`,
      ).all(id, toS(fromMs)) as Row[];
      return rows.map((r) => ({
        at: Number(r.at_s) * 1000,
        low: Number(r.low),
        median: Number(r.median),
        quantity: Number(r.quantity),
      }));
    }
    const points = new Map<number, PricePoint>();
    for (const r of this.st("SELECT day, low, median, max_quantity FROM daily WHERE key_id=? AND day>=?").all(id, dayNum(fromMs)) as Row[]) {
      const at = Number(r.day) * DAY;
      points.set(at, { at, low: Number(r.low), median: Number(r.median), quantity: Number(r.max_quantity) });
    }
    for (const [day, agg] of this.aggregateHourly(id, fromMs)) {
      if (points.has(day)) continue;
      points.set(day, { at: day, low: agg.low, median: median(agg.medians), quantity: agg.maxQuantity });
    }
    return [...points.values()].sort((a, b) => a.at - b.at);
  }

  /** Each key's `history(..., "daily")` median for the UTC day holding `dayMs`; keys with no point that day are left out. */
  dayMedians(house: number, itemKeys: string[], dayMs: number): Map<string, number> {
    const day = dayStart(dayMs);
    const out = new Map<string, number>();
    for (const key of itemKeys) {
      const p = this.history(house, key, day, "daily").find((x) => x.at === day);
      if (p) out.set(key, p.median);
    }
    return out;
  }

  /** Aggregates one key's baseline observations (at >= fromMs, one per hour) by UTC day, using the rollup formulas. */
  private aggregateHourly(keyId: number, fromMs: number): Map<number, HourlyAgg> {
    const days = new Map<number, HourlyAgg>();
    for (const r of this.st(STORE_SQL.baselineKey).iterate(keyId, toS(fromMs)) as Iterable<Row>) {
      const d = dayStart(Number(r.at_s) * 1000);
      let a = days.get(d);
      if (!a) {
        a = { low: Number(r.low), medians: [], maxQuantity: 0 };
        days.set(d, a);
      }
      a.low = Math.min(a.low, Number(r.low));
      a.medians.push(Number(r.median));
      a.maxQuantity = Math.max(a.maxQuantity, Number(r.quantity));
    }
    return days;
  }

  /**
   * Median of every baseline median since `fromMs` (one per hour: Blizzard's, else the hour's newest
   * game scan), plus the daily medians of days before the key's oldest row in either hourly table;
   * `days` counts distinct UTC days with data and `hours` the hours of history (one per observation,
   * 24 per daily rollup).
   */
  medianSince(house: number, itemKeys: string[], fromMs: number): Map<string, MedianStat> {
    const out = new Map<string, MedianStat>();
    const oldest = this.st(STORE_SQL.oldestObs);
    const dailyStmt = this.st("SELECT day, median FROM daily WHERE key_id=? AND day>=? AND day<?");
    const hourlyStmt = this.st(STORE_SQL.baselineKey);
    for (const key of itemKeys) {
      const id = this.keyId(house, key);
      if (id === undefined) continue;
      const values: number[] = [];
      const days = new Set<number>();
      let hours = 0;
      const m = (oldest.get(id) as Row).m;
      const dailyLimit = m === null || m === undefined ? MAX_SAFE : Math.floor(Number(m) / DAY_S);
      for (const r of dailyStmt.iterate(id, dayNum(fromMs), dailyLimit) as Iterable<Row>) {
        values.push(Number(r.median));
        days.add(Number(r.day));
        hours += HOURS_PER_DAILY;
      }
      for (const r of hourlyStmt.iterate(id, toS(fromMs)) as Iterable<Row>) {
        values.push(Number(r.median));
        days.add(Math.floor(Number(r.at_s) / DAY_S));
        hours++;
      }
      if (values.length === 0) continue;
      out.set(key, { median: median(values), days: days.size, hours });
    }
    return out;
  }

  /** The key's current ladder: per endpoint from its current source; `main` wins over `commodities`; with the capture overlay. */
  ladder(house: number, itemKey: string): LadderStep[] {
    return this.ladders(house, [itemKey]).get(itemKey) ?? [];
  }

  /** `ladder` of each key (keys without one are left out), with the current sources and the overlay looked up once. */
  ladders(house: number, itemKeys: string[]): Map<string, LadderStep[]> {
    const sources = this.currentSources(house);
    const stmts = ENDPOINTS.map((ep) => {
      const table = sources[EP_CODE[ep]]?.kind === "game" ? "game_ladder" : "ladder";
      return { ep, stmt: this.st(`SELECT price, quantity FROM ${table} WHERE house=? AND endpoint=? AND item_key=? ORDER BY price`) };
    });
    const out = new Map<string, LadderStep[]>();
    for (const key of itemKeys) {
      for (const { ep, stmt } of stmts) {
        const rows = stmt.all(house, ep, key) as Row[];
        if (rows.length === 0) continue;
        out.set(key, rows.map((r) => ({ price: Number(r.price), quantity: Number(r.quantity) })));
        break;
      }
    }
    return this.withOverlay(out, this.overlay(house, itemKeys, sources));
  }

  /**
   * Every current ladder of the house, per endpoint from its current source; `main` wins over `commodities` for a key,
   * like `ladder`. The capture overlay applies, adding keys seen only in captures: `overlay` when the caller already
   * has the house's `cheapestOverlay(house)` (looked up once per tool call), else looked up here.
   */
  allLadders(house: number, overlay?: CheapestOverlay): Map<string, LadderStep[]> {
    const sources = this.currentSources(house);
    const base = this.laddersFrom(house, (ep) => (sources[EP_CODE[ep]]?.kind === "game" ? STORE_SQL.gameLadders : BLIZZARD_LADDERS));
    return this.withOverlay(base, overlay ?? this.overlay(house, undefined, sources));
  }

  /** Every ladder of the house's newest Blizzard snapshots, whatever the current source; `main` wins on a key. */
  blizzardLadders(house: number): Map<string, LadderStep[]> {
    return this.laddersFrom(house, () => BLIZZARD_LADDERS);
  }

  /** Ladders of both endpoints, each read with `sqlFor(ep)` (?1 house, ?2 endpoint); the first endpoint wins on a key. */
  private laddersFrom(house: number, sqlFor: (ep: Endpoint) => string): Map<string, LadderStep[]> {
    const out = new Map<string, LadderStep[]>();
    for (const ep of ENDPOINTS) {
      const mine = new Map<string, LadderStep[]>();
      for (const r of this.st(sqlFor(ep)).iterate(house, ep) as Iterable<Row>) {
        const key = String(r.item_key);
        let steps = mine.get(key);
        if (!steps) mine.set(key, (steps = []));
        steps.push({ price: Number(r.price), quantity: Number(r.quantity) });
      }
      for (const [k, v] of mine) if (!out.has(k)) out.set(k, v);
    }
    return out;
  }

  /** `medianSince` for every key of the house: three grouped, index-driven queries (daily, Blizzard, game). */
  allMediansSince(house: number, fromMs: number): Map<string, MedianStat> {
    const daily = new Map<string, { values: number[]; days: number }>();
    for (const r of this.st(STORE_SQL.mediansDaily).iterate(house, dayNum(fromMs)) as Iterable<Row>) {
      daily.set(String(r.item_key), { values: numbers(r.medians), days: Number(r.days) });
    }
    const out = new Map<string, MedianStat>();
    for (const [key, h] of this.hourlyBaselines(house, fromMs)) {
      const values = h.values;
      let days = h.days.length;
      let hours = values.length;
      const d = daily.get(key);
      if (d) {
        for (const v of d.values) values.push(v);
        days += d.days; // daily days are all before the oldest hourly or game day, so they never overlap
        hours += d.days * HOURS_PER_DAILY;
        daily.delete(key);
      }
      out.set(key, { median: median(values), days, hours });
    }
    for (const [key, d] of daily) out.set(key, { median: median(d.values), days: d.days, hours: d.days * HOURS_PER_DAILY });
    return out;
  }

  /** Every key's baseline observations since `fromMs` (one per hour: Blizzard's, else the hour's newest game scan), ascending by time. */
  baselineSeries(house: number, fromMs: number): Map<string, SeriesPoint[]> {
    return this.seriesFrom(this.st(STORE_SQL.baselineSeries).iterate(house, toS(fromMs)) as Iterable<Row>);
  }

  /** baselineSeries restricted to observations inside the time spans [from, to) (ms), in one read. */
  baselineSpans(house: number, spans: [number, number][]): Map<string, SeriesPoint[]> {
    if (spans.length === 0) return new Map();
    const from = Math.min(...spans.map((s) => s[0]));
    const to = Math.max(...spans.map((s) => s[1]));
    const bounds = spans.flatMap(([f, t]) => [toS(f), toS(t)]);
    return this.seriesFrom(this.st(baselineSpansSql(spans.length)).iterate(house, toS(from), toS(to), ...bounds) as Iterable<Row>);
  }

  /** Rows of (item_key, at_s, low, median, quantity) grouped per key, each ascending by time. */
  private seriesFrom(rows: Iterable<Row>): Map<string, SeriesPoint[]> {
    const out = new Map<string, SeriesPoint[]>();
    for (const r of rows) {
      const key = String(r.item_key);
      let pts = out.get(key);
      if (!pts) out.set(key, (pts = []));
      pts.push({ at: Number(r.at_s) * 1000, low: Number(r.low), median: Number(r.median), quantity: Number(r.quantity) });
    }
    for (const pts of out.values()) pts.sort((a, b) => a.at - b.at);
    return out;
  }

  /** baselineSeries for the given keys only, one indexed query per key; keys without observations are left out. */
  baselineSeriesFor(house: number, itemKeys: string[], fromMs: number): Map<string, SeriesPoint[]> {
    const out = new Map<string, SeriesPoint[]>();
    const stmt = this.st(STORE_SQL.baselineKey);
    for (const key of itemKeys) {
      const id = this.keyId(house, key);
      if (id === undefined) continue;
      const pts = (stmt.all(id, toS(fromMs)) as Row[]).map((r) => ({
        at: Number(r.at_s) * 1000,
        low: Number(r.low),
        median: Number(r.median),
        quantity: Number(r.quantity),
      }));
      if (pts.length) out.set(key, pts);
    }
    return out;
  }

  /** Coefficient of variation (population stddev / mean) of baseline medians (one per hour) since `fromMs`; needs 2+ points. */
  hourlyMedianCV(house: number, fromMs: number): Map<string, number> {
    const out = new Map<string, number>();
    for (const [key, { values: v }] of this.hourlyBaselines(house, fromMs)) {
      if (v.length < 2) continue;
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      if (mean <= 0) continue;
      const variance = v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length;
      out.set(key, Math.sqrt(variance) / mean);
    }
    return out;
  }

  /** Per key: baseline medians since `fromMs` (one per hour, both sources) and the distinct UTC days they cover. */
  private hourlyBaselines(house: number, fromMs: number): Map<string, { values: number[]; days: number[] }> {
    const out = new Map<string, { values: number[]; days: number[] }>();
    for (const r of this.st(STORE_SQL.mediansHourly).iterate(house, toS(fromMs)) as Iterable<Row>) {
      out.set(String(r.item_key), { values: numbers(r.medians), days: numbers(r.days) });
    }
    for (const r of this.st(STORE_SQL.mediansGame).iterate(house, toS(fromMs)) as Iterable<Row>) {
      const key = String(r.item_key);
      const b = out.get(key);
      if (!b) {
        out.set(key, { values: numbers(r.medians), days: numbers(r.days) });
        continue;
      }
      for (const v of numbers(r.medians)) b.values.push(v);
      b.days = [...new Set([...b.days, ...numbers(r.days)])];
    }
    return out;
  }

  private snapshotBound(house: number, fn: "MIN" | "MAX"): number | undefined {
    const stmt = this.st(`SELECT ${fn}(last_modified) AS m FROM snapshots WHERE house=? AND endpoint=?`);
    let best: number | undefined;
    for (const ep of ENDPOINTS) {
      const m = (stmt.get(house, ep) as Row).m;
      if (m === null || m === undefined) continue;
      const v = Number(m);
      if (best === undefined || (fn === "MAX" ? v > best : v < best)) best = v;
    }
    return best;
  }

  lastSnapshot(house: number): number | undefined {
    return this.snapshotBound(house, "MAX");
  }

  firstSnapshot(house: number): number | undefined {
    return this.snapshotBound(house, "MIN");
  }

  lastModified(house: number, endpoint: Endpoint): number | undefined {
    const r = this.st("SELECT MAX(last_modified) AS m FROM snapshots WHERE house=? AND endpoint=?").get(house, endpoint) as Row;
    return r.m === null || r.m === undefined ? undefined : Number(r.m);
  }

  /** The base key and every variant key ("<id>:<bonus_lists>") of an item that still has rows (Blizzard or in-game). */
  itemKeysForItem(house: number, itemId: number): string[] {
    return (this.st(STORE_SQL.itemKeysForItem).all(house, itemId, String(itemId)) as Row[]).map((r) => String(r.item_key)).sort();
  }

  /**
   * Rolls every closed UTC day (before the day of `nowMs`) that is not rolled yet into `daily`, from
   * baseline observations of both sources, then prunes (0 retention = keep forever). A game scan saved
   * late for a rolled day re-rolls that day in saveGameScan. Returns at once unless a new UTC day has closed
   * or the retention changed. Works one house per transaction to keep lock times short.
   */
  rollupAndPrune(nowMs: number, hourlyDays: number, dailyDays: number): void {
    const today = dayNum(nowMs);
    const pruneKey = `${today}:${hourlyDays}:${dailyDays}`;
    const rolledRaw = this.getMeta("rolled_end_day");
    let start = rolledRaw === undefined ? undefined : Number(rolledRaw);
    if (start !== undefined && start >= today && this.getMeta("pruned") === pruneKey) return;
    if (start === undefined) {
      const first = this.st(
        "SELECT MIN(m) AS m FROM (SELECT MIN(last_modified)/1000 AS m FROM snapshots UNION ALL SELECT MIN(at_s) FROM game_scans)",
      ).get() as Row;
      start = first.m === null || first.m === undefined ? today : Math.floor(Number(first.m) / DAY_S);
    }
    const houses = (this.st("SELECT DISTINCT house FROM keys").all() as Row[]).map((r) => Number(r.house));

    if (start < today) {
      for (const house of houses) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          for (let d = start; d < today; d++) {
            this.rollDay(house, d, false);
            this.rollLeftDay(house, d);
          }
          this.db.exec("COMMIT");
        } catch (e) {
          this.rollback();
          throw e;
        }
      }
    }
    this.setMeta("rolled_end_day", String(Math.max(start, today)));

    let deleted = 0;
    // Recorded before the rows go, so a late game scan never re-rolls a day whose hourly rows are gone.
    if (hourlyDays > 0 && today - hourlyDays > this.hourlyKeptFrom()) this.setMeta(HOURLY_KEPT_FROM, String(today - hourlyDays));
    if (hourlyDays > 0 || dailyDays > 0) {
      const pruneH = this.st(STORE_SQL.pruneHourly);
      const pruneD = this.st(STORE_SQL.pruneDaily);
      const pruneG = this.st(STORE_SQL.pruneGameHourly);
      const pruneLH = this.st(STORE_SQL.pruneLeftHourly);
      const pruneLI = this.st(STORE_SQL.pruneLeftIntervals);
      const pruneLD = this.st(STORE_SQL.pruneLeftDaily);
      const pruneLDays = this.st(STORE_SQL.pruneLeftDays);
      const pruneLS = this.st(STORE_SQL.pruneLeftSoldDaily);
      for (const house of houses) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          if (hourlyDays > 0) {
            deleted += Number(pruneH.run(house, (today - hourlyDays) * DAY_S).changes);
            deleted += Number(pruneG.run(house, (today - hourlyDays) * DAY_S).changes);
            deleted += Number(pruneLH.run(house, (today - hourlyDays) * DAY_S).changes);
            deleted += Number(pruneLI.run(house, (today - hourlyDays) * DAY_S).changes);
          }
          if (dailyDays > 0) {
            deleted += Number(pruneD.run(house, today - dailyDays).changes);
            deleted += Number(pruneLD.run(house, today - dailyDays).changes);
            deleted += Number(pruneLS.run(house, today - dailyDays).changes);
            deleted += Number(pruneLDays.run(house, today - dailyDays).changes);
          }
          this.db.exec("COMMIT");
        } catch (e) {
          this.rollback();
          throw e;
        }
      }
    }
    this.setMeta("pruned", pruneKey);
    if (deleted > 0) this.db.exec("PRAGMA incremental_vacuum");
  }

  /** Rolls day `d` of `house` into `daily` from its baseline observations; `replace` drops the day's rows first. Call inside a transaction. */
  private rollDay(house: number, d: number, replace: boolean): void {
    if (replace) this.st(STORE_SQL.dropDailyDay).run(house, d);
    const ins = this.st("INSERT OR IGNORE INTO daily (key_id, day, low, median, avg_median, max_quantity) VALUES (?,?,?,?,?,?)");
    for (const r of this.st(STORE_SQL.rollupDay).iterate(house, d * DAY_S, (d + 1) * DAY_S) as Iterable<Row>) {
      const meds = numbers(r.medians);
      const avg = Math.round(meds.reduce((a, b) => a + b, 0) / meds.length);
      ins.run(Number(r.key_id), d, Number(r.low), median(meds), avg, Number(r.max_quantity));
    }
  }

  /** Rolls day `d` of `house`'s left-the-AH rows into left_daily / left_days (replacing that day's). Call inside a transaction. */
  private rollLeftDay(house: number, d: number): void {
    this.st(STORE_SQL.leftRollDaily).run(house, d, d * DAY_S, (d + 1) * DAY_S);
    this.st(STORE_SQL.leftRollDays).run(house, d, d * DAY_S, (d + 1) * DAY_S);
  }

  /** The house's last stored snapshot of one endpoint for the left-the-AH comparison, if any. */
  leftPrev(house: number, endpoint: Endpoint): PrevSnapshot | undefined {
    const r = this.st("SELECT at_s, data FROM left_prev WHERE house=? AND endpoint=?").get(house, endpoint) as
      | { at_s: number; data: Uint8Array }
      | undefined;
    return r === undefined ? undefined : { atS: Number(r.at_s), auctions: decodePrev(r.data) };
  }

  /**
   * Stores one left-the-AH step in one IMMEDIATE transaction: the compared interval (a Comparison) with its per-key
   * counts and bucket check, or a count of a long gap; "first" and "long gap" store no interval. Always replaces
   * left_prev with `current`. Returns false, changing nothing, when the stored snapshot is not older than `atMs`.
   * An interval in a day already rolled (and whose hourly rows are kept) re-rolls that day.
   */
  saveLeftInterval(house: number, endpoint: Endpoint, atMs: number, current: PrevAuction[], outcome: Comparison | "first" | "long gap"): boolean {
    const atS = Math.floor(atMs / 1000);
    const ep = EP_CODE[endpoint];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prev = this.st("SELECT at_s FROM left_prev WHERE house=? AND endpoint=?").get(house, endpoint) as Row | undefined;
      if (prev !== undefined && Number(prev.at_s) >= atS) {
        this.db.exec("ROLLBACK");
        return false;
      }
      if (outcome === "long gap") {
        this.setMeta("left_long_gaps", String(Number(this.getMeta("left_long_gaps") ?? 0) + 1));
      } else if (outcome !== "first") {
        this.st("INSERT OR REPLACE INTO left_intervals (house, ep, at_s, gap_s) VALUES (?,?,?,?)").run(house, ep, atS, outcome.gapS);
        const keys = this.houseKeys(house);
        const newKey = this.st(
          "INSERT INTO keys (house, item_key, item_id, ep) VALUES (?,?,?,?) ON CONFLICT(house, item_key) DO UPDATE SET ep=ep RETURNING id",
        );
        const ins = this.st(
          `INSERT OR REPLACE INTO left_hourly (key_id, at_s, early_qty, early_listings, early_cheap_qty, late_qty, late_listings, partial_qty, prev_qty)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        );
        for (const [key, c] of outcome.perKey) {
          let k = keys.get(key);
          if (!k) {
            const r = newKey.get(house, key, parseInt(key, 10), ep) as Row;
            k = { id: Number(r.id), ep };
            keys.set(key, k);
          }
          ins.run(k.id, atS, c.earlyQty, c.earlyListings, c.earlyCheapQty, c.lateQty, c.lateListings, c.partialQty, c.prevQty);
        }
        const soldIns = this.st(
          `INSERT INTO left_sold_daily (key_id, day, price, qty, auctions) VALUES (?,?,?,?,?)
           ON CONFLICT(key_id, day, price) DO UPDATE SET qty = qty + excluded.qty, auctions = auctions + excluded.auctions`,
        );
        for (const [key, prices] of outcome.sold ?? []) {
          let k = keys.get(key);
          if (!k) {
            const r = newKey.get(house, key, parseInt(key, 10), ep) as Row;
            k = { id: Number(r.id), ep };
            keys.set(key, k);
          }
          for (const [price, v] of prices) soldIns.run(k.id, Math.floor(atS / DAY_S), price, v.qty, v.auctions);
        }
        const check = JSON.parse(this.getMeta("left_bucket_check") ?? "{}") as Record<string, [number, number]>;
        for (const [name, [ok, bad]] of outcome.check) {
          const t = (check[name] ??= [0, 0]);
          t[0] += ok;
          t[1] += bad;
        }
        this.setMeta("left_bucket_check", JSON.stringify(check));
        const d = Math.floor(atS / DAY_S);
        const rolledEnd = this.getMeta("rolled_end_day");
        if (rolledEnd !== undefined && d < Number(rolledEnd) && d >= this.hourlyKeptFrom()) this.rollLeftDay(house, d);
      }
      this.st("INSERT OR REPLACE INTO left_prev (house, endpoint, at_s, data) VALUES (?,?,?,?)").run(house, endpoint, atS, encodePrev(current));
      this.db.exec("COMMIT");
      this.localWrites++;
      return true;
    } catch (e) {
      this.rollback();
      this.keyCache.delete(house);
      throw e;
    }
  }

  /**
   * Left-the-AH counts of a house since the UTC day of `fromMs`, and the time they cover per endpoint. A day with a
   * left_days row reads from the rollup (counts and covered time both), any other day from the hourly rows
   * and intervals, so no day counts twice and a key's rate has its numerator and denominator from the same days.
   * With `keys`, each given key that has a keys row is present (zeros when idle); otherwise only keys with rows.
   */
  leftEstimate(house: number, fromMs: number, keys?: string[]): LeftEstimate {
    const day = dayNum(fromMs);
    const covered: LeftEstimate["covered"] = { main: { seconds: 0, days: 0 }, commodities: { seconds: 0, days: 0 } };
    for (const sql of [STORE_SQL.leftCoveredRolled, STORE_SQL.leftCoveredHourly]) {
      for (const r of this.st(sql).iterate(house, day) as Iterable<Row>) {
        const c = covered[EP_NAME[Number(r.ep)]];
        c.seconds += Number(r.s);
        c.days += Number(r.days);
      }
    }
    const out = new Map<string, LeftCounts & { endpoint: Endpoint }>();
    const slot = (key: string, ep: number) => {
      let c = out.get(key);
      if (!c) {
        c = { endpoint: EP_NAME[ep], earlyQty: 0, earlyListings: 0, earlyCheapQty: 0, lateQty: 0, lateListings: 0, partialQty: 0, prevQty: 0 };
        out.set(key, c);
      }
      return c;
    };
    const json = keys === undefined ? undefined : JSON.stringify(keys);
    if (json !== undefined) {
      for (const r of this.st("SELECT item_key, ep FROM keys WHERE house=?1 AND item_key IN (SELECT value FROM json_each(?2))").iterate(house, json) as Iterable<Row>) {
        slot(String(r.item_key), Number(r.ep));
      }
    }
    const sqls = json === undefined ? [STORE_SQL.leftKeysRolled, STORE_SQL.leftKeysHourly] : [STORE_SQL.leftKeysRolledOnly, STORE_SQL.leftKeysHourlyOnly];
    for (const sql of sqls) {
      const it = (json === undefined ? this.st(sql).iterate(house, day) : this.st(sql).iterate(house, day, json)) as Iterable<Row>;
      for (const r of it) {
        const c = slot(String(r.item_key), Number(r.ep));
        c.earlyQty += Number(r.early_qty);
        c.earlyListings += Number(r.early_listings);
        c.earlyCheapQty += Number(r.early_cheap_qty);
        c.lateQty += Number(r.late_qty);
        c.lateListings += Number(r.late_listings);
        c.partialQty += Number(r.partial_qty);
      }
    }
    return { covered, keys: out };
  }

  /**
   * Sale prices of early leavers of the given keys since UTC day `fromDay` (inclusive): the lower quantity-weighted
   * median unit price and the number of auctions. Keys with no rows are absent.
   */
  soldSince(house: number, itemKeys: string[], fromDay: number): Map<string, { median: number; count: number }> {
    const out = new Map<string, { median: number; count: number }>();
    if (itemKeys.length === 0) return out;
    const rows = new Map<string, LadderStep[]>();
    const counts = new Map<string, number>();
    for (const r of this.st(STORE_SQL.soldSince).iterate(house, fromDay, JSON.stringify(itemKeys)) as Iterable<Row>) {
      const key = String(r.item_key);
      let steps = rows.get(key);
      if (!steps) rows.set(key, (steps = []));
      steps.push({ price: Number(r.price), quantity: Number(r.qty) });
      counts.set(key, (counts.get(key) ?? 0) + Number(r.auctions));
    }
    for (const [key, steps] of rows) {
      const total = steps.reduce((n, s) => n + s.quantity, 0);
      out.set(key, { median: weightedPercentile(steps, total, 0.5), count: counts.get(key)! });
    }
    return out;
  }

  /** The house's oldest UTC day with a recorded sale price (left_sold_daily), or null when it has none. */
  oldestSoldDay(house: number): number | null {
    const r = this.st(STORE_SQL.oldestSoldDay).get(house) as Row | undefined;
    return r?.d === null || r?.d === undefined ? null : Number(r.d);
  }

  /** What the comparison has seen so far: oldest interval (ms), interval and long-gap counts, and the bucket-rule check. */
  leftCheck(): {
    since: number | null;
    intervals: number;
    longGaps: number;
    checked: number;
    inconsistent: number;
    byTransition: Record<string, [number, number]>;
  } {
    const r = this.st("SELECT MIN(at_s) AS m, COUNT(*) AS n FROM left_intervals").get() as Row;
    const byTransition = JSON.parse(this.getMeta("left_bucket_check") ?? "{}") as Record<string, [number, number]>;
    let checked = 0;
    let inconsistent = 0;
    for (const [ok, bad] of Object.values(byTransition)) {
      checked += ok + bad;
      inconsistent += bad;
    }
    return {
      since: r.m === null || r.m === undefined ? null : Number(r.m) * 1000,
      intervals: Number(r.n),
      longGaps: Number(this.getMeta("left_long_gaps") ?? 0),
      checked,
      inconsistent,
      byTransition,
    };
  }

  /**
   * First UTC day whose hourly rows have never been pruned (-Infinity if none ever were). A DB from
   * before this was recorded falls back to the last prune's cutoff.
   */
  private hourlyKeptFrom(): number {
    const kept = this.getMeta(HOURLY_KEPT_FROM);
    if (kept !== undefined) return Number(kept);
    const [today, hourlyDays] = (this.getMeta("pruned") ?? "").split(":").map(Number);
    return hourlyDays > 0 ? today - hourlyDays : -Infinity;
  }

  /**
   * A scan sent late (the addon keeps unsent scans until a reload or logout) may fall in a day already
   * rolled into `daily`: roll that day of the house again, unless its hourly rows were pruned (then the
   * rollup has data this could not rebuild). Call inside saveGameScan's transaction.
   */
  private rerollIfRolled(house: number, atS: number): void {
    const d = Math.floor(atS / DAY_S);
    const rolledEnd = this.getMeta("rolled_end_day");
    const rolled = (rolledEnd !== undefined && d < Number(rolledEnd)) || this.st(STORE_SQL.dayRolled).get(house, d) !== undefined;
    if (rolled && d >= this.hourlyKeptFrom()) this.rollDay(house, d, true);
  }

  /**
   * Listings per house in its latest snapshots (newest main + newest commodities), from the
   * totals stored with each snapshot. Houses that have snapshots but no listings map to 0; unseen houses are absent.
   */
  houseListingCounts(): Map<number, number> {
    const out = new Map<number, number>();
    for (const r of this.st(STORE_SQL.listingCounts).iterate() as Iterable<Row>) {
      const h = Number(r.house);
      out.set(h, (out.get(h) ?? 0) + Number(r.listings));
    }
    return out;
  }

  /** Main database file plus its WAL, if present. */
  sizeBytes(): number {
    let total = statSync(this.dbPath).size;
    const wal = `${this.dbPath}-wal`;
    if (existsSync(wal)) total += statSync(wal).size;
    return total;
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }
}
