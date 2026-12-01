import { zoneIdByName, type EverlookDb, type FanPage } from "./everlook.js";

/**
 * The EverlookDB zone page for a zone from the quest index. The quest index uses Blizzard area ids and EverlookDB
 * uses UiMapIDs, so zones are matched by name. Failures become `{ error }` so the zone's quest list still answers.
 */
export async function zoneFanPage(db: Pick<EverlookDb, "table" | "page">, zoneName: string, maxChars: number): Promise<FanPage | { error: string }> {
  try {
    const id = zoneIdByName(await db.table("zones"), zoneName);
    if (id === undefined) return { error: `EverlookDB has no zone named "${zoneName}".` };
    return await db.page("zone", id, maxChars);
  } catch (e) {
    return { error: (e as Error).message };
  }
}
