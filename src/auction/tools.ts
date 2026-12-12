import { z } from "zod";
import type { BlizzardClient } from "../blizzard.js";
import type { EverlookDb } from "../everlook.js";
import * as fmt from "../format.js";
import type { ToolFn } from "../toolkit.js";
import { findEnchants, type EnchantQuery } from "../finders.js";
import type { AuctionConfig } from "./config.js";
import { characterFaction, characterMarket, houseArg, resolveHouses, type CharacterMarket } from "./houses.js";
import { findDeals } from "./deals.js";
import { findSnipes } from "./snipes.js";
import {
  CANDIDATE_SAMPLE_HOURS,
  FLIP_DEFAULTS,
  MAX_REJECTED,
  checkFlip,
  evaluateFlip,
  isCandidate,
  rankFlips,
  screenedOut,
  topRejections,
  type Flip,
  type FlipInput,
  type FlipParams,
  type Rejection,
} from "./flips.js";
import { FLOOD_MIN_QUANTITY, noTrendData, trendStats, warningFor, type Warning } from "./trend.js";
import type { Sells } from "./sales.js";
import type { LadderStep } from "./summarize.js";
import { findMovers, moverCandidates, moverRanges, TYPICAL_FLOOR, WINDOW_HOURS, type MoverOpts, type MoverWindow } from "./movers.js";
import { registerCraftTools } from "./craftTools.js";
import { registerInventoryTools } from "./inventoryTools.js";
import { registerSalesTools, sellsFor, SELLS_DESCRIPTION, SELLS_NOTE } from "./salesTools.js";
import type { ItemNames } from "./items.js";
import type { RecipeBook } from "./recipes.js";
import { LAST_SKIPS, changedSaveFiles, findSaveFiles, importGameScans } from "./gameImport.js";
import type { AuctionStore, CheapestOverlay, PriceSource, SeriesPoint } from "./store.js";
import { LEFT_LABEL } from "./leftAh.js";
import {
  bonusSetsMatching,
  keysWithSuffix,
  loadSuffixes,
  splitSuffix,
  suffixNames,
  suffixStats,
  variantLabel,
  type SuffixTable,
} from "./suffixes.js";
import { noteToolUse } from "./schedule.js";
import { backgroundJobStatus, nextPricesExpected } from "./tray.js";

export interface AuctionDeps {
  api: BlizzardClient;
  store: AuctionStore;
  cfg: AuctionConfig;
  fanDb: EverlookDb;
  cacheDir: string;
  items: ItemNames;
  recipes: RecipeBook;
  /** Test hook: how long a recipe lookup may take before the tools answer "loading" (default 45 s). */
  guardMs?: number;
  defaultCharacter?: { name: string; surname: string };
  /** The user's characters (WOW_CHARACTERS plus the default), default first. */
  characters?: Who[];
  /** Which background job get_auction_houses describes (default: this OS). */
  platform?: NodeJS.Platform;
  /**
   * Imports new in-game scans; the tool wrapper awaits it before each auction tool runs. Never throws
   * (see gameImporter). Resolves to the number of save files found, when it got that far.
   */
  importGame?: () => Promise<GameImportStatus | void>;
  /** Where the tool wrapper logs import errors (default: stderr with the server's prefix). */
  log?: (m: string) => void;
}

export interface GameImportStatus {
  saveFiles: number;
}

/** get_auction_houses' left-the-AH status: how much the comparison has seen, and how the bucket rule is holding up. */
function leftStatus(store: AuctionStore) {
  const c = store.leftCheck();
  return {
    label: LEFT_LABEL,
    since: c.since === null ? null : new Date(c.since).toISOString(),
    intervals: c.intervals,
    skipped_long_gaps: c.longGaps,
    bucket_check: {
      checked: c.checked,
      inconsistent: c.inconsistent,
      by_transition: Object.fromEntries(Object.entries(c.byTransition).filter(([, [, bad]]) => bad > 0)),
    },
  };
}

const stderr = (m: string) => console.error(`[wow-forever-mcp] ${m}`);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A logger that writes each distinct message once, so an error that repeats on every call doesn't flood stderr. */
function onceLogger(log: (m: string) => void): (m: string) => void {
  const seen = new Set<string>();
  return (m) => {
    if (seen.has(m)) return;
    seen.add(m);
    log(m);
  };
}

export interface GameImporterOptions {
  api: Pick<BlizzardClient, "get">;
  store: AuctionStore;
  cfg: AuctionConfig;
  region: string;
  defaultCharacter?: Who;
  /** Default: stderr with the server's prefix. */
  log?: (m: string) => void;
}

/**
 * `AuctionDeps.importGame`: imports new scans from the addon's save files. It stats each save file
 * once, and resolves houses (which may ask Blizzard for the house index) only when one changed since
 * the last import; the house list then comes from resolveHouses' cache, which pickHouse reuses.
 * Never throws: an error (a busy DB, a failed house lookup) is logged once per distinct message.
 */
export function gameImporter(o: GameImporterOptions): () => Promise<GameImportStatus | void> {
  const log = o.log ?? stderr;
  const logError = onceLogger(log);
  return async () => {
    try {
      const wowDir = o.cfg.wowDir;
      if (!wowDir) return { saveFiles: 0 };
      const { count, changed } = changedSaveFiles(o.store, wowDir);
      if (changed.length > 0) {
        const { all } = await resolveHouses(o.api, o.store, o.cfg, o.defaultCharacter);
        importGameScans({
          store: o.store,
          houses: all,
          wowDir,
          files: changed,
          region: o.region,
          hourlyDays: o.cfg.hourlyDays,
          dailyDays: o.cfg.dailyDays,
          log,
        });
      }
      return { saveFiles: count };
    } catch (e) {
      logError(`in-game scan import failed: ${errorText(e)}`);
    }
  };
}

/**
 * Where the house's current prices come from, with their age in whole minutes. When one endpoint's
 * current source is an in-game scan and the other's a Blizzard snapshot, both, per endpoint; otherwise
 * the newer source. "no data yet" when there is none (the tools answer "no data yet" before asking).
 * Prefixed with the newest capture when an overlay applied for the house (`overlay`: the house's
 * `cheapestOverlay`, when the tool call already has it); only a full read names a scan as the source.
 */
export function pricesFrom(store: AuctionStore, houseId: number, nowMs: number, overlay?: CheapestOverlay): string {
  const label = (s: PriceSource) => {
    const n = Math.max(0, Math.floor((nowMs - s.at) / 60_000));
    return s.kind === "game" ? `in-game scan by ${s.character}, ${n} min ago` : `Blizzard snapshot, ${n} min ago`;
  };
  const main = store.currentSource(houseId, "main");
  const commodities = store.currentSource(houseId, "commodities");
  const newer = main && commodities ? (commodities.at > main.at ? commodities : main) : (main ?? commodities);
  if (!newer) return "no data yet";
  const base =
    main && commodities && main.kind !== commodities.kind
      ? `${label(main)} (gear and other items); ${label(commodities)} (materials and other stackables)`
      : label(newer);
  const cap = store.lastCheapestCapture(houseId);
  if (!cap) return base;
  // The overlay holds only rows newer than each key's own base time, so any row (or unlisted key) means it applied.
  const o = overlay ?? store.cheapestOverlay(houseId);
  if (o.rows.size > 0 || o.unlisted.size > 0) {
    const full = cap.coverage === "full";
    const who = full && cap.fullSource === "self" ? "in-game scan by" : full && cap.fullSource === "other" ? "another addon's AH scan seen by" : "searches by";
    const n = Math.max(0, Math.floor((nowMs - cap.endedMs) / 60_000));
    return `cheapest prices from ${who} ${cap.character}, ${n} min ago; other prices from ${base}`;
  }
  return base;
}

/**
 * When Blizzard's next snapshot for the house is due (about an hour after its newest one), as an ISO
 * time; null when there is none yet or it is overdue (due any minute).
 */
export function nextBlizzardPrices(store: AuctionStore, houseId: number, nowMs: number): string | null {
  const next = nextPricesExpected(store.lastSnapshot(houseId), nowMs);
  return next === undefined ? null : new Date(next).toISOString();
}

/** The recently skipped in-game scans (meta written by importGameScans), read defensively. */
function recentSkips(store: AuctionStore): { scan_id: string; reason: string; at: string | null }[] {
  let v: unknown;
  try {
    v = JSON.parse(store.getMeta(LAST_SKIPS) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    if (!x || typeof x !== "object" || typeof x.reason !== "string") return [];
    const atMs = Number(x.atMs);
    return [{ scan_id: String(x.scanId ?? ""), reason: x.reason, at: Number.isFinite(atMs) ? iso(atMs) : null }];
  });
}

const DAY = 86_400_000;
/** Snapshots come hourly, so a day of them gives a usable 7-day median baseline (find_auction_snipes' median cap). */
const DEAL_MIN_HOURS = 24;
/**
 * find_auction_deals' default min_hours: the item must be listed in 120 of the hourly snapshots of the last 7 days (about
 * 5 of 7 days' hours), so a 7-day median is not a day or two of a falling market. It counts snapshots, not distinct days.
 */
const DEALS_DEFAULT_MIN_HOURS = 120;

export interface HouseArgs {
  house?: string | number;
  name?: string;
  surname?: string;
}

export type Who = { name: string; surname: string };

/**
 * The character a tool call is about: both name and surname, or neither (the default character).
 * Exactly one of them is an error rather than a silent fallback to the default character.
 */
export function characterArg(args: HouseArgs, defaultCharacter?: Who): { who?: Who } | { error: string } {
  const name = args.name?.trim();
  const surname = args.surname?.trim();
  if (name && surname) return { who: { name, surname } };
  if (name || surname) {
    return { error: `Provide both name and surname (WoW Forever characters are "Name Surname"), or neither to use the default character; got only ${name ? `name "${name}"` : `surname "${surname}"`}.` };
  }
  return { who: defaultCharacter };
}

