import { join, resolve } from "node:path";

export interface AuctionConfig {
  dbPath: string;
  houses: "auto" | "all" | number[];
  hourlyDays: number;
  dailyDays: number;
  pollMinutes: number;
  collect: boolean;
  /** The World of Warcraft folder (the one holding `_forever_`); "" when there is no default. */
  wowDir: string;
}

const DEFAULT_WOW_DIR: Partial<Record<NodeJS.Platform, string>> = {
  win32: "C:\\Program Files (x86)\\World of Warcraft",
  darwin: "/Applications/World of Warcraft",
};

/** Auction house cut taken from the sale price. */
export const AH_CUT = 0.05;

/** A day's worth of minutes; a longer poll interval is almost certainly a typo. */
export const MAX_POLL_MINUTES = 1440;

function intVar(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[name]?.trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `from ${min} to ${max}`;
    throw new Error(`${name} must be an integer ${range}, got "${raw}"`);
  }
  return n;
}

function parseHouses(raw: string | undefined): AuctionConfig["houses"] {
  const v = raw?.trim().toLowerCase();
  if (!v || v === "auto") return "auto";
  if (v === "all") return "all";
  const parts = v.split(",").map((s) => s.trim());
  if (!parts.every((p) => /^\d+$/.test(p) && Number.isSafeInteger(Number(p)))) {
    throw new Error(`AH_HOUSES must be "auto", "all", or a comma-separated list of ids, got "${raw}"`);
  }
  return parts.map(Number);
}

function parseCollect(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v || v === "on") return true;
  if (v === "off") return false;
  throw new Error(`AH_COLLECT must be "on" or "off", got "${raw}"`);
}

export function loadAuctionConfig(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
  platform: NodeJS.Platform = process.platform,
): AuctionConfig {
  const dbPath = env.AH_DB_PATH?.trim();
  return {
    // Relative to the project folder, not to whatever cwd the MCP host starts us in.
    dbPath: dbPath ? resolve(projectRoot, dbPath) : join(projectRoot, ".cache", "auction.db"),
    houses: parseHouses(env.AH_HOUSES),
    hourlyDays: intVar(env, "AH_HOURLY_DAYS", 14, 0),
    dailyDays: intVar(env, "AH_DAILY_DAYS", 0, 0),
    pollMinutes: intVar(env, "AH_POLL_MINUTES", 15, 1, MAX_POLL_MINUTES),
    collect: parseCollect(env.AH_COLLECT),
    wowDir: env.WOW_DIR?.trim() || (DEFAULT_WOW_DIR[platform] ?? ""),
  };
}

type Character = { name: string; surname: string };

/**
 * WOW_CHARACTERS: "Name Surname, Name Surname". The default character comes first; duplicates
 * (ignoring case) are dropped. Any entry that is not exactly two words throws.
 */
export function parseCharacters(raw: string | undefined, defaultCharacter?: Character): Character[] {
  const out: Character[] = defaultCharacter ? [defaultCharacter] : [];
  const seen = new Set(out.map((c) => `${c.name} ${c.surname}`.toLowerCase()));
  if (raw?.trim()) {
    for (const entry of raw.split(",")) {
      const words = entry.trim().split(/\s+/).filter(Boolean);
      if (words.length !== 2) throw new Error(`WOW_CHARACTERS must be "Name Surname, Name Surname", got "${raw}"`);
      const key = words.join(" ").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name: words[0], surname: words[1] });
    }
  }
  return out;
}

/** A character's surname: one already seen for this account and name wins; else the one configured match. */
export function surnameFor(
  account: string,
  name: string,
  configured: Character[],
  seen: { account: string; name: string; surname: string }[],
): string | undefined {
  const n = name.toLowerCase();
  const hit = seen.find((s) => s.account === account && s.name.toLowerCase() === n);
  if (hit) return hit.surname;
  const matches = configured.filter((c) => c.name.toLowerCase() === n);
  return matches.length === 1 ? matches[0].surname : undefined;
}
