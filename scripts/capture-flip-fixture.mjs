// Captures the flip-finder acceptance fixture (requirements §2/§7) from the live auction DB into
// src/auction/fixtures/flips-2026-12-09.json. Reads .cache/auction.db (no writes) and the built dist/; run `npm run build` first.
// Usage: node --disable-warning=ExperimentalWarning scripts/capture-flip-fixture.mjs
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
process.loadEnvFile(root(".env"));
const dist = (p) => import(new URL(`../dist/${p}`, import.meta.url).href);
const { BlizzardClient } = await dist("blizzard.js");
const { EverlookDb } = await dist("everlook.js");
const { AuctionStore } = await dist("auction/store.js");
const { ItemNames } = await dist("auction/items.js");
const { loadSuffixes, splitSuffix, bonusSetsMatching } = await dist("auction/suffixes.js");
const { sellsFor } = await dist("auction/salesTools.js");

const HOUSE = 114;
const DAY = 86_400_000;
/** Requirements §2 evidence time (~1 PM ET, Dec 9 2026); the anchor is the house's newest observation at or before it. */
const EVIDENCE_AT = Date.parse("2026-12-09T18:30:00Z");
const OUT = root("src/auction/fixtures/flips-2026-12-09.json");
const DB = root(".cache/auction.db");
const CACHE = root(".cache");

/** R§2 items with their R§7 expectation (R§2's "expected reject (falling)" for the last three). */
const TARGETS = [
  { label: "Blade of Hanna", expect: ["flip"], ladder: [{ price: 7_350_000, quantity: 1 }] }, // R§2: 1 listed at 735g, since sold
  { label: "Girdle of Insight", expect: ["short_history", "supply_flooding"] },
  { label: "Black Dragonscale Shoulders", expect: ["falling"] },
  { label: "High Councillor's Circlet of Shadow Wrath", expect: ["falling"] },
  { label: "Steam Tonk Controller", expect: ["supply_flooding", "falling"] },
  { label: "Pattern: Warden's Leather Belt", expect: ["falling"] },
  { label: "Stealthman 52", expect: ["supply_flooding", "short_history"] },
  { label: "Elegant Leggings of Shadow Wrath", expect: "any" },
  { label: "Master's Bracers of Shadow Wrath", expect: ["falling"] },
  { label: "Plans: Sageblade", expect: ["falling"] },
  { label: "Pattern: Living Shoulders", expect: ["falling"] },
];

// The anchor: newest Blizzard snapshot or in-game scan of the house at or before the evidence time.
const ro = new DatabaseSync(DB, { readOnly: true });
const snap = ro.prepare("SELECT MAX(last_modified) AS m FROM snapshots WHERE house=? AND last_modified<=?").get(HOUSE, EVIDENCE_AT).m;
const scan = ro.prepare("SELECT MAX(at_s) AS m FROM game_scans WHERE house=? AND at_s<=?").get(HOUSE, Math.floor(EVIDENCE_AT / 1000)).m;
ro.close();
const anchorMs = Math.max(snap ?? 0, scan === null || scan === undefined ? 0 : Number(scan) * 1000);
if (!anchorMs) throw new Error(`no observation of house ${HOUSE} before ${new Date(EVIDENCE_AT).toISOString()}`);

const e = process.env;
const api = new BlizzardClient(e.BLIZZARD_CLIENT_ID, e.BLIZZARD_CLIENT_SECRET, (e.BLIZZARD_REGION ?? "us").toLowerCase(), e.BLIZZARD_LOCALE ?? "en_US");
const fanDb = new EverlookDb(`${CACHE}/everlook`, e.EVERLOOK_API_KEY?.trim() || undefined);
const store = new AuctionStore(DB);
const items = new ItemNames(api, CACHE, fanDb);
const deps = { api, store, items, cacheDir: CACHE, fanDb };
const suffixes = loadSuffixes(store);

