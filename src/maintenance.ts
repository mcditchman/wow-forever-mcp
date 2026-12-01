#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAuctionConfig } from "./auction/config.js";
import { IDLE_DAYS, markScheduled, markUnscheduled } from "./auction/schedule.js";
import { AuctionStore } from "./auction/store.js";
import { setEnvValue, TRAY_SETTINGS, traySettings, type TraySetting } from "./envfile.js";

export type Platform = "win32" | "darwin" | "linux";
export interface ScheduleCommand {
  cmd: string;
  args: string[];
  /** launchd plist to write before running the command */
  file?: { path: string; content: string };
  /** linux: crontab line to merge into the user's crontab (instead of running cmd with args) */
  cronLine?: string;
  /** linux: remove the tagged crontab line */
  cronRemove?: boolean;
  /** darwin: file to delete after the command ran */
  removeFile?: string;
  /** a failure of this command is expected (e.g. unloading a job that isn't loaded) and doesn't fail the run */
  ignoreFailure?: boolean;
  /** a check: if it fails, there is nothing to remove, so the remaining commands are skipped */
  probe?: boolean;
}

const TASK = "wow-forever-collect";
const LABEL = "com.wow-forever-mcp.collect";
const TAG = `# ${TASK}`;
const NODE_FLAG = "--disable-warning=ExperimentalWarning";
/** Tells collect.js it was started by the schedule, so it may switch the schedule off when unused. */
export const SCHEDULED_FLAG = "--scheduled";

export const scheduleDescription = (minutes: number, projectDir: string) =>
  `WoW Forever MCP: collects auction house prices every ${minutes} min. It switches itself off after ${IDLE_DAYS} days ` +
  `without an auction tool being used. To remove it now, run npm run unschedule in ${projectDir}`;

