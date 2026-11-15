import { test } from "node:test";
import assert from "node:assert/strict";
import { readEnvValue, setEnvValue, traySettings } from "./envfile.js";

test("setEnvValue replaces in place and keeps other lines", () =>
  assert.equal(setEnvValue("A=1\nAH_POLL_MINUTES=15\n# c\n", "AH_POLL_MINUTES", "30"), "A=1\nAH_POLL_MINUTES=30\n# c\n"));

test("setEnvValue replaces a commented-out line, else appends", () => {
  assert.equal(setEnvValue("# AH_HOUSES=auto\nB=2\n", "AH_HOUSES", "all"), "AH_HOUSES=all\nB=2\n");
  assert.equal(setEnvValue("B=2", "AH_HOUSES", "all"), "B=2\nAH_HOUSES=all\n");
  assert.equal(setEnvValue("", "AH_HOUSES", "all"), "AH_HOUSES=all\n");
});

test("setEnvValue keeps CRLF and drops a BOM", () =>
  assert.equal(setEnvValue("﻿AH_POLL_MINUTES=15\r\nX=1\r\n", "AH_POLL_MINUTES", "5"), "AH_POLL_MINUTES=5\r\nX=1\r\n"));

test("setEnvValue removes duplicate active lines after the first", () => assert.equal(setEnvValue("K=1\nK=2\n", "K", "3"), "K=3\n"));

test("setEnvValue doesn't touch a key that merely starts the same", () =>
  assert.equal(setEnvValue("AH_HOUSES_X=1\n", "AH_HOUSES", "all"), "AH_HOUSES_X=1\nAH_HOUSES=all\n"));

test("readEnvValue sees past a BOM and quotes", () => {
  assert.equal(readEnvValue('﻿AH_HOUSES="all"\n', "AH_HOUSES"), "all");
  assert.equal(readEnvValue("# AH_HOUSES=all\n", "AH_HOUSES"), undefined);
  assert.equal(readEnvValue("AH_HOUSES = 110,113 \r\n", "AH_HOUSES"), "110,113");
});

test("traySettings never includes other keys and fills defaults", () => {
  assert.deepEqual(traySettings(undefined), { AH_POLL_MINUTES: "15", AH_HOUSES: "auto" });
  assert.deepEqual(Object.keys(traySettings("BLIZZARD_CLIENT_SECRET=s\nAH_HOUSES=all\n")).sort(), ["AH_HOUSES", "AH_POLL_MINUTES"]);
  assert.deepEqual(traySettings("AH_POLL_MINUTES=\n"), { AH_POLL_MINUTES: "15", AH_HOUSES: "auto" });
});
