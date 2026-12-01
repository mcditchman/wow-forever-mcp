import type { GameItem, GameScanRecord } from "./gameFormat.js";
import { CONFIRMED_SETS, type Faction, type HouseInfo } from "./houses.js";
import type { LadderStep } from "./summarize.js";

/** Ruleset labels the addon records (from C_GameRules), by Blizzard ruleset id. */
export const RULESET_IDS: Record<string, number> = { normal: 2, pvp: 1, rp: 3, "rp-pvp": 15 };

const FACTION_OF: Record<GameScanRecord["ahFaction"], Faction> = { Alliance: "alliance", Horde: "horde", Neutral: "blackwater" };

/** A scan this much better matched to another house than to the mapped one is not imported. */
const OVERLAP_MARGIN = 0.1;

/** Fraction of the scan's keys whose cheapest price appears among the house's ladder prices for that key. */
function overlapScore(items: GameItem[], ladders: Map<string, LadderStep[]>): number {
  let keys = 0;
  let hits = 0;
  for (const it of items) {
    if (it.steps.length === 0) continue;
    keys++;
    const cheapest = Math.min(...it.steps.map((s) => s.price));
    if (ladders.get(it.itemKey)?.some((s) => s.price === cheapest)) hits++;
  }
  return keys === 0 ? 0 : hits / keys;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function mapScanToHouse(
  scan: Pick<GameScanRecord, "region" | "ruleset" | "ahFaction">,
  items: GameItem[],
  houses: HouseInfo[],
  region: string,
  ladders: (house: number) => Map<string, LadderStep[]>,
): { house: HouseInfo; overlap: "checked" | "not checked" } | { skip: string } {
  if (scan.region.toLowerCase() !== region.toLowerCase()) return { skip: `scan from region ${scan.region}, this server uses ${region}` };

  const rulesetId = RULESET_IDS[scan.ruleset];
  const set = rulesetId === undefined ? undefined : CONFIRMED_SETS[rulesetId]?.set;
  const members = set === undefined ? [] : houses.filter((h) => h.set === set);
  const house = members.find((h) => h.faction === FACTION_OF[scan.ahFaction]);
  if (!house) return { skip: `scan from ${scan.ruleset} ruleset: no confirmed house set yet` };

  const scores = new Map<number, number>();
  for (const m of members) {
    const l = ladders(m.id);
    if (l.size > 0) scores.set(m.id, overlapScore(items, l));
  }
  if (scores.size === 0) return { house, overlap: "not checked" };

  const mine = scores.get(house.id) ?? 0;
  let best = house;
  let bestScore = mine;
  for (const m of members) {
    const s = scores.get(m.id);
    if (s !== undefined && s > bestScore) { best = m; bestScore = s; }
  }
  if (best.id !== house.id && bestScore > mine + OVERLAP_MARGIN) {
    return { skip: `scan looks like house ${best.id} (${pct(bestScore)}) not ${house.id} (${pct(mine)}); not imported` };
  }
  return { house, overlap: "checked" };
}