const plistPath = (home: string) => `${home}/Library/LaunchAgents/${LABEL}.plist`;
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function scheduleCommands(
  platform: Platform,
  nodePath: string,
  collectJs: string,
  projectDir: string,
  home: string,
  minutes: number,
): ScheduleCommand[] {
  if (platform === "win32") throw new Error("Windows uses the tray app (npm run tray), not a scheduled task");
  if (platform === "darwin") {
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${xml(scheduleDescription(minutes, projectDir))} -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${NODE_FLAG}</string>
    <string>${xml(collectJs)}</string>
    <string>${SCHEDULED_FLAG}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(projectDir)}</string>
  <key>StartInterval</key>
  <integer>${minutes * 60}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>${xml(projectDir)}/.cache/collect.log</string>
</dict>
</plist>
`;
    const path = plistPath(home);
    // Unload a previous registration first (re-running after moving the folder); it fails harmlessly if none.
    return [
      { cmd: "launchctl", args: ["unload", path], ignoreFailure: true },
      { cmd: "launchctl", args: ["load", "-w", path], file: { path, content } },
    ];
  }
  const cronLine = `*/${minutes} * * * * cd "${projectDir}" && "${nodePath}" ${NODE_FLAG} "${collectJs}" ${SCHEDULED_FLAG} ${TAG}: auction price collector, switches itself off after ${IDLE_DAYS} days unused (npm run unschedule)`;
  return [{ cmd: "crontab", args: ["-"], cronLine }];
}

export function unscheduleCommands(platform: Platform, home: string): ScheduleCommand[] {
  if (platform === "win32") {
    return [
      { cmd: "schtasks", args: ["/Query", "/TN", TASK], probe: true },
      { cmd: "schtasks", args: ["/Delete", "/F", "/TN", TASK] },
    ];
  }
  if (platform === "darwin") {
    const path = plistPath(home);
    return [{ cmd: "launchctl", args: ["unload", "-w", path], removeFile: path }];
  }
  return [{ cmd: "crontab", args: ["-"], cronRemove: true }];
}

// ---- Windows tray app (tray/tray.ps1) ----

export const TRAY_SHORTCUT = "WoW Forever prices.lnk";
export const TRAY_QUIT_EVENT = "Local\\WoWForeverTrayQuit";
const TRAY_DESCRIPTION = "WoW Forever MCP: collects auction prices while this tray icon runs";
/** A single-quoted PowerShell string literal. */
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const ps = (command: string, ignoreFailure?: boolean): ScheduleCommand => ({
  cmd: "powershell",
  // Without this, redirected stderr gets a CLIXML "Preparing modules" progress record.
  args: ["-NoProfile", "-NonInteractive", "-Command", `$ProgressPreference = 'SilentlyContinue'; ${command}`],
  ...(ignoreFailure ? { ignoreFailure } : {}),
});

export function trayShortcutPath(appData: string): string {
  return win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", TRAY_SHORTCUT);
}

export function trayLaunchArgs(nodePath: string, projectDir: string): string[] {
  return ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", win32.join(projectDir, "tray", "tray.ps1"), "-Node", nodePath, "-Root", projectDir];
}

/**
 * The tray's command line: PowerShell inside a headless conhost, so no console window opens at all
 * (a plain powershell.exe would open one, and Windows 11 may hand it to Windows Terminal, where
 * -WindowStyle Hidden can't hide it and closing it would kill the tray).
 */
export function trayLauncher(systemRoot: string, nodePath: string, projectDir: string): { file: string; args: string[] } {
  const sys = win32.join(systemRoot, "System32");
  return {
    file: win32.join(sys, "conhost.exe"),
    args: ["--headless", win32.join(sys, "WindowsPowerShell", "v1.0", "powershell.exe"), ...trayLaunchArgs(nodePath, projectDir)],
  };
}

/** Creates (on) or removes (off) the Startup-folder shortcut that starts the tray at login. */
export function startupCommands(on: boolean, appData: string, nodePath: string, projectDir: string, systemRoot = "C:\\Windows"): ScheduleCommand[] {
  const lnk = trayShortcutPath(appData);
  if (!on) return [ps(`if (Test-Path -LiteralPath ${psq(lnk)}) { Remove-Item -LiteralPath ${psq(lnk)} }`)];
  const l = trayLauncher(systemRoot, nodePath, projectDir);
  const args = l.args.map((a) => `"${a}"`).join(" ");
  return [
    ps(
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psq(lnk)}); $s.TargetPath = ${psq(l.file)}; ` +
        `$s.Arguments = ${psq(args)}; $s.WorkingDirectory = ${psq(projectDir)}; $s.WindowStyle = 7; ` +
        `$s.Description = ${psq(TRAY_DESCRIPTION)}; $s.Save()`,
    ),
  ];
}

/**
 * Starts the tray now (a second tray exits at once, so this is safe to repeat). WMI creates the process,
 * which puts it outside the caller's job: started from the MCP server, it would otherwise live in Claude's
 * job and could be closed along with it. If WMI is unavailable it falls back to Start-Process (not a
 * detached spawn from Node, which gives PowerShell no console, and it then exits without running the script).
 */
export function trayStartCommand(systemRoot: string, nodePath: string, projectDir: string): ScheduleCommand {
  const l = trayLauncher(systemRoot, nodePath, projectDir);
  const commandLine = [l.file, ...l.args].map((a) => `"${a}"`).join(" ");
  return ps(
    `try { $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psq(commandLine)}; CurrentDirectory = ${psq(projectDir)} }; ` +
      `if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create returned $($r.ReturnValue)" } } ` +
      `catch { Start-Process -FilePath ${psq(l.file)} -WindowStyle Hidden -ArgumentList ${l.args.map((a) => psq(`"${a}"`)).join(",")} }`,
  );
}

/** Starts the tray without blocking (for the MCP server); resolves to whether the launch command succeeded. */
export function startTrayAsync(projectDir: string, nodePath = process.execPath, sysRoot = systemRoot()): Promise<boolean> {
  const c = trayStartCommand(sysRoot, nodePath, projectDir);
  return new Promise((done) => {
    const child = spawn(c.cmd, spawnArgs(c.cmd, c.args), { stdio: "ignore", windowsHide: true });
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0));
  });
}