/** Shared house resolution for every auction tool. */
export async function pickHouse(
  deps: AuctionDeps,
  args: HouseArgs,
): Promise<{ id: number; name: string; faction: string } | { error: string }> {
  const { api, store, cfg, defaultCharacter } = deps;
  const character = characterArg(args, defaultCharacter);
  if ("error" in character) return character;
  const resolved = await resolveHouses(api, store, cfg, defaultCharacter);
  const who = character.who;
  let faction: "alliance" | "horde" | undefined;
  if (who) {
    try {
      faction = await characterFaction(api, who);
    } catch {
      faction = undefined;
    }
  }
  const id = houseArg(args.house, resolved, faction);
  const info = resolved.all.find((h) => h.id === id);
  const name = info?.name ?? `house ${id}`;
  if (!resolved.ids.includes(id)) {
    return { error: `House ${id} (${name}) is not being collected. Set AH_HOUSES in .env (see README) and restart.` };
  }
  return { id, name, faction: info?.faction ?? "unknown" };
}

type ItemInput = number | string;
/** `suffix`: the input named a gear version ('Jazeraint Chestguard of the Defender'), lower-case. */
type Resolved = { id: number; suffix?: string } | { input: ItemInput };

export async function resolveItems(deps: AuctionDeps, inputs: ItemInput[], suffixes?: SuffixTable): Promise<Resolved[]> {
  const out: Resolved[] = [];
  for (const input of inputs) {
    if (typeof input === "number") out.push({ id: input });
    else if (/^\d+$/.test(input.trim())) out.push({ id: Number(input.trim()) });
    else {
      const found = await deps.items.find(input, 1);
      if (found.length) {
        out.push({ id: found[0].id });
        continue;
      }
      // No item has that name: it may be a base name plus a known suffix.
      const split = suffixes && splitSuffix(input, suffixes);
      const base = split && split.base ? await deps.items.find(split.base, 1) : [];
      out.push(split && base.length ? { id: base[0].id, suffix: split.suffix } : { input });
    }
  }
  return out;
}

/**
 * An item's keys, narrowed to the asked-for suffix when there is one. When no version with that suffix
 * has been seen, all keys come back with a note saying so.
 */
function keysFor(keys: string[], r: { suffix?: string }, suffixes: SuffixTable): { keys: string[]; note?: string } {
  if (!r.suffix) return { keys };
  const narrowed = keysWithSuffix(keys, r.suffix, suffixes);
  if (narrowed.length) return { keys: narrowed };
  return { keys, note: `no "${r.suffix}" version of this item has been seen; showing every version` };
}
export const pct = (now: number, then: number | undefined) =>
  then ? `${now >= then ? "+" : ""}${Math.round(((now - then) / then) * 100)}%` : undefined;
const iso = (ms: number) => new Date(ms).toISOString();

export interface ItemPricesArgs extends HouseArgs {
  items?: ItemInput[];
  item?: ItemInput;
}

export async function getItemPrices(deps: AuctionDeps, args: ItemPricesArgs): Promise<unknown> {
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items } = deps;
  const inputs = args.items ?? (args.item !== undefined ? [args.item] : []);
  if (inputs.length === 0) throw new Error("Provide items (or item).");
  const houseOut = { id: house.id, name: house.name };
  const first = store.firstSnapshot(house.id);
  if (store.lastObservation(house.id) === undefined) {
    return { house: houseOut, status: "no data yet", collecting_since: null, items: [] };
  }
  const now = Date.now();
  const source = pricesFrom(store, house.id, now);
  const results: unknown[] = [];
  const suffixes = loadSuffixes(store);
  const label = (k: string) => variantLabel(k, suffixes);
  const resolvedItems = await resolveItems(deps, inputs, suffixes);
  const perItem = resolvedItems.map((r) => ("id" in r ? { id: r.id, ...keysFor(store.itemKeysForItem(house.id, r.id), r, suffixes) } : undefined));
  const sells = await sellsFor(
    deps,
    house.id,
    perItem.flatMap((p) => (p ? p.keys.map((k) => ({ itemId: p.id, itemKey: k })) : [])),
    now,
  );
  for (const [n, r] of resolvedItems.entries()) {
    if (!("id" in r)) {
      results.push({ input: r.input, status: "not_found" });
      continue;
    }
    const name = await items.name(r.id);
    const { keys, note } = perItem[n]!;
    const noted = note ? { note } : {};
    const latest = store.latest(house.id, keys);
    if (latest.size === 0) {
      results.push({
        name,
        id: r.id,
        status: "no data yet for this item",
        collecting_since: first === undefined ? null : iso(first),
        ...noted,
      });
      continue;
    }
    const m7 = store.medianSince(house.id, keys, now - 7 * DAY);
    const m30 = store.medianSince(house.id, keys, now - 30 * DAY);
    // A row whose snapshot is older than its endpoint's newest one is no longer listed:
    // show its last-seen price and time instead of passing it off as current.
    const rows = [...latest.values()].map((l) => ({
      variant: label(l.itemKey),
      ...(l.listedNow ? {} : { status: "not listed now" }),
      sells: sells.get(l.itemKey) ?? null,
      low: fmt.money(l.low),
      median: fmt.money(l.median),
      quantity: l.cheapest ? `unknown at ${fmt.money(l.low)}; ${l.quantity} listed in all` : l.quantity,
      median_7d: m7.has(l.itemKey) ? fmt.money(m7.get(l.itemKey)!.median) : null,
      median_30d: m30.has(l.itemKey) ? fmt.money(m30.get(l.itemKey)!.median) : null,
      vs_7d: (l.listedNow ? pct(l.median, m7.get(l.itemKey)?.median) : undefined) ?? null,
      ...(l.listedNow ? { as_of: iso(l.at) } : { last_seen: iso(l.at) }),
    }));
    if (rows.length === 1) {
      const { variant, ...flat } = rows[0];
      // One row of a gear version (a suffix asked for, or the only version listed) still says which.
      results.push({ name, id: r.id, ...(variant !== "base" ? { variant } : {}), ...flat, ...noted });
    } else {
      const listed = [...latest.values()].filter((l) => l.listedNow).map((l) => l.low);
      results.push({ name, id: r.id, ...noted, variants: rows, all_variants: { low: listed.length ? fmt.money(Math.min(...listed)) : null } });
    }
  }
  return { house: houseOut, prices_from: source, next_blizzard_prices: nextBlizzardPrices(store, house.id, now), items: results };
}

export interface PriceHistoryArgs extends HouseArgs {
  item: ItemInput;
  days?: number;
  granularity?: "hourly" | "daily";
}

export async function getPriceHistory(deps: AuctionDeps, args: PriceHistoryArgs): Promise<unknown> {
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items, cfg } = deps;
  const houseOut = { id: house.id, name: house.name };
  const suffixes = loadSuffixes(store);
  const label = (k: string) => variantLabel(k, suffixes);
  const [r] = await resolveItems(deps, [args.item], suffixes);
  if (!("id" in r)) return { house: houseOut, input: r.input, status: "not_found" };
  const name = await items.name(r.id);
  const days = args.days ?? 7;
  const granularity = args.granularity ?? (cfg.hourlyDays === 0 || days <= cfg.hourlyDays ? "hourly" : "daily");
  const keys = store.itemKeysForItem(house.id, r.id);
  if (keys.length === 0) {
    const first = store.firstSnapshot(house.id);
    return {
      house: houseOut,
      name,
      id: r.id,
      status: store.lastObservation(house.id) === undefined ? "no data yet" : "no data yet for this item",
      collecting_since: first === undefined ? null : iso(first),
    };
  }
  const wanted = keysFor(keys, r, suffixes);
  const key = wanted.keys.includes(String(r.id)) ? String(r.id) : wanted.keys[0];
  const pts = store.history(house.id, key, Date.now() - days * DAY, granularity);
  const notes: string[] = [];
  if (wanted.note) notes.push(wanted.note);
  if (cfg.hourlyDays > 0 && days > cfg.hourlyDays) notes.push(`hourly data is kept for ${cfg.hourlyDays} days`);
  if (keys.length > 1) {
    notes.push(`showing variant "${label(key)}"; other variants: ${keys.filter((k) => k !== key).map(label).join(", ")}`);
  }
  const out: Record<string, unknown> = { house: houseOut, name, id: r.id, granularity, days };
  if (pts.length === 0) {
    out.status = "no data in this range";
  } else {
    const lows = pts.map((p) => p.low);
    out.points = pts.map((p) => ({ at: iso(p.at), low: fmt.money(p.low), median: fmt.money(p.median), quantity: p.quantity }));
    out.min = fmt.money(Math.min(...lows));
    out.max = fmt.money(Math.max(...lows));
    out.change = pct(lows[lows.length - 1], lows[0]);
    out.first_to_last = `${fmt.money(lows[0])} -> ${fmt.money(lows[lows.length - 1])}`;
  }
  if (notes.length) out.notes = notes;
  return out;
}

export interface DealsArgs extends HouseArgs {
  threshold?: number;
  min_hours?: number;
  max_price_copper?: number;
  flip?: boolean;
  limit?: number;
}

