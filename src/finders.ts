// Local searches over EverlookDB's downloaded tables (EverlookDB's own search endpoints are off-limits per its
// robots.txt): NPCs, enchants, and the server status summary.

import type { EnchantRow, NpcRow } from "./everlook.js";

const has = (field: unknown, want: string | undefined) => !want || String(field ?? "").toLowerCase().includes(want.trim().toLowerCase());
const clampLimit = (n: number | undefined) => Math.min(Math.max(Math.trunc(n ?? 25), 1), 100);

export interface NpcQuery {
  name?: string;
  zone?: string;
  service?: string;
  trains?: string;
  sells?: string;
  limit?: number;
}

export interface NpcHit {
  id: number;
  name: string;
  title?: string;
  level?: string;
  zone?: string;
  services?: string;
  trains?: string;
  sells?: string;
}

/** NPCs matching every given filter (case-insensitive substrings), exact names first, then by name. */
export function findNpcs(rows: NpcRow[], q: NpcQuery): { total: number; npcs: NpcHit[]; note: string } | { error: string } {
  if (![q.name, q.zone, q.service, q.trains, q.sells].some((v) => v?.trim())) {
    return { error: "Give at least one of name, zone, service, trains or sells." };
  }
  const want = q.name?.trim().toLowerCase();
  const hits = rows.filter(
    (r) => has(r.name, q.name) && has(r.zone, q.zone) && has(r.services, q.service) && has(r.trains, q.trains) && has(r.sells, q.sells),
  );
  const exact = (r: NpcRow) => Number(!!want && r.name.toLowerCase() === want);
  hits.sort((a, b) => exact(b) - exact(a) || a.name.localeCompare(b.name) || a.id - b.id);
  const npcs = hits.slice(0, clampLimit(q.limit)).map((r) => {
    const lvl = r.level ? (r.maxlevel && r.maxlevel !== r.level ? `${r.level}-${r.maxlevel}` : String(r.level)) : undefined;
    const hit: NpcHit = { id: r.id, name: r.name };
    if (r.title) hit.title = r.title;
    if (lvl) hit.level = lvl;
    if (r.zone) hit.zone = r.zone;
    if (r.services) hit.services = r.services;
    if (r.trains) hit.trains = r.trains;
    if (r.sells) hit.sells = r.sells;
    return hit;
  });
  return {
    total: hits.length,
    npcs,
    note: "EverlookDB's NPC table has no faction or coordinates: use get_npc for map spots and hostility.",
  };
}

/** "3860:10,5966:1" + "Mithril Bar x10, Guardian Gloves" → reagents; names fall back to "item <id>" when the lists don't line up. */
export function parseReagents(ids: string, names: string): { itemId: number; name: string; quantity: number }[] {
  const pairs = String(ids ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.split(":").map(Number))
    .filter(([id]) => Number.isInteger(id) && id > 0);
  const nameList = String(names ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\s+x\d+$/, ""))
    .filter(Boolean);
  const aligned = nameList.length === pairs.length;
  return pairs.map(([itemId, qty], i) => ({ itemId, name: aligned ? nameList[i] : `item ${itemId}`, quantity: qty > 0 ? qty : 1 }));
}

export const STAT_ALIASES: Record<string, string> = {
  stamina: "sta",
  agility: "agi",
  strength: "str",
  intellect: "int",
  spirit: "spi",
  "attack power": "attack_power",
  "spell power": "spell_power",
  "spell damage": "spell_power",
  defense: "defense",
  armor: "armor",
  healing: "healing",
  mana: "mp5",
  mp5: "mp5",
  health: "hp5",
  hp5: "hp5",
  dodge: "dodge",
  parry: "parry",
  block: "block",
  "fire resistance": "fire_res",
  "frost resistance": "frost_res",
  "nature resistance": "nature_res",
  "shadow resistance": "shadow_res",
  "arcane resistance": "arcane_res",
};

/** Everyday slot words → EverlookDB's enchant slot values (wrist, feet, hands, back, twohand, …). */
export const SLOT_ALIASES: Record<string, string> = {
  bracer: "wrist",
  bracers: "wrist",
  wrists: "wrist",
  boot: "feet",
  boots: "feet",
  foot: "feet",
  glove: "hands",
  gloves: "hands",
  hand: "hands",
  cloak: "back",
  cape: "back",
  "2h": "twohand",
  "2h weapon": "twohand",
  "two-hand": "twohand",
  "two hand": "twohand",
  "two-handed": "twohand",
  "two-hand weapon": "twohand",
  "two handed weapon": "twohand",
  ring: "finger",
  belt: "waist",
  helm: "head",
  helmet: "head",
  pants: "legs",
  leggings: "legs",
  shoulders: "shoulder",
  "one-hand": "weapon",
  "1h": "weapon",
};