/** Asks a running tray to quit; fails harmlessly when none is running. */
export function quitTrayCommand(): ScheduleCommand {
  return ps(`try { [Threading.EventWaitHandle]::OpenExisting(${psq(TRAY_QUIT_EVENT)}).Set() | Out-Null } catch { }`, true);
}

export function uninstallNote(projectDir: string, wowDir?: string): string {
  return [
    "The WoW Forever tray app is removed from startup and will close.",
    ...(wowDir
      ? [
          `The in-game addon was removed from ${addonTarget(wowDir)} (if it was installed).`,
          `Your saved scans stay at ${savedVariablesGlob(wowDir)}; delete that file if you don't want it.`,
        ]
      : []),
    "What's left for you:",
    `- Delete the project folder: ${projectDir}`,
    "- Remove the server from Claude: run claude mcp remove wow-forever (add --scope user if you added it that way),",
    "  or delete the wow-forever entry from claude_desktop_config.json. Then restart Claude.",
  ].join("\n");
}

function withoutTagged(existing: string): string[] {
  if (existing === "") return [];
  const body = existing.endsWith("\n") ? existing.slice(0, -1) : existing;
  return body.split("\n").filter((l) => !l.includes(TAG));
}

export function crontabWith(existing: string, line: string): string {
  return [...withoutTagged(existing), line].join("\n") + "\n";
}

export function crontabWithout(existing: string): string {
  const lines = withoutTagged(existing);
  return lines.length ? lines.join("\n") + "\n" : "";
}

export interface ProcResult {
  status: number | null;
  stderr?: string | null;
  error?: Error | null;
}

/** Only a clear "no crontab for <user>" counts as an empty crontab; anything else must abort before writing. */
export function classifyCrontabRead(r: ProcResult): "empty" | "ok" | "fail" {
  if (r.error || r.status === null) return "fail";
  if (r.status === 0) return "ok";
  return /no crontab for/i.test(r.stderr ?? "") ? "empty" : "fail";
}

/** schtasks /Delete result: "missing" means the task was not scheduled (not an error). */
export function classifySchtasksDelete(r: ProcResult): "ok" | "missing" | "fail" {
  if (r.error || r.status === null) return "fail";
  if (r.status === 0) return "ok";
  return /cannot find|does not exist|not exist/i.test(r.stderr ?? "") ? "missing" : "fail";
}