export async function findAuctionDeals(deps: AuctionDeps, args: DealsArgs): Promise<unknown> {
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items } = deps;
  const houseOut = { id: house.id, name: house.name };
  const last = store.lastObservation(house.id);
  if (last === undefined) return { house: houseOut, status: "no data yet" };
  const now = Date.now();
  const threshold = args.threshold ?? 0.3;
  const minHours = args.min_hours ?? DEALS_DEFAULT_MIN_HOURS;
  const limit = args.limit ?? 20;
  const flip = args.flip ?? false;
  const from = now - 7 * DAY;
  const suffixes = loadSuffixes(store);
  const overlay = store.cheapestOverlay(house.id); // once per call: the ladders, listed-in-all counts and prices_from
  const ladders = store.allLadders(house.id, overlay);
  const medians = store.allMediansSince(house.id, from);
  const stability = flip ? store.hourlyMedianCV(house.id, from) : undefined;
  let skipped = 0;
  for (const key of ladders.keys()) {
    const m = medians.get(key);
    if (!m || m.hours < minHours) skipped++;
  }
  const deals = findDeals(ladders, medians, {
    threshold,
    minHours,
    maxPrice: args.max_price_copper,
    flip,
    stability,
    listedInAll: new Map([...overlay.rows].map(([k, r]) => [k, r.totalQty])),
  });
  const top = deals.slice(0, limit);
  const names = await items.names([...new Set(top.map((d) => d.itemId))]);
  const sells = await sellsFor(deps, house.id, top.map((d) => ({ itemId: d.itemId, itemKey: d.itemKey })), now);
  const trends = trendColumns(
    store, house.id, top.map((d) => d.itemKey), last,
    new Map(top.map((d) => [d.itemKey, { ladder: ladders.get(d.itemKey) ?? [], cutoff: d.median7d * (1 - threshold) }])),
  );
  const out: Record<string, unknown> = {
    house: houseOut,
    as_of: iso(last),
    prices_from: pricesFrom(store, house.id, now, overlay),
    next_blizzard_prices: nextBlizzardPrices(store, house.id, now),
    threshold,
    deals: top.map((d) => {
      const row: Record<string, unknown> = {
        name: names.get(d.itemId) ?? `item ${d.itemId}`,
        id: d.itemId,
      };
      if (d.itemKey.includes(":")) row.variant = variantLabel(d.itemKey, suffixes);
      row.price = fmt.money(d.price);
      row.quantity_at_price = d.quantityUnknown ? "unknown" : d.quantityAtPrice;
      if (d.listedInAll !== undefined) row.listed_in_all = d.listedInAll;
      row.deeper_steps = d.deeperSteps;
      row.median_7d = fmt.money(d.median7d);
      row.discount = `-${Math.round(d.discount * 100)}%`;
      Object.assign(row, trends.get(d.itemKey));
      row.sells = sells.get(d.itemKey) ?? null;
      if (d.flip) {
        row.flip = {
          resale: fmt.money(d.flip.resale),
          profit_each: fmt.money(Math.round(d.flip.profitEach)),
          supply_below_resale: d.flip.supplyBelowResale,
          stability: d.flip.stability === undefined ? null : Math.round(d.flip.stability * 100) / 100,
        };
      }
      return row;
    }),
    skipped_short_history: skipped,
  };
  const notes: string[] = [];
  if (flip) notes.push(SELLS_NOTE);
  if (deals.length === 0 && ladders.size > 0 && skipped === ladders.size) {
    notes.push(`not enough history yet: an item must be listed in ${minHours} hourly snapshots of the last 7 days (min_hours)`);
  }
  if (notes.length) out.note = flip && notes.length === 1 ? notes[0] : notes.join(" ");
  return out;
}

export interface SnipesArgs extends HouseArgs {
  threshold?: number;
  max_price_copper?: number;
  min_profit_copper?: number;
  limit?: number;
}

