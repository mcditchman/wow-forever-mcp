// The save-file contract shared with the in-game addon (addon/WoWForeverMCP/Encode.lua):
// reads the SavedVariables Lua text WoW writes and decodes the compact scan string.

export type CommodityFlag = "c" | "i" | "?";
export interface GameStep { price: number; quantity: number; listings: number }
export interface GameItem { itemKey: string; itemId: number; kind: CommodityFlag; steps: GameStep[] }
export interface GameScanRecord {
  id: string; startedAt: number; endedAt: number; finished: boolean; auctions: number; unloaded: number;
  region: string; ruleset: string; character: string; playerFaction: string; ahFaction: "Alliance" | "Horde" | "Neutral";
  zone: string; subzone: string; mapID: number; interface: number; addon: string; data: string;
}

export interface GameCaptureRecord {
  id: string; startedAt: number; endedAt: number; coverage: "full" | "partial";
  fullAt?: number; fullSource?: "self" | "other"; fullBlank?: boolean; items: number;
  region: string; ruleset: string; character: string; playerFaction: string; ahFaction: "Alliance" | "Horde" | "Neutral";
  zone: string; subzone: string; mapID: number; interface: number; addon: string; data: string;
}
export interface CheapestRaw {
  rawKey: string; itemId: number; itemLevel: number; suffix: number; petSpecies: number;
  minPrice: number; totalQty: number; seenAt: number;
}

/** One of my posts, as the addon records it. */
export interface GamePostRecord {
  id: string; at: number; character: string; itemID: number; rawKey: string; link: string; name: string;
  qty: number; unitPrice: number; duration: number; deposit?: number; auctionID?: number;
  commodity: boolean; ahFaction: string; region: string; ruleset: string;
}
/** One auction-house mail (one per mail). */
export interface GameMailRecord {
  kind: "sold" | "bought" | "expired" | "cancelled"; character: string; item: string; count: number; money: number;
  sentAt: number; seenAt: number;
  itemID?: number; link?: string; other?: string; bid?: number; buyout?: number; deposit?: number; cut?: number;
  invoice?: boolean; faction?: string; region?: string; ruleset?: string;
}
export interface GameOwnedItem {
  id: number; itemID: number; rawKey: string; link?: string; qty: number;
  buyout?: number; bid?: number; timeLeftS?: number; status: number;
}
/** One character's open listings, replaced on each owned-auctions update. */
export interface GameOwnedRecord {
  character: string; at: number; ahFaction: string; region: string; ruleset: string; items: GameOwnedItem[];
}
/** One character's bags or bank, replaced on each read. `data` is `itemKey|count` rows joined by `;`. */
export interface GameInventoryRecord {
  character: string; location: string; at: number; faction: string; region: string; ruleset: string; data: string;
}
export interface InventoryItem { itemKey: string; itemId: number; count: number }
export interface GameCharacterRecord { name: string; surname: string; faction: string; at: number }
/** One gear version's suffix, keyed by its bonus ids as in a variant key ("12718", "12701.12742"). Unchecked: see suffixes.ts. */
export interface GameSuffixRecord { name?: unknown; item?: unknown; stats?: unknown }

export interface ParsedSavedVariables {
  version: number; scans: GameScanRecord[]; cheapest: GameCaptureRecord[];
  posts: GamePostRecord[]; mail: GameMailRecord[]; owned: GameOwnedRecord[]; characters: GameCharacterRecord[];
  inventory: GameInventoryRecord[];
  suffixes: Record<string, GameSuffixRecord>;
}

/** The file ends mid-value: WoW is probably still writing it. Try again later. */
export class IncompleteFileError extends Error {
  constructor(message = "SavedVariables file is incomplete") {
    super(message);
    this.name = "IncompleteFileError";
  }
}

type LuaValue = string | number | boolean | null | LuaTable;
interface LuaTable { [key: string]: LuaValue }

const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };

class Reader {
  private pos = 0;
  constructor(private readonly text: string) {}

  /** Top level: `NAME = value` assignments. */
  globals(): Record<string, LuaValue> {
    const out: Record<string, LuaValue> = {};
    for (;;) {
      this.skip();
      if (this.pos >= this.text.length) return out;
      const name = this.identifier();
      this.skip();
      this.expect("=");
      out[name] = this.value();
    }
  }

  private skip(): void {
    const t = this.text;
    for (;;) {
      while (this.pos < t.length && /\s/.test(t[this.pos])) this.pos++;
      if (t.startsWith("--", this.pos)) {
        while (this.pos < t.length && t[this.pos] !== "\n") this.pos++;
      } else return;
    }
  }

  private fail(what: string): never {
    if (this.pos >= this.text.length) throw new IncompleteFileError();
    throw new Error(`SavedVariables parse error at offset ${this.pos}: ${what}`);
  }

  private expect(ch: string): void {
    if (this.text[this.pos] !== ch) this.fail(`expected "${ch}"`);
    this.pos++;
  }

