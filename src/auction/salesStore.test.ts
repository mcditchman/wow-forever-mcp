import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AuctionStore } from "./store.js";
import type { InventoryItem } from "./gameFormat.js";
import type { MailRow, OwnedRow, PostRow } from "./salesStore.js";

const T0 = Date.UTC(2026, 0, 10, 12);
const MIN = 60_000;

function withStore(fn: (s: AuctionStore, dbPath: string, open: () => AuctionStore) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "sales-store-"));
  const dbPath = join(dir, "auction.db");
  const stores: AuctionStore[] = [];
  const open = () => {
    const s = new AuctionStore(dbPath);
    stores.push(s);
    return s;
  };
  try {
    fn(open(), dbPath, open);
  } finally {
    for (const s of stores) {
      try {
        s.close();
      } catch {
        /* closed */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

function mail(over: Partial<MailRow> = {}): MailRow {
  return {
    account: "acc", character: "Hero", kind: "sold", itemName: "Copper Bar", count: 20, money: 5000, sentMs: T0, house: 110,
    itemId: null, link: null, other: null, bid: null, buyout: null, deposit: null, cut: null, invoice: false, firstSeenMs: T0,
    ...over,
  };
}

function post(over: Partial<PostRow> = {}): PostRow {
  return {
    postId: "p1", account: "acc", character: "Hero", house: 110, atMs: T0, itemId: 2840, itemKey: "2840", itemName: "Copper Bar",
    link: "|Hitem:2840|h", quantity: 20, unitPrice: 250, duration: 2, deposit: 10, auctionId: null, commodity: true, ...over,
  };
}

function owned(id: number): OwnedRow {
  return { auctionId: id, itemId: 1, itemKey: "1", quantity: 1, buyout: 100, bid: null, timeLeftS: 3600, status: 0 };
}

function inv(itemKey: string, count: number): InventoryItem {
  return { itemKey, itemId: Number.parseInt(itemKey, 10), count };
}

const five = (shift = 0) => Array.from({ length: 5 }, (_, i) => mail({ sentMs: T0 + shift + i * 1000 }));

test("the same file read again adds nothing", () => {
  withStore((s) => {
    assert.deepEqual(s.sales.saveMailRead("acc", five()), { added: 5, filled: 0 });
    assert.deepEqual(s.sales.saveMailRead("acc", five(20_000)), { added: 0, filled: 0 });
    assert.equal(s.sales.mail().length, 5);
  });
});

test("equal mails 600 s apart are two rows; 299 s of drift still matches, 301 s doesn't", () => {
  withStore((s) => {
    s.sales.saveMailRead("acc", [mail()]);
    s.sales.saveMailRead("acc", [mail({ sentMs: T0 + 600_000 })]);
    assert.equal(s.sales.mail().length, 2);
    s.sales.saveMailRead("acc", [mail({ sentMs: T0 + 299_000 })]);
    assert.equal(s.sales.mail().length, 2);
  });
  withStore((s) => {
    s.sales.saveMailRead("acc", [mail()]);
    assert.equal(s.sales.saveMailRead("acc", [mail({ sentMs: T0 + 301_000 })]).added, 1);
    assert.equal(s.sales.mail().length, 2);
  });
});

test("a tie goes to the earlier stored row, and a stored row is taken once per read", () => {
  withStore((s) => {
    s.sales.saveMailRead("acc", [mail({ sentMs: T0 - 100_000 }), mail({ sentMs: T0 + 100_000 })]);
    // One read mail exactly between them matches the earlier one; the second then takes the later.
    const r = s.sales.saveMailRead("acc", [mail({ sentMs: T0, invoice: true, bid: 7 }), mail({ sentMs: T0 + 1000, invoice: true, bid: 8 })]);
    assert.deepEqual(r, { added: 0, filled: 2 });
    assert.deepEqual(s.sales.mail().map((m) => m.bid), [7, 8]);
  });
});

test("a later read without invoice data matches and keeps the stored invoice; one with it fills nulls", () => {
  withStore((s) => {
    s.sales.saveMailRead("acc", [mail({ invoice: true, bid: 1, buyout: 2, deposit: 3, cut: 4, itemId: 2840, link: "L", other: "Buyer" })]);
    assert.deepEqual(s.sales.saveMailRead("acc", [mail({ sentMs: T0 + 5000 })]), { added: 0, filled: 0 });
    assert.deepEqual(s.sales.saveMailRead("acc", [mail({ invoice: true, bid: 99, cut: 99, other: "Other" })]), { added: 0, filled: 0 });
    const m = s.sales.mail()[0];
    assert.deepEqual([m.invoice, m.bid, m.buyout, m.deposit, m.cut, m.itemId, m.link, m.other], [true, 1, 2, 3, 4, 2840, "L", "Buyer"]);
  });
  withStore((s) => {
    s.sales.saveMailRead("acc", [mail()]);
    assert.deepEqual(s.sales.saveMailRead("acc", [mail({ sentMs: T0 + 5000, invoice: true, bid: 5, other: "Buyer", itemId: 2840 })]), { added: 0, filled: 1 });
    const m = s.sales.mail()[0];
    assert.deepEqual([m.invoice, m.bid, m.other, m.itemId, m.buyout], [true, 5, "Buyer", 2840, null]);
    assert.equal(s.sales.mail().length, 1);
  });
});

test("two characters, or two accounts with one first name, never merge", () => {
  withStore((s) => {
    s.sales.saveMailRead("acc", [mail({ character: "Hero" }), mail({ character: "Alt" })]);
    s.sales.saveMailRead("acc2", [mail({ account: "acc2" })]);
    assert.equal(s.sales.mail().length, 3);
    s.sales.saveMailRead("acc", [mail({ character: "Hero" }), mail({ character: "Alt" })]);
    s.sales.saveMailRead("acc2", [mail({ account: "acc2" })]);
    assert.equal(s.sales.mail().length, 3);
    // A different kind, item name, count or money is a different group too.
    s.sales.saveMailRead("acc", [mail({ kind: "expired" }), mail({ itemName: "Tin Bar" }), mail({ count: 21 }), mail({ money: 1 })]);
    assert.equal(s.sales.mail().length, 7);
  });
});

test("savePost is idempotent", () => {
  withStore((s) => {
    assert.equal(s.sales.savePost(post()), true);
    assert.equal(s.sales.savePost(post({ quantity: 99 })), false);
    assert.deepEqual(s.sales.posts(), [post()]);
    assert.deepEqual(s.sales.posts(T0 + 1000), []);
  });
});

test("writes bump the store's change stamp; a no-op does not", () => {
  withStore((s) => {
    const a = s.changeStamp();
    s.sales.savePost(post());
    const b = s.changeStamp();
    assert.notEqual(a, b);
    s.sales.savePost(post());
    assert.equal(s.changeStamp(), b);
    s.sales.saveMailRead("acc", [mail()]);
    const c = s.changeStamp();
    assert.notEqual(c, b);
    s.sales.saveMailRead("acc", [mail()]);
    assert.equal(s.changeStamp(), c);
    assert.equal(s.sales.replaceInventory("acc", "Hero", "bags", 110, T0, [inv("1", 1)]), true);
    const d = s.changeStamp();
    assert.notEqual(d, c);
    assert.equal(s.sales.replaceInventory("acc", "Hero", "bags", 110, T0, [inv("1", 1)]), false);
    assert.equal(s.changeStamp(), d);
  });
});

test("replaceOwned replaces a character's view only with a newer one", () => {
  withStore((s) => {
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0, [owned(1), owned(2)]), true);
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0, [owned(3)]), false);
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0 - MIN, [owned(3)]), false);
    assert.equal(s.sales.replaceOwned("acc", "Alt", 110, T0 - MIN, [owned(9)]), true);
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0 + MIN, [owned(2), owned(4)]), true);
    assert.deepEqual(
      s.sales.owned().map((g) => [g.character, g.atMs, g.items.map((i) => i.auctionId)]),
      [
        ["Alt", T0 - MIN, [9]],
        ["Hero", T0 + MIN, [2, 4]],
      ],
    );
  });
});