const signed = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)}%`;
const money = (copper: number) => fmt.money(Math.round(copper));

export async function findAuctionSnipes(deps: AuctionDeps, args: SnipesArgs): Promise<unknown> {
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items } = deps;
  const houseOut = { id: house.id, name: house.name };
  const last = store.lastObservation(house.id);
  if (last === undefined) return { house: houseOut, status: "no data yet" };
  const now = Date.now();
  const threshold = args.threshold ?? 0.3;
  const suffixes = loadSuffixes(store);
  const overlay = store.cheapestOverlay(house.id);
  const ladders = store.allLadders(house.id, overlay);
  // Medians only for items with a gap: the median of every key of a big house takes seconds. Without medians nothing
  // is capped or filtered by profit, so these candidates hold every final snipe.
  const candidates = findSnipes(ladders, { threshold, minHours: DEAL_MIN_HOURS, medians: new Map() }).map((s) => s.itemKey);
  const snipes = findSnipes(new Map(candidates.map((k) => [k, ladders.get(k)!])), {
    threshold,
    minHours: DEAL_MIN_HOURS,
    medians: store.medianSince(house.id, candidates, now - 7 * DAY),
    maxPrice: args.max_price_copper,
    minProfit: args.min_profit_copper ?? 0,
  });
  const top = snipes.slice(0, args.limit ?? 20);
  const names = await items.names([...new Set(top.map((s) => s.itemId))]);
  const sells = await sellsFor(deps, house.id, top.map((s) => ({ itemId: s.itemId, itemKey: s.itemKey })), now);
  const trends = trendColumns(
    store, house.id, top.map((s) => s.itemKey), last,
    new Map(top.map((s) => [s.itemKey, { ladder: ladders.get(s.itemKey) ?? [], cutoff: Math.max(...s.cheapSteps.map((c) => c.price)) }])),
  );
  const notes = [SELLS_NOTE];
  const blizzard = (["main", "commodities"] as const).some((ep) => store.currentSource(house.id, ep)?.kind === "blizzard");
  if (blizzard) notes.push("Blizzard data is up to an hour old; a snipe may already be bought (see prices_from).");
  return {
    house: houseOut,
    as_of: iso(last),
    prices_from: pricesFrom(store, house.id, now, overlay),
    next_blizzard_prices: nextBlizzardPrices(store, house.id, now),
    threshold,
    snipes: top.map((s) => {
      const row: Record<string, unknown> = { name: names.get(s.itemId) ?? `item ${s.itemId}`, id: s.itemId };
      if (s.itemKey.includes(":")) row.variant = variantLabel(s.itemKey, suffixes);
      row.price = money(s.cheapSteps[0].price);
      row.cheap_steps = s.cheapSteps.map((c) => ({ price: money(c.price), quantity: c.unknown ? "unknown" : c.quantity }));
      row.next_price = money(s.nextPrice);
      row.relist_at = money(s.relistAt);
      row.gap = `-${Math.round(s.gap * 100)}%`;
      row.profit_each = money(s.profitEach);
      row.group_profit = money(s.groupProfit);
      row.median_7d = s.median7d === undefined ? null : money(s.median7d);
      if (s.median7d === undefined) row.history = "short";
      Object.assign(row, trends.get(s.itemKey));
      row.sells = sells.get(s.itemKey) ?? null;
      return row;
    }),
    note: notes.join(" "),
  };
}

const HOUR = 3_600_000;
/** The trend reads 24-hour windows back to 5 days before the anchor, so 6 days of series cover it. */
const TREND_READ_DAYS = 6;
const signedOrNull = (x: number | null) => (x === null ? null : signed(x));
const growthText = (x: number | null) => (x === null ? null : `×${x.toFixed(1)}`);
const moneyOrNull = (x: number | null) => (x === null ? null : money(x));
const round = (x: number | null, places: number) => (x === null ? null : Math.round(x * 10 ** places) / 10 ** places);

const percent = (x: number) => `${Math.round(x * 100)}%`;
const fallingText = (d: FlipParams) =>
  d.maxDrop3d === d.maxDrop5d
    ? `more than ${percent(d.maxDrop3d)} vs 3 or 5 days ago`
    : `more than ${percent(d.maxDrop3d)} vs 3 days ago or ${percent(d.maxDrop5d)} vs 5 days ago`;

/** The trend columns of deals and snipes, with find_flips' default thresholds (the ones the warnings use). */
export const TREND_DESCRIPTION =
  "Each row also has change_3d and change_5d (24-hour median now vs 3 and 5 days ago), supply_growth (quantity listed now vs 3 days ago) and warning: " +
  `short_history (under ${FLIP_DEFAULTS.minHistoryDays} days of data), falling (${fallingText(FLIP_DEFAULTS)}), ` +
  `supply_flooding (over ×${FLIP_DEFAULTS.maxSupplyGrowth} with ${FLOOD_MIN_QUANTITY}+ listed), or, when none of those applies, ` +
  "no_trend_data (nothing listed 3 days ago, so change_3d or supply_growth is null and the falling and flooding checks had no evidence); null when none. " +
  "The trend leaves out the row's own cheap listings (the deal's qualifying steps, the snipe's cheap steps), so a bargain does not read as a fall; " +
  "trend_from_previous_window: true marks a row where every listing is one of them, so the trend's \"now\" is the previous 24 hours. Rows are flagged, never filtered.";

export interface TrendColumns {
  change_3d: string | null;
  change_5d: string | null;
  supply_growth: string | null;
  /** The first R§6 warning, else no_trend_data when change_3d or supply_growth is missing, else null. */
  warning: Warning | "no_trend_data" | null;
  /** Every listed unit is under the cutoff, so "now" is the previous 24 h window; present only then. */
  trend_from_previous_window?: true;
}

/**
 * R§6 warning columns for the rows a tool returns: the 24-hour-window changes over 3 and 5 days, supply growth over 3
 * days and the first warning at find_flips' default thresholds (history days from the 30-day median), or no_trend_data
 * when none applies but the 3-day evidence is missing. Flags only; one series read and one median read over the given keys.
 * `exclude` leaves a key's cheap listings (its ladder's units priced at or below the cutoff) out of "now"; other keys are unchanged.
 */
export function trendColumns(
  store: AuctionStore,
  house: number,
  keys: string[],
  anchorMs: number,
  exclude?: Map<string, { ladder: LadderStep[]; cutoff: number }>,
): Map<string, TrendColumns> {
  const out = new Map<string, TrendColumns>();
  if (keys.length === 0) return out;
  const series = store.baselineSeriesFor(house, keys, anchorMs - TREND_READ_DAYS * DAY);
  const history = store.medianSince(house, keys, anchorMs - 30 * DAY);
  for (const key of keys) {
    const t = trendStats(series.get(key) ?? [], anchorMs, exclude?.get(key));
    const cols: TrendColumns = {
      change_3d: signedOrNull(t.change3d),
      change_5d: signedOrNull(t.change5d),
      supply_growth: growthText(t.supplyGrowth),
      warning: warningFor(t, history.get(key)?.days ?? 0, FLIP_DEFAULTS) ?? (noTrendData(t) ? "no_trend_data" : null),
    };
    if (t.trendFromPreviousWindow) cols.trend_from_previous_window = true;
    out.set(key, cols);
  }
  return out;
}

export interface FlipsArgs extends HouseArgs {
  budget_copper?: number;
  min_profit_copper?: number;
  max_days_to_sell?: number;
  min_history_days?: number;
  max_drop_3d?: number;
  max_drop_5d?: number;
  max_supply_growth?: number;
  min_discount?: number;
  sales_adjust?: number;
  max_spike_ratio?: number;
  spike_baseline_days?: number;
  min_sold_count?: number;
  competing_band?: number;
  limit?: number;
  include_rejected?: boolean;
  compact?: boolean;
  rejected_limit?: number;
  items?: ItemInput[];
}

/** `rejected_limit`: at least 1 row, at most MAX_REJECTED. */
export const REJECTED_LIMIT = z.number().int().min(1).max(MAX_REJECTED);
/** Rejected rows shown by default when compact. */
const COMPACT_REJECTED_LIMIT = 25;
/** Buy-plan steps a compact result shows before one summary step. */
const COMPACT_STEPS = 5;

const FLIPS_DEFAULT_LIMIT = 20;

function flipParams(a: FlipsArgs): FlipParams {
  const d = FLIP_DEFAULTS;
  return {
    budget: a.budget_copper,
    minProfit: a.min_profit_copper ?? d.minProfit,
    maxDaysToSell: a.max_days_to_sell ?? d.maxDaysToSell,
    minHistoryDays: a.min_history_days ?? d.minHistoryDays,
    maxDrop3d: a.max_drop_3d ?? d.maxDrop3d,
    maxDrop5d: a.max_drop_5d ?? d.maxDrop5d,
    maxSupplyGrowth: a.max_supply_growth ?? d.maxSupplyGrowth,
    minDiscount: a.min_discount ?? d.minDiscount,
    salesAdjust: a.sales_adjust ?? d.salesAdjust,
    maxSpikeRatio: a.max_spike_ratio ?? d.maxSpikeRatio,
    spikeBaselineDays: a.spike_baseline_days ?? d.spikeBaselineDays,
    minSoldCount: a.min_sold_count ?? d.minSoldCount,
    competingBand: a.competing_band ?? d.competingBand,
  };
}

/**
 * The cheap candidate pass (spec step 1): keys whose cheapest listing is at least `minDiscount` below the highest of
 * their baseline medians in the hours around anchor − CANDIDATE_SAMPLE_HOURS, read in one baselineSpans.
 */
function flipCandidates(store: AuctionStore, house: number, ladders: Map<string, LadderStep[]>, anchorMs: number, minDiscount: number): string[] {
  const spans = CANDIDATE_SAMPLE_HOURS.map((h): [number, number] => [anchorMs - h * HOUR - HOUR / 2, anchorMs - h * HOUR + HOUR / 2]);
  const samples = store.baselineSpans(house, spans);
  const out: string[] = [];
  for (const [key, ladder] of ladders) {
    const pts = samples.get(key);
    if (pts && isCandidate(ladder, pts.map((p) => p.median), minDiscount)) out.push(key);
  }
  return out;
}

/** Median of the values (NaN for none). */
const medianOf = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const itemIdOf = (key: string) => parseInt(key, 10);
const isFlip = (r: Flip | Rejection): r is Flip => !("reason" in r);

/** evaluateFlip reads at most 7 days back (the 7-day average quantity; the 5-day trend window reaches 6). */
const FLIP_SERIES_DAYS = 7;
/** Screened-out keys evaluated in full per step while filling the shown rejections. */
const REJECTED_BATCH = 200;

/**
 * Full FlipInputs of the keys, one read per window over all of them: the 7-day series (read here unless `series` is
 * given, as evaluateCandidates does for its screen), the 7- and 30-day medians, and the probably-sold auctions of the
 * last 30 UTC days (the anchor's day and the 29 before). `sells` is null: the caller adds it.
 */
export function buildFlipInputs(
  deps: AuctionDeps,
  house: number,
  keys: string[],
  ladders: Map<string, LadderStep[]>,
  anchorMs: number,
  blizzard?: Map<string, LadderStep[]>,
  series?: Map<string, SeriesPoint[]>,
): Map<string, FlipInput> {
  const { store } = deps;
  const all = series ?? store.baselineSeriesFor(house, keys, anchorMs - FLIP_SERIES_DAYS * DAY);
  const m7 = store.medianSince(house, keys, anchorMs - 7 * DAY);
  const m30 = store.medianSince(house, keys, anchorMs - 30 * DAY);
  const sold = store.soldSince(house, keys, Math.floor(anchorMs / DAY) - 29);
  const out = new Map<string, FlipInput>();
  for (const key of keys) {
    out.set(key, {
      itemKey: key,
      ladder: ladders.get(key)!,
      blizzardLadder: blizzard?.get(key),
      series: (all.get(key) ?? []).filter((pt) => pt.at <= anchorMs),
      median7d: m7.get(key)?.median ?? null,
      median30d: m30.get(key)?.median ?? null,
      historyDays: m30.get(key)?.days ?? 0,
      sells: null,
      anchorMs,
      sold: sold.get(key) ?? { median: null, count: 0 },
    });
  }
  return out;
}

/**
 * Every candidate through evaluateFlip, reading the costly 7- and 30-day medians only where they matter: keys the
 * series alone rejects (screenedOut, most of them on a big house) are evaluated in full only when they can make the
 * shown rejections, in order of their discount bound. The sales gate comes last, so a pass without sales settles every
 * key rejected before it; sellsFor (names, the user's record, the left-AH estimate) then runs only for the keys that
 * reach it, plus the shown rejections, so their per_day is filled in.
 */
async function evaluateCandidates(
  deps: AuctionDeps,
  house: number,
  keys: string[],
  ladders: Map<string, LadderStep[]>,
  anchorMs: number,
  nowMs: number,
  p: FlipParams,
  includeRejected: boolean,
  rejectedLimit: number,
): Promise<{ flips: Flip[]; rejected: Rejection[]; sells: Map<string, Sells | null> }> {
  const { store } = deps;
  const series = store.baselineSeriesFor(house, keys, anchorMs - FLIP_SERIES_DAYS * DAY);
  const seriesOf = (key: string) => (series.get(key) ?? []).filter((pt) => pt.at <= anchorMs);
  // Hourly rows are pruned before (today − hourlyDays): while none in the last 7 days (plus a day for the UTC-day
  // cutoff) are gone, the series holds exactly the rows medianSince's 7-day median reads.
  const hourlyDays = deps.cfg.hourlyDays;
  const week = hourlyDays === 0 || anchorMs - (FLIP_SERIES_DAYS + 1) * DAY >= nowMs - hourlyDays * DAY;
  const full: string[] = [];
  const screened: { key: string; bound: number }[] = [];
  for (const key of keys) {
    const bound = screenedOut(ladders.get(key)!, seriesOf(key), anchorMs, p, week);
    if (bound === undefined) full.push(key);
    else screened.push({ key, bound });
  }
  // Only an unknown-quantity (capture) step needs the Blizzard ladder (screened keys never reach the buy plan), and
  // reading them costs a whole-house read.
  const blizzard = full.some((k) => ladders.get(k)!.some((s) => s.unknown)) ? store.blizzardLadders(house) : undefined;
  const inputs = new Map<string, FlipInput>();
  /** Full inputs of the keys (one medianSince per window over all of them) and their evaluation without sales. */
  const evaluate = (ks: string[]): Rejection[] => {
    const built = buildFlipInputs(deps, house, ks, ladders, anchorMs, blizzard, series);
    return ks.map((key) => {
      const input = built.get(key)!;
      inputs.set(key, input);
      return evaluateFlip(input, p) as Rejection; // without sales, every key is rejected
    });
  };
  const settled: Rejection[] = [];
  const pending: string[] = [];
  const settle = (rs: Rejection[]) => {
    for (const r of rs) {
      if (r.reason === "no_sales_data") pending.push(r.itemKey);
      else settled.push(r);
    }
  };
  settle(evaluate(full));
  if (includeRejected) {
    // A screened key's discount is at most its bound: stop once no remaining bound can beat the shown list's last entry.
    // Pending keys may turn into flips, so only settled rejections set that bar.
    screened.sort((a, b) => b.bound - a.bound);
    for (let i = 0; i < screened.length; i += REJECTED_BATCH) {
      const last = topRejections(settled, rejectedLimit)[rejectedLimit - 1]?.discount;
      if (last !== undefined && last !== null && screened[i].bound <= last) break;
      settle(evaluate(screened.slice(i, i + REJECTED_BATCH).map((s) => s.key)));
    }
  }
  const shown = new Set(includeRejected ? topRejections(settled, rejectedLimit).map((r) => r.itemKey) : []);
  const sells = await sellsFor(deps, house, [...pending, ...shown].map((k) => ({ itemId: itemIdOf(k), itemKey: k })), nowMs);
  for (const r of settled) if (shown.has(r.itemKey)) r.numbers.per_day = sells.get(r.itemKey)?.per_day ?? null;
  const flips: Flip[] = [];
  const rejected = settled;
  for (const k of pending) {
    const r = evaluateFlip({ ...inputs.get(k)!, sells: sells.get(k) ?? null }, p);
    if (isFlip(r)) flips.push(r);
    else rejected.push(r);
  }
  return { flips, rejected, sells };
}

/**
 * Median deposit per unit over the user's recorded posts of each key's item on the house (posts with a deposit only).
 * By item id: the addon records posts under the plain id, so a suffix variant's deposit comes from its item's posts.
 */
function depositsPerUnit(store: AuctionStore, house: number, keys: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (keys.length === 0) return out;
  const want = new Set(keys.map(itemIdOf));
  const per = new Map<number, number[]>();
  for (const post of store.sales.posts()) {
    if (post.house !== house || !want.has(post.itemId) || post.deposit === null || !(post.quantity > 0)) continue;
    let xs = per.get(post.itemId);
    if (!xs) per.set(post.itemId, (xs = []));
    xs.push(post.deposit / post.quantity);
  }
  for (const key of keys) {
    const xs = per.get(itemIdOf(key));
    if (xs) out.set(key, medianOf(xs));
  }
  return out;
}

const MONEY_NUMBERS = new Set(["cheapest", "relist_cap", "cost_1", "profit_1", "sold_median_30d"]);
/** Check values that are money too (the plan gates' cost, profit and limits, the spike median). */
const MONEY_CHECK_VALUES = new Set([...MONEY_NUMBERS, "median_30d", "cost", "profit", "budget", "min_profit"]);
const PERCENT_NUMBERS = new Set(["change_3d", "change_5d"]);
/** Limits written as a drop: 0.2 prints "-20%". */
const DROP_LIMITS = new Set(["max_drop_3d", "max_drop_5d"]);

/** One number by its name: money, +12% changes, -20% drop limits, 25% discounts, ×2.4 growth (and its limit), else rounded to 2. Null stays null. */
function formatNumber(key: string, v: number | null): string | number | null {
  if (v === null) return null;
  if (MONEY_CHECK_VALUES.has(key)) return money(v) ?? null;
  if (PERCENT_NUMBERS.has(key)) return signed(v);
  if (DROP_LIMITS.has(key)) return `-${Math.round(v * 100)}%`;
  if (key === "min_discount") return `${Math.round(v * 100)}%`;
  if (key === "supply_growth" || key === "max_supply_growth") return growthText(v);
  return round(v, 2);
}

/** A check's values (FlipCheck.values) formatted for output, by the rules above. */
export function formatCheckValues(values: Record<string, number | null>): Record<string, string | number | null> {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, formatNumber(k, v)]));
}

/** Rejection discount like find_auction_deals': a negative one (cheapest above the cap) shows as +N%. */
const discountText = (d: number | null) => (d === null ? null : d >= 0 ? `-${Math.round(d * 100)}%` : `+${Math.round(-d * 100)}%`);

/** A rejection's numbers, formatted like the flips, with the discount of the cheapest vs the cap. */
function keyNumbers(r: Rejection): Record<string, string | number | null> {
  return { discount: discountText(r.discount), ...formatCheckValues(r.numbers) };
}

/** Check values a compact rejected row leaves out: context for the gate, not what it was decided on. */
const COMPACT_OMITTED = new Set(["avg_quantity_7d"]);

/** A bonus set the suffix catalog lacks: the variant shows as "bonus N" and its stats are unknown. */
const isUnknownVariant = (key: string, suffixes: SuffixTable) => key.includes(":") && !suffixes.has(key.slice(key.indexOf(":") + 1));

/** The name, id and (for a suffix key) variant that head every find_flips row and entry. */
function rowHead(names: Map<number, string>, suffixes: SuffixTable, id: number, key?: string) {
  return { name: names.get(id) ?? `item ${id}`, id, ...(key?.includes(":") ? { variant: variantLabel(key, suffixes) } : {}) };
}

/** Compact rejected row: the discount and the failing check's values (what the reason was decided on). */
function compactRejection(r: Rejection): Record<string, string | number | null> {
  const values = Object.fromEntries(Object.entries(r.check.values).filter(([k]) => !COMPACT_OMITTED.has(k)));
  return { reason: r.reason, discount: discountText(r.discount), ...formatCheckValues(values) };
}

function flipRow(
  f: Flip,
  head: Record<string, unknown>,
  sells: Sells | null | undefined,
  vendorSell: number | undefined,
  deposit: number | undefined,
  unknownVariant: boolean,
  compact: boolean,
): Record<string, unknown> {
  const t = f.trend;
  const stepOut = (s: Flip["steps"][number]) => ({ price: money(s.price), qty: s.qty });
  const rest = compact ? f.steps.slice(COMPACT_STEPS) : [];
  const steps: (string | ReturnType<typeof stepOut>)[] = rest.length === 0
    ? f.steps.map(stepOut)
    : [
      ...f.steps.slice(0, COMPACT_STEPS).map(stepOut),
      `+${rest.length} more steps, ${rest.reduce((n, x) => n + x.qty, 0)} units, up to ${money(rest[rest.length - 1].price)}`,
    ];
  return {
    ...head,
    buy: { units: f.units, steps, total_cost: money(f.totalCost) },
    relist_at: money(f.relistAt),
    relist_basis: f.relistBasis,
    profit_total: money(f.profitTotal),
    profit_each: money(f.profitEach),
    roi: signed(f.roi),
    days_to_sell: round(f.daysToSell, 1),
    sells_per_day: { raw: f.perDay, adjusted: round(f.perDayAdjusted, 2), source: sells?.source ?? null },
    trend: { change_1d: signedOrNull(t.change1d), change_3d: signedOrNull(t.change3d), change_5d: signedOrNull(t.change5d) },
    supply: { now: round(t.supplyNow, 1), three_days_ago: round(t.supply3dAgo, 1), growth: growthText(t.supplyGrowth) },
    medians: { recent_48h: moneyOrNull(f.recent48h), d7: moneyOrNull(f.median7d), d30: moneyOrNull(f.median30d) },
    history_days: f.historyDays,
    spike_ratio: f.spikeRatio === null ? null : round(f.spikeRatio, 2),
    sold_median_30d: moneyOrNull(f.soldMedian30d),
    sold_count_30d: f.soldCount30d,
    competing_units: f.competingUnits,
    ...(vendorSell !== undefined ? { vendor_sell_price: money(vendorSell) } : {}),
    ...(deposit !== undefined ? { deposit_per_unit: money(deposit) } : {}),
    flags: [...f.flags, ...(unknownVariant ? ["unknown_variant"] : []), ...(deposit === undefined ? ["no_deposit_data"] : [])],
  };
}

/**
 * find_flips with `items`: every named item (or version) through checkFlip, whatever its discount, with every check's
 * numbers. Ladders are read for the item's keys only (the same ladders the normal mode reads, capture overlay included).
 * Only keys with a ladder (listed now) get an entry; the item's first entry carries not_listed_variants (its other keys,
 * when there are any) and keysFor's note. An item with no key listed is one not_listed entry; an input that names no
 * item is unresolved. Sales are read for every listed key, so the sales and plan checks are real.
 */
async function checkItems(
  deps: AuctionDeps,
  house: number,
  inputs: ItemInput[],
  anchorMs: number,
  nowMs: number,
  p: FlipParams,
  compact: boolean,
  suffixes: SuffixTable,
): Promise<Record<string, unknown>[]> {
  const { store, items } = deps;
  const resolved = await resolveItems(deps, inputs, suffixes);
  const per = resolved.map((r) => ("id" in r ? { id: r.id, ...keysFor(store.itemKeysForItem(house, r.id), r, suffixes) } : undefined));
  const allKeys = [...new Set(per.flatMap((x) => x?.keys ?? []))];
  const ladders = store.ladders(house, allKeys);
  const listed = allKeys.filter((k) => (ladders.get(k)?.length ?? 0) > 0);
  const blizzard = listed.some((k) => ladders.get(k)!.some((s) => s.unknown)) ? store.blizzardLadders(house) : undefined;
  const built = buildFlipInputs(deps, house, listed, ladders, anchorMs, blizzard);
  const sells = await sellsFor(deps, house, listed.map((k) => ({ itemId: itemIdOf(k), itemKey: k })), nowMs);
  const checked = new Map(listed.map((k) => [k, checkFlip({ ...built.get(k)!, sells: sells.get(k) ?? null }, p)]));
  const flipKeys = listed.filter((k) => isFlip(checked.get(k)!.result));
  const names = await items.names([...new Set([...per.flatMap((x) => (x ? [x.id] : []))])]);
  const deposits = depositsPerUnit(store, house, flipKeys);
  const vendorSell = await items.sellPrices([...new Set(flipKeys.map(itemIdOf))]);
  const head = (id: number, key?: string) => rowHead(names, suffixes, id, key);
  const out: Record<string, unknown>[] = [];
  for (const [n, r] of resolved.entries()) {
    const x = per[n];
    if (!x) {
      out.push({ input: (r as { input: ItemInput }).input, result: "unresolved" });
      continue;
    }
    const note = x.note ? { note: x.note } : {};
    const shown = x.keys.filter((key) => checked.has(key));
    if (shown.length === 0) {
      out.push({ ...head(x.id), result: "not_listed", ...note });
      continue;
    }
    // The note and the count of unlisted versions go on the item's first entry only.
    const unlisted = x.keys.length - shown.length;
    const first = { ...(unlisted > 0 ? { not_listed_variants: unlisted } : {}), ...note };
    for (const [i, key] of shown.entries()) {
      const c = checked.get(key)!;
      const checks = c.checks.map((k) => ({ gate: k.gate, pass: k.pass, ...formatCheckValues(k.values) }));
      const extra = i === 0 ? first : {};
      if (isFlip(c.result)) {
        // The entry head already names the item and variant: the flip row leaves them out.
        const row = flipRow(c.result, {}, sells.get(key), vendorSell.get(x.id), deposits.get(key), isUnknownVariant(key, suffixes), compact);
        out.push({ ...head(x.id, key), result: "flip", flip: row, checks, ...extra });
      } else {
        out.push({ ...head(x.id, key), result: c.result.reason, checks, ...extra });
      }
    }
  }
  return out;
}

/** The notes every find_flips answer carries. */
function flipNotes(p: FlipParams): string[] {
  return [
    "profit_total = units × relist_at after the 5% AH cut − total_cost; it leaves out the AH deposit, which is refunded when the item sells (vendor_sell_price, and deposit_per_unit from your own posts, show what it is based on). relist_at and profit are whole copper.",
    `days_to_sell = (units + competing_units) ÷ sells_per_day.adjusted: the competing units are the listings priced within ${Math.round(p.competingBand * 100)}% above your relist (competing_band), which sell before yours do; sales_adjust (${p.salesAdjust}) multiplies the market rate only, because cancels count as market sales; your own record's rate is used as is.`,
    "Trend changes compare 24-hour median windows (find_price_movers uses shorter windows, so its numbers differ).",
    SELLS_NOTE,
  ];
}