/** Every item key on the house for a name: plain ids, or id:bonusSet for a suffixed name; only keys with history. */
async function keysFor(label) {
  const split = splitSuffix(label, suffixes);
  const base = split?.base ?? label;
  const ids = (await items.find(base, 50)).filter((h) => h.name.toLowerCase() === base.toLowerCase()).map((h) => h.id);
  const sets = split ? [...bonusSetsMatching(suffixes, { suffix: split.suffix })] : [""];
  const keys = ids.flatMap((id) => sets.map((s) => (s ? `${id}:${s}` : String(id))));
  const series = store.baselineSeriesFor(HOUSE, keys, anchorMs - 14 * DAY);
  return keys.filter((k) => (series.get(k) ?? []).some((p) => p.at <= anchorMs));
}

const blizzard = store.blizzardLadders(HOUSE);
const out = [];
const missing = [];
for (const t of TARGETS) {
  const keys = await keysFor(t.label);
  if (keys.length === 0) {
    missing.push(t.label);
    console.error(`not found on house ${HOUSE}: ${t.label}`);
    continue;
  }
  if (keys.length > 1) console.error(`${t.label}: ${keys.length} keys (${keys.join(", ")}); each becomes a row`);
  for (const itemKey of keys) {
    const itemId = Number(itemKey.split(":")[0]);
    const series = (store.baselineSeriesFor(HOUSE, [itemKey], anchorMs - 14 * DAY).get(itemKey) ?? [])
      .filter((p) => p.at <= anchorMs)
      .map(({ at, median, quantity }) => ({ at, median, quantity })); // `low` is unused by evaluateFlip
    const m7 = store.medianSince(HOUSE, [itemKey], anchorMs - 7 * DAY).get(itemKey);
    const m30 = store.medianSince(HOUSE, [itemKey], anchorMs - 30 * DAY).get(itemKey);
    const s = (await sellsFor(deps, HOUSE, [{ itemId, itemKey }], anchorMs)).get(itemKey) ?? null;
    const ladder = t.ladder ?? store.ladder(HOUSE, itemKey);
    const input = {
      itemKey,
      ladder,
      series,
      median7d: m7?.median ?? null,
      median30d: m30?.median ?? null,
      historyDays: m30?.days ?? 0,
      sells: s && { source: s.source, per_day: s.per_day, days: s.days }, // share/note are unused by evaluateFlip
      anchorMs,
    };
    // The Blizzard ladder only matters for an unknown-quantity (capture) step.
    if (ladder.some((x) => x.unknown) && blizzard.has(itemKey)) input.blizzardLadder = blizzard.get(itemKey);
    out.push({ label: keys.length > 1 ? `${t.label} [${itemKey}]` : t.label, input, expect: t.expect });
  }
}
store.close();

const fixture = {
  house: HOUSE,
  anchorMs,
  capturedAt: new Date().toISOString(),
  notes:
    `Anchor ${new Date(anchorMs).toISOString()}: newest house ${HOUSE} observation at or before ${new Date(EVIDENCE_AT).toISOString()} ` +
    "(requirements §2 evidence, ~1 PM ET). Series cut at the anchor (14 days back). median7d/median30d/historyDays (30-day distinct days) " +
    "and sells were read at capturedAt relative to the anchor, so they may include a few hours of later data. Ladders are the stored " +
    "ladders at capturedAt, except Blade of Hanna: R§2's 1 listing at 735g (it has since sold)." +
    (missing.length ? ` Not found on house ${HOUSE}: ${missing.join(", ")}.` : ""),
  items: out,
};
mkdirSync(dirname(OUT), { recursive: true });
// One line per flat object (series point, ladder step, sells), so the file stays readable and diffable.
const json = JSON.stringify(fixture, null, 1).replace(/\{\n\s*([^{}[\]]*?)\n\s*\}/g, (_m, body) => `{ ${body.replace(/\n\s*/g, " ")} }`);
writeFileSync(OUT, json + "\n");
console.error(`wrote ${out.length} items to ${OUT}`);