const slotValue = (slot: string | undefined) => {
  const w = slot?.trim().toLowerCase();
  return w ? (SLOT_ALIASES[w] ?? w) : undefined;
};

export interface EnchantQuery {
  name?: string;
  slot?: string;
  stat?: string;
  max_skill?: number;
  limit?: number;
}

export interface EnchantHit {
  name: string;
  spell?: string;
  slot?: string;
  effect?: string;
  reagents: { itemId: number; name: string; quantity: number }[];
  skill?: { orange: number; yellow: number; green: number; gray: number };
  learn?: string;
  temporary?: true;
  url?: string;
  profession?: string;
  /** How a non-profession enchant is obtained (e.g. "item"). */
  source?: string;
}

/** Enchants matching every given filter, sorted by skill then name. */
export function findEnchants(rows: EnchantRow[], q: EnchantQuery): { total: number; enchants: EnchantHit[] } | { error: string } {
  if (![q.name, q.slot, q.stat].some((v) => v?.trim()) && q.max_skill === undefined) {
    return { error: "Give at least one of name, slot, stat or max_skill." };
  }
  const statWord = q.stat?.trim().toLowerCase();
  const column = statWord ? (STAT_ALIASES[statWord] ?? statWord.replace(/\s+/g, "_")) : undefined;
  const hits = rows.filter(
    (r) =>
      (has(r.name, q.name) || has(r.spell, q.name) || has(r.effect, q.name)) &&
      has(r.slot, slotValue(q.slot)) &&
      (!column || Number(r[column]) > 0) &&
      // Item enchants (scopes, armor kits, librams) have no profession or skill: a skill limit is about learning one.
      (q.max_skill === undefined || (!!r.profession && r.skillrank <= q.max_skill)),
  );
  const itemLast = (r: EnchantRow) => Number(!r.profession);
  hits.sort((a, b) => itemLast(a) - itemLast(b) || a.skillrank - b.skillrank || a.name.localeCompare(b.name));
  const enchants = hits.slice(0, clampLimit(q.limit)).map((r) => {
    const hit: EnchantHit = { name: r.name, reagents: parseReagents(r.reagent_ids ?? "", r.reagents ?? "") };
    if (r.profession) {
      hit.profession = r.profession;
      hit.skill = { orange: r.skillrank, yellow: r.yellow, green: r.green, gray: r.gray };
    } else if (r.source) hit.source = String(r.source);
    if (r.spell) hit.spell = r.spell;
    if (r.slot) hit.slot = r.slot;
    if (r.effect) hit.effect = r.effect;
    if (r.learn) hit.learn = r.learn;
    if (r.temporary) hit.temporary = true;
    if (r.url) hit.url = r.url;
    return hit;
  });
  return { total: hits.length, enchants };
}

/** EverlookDB's /api/v1/status as a short per-region summary; `region` (any case) keeps one region. */
export function formatStatus(raw: any, region?: string): object | { error: string } {
  let regions: any[] = Array.isArray(raw?.regions) ? raw.regions : [];
  if (region?.trim()) {
    const want = region.trim().toUpperCase();
    const one = regions.filter((r) => String(r?.region ?? "").toUpperCase() === want);
    if (!one.length) {
      return { error: `EverlookDB has no status for region "${region.trim()}". Known: ${regions.map((r) => r?.region).filter(Boolean).join(", ")}.` };
    }
    regions = one;
  }
  return {
    overall: raw?.pill?.kind,
    newest_build: raw?.newest?.version,
    ...(typeof raw?.updated === "number" ? { updated: new Date(raw.updated * 1000).toISOString() } : {}),
    regions: regions.map((r) => {
      const out: Record<string, unknown> = { region: r.region, status: r.kind, version: r.version };
      const patch = r.new_build?.version ?? (typeof r.new_build === "string" ? r.new_build : undefined);
      if (patch) out.patch_rolling_out = patch;
      if (Array.isArray(r.groups_down) && r.groups_down.length) out.groups_down = r.groups_down;
      if (r.auctions?.state) out.auctions = r.auctions.state;
      const groups = (r.auctions?.groups ?? []).map((g: any) => ({ group: g.group, minutes_ago: g.minutes_ago, ...(g.stalled ? { stalled: true } : {}) }));
      if (groups.length) out.auction_groups = groups;
      return out;
    }),
    source: "https://everlookdb.com",
  };
}
