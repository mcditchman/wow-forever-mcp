import { LEFT_LABEL, type LeftFigure } from "./leftAh.js";
import type { MailRow, PostRow } from "./salesStore.js";

const DAY = 86_400_000;

export const FLIP_DAYS = 14;
export const YOURS_MIN_LISTINGS = 3;
export const YOURS_DAYS = 30;

export interface Outcome {
  kind: "sold" | "expired" | "cancelled";
  account: string;
  character: string;
  itemName: string;
  itemId: number | null;
  count: number;
  sentMs: number;
  money: number;
  buyout: number | null;
  cut: number | null;
  deposit: number | null;
  invoice: boolean;
  house: number;
  post?: { postId: string; atMs: number; deposit: number | null; quantity: number };
  timeToSellMs?: number;
  lostDeposit?: number | null;
}

export interface Purchase {
  account: string;
  character: string;
  itemName: string;
  itemId: number | null;
  count: number;
  sentMs: number;
  paid: number | null;
  house: number;
}

/** Each row is one mail: one outcome (sold, expired, cancelled) or one purchase (bought). */
export function expandMail(rows: MailRow[]): { outcomes: Outcome[]; purchases: Purchase[] } {
  const outcomes: Outcome[] = [];
  const purchases: Purchase[] = [];
  for (const r of rows) {
    if (r.kind === "bought") {
      purchases.push({
        account: r.account,
        character: r.character,
        itemName: r.itemName,
        itemId: r.itemId,
        count: r.count,
        sentMs: r.sentMs,
        paid: r.buyout ?? r.bid,
        house: r.house,
      });
    } else {
      outcomes.push({
        kind: r.kind,
        account: r.account,
        character: r.character,
        itemName: r.itemName,
        itemId: r.itemId,
        count: r.count,
        sentMs: r.sentMs,
        money: r.money,
        buyout: r.buyout,
        cut: r.cut,
        deposit: r.deposit,
        invoice: r.invoice,
        house: r.house,
      });
    }
  }
  return { outcomes, purchases };
}

/**
 * Per account + character + lowercased item name, in time order, each outcome takes the oldest post
 * made before it with enough remaining quantity. The result keeps the input order.
 */
export function matchPosts(outcomes: Outcome[], posts: PostRow[]): Outcome[] {
  const groupKey = (a: string, c: string, n: string) => `${a}\u0000${c}\u0000${n.toLowerCase()}`;
  const byGroup = new Map<string, { post: PostRow; left: number }[]>();
  for (const p of posts) {
    const k = groupKey(p.account, p.character, p.itemName);
    let g = byGroup.get(k);
    if (!g) byGroup.set(k, (g = []));
    g.push({ post: p, left: p.quantity });
  }
  for (const g of byGroup.values()) g.sort((a, b) => a.post.atMs - b.post.atMs);

  const result: Outcome[] = outcomes.slice();
  const order = outcomes.map((_, i) => i).sort((a, b) => outcomes[a].sentMs - outcomes[b].sentMs || a - b);
  for (const i of order) {
    const o = outcomes[i];
    const g = byGroup.get(groupKey(o.account, o.character, o.itemName));
    const hit = g?.find((x) => x.post.atMs < o.sentMs && x.left >= o.count);
    if (!hit) continue;
    hit.left -= o.count;
    const p = hit.post;
    const m: Outcome = {
      ...o,
      house: p.house,
      itemId: p.itemId,
      post: { postId: p.postId, atMs: p.atMs, deposit: p.deposit, quantity: p.quantity },
    };
    if (o.kind === "sold") m.timeToSellMs = o.sentMs - p.atMs;
    else m.lostDeposit = p.deposit === null || p.quantity <= 0 ? null : (p.deposit * o.count) / p.quantity;
    result[i] = m;
  }
  return result;
}

/** `cost` is per unit of the finished item, at that day's median. */
export interface CraftCost {
  cost: number | null;
  missing: string[];
  vendorEstimated: string[];
  recipe: string;
}

export interface CostedSale extends Outcome {
  method: "paid" | "mats" | "none";
  cost: number | null;
  costPartial?: string[];
  vendorEstimated?: string[];
  recipe?: string;
  proceeds: number;
}

function proceedsOf(o: Outcome): number {
  return o.invoice && o.buyout !== null && o.cut !== null ? o.buyout - o.cut : o.money;
}

