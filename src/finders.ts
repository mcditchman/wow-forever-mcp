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
  skill: { orange: number; yellow: number; green: number; gray: number };
  learn?: string;
  temporary?: true;
  url?: string;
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
      has(r.slot, q.slot) &&
      (!column || Number(r[column]) > 0) &&
      (q.max_skill === undefined || r.skillrank <= q.max_skill),
  );
  hits.sort((a, b) => a.skillrank - b.skillrank || a.name.localeCompare(b.name));
  const enchants = hits.slice(0, clampLimit(q.limit)).map((r) => {
    const hit: EnchantHit = {
      name: r.name,
      reagents: parseReagents(r.reagent_ids ?? "", r.reagents ?? ""),
      skill: { orange: r.skillrank, yellow: r.yellow, green: r.green, gray: r.gray },
    };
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
