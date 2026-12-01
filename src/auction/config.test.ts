import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { loadAuctionConfig, parseCharacters, surnameFor } from "./config.js";

test("defaults", () => {
  assert.deepEqual(loadAuctionConfig({}, "/p", "linux"), {
    dbPath: join("/p", ".cache", "auction.db"),
    houses: "auto",
    hourlyDays: 14,
    dailyDays: 0,
    pollMinutes: 15,
    collect: true,
    wowDir: "",
  });
});

test("WOW_DIR: set, or the per-platform default", () => {
  assert.equal(loadAuctionConfig({ WOW_DIR: "D:\\Games\\WoW" }, "/p").wowDir, "D:\\Games\\WoW");
  assert.equal(loadAuctionConfig({ WOW_DIR: " D:\\Games\\WoW " }, "/p", "linux").wowDir, "D:\\Games\\WoW");
  assert.equal(loadAuctionConfig({ WOW_DIR: "  " }, "/p", "win32").wowDir, "C:\\Program Files (x86)\\World of Warcraft");
  assert.equal(loadAuctionConfig({}, "/p", "win32").wowDir, "C:\\Program Files (x86)\\World of Warcraft");
  assert.equal(loadAuctionConfig({}, "/p", "darwin").wowDir, "/Applications/World of Warcraft");
  assert.equal(loadAuctionConfig({}, "/p", "linux").wowDir, "");
});

test("AH_COLLECT parsing", () => {
  assert.equal(loadAuctionConfig({ AH_COLLECT: "off" }, "/p").collect, false);
  assert.equal(loadAuctionConfig({ AH_COLLECT: "ON" }, "/p").collect, true);
  assert.throws(() => loadAuctionConfig({ AH_COLLECT: "maybe" }, "/p"), /AH_COLLECT/);
});

test("AH_HOUSES parsing", () => {
  assert.deepEqual(loadAuctionConfig({ AH_HOUSES: "110, 116" }, "/p").houses, [110, 116]);
  assert.equal(loadAuctionConfig({ AH_HOUSES: "ALL" }, "/p").houses, "all");
  assert.equal(loadAuctionConfig({ AH_HOUSES: "Auto" }, "/p").houses, "auto");
  assert.throws(() => loadAuctionConfig({ AH_HOUSES: "abc" }, "/p"), /AH_HOUSES/);
});

test("AH_DB_PATH override: relative paths resolve against the project root, not the cwd", () => {
  const root = resolve("/p");
  assert.equal(loadAuctionConfig({ AH_DB_PATH: "x.db" }, root).dbPath, join(root, "x.db"));
  assert.equal(loadAuctionConfig({ AH_DB_PATH: "data/../y.db" }, root).dbPath, join(root, "y.db"));
  const abs = resolve("/elsewhere/auction.db");
  assert.equal(loadAuctionConfig({ AH_DB_PATH: abs }, root).dbPath, abs);
});

test("int vars must be safe integers; AH_POLL_MINUTES is capped at a day", () => {
  assert.equal(loadAuctionConfig({ AH_POLL_MINUTES: "1440" }, "/p").pollMinutes, 1440);
  assert.throws(() => loadAuctionConfig({ AH_POLL_MINUTES: "1441" }, "/p"), /AH_POLL_MINUTES must be an integer from 1 to 1440/);
  assert.throws(() => loadAuctionConfig({ AH_HOURLY_DAYS: "99999999999999999999" }, "/p"), /AH_HOURLY_DAYS/);
  assert.throws(() => loadAuctionConfig({ AH_DAILY_DAYS: "9007199254740993" }, "/p"), /AH_DAILY_DAYS/);
  assert.throws(() => loadAuctionConfig({ AH_HOUSES: "110,99999999999999999999" }, "/p"), /AH_HOUSES/);
});

test("numeric vars validated", () => {
  const c = loadAuctionConfig({ AH_HOURLY_DAYS: "7", AH_DAILY_DAYS: "90", AH_POLL_MINUTES: "30" }, "/p");
  assert.equal(c.hourlyDays, 7);
  assert.equal(c.dailyDays, 90);
  assert.equal(c.pollMinutes, 30);
  assert.throws(() => loadAuctionConfig({ AH_HOURLY_DAYS: "-1" }, "/p"), /AH_HOURLY_DAYS/);
  assert.throws(() => loadAuctionConfig({ AH_DAILY_DAYS: "1.5" }, "/p"), /AH_DAILY_DAYS/);
  assert.throws(() => loadAuctionConfig({ AH_POLL_MINUTES: "0" }, "/p"), /AH_POLL_MINUTES/);
  assert.throws(() => loadAuctionConfig({ AH_POLL_MINUTES: "x" }, "/p"), /AH_POLL_MINUTES/);
});

const DEF = { name: "Aria", surname: "Stone" };

test("parseCharacters: empty gives the default or nothing", () => {
  assert.deepEqual(parseCharacters(undefined), []);
  assert.deepEqual(parseCharacters("  ", DEF), [DEF]);
});

test("parseCharacters: default first, then the listed names", () => {
  assert.deepEqual(parseCharacters("Bob Smith, Cy Jones", DEF), [DEF, { name: "Bob", surname: "Smith" }, { name: "Cy", surname: "Jones" }]);
});

test("parseCharacters: duplicates are removed ignoring case", () => {
  assert.deepEqual(parseCharacters("aria stone, Bob Smith, BOB SMITH", DEF), [DEF, { name: "Bob", surname: "Smith" }]);
});

test("parseCharacters: an entry that is not exactly two words throws", () => {
  for (const raw of ["Bob", "Bob Smith Jr", "Bob Smith,,Cy Jones", "Bob Smith,"]) {
    assert.throws(() => parseCharacters(raw, DEF), new Error(`WOW_CHARACTERS must be "Name Surname, Name Surname", got "${raw}"`));
  }
});

test("surnameFor: seen wins; else exactly one configured match", () => {
  const seen = [{ account: "A", name: "Bob", surname: "Seen" }];
  const configured = [{ name: "Bob", surname: "Smith" }, { name: "Cy", surname: "Jones" }];
  assert.equal(surnameFor("A", "Bob", configured, seen), "Seen");
  assert.equal(surnameFor("B", "Bob", configured, seen), "Smith");
  assert.equal(surnameFor("B", "cy", configured, []), "Jones");
  assert.equal(surnameFor("B", "Zed", configured, []), undefined);
  assert.equal(surnameFor("B", "Bob", [...configured, { name: "Bob", surname: "Other" }], []), undefined);
});
