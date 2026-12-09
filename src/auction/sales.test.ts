import { test } from "node:test";
import assert from "node:assert/strict";
import type { MailRow, PostRow } from "./salesStore.js";
import { LEFT_LABEL } from "./leftAh.js";
import {
  costSales,
  expandMail,
  ledger,
  marketSells,
  matchPosts,
  yoursMatchesByName,
  yoursSells,
  type CraftCost,
  type Outcome,
  type Purchase,
} from "./sales.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 20, 12);

function mail(p: Partial<MailRow>): MailRow {
  return {
    account: "acc", character: "Alpha", kind: "sold", itemName: "Copper Ore", count: 1, money: 0,
    sentMs: T0, house: 1, itemId: null, link: null, other: null, bid: null, buyout: null,
    deposit: null, cut: null, invoice: false, firstSeenMs: T0, ...p,
  };
}
function post(p: Partial<PostRow>): PostRow {
  return {
    postId: "p", account: "acc", character: "Alpha", house: 2, atMs: T0 - DAY, itemId: 2770,
    itemKey: "2770", itemName: "Copper Ore", link: "l", quantity: 20, unitPrice: 10, duration: 3,
    deposit: 100, auctionId: null, commodity: true, ...p,
  };
}
function sold(p: Partial<Outcome> = {}): Outcome {
  return {
    kind: "sold", account: "acc", character: "Alpha", itemName: "Copper Ore", itemId: 2770, count: 5,
    sentMs: T0, money: 475, buyout: 500, cut: 25, deposit: null, invoice: true, house: 1, ...p,
  };
}
function buy(p: Partial<Purchase> = {}): Purchase {
  return { account: "acc", character: "Alpha", itemName: "Copper Ore", itemId: 2770, count: 5, sentMs: T0 - 3 * DAY, paid: 500, house: 1, ...p };
}
const noCraft = () => undefined;

test("expandMail: one outcome or purchase per row, paid = buyout ?? bid", () => {
  const r = expandMail([
    mail({ kind: "sold", count: 5, money: 475, buyout: 500, cut: 25, invoice: true }),
    mail({ kind: "expired", deposit: 40 }),
    mail({ kind: "bought", count: 3, bid: 80, buyout: 90 }),
    mail({ kind: "bought", count: 1, bid: 70 }),
    mail({ kind: "bought", count: 1 }),
  ]);
  assert.equal(r.outcomes.length, 2);
  assert.equal(r.outcomes[0].kind, "sold");
  assert.equal(r.outcomes[0].cut, 25);
  assert.deepEqual(r.purchases.map((p) => p.paid), [90, 70, null]);
});

test("matching: two characters each match their own post", () => {
  const posts = [
    post({ postId: "a", character: "Alpha", atMs: T0 - 2 * DAY }),
    post({ postId: "b", character: "Beta", atMs: T0 - 1 * DAY }),
  ];
  const out = matchPosts(
    [sold({ character: "Beta", count: 20 }), sold({ character: "Alpha", count: 20 })],
    posts,
  );
  assert.equal(out[0].post?.postId, "b");
  assert.equal(out[1].post?.postId, "a");
  assert.equal(out[0].timeToSellMs, DAY);
  assert.equal(out[1].timeToSellMs, 2 * DAY);
});

test("matching: a commodity post of 20 sold as 5 + 15, oldest post first", () => {
  const posts = [
    post({ postId: "new", atMs: T0 - DAY, quantity: 20 }),
    post({ postId: "old", atMs: T0 - 2 * DAY, quantity: 20 }),
  ];
  const out = matchPosts(
    [sold({ count: 5, sentMs: T0 }), sold({ count: 15, sentMs: T0 + 1000 }), sold({ count: 1, sentMs: T0 + 2000 })],
    posts,
  );
  assert.deepEqual(out.map((o) => o.post?.postId), ["old", "old", "new"]);
  assert.equal(out[0].house, 2);
  assert.equal(out[0].itemId, 2770);
});

test("matching: an expiry gets the post's deposit share", () => {
  const out = matchPosts([sold({ kind: "expired", count: 5, money: 0, buyout: null, cut: null, invoice: false })], [post({ deposit: 100, quantity: 20 })]);
  assert.equal(out[0].lostDeposit, 25);
  assert.equal(out[0].timeToSellMs, undefined);
  const unk = matchPosts([sold({ kind: "cancelled", count: 5 })], [post({ deposit: null })]);
  assert.equal(unk[0].lostDeposit, null);
});

test("matching: a sale with no post keeps post, timeToSellMs undefined and itemId null", () => {
  const out = matchPosts([sold({ itemId: null })], []);
  assert.equal(out[0].post, undefined);
  assert.equal(out[0].timeToSellMs, undefined);
  assert.equal(out[0].itemId, null);
  assert.equal(out[0].house, 1);
});

test("cost: a purchase 3 days before at 100 each makes a 5-unit sale paid 500", () => {
  const c = costSales([sold()], [buy()], noCraft);
  assert.equal(c[0].method, "paid");
  assert.equal(c[0].cost, 500);
  assert.equal(c[0].proceeds, 475);
});

