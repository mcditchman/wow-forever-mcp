// find_quest over EverlookDB's quest table (levels, faction, giver, reputation), merged with the zones and
// categories of Blizzard's quest index. Either source alone still answers.

import type { QuestRow } from "./everlook.js";
import { norm, type QuestEntry } from "./questIndex.js";

export interface QuestQuery {
  name: string;
  zone?: string;
  min_level?: number;
  max_level?: number;
  faction?: "alliance" | "horde";
  reputation?: string;
  limit: number;
}

export interface QuestHit {
  id: number;
  name: string;
  zones: string[];
  categories: string[];
  level?: number;
  reqlevel?: number;
  faction?: string;
  giver?: string;
  reputation?: string;
  xp?: number;
}

const FALLBACK_NOTE = "EverlookDB's quest table was unavailable, so the level, faction and reputation filters were not applied.";

/** Quests matching every given filter: exact name first, then by level (unknown last), then name. */
export function searchQuests(rows: QuestRow[] | undefined, index: QuestEntry[] | undefined, q: QuestQuery): { total: number; quests: QuestHit[]; note?: string } {
  const name = norm(q.name ?? "");
  const zone = q.zone ? norm(q.zone) : undefined;
  const tableFilters = q.min_level !== undefined || q.max_level !== undefined || !!q.faction || !!q.reputation?.trim();
  const byId = new Map((index ?? []).map((e) => [e.id, e]));
  const hits: QuestHit[] = [];

  if (rows) {
    const seen = new Set<number>();
    for (const r of rows) {
      seen.add(r.id);
      const e = byId.get(r.id);
      const zones = [...(e?.zones ?? [])];
      if (r.zone && !zones.includes(r.zone)) zones.unshift(r.zone);
      const level = r.level > 0 ? r.level : r.reqlevel > 0 ? r.reqlevel : undefined;
      if (name && !norm(r.name).includes(name)) continue;
      if (zone && !zones.some((z) => norm(z).includes(zone))) continue;
      if ((q.min_level !== undefined || q.max_level !== undefined) && level === undefined) continue;
      if (q.min_level !== undefined && level! < q.min_level) continue;
      if (q.max_level !== undefined && level! > q.max_level) continue;
      if (q.faction && r.faction && r.faction !== "both" && r.faction !== q.faction) continue;
      if (q.reputation?.trim() && !norm(r.reputation ?? "").includes(norm(q.reputation))) continue;
      const hit: QuestHit = { id: r.id, name: r.name, zones, categories: [...(e?.categories ?? [])] };
      if (r.level > 0) hit.level = r.level;
      if (r.reqlevel > 0) hit.reqlevel = r.reqlevel;
      if (r.faction) hit.faction = r.faction;
      if (r.giver) hit.giver = r.giver;
      if (r.reputation) hit.reputation = r.reputation;
      if (r.xp) hit.xp = r.xp;
      hits.push(hit);
    }
    // Quests only Blizzard lists can still match a plain name/zone search.
    if (!tableFilters) {
      for (const e of index ?? []) {
        if (seen.has(e.id)) continue;
        if (name && !norm(e.name).includes(name)) continue;
        if (zone && !e.zones.some((z) => norm(z).includes(zone))) continue;
        hits.push({ id: e.id, name: e.name, zones: [...e.zones], categories: [...e.categories] });
      }
    }
  } else {
    for (const e of index ?? []) {
      if (name && !norm(e.name).includes(name)) continue;
      if (zone && !e.zones.some((z) => norm(z).includes(zone))) continue;
      hits.push({ id: e.id, name: e.name, zones: [...e.zones], categories: [...e.categories] });
    }
  }

  const lvl = (h: QuestHit) => h.level ?? h.reqlevel ?? Number.POSITIVE_INFINITY;
  const exact = (h: QuestHit) => Number(!!name && norm(h.name) === name);
  hits.sort((a, b) => exact(b) - exact(a) || lvl(a) - lvl(b) || a.name.localeCompare(b.name) || a.id - b.id);
  return { total: hits.length, quests: hits.slice(0, q.limit), ...(!rows && tableFilters ? { note: FALLBACK_NOTE } : {}) };
}
