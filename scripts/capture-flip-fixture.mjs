// Captures a flip-finder acceptance fixture from the live auction DB. Reads .cache/auction.db (no writes) and the built
// dist/; run `npm run build` first.
// Usage: node --disable-warning=ExperimentalWarning scripts/capture-flip-fixture.mjs [--set dec9|dec10]
//   dec9 (default): requirements §2/§7 at the Dec 9 2026 evidence time -> src/auction/fixtures/flips-2026-12-09.json
//   dec10: the follow-ups' F§7 acceptance at house 114's newest observation, with sale data -> flips-2026-12-10.json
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
const { loadSuffixes, splitSuffix, bonusSetsMatching, SUFFIX_NAMES } = await dist("auction/suffixes.js");
const { sellsFor } = await dist("auction/salesTools.js");
const { checkFlip, FLIP_DEFAULTS } = await dist("auction/flips.js");

const setArg = process.argv.indexOf("--set");
const SET = setArg >= 0 ? process.argv[setArg + 1] : "dec9";
if (SET !== "dec9" && SET !== "dec10") throw new Error(`--set must be dec9 or dec10, got ${SET}`);
const DEC10 = SET === "dec10";

const HOUSE = 114;
const DAY = 86_400_000;
/** Requirements §2 evidence time (~1 PM ET, Dec 9 2026); the anchor is the house's newest observation at or before it. */
const EVIDENCE_AT = Date.parse("2026-12-09T18:30:00Z");
const OUT = root(DEC10 ? "src/auction/fixtures/flips-2026-12-10.json" : "src/auction/fixtures/flips-2026-12-09.json");
const DB = root(".cache/auction.db");
const CACHE = root(".cache");