test("cost: a purchase 15 days before is not a flip", () => {
  const c = costSales([sold()], [buy({ sentMs: T0 - 15 * DAY })], noCraft);
  assert.equal(c[0].method, "none");
  assert.equal(c[0].cost, null);
});

test("cost: 3 bought for a 5-unit sale is not a flip and nothing is consumed", () => {
  const p = buy({ count: 3, paid: 300 });
  const c = costSales([sold({ count: 5 }), sold({ count: 3, sentMs: T0 + 1000 })], [p], noCraft);
  assert.equal(c[0].method, "none");
  assert.equal(c[1].method, "paid");
  assert.equal(c[1].cost, 300);
});

test("cost: purchases are consumed oldest first across sales in time order", () => {
  const ps = [buy({ count: 5, paid: 500, sentMs: T0 - 3 * DAY }), buy({ count: 5, paid: 1000, sentMs: T0 - 2 * DAY })];
  const c = costSales([sold({ count: 7, sentMs: T0 + 1000 }), sold({ count: 3, sentMs: T0 })], ps, noCraft);
  assert.deepEqual(c.map((x) => x.sentMs), [T0, T0 + 1000]);
  assert.equal(c[0].cost, 300);
  assert.equal(c[1].cost, 200 + 1000);
});

test("cost: a craft with a missing reagent is mats with null cost and costPartial", () => {
  const craft = (): CraftCost => ({ cost: 50, missing: ["Fel Iron Ore"], vendorEstimated: [], recipe: "Smelt" });
  const c = costSales([sold()], [], craft);
  assert.equal(c[0].method, "mats");
  assert.equal(c[0].cost, null);
  assert.deepEqual(c[0].costPartial, ["Fel Iron Ore"]);
  assert.equal(c[0].recipe, "Smelt");
});

test("cost: a complete craft costs per unit times count, at the day's median", () => {
  let asked = 0;
  const craft = (_id: number, day: number): CraftCost => {
    asked = day;
    return { cost: 30, missing: [], vendorEstimated: [], recipe: "R" };
  };
  const c = costSales([sold()], [], craft);
  assert.equal(c[0].method, "mats");
  assert.equal(c[0].cost, 150);
  assert.equal(asked, Date.UTC(2026, 0, 20));
});

test("cost: neither is none", () => {
  const c = costSales([sold({ itemId: null })], [], noCraft);
  assert.equal(c[0].method, "none");
  assert.equal(c[0].cost, null);
});

test("cost: proceeds without an invoice are the money", () => {
  const c = costSales([sold({ invoice: false, buyout: null, cut: null, money: 480 })], [], noCraft);
  assert.equal(c[0].proceeds, 480);
});

test("cost: an invoice-less sale is none, consumes nothing and stays out of profit", () => {
  const noInv = sold({ invoice: false, buyout: null, cut: null, money: 480, count: 1, sentMs: T0 });
  const c = costSales([noInv, sold({ sentMs: T0 + 1000 })], [buy()], noCraft);
  assert.equal(c[0].method, "none");
  assert.equal(c[0].cost, null);
  assert.equal(c[1].method, "paid");
  assert.equal(c[1].cost, 500);
  const t = ledger(c, [], [], "item").totals;
  assert.equal(t.no_cost_sales, 1);
  assert.equal(t.no_cost_proceeds, 480);
  assert.equal(t.estimated_profit, 475 - 500);
});

test("cost: a craft marks vendor-priced reagents, copying the arrays", () => {
  const c = costSales([sold()], [], () => ({ cost: 10, missing: [], vendorEstimated: ["Thread"], recipe: "R" }));
  assert.deepEqual(c[0].vendorEstimated, ["Thread"]);
});

test("totals: profit leaves out no-cost and partial sales", () => {
  const ps = [buy({ paid: 400 })];
  const craft = (id: number): CraftCost | undefined =>
    id === 99 ? { cost: 1, missing: ["Fel Iron Ore"], vendorEstimated: [], recipe: "R" } : undefined;
  const costed = costSales(
    [sold({ sentMs: T0 }), sold({ itemId: 99, itemName: "Bar", sentMs: T0 + 1 }), sold({ itemId: 5, itemName: "Other", sentMs: T0 + 2, buyout: 200, cut: 10 })],
    ps,
    craft,
  );
  const exp = matchPosts([sold({ kind: "expired", count: 5, itemId: null, invoice: false, money: 0, buyout: null, cut: null })], [post({ deposit: 100, quantity: 20 })]);
  const t = ledger(costed, exp, ps, "item").totals;
  assert.equal(t.sold, 15);
  assert.equal(t.sales, 3);
  assert.equal(t.gross, 1200);
  assert.equal(t.ah_cut, 60);
  assert.equal(t.net_received, 475 + 475 + 190);
  assert.equal(t.spent, 400);
  assert.equal(t.cost_known_sales, 1);
  assert.equal(t.estimated_cost, 400);
  assert.equal(t.deposits_lost, 25);
  assert.equal(t.estimated_profit, 475 - 400 - 25);
  assert.equal(t.no_cost_sales, 2);
  assert.equal(t.no_cost_proceeds, 475 + 190);
  assert.equal(t.listings, 4);
  assert.equal(t.share_sold, 0.75);
});

