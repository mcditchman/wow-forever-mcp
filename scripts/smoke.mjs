// End-to-end smoke test: spawns the built server over stdio and calls every tool.
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], cwd: "/" }));
const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));

const calls = [
  ["get_character_overview", {}],
  ["get_character_equipment", {}],
  ["get_character_talents", {}],
  ["get_character_stats", {}],
  ["get_character_professions", {}],
  ["get_character_reputations", { filter: "under" }],
  ["get_character_quests", { completed_filter: "the" }],
  ["get_character_achievements", { recent: 3 }],
  ["get_character_encounters", {}],
  ["get_character_media", {}],
  ["get_character_collections", { type: "mounts" }],
  ["get_guild", { slug: "Stay Classy", min_level: 30 }],
  ["get_item", { item_id: 3732 }],
  ["search_items", { name: "Lodestone", page_size: 3 }],
  ["get_rulesets", {}],
  ["get_auction_houses", {}],
  ["get_item_prices", { items: ["Copper Bar"] }],
  ["find_auction_deals", { min_days: 0 }],
  ["find_crafting_profit", { profession: "Blacksmithing" }],
  ["blizzard_api_get", { path: "/data/wow/quest/1153", namespace: "static" }],
  ["get_character_overview", { name: "nobody", surname: "zzzz" }],
];
let failures = 0;
for (const [name, args] of calls) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  if (r.isError) failures++;
  console.log(`\n### ${name} ${JSON.stringify(args)} ${r.isError ? "ERROR" : "ok"} (${text.length} chars)\n${text.slice(0, 700)}`);
}
await client.close();
console.log(`\nerrors: ${failures} (1 expected: the nonexistent character)`);