/** R§2 items with their R§7 expectation (R§2's "expected reject (falling)" for the last three). */
const DEC9_TARGETS = [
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

/**
 * The follow-ups' F§7 acceptance table (docs/superpowers/specs/2026-12-10-flip-followups-design.md). `expect` is the
 * outcomes allowed, or { not } the outcomes ruled out; `bonus` picks the item's keys with that bonus set (not in the
 * suffix catalog, so the name cannot be split into base + suffix); `snipe` rows need a cheap listing (at or below the
 * relist cap × (1 − min_discount)) under dearer ones, the Dec 9 snipe.
 */
const DEC10_TARGETS = [
  ...["Battlefell Sabre of the Boar", "Sacrificial Kris of Agility", "Recipe: Transmute Earth to Life", "Potent Gloves of the Tiger"]
    .map((label) => ({ label, expect: ["spike"] })),
  { label: "Rageclaw Bracers of Arcane Wrath", expect: ["no_sale_evidence"] },
  { label: "Ornate Circlet of the Boar", expect: { not: ["falling"] }, snipe: true },
  { label: "Bonecaster's Crown of the Elder", expect: { not: ["falling"] }, snipe: true },
  { label: "Blackmaw Pouch", expect: ["flip"] },
  { label: "Craftsman's Writ: Heavy Mithril Axe", expect: ["too_slow"] },
  // F§5's flag unknown_variant is shown on flips (find_flips adds it to flip rows only), as these two were on Dec 9.
  { label: "Unearthed Bands", bonus: "13023", expect: ["flip"] },
  { label: "Blesswind Hammer", bonus: "12912", expect: ["flip"] },
  ...["Belt of the Ordained", "Runed Stygian Belt", "Cat Carrier (Orange Tabby)", "Gaea's Handwraps of Frozen Wrath"]
    .map((label) => ({ label, expect: ["flip"] })),
];
const TARGETS = DEC10 ? DEC10_TARGETS : DEC9_TARGETS;

// The anchor: newest Blizzard snapshot or in-game scan of the house at or before the evidence time (dec10: the newest,
// which find_flips anchors at too).
const before = DEC10 ? Number.MAX_SAFE_INTEGER : EVIDENCE_AT;
const ro = new DatabaseSync(DB, { readOnly: true });
const snap = ro.prepare("SELECT MAX(last_modified) AS m FROM snapshots WHERE house=? AND last_modified<=?").get(HOUSE, before).m;
const scan = ro.prepare("SELECT MAX(at_s) AS m FROM game_scans WHERE house=? AND at_s<=?").get(HOUSE, Math.floor(before / 1000)).m;
ro.close();
const anchorMs = Math.max(snap ?? 0, scan === null || scan === undefined ? 0 : Number(scan) * 1000);
if (!anchorMs) throw new Error(`no observation of house ${HOUSE}${DEC10 ? "" : ` before ${new Date(EVIDENCE_AT).toISOString()}`}`);

const e = process.env;
const api = new BlizzardClient(e.BLIZZARD_CLIENT_ID, e.BLIZZARD_CLIENT_SECRET, (e.BLIZZARD_REGION ?? "us").toLowerCase(), e.BLIZZARD_LOCALE ?? "en_US");
const fanDb = new EverlookDb(`${CACHE}/everlook`, e.EVERLOOK_API_KEY?.trim() || undefined);
const store = new AuctionStore(DB);
const items = new ItemNames(api, CACHE, fanDb);
const deps = { api, store, items, cacheDir: CACHE, fanDb };
const suffixes = loadSuffixes(store);

/**
 * Every item key on the house for a name: plain ids, or id:bonusSet for a suffixed name (or for `bonus`, a set the
 * catalog lacks, found among the item's keys); only keys with history.
 */
async function keysFor(label, bonus) {
  const split = bonus ? undefined : splitSuffix(label, suffixes);
  const base = split?.base ?? label;
  const ids = (await items.find(base, 50)).filter((h) => h.name.toLowerCase() === base.toLowerCase()).map((h) => h.id);
  const sets = split ? [...bonusSetsMatching(suffixes, { suffix: split.suffix })] : [""];
  const keys = bonus
    ? ids.flatMap((id) => store.itemKeysForItem(HOUSE, id).filter((k) => k === `${id}:${bonus}`))
    : ids.flatMap((id) => sets.map((s) => (s ? `${id}:${s}` : String(id))));
  const series = store.baselineSeriesFor(HOUSE, keys, anchorMs - 14 * DAY);
  return keys.filter((k) => (series.get(k) ?? []).some((p) => p.at <= anchorMs));
}

/** Logs a dec10 row whose market no longer shows the acceptance situation, or whose outcome is not the expected one. */
function logSituation(label, t, input) {
  const { result, checks } = checkFlip(input, FLIP_DEFAULTS);
  const got = "reason" in result ? result.reason : "flip";
  const cap = checks.find((c) => c.gate === "spike").values.relist_cap;
  const cutoff = cap === null ? null : cap * (1 - FLIP_DEFAULTS.minDiscount);
  const why = [];
  if (input.ladder.length === 0) why.push("not listed now");
  if (t.snipe && (cutoff === null || !input.ladder.some((s) => s.price <= cutoff) || !input.ladder.some((s) => s.price > cutoff))) {
    why.push(`not a cheap listing under dearer ones (cutoff ${cutoff})`);
  }
  const ok = t.expect === "any" || (Array.isArray(t.expect) ? t.expect.includes(got) : !t.expect.not.includes(got));
  if (!ok) why.push(`got ${got}, expected ${Array.isArray(t.expect) ? t.expect.join("/") : `not ${t.expect.not.join("/")}`}`);
  const plan = "reason" in result ? `days_1 ${result.numbers.days_1}, competing_1 ${result.numbers.competing_1}` : `days ${result.daysToSell}, competing ${result.competingUnits}, units ${result.units}`;
  console.error(`${why.length ? "CHANGED" : "ok"} ${label}: ${got}; cap ${cap}, cheapest ${input.ladder[0]?.price}, ` +
    `sold ${JSON.stringify(input.sold)}, ${plan}${why.length ? ` (${why.join("; ")})` : ""}`);
}

const blizzard = store.blizzardLadders(HOUSE);
const out = [];
const missing = [];
for (const t of TARGETS) {
  const keys = await keysFor(t.label, t.bonus);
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
    // Probably-sold auctions over the 30 UTC days up to the anchor's, as find_flips reads them.
    if (DEC10) input.sold = store.soldSince(HOUSE, [itemKey], Math.floor(anchorMs / DAY) - 29).get(itemKey) ?? { median: null, count: 0 };
    const label = keys.length > 1 ? `${t.label} [${itemKey}]` : t.label;
    out.push({ label, input, expect: t.expect, ...(t.snipe ? { snipe: true } : {}) });
    if (DEC10) logSituation(label, t, input);
  }
}
const catalog = JSON.parse(store.getMeta(SUFFIX_NAMES) ?? "{}");
store.close();

const fixture = DEC10 ? {
  house: HOUSE,
  anchorMs,
  capturedAt: new Date().toISOString(),
  notes:
    `Anchor ${new Date(anchorMs).toISOString()}: house ${HOUSE}'s newest observation (find_flips' anchor). Series cut at the ` +
    "anchor (14 days back); ladders, median7d/median30d/historyDays (30-day distinct days), sells and sold " +
    "(store.soldSince over the anchor's UTC day and the 29 before) as stored at capturedAt. suffixes is the suffix catalog " +
    "(meta suffix_names) at capturedAt." +
    (missing.length ? ` Not found on house ${HOUSE}: ${missing.join(", ")}.` : ""),
  suffixes: catalog,
  items: out,
} : {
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