test("an empty owned view keeps its time: older reads and identical re-reads change nothing", () => {
  withStore((s) => {
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0 + MIN, []), true);
    assert.deepEqual(s.sales.owned(), [{ account: "acc", character: "Hero", house: 110, atMs: T0 + MIN, items: [] }]);
    const stamp = s.changeStamp();
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0, [owned(1)]), false);
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0 + MIN, []), false);
    assert.equal(s.changeStamp(), stamp);
    assert.deepEqual(s.sales.owned()[0].items, []);
    assert.equal(s.sales.replaceOwned("acc", "Hero", 110, T0 + 2 * MIN, [owned(5)]), true);
    assert.deepEqual(s.sales.owned()[0].items.map((i) => i.auctionId), [5]);
  });
});

test("characters and the first record", () => {
  withStore((s) => {
    assert.equal(s.sales.firstRecordMs(), undefined);
    s.sales.noteCharacter("acc", "Hero", "Smith", T0);
    s.sales.noteCharacter("acc", "Hero", "Older", T0 - MIN);
    s.sales.noteCharacter("acc", "Alt", "Smith", T0);
    assert.deepEqual(s.sales.characters(), [
      { account: "acc", name: "Alt", surname: "Smith" },
      { account: "acc", name: "Hero", surname: "Smith" },
    ]);
    s.sales.savePost(post({ atMs: T0 }));
    s.sales.saveMailRead("acc", [mail({ sentMs: T0 - 5 * MIN, house: 2 })]);
    assert.equal(s.sales.firstRecordMs(), T0 - 5 * MIN);
    assert.equal(s.sales.firstRecordMs(110), T0);
    assert.equal(s.sales.firstRecordMs(7), undefined);
  });
});

