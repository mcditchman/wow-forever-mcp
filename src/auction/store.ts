import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync, existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { ItemSummary, LadderStep, SnapshotSummary } from "./summarize.js";
import type { CommodityFlag } from "./gameFormat.js";

export type Endpoint = "main" | "commodities";

/** `at` is epoch ms (snapshot data time for hourly, start of UTC day for daily). */
export interface PricePoint {
  at: number;
  low: number;
  median: number;
  quantity: number;
}

/** A key's newest hourly row (Blizzard or in-game); `listedNow` is false when its endpoint's current source no longer had it. */
export type LatestRow = ItemSummary & { at: number; listedNow: boolean };

/** Where an endpoint's current prices come from; `at` is its data time in ms. */
export type PriceSource = { kind: "game" | "blizzard"; at: number; character?: string };

const DAY = 86_400_000;
const DAY_S = 86_400;
/** A daily rollup summarises a day of hourly snapshots, so it counts as 24 hours of history. */
const HOURS_PER_DAILY = 24;
/** A median over a window: its value, distinct UTC days with data, and hours of history. */
export type MedianStat = { median: number; days: number; hours: number };
const ENDPOINTS: Endpoint[] = ["main", "commodities"];
const EP_CODE: Record<Endpoint, number> = { main: 0, commodities: 1 };
const EP_NAME: Endpoint[] = ["main", "commodities"]; // indexed by EP_CODE
/**
 * Bump when the schema changes; an older DB is dropped and recreated. Additive tables are
 * created in place instead (GAME_DDL), so existing history survives without a bump.
 */
export const SCHEMA_VERSION = "2";
const OUR_TABLES = ["meta", "snapshots", "keys", "hourly", "daily", "ladder", "game_scans", "game_hourly", "game_ladder"];
/**
 * In-game AH scans, beside the Blizzard tables; run on every open so a v2 DB gains them in place.
 * `main_keys`/`commodity_keys` count the scan's keys per endpoint: a scan observed only the endpoints it
 * has keys for (GAME_SCAN_KEY_COLUMNS adds them to a DB from before they existed).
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
`;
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

/** One imported in-game scan; `atMs` is when it ended (stored as whole seconds). */
export interface GameScanMeta {
  scanId: string;
  house: number;
  atMs: number;
  character: string;
  auctions: number;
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

interface HourlyAgg {
  low: number;
  medians: number[];
  maxQuantity: number;
}

interface Row {
  [k: string]: number | string | null;
}

const HOUR_S = 3600;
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
 * Hot-path SQL, exported so tests can assert their query plans (no full `SCAN hourly`).
 * `hourly` is never aliased, so a scan of it shows up as "SCAN hourly" in EXPLAIN QUERY PLAN.
 */
export const STORE_SQL = {
  /** Newest snapshot per (house, endpoint) with its stored listing total (bare-column MAX). */
  listingCounts: "SELECT house, endpoint, MAX(last_modified) AS m, listings FROM snapshots GROUP BY house, endpoint",
  /** Sargable on (house, item_id); sorted in JS, because ORDER BY item_key would tempt the planner into the (house, item_key) index. */
  itemKeysForItem: `SELECT k.item_key FROM keys k INDEXED BY keys_item WHERE k.house=?1 AND k.item_id=?2
    AND (EXISTS (SELECT 1 FROM hourly WHERE hourly.key_id=k.id) OR EXISTS (SELECT 1 FROM daily WHERE daily.key_id=k.id)
      OR EXISTS (SELECT 1 FROM game_hourly WHERE game_hourly.key_id=k.id))`,
  /** CTE prefix `g` (game rows ranked per key and hour) and `gobs` (those that count) of house ?1 since ?2 (see gameCte). */
  gameObs: gameCte(false),
  /** CTE prefix `obs`: the house's (?1) baseline observations since ?2, one per key per hour (see gameCte). */
  baselineObs: baselineCte(false),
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
   */
  latest(house: number, itemKeys: string[]): Map<string, LatestRow> {
    const out = new Map<string, LatestRow>();
    const current = this.currentSources(house).map((src) => (src === undefined ? undefined : Math.floor(src.at / 1000)));
    const keyStmt = this.st("SELECT id, ep FROM keys WHERE house=? AND item_key=?");
    const rowStmt = this.st("SELECT at_s, low, median, quantity, listings FROM hourly WHERE key_id=? ORDER BY at_s DESC LIMIT 1");
    const gameStmt = this.st(STORE_SQL.latestGameHourly);
    for (const key of itemKeys) {
      const k = keyStmt.get(house, key) as Row | undefined;
      if (!k) continue;
      const b = rowStmt.get(Number(k.id)) as Row | undefined;
      const g = gameStmt.get(Number(k.id)) as Row | undefined;
      const r = b && (!g || Number(b.at_s) >= Number(g.at_s)) ? b : g;
      if (!r) continue;
      out.set(key, {
        itemKey: key,
        itemId: parseInt(key, 10),
        low: Number(r.low),
        median: Number(r.median),
        quantity: Number(r.quantity),
        listings: Number(r.listings),
        at: Number(r.at_s) * 1000,
        listedNow: Number(r.at_s) === current[Number(k.ep)],
      });
    }
    return out;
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

  /** The key's current ladder: per endpoint from its current source; `main` wins over `commodities`. */
  ladder(house: number, itemKey: string): LadderStep[] {
    return this.ladders(house, [itemKey]).get(itemKey) ?? [];
  }

  /** `ladder` of each key (keys without one are left out), with the current sources looked up once. */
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
    return out;
  }

  /** Every current ladder of the house, per endpoint from its current source; `main` wins over `commodities` for a key, like `ladder`. */
  allLadders(house: number): Map<string, LadderStep[]> {
    const sources = this.currentSources(house);
    return this.laddersFrom(house, (ep) => (sources[EP_CODE[ep]]?.kind === "game" ? STORE_SQL.gameLadders : BLIZZARD_LADDERS));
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
    return (this.st(STORE_SQL.itemKeysForItem).all(house, itemId) as Row[]).map((r) => String(r.item_key)).sort();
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
          for (let d = start; d < today; d++) this.rollDay(house, d, false);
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
      for (const house of houses) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          if (hourlyDays > 0) {
            deleted += Number(pruneH.run(house, (today - hourlyDays) * DAY_S).changes);
            deleted += Number(pruneG.run(house, (today - hourlyDays) * DAY_S).changes);
          }
          if (dailyDays > 0) deleted += Number(pruneD.run(house, today - dailyDays).changes);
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