/**
 * How far back the house's sale prices go (the sold figures read the anchor's UTC day and the 29 before): the oldest
 * recorded day as an ISO date (null when none), and a note when the record is shorter than those 30 days.
 */
function salesRecord(store: AuctionStore, house: number, anchorMs: number, p: FlipParams): { since: string | null; note?: string } {
  const day = store.oldestSoldDay(house);
  const since = day === null ? null : iso(day * DAY).slice(0, 10);
  if (day !== null && day <= Math.floor(anchorMs / DAY) - 29) return { since };
  const what = since === null ? "No sale prices are recorded for this house yet" : `Sale prices are recorded only since ${since}`;
  return {
    since,
    note: `${what}, so sold_count_30d and no_sale_evidence cover a shorter record than 30 days, and single-listing items need ${p.minSoldCount} recorded sales of that exact variant to pass.`,
  };
}

/** The parameters in effect, echoed in the answer. */
function paramsOut(p: FlipParams, limit: number, compact: boolean, rejectedLimit: number) {
  return {
    budget_copper: p.budget ?? null,
    min_profit_copper: p.minProfit,
    max_days_to_sell: p.maxDaysToSell,
    min_history_days: p.minHistoryDays,
    max_drop_3d: p.maxDrop3d,
    max_drop_5d: p.maxDrop5d,
    max_supply_growth: p.maxSupplyGrowth,
    min_discount: p.minDiscount,
    sales_adjust: p.salesAdjust,
    max_spike_ratio: p.maxSpikeRatio,
    spike_baseline_days: p.spikeBaselineDays,
    min_sold_count: p.minSoldCount,
    competing_band: p.competingBand,
    limit,
    compact,
    rejected_limit: rejectedLimit,
  };
}