test("sales tables survive a schema rebuild", () => {
  withStore((s, dbPath, open) => {
    s.sales.saveMailRead("acc", [mail()]);
    s.sales.savePost(post());
    s.close();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE meta SET v = '1' WHERE k = 'schema_version'").run();
    db.close();
    const err = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(a.join(" "));
    let t: AuctionStore;
    try {
      t = open();
    } finally {
      console.error = err;
    }
    assert.equal(logged.length, 1);
    assert.match(logged[0], /schema changed/);
    assert.equal(t.sales.mail().length, 1);
    assert.equal(t.sales.posts().length, 1);
  });
  withStore((s, dbPath, open) => {
    s.sales.replaceOwned("acc", "Hero", 110, T0, []);
    s.close();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE meta SET v = '1' WHERE k = 'schema_version'").run();
    db.close();
    const err = console.error;
    console.error = () => {};
    let t: AuctionStore;
    try {
      t = open();
    } finally {
      console.error = err;
    }
    assert.equal(t.sales.replaceOwned("acc", "Hero", 110, T0 - MIN, [owned(1)]), false);
    assert.equal(t.sales.owned()[0].atMs, T0);
  });
  // inventory tables survive a schema rebuild
  withStore((s, dbPath, open) => {
    s.sales.replaceInventory("acc", "Hero", "bags", 110, T0, [inv("2840", 5)]);
    s.close();
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE meta SET v = '1' WHERE k = 'schema_version'").run();
    db.close();
    const err = console.error;
    console.error = () => {};
    let t: AuctionStore;
    try {
      t = open();
    } finally {
      console.error = err;
    }
    assert.equal(t.sales.replaceInventory("acc", "Hero", "bags", 110, T0 - MIN, [inv("1", 1)]), false);
    const [v] = t.sales.inventory();
    assert.equal(v.atMs, T0);
    assert.deepEqual(v.items, [inv("2840", 5)]);
  });
});

test("replaceInventory keeps the newer snapshot", () => {
  withStore((s) => {
    const first = [inv("2840", 5), inv("2841", 1)];
    const later = [inv("2842", 7)];
    assert.equal(s.sales.replaceInventory("acc", "Hero", "bags", 110, T0, first), true);
    assert.equal(s.sales.replaceInventory("acc", "Hero", "bags", 111, T0 + 60 * MIN, later), true);
    assert.deepEqual(s.sales.inventory(), [
      { account: "acc", character: "Hero", location: "bags", house: 111, atMs: T0 + 60 * MIN, items: later },
    ]);
    assert.equal(s.sales.replaceInventory("acc", "Hero", "bags", 110, T0, first), false);
    assert.deepEqual(s.sales.inventory()[0].items, later);
  });
});

test("an empty snapshot keeps its view and time", () => {
  withStore((s) => {
    assert.equal(s.sales.replaceInventory("acc", "Hero", "bags", 110, T0, [inv("1", 1)]), true);
    assert.equal(s.sales.replaceInventory("acc", "Hero", "bags", 110, T0 + MIN, []), true);
    assert.deepEqual(s.sales.inventory(), [
      { account: "acc", character: "Hero", location: "bags", house: 110, atMs: T0 + MIN, items: [] },
    ]);
  });
});

test("accounts, characters and locations stay apart", () => {
  withStore((s) => {
    s.sales.replaceInventory("acc2", "Hero", "bags", 110, T0, [inv("4", 4)]);
    s.sales.replaceInventory("acc1", "Hero", "bank", 110, T0, [inv("2", 2)]);
    s.sales.replaceInventory("acc1", "Hero", "bags", 110, T0, [inv("1", 1)]);
    s.sales.replaceInventory("acc1", "Alt", "bags", 110, T0, [inv("3", 3)]);
    assert.deepEqual(
      s.sales.inventory().map((v) => [v.account, v.character, v.location, v.items.map((i) => i.itemKey)]),
      [
        ["acc1", "Alt", "bags", ["3"]],
        ["acc1", "Hero", "bags", ["1"]],
        ["acc1", "Hero", "bank", ["2"]],
        ["acc2", "Hero", "bags", ["4"]],
      ],
    );
  });
});
