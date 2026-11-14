import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCrontabRead, classifySchtasksDelete, crontabWith, crontabWithout, dataFiles, isInside, planReset, scheduleCommands, unscheduleCommands } from "./maintenance.js";

const TAG = "# wow-forever-collect";
const L = `*/15 * * * * cd "/p" && "/n" "/p/dist/collect.js" ${TAG}`;

test("crontabWith keeps other lines and is idempotent", () => {
  const once = crontabWith("0 * * * * other\n", L);
  assert.ok(once.includes("0 * * * * other"));
  assert.ok(once.includes(L));
  const twice = crontabWith(once, L.replace("*/15", "*/30"));
  assert.equal(twice.split("\n").filter((l) => l.includes(TAG)).length, 1);
  assert.ok(twice.includes("*/30"));
  assert.ok(twice.includes("0 * * * * other"));
  assert.ok(twice.endsWith("\n"));
});

test("crontabWithout removes only the tagged line", () => {
  const out = crontabWithout(`0 * * * * other\n${L}\n5 * * * * another\n`);
  assert.equal(out, "0 * * * * other\n5 * * * * another\n");
  assert.equal(crontabWithout(""), "");
});

test("scheduleCommands win32 builds schtasks args, then adds a description (ignoring failure)", () => {
  const [c, d] = scheduleCommands("win32", "C:\\Program Files\\nodejs\\node.exe", "C:\\My Games\\wow\\dist\\collect.js", "C:\\My Games\\wow", "C:\\Users\\u", 15);
  assert.equal(c.cmd, "schtasks");
  const i = c.args.indexOf("/TN");
  assert.equal(c.args[i + 1], "wow-forever-collect");
  assert.equal(c.args[c.args.indexOf("/MO") + 1], "15");
  assert.equal(
    c.args[c.args.indexOf("/TR") + 1],
    '"C:\\Program Files\\nodejs\\node.exe" --disable-warning=ExperimentalWarning "C:\\My Games\\wow\\dist\\collect.js" --scheduled',
  );
  assert.equal(d.cmd, "powershell");
  assert.equal(d.ignoreFailure, true);
  const ps = d.args[d.args.length - 1];
  assert.ok(ps.includes("Get-ScheduledTask -TaskName 'wow-forever-collect'"));
  assert.ok(ps.includes("switches itself off after 14 days"));
  assert.ok(ps.includes("npm run unschedule in C:\\My Games\\wow'"));
  assert.ok(!ps.includes('"'), "no double quotes inside the PowerShell command");
});

test("the Windows task description escapes single quotes for PowerShell", () => {
  const [, d] = scheduleCommands("win32", "n", "c", "C:\\Bob's Games", "h", 15);
  assert.ok(d.args[d.args.length - 1].includes("C:\\Bob''s Games'"));
});

test("scheduleCommands darwin unloads any old job (ignoring failure), then writes a plist and loads it", () => {
  const cmds = scheduleCommands("darwin", "/usr/bin/node", "/proj/dist/collect.js", "/proj", "/Users/u", 15);
  assert.equal(cmds.length, 2);
  assert.deepEqual(cmds[0], {
    cmd: "launchctl",
    args: ["unload", "/Users/u/Library/LaunchAgents/com.wow-forever-mcp.collect.plist"],
    ignoreFailure: true,
  });
  assert.deepEqual(cmds[1].args.slice(0, 2), ["load", "-w"]);
  assert.equal(cmds[1].ignoreFailure, undefined);
  const f = cmds[1].file!;
  assert.equal(f.path, "/Users/u/Library/LaunchAgents/com.wow-forever-mcp.collect.plist");
  assert.ok(f.content.includes("<integer>900</integer>"));
  assert.ok(f.content.includes("<string>/proj</string>"));
  assert.ok(f.content.includes("<string>--disable-warning=ExperimentalWarning</string>"));
  assert.ok(f.content.includes("/proj/.cache/collect.log"));
  assert.ok(f.content.includes("<string>--scheduled</string>"));
  assert.match(f.content, /<!-- WoW Forever MCP: .*switches itself off after 14 days/);
  assert.ok(cmds.some((c) => c.cmd === "launchctl" && c.args.includes("load") && c.args.includes("-w")));
});

