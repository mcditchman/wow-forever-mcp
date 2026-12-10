import type { Endpoint } from "./store.js";
import { summarizeLadders, variantKey, type LadderStep, type RawListing } from "./summarize.js";

/** 0 unknown, 1 SHORT, 2 MEDIUM, 3 LONG, 4 VERY_LONG. */
export type Bucket = 0 | 1 | 2 | 3 | 4;

export const BUCKET_NAME = ["UNKNOWN", "SHORT", "MEDIUM", "LONG", "VERY_LONG"] as const;
export const BUCKET_MIN_S = [0, 0, 1800, 7200, 43200];
export const BUCKET_MAX_S = [172800, 1800, 7200, 43200, 172800];
export const MAX_GAP_S = 172800;
export const LEFT_LABEL =
  "left the AH: an estimate. Cancels count in it, and listings bought within an hour of posting don't.";

export interface PrevAuction {
  id: number;
  key: string;
  qty: number;
  unitPrice: number;
  bucket: Bucket;
}

export interface PrevSnapshot {
  atS: number;
  auctions: PrevAuction[];
}

function bucketOf(timeLeft: string | undefined): Bucket {
  const i = timeLeft === undefined ? -1 : (BUCKET_NAME as readonly string[]).indexOf(timeLeft);
  return (i > 0 ? i : 0) as Bucket;
}

/** Same price rule as summarize(): unit_price, else buyout / quantity; bid-only auctions are left out. */
export function toPrevAuctions(auctions: RawListing[] | undefined): PrevAuction[] {
  const out: PrevAuction[] = [];
  for (const a of auctions ?? []) {
    const qty = a.quantity > 0 ? a.quantity : 1;
    const raw = a.unit_price ?? (a.buyout !== undefined ? a.buyout / qty : undefined);
    if (raw === undefined) continue;
    out.push({
      id: a.id,
      key: variantKey(a.item),
      qty,
      unitPrice: Math.round(raw),
      bucket: bucketOf(a.time_left),
    });
  }
  return out;
}

/** u32 header length, JSON header {v,n,keys}, then columns: f64 ids, u32 key idx, u32 qty, f64 prices, u8 buckets. */
export function encodePrev(a: PrevAuction[]): Uint8Array {
  const keyIdx = new Map<string, number>();
  const keys: string[] = [];
  for (const x of a) {
    if (!keyIdx.has(x.key)) {
      keyIdx.set(x.key, keys.length);
      keys.push(x.key);
    }
  }
  const header = Buffer.from(JSON.stringify({ v: 1, n: a.length, keys }), "utf8");
  const n = a.length;
  const out = new Uint8Array(4 + header.length + n * (8 + 4 + 4 + 8 + 1));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, header.length, true);
  out.set(header, 4);
  let o = 4 + header.length;
  for (let i = 0; i < n; i++) dv.setFloat64(o + i * 8, a[i].id, true);
  o += n * 8;
  for (let i = 0; i < n; i++) dv.setUint32(o + i * 4, keyIdx.get(a[i].key)!, true);
  o += n * 4;
  for (let i = 0; i < n; i++) dv.setUint32(o + i * 4, a[i].qty, true);
  o += n * 4;
  for (let i = 0; i < n; i++) dv.setFloat64(o + i * 8, a[i].unitPrice, true);
  o += n * 8;
  for (let i = 0; i < n; i++) out[o + i] = a[i].bucket;
  return out;
}

export function decodePrev(b: Uint8Array): PrevAuction[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const hl = dv.getUint32(0, true);
  const header = JSON.parse(Buffer.from(b.subarray(4, 4 + hl)).toString("utf8")) as {
    v: number;
    n: number;
    keys: string[];
  };
  if (header.v !== 1) throw new Error(`unknown left_prev version ${header.v}`);
  const n = header.n;
  const idO = 4 + hl;
  const kO = idO + n * 8;
  const qO = kO + n * 4;
  const pO = qO + n * 4;
  const bO = pO + n * 8;
  const out: PrevAuction[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: dv.getFloat64(idO + i * 8, true),
      key: header.keys[dv.getUint32(kO + i * 4, true)],
      qty: dv.getUint32(qO + i * 4, true),
      unitPrice: dv.getFloat64(pO + i * 8, true),
      bucket: b[bO + i] as Bucket,
    });
  }
  return out;
}

export interface LeftCounts {
  earlyQty: number;
  earlyListings: number;
  earlyCheapQty: number;
  lateQty: number;
  lateListings: number;
  partialQty: number;
  prevQty: number;
}

