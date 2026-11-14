import { characterSlug, type BlizzardClient } from "../blizzard.js";
import type { AuctionConfig } from "./config.js";
import type { AuctionStore } from "./store.js";

export type Faction = "alliance" | "horde" | "blackwater";
export interface HouseInfo {
  id: number;
  name: string;
  faction: Faction;
  set: number;
}

const FACTIONS: Faction[] = ["alliance", "horde", "blackwater"];

function factionOf(name: string): Faction | undefined {
  const n = name.toLowerCase();
  return FACTIONS.find((f) => n.startsWith(f));
}

/** `set` is the 1-based position of a house within its faction in ascending id order (an assumption). */
export function parseHouseIndex(index: { auctions: { id: number; name: string }[] }): HouseInfo[] {
  const byFaction = new Map<Faction, { id: number; name: string }[]>();
  for (const a of index.auctions ?? []) {
    const f = factionOf(a.name);
    if (!f) continue;
    byFaction.set(f, [...(byFaction.get(f) ?? []), a]);
  }
  const out: HouseInfo[] = [];
  for (const [faction, list] of byFaction) {
    list.sort((a, b) => a.id - b.id).forEach((a, i) => out.push({ id: a.id, name: a.name, faction, set: i + 1 }));
  }
  return out.sort((a, b) => a.id - b.id);
}