/**
 * find_flips (spec "find_flips"): candidates from the current ladders (with the capture overlay), each judged by
 * evaluateFlip on its 7-day series, 7- and 30-day medians and sell speed (see evaluateCandidates for the order of reads);
 * flips ranked by profit per day of waiting.
 */
export async function findFlips(deps: AuctionDeps, args: FlipsArgs): Promise<unknown> {
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items } = deps;
  const houseOut = { id: house.id, name: house.name };
  const anchor = store.lastObservation(house.id);
  if (anchor === undefined) return { house: houseOut, status: "no data yet" };
  const now = Date.now();
  const p = flipParams(args);
  const limit = args.limit ?? FLIPS_DEFAULT_LIMIT;
  const includeRejected = args.include_rejected ?? false;
  const compact = args.compact ?? true;
  const rejectedLimit = args.rejected_limit ?? (compact ? COMPACT_REJECTED_LIMIT : MAX_REJECTED);
  const suffixes = loadSuffixes(store);
  const overlay = store.cheapestOverlay(house.id);
  const sales = salesRecord(store, house.id, anchor, p);
  const notes = [...flipNotes(p), ...(sales.note ? [sales.note] : [])];
  if (args.items) {
    const entries = await checkItems(deps, house.id, args.items, anchor, now, p, compact, suffixes);
    return {
      house: houseOut,
      as_of: iso(anchor),
      prices_from: pricesFrom(store, house.id, now, overlay),
      next_blizzard_prices: nextBlizzardPrices(store, house.id, now),
      sales_recorded_since: sales.since,
      params: { ...paramsOut(p, limit, compact, rejectedLimit), items: args.items },
      items: entries,
      note: notes.join(" "),
    };
  }
  const ladders = store.allLadders(house.id, overlay);
  const candidates = flipCandidates(store, house.id, ladders, anchor, p.minDiscount);
  const { flips, rejected, sells } = await evaluateCandidates(deps, house.id, candidates, ladders, anchor, now, p, includeRejected, rejectedLimit);
  const top = rankFlips(flips).slice(0, limit);
  const shown = includeRejected ? topRejections(rejected, rejectedLimit) : [];
  const names = await items.names([...new Set([...top, ...shown].map((x) => itemIdOf(x.itemKey)))]);
  const head = (key: string) => rowHead(names, suffixes, itemIdOf(key), key);
  const deposits = depositsPerUnit(store, house.id, top.map((f) => f.itemKey));
  const vendorSell = await items.sellPrices([...new Set(top.map((f) => itemIdOf(f.itemKey)))]); // undefined leaves the field out
  const rows = top.map((f) =>
    flipRow(f, head(f.itemKey), sells.get(f.itemKey), vendorSell.get(itemIdOf(f.itemKey)), deposits.get(f.itemKey), isUnknownVariant(f.itemKey, suffixes), compact),
  );
  if (top.length === 0 && !includeRejected && candidates.length > 0) notes.push(`${candidates.length} candidates were rejected; include_rejected shows why.`);
  return {
    house: houseOut,
    as_of: iso(anchor),
    prices_from: pricesFrom(store, house.id, now, overlay),
    next_blizzard_prices: nextBlizzardPrices(store, house.id, now),
    sales_recorded_since: sales.since,
    params: paramsOut(p, limit, compact, rejectedLimit),
    flips: rows,
    ...(includeRejected ? { rejected: shown.map((r) => (compact ? { ...head(r.itemKey), ...compactRejection(r) } : { ...head(r.itemKey), reason: r.reason, key_numbers: keyNumbers(r) })) } : {}),
    note: notes.join(" "),
  };
}

export interface MoversArgs extends HouseArgs {
  window?: MoverWindow | "all";
  direction?: "up" | "down" | "both";
  min_change?: number;
  min_quantity?: number;
  max_price_copper?: number;
  unusual_only?: boolean;
  limit?: number;
}

const ALL_WINDOWS = Object.keys(WINDOW_HOURS) as MoverWindow[];

export async function findPriceMovers(deps: AuctionDeps, args: MoversArgs): Promise<unknown> {
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items, cfg } = deps;
  const houseOut = { id: house.id, name: house.name };
  const anchor = store.lastObservation(house.id);
  if (anchor === undefined) return { house: houseOut, status: "no data yet" };
  const now = Date.now();
  const all = !args.window || args.window === "all";
  const windows = all ? ALL_WINDOWS : [args.window as MoverWindow];
  const opts: MoverOpts = {
    windows,
    direction: args.direction ?? "both",
    minChange: args.min_change ?? 0.2,
    minQuantity: args.min_quantity ?? 10,
    anchorMs: anchor,
    maxPrice: args.max_price_copper,
    unusualOnly: args.unusual_only ?? false,
  };
  // Every key's 14-day series is millions of rows on a big house: read the hours around now and each "then" first,
  // and full history only for keys whose price changed enough with enough listed.
  const spans = moverRanges(windows, anchor);
  const ends = store.baselineSpans(house.id, spans);
  // spans[0] is "now"; spans[i + 1] is the "then" of windows[i].
  const noHistory = windows.filter((_, i) => {
    const [from, to] = spans[i + 1];
    return ![...ends.values()].some((pts) => pts.some((p) => p.at >= from && p.at < to));
  });
  const movers = findMovers(store.baselineSeriesFor(house.id, moverCandidates(ends, opts), anchor - 14 * DAY), opts);
  const top = movers.slice(0, args.limit ?? 20);
  const names = await items.names([...new Set(top.map((m) => m.itemId))]);
  const sells = await sellsFor(deps, house.id, top.map((m) => ({ itemId: m.itemId, itemKey: m.itemKey })), now);
  const suffixes = loadSuffixes(store);
  const notes = [
    "unusual = this move divided by the item's typical move over the same window in the last 14 days; 3 or more is unusual, null means too little history.",
    SELLS_NOTE,
  ];
  if (cfg.hourlyDays > 0 && cfg.hourlyDays < 5) notes.push(`hourly data is kept for ${cfg.hourlyDays} days, so longer windows have no data`);
  if (noHistory.length) notes.push(`no price history yet for the ${noHistory.join(", ")} window${noHistory.length > 1 ? "s" : ""}.`);
  return {
    house: houseOut,
    as_of: iso(anchor),
    prices_from: pricesFrom(store, house.id, now, { rows: new Map(), unlisted: new Set() }), // movers never read captures
    windows,
    movers: top.map((m) => {
      const row: Record<string, unknown> = { name: names.get(m.itemId) ?? `item ${m.itemId}`, id: m.itemId };
      if (m.itemKey.includes(":")) row.variant = variantLabel(m.itemKey, suffixes);
      row.window = m.window;
      row.then = money(m.then);
      row.now = money(m.now);
      row.change = signed(m.change);
      row.unusual = m.unusual === null ? null : Math.round(m.unusual * 10) / 10;
      // What the score divides by: the typical move, at least the floor.
      row.typical_move = m.typical === null ? null : `±${Math.round((Math.exp(Math.max(m.typical, TYPICAL_FLOOR)) - 1) * 100)}%`;
      row.low_now = money(m.lowNow);
      row.quantity_then = m.quantityThen;
      row.quantity_now = m.quantityNow;
      if (all) row.other_windows = Object.fromEntries(Object.entries(m.others).map(([w, c]) => [w, signed(c!)]));
      row.sells = sells.get(m.itemKey) ?? null;
      return row;
    }),
    note: notes.join(" "),
  };
}

export interface GearSearchArgs extends HouseArgs {
  suffix?: string;
  stat?: string;
  max_price_copper?: number;
  limit?: number;
}

/**
 * The cheapest listed gear versions, across all items, whose suffix is `suffix` and/or adds `stat`: one row per
 * version (item + bonus set) at its lowest current price, cheapest first. Reads the house's current ladders with
 * the capture overlay, like find_auction_deals.
 */
