import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "tray", "tray.ps1");
const windows = process.platform === "win32";

test("tray.ps1 parses without errors in Windows PowerShell", { skip: !windows && "Windows only" }, () => {
  assert.ok(existsSync(script), script);
  const check = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${script.replace(/'/g, "''")}', [ref]$null, [ref]$e); $e | ForEach-Object { $_.ToString() }; $e.Count`;
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", check], { encoding: "utf8" });
  assert.equal(r.stdout.trim().split(/\r?\n/).at(-1), "0", r.stdout);
});

test("tray.ps1 uses the agreed names and never opens a console window", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["Local\\WoWForeverTray'", "Local\\WoWForeverTrayQuit", "--tray", "CreateNoWindow = $true", "maintenance.js"]) {
    assert.ok(src.includes(s), s);
  }
  assert.ok(!/Start-Process\s+[^\n]*node/i.test(src), "node runs through Process with CreateNoWindow, not Start-Process");
});

test("tray.ps1 animates the icon while an update runs and restores it after", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["$spinTimer.Start()", "$spinTimer.Stop()", "$icon.Icon = $idleIcon", "New-TrayIcon -SpinAngle"]) assert.ok(src.includes(s), s);
});

test("tray.ps1 says Blizzard publishes about hourly, in the menu and the log", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["$hintItem", "Blizzard publishes new prices about once an hour", "Update-Hint", "no new snapshot yet"]) assert.ok(src.includes(s), s);
});

test("tray.ps1 logs when an update starts (and why) and how it ended", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["Start-Collect 'manual'", "Start-Collect 'scheduled'", "Start-Collect 'startup'", 'Write-TrayLog "update started (', 'Write-TrayLog "update finished:', 'Write-TrayLog "update failed:']) {
    assert.ok(src.includes(s), s);
  }
});

test("tray.ps1 watches the save file and imports in-game scans", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["FileSystemWatcher", "'WoWForeverMCP.lua'", "--import-game", "IncludeSubdirectories = $true", "Start-Collect 'game'", "$script:gamePendingAt", "no WoW saved-variables folder at", "Register-ObjectEvent", "InternalBufferSize = 65536", "Imported in-game scan $Dot {0} ({1}) $Dot {2} auctions $Dot {3} min old", "WOW_DIR"]) {
    assert.ok(src.includes(s), s);
  }
  assert.ok(!src.includes("Add-Type -TypeDefinition"), "no runtime C# compile");
  assert.ok(/^[\x00-\x7F]*$/.test(src), "the script stays ASCII");
});

test("tray.ps1 logs each imported cheapest-price capture, partial and set-aside noted", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["foreach ($c in @($s.captures))", "Imported in-game cheapest prices $Dot", "(partial)", "gear versions not matched", "$c.gearNotMatched", "if ($null -ne $s.captures)"]) {
    assert.ok(src.includes(s), s);
  }
  assert.ok(!src.includes("$c.setAside"), "the note counts gear versions, not pets");
  assert.ok(/^[\x00-\x7F]*$/.test(src), "the script stays ASCII");
});

test("tray.ps1 logs the imported sales record", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["Imported sales record $Dot", "if ($null -ne $s.sales)", "$s.sales.posts", "$s.sales.mail"]) {
    assert.ok(src.includes(s), s);
  }
  assert.ok(/^[\x00-\x7F]*$/.test(src), "the script stays ASCII");
});

test("tray.ps1 logs the imported bags and bank snapshots", { skip: !windows && "Windows only" }, () => {
  const src = readFileSync(script, "utf8");
  for (const s of ["Imported bags and bank $Dot", "$null -ne $s.inventory", "$s.inventory"]) {
    assert.ok(src.includes(s), s);
  }
  assert.ok(/^[\x00-\x7F]*$/.test(src), "the script stays ASCII");
});
