import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addonTarget,
  classifyCrontabRead,
  classifySchtasksDelete,
  crontabWith,
  crontabWithout,
  dataFiles,
  isInside,
  planAddonInstall,
  planReset,
  savedVariablesGlob,
  quitTrayCommand,
  scheduleCommands,
  startupCommands,
  trayLaunchArgs,
  trayLauncher,
  trayStartCommand,
  trayShortcutPath,
  uninstallNote,
  unscheduleCommands,
} from "./maintenance.js";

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

const W = String.raw;

test("trayShortcutPath and trayLaunchArgs", () => {
  assert.equal(
    trayShortcutPath(W`C:\Users\u\AppData\Roaming`),
    W`C:\Users\u\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\WoW Forever prices.lnk`,
  );
  const a = trayLaunchArgs(W`C:\Program Files\nodejs\node.exe`, W`C:\My Games\wow`);
  assert.deepEqual(a.slice(0, 6), ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File"]);
  assert.equal(a[6], W`C:\My Games\wow\tray\tray.ps1`);
  assert.deepEqual(a.slice(7), ["-Node", W`C:\Program Files\nodejs\node.exe`, "-Root", W`C:\My Games\wow`]);
});

test("startupCommands escapes an apostrophe path and removes on off", () => {
  const [on] = startupCommands(true, W`C:\A`, W`C:\n\node.exe`, W`C:\Bob's Games\wow`);
  const ps = on.args[on.args.length - 1];
  assert.equal(on.cmd, "powershell");
  assert.ok(!ps.includes("Bob's"), "every apostrophe is doubled");
  assert.ok(ps.includes(W`"C:\Bob''s Games\wow\tray\tray.ps1"`), "each launch argument is double-quoted");
  assert.ok(ps.includes(W`'C:\Bob''s Games\wow'`), "working directory");
  assert.ok(ps.includes("WScript.Shell"));
  assert.ok(ps.includes(W`$s.TargetPath = 'C:\Windows\System32\conhost.exe'`), "headless conhost, so no console or Terminal window opens");
  assert.ok(ps.includes(W`"--headless" "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" "-NoProfile"`));
  const [off] = startupCommands(false, W`C:\A`, "n", "p");
  assert.ok(off.args[off.args.length - 1].includes(W`Remove-Item -LiteralPath 'C:\A\Microsoft\Windows\Start Menu\Programs\Startup\WoW Forever prices.lnk'`));
  // A missing shortcut is fine: Remove-Item on it would make PowerShell exit 1 even with SilentlyContinue.
  assert.ok(off.args[off.args.length - 1].includes("if (Test-Path -LiteralPath "), "only removes a shortcut that exists");
});

test("trayLauncher runs PowerShell inside headless conhost", () => {
  const l = trayLauncher(W`D:\Win`, W`C:\n\node.exe`, W`C:\wow`);
  assert.equal(l.file, W`D:\Win\System32\conhost.exe`);
  assert.deepEqual(l.args.slice(0, 2), ["--headless", W`D:\Win\System32\WindowsPowerShell\v1.0\powershell.exe`]);
  assert.deepEqual(l.args.slice(2), trayLaunchArgs(W`C:\n\node.exe`, W`C:\wow`));
});

test("trayStartCommand creates the tray through WMI, outside the caller's job, falling back to Start-Process", () => {
  const c = trayStartCommand(W`C:\Windows`, W`C:\n\node.exe`, W`C:\Bob's Games\wow`);
  const ps = c.args[c.args.length - 1];
  assert.equal(c.cmd, "powershell");
  // A process the MCP server starts directly shares Claude's job and could be closed along with it.
  assert.ok(ps.includes("Invoke-CimMethod -ClassName Win32_Process -MethodName Create"), ps);
  assert.ok(ps.includes(W`'"C:\Windows\System32\conhost.exe" "--headless" "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"`), ps);
  assert.ok(ps.includes(W`"C:\Bob''s Games\wow\tray\tray.ps1"`), ps);
  assert.ok(ps.includes(W`CurrentDirectory = 'C:\Bob''s Games\wow'`), ps);
  // Start-Process, not a detached spawn: a spawn from Node gives PowerShell no console and it exits at once.
  assert.ok(ps.includes(W`catch { Start-Process -FilePath 'C:\Windows\System32\conhost.exe' -WindowStyle Hidden -ArgumentList '"--headless"',`), ps);
  assert.ok(!ps.includes("Bob's"));
});

test("quitTrayCommand signals the named event and tolerates no tray", () => {
  const c = quitTrayCommand();
  assert.equal(c.ignoreFailure, true);
  assert.match(c.args[c.args.length - 1], /; try \{ .*\} catch \{ \}$/, "no error record when no tray is running");
  assert.ok(c.args[c.args.length - 1].includes(W`Local\WoWForeverTrayQuit`));
});

test("uninstallNote names what is left to the user", () => {
  const n = uninstallNote(W`C:\wow`);
  for (const s of [W`C:\wow`, "claude mcp remove wow-forever", "claude_desktop_config.json"]) assert.ok(n.includes(s), s);
});

test("uninstallNote says the addon was removed and the saved scans stay", () => {
  const n = uninstallNote(W`C:\wow`, W`C:\Games\WoW`);
  for (const s of ["WoWForeverMCP", "SavedVariables"]) assert.ok(n.includes(s), s);
  assert.ok(!uninstallNote(W`C:\wow`).includes("SavedVariables"), "no wowDir, no addon lines");
});

test("scheduleCommands has no win32 branch any more", () => assert.throws(() => scheduleCommands("win32", "n", "c", "p", "h", 15), /tray/));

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
  // Windows asks first, so "not found" doesn't depend on the (localized) wording of schtasks' error.
  const [query, del] = unscheduleCommands("win32", "C:\\u");
  assert.deepEqual(query.args, ["/Query", "/TN", "wow-forever-collect"]);
  assert.equal(query.probe, true);
  assert.deepEqual(del.args, ["/Delete", "/F", "/TN", "wow-forever-collect"]);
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

test("addonTarget and savedVariablesGlob live under _forever_", () => {
  assert.equal(addonTarget("C:\\WoW"), join("C:\\WoW", "_forever_", "Interface", "AddOns", "WoWForeverMCP"));
  assert.equal(
    savedVariablesGlob("C:\\WoW"),
    join("C:\\WoW", "_forever_", "WTF", "Account", "*", "SavedVariables", "WoWForeverMCP.lua"),
  );
});

test("planAddonInstall needs <wowDir>/_forever_ and names WOW_DIR when it is missing", () => {
  const seen: string[] = [];
  const missing = planAddonInstall("C:\\WoW", (p) => (seen.push(p), false));
  assert.equal(missing.ok, false);
  assert.ok(!missing.ok && /WOW_DIR/.test(missing.message) && missing.message.includes(join("C:\\WoW", "_forever_")));
  assert.deepEqual(seen, [join("C:\\WoW", "_forever_")]);

  const unset = planAddonInstall("", () => true);
  assert.ok(!unset.ok && /WOW_DIR/.test(unset.message));

  const found = planAddonInstall("C:\\WoW", (p) => p === join("C:\\WoW", "_forever_"));
  assert.deepEqual(found, { ok: true, target: addonTarget("C:\\WoW") });
});
