// Gear suffix names ("of the Defender") for variant keys, learned by the addon (WOWFOREVERMCP_DB.suffixes:
// from full scans, and from `/wf suffixes`) and kept in the store's meta so the price tools can say
// which version of an item a row is, instead of "bonus 12718".
import type { GameSuffixRecord } from "./gameFormat.js";
import type { AuctionStore } from "./store.js";

/** Meta key: `{ "<bonus ids as in a variant key>": SuffixInfo }`. */
export const SUFFIX_NAMES = "suffix_names";

export interface SuffixInfo {
  /** "of the Defender"; "" when the version adds stats but no name. */
  name: string;
  /** The item the stats were read on: the amounts depend on the item, the stat names don't. */
  item?: number;
  /** Stat name -> amount the version adds on `item`. */
  stats: Record<string, number>;
}

export type SuffixTable = Map<string, SuffixInfo>;

const BONUS_SET = /^\d+(\.\d+)*$/;

/** A game constant: a stat the client had no text for ("ITEM_MOD_ARCANE_RESISTANCE_SHORT"). */
const RAW_STAT = /^[A-Z0-9_]+$/;

/**
 * A stat's display name. The game sometimes hands the addon its unlocalized key instead
 * ("ITEM_MOD_FIRE_RESISTANCE_SHORT"): that becomes "Fire Resistance". Other names are unchanged.
 */
export function statName(raw: string): string {
  const m = /^ITEM_MOD_(.+?)(?:_SHORT)?$/.exec(raw);
  if (!m) return raw;
  return m[1]
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

/** A save-file entry checked: null when it has neither a name nor a stat. */
export function checkSuffix(raw: GameSuffixRecord): SuffixInfo | null {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const stats: Record<string, number> = {};
  if (raw.stats !== null && typeof raw.stats === "object") {
    // Readable names first, so a game constant that means the same stat is dropped, not added twice
    // (the game reports resistances both as "Arcane Resistance" and as ITEM_MOD_ARCANE_RESISTANCE_SHORT).
    const entries = Object.entries(raw.stats as Record<string, unknown>).sort(([a], [b]) => Number(RAW_STAT.test(a)) - Number(RAW_STAT.test(b)));
    for (const [k, v] of entries) {
      if (typeof v !== "number" || !Number.isFinite(v) || v === 0 || !k) continue;
      const s = statName(k);
      if (!(s in stats)) stats[s] = v;
    }
  }
  if (!name && Object.keys(stats).length === 0) return null;
  const out: SuffixInfo = { name, stats };
  if (typeof raw.item === "number" && Number.isInteger(raw.item)) out.item = raw.item;
  return out;
}

export function loadSuffixes(store: Pick<AuctionStore, "getMeta">): SuffixTable {
  const out: SuffixTable = new Map();
  let obj: unknown;
  try {
    obj = JSON.parse(store.getMeta(SUFFIX_NAMES) ?? "{}");
  } catch {
    return out; // bad JSON: start empty
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (!BONUS_SET.test(k) || !v || typeof v !== "object") continue;
    const info = checkSuffix(v as GameSuffixRecord);
    if (info) out.set(k, info);
  }
  return out;
}

/**
 * Merges a save file's entries into the stored table, the way the addon does: a new bonus set is
 * added; a known one is replaced only when it had no name and the incoming one has. Returns how many
 * entries were added or filled in.
 */
export function mergeSuffixes(store: Pick<AuctionStore, "getMeta" | "setMeta">, incoming: Record<string, GameSuffixRecord>): number {
  const table = loadSuffixes(store);
  let changed = 0;
  for (const [k, raw] of Object.entries(incoming)) {
    if (!BONUS_SET.test(k)) continue;
    const info = checkSuffix(raw);
    if (!info) continue;
    const old = table.get(k);
    if (old && (old.name || !info.name)) continue;
    table.set(k, info);
    changed++;
  }
  if (changed > 0) store.setMeta(SUFFIX_NAMES, JSON.stringify(Object.fromEntries(table)));
  return changed;
}

/**
 * A variant key's label: "base"; "of the Defender (Stamina 5, Defense 3)" when the stats were read on
 * this item; "of the Defender (Stamina, Defense)" when read on another one; "bonus 12718" when unknown.
 */
export function variantLabel(key: string, suffixes: SuffixTable): string {
  const at = key.indexOf(":");
  if (at < 0) return "base";
  const bonus = key.slice(at + 1);
  const info = suffixes.get(bonus);
  if (!info) return `bonus ${bonus}`;
  const sameItem = info.item !== undefined && String(info.item) === key.slice(0, at);
  const stats = Object.entries(info.stats)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([s, v]) => (sameItem ? `${s} ${v > 0 ? "+" : ""}${v}` : s));
  const name = info.name || `bonus ${bonus}`;
  return stats.length ? `${name} (${stats.join(", ")})` : name;
}

/**
 * "Jazeraint Chestguard of the Defender" -> the base name and the suffix, when the input ends with a
 * known suffix name (the longest that fits, case-insensitive; `suffix` as the table spells it). Undefined otherwise.
 */
export function splitSuffix(input: string, suffixes: SuffixTable): { base: string; suffix: string } | undefined {
  const text = input.trim();
  const lower = text.toLowerCase();
  let best: string | undefined;
  for (const { name } of suffixes.values()) {
    if (!name) continue;
    const n = name.toLowerCase();
    if (lower.length > n.length + 1 && lower.endsWith(" " + n) && (!best || n.length > best.length)) best = name;
  }
  if (!best) return undefined;
  return { base: text.slice(0, text.length - best.length - 1).trim(), suffix: best };
}

const words = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
/** "of the Defender", "the defender" and "Defender" alike: "defender". */
const bareSuffix = (s: string) => words(s).replace(/^(of )?(the )?/, "");

/**
 * The bonus sets (as in variant keys) whose suffix is named `suffix` ("of the Defender", or just
 * "Defender") and that add `stat` ("Defense"), both case-insensitive. Either may be left out; with
 * neither, nothing matches.
 */
export function bonusSetsMatching(suffixes: SuffixTable, q: { suffix?: string; stat?: string }): Set<string> {
  const out = new Set<string>();
  const wantName = q.suffix?.trim() ? bareSuffix(q.suffix) : undefined;
  const wantStat = q.stat?.trim() ? words(q.stat) : undefined;
  if (wantName === undefined && wantStat === undefined) return out;
  for (const [set, info] of suffixes) {
    if (wantName !== undefined && (!info.name || bareSuffix(info.name) !== wantName)) continue;
    if (wantStat !== undefined && !Object.keys(info.stats).some((s) => words(s) === wantStat)) continue;
    out.add(set);
  }
  return out;
}

/** Every known suffix name, sorted. */
export function suffixNames(suffixes: SuffixTable): string[] {
  return [...new Set([...suffixes.values()].map((i) => i.name).filter(Boolean))].sort();
}

/** Every stat a known suffix adds, sorted. */
export function suffixStats(suffixes: SuffixTable): string[] {
  return [...new Set([...suffixes.values()].flatMap((i) => Object.keys(i.stats)))].sort();
}

/** The keys among `keys` whose suffix name is `suffix` (case-insensitive). */
export function keysWithSuffix(keys: string[], suffix: string, suffixes: SuffixTable): string[] {
  const want = suffix.toLowerCase();
  return keys.filter((k) => {
    const at = k.indexOf(":");
    return at >= 0 && suffixes.get(k.slice(at + 1))?.name.toLowerCase() === want;
  });
}