export interface Comparison {
  gapS: number;
  perKey: Map<string, LeftCounts>;
  check: Map<string, [consistent: number, inconsistent: number]>;
  /** Per key, per unit price: what early leavers (probably sold) were listed at. */
  sold?: Map<string, Map<number, { qty: number; auctions: number }>>;
}

function emptyCounts(): LeftCounts {
  return {
    earlyQty: 0,
    earlyListings: 0,
    earlyCheapQty: 0,
    lateQty: 0,
    lateListings: 0,
    partialQty: 0,
    prevQty: 0,
  };
}

export function compareSnapshots(
  prev: PrevSnapshot,
  atS: number,
  current: PrevAuction[],
  endpoint: Endpoint,
): Comparison | { skip: "no gap" | "long gap" } {
  const gapS = atS - prev.atS;
  if (gapS <= 0) return { skip: "no gap" };
  if (gapS > MAX_GAP_S) return { skip: "long gap" };

  // Previous median per key, the lower quantity-weighted median summarize() gives.
  const byKey = new Map<string, Map<number, number>>();
  for (const p of prev.auctions) {
    let m = byKey.get(p.key);
    if (!m) byKey.set(p.key, (m = new Map()));
    m.set(p.unitPrice, (m.get(p.unitPrice) ?? 0) + p.qty);
  }
  const entries = [...byKey].map(([itemKey, m]) => {
    const ladder: LadderStep[] = [...m]
      .sort((x, y) => x[0] - y[0])
      .map(([price, quantity]) => ({ price, quantity }));
    return { itemKey, itemId: 0, ladder, listings: 0 };
  });
  const median = new Map(summarizeLadders(entries).items.map((i) => [i.itemKey, i.median]));

  const now = new Map<number, PrevAuction>();
  for (const c of current) now.set(c.id, c);

  const perKey = new Map<string, LeftCounts>();
  const check = new Map<string, [number, number]>();
  const counts = (key: string): LeftCounts => {
    let c = perKey.get(key);
    if (!c) perKey.set(key, (c = emptyCounts()));
    return c;
  };
  const prevQty = new Map<string, number>();
  const sold = new Map<string, Map<number, { qty: number; auctions: number }>>();

  for (const p of prev.auctions) {
    prevQty.set(p.key, (prevQty.get(p.key) ?? 0) + p.qty);
    const cur = now.get(p.id);
    if (!cur) {
      const c = counts(p.key);
      if (BUCKET_MIN_S[p.bucket] > gapS) {
        c.earlyQty += p.qty;
        c.earlyListings++;
        if (p.unitPrice <= (median.get(p.key) ?? Infinity)) c.earlyCheapQty += p.qty;
        let prices = sold.get(p.key);
        if (!prices) sold.set(p.key, (prices = new Map()));
        const at = prices.get(p.unitPrice) ?? { qty: 0, auctions: 0 };
        at.qty += p.qty;
        at.auctions++;
        prices.set(p.unitPrice, at);
      } else {
        c.lateQty += p.qty;
        c.lateListings++;
      }
      continue;
    }
    if (endpoint === "commodities" && cur.qty < p.qty) counts(p.key).partialQty += p.qty - cur.qty;
    if (p.bucket > 0 && cur.bucket > 0) {
      const ok =
        BUCKET_MIN_S[p.bucket] - gapS <= BUCKET_MAX_S[cur.bucket] &&
        BUCKET_MIN_S[cur.bucket] <= BUCKET_MAX_S[p.bucket] - gapS;
      const name = `${BUCKET_NAME[p.bucket]}>${BUCKET_NAME[cur.bucket]}`;
      let t = check.get(name);
      if (!t) check.set(name, (t = [0, 0]));
      t[ok ? 0 : 1]++;
    }
  }

  for (const [key, c] of perKey) {
    if (c.earlyQty + c.earlyListings + c.lateQty + c.lateListings + c.partialQty === 0) {
      perKey.delete(key);
    } else {
      c.prevQty = prevQty.get(key) ?? 0;
    }
  }
  return { gapS, perKey, check, sold };
}

export interface LeftFigure {
  per_day: number;
  cheap_per_day: number;
  share: number | null;
  days: number;
}

export function leftFigure(
  c: Pick<LeftCounts, "earlyQty" | "earlyCheapQty" | "partialQty" | "earlyListings" | "lateListings">,
  coveredS: number,
  days: number,
): LeftFigure | undefined {
  if (coveredS === 0) return undefined;
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const gone = c.earlyListings + c.lateListings;
  return {
    per_day: r1(((c.earlyQty + c.partialQty) / coveredS) * 86400),
    cheap_per_day: r1((c.earlyCheapQty / coveredS) * 86400),
    share: gone === 0 ? null : Math.round((c.earlyListings / gone) * 100) / 100,
    days,
  };
}