test("scheduleCommands linux writes a tagged crontab line", () => {
  const [c] = scheduleCommands("linux", "/usr/bin/node", "/p/dist/collect.js", "/p", "/home/u", 10);
  assert.equal(c.cmd, "crontab");
  assert.ok(c.cronLine!.startsWith('*/10 * * * * cd "/p" && "/usr/bin/node"'));
  assert.ok(c.cronLine!.includes(`"/p/dist/collect.js" --scheduled ${TAG}`));
  assert.match(c.cronLine!, /switches itself off after 14 days unused/);
  assert.ok(!c.cronLine!.includes("%"), "cron treats % specially");
});

test("unscheduleCommands per platform", () => {
  assert.deepEqual(unscheduleCommands("win32", "C:\\u")[0].args, ["/Delete", "/F", "/TN", "wow-forever-collect"]);
  assert.ok(unscheduleCommands("darwin", "/h")[0].args.includes("unload"));
  assert.equal(unscheduleCommands("linux", "/h")[0].cronRemove, true);
});

test("dataFiles lists db plus wal and shm", () => {
  assert.deepEqual(dataFiles("/p/.cache/auction.db", "/p/.cache", false), [
    "/p/.cache/auction.db",
    "/p/.cache/auction.db-wal",
    "/p/.cache/auction.db-shm",
  ]);
});

test("crontabWithout preserves blank lines and other lines exactly", () => {
  const src = `0 * * * * a\n\n# note\n${L}\n\n5 * * * * b\n`;
  assert.equal(crontabWithout(src), "0 * * * * a\n\n# note\n\n5 * * * * b\n");
  assert.equal(crontabWith("a\n\nb\n", L), `a\n\nb\n${L}\n`);
});

test("classifyCrontabRead only treats 'no crontab for' as empty", () => {
  assert.equal(classifyCrontabRead({ status: 0, stderr: "" }), "ok");
  assert.equal(classifyCrontabRead({ status: 1, stderr: "no crontab for bob" }), "empty");
  assert.equal(classifyCrontabRead({ status: 1, stderr: "No Crontab For bob\n" }), "empty");
  assert.equal(classifyCrontabRead({ status: 1, stderr: "crontab: permission denied" }), "fail");
  assert.equal(classifyCrontabRead({ status: null, stderr: "" }), "fail");
  assert.equal(classifyCrontabRead({ status: null, error: new Error("ENOENT") }), "fail");
  assert.equal(classifyCrontabRead({ status: 1 }), "fail");
});

test("classifySchtasksDelete distinguishes missing from failure", () => {
  assert.equal(classifySchtasksDelete({ status: 0 }), "ok");
  assert.equal(classifySchtasksDelete({ status: 1, stderr: "ERROR: The system cannot find the file specified." }), "missing");
  assert.equal(classifySchtasksDelete({ status: 1, stderr: "ERROR: Access is denied." }), "fail");
  assert.equal(classifySchtasksDelete({ status: null, error: new Error("x") }), "fail");
});

test("isInside rejects escapes and the dir itself", () => {
  assert.equal(isInside("/p/.cache", "/p/.cache/a"), true);
  assert.equal(isInside("/p/.cache", "/p/.cache/../x"), false);
  assert.equal(isInside("/p/.cache", "/p/.cache"), false);
  assert.equal(isInside("/p/.cache", "/other/a"), false);
});

test("planReset refuses a directory as DB path and never recurses on db files", () => {
  const root = mkdtempSync(join(tmpdir(), "maint-"));
  const cache = join(root, ".cache");
  mkdirSync(cache);
  const dirDb = join(root, "important");
  mkdirSync(dirDb);
  const bad = planReset(dirDb, cache, false);
  assert.equal(bad.deletes.length, 0);
  assert.equal(bad.refusals.length, 1);
  const db = join(cache, "auction.db");
  writeFileSync(db, "x");
  mkdirSync(join(cache, "recipes"));
  const ok = planReset(db, cache, true);
  assert.deepEqual(ok.refusals, []);
  assert.equal(ok.deletes.find((d) => d.path === db)?.recursive, false);
  assert.equal(ok.deletes.find((d) => d.path === join(cache, "recipes"))?.recursive, true);
  const outside = planReset(join(root, "elsewhere.db"), cache, false);
  assert.deepEqual(outside.deletes, []);
});
