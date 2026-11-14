// Probe the WoW Forever API with client-credentials auth.
// Usage: node --env-file=.env scripts/probe.mjs [name] [surname]
const { BLIZZARD_CLIENT_ID: id, BLIZZARD_CLIENT_SECRET: secret } = process.env;
const region = (process.env.BLIZZARD_REGION || "us").toLowerCase();
const name = (process.argv[2] || process.env.WOW_CHARACTER_NAME || "").toLowerCase();
const surname = (process.argv[3] || process.env.WOW_CHARACTER_SURNAME || "").toLowerCase();
if (!id || !secret) { console.error("Set BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET in .env"); process.exit(1); }

const tokRes = await fetch("https://oauth.battle.net/token", {
  method: "POST",
  headers: { Authorization: "Basic " + Buffer.from(`${id}:${secret}`).toString("base64"),
             "Content-Type": "application/x-www-form-urlencoded" },
  body: "grant_type=client_credentials",
});
console.log("token:", tokRes.status);
if (!tokRes.ok) { console.error(await tokRes.text()); process.exit(1); }
const { access_token } = await tokRes.json();

const host = `https://${region}.api.blizzard.com`;
async function get(path, ns) {
  const url = `${host}${path}${path.includes("?") ? "&" : "?"}namespace=${ns}-forever-${region}&locale=en_US`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${access_token}` } });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}
const show = (label, { status, body }, keys = 8) =>
  console.log(`\n== ${label}: ${status}`, status === 200 ? JSON.stringify(body, null, 1).slice(0, 1500) : JSON.stringify(body).slice(0, 300));

show("ruleset index", await get("/data/wow/ruleset/index", "dynamic"));
show("realm index", await get("/data/wow/realm/index", "dynamic"));
show("playable-class index", await get("/data/wow/playable-class/index", "static"));
show("journal-instance index", await get("/data/wow/journal-instance/index", "static"));
if (name && surname) {
  const base = `/profile/wow/character/${encodeURIComponent(name)}-${encodeURIComponent(surname)}`;
  show("character profile", await get(base, "profile"));
  for (const sub of ["equipment", "specializations", "statistics", "professions", "reputations",
                     "quests/completed", "encounters/raids", "encounters/dungeons", "character-media",
                     "achievements/statistics", "titles", "pvp-summary", "mythic-keystone-profile"]) {
    const r = await get(`${base}/${sub}`, "profile");
    console.log(`\n== ${sub}: ${r.status}`, JSON.stringify(r.body).slice(0, 400));
  }
}