export async function findGearBySuffix(deps: AuctionDeps, args: GearSearchArgs): Promise<unknown> {
  const suffix = args.suffix?.trim() || undefined;
  const stat = args.stat?.trim() || undefined;
  if (!suffix && !stat) return { error: "Provide suffix (e.g. 'of the Defender'), stat (e.g. 'Defense'), or both." };
  const house = await pickHouse(deps, args);
  if ("error" in house) return house;
  const { store, items } = deps;
  const houseOut = { id: house.id, name: house.name };
  const suffixes = loadSuffixes(store);
  if (suffixes.size === 0) {
    return {
      house: houseOut,
      status: "no suffix names learned yet",
      note: "The addon learns them in game, from a full AH scan or /wf suffixes; the next tool call imports them.",
    };
  }
  const sets = bonusSetsMatching(suffixes, { suffix, stat });
  if (sets.size === 0) {
    return {
      house: houseOut,
      status: `no known suffix${suffix ? ` named "${suffix}"` : ""}${stat ? ` adds ${stat}` : ""}`,
      ...(suffix ? { known_suffixes: suffixNames(suffixes) } : {}),
      ...(stat ? { known_stats: suffixStats(suffixes) } : {}),
    };
  }
  const last = store.lastObservation(house.id);
  if (last === undefined) return { house: houseOut, status: "no data yet" };
  const now = Date.now();
  const limit = args.limit ?? 20;
  const overlay = store.cheapestOverlay(house.id); // once per call: the ladders, listed-in-all counts and prices_from
  const hits: { key: string; itemId: number; price: number; quantity: number | "unknown" }[] = [];
  for (const [key, ladder] of store.allLadders(house.id, overlay)) {
    const at = key.indexOf(":");
    if (at < 0 || ladder.length === 0 || !sets.has(key.slice(at + 1))) continue;
    const step = ladder[0];
    if (args.max_price_copper !== undefined && step.price > args.max_price_copper) continue;
    hits.push({ key, itemId: Number(key.slice(0, at)), price: step.price, quantity: step.unknown ? "unknown" : step.quantity });
  }
  hits.sort((a, b) => a.price - b.price || a.key.localeCompare(b.key));
  const top = hits.slice(0, limit);
  const names = await items.names([...new Set(top.map((h) => h.itemId))]);
  const out: Record<string, unknown> = {
    house: houseOut,
    as_of: iso(last),
    prices_from: pricesFrom(store, house.id, now, overlay),
    next_blizzard_prices: nextBlizzardPrices(store, house.id, now),
    suffixes: [...new Set([...sets].map((s) => suffixes.get(s)!.name || `bonus ${s}`))].sort(),
    listed_versions: hits.length,
    results: top.map((h) => {
      const listedInAll = overlay.rows.get(h.key)?.totalQty;
      return {
        name: names.get(h.itemId) ?? `item ${h.itemId}`,
        id: h.itemId,
        variant: variantLabel(h.key, suffixes),
        price: fmt.money(h.price),
        quantity_at_price: h.quantity,
        ...(listedInAll !== undefined ? { listed_in_all: listedInAll } : {}),
      };
    }),
  };
  if (hits.length === 0) out.note = args.max_price_copper === undefined ? "none of these versions is listed now" : "none of these versions is listed at or below max_price_copper";
  return out;
}

/** find_enchants: EverlookDB enchants, plus reagent cost at the house's current prices when it has auction data. */
export async function findEnchantsAt(deps: AuctionDeps, args: EnchantQuery & HouseArgs): Promise<unknown> {
  const found = findEnchants(await deps.fanDb.table("enchants"), args);
  if ("error" in found) return found;
  const out: Record<string, unknown> = { total: found.total, enchants: found.enchants };
  let house: Awaited<ReturnType<typeof pickHouse>> | undefined;
  try {
    house = await pickHouse(deps, { house: args.house }); // args.name is the enchant name, not a character
  } catch {
    house = undefined; // costs are a bonus; the enchants still answer
  }
  if (!house || "error" in house || deps.store.lastObservation(house.id) === undefined) return out;
  const ids = [...new Set(found.enchants.flatMap((e) => e.reagents.map((r) => String(r.itemId))))];
  const latest = new Map([...deps.store.latest(house.id, ids)].filter(([, l]) => l.listedNow));
  out.house = { id: house.id, name: house.name };
  out.enchants = found.enchants.map((e) => {
    if (!e.reagents.length) return e;
    let cost = 0;
    const notListed: string[] = [];
    for (const r of e.reagents) {
      const row = latest.get(String(r.itemId));
      if (row) cost += row.low * r.quantity;
      else notListed.push(r.name);
    }
    return { ...e, reagent_cost: fmt.money(cost), ...(notListed.length ? { not_listed: notListed } : {}) };
  });
  return out;
}

export const houseShape = {
  house: z
    .union([z.string(), z.number()])
    .optional()
    .describe('House id, or "alliance"/"horde"/"blackwater" (default: the default character\'s faction)'),
  name: z.string().optional().describe("Character first name, to use that character's faction house; give it together with surname"),
  surname: z.string().optional().describe("Character surname; give it together with name"),
};