function sameItem(
  a: { itemId: number | null; itemName: string },
  b: { itemId: number | null; itemName: string },
): boolean {
  if (a.itemId !== null && b.itemId !== null) return a.itemId === b.itemId;
  return a.itemName.toLowerCase() === b.itemName.toLowerCase();
}

/**
 * `craft` returns the cost of ONE unit of the product (one craft's reagent cost divided by the units the
 * recipe makes), for one house.
 * A sale without an invoice is never costed: its money includes the returned deposit and its count may be 1
 * for a whole stack. It gets method "none" and consumes no purchases.
 * Sales are costed in time order, so purchases are consumed oldest first across sales. A flip needs the
 * purchases to cover the whole count; otherwise nothing is consumed. The result is in time order.
 */
export function costSales(
  sold: Outcome[],
  purchases: Purchase[],
  craft: (itemId: number, dayMs: number) => CraftCost | undefined,
): CostedSale[] {
  const pool = purchases
    .filter((p) => p.paid !== null && p.count > 0)
    .map((p) => ({ p, left: p.count }))
    .sort((a, b) => a.p.sentMs - b.p.sentMs);
  const order = sold.map((_, i) => i).sort((a, b) => sold[a].sentMs - sold[b].sentMs || a - b);
  const out: CostedSale[] = [];
  for (const i of order) {
    const s = sold[i];
    const proceeds = proceedsOf(s);
    if (!s.invoice) {
      out.push({ ...s, method: "none", cost: null, proceeds });
      continue;
    }
    const cand = pool.filter(
      (x) => x.left > 0 && x.p.sentMs >= s.sentMs - FLIP_DAYS * DAY && x.p.sentMs <= s.sentMs && sameItem(x.p, s),
    );
    if (s.count > 0 && cand.reduce((n, x) => n + x.left, 0) >= s.count) {
      let need = s.count;
      let cost = 0;
      for (const x of cand) {
        if (need === 0) break;
        const take = Math.min(need, x.left);
        x.left -= take;
        need -= take;
        cost += (take * (x.p.paid as number)) / x.p.count;
      }
      out.push({ ...s, method: "paid", cost: Math.round(cost), proceeds });
      continue;
    }
    const c = s.itemId === null ? undefined : craft(s.itemId, Math.floor(s.sentMs / DAY) * DAY);
    const vend = c && c.vendorEstimated.length > 0 ? { vendorEstimated: [...c.vendorEstimated] } : {};
    if (c && c.missing.length > 0) {
      out.push({ ...s, method: "mats", cost: null, costPartial: [...c.missing], ...vend, recipe: c.recipe, proceeds });
    } else if (c && c.cost !== null) {
      out.push({ ...s, method: "mats", cost: Math.round(c.cost * s.count), ...vend, recipe: c.recipe, proceeds });
    } else {
      out.push({ ...s, method: "none", cost: null, proceeds });
    }
  }
  return out;
}