export function autoHouses(
  houses: HouseInfo[],
  faction: "alliance" | "horde" | undefined,
  listingCounts: Map<number, number>,
  factionError?: string,
): { ids: number[]; set: number; reason: string } {
  const sets = [...new Set(houses.map((h) => h.set))].sort((a, b) => a - b);
  if (sets.length === 0) throw new Error("No auction houses found.");
  const count = (h: HouseInfo) => listingCounts.get(h.id) ?? 0;
  let best = sets[0];
  let bestScore = -1;
  for (const s of sets) {
    const members = houses.filter((h) => h.set === s);
    const score = faction
      ? members.filter((h) => h.faction === faction).reduce((n, h) => n + count(h), 0)
      : members.reduce((n, h) => n + count(h), 0);
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  const members = houses.filter((h) => h.set === best).sort((a, b) => a.id - b.id);
  const ids = members.map((h) => h.id);
  const why = faction
    ? `its ${faction} house has the most listings (${bestScore}) of any set`
    : factionError
      ? `the default character's faction could not be looked up (${factionError}), so chosen by most total listings (${bestScore})`
      : `no default character, so chosen by most total listings (${bestScore})`;
  const reason = `set ${best} (houses ${ids.join(", ")}): ${why}; the set-to-ruleset mapping is unconfirmed`;
  return { ids, set: best, reason };
}

const factionCache = new Map<string, "alliance" | "horde">();

export async function characterFaction(
  api: Pick<BlizzardClient, "get">,
  character: { name: string; surname: string },
): Promise<"alliance" | "horde"> {
  const key = `${character.name}-${character.surname}`.toLowerCase();
  const cached = factionCache.get(key);
  if (cached) return cached;
  const p = await api.get(`/profile/wow/character/${characterSlug(character.name, character.surname)}`, "profile");
  const type = String(p?.faction?.type ?? "").toLowerCase();
  if (type !== "alliance" && type !== "horde") throw new Error(`Could not determine the faction of ${character.name} ${character.surname}.`);
  factionCache.set(key, type);
  return type;
}

export type HouseStore = Pick<AuctionStore, "houseListingCounts" | "lastSnapshot" | "getMeta" | "setMeta" | "changeStamp">;
export interface ResolvedHouses {
  ids: number[];
  reason: string;
  all: HouseInfo[];
}

const RESOLVE_TTL_MS = 5 * 60_000;
let resolveCache = new WeakMap<object, Map<string, { at: number; stamp: string; value: ResolvedHouses }>>();

/** Test hook: forget cached house resolutions. */
export function clearHouseCache(): void {
  resolveCache = new WeakMap();
}

/**
 * The houses to collect and query. Cached for 5 minutes per store and config; any committed
 * write to the DB (a new snapshot from this or another process) invalidates the cache.
 */
export async function resolveHouses(
  api: Pick<BlizzardClient, "get">,
  store: HouseStore,
  cfg: AuctionConfig,
  defaultCharacter?: { name: string; surname: string },
  nowMs: number = Date.now(),
): Promise<ResolvedHouses> {
  const key = JSON.stringify([cfg.houses, defaultCharacter?.name.toLowerCase(), defaultCharacter?.surname.toLowerCase()]);
  let perStore = resolveCache.get(store);
  if (!perStore) resolveCache.set(store, (perStore = new Map()));
  const hit = perStore.get(key);
  if (hit && hit.stamp === store.changeStamp() && nowMs >= hit.at && nowMs - hit.at < RESOLVE_TTL_MS) return hit.value;
  const value = await computeHouses(api, store, cfg, defaultCharacter, nowMs);
  perStore.set(key, { at: nowMs, stamp: store.changeStamp(), value });
  return value;
}

const KEPT = "picked once for the default character's faction and kept until that faction changes";

async function computeHouses(
  api: Pick<BlizzardClient, "get">,
  store: HouseStore,
  cfg: AuctionConfig,
  defaultCharacter: { name: string; surname: string } | undefined,
  nowMs: number,
): Promise<ResolvedHouses> {
  const index = await api.get("/data/wow/ruleset/1/auctions/index", "dynamic");
  const all = parseHouseIndex(index);
  if (Array.isArray(cfg.houses)) return { ids: cfg.houses, reason: "AH_HOUSES list", all };
  const counts = store.houseListingCounts();
  if (counts.size === 0) {
    return { ids: all.map((h) => h.id), reason: "first run: collecting every house once to find the active market", all };
  }
  if (cfg.houses === "all") {
    const stale = (id: number) => {
      const last = store.lastSnapshot(id);
      return last === undefined || nowMs - last > 86_400_000;
    };
    const ids = all.filter((h) => (counts.get(h.id) ?? 1) > 0 || stale(h.id)).map((h) => h.id);
    return { ids, reason: "AH_HOUSES=all: every house with listings; empty houses are skipped and rechecked daily", all };
  }
  let faction: "alliance" | "horde" | undefined;
  let factionError: string | undefined;
  if (defaultCharacter) {
    try {
      faction = await characterFaction(api, defaultCharacter);
    } catch (e) {
      factionError = e instanceof Error ? e.message : String(e);
    }
  }
  // The set is decided once (right after the first run) and kept, so near-equal sets can't flap.
  // It is re-evaluated only when the faction changes: "none" = no default character, "unknown" = the
  // lookup failed (a later successful lookup re-evaluates); a failing lookup never discards a choice.
  const tag = faction ?? (defaultCharacter ? "unknown" : "none");
  const storedSet = Number(store.getMeta("auto_set"));
  const storedTag = store.getMeta("auto_faction");
  const members = (set: number) => all.filter((h) => h.set === set).map((h) => h.id).sort((a, b) => a - b);
  const valid = storedTag !== undefined && Number.isInteger(storedSet) && members(storedSet).length > 0;
  if (valid && (storedTag === tag || factionError !== undefined)) {
    let reason = store.getMeta("auto_reason") ?? `set ${storedSet}; ${KEPT}`;
    if (factionError) reason += `; the faction lookup failed this time (${factionError}), so the earlier choice is kept`;
    return { ids: members(storedSet), reason, all };
  }
  // Until every house has been downloaded once, counts are partial: keep collecting everything, pick nothing.
  if (all.some((h) => !counts.has(h.id))) {
    return { ids: all.map((h) => h.id), reason: "first run still in progress: collecting every house once to find the active market", all };
  }
  const auto = autoHouses(all, faction, counts, factionError);
  const reason = `${auto.reason}; ${KEPT}`;
  store.setMeta("auto_set", String(auto.set));
  store.setMeta("auto_faction", tag);
  store.setMeta("auto_reason", reason);
  return { ids: auto.ids, reason, all };
}

/** Resolve a tool's `house` argument to a house id. */
export function houseArg(
  input: string | number | undefined,
  resolved: { ids: number[]; all: HouseInfo[] },
  characterFaction?: "alliance" | "horde",
): number {
  if (typeof input === "number") return input;
  if (typeof input === "string" && /^\d+$/.test(input.trim())) return Number(input.trim());
  const wanted = typeof input === "string" ? input.trim().toLowerCase() : characterFaction;
  if (!wanted) throw new Error('Specify a house: an id, or "alliance", "horde" or "blackwater".');
  if (!(FACTIONS as string[]).includes(wanted)) {
    throw new Error(`Unknown house "${input}". Use an id, or "alliance", "horde" or "blackwater".`);
  }
  const found = resolved.all.find((h) => h.faction === wanted && resolved.ids.includes(h.id));
  if (!found) throw new Error(`No ${wanted} house is being collected. Set AH_HOUSES to include one.`);
  return found.id;
}