export function registerAuctionTools(untracked: ToolFn, deps: AuctionDeps): void {
  const { api, store, cfg, defaultCharacter } = deps;
  /** Errors that escape `importGame` (it shouldn't throw, but the tool must answer anyway), once each. */
  const logImportError = onceLogger(deps.log ?? stderr);
  /** Save files counted by the latest call's import, for get_auction_houses. */
  let saveFiles: number | undefined;
  // Every auction tool call counts as use; the scheduled job switches itself off after IDLE_DAYS without one.
  const tool = (<S extends z.ZodRawShape>(name: string, description: string, shape: S, run: (a: z.infer<z.ZodObject<S>>) => Promise<unknown>) =>
    untracked(name, description, shape, async (a) => {
      noteToolUse(store);
      // Scans sent from the game since the last call count before the tool answers.
      try {
        saveFiles = (await deps.importGame?.())?.saveFiles;
      } catch (e) {
        saveFiles = undefined;
        logImportError(`in-game scan import failed: ${errorText(e)}`);
      }
      return run(a);
    })) as ToolFn;
  const itemInput = z.union([z.number().int(), z.string()]);

  tool(
    "find_enchants",
    "Find enchants by name, slot, stat or skill (EverlookDB): effect, reagents, skill levels, where learned, and reagent cost at current AH prices when auction data exists.",
    {
      name: z.string().optional().describe("Part of the enchant's name, spell or effect"),
      slot: z.string().optional().describe('Slot, e.g. "bracer", "chest", "boots", "gloves", "cloak", "weapon", "2h weapon"'),
      stat: z.string().optional().describe('Stat it adds, e.g. "stamina", "agility", "spell power", "fire resistance"'),
      max_skill: z.number().int().optional().describe("Only enchants learnable at or below this Enchanting skill"),
      limit: z.number().int().min(1).max(100).optional().describe("Default 25"),
      house: houseShape.house,
    },
    async (a) => findEnchantsAt(deps, a),
  );

  tool(
    "get_item_prices",
    "Current auction price for items from the collected price history: lowest price, median, quantity, 7-day and 30-day medians, and the current median versus the 7-day median. Items are ids or names; a gear version can be named with its suffix ('Jazeraint Chestguard of the Defender'). Variants (random-suffix gear) are reported separately, named by suffix and stats once the addon has learned them. " + SELLS_DESCRIPTION,
    {
      items: z.array(itemInput).optional().describe("Item ids or names"),
      item: itemInput.optional().describe("A single item id or name"),
      ...houseShape,
    },
    async (a) => getItemPrices(deps, a),
  );

  tool(
    "get_price_history",
    "Price history for one item: points (low, median, quantity) with min, max and the change from first to last. Hourly granularity by default for up to 14 days, otherwise daily. Name a gear version with its suffix ('... of the Bear') to see that version.",
    {
      item: itemInput.describe("Item id or name"),
      days: z.number().int().min(1).optional().describe("Days back (default 7)"),
      granularity: z.enum(["hourly", "daily"]).optional(),
      ...houseShape,
    },
    async (a) => getPriceHistory(deps, a),
  );

  tool(
    "find_auction_deals",
    "Find items currently listed well below their 7-day median price. Each item shows its cheapest qualifying step (price, quantity at that price, how many deeper steps also qualify). With flip=true, also shows resale value after the 5% cut, profit each, supply below resale, and price stability. Items listed in fewer than min_hours of the hourly snapshots of the last 7 days are skipped. " + TREND_DESCRIPTION + " " + SELLS_DESCRIPTION,
    {
      threshold: z.number().min(0).max(1).optional().describe("Minimum discount vs the 7-day median (default 0.30)"),
      min_hours: z.number().int().min(0).optional().describe(`Minimum hourly snapshots the item was listed in over the last 7 days (default ${DEALS_DEFAULT_MIN_HOURS}, so it must be listed in about 5 of 7 days' hours)`),
      max_price_copper: z.number().int().min(0).optional().describe("Per-unit price cap in copper"),
      flip: z.boolean().optional().describe("Show resale profit after the auction house cut"),
      limit: z.number().int().min(1).optional().describe("Max deals (default 20)"),
      ...houseShape,
    },
    async (a) => findAuctionDeals(deps, a),
  );

  tool(
    "find_auction_snipes",
    "Find snipes: items whose cheapest listings (up to 3 price steps) sit well below the next price up (default 30% below), so they can be bought and relisted. The relist price is the next price, capped at the 7-day median when the item has a day of history (an overpriced next listing is not a resale price); the gap and profit are measured to it. Shows the cheap steps, the next price, the relist price, the gap, profit each and for all of them after the 5% cut, and the 7-day median. " + TREND_DESCRIPTION + " " + SELLS_DESCRIPTION,
    {
      threshold: z.number().min(0).max(1).optional().describe("Minimum gap between the cheap listings and the next price up (default 0.30)"),
      max_price_copper: z.number().int().min(0).optional().describe("Cap on the cheapest price per unit, copper"),
      min_profit_copper: z.number().int().min(0).optional().describe("Minimum profit each after the cut, copper (default 0)"),
      limit: z.number().int().min(1).optional().describe("Max snipes (default 20)"),
      ...houseShape,
    },
    async (a) => findAuctionSnipes(deps, a),
  );

  tool(
    "find_price_movers",
    "Find items whose median price rose or fell sharply over 8 hours, 1 day, 3 days or 5 days, ranked by how unusual the move is for that item (the move divided by its typical move over the same window in the last 14 days; 3+ is unusual). Shows the price then and now, the change, the typical move, the lowest price now and the quantity listed then and now. With window 'all' (default) each item appears once, under its most unusual window, with the other windows' changes. " + SELLS_DESCRIPTION,
    {
      window: z.enum(["8h", "1d", "3d", "5d", "all"]).optional().describe("Time window (default all)"),
      direction: z.enum(["up", "down", "both"]).optional().describe("Rises, falls or both (default both)"),
      min_change: z.number().min(0).optional().describe("Minimum change, e.g. 0.2 for 20% (default 0.20)"),
      min_quantity: z.number().int().min(0).optional().describe("Minimum average units listed over the window (default 10)"),
      max_price_copper: z.number().int().min(0).optional().describe("Cap on the current median price, copper"),
      unusual_only: z.boolean().optional().describe("Only moves scored unusual (3+)"),
      limit: z.number().int().min(1).optional().describe("Max items (default 20)"),
      ...houseShape,
    },
    async (a) => findPriceMovers(deps, a),
  );

  const d = FLIP_DEFAULTS;
  tool(
    "find_flips",
    "Find flips that make money now: items listed well below a recent resale price that are not falling, not flooding with new supply, not a price spike, and have enough history. Each flip has a buy plan (the cheapest units, which you must buy out so nobody undercuts you: steps, units, total cost), the relist price (the lower of the median from 54 to 6 hours ago and the 7-day median, and relist_basis, which one; in a single-listing market it is also capped at the median price its probably-sold auctions fetched over 30 days, basis sold_30d), total and per-unit profit after the 5% AH cut (the deposit is refunded on sale, so it is left out), ROI, days to sell (counting competing_units: listings priced just above your relist that sell first), sells per day (raw and adjusted), the 1/3/5-day change of the 24-hour median (the trend leaves out the listings you would buy, so a discount does not read as a fall), supply now vs 3 days ago, medians, history days, spike_ratio (relist price ÷ 30-day median), sold_median_30d and sold_count_30d (auctions recorded as probably sold; the top-level sales_recorded_since is the oldest day of that record), the vendor sell price, your deposit per unit when the addon recorded you posting it, and flags (unknown_quantity, single_listing_market, short_sales_window, no_trend_data: nothing listed 3 days ago so change_3d or supply_growth is unknown and the falling and flooding gates had no evidence, no_30d_baseline: too little history for the spike check, trend_from_previous_window: every listing is a buy target so the trend uses the previous 24 hours, unknown_variant: the suffix catalog lacks this bonus set, no_deposit_data). Ranked by profit per day of waiting. Days to sell use the market sells per_day times sales_adjust, because the market figure counts cancels as sales (its share counts cancels too, so it cannot correct this); your own record's rate is used as is. include_rejected also lists rejected candidates with the reason (short_history, falling, supply_flooding, spike, no_sale_evidence: a single-listing market with too few recorded sales, no_discount, no_sales_data, over_budget, too_slow, low_profit) and the numbers behind it. compact (default) trims buy plans to 5 steps plus a summary and rejected rows to the numbers their reason was decided on, 25 rows (rejected_limit); compact false gives everything, 100 rows. items checks named items instead: the answer has items (each with result and all ten checks with their numbers) in place of flips and rejected. " + SELLS_DESCRIPTION,
    {
      budget_copper: z.number().int().min(0).optional().describe("Most copper to spend on one item's buy plan (default: no cap)"),
      min_profit_copper: z.number().int().min(0).optional().describe(`Minimum total profit of the buy plan after the cut, copper (default ${d.minProfit}, ${fmt.money(d.minProfit)})`),
      max_days_to_sell: z.number().min(0).optional().describe(`Reject plans that take longer than this many days to sell through (default ${d.maxDaysToSell})`),
      min_history_days: z.number().int().min(0).optional().describe(`Distinct days of price data required (default ${d.minHistoryDays})`),
      max_drop_3d: z.number().min(0).optional().describe(`Reject if the 24-hour median fell more than this vs 3 days ago (default ${d.maxDrop3d.toFixed(2)})`),
      max_drop_5d: z.number().min(0).optional().describe(`Reject if the 24-hour median fell more than this vs 5 days ago (default ${d.maxDrop5d.toFixed(2)})`),
      max_supply_growth: z.number().min(0).optional().describe(`Reject if the quantity listed grew more than this multiple vs 3 days ago, with at least 5 listed now (default ${d.maxSupplyGrowth.toFixed(1)})`),
      min_discount: z.number().min(0).max(1).optional().describe(`The cheapest listing must be at least this far below the relist price (default ${d.minDiscount})`),
      sales_adjust: z.number().min(0).optional().describe(`Multiplier on the market sells per_day, which counts cancels as sales (default ${d.salesAdjust}); your own record is used as is`),
      max_spike_ratio: z.number().min(0).optional().describe(`Reject if the relist price is more than this multiple of the 30-day median (default ${d.maxSpikeRatio}); not judged with fewer than spike_baseline_days of history`),
      spike_baseline_days: z.number().int().min(0).optional().describe(`Distinct days of history needed before the spike check applies (default ${d.spikeBaselineDays})`),
      min_sold_count: z.number().int().min(0).optional().describe(`Single-listing markets need this many probably-sold auctions in 30 days, else no_sale_evidence (default ${d.minSoldCount})`),
      competing_band: z.number().min(0).optional().describe(`Listings priced up to this far above your relist count as competing units that sell before yours (default ${d.competingBand})`),
      limit: z.number().int().min(1).optional().describe(`Max flips (default ${FLIPS_DEFAULT_LIMIT})`),
      include_rejected: z.boolean().optional().describe(`Also return rejected candidates (most discounted first) with the reason and the numbers it was decided on`),
      compact: z.boolean().optional().describe(`Smaller output (default true): buy plans show their first ${COMPACT_STEPS} steps and one summary step, and rejected rows only the numbers their reason was decided on. false gives every step and every rejected number`),
      items: z.array(z.union([z.string(), z.number().int()])).min(1).max(20).optional().describe("Check these items instead of searching: names (a suffix like 'of the Bear' picks that version) or ids, every version of an id. Each listed version gets its verdict (flip or the first failing check) and every check with its numbers, whatever its discount; the item's first entry has not_listed_variants, the count of its versions seen before but not listed now; an item with no version listed is one not_listed entry, a name that matches no item is unresolved; include_rejected, limit and rejected_limit have no effect"),
      rejected_limit: REJECTED_LIMIT.optional().describe(`Rejected rows returned with include_rejected (default ${COMPACT_REJECTED_LIMIT} when compact, ${MAX_REJECTED} when not; at most ${MAX_REJECTED})`),
      ...houseShape,
    },
    async (a) => findFlips(deps, a),
  );

  tool(
    "find_gear_by_suffix",
    "Cheapest gear listed now with a given suffix ('of the Defender') or a suffix that adds a given stat ('Defense'), across all items: name, version (suffix and its stats), price, quantity at that price, cheapest first. Stat amounts depend on the item, so a version shows amounts only on the item the addon read them on. Suffix names and stats are those the addon has learned. Can't filter by armor type or slot yet.",
    {
      suffix: z.string().optional().describe("Suffix name, e.g. 'of the Defender' (or just 'Defender')"),
      stat: z.string().optional().describe("A stat the suffix adds, e.g. 'Defense', 'Spell Power', 'Fire Resistance'"),
      max_price_copper: z.number().int().min(0).optional().describe("Price cap in copper"),
      limit: z.number().int().min(1).optional().describe("Max rows (default 20)"),
      ...houseShape,
    },
    async (a) => findGearBySuffix(deps, a),
  );

  tool(
    "get_auction_houses",
    "List every auction house (id, name, faction, set, ruleset where confirmed, latest listing count, whether it is being collected, last snapshot time, days of history, last in-game scan), why the collected houses were chosen, the price-history DB size, how the collector runs, and whether a scheduled background job is collecting (last run, and the date it switches itself off after 14 days without an auction tool being used), and the in-game scan save files found with recently skipped scans.",
    {},
    async () => {
      const resolved = await resolveHouses(api, store, cfg, defaultCharacter);
      const counts = store.houseListingCounts();
      const now = Date.now();
      let market: CharacterMarket | undefined;
      if (defaultCharacter) {
        try {
          market = await characterMarket(api, defaultCharacter);
        } catch {
          /* faction and ruleset are informational only */
        }
      }
      return {
        houses: resolved.all.map((h) => {
          const last = store.lastSnapshot(h.id);
          const first = store.firstSnapshot(h.id);
          const game = store.lastGameScan(h.id);
          const cap = store.lastCheapestCapture(h.id);
          return {
            id: h.id,
            name: h.name,
            faction: h.faction,
            set: h.set,
            ruleset: h.ruleset ?? "unconfirmed",
            listings: counts.get(h.id) ?? null,
            collected: resolved.ids.includes(h.id),
            last_snapshot: last === undefined ? null : new Date(last).toISOString(),
            history_days: first === undefined ? null : Math.floor((now - first) / DAY),
            last_game_scan: game ? { at: iso(game.atMs), character: game.character, auctions: game.auctions } : null,
            last_cheapest_capture: cap ? { at: iso(cap.endedMs), character: cap.character, coverage: cap.coverage, items: cap.items } : null,
          };
        }),
        collected_houses: resolved.ids,
        selection: resolved.reason,
        default_character_faction: market?.faction ?? null,
        default_character_ruleset: market?.ruleset?.name ?? null,
        rulesets_note:
          "The API lists the same 15 houses under every ruleset, so which houses belong to which ruleset is known only where it was confirmed (see each house's ruleset).",
        db_size_mb: Math.round((store.sizeBytes() / 1_048_576) * 10) / 10,
        collector: cfg.collect
          ? `collects every ${cfg.pollMinutes} min while this server runs`
          : "disabled in this server (AH_COLLECT=off)",
        background_job: backgroundJobStatus(deps.platform ?? process.platform, store, now),
        left_ah_estimate: leftStatus(store),
        game_scans: {
          wow_dir: cfg.wowDir || null,
          save_files: saveFiles ?? (cfg.wowDir ? findSaveFiles(cfg.wowDir).length : 0),
          recent_skips: recentSkips(store),
        },
      };
    },
  );

  registerCraftTools(tool, deps);
  registerSalesTools(tool, deps);
  registerInventoryTools(tool, deps);
}