export interface LedgerTotals {
  sold: number;
  sales: number;
  gross: number;
  ah_cut: number;
  net_received: number;
  sales_without_invoice: number;
  spent: number;
  purchases_without_price: number;
  deposits_lost: number;
  deposits_lost_unknown: number;
  cost_known_sales: number;
  estimated_cost: number;
  estimated_profit: number;
  no_cost_sales: number;
  no_cost_proceeds: number;
  listings: number;
  share_sold: number | null;
  median_time_to_sell_ms: number | null;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function totalsOf(costed: CostedSale[], other: Outcome[], purchases: Purchase[]): LedgerTotals {
  const t: LedgerTotals = {
    sold: 0, sales: costed.length, gross: 0, ah_cut: 0, net_received: 0, sales_without_invoice: 0,
    spent: 0, purchases_without_price: 0, deposits_lost: 0, deposits_lost_unknown: 0,
    cost_known_sales: 0, estimated_cost: 0, estimated_profit: 0, no_cost_sales: 0, no_cost_proceeds: 0,
    listings: 0, share_sold: null, median_time_to_sell_ms: null,
  };
  let margin = 0;
  const times: number[] = [];
  for (const s of costed) {
    t.sold += s.count;
    t.net_received += s.proceeds;
    if (s.invoice && s.buyout !== null && s.cut !== null) {
      t.gross += s.buyout;
      t.ah_cut += s.cut;
    } else {
      t.sales_without_invoice++;
    }
    if (s.cost !== null) {
      t.cost_known_sales++;
      t.estimated_cost += s.cost;
      margin += s.proceeds - s.cost;
    } else {
      t.no_cost_sales++;
      t.no_cost_proceeds += s.proceeds;
    }
    if (s.timeToSellMs !== undefined) times.push(s.timeToSellMs);
  }
  let expiredOrCancelled = 0;
  for (const o of other) {
    if (o.kind === "sold") continue;
    expiredOrCancelled++;
    if (o.lostDeposit === undefined || o.lostDeposit === null) {
      if (o.post !== undefined || o.deposit === null) t.deposits_lost_unknown++;
      else t.deposits_lost += o.deposit;
    } else {
      t.deposits_lost += o.lostDeposit;
    }
  }
  t.deposits_lost = Math.round(t.deposits_lost);
  for (const p of purchases) {
    if (p.paid === null) t.purchases_without_price++;
    else t.spent += p.paid;
  }
  t.estimated_profit = Math.round(margin - t.deposits_lost);
  t.listings = costed.length + expiredOrCancelled;
  t.share_sold = t.listings === 0 ? null : t.sales / t.listings;
  t.median_time_to_sell_ms = median(times);
  return t;
}

export type GroupBy = "item" | "day" | "character";

export function ledger(
  costed: CostedSale[],
  other: Outcome[],
  purchases: Purchase[],
  groupBy: GroupBy,
): { totals: LedgerTotals; groups: { key: string; totals: LedgerTotals; methods: Record<"paid" | "mats" | "none", number> }[] } {
  const keyOf = (x: { itemName: string; sentMs: number; character: string }): string =>
    groupBy === "item" ? x.itemName : groupBy === "day" ? new Date(x.sentMs).toISOString().slice(0, 10) : x.character;
  const buckets = new Map<string, { c: CostedSale[]; o: Outcome[]; p: Purchase[] }>();
  const bucket = (k: string) => {
    let b = buckets.get(k);
    if (!b) buckets.set(k, (b = { c: [], o: [], p: [] }));
    return b;
  };
  for (const s of costed) bucket(keyOf(s)).c.push(s);
  for (const o of other) bucket(keyOf(o)).o.push(o);
  for (const p of purchases) bucket(keyOf(p)).p.push(p);
  const groups = [...buckets.keys()]
    .sort()
    .map((key) => {
      const b = buckets.get(key)!;
      const methods = { paid: 0, mats: 0, none: 0 };
      for (const s of b.c) methods[s.method]++;
      return { key, totals: totalsOf(b.c, b.o, b.p), methods };
    });
  return { totals: totalsOf(costed, other, purchases), groups };
}

export interface Sells {
  source: "yours" | "market";
  per_day: number;
  share: number | null;
  days: number;
  note: string;
}

/** An outcome yoursSells reads on `house`: sent in the last YOURS_DAYS days, up to now. */
const inYoursWindow = (o: Outcome, house: number, nowMs: number) =>
  o.house === house && o.sentMs >= nowMs - YOURS_DAYS * DAY && o.sentMs <= nowMs;

/**
 * Whether yoursSells on `house` can match an outcome by item name (one recorded without an item id). When not, the
 * name it is given never matters, so callers can skip looking names up.
 */
export function yoursMatchesByName(outcomes: Outcome[], house: number, nowMs: number): boolean {
  return outcomes.some((o) => o.itemId === null && inYoursWindow(o, house, nowMs));
}

/** Sell speed from the user's own record, or undefined when fewer than 3 listings of the item on that house. */
export function yoursSells(
  outcomes: Outcome[],
  match: { itemId: number; itemName: string },
  house: number,
  nowMs: number,
  firstRecordMs: number,
): Sells | undefined {
  const name = match.itemName.toLowerCase();
  const rows = outcomes.filter(
    (o) => inYoursWindow(o, house, nowMs) && (o.itemId !== null ? o.itemId === match.itemId : o.itemName.toLowerCase() === name),
  );
  if (rows.length < YOURS_MIN_LISTINGS) return undefined;
  const days = Math.min(YOURS_DAYS, Math.max(1, Math.ceil((nowMs - firstRecordMs) / DAY)));
  const sold = rows.filter((o) => o.kind === "sold");
  const units = sold.reduce((n, o) => n + o.count, 0);
  return {
    source: "yours",
    per_day: Math.round((units / days) * 10) / 10,
    share: Math.round((sold.length / rows.length) * 100) / 100,
    days,
    note: `your own AH record, last ${days} days`,
  };
}

export function marketSells(f: LeftFigure): Sells {
  return { source: "market", per_day: f.per_day, share: f.share, days: f.days, note: LEFT_LABEL };
}