export function isInside(dir: string, p: string): boolean {
  const rel = relative(resolve(dir), resolve(p));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Files reset-data may delete: the DB with its -wal/-shm, and with `all` every entry directly in cacheDir. */
export function dataFiles(dbPath: string, cacheDir: string, all: boolean): string[] {
  const out = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  if (all && existsSync(cacheDir)) {
    for (const name of readdirSync(cacheDir)) {
      const p = join(cacheDir, name);
      if (!out.includes(p)) out.push(p);
    }
  }
  return out;
}

export interface ResetPlan {
  deletes: { path: string; recursive: boolean }[];
  refusals: string[];
}

/** DB files must be regular files (never recursive); only entries inside cacheDir may be removed recursively. */
export function planReset(dbPath: string, cacheDir: string, all: boolean): ResetPlan {
  const plan: ResetPlan = { deletes: [], refusals: [] };
  const dbSet = new Set([dbPath, `${dbPath}-wal`, `${dbPath}-shm`]);
  for (const p of dataFiles(dbPath, cacheDir, all)) {
    if (!existsSync(p)) continue;
    if (dbSet.has(p)) {
      if (statSync(p).isFile()) plan.deletes.push({ path: p, recursive: false });
      else plan.refusals.push(`${p} is not a regular file; refusing to delete it`);
    } else if (isInside(cacheDir, p)) {
      plan.deletes.push({ path: p, recursive: true });
    } else {
      plan.refusals.push(`${p} is outside ${cacheDir}; refusing to delete it`);
    }
  }
  return plan;
}

// ---- The in-game addon ----

export const ADDON_NAME = "WoWForeverMCP";

/** Where WoW: Forever loads the addon from. */
export const addonTarget = (wowDir: string) => join(wowDir, "_forever_", "Interface", "AddOns", ADDON_NAME);

/** Where the game saves the addon's scans, one file per account folder (for messages). */
export const savedVariablesGlob = (wowDir: string) =>
  join(wowDir, "_forever_", "WTF", "Account", "*", "SavedVariables", `${ADDON_NAME}.lua`);

export type AddonInstallPlan = { ok: true; target: string } | { ok: false; message: string };

/** The addon goes into `<wowDir>/_forever_`; without that folder there is no WoW: Forever install there. */
export function planAddonInstall(wowDir: string, exists: (p: string) => boolean): AddonInstallPlan {
  if (!wowDir) return { ok: false, message: "No World of Warcraft folder is known here: set WOW_DIR in .env to it." };
  const forever = join(wowDir, "_forever_");
  if (!exists(forever)) {
    return { ok: false, message: `No WoW: Forever install found (${forever} doesn't exist): set WOW_DIR in .env to your World of Warcraft folder.` };
  }
  return { ok: true, target: addonTarget(wowDir) };
}

// ---- CLI ----

export const currentPlatform = (): Platform =>
  process.platform === "win32" || process.platform === "darwin" ? process.platform : "linux";

/** Opens the auction DB for a short bookkeeping write (creating it only if `create`). */
export function withStore(dbPath: string, create: boolean, fn: (s: AuctionStore) => void): void {
  if (!create && !existsSync(dbPath)) return;
  const s = new AuctionStore(dbPath);
  try {
    fn(s);
  } finally {
    s.close();
  }
}

function systemRoot(): string {
  return process.env.SystemRoot ?? "C:\\Windows";
}

const show = (c: ScheduleCommand) => `${c.cmd} ${c.args.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;

/** PowerShell's -Command re-parses quotes from the command line; -EncodedCommand passes the script through untouched. */
function spawnArgs(cmd: string, args: string[]): string[] {
  const i = args.indexOf("-Command");
  if (cmd !== "powershell" || i < 0 || i !== args.length - 2) return args;
  return [...args.slice(0, i), "-EncodedCommand", Buffer.from(args[i + 1], "utf16le").toString("base64")];
}

function run(cmd: string, args: string[], input?: string) {
  console.log(`> ${show({ cmd, args })}`);
  const r = spawnSync(cmd, spawnArgs(cmd, args), { encoding: "utf8", input, windowsHide: true });
  if (r.stdout?.trim()) console.log(r.stdout.trim());
  if (r.stderr?.trim()) console.error(r.stderr.trim());
  if (r.error) console.error(`failed to start ${cmd}: ${r.error.message}`);
  console.log(`  exit ${r.status ?? "?"}`);
  return r;
}

const succeeded = (r: { status: number | null; error?: Error }) => r.status === 0 && !r.error;

/** Current crontab text, "" if there is none, or null (after printing why) if it could not be read safely. */
function readCrontab(): string | null {
  const r = spawnSync("crontab", ["-l"], { encoding: "utf8" });
  const kind = classifyCrontabRead(r);
  if (kind === "ok") return r.stdout ?? "";
  if (kind === "empty") return "";
  console.error(`could not read the current crontab (${r.error?.message ?? (r.stderr?.trim() || `exit ${r.status}`)}); refusing to modify it`);
  return null;
}

function doSchedule(platform: Platform, root: string, minutes: number, dbPath: string, dry: boolean): number {
  if (platform === "linux" && (minutes < 1 || minutes > 59)) {
    console.error(`AH_POLL_MINUTES=${minutes} cannot be expressed as a cron "*/N" minute field (needs 1-59); refusing to schedule`);
    return 1;
  }
  const collectJs = join(root, "dist", "collect.js");
  const cmds = scheduleCommands(platform, process.execPath, collectJs, root, homedir(), minutes);
  // Recorded first: the idle countdown starts now, and get_auction_houses reports the job as on.
  if (dry) console.log(`[dry-run] would record the schedule in ${dbPath}`);
  else withStore(dbPath, true, (s) => markScheduled(s, minutes));
  let code = 0;
  for (const c of cmds) {
    if (c.cronLine) {
      let existing = "";
      if (!dry) {
        const cur = readCrontab();
        if (cur === null) return 1;
        existing = cur;
      }
      const next = crontabWith(existing, c.cronLine);
      if (dry) console.log(`[dry-run] would run: ${show(c)} with stdin:\n${next}`);
      else if (!succeeded(run(c.cmd, c.args, next))) code = 1;
      continue;
    }
    if (c.file) {
      console.log(`${dry ? "[dry-run] would write" : "writing"} ${c.file.path}:\n${c.file.content}`);
      if (!dry) {
        mkdirSync(dirname(c.file.path), { recursive: true });
        mkdirSync(join(root, ".cache"), { recursive: true });
        writeFileSync(c.file.path, c.file.content);
      }
    }
    if (dry) console.log(`[dry-run] would run: ${show(c)}${c.ignoreFailure ? " (a failure is ignored)" : ""}`);
    else if (!succeeded(run(c.cmd, c.args)) && !c.ignoreFailure) code = 1;
  }
  if (!dry && code === 0) {
    console.log(`Scheduled: collecting every ${minutes} min via ${collectJs}`);
    console.log(`It switches itself off after ${IDLE_DAYS} days without an auction tool being used. npm run unschedule removes it now.`);
  }
  return code;
}

/** Removes the OS job. Used by `npm run unschedule` and by collect.js when the job has gone unused. */
export function removeSchedule(platform: Platform, dry: boolean): number {
  for (const c of unscheduleCommands(platform, homedir())) {
    if (dry) {
      if (c.cronRemove) console.log(`[dry-run] would run: ${show(c)} with the "${TAG}" line removed from the current crontab`);
      else console.log(`[dry-run] would run: ${show(c)}`);
      if (c.removeFile) console.log(`[dry-run] would delete ${c.removeFile}`);
      continue;
    }
    if (c.cronRemove) {
      const cur = readCrontab();
      if (cur === null) return 1;
      if (!cur.includes(TAG)) return (console.log("nothing scheduled"), 0);
      if (!succeeded(run(c.cmd, c.args, crontabWithout(cur)))) return (console.error("failed to update the crontab"), 1);
    } else if (c.removeFile) {
      if (!existsSync(c.removeFile)) return (console.log("nothing scheduled"), 0);
      if (!succeeded(run(c.cmd, c.args))) return (console.error(`launchctl unload failed; leaving ${c.removeFile} in place`), 1);
      rmSync(c.removeFile, { force: true });
    } else if (c.probe) {
      const r = spawnSync(c.cmd, c.args, { encoding: "utf8", windowsHide: true });
      if (!succeeded(r)) return (console.log("nothing scheduled"), 0);
    } else {
      const r = run(c.cmd, c.args);
      const kind = classifySchtasksDelete(r);
      if (kind === "missing") return (console.log("nothing scheduled"), 0);
      if (kind === "fail") return (console.error("failed to delete the scheduled task"), 1);
    }
  }
  if (!dry) console.log("Unscheduled.");
  return 0;
}

function doUnschedule(platform: Platform, dbPath: string, dry: boolean): number {
  const code = removeSchedule(platform, dry);
  if (code === 0 && !dry) {
    try {
      withStore(dbPath, false, (s) => markUnscheduled(s, "manual"));
    } catch (e) {
      console.error(`(could not record the change in ${dbPath}: ${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return code;
}

function sizeOf(p: string): string {
  const s = statSync(p);
  return s.isDirectory() ? "directory" : `${s.size} bytes`;
}

function doReset(dbPath: string, cacheDir: string, all: boolean, dry: boolean): number {
  console.log(`database: ${dbPath}`);
  console.log(`cache dir: ${cacheDir}${all ? " (--all: every entry will be removed)" : ""}`);
  const plan = planReset(dbPath, cacheDir, all);
  if (plan.refusals.length > 0) {
    for (const m of plan.refusals) console.error(m);
    return 1;
  }
  for (const d of plan.deletes) {
    console.log(`${dry ? "[dry-run] would delete" : "deleting"} ${d.path} (${sizeOf(d.path)})`);
    if (!dry) rmSync(d.path, { recursive: d.recursive, force: true });
  }
  const n = plan.deletes.length;
  console.log(n === 0 ? "nothing to delete" : `${dry ? "would delete" : "deleted"} ${n} item(s)`);
  return 0;
}

// ---- Windows: the tray app instead of a scheduled task ----

const appData = () => process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");

/** Runs plain commands in order; returns 1 if one that may not fail did. */
function runAll(cmds: ScheduleCommand[], dry: boolean): number {
  let code = 0;
  for (const c of cmds) {
    if (dry) console.log(`[dry-run] would run: ${show(c)}${c.ignoreFailure ? " (a failure is ignored)" : ""}`);
    else if (!succeeded(run(c.cmd, c.args)) && !c.ignoreFailure) code = 1;
  }
  return code;
}

function launchTray(root: string, dry: boolean): number {
  const code = runAll([trayStartCommand(systemRoot(), process.execPath, root)], dry);
  if (code !== 0) return (console.error("failed to start the tray app"), 1);
  if (!dry) console.log("Started the tray app: look for the gold coin icon by the clock (it may be under the ^ overflow arrow).");
  return 0;
}

const startup = (on: boolean, root: string, dry: boolean) => runAll(startupCommands(on, appData(), process.execPath, root, systemRoot()), dry);

/** Marks a legacy scheduled task as off, if one was recorded as on. */
function forgetLegacyTask(dbPath: string, dry: boolean): void {
  if (dry) return;
  try {
    withStore(dbPath, false, (s) => {
      if (s.getMeta("schedule_state") === "on") markUnscheduled(s, "manual");
    });
  } catch (e) {
    console.error(`(could not record the change in ${dbPath}: ${e instanceof Error ? e.message : String(e)})`);
  }
}

function doScheduleTray(root: string, dry: boolean): number {
  if (startup(true, root, dry) !== 0) return (console.error("could not create the Startup shortcut"), 1);
  if (!dry) console.log(`The tray app now starts with Windows (shortcut: ${trayShortcutPath(appData())}).`);
  return launchTray(root, dry);
}

function doUnscheduleTray(root: string, dbPath: string, dry: boolean): number {
  let code = startup(false, root, dry);
  code |= runAll([quitTrayCommand()], dry);
  code |= removeSchedule("win32", dry); // a Task Scheduler job from an earlier version
  forgetLegacyTask(dbPath, dry);
  if (!dry && code === 0) console.log("The tray app is closed and no longer starts with Windows.");
  return code;
}

/** Called by the tray's Uninstall… item (the tray quits by itself afterwards). */
function doUninstall(root: string, dbPath: string, wowDir: string, deleteData: boolean, dry: boolean): number {
  let code = startup(false, root, dry);
  code |= removeSchedule("win32", dry);
  forgetLegacyTask(dbPath, dry);
  if (wowDir) {
    const addon = addonTarget(wowDir);
    if (existsSync(addon)) {
      if (dry) console.log(`would remove ${addon}`);
      else {
        try {
          rmSync(addon, { recursive: true, force: true });
        } catch (e) {
          console.error(`could not remove ${addon} (${e instanceof Error ? e.message : String(e)}); close the game and delete it by hand`);
          code = 1;
        }
      }
    }
  }
  if (deleteData) {
    try {
      code |= doReset(dbPath, join(root, ".cache"), true, dry);
    } catch (e) {
      console.error(`could not delete all saved data (${e instanceof Error ? e.message : String(e)}); close Claude and run npm run reset-data -- --all`);
      code = 1;
    }
  }
  console.log(uninstallNote(root, wowDir || undefined));
  return code;
}

const readText = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);

/** `set KEY VALUE`: changes one tray setting in .env after validating it like the server would. */
function doSet(root: string, key: string | undefined, value: string | undefined, dry: boolean): number {
  if (!key || value === undefined || !(TRAY_SETTINGS as readonly string[]).includes(key)) {
    console.error(`usage: maintenance set <${TRAY_SETTINGS.join("|")}> <value>`);
    return 1;
  }
  loadAuctionConfig({ [key]: value }, root); // throws with the same message the server would give
  const envPath = join(root, ".env");
  const next = setEnvValue(readText(envPath) ?? "", key as TraySetting, value);
  if (dry) console.log(`[dry-run] would set ${key}=${value} in ${envPath}`);
  else {
    writeFileSync(envPath, next, "utf8");
    console.log(`set ${key}=${value} in ${envPath}`);
  }
  return 0;
}

/** `install-addon`: copies addon/WoWForeverMCP into the game's AddOns folder, replacing an older copy. */
function doInstallAddon(root: string, wowDir: string, dry: boolean): number {
  const plan = planAddonInstall(wowDir, existsSync);
  if (!plan.ok) return (console.error(plan.message), 1);
  const src = join(root, "addon", ADDON_NAME);
  if (!existsSync(src)) return (console.error(`the addon is missing from this folder (${src})`), 1);
  if (dry) {
    console.log(`[dry-run] would copy ${src} to ${plan.target}`);
    return 0;
  }
  rmSync(plan.target, { recursive: true, force: true });
  cpSync(src, plan.target, { recursive: true, force: true });
  console.log(`Installed the ${ADDON_NAME} addon in ${plan.target}`);
  console.log("If WoW is running, quit and restart it so the game loads the new files (/reload is not enough).");
  console.log("In game: open the auction house. Cheapest prices are recorded when another addon scans it, or press Cheapest scan in the WF window.");
  console.log(`Then /wf send or right-click the minimap button. Scans are saved in ${savedVariablesGlob(wowDir)}`);
  return 0;
}

function main(): number {
  const [cmd, ...rest] = process.argv.slice(2);
  const dry = rest.includes("--dry-run");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const platform = currentPlatform();
  const config = () => {
    const envPath = resolve(root, ".env");
    if (existsSync(envPath)) process.loadEnvFile(envPath);
    return loadAuctionConfig(process.env, root);
  };
  try {
    switch (cmd) {
      case "schedule":
        if (platform === "win32") return doScheduleTray(root, dry);
        return doSchedule(platform, root, config().pollMinutes, config().dbPath, dry);
      case "unschedule":
        if (platform === "win32") return doUnscheduleTray(root, config().dbPath, dry);
        return doUnschedule(platform, config().dbPath, dry);
      case "tray":
        if (platform !== "win32") return (console.error("The tray app is Windows-only; use npm run schedule on macOS and Linux."), 1);
        return launchTray(root, dry);
      case "startup":
        if (platform !== "win32" || (rest[0] !== "on" && rest[0] !== "off")) return (console.error("usage (Windows): maintenance startup <on|off>"), 1);
        return startup(rest[0] === "on", root, dry);
      case "uninstall":
        if (platform !== "win32") return (console.error("uninstall is for the Windows tray app; use npm run unschedule on macOS and Linux."), 1);
        return doUninstall(root, config().dbPath, config().wowDir, rest.includes("--delete-data"), dry);
      case "settings":
        // Only the tray settings, never credentials.
        console.log(JSON.stringify({ ...traySettings(readText(join(root, ".env"))), WOW_DIR: config().wowDir })); // WOW_DIR is a path, not a credential
        return 0;
      case "set":
        return doSet(root, rest[0], rest[1], dry);
      case "reset-data":
        return doReset(config().dbPath, join(root, ".cache"), rest.includes("--all"), dry);
      case "install-addon":
        return doInstallAddon(root, config().wowDir, dry);
      default:
        console.error("usage: maintenance <schedule|unschedule|tray|startup <on|off>|uninstall [--delete-data]|reset-data [--all]|install-addon|settings|set <KEY> <VALUE>> [--dry-run]");
        return 1;
    }
  } catch (e) {
    console.error(`maintenance failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