  private identifier(): string {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.pos, this.pos + 128));
    if (!m) return this.fail("expected a name");
    this.pos += m[0].length;
    return m[0];
  }

  private value(): LuaValue {
    this.skip();
    const c = this.text[this.pos];
    if (c === undefined) return this.fail("expected a value");
    if (c === "{") return this.table();
    if (c === '"' || c === "'") return this.string();
    if (c === "-" || (c >= "0" && c <= "9")) return this.number();
    const word = this.identifier();
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "nil") return null;
    return this.fail(`unexpected "${word}"`);
  }

  private number(): number {
    const m = /^-?(?:0[xX][0-9a-fA-F]+|\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)/.exec(this.text.slice(this.pos, this.pos + 64));
    if (!m) return this.fail("bad number");
    // A number touching the end of the file may have lost its last digits.
    if (this.pos + m[0].length >= this.text.length) {
      this.pos = this.text.length;
      return this.fail("number at end of file");
    }
    this.pos += m[0].length;
    return Number(m[0]);
  }

  private string(): string {
    const t = this.text;
    const quote = t[this.pos++];
    let out = "";
    for (;;) {
      if (this.pos >= t.length) return this.fail("unterminated string");
      const c = t[this.pos++];
      if (c === quote) return out;
      if (c !== "\\") { out += c; continue; }
      if (this.pos >= t.length) return this.fail("unterminated string");
      const e = t[this.pos++];
      if (e >= "0" && e <= "9") {
        let digits = e;
        while (digits.length < 3 && t[this.pos] >= "0" && t[this.pos] <= "9") digits += t[this.pos++];
        if (this.pos >= t.length) return this.fail("unterminated string");
        out += String.fromCharCode(Number(digits));
      } else out += SIMPLE_ESCAPES[e] ?? e; // \" \\ \' and an escaped newline
    }
  }

  private table(): LuaTable {
    this.expect("{");
    const out: LuaTable = {};
    let next = 1;
    for (;;) {
      this.skip();
      if (this.pos >= this.text.length) return this.fail("unterminated table");
      if (this.text[this.pos] === "}") { this.pos++; return out; }
      if (this.text[this.pos] === "[") {
        this.pos++;
        const k = this.value();
        this.skip();
        this.expect("]");
        this.skip();
        this.expect("=");
        out[String(k)] = this.value();
      } else {
        out[String(next++)] = this.value();
      }
      this.skip();
      const sep = this.text[this.pos];
      if (sep === "," || sep === ";") this.pos++;
      else if (sep !== "}") this.fail("expected , or }");
    }
  }
}

function arrayOf(table: LuaValue | undefined): LuaValue[] {
  if (table === null || typeof table !== "object") return [];
  const out: LuaValue[] = [];
  for (let i = 1; String(i) in table; i++) out.push(table[String(i)]);
  return out;
}

function tables(v: LuaValue | undefined): LuaTable[] {
  return arrayOf(v).filter((s): s is LuaTable => s !== null && typeof s === "object");
}

export function parseSavedVariables(text: string): ParsedSavedVariables {
  const db = new Reader(text).globals()["WOWFOREVERMCP_DB"];
  if (db === undefined && !text.trim()) throw new IncompleteFileError("SavedVariables file is empty");
  if (db === null || typeof db !== "object") throw new Error("WOWFOREVERMCP_DB not found in SavedVariables file");
  const version = typeof db["version"] === "number" ? db["version"] : 0;
  const scans = tables(db["scans"]) as unknown as GameScanRecord[];
  const cheapest = tables(db["cheapest"]) as unknown as GameCaptureRecord[];
  const posts = tables(db["posts"]) as unknown as GamePostRecord[];
  const mail = tables(db["mail"]) as unknown as GameMailRecord[];
  const owned = tables(db["owned"]).map((o) => ({ ...o, items: tables(o["items"]) })) as unknown as GameOwnedRecord[];
  const characters = tables(db["characters"]) as unknown as GameCharacterRecord[];
  const inventory = tables(db["inventory"]) as unknown as GameInventoryRecord[];
  const sx = db["suffixes"];
  const suffixes: Record<string, GameSuffixRecord> = {};
  if (sx !== null && typeof sx === "object") {
    for (const [k, v] of Object.entries(sx)) if (v !== null && typeof v === "object") suffixes[k] = v;
  }
  return { version, scans, cheapest, posts, mail, owned, characters, inventory, suffixes };
}

export function decodeScanData(data: string): GameItem[] {
  if (!data) return [];
  return data.split(";").map((entry) => {
    const [itemKey, kind, steps] = entry.split("|");
    return {
      itemKey,
      itemId: parseInt(itemKey, 10),
      kind: kind as CommodityFlag,
      steps: steps.split(",").map((s) => {
        const [price, quantity, listings] = s.split(":").map(Number);
        return { price, quantity, listings };
      }),
    };
  });
}

/** Decodes a capture's `rawKey|minPrice|totalQty|seenOffsetS` rows; seenAt is epoch seconds. */
export function decodeCaptureData(data: string, startedAt: number): CheapestRaw[] {
  if (!data) return [];
  return data.split(";").map((entry) => {
    const [rawKey, price, qty, offset] = entry.split("|");
    const [itemId, itemLevel, suffix, petSpecies] = rawKey.split(":").map(Number);
    return { rawKey, itemId, itemLevel, suffix, petSpecies, minPrice: Number(price), totalQty: Number(qty), seenAt: startedAt + Number(offset) };
  });
}

/** Decodes a snapshot's `itemKey|count` rows; drops rows with a non-numeric id or a count below 1. */
export function decodeInventoryData(data: string): InventoryItem[] {
  if (!data) return [];
  const out: InventoryItem[] = [];
  for (const entry of data.split(";")) {
    const [itemKey, c] = entry.split("|");
    const itemId = parseInt(itemKey, 10);
    const count = Number(c);
    if (!Number.isFinite(itemId) || !Number.isFinite(count) || count < 1) continue;
    out.push({ itemKey, itemId, count });
  }
  return out;
}
