import { test } from "node:test";
import assert from "node:assert/strict";
import { money } from "./format.js";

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
