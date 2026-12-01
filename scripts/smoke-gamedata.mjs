// Smoke test for the zone / quest / item / NPC game-data tools.
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], cwd: "/" }));
const calls = [
  ["find_zone", { name: "barrens" }],
  ["find_zone", { name: "shadowfang" }],
  ["find_quest", { name: "ore sample" }],
  ["find_quest", { name: "", zone: "thousand needles", limit: 5 }],
  ["get_quest", { quest_id: 1153 }],
  ["get_npc", { npc_id: 3433, max_chars: 1500 }],
  ["get_zone", { zone: "17", max_chars: 1500 }],
  ["get_item", { item_id: 720 }],
  ["get_item", { item_id: 6741, include_sources: true, max_chars: 1200 }],
  ["search_spells", { name: "judgement", page_size: 5 }],
  ["get_recipe", { recipe_id: 1632 }],
  ["lookup_fan_db", { type: "object", id: 1731, max_chars: 800 }],
  ["find_npc", { trains: "Blacksmithing", zone: "Orgrimmar" }],
  ["find_enchants", { slot: "bracer", stat: "stamina" }],
  ["get_server_status", {}],
  ["find_quest", { name: "", zone: "Barrens", min_level: 15, max_level: 20, limit: 5 }],
];
let errors = 0;
for (const [name, args] of calls) {
  const t = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  if (r.isError) errors++;
  console.log(`\n### ${name} ${JSON.stringify(args)} ${r.isError ? "ERROR" : "ok"} ${text.length} chars ${Date.now() - t}ms\n${text.slice(0, 900)}`);
}
await client.close();
console.log(`\nerrors: ${errors}`);
