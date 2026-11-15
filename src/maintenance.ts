#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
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
  if (platform === "win32") {
    const tr = `"${nodePath}" ${NODE_FLAG} "${collectJs}" ${SCHEDULED_FLAG}`;
    // schtasks can't set a description, so a second step adds one (shown in Task Scheduler); its failure is harmless.
    const desc = scheduleDescription(minutes, projectDir).replace(/'/g, "''");
    const ps = `$t = Get-ScheduledTask -TaskName '${TASK}'; $t.Description = '${desc}'; $t | Set-ScheduledTask | Out-Null`;
    return [
      { cmd: "schtasks", args: ["/Create", "/F", "/SC", "MINUTE", "/MO", String(minutes), "/TN", TASK, "/TR", tr] },
      { cmd: "powershell", args: ["-NoProfile", "-NonInteractive", "-Command", ps], ignoreFailure: true },
    ];
  }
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
  if (platform === "win32") return [{ cmd: "schtasks", args: ["/Delete", "/F", "/TN", TASK] }];
  if (platform === "darwin") {
    const path = plistPath(home);
    return [{ cmd: "launchctl", args: ["unload", "-w", path], removeFile: path }];
  }
  return [{ cmd: "crontab", args: ["-"], cronRemove: true }];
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

const show = (c: ScheduleCommand) => `${c.cmd} ${c.args.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;

function run(cmd: string, args: string[], input?: string) {
  console.log(`> ${show({ cmd, args })}`);
  const r = spawnSync(cmd, args, { encoding: "utf8", input });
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
        return doSchedule(platform, root, config().pollMinutes, config().dbPath, dry);
      case "unschedule":
        return doUnschedule(platform, config().dbPath, dry);
      case "settings":
        // Only the tray settings, never credentials.
        console.log(JSON.stringify(traySettings(readText(join(root, ".env")))));
        return 0;
      case "set":
        return doSet(root, rest[0], rest[1], dry);
      case "reset-data":
        return doReset(config().dbPath, join(root, ".cache"), rest.includes("--all"), dry);
      default:
        console.error("usage: maintenance <schedule|unschedule|reset-data [--all]|settings|set <KEY> <VALUE>> [--dry-run]");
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
