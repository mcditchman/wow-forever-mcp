import { test } from "node:test";
import assert from "node:assert/strict";
import { gearLine, money } from "./format.js";

test("money formats positive amounts as before", () => {
  assert.equal(money(0), "0g 0s 0c");
  assert.equal(money(1234), "0g 12s 34c");
  assert.equal(money(25000), "2g 50s 0c");
  assert.equal(money(1234567), "123g 45s 67c");
  assert.equal(money(undefined), undefined);
});

test("money prefixes negative amounts with a minus instead of garbling them", () => {
  assert.equal(money(-2500), "-0g 25s 0c");
  assert.equal(money(-1), "-0g 0s 1c");
  assert.equal(money(-1234567), "-123g 45s 67c");
});

test("gearLine shows the item level, or leaves it out", () => {
  const item = { slot: { name: "Head" }, name: "Helm of Valor", quality: { name: "Rare" } };
  assert.equal(gearLine(item, 66), "Head: Helm of Valor (ilvl 66, Rare)");
  assert.equal(gearLine(item), "Head: Helm of Valor (Rare)");
  assert.equal(gearLine(item, undefined).includes("undefined"), false);
  // Missing parts are left out, never printed as "undefined".
  assert.equal(gearLine({ name: "Helm of Valor", quality: { name: "Rare" } }, 66), "Helm of Valor (ilvl 66, Rare)");
  assert.equal(gearLine({ slot: { name: "Head" }, name: "Helm of Valor" }, 45), "Head: Helm of Valor (ilvl 45)");
  assert.equal(gearLine({ slot: { name: "Head" }, name: "Helm of Valor" }), "Head: Helm of Valor");
  assert.equal(gearLine({ name: "Helm of Valor" }), "Helm of Valor");
});