test("totals: a sale without an invoice adds money to net_received only", () => {
  const costed = costSales([sold({ invoice: false, buyout: null, cut: null, money: 480 })], [], noCraft);
  const t = ledger(costed, [], [], "item").totals;
  assert.equal(t.sales_without_invoice, 1);
  assert.equal(t.net_received, 480);
  assert.equal(t.gross, 0);
  assert.equal(t.ah_cut, 0);
});

test("totals: share_sold is 2/3 with 2 sold and 1 expired; median uses matched sales only", () => {
  const costed = costSales([sold({ timeToSellMs: 1000 }), sold({ timeToSellMs: 3000, sentMs: T0 + 1 }), sold({ sentMs: T0 + 2 })], [], noCraft);
  const exp = [sold({ kind: "expired", lostDeposit: null })];
  const two = ledger(costed.slice(0, 2), exp, [], "item").totals;
  assert.equal(two.share_sold, 2 / 3);
  assert.equal(two.deposits_lost_unknown, 1);
  assert.equal(two.median_time_to_sell_ms, 2000);
  assert.equal(ledger(costed, exp, [], "item").totals.median_time_to_sell_ms, 2000);
  const empty = ledger([], [], [], "item").totals;
  assert.equal(empty.share_sold, null);
  assert.equal(empty.median_time_to_sell_ms, null);
});

test("ledger: purchases without a price are counted; groups by item, day and character", () => {
  const costed = costSales([sold(), sold({ character: "Beta", itemName: "Tin Ore", sentMs: T0 + DAY })], [], noCraft);
  const ps = [buy({ paid: null }), buy({ paid: 70 })];
  const byItem = ledger(costed, [], ps, "item");
  assert.deepEqual(byItem.groups.map((g) => g.key), ["Copper Ore", "Tin Ore"]);
  assert.equal(byItem.totals.purchases_without_price, 1);
  assert.equal(byItem.totals.spent, 70);
  assert.equal(byItem.groups[0].methods.none, 1);
  assert.deepEqual(ledger(costed, [], [], "day").groups.map((g) => g.key), ["2026-01-20", "2026-01-21"]);
  assert.deepEqual(ledger(costed, [], [], "character").groups.map((g) => g.key), ["Alpha", "Beta"]);
});

test("yoursSells: 2 listings is undefined; 3 listings gives exact numbers", () => {
  const now = T0 + 10 * DAY;
  const o = (kind: Outcome["kind"], count: number, ago: number, house = 1): Outcome =>
    sold({ kind, count, sentMs: now - ago * DAY, house });
  const two = [o("sold", 5, 1), o("expired", 5, 2)];
  assert.equal(yoursSells(two, { itemId: 2770, itemName: "Copper Ore" }, 1, now, now - 10 * DAY), undefined);
  const three = [o("sold", 5, 1), o("sold", 10, 2), o("expired", 5, 3), o("sold", 99, 40), o("sold", 99, 1, 2)];
  const s = yoursSells(three, { itemId: 2770, itemName: "Copper Ore" }, 1, now, now - 10 * DAY);
  assert.deepEqual(s, { source: "yours", per_day: 1.5, share: 0.67, days: 10, note: "your own AH record, last 10 days" });
  const long = yoursSells(three, { itemId: 2770, itemName: "Copper Ore" }, 1, now, now - 90 * DAY);
  assert.equal(long?.days, 30);
});

test("yoursMatchesByName: only an id-less outcome on the house within the 30 days counts", () => {
  const now = T0 + 10 * DAY;
  assert.equal(yoursMatchesByName([sold({ sentMs: now - DAY })], 1, now), false); // matched by id
  assert.equal(yoursMatchesByName([sold({ itemId: null, sentMs: now - DAY })], 1, now), true);
  assert.equal(yoursMatchesByName([sold({ itemId: null, sentMs: now - DAY, house: 2 })], 1, now), false);
  assert.equal(yoursMatchesByName([sold({ itemId: null, sentMs: now - 31 * DAY })], 1, now), false);
  assert.equal(yoursMatchesByName([sold({ itemId: null, sentMs: now + DAY })], 1, now), false);
  // When it is false, the name given to yoursSells does not change its answer.
  const rows = [1, 2, 3].map((d) => sold({ sentMs: now - d * DAY }));
  assert.deepEqual(
    yoursSells(rows, { itemId: 2770, itemName: "" }, 1, now, now - 10 * DAY),
    yoursSells(rows, { itemId: 2770, itemName: "Copper Ore" }, 1, now, now - 10 * DAY),
  );
});

test("marketSells carries the left-AH figure and label", () => {
  assert.deepEqual(marketSells({ per_day: 4, cheap_per_day: 2, share: 0.5, days: 7 }), {
    source: "market", per_day: 4, share: 0.5, days: 7, note: LEFT_LABEL,
  });
});
