# Tray Companion (Windows) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Windows, a tray icon replaces the hidden Task Scheduler job. It collects auction prices while it runs, shows when it last updated, and can update, change settings and uninstall from its menu.

**Architecture:**
- A thin PowerShell 5.1 WinForms script (`tray/tray.ps1`) draws the icon and menu, and runs a timer.
- On each tick it starts one-shot `node dist/collect.js --tray` runs.
- Everything with logic lives in TypeScript and is tested with `node:test`: heartbeat and status, the server stand-down, `.env` editing, the startup shortcut and uninstall.
- The tray reaches that logic through `node dist/maintenance.js …` subcommands.
- The tray and the MCP server coordinate through meta keys in the auction DB.

**Tech Stack:** TypeScript ESM on Node ≥ 22.13 (`node:sqlite`, `node:test`), Windows PowerShell 5.1 with `System.Windows.Forms`/`System.Drawing`, and WScript.Shell COM for the `.lnk`.

**Spec:** `docs/superpowers/specs/2026-11-14-tray-companion-design.md`

## Global Constraints

- Windows 10/11 with built-in Windows PowerShell 5.1. No modules, downloads or admin rights.
- Launching uses `-ExecutionPolicy Bypass` for that process only. No system setting is changed.
- Node ≥ 22.13, as now. No new npm dependencies.
- macOS and Linux behaviour of `npm run schedule` / `unschedule` (launchd/cron, `--scheduled`, the 14-day switch-off) is unchanged.
- Blizzard credentials are never read, shown or logged by the tray, and the `settings` command never prints them.
- `.env` is written as UTF-8 without a BOM, changing only the one key.
- No console window flashes on an update.
- Tests and verification must not create a real Startup shortcut or start the real tray without the user's explicit OK. Use `--dry-run` and temp folders.
- Commit attribution line: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. The author is the repo's configured noreply identity. Never stage `.env`.

## Review Focus

1. **A `.env` edited in Notepad has CRLF line endings.** `set` keeps CRLF throughout and doesn't produce mixed endings. Covered in Task 3.
2. **A `.env` saved with a UTF-8 BOM.** The key on the first line is still found, and the output has no BOM. Covered in Task 3.
3. **A project path with spaces and an apostrophe** (`C:\Bob's Games\wow`). It ends up correctly quoted in the shortcut and the PowerShell command. Covered in Task 4.
4. **A heartbeat dated in the future** (clock changed) or from a tray that died long ago. Neither counts as active, so the server keeps collecting. Covered in Task 1.
5. **No `.env` at all.** `set` creates it with just that key, and `settings` reports defaults. Covered in Task 3.

---

### Task 1: Tray bookkeeping, status and stand-down (pure module)

**Files:**
- Create: `src/auction/tray.ts`
- Test: `src/auction/tray.test.ts`

**Interfaces:**
- Consumes:
  - `MetaStore` and `scheduleStatus(store, nowMs)` from `src/auction/schedule.ts`;
  - `CollectResult` from `src/auction/collector.ts`.
- Produces:
  - `export const TRAY_GRACE_MS = 5 * 60_000`
  - `export interface TraySummary { finishedAt: string; newest: string | null; new: number; unchanged: number; errors: number; error: string | null }`
  - `export function noteTrayRunStart(store: MetaStore, minutes: number, nowMs?: number): void`. Writes `tray_last_run` and `tray_interval`, and deletes nothing.
  - `export function noteTrayRunEnd(store: MetaStore, s: TraySummary): void`. Writes:
    - `tray_last_ok` (`"1"` if `s.new + s.unchanged > 0` or `s.errors === 0`, else `"0"`);
    - `tray_last_error` (`s.error ?? ""`);
    - `tray_finished_at` (ms);
    - `tray_newest` (ms, or `""`).
  - `export function trayFresh(store: MetaStore, nowMs?: number): boolean`. True when `tray_last_run` lies in `[now − (2 × tray_interval min + TRAY_GRACE_MS), now + TRAY_GRACE_MS]`.
  - `export function trayActive(store: MetaStore, nowMs?: number): boolean`, meaning `trayFresh && tray_last_ok !== "0"`. An unset value counts as ok, because the first run is still in flight.
  - `export function withTrayStandDown(store: MetaStore, run: () => Promise<unknown>, log: (m: string) => void, now?: () => number): () => Promise<unknown>`
  - `export function traySummary(results: CollectResult[], newestMs: number | undefined, finishedMs: number): TraySummary`. `duplicate` counts as `unchanged`, and `error` is the first error message.
  - `export function trayStatus(store: MetaStore, nowMs?: number): Record<string, unknown>`
  - `export function backgroundJobStatus(platform: NodeJS.Platform, store: MetaStore, nowMs?: number): Record<string, unknown>`. `win32` returns `trayStatus`; anything else returns `scheduleStatus`.
  - `export function rotateLog(path: string, maxBytes?: number): void`. The default is `1_000_000`. If the file is bigger, it is renamed to `${path}.1`, replacing any old one. A missing file is a no-op.

- [ ] **Step 1: Write the failing tests** in `src/auction/tray.test.ts`, reusing the in-memory `metaStore()` helper pattern from `schedule.test.ts`:

```ts
test("trayFresh: within 2×interval+5 min, not stale, not far future", () => {
  const s = metaStore(); noteTrayRunStart(s, 15, T0);
  assert.equal(trayFresh(s, T0 + 35 * MIN - 1), true);
  assert.equal(trayFresh(s, T0 + 35 * MIN + 1), false);
  assert.equal(trayFresh(s, T0 - 6 * MIN), false); // heartbeat 6 min in the future
  assert.equal(trayFresh(metaStore(), T0), false);
});
test("trayActive: a run where everything failed doesn't stand the server down", () => {
  const s = metaStore(); noteTrayRunStart(s, 15, T0);
  assert.equal(trayActive(s, T0 + MIN), true); // first run in flight
  noteTrayRunEnd(s, traySummary([{ house: 1, endpoint: "main", status: "error", error: "401" }], undefined, T0 + MIN));
  assert.equal(trayActive(s, T0 + 2 * MIN), false);
  noteTrayRunEnd(s, traySummary([{ house: 1, endpoint: "main", status: "unchanged" }], T0, T0 + 3 * MIN));
  assert.equal(trayActive(s, T0 + 4 * MIN), true);
});
test("withTrayStandDown skips while the tray is active, logs once per stretch, resumes", async () => { /* run counter; active → 0 calls and 1 log over 2 ticks; heartbeat stale → run called */ });
test("traySummary counts duplicate as unchanged and keeps the first error", () => {
  const r = traySummary([{ house: 1, endpoint: "main", status: "new" }, { house: 1, endpoint: "commodities", status: "duplicate" },
    { house: 2, endpoint: "main", status: "error", error: "a" }, { house: 2, endpoint: "commodities", status: "error", error: "b" }], T0, T0 + 1000);
  assert.deepEqual(r, { finishedAt: new Date(T0 + 1000).toISOString(), newest: new Date(T0).toISOString(), new: 1, unchanged: 1, errors: 2, error: "a" });
});
test("backgroundJobStatus: win32 reports the tray, others the schedule", () => {
  const s = metaStore();
  assert.equal(backgroundJobStatus("linux", s, T0).note, scheduleStatus(s, T0).note);
  const off = backgroundJobStatus("win32", s, T0);
  assert.equal(off.status, "off"); assert.match(String(off.note), /npm run tray/);
  noteTrayRunStart(s, 15, T0);
  const on = backgroundJobStatus("win32", s, T0 + MIN);
  assert.equal(on.status, "on"); assert.equal(on.via, "tray app"); assert.equal(on.every, "15 min");
  s.setMeta("schedule_state", "on");
  assert.match(String(backgroundJobStatus("win32", s, T0 + MIN).legacy_task), /npm run unschedule/);
});
test("rotateLog renames an oversized log and ignores a missing one", () => { /* tmp dir; 11-byte file with maxBytes 10 → .1 exists, original gone; missing path → no throw */ });
```

- [ ] **Step 2: Run them to make sure they fail.** Run `npm test`. Expected: compile error because `./tray.js` can't be found.

- [ ] **Step 3: Implement `src/auction/tray.ts`** with the signatures above. The `trayStatus` fields:
  - **On:** `{ status: "on", via: "tray app", every: "<n> min", last_check: iso(tray_finished_at), newest_prices: iso(tray_newest), last_error?: string (only when tray_last_ok === "0"), note: "The WoW Forever tray app (icon by the clock) collects prices while it runs. Quit it from its menu to stop." }`
  - **Off:** `{ status: "off", note: "The tray app isn't running: prices are collected only while this server runs. Start it with npm run tray, or npm run schedule to also start it with Windows." }`
  - **Legacy:** add `legacy_task: "An old Task Scheduler job from an earlier version may still exist; npm run unschedule removes it."` whenever `schedule_state === "on"`.

- [ ] **Step 4: Run the tests to make sure they pass.** Run `npm test`. Expected: all pass.

- [ ] **Step 5: Commit.** `git add src/auction/tray.ts src/auction/tray.test.ts`, then `git commit -m "Add tray heartbeat, status and server stand-down logic"`.

### Task 2: Wire the tray logic into collect, the server and get_auction_houses

**Files:**
- Modify: `src/collect.ts`, `src/index.ts:454-495`, `src/auction/tools.ts:13,376` (deps type and `get_auction_houses`)
- Test: `src/auction/tools.test.ts`

**Interfaces:**
- Consumes: everything from Task 1, plus `AuctionStore.lastSnapshot(house): number | undefined`.
- Produces:
  - `collect.js --tray` contract:
    - Before anything else, including the credentials check, `console.error` is redirected to append to `<root>/.cache/collect.log`. `rotateLog` runs first, and each line gets an ISO timestamp prefix.
    - `noteTrayRunStart(store, cfg.pollMinutes)` runs before collecting.
    - On finishing, it calls `noteTrayRunEnd`, then prints exactly one line to stdout: `JSON.stringify(TraySummary)`.
    - It exits 1 when all results are errors or the run throws. A thrown run still records and prints a summary with `errors: 1` and the message.
    - Nothing else is written to stdout in `--tray` mode.
  - `registerAuctionTools` deps gain an optional `platform?: NodeJS.Platform`, defaulting to `process.platform`.

- [ ] **Step 1: Write the failing test.**
  - In `tools.test.ts`, pass `platform: "linux"` to the existing `registerAuctionTools` test, so it keeps asserting `/^Not scheduled/` on any OS.
  - Add a case with `platform: "win32"` that asserts `background_job.status === "off"` and that the note matches `/npm run tray/`.

- [ ] **Step 2: Run it to make sure it fails.** Run `npm test`. Expected: the win32 case fails because the note doesn't match.

- [ ] **Step 3: Implement.**
  - In `tools.ts`, replace `scheduleStatus(store, now)` with `backgroundJobStatus(deps.platform ?? process.platform, store, now)`.
  - In `index.ts`, hoist the auction `store` so the collector block can reach it, and pass `withTrayStandDown(store, () => collector.run(), (m) => console.error(`[wow-forever-mcp] ${m}`))` to `startCollector`.
    - The log message on standing down is `auction collector paused: the tray app is collecting`.
    - The log message on resuming is `auction collector resumed`.
  - In `collect.ts`:
    - add the `--tray` branch per the contract above;
    - compute `newest` as the max of `store.lastSnapshot(id)` over the resolved house ids (`run()` must return those ids along with the results);
    - make sure `--tray` never enters the `--scheduled` idle branch.

- [ ] **Step 4: Run the tests to make sure they pass.** `npm test` should pass. Then check it end to end on a DB copy:
  - Run `AH_DB_PATH=<scratch copy> node dist/collect.js --tray`.
  - Expected: one JSON line on stdout, lines appended to `.cache/collect.log`, and `tray_last_run` set in the copy.

- [ ] **Step 5: Commit.** Message: `"Collect in tray mode and stand the server collector down while the tray runs"`.

### Task 3: `.env` editing and the settings commands

**Files:**
- Create: `src/envfile.ts`, `src/envfile.test.ts`
- Modify: `src/maintenance.ts` (CLI `settings` and `set`)

**Interfaces:**
- Produces:
  - `export const TRAY_SETTINGS = ["AH_POLL_MINUTES", "AH_HOUSES"] as const; export type TraySetting = (typeof TRAY_SETTINGS)[number]`
  - `export function readEnvValue(text: string, key: string): string | undefined`. Reads the last active `KEY=value` line, ignores a leading BOM, and strips matching surrounding quotes.
  - `export function setEnvValue(text: string, key: string, value: string): string`. How it edits:
    - It replaces every active `KEY=` line. The first is replaced in place and later ones are removed.
    - If there is no active line, it replaces the first commented `# KEY=` line.
    - Otherwise it appends the key.
    - It keeps the file's dominant line ending (CRLF if any line has one) and drops a BOM.
  - `export function traySettings(text: string | undefined): Record<TraySetting, string>`. Returns the effective raw values, with defaults `"15"` and `"auto"`.
  - CLI `maintenance.js settings` prints `JSON.stringify(traySettings(envText))`, and nothing else, ever.
  - CLI `maintenance.js set <KEY> <VALUE> [--dry-run]`:
    - It refuses keys not in `TRAY_SETTINGS` (exit 1).
    - It validates with `loadAuctionConfig({ [KEY]: VALUE }, root)` and exits 1 with that error message if the value is invalid.
    - It writes `.env` with `writeFileSync(path, text, "utf8")`, which adds no BOM.

- [ ] **Step 1: Write the failing tests:**

```ts
test("setEnvValue replaces in place and keeps other lines", () =>
  assert.equal(setEnvValue("A=1\nAH_POLL_MINUTES=15\n# c\n", "AH_POLL_MINUTES", "30"), "A=1\nAH_POLL_MINUTES=30\n# c\n"));
test("setEnvValue replaces a commented-out line, else appends", () => {
  assert.equal(setEnvValue("# AH_HOUSES=auto\nB=2\n", "AH_HOUSES", "all"), "AH_HOUSES=all\nB=2\n");
  assert.equal(setEnvValue("B=2", "AH_HOUSES", "all"), "B=2\nAH_HOUSES=all\n");
  assert.equal(setEnvValue("", "AH_HOUSES", "all"), "AH_HOUSES=all\n");
});
test("setEnvValue keeps CRLF and drops a BOM", () =>
  assert.equal(setEnvValue("\uFEFFAH_POLL_MINUTES=15\r\nX=1\r\n", "AH_POLL_MINUTES", "5"), "AH_POLL_MINUTES=5\r\nX=1\r\n"));
test("setEnvValue removes duplicate active lines after the first", () =>
  assert.equal(setEnvValue("K=1\nK=2\n", "K", "3"), "K=3\n"));
test("readEnvValue sees past a BOM and quotes", () => {
  assert.equal(readEnvValue("\uFEFFAH_HOUSES=\"all\"\n", "AH_HOUSES"), "all");
  assert.equal(readEnvValue("# AH_HOUSES=all\n", "AH_HOUSES"), undefined);
});
test("traySettings never includes other keys and fills defaults", () => {
  assert.deepEqual(traySettings(undefined), { AH_POLL_MINUTES: "15", AH_HOUSES: "auto" });
  assert.deepEqual(Object.keys(traySettings("BLIZZARD_CLIENT_SECRET=s\nAH_HOUSES=all\n")).sort(), ["AH_HOUSES", "AH_POLL_MINUTES"]);
});
```

- [ ] **Step 2: Run them to make sure they fail.** Run `npm test`. Expected: `./envfile.js` can't be found.
- [ ] **Step 3: Implement** `src/envfile.ts` and the two CLI subcommands, and add them to the usage line.
- [ ] **Step 4: Run the tests to make sure they pass.** Then verify:
  - `node dist/maintenance.js set AH_POLL_MINUTES 0 --dry-run` exits 1 with the `config.ts` range message.
  - `node dist/maintenance.js settings` prints only the two keys.
- [ ] **Step 5: Commit.** Message: `"Add .env editing and settings commands for the tray"`.

### Task 4: Windows setup: startup shortcut, launch, schedule/unschedule and uninstall

**Files:**
- Modify: `src/maintenance.ts`, `src/maintenance.test.ts`, `package.json` (scripts)

**Interfaces:**
- Consumes: `removeSchedule`, `planReset`, `withStore`, `markUnscheduled` and `ScheduleCommand` (all existing).
- Produces:
  - `export const TRAY_SHORTCUT = "WoW Forever prices.lnk"; export const TRAY_QUIT_EVENT = "Local\\WoWForeverTrayQuit"`
  - `export function trayShortcutPath(appData: string): string`. Uses `path.win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", TRAY_SHORTCUT)`.
  - `export function trayLaunchArgs(nodePath: string, projectDir: string): string[]` returns `["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", path.win32.join(projectDir, "tray", "tray.ps1"), "-Node", nodePath, "-Root", projectDir]`.
  - `export function startupCommands(on: boolean, appData: string, nodePath: string, projectDir: string): ScheduleCommand[]`:
    - It returns one `powershell -NoProfile -NonInteractive -Command <ps>` command.
    - **On:** creates the `.lnk` with `WScript.Shell`. TargetPath is `powershell.exe`, Arguments is `trayLaunchArgs` joined with each element double-quoted, WorkingDirectory is `projectDir`, WindowStyle is `7`, and Description is `"WoW Forever MCP: collects auction prices while this tray icon runs"`.
    - **Off:** `Remove-Item -LiteralPath '<lnk>' -ErrorAction SilentlyContinue`.
    - Every single-quoted literal doubles its `'`.
  - `export function quitTrayCommand(): ScheduleCommand`. A PowerShell command that does `[Threading.EventWaitHandle]::OpenExisting('Local\WoWForeverTrayQuit').Set()`, with `ignoreFailure: true` because the tray may not be running.
  - `export function uninstallNote(projectDir: string): string`. It must contain `projectDir`, `claude mcp remove wow-forever` and `claude_desktop_config.json`.
  - CLI changes:
    - **`tray`:** spawns `powershell.exe` with `trayLaunchArgs(process.execPath, root)`, using `{ detached: true, stdio: "ignore", windowsHide: true }` and `unref()`. It isn't allowed on non-win32 (exit 1 with a message saying to use `npm run schedule`).
    - **`startup on|off`.**
    - **`uninstall [--delete-data]`:**
      1. startup off;
      2. `removeSchedule("win32")`, treating "nothing scheduled" as fine;
      3. `markUnscheduled(…, "manual")` if the DB exists;
      4. if `--delete-data`, `planReset(db, .cache, true)` and delete. Refusals abort with exit 1.
      5. print `uninstallNote(root)` as the last stdout block.

      It never signals the tray, because the tray is the caller.
    - **`schedule` on win32:** `startup on`, then launch as `tray` does. No `markScheduled`, no `schtasks`.
    - **`unschedule` on win32:** `startup off`, `quitTrayCommand`, `removeSchedule("win32")`, and `markUnscheduled` only if `schedule_state` was `on`.
    - Every one of these honours `--dry-run` by printing what it would do.
  - Remove the win32 branch of `scheduleCommands`, which includes the `schtasks /Create` and `Set-ScheduledTask` description step. Keep `unscheduleCommands("win32")` (legacy delete).
  - `package.json`: add `"tray": "node --disable-warning=ExperimentalWarning dist/maintenance.js tray"`.

- [ ] **Step 1: Write the failing tests.**
  - Replace the two win32 `scheduleCommands` tests.
  - Add:

```ts
test("trayShortcutPath and trayLaunchArgs", () => {
  assert.equal(trayShortcutPath("C:\\Users\\u\\AppData\\Roaming"), "C:\\Users\\u\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\WoW Forever prices.lnk");
  const a = trayLaunchArgs("C:\\Program Files\\nodejs\\node.exe", "C:\\My Games\\wow");
  assert.deepEqual(a.slice(0, 6), ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File"]);
  assert.equal(a[6], "C:\\My Games\\wow\\tray\\tray.ps1");
});
test("startupCommands escapes an apostrophe path and removes on off", () => {
  const [on] = startupCommands(true, "C:\\A", "C:\\n\\node.exe", "C:\\Bob's Games\\wow");
  const ps = on.args[on.args.length - 1];
  assert.ok(ps.includes("C:\\Bob''s Games\\wow"));
  assert.ok(ps.includes("WScript.Shell"));
  const [off] = startupCommands(false, "C:\\A", "n", "p");
  assert.match(off.args[off.args.length - 1], /Remove-Item -LiteralPath 'C:\\A\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\WoW Forever prices\.lnk'/);
});
test("quitTrayCommand signals the named event and tolerates no tray", () => {
  const c = quitTrayCommand();
  assert.equal(c.ignoreFailure, true);
  assert.ok(c.args[c.args.length - 1].includes("Local\\WoWForeverTrayQuit"));
});
test("uninstallNote names what is left to the user", () => {
  const n = uninstallNote("C:\\wow");
  for (const s of ["C:\\wow", "claude mcp remove wow-forever", "claude_desktop_config.json"]) assert.ok(n.includes(s));
});
test("scheduleCommands has no win32 branch any more", () => assert.throws(() => scheduleCommands("win32", "n", "c", "p", "h", 15)));
```

- [ ] **Step 2: Run them to make sure they fail.** Run `npm test`. Expected: the missing exports fail to compile.
- [ ] **Step 3: Implement.** Make `scheduleCommands` throw `"Windows uses the tray app (npm run tray)"` for win32.
- [ ] **Step 4: Run the tests to make sure they pass.** Then verify with dry runs:
  - `npm run schedule -- --dry-run` prints the shortcut creation and the launch, and no `schtasks /Create`.
  - `npm run unschedule -- --dry-run` prints shortcut removal, the quit signal and `schtasks /Delete`.
  - `node dist/maintenance.js uninstall --delete-data --dry-run` lists the deletions and the note.
- [ ] **Step 5: Commit.** Message: `"Set up the tray app on Windows instead of a scheduled task"`.

### Task 5: The tray script

**Files:**
- Create: `tray/tray.ps1`
- Test: `src/trayScript.test.ts` (parse check, win32 only)

**Interfaces:**
- Consumes:
  - `node dist/collect.js --tray` (Task 2);
  - `maintenance.js settings` / `set` (Task 3);
  - `maintenance.js startup on|off` / `uninstall [--delete-data]` (Task 4);
  - the names `Local\WoWForeverTrayQuit`, `WoW Forever prices.lnk` and `.cache/collect.log`.
- Produces: `tray.ps1 -Node <node.exe> -Root <projectDir>`.

Behaviour:
1. **Single instance.** Creates the named mutex `Local\WoWForeverTray`. If it already exists, the script exits 0 silently.
2. **Quit signal.** Creates the named event `Local\WoWForeverTrayQuit` (auto-reset). A 1 s WinForms timer polls it with `WaitOne(0)` and, when it's set, runs the Quit path.
3. **Icon.** A `NotifyIcon` with an icon drawn at runtime with `System.Drawing` (no asset file). Tooltip and status text both come from the last summary, in the menu's formats.
4. **Menu.** Laid out exactly as in the spec.
   - The status line reads `Last checked HH:mm · newest prices HH:mm`, or `Last check failed HH:mm: <error ≤ 60 chars>`, or `Updating…`.
   - The check marks come from `settings` JSON, which is read at start, after every `set`, and before every run.
   - A value not offered in the submenu is shown as a checked `<value> (from settings file)` entry.
   - After the first successful `set`, a balloon tip says once: `Claude picks this up the next time it starts the server.`
5. **Collecting.**
   - Starts `node --disable-warning=ExperimentalWarning dist\collect.js --tray` through `System.Diagnostics.Process` with `CreateNoWindow = $true`, `UseShellExecute = $false`, `RedirectStandardOutput = $true` and WorkingDirectory `Root`.
   - Runs once at start, then every `AH_POLL_MINUTES`. The timer is reset after an interval `set`.
   - **Update now** is ignored while a run is in flight.
   - On exit it parses the last stdout line as JSON. If the process exited without JSON, the status becomes `Last check failed HH:mm: collector exited <code>, see log`.
6. **Other menu items.**
   - **Edit settings file…** runs `notepad.exe <Root>\.env`.
   - **Open log** opens `.cache\collect.log` in Notepad.
   - **Start with Windows** shows a check if the `.lnk` exists, and runs `startup on|off`.
7. **Uninstall…**
   1. A Yes/No confirmation.
   2. Disable the menu and stop the timers.
   3. Wait up to 60 s for an in-flight collect, then `Kill()` it.
   4. A Yes/No prompt: "Also delete saved price history?"
   5. Run `uninstall` with or without `--delete-data`, and show its stdout in a MessageBox.
   6. Quit.
8. **Quit.** Kills any in-flight collect, hides and disposes the icon, releases the mutex and exits the application loop.
9. All `node` calls from the script use `CreateNoWindow`, so no console flashes.

- [ ] **Step 1: Write the failing test.** `src/trayScript.test.ts` is skipped unless `process.platform === "win32"`.
  - It runs `powershell -NoProfile -Command "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('<abs>\tray\tray.ps1',[ref]$null,[ref]$e); $e.Count"`.
  - It asserts that stdout trims to `"0"`.
  - It asserts that the file contains `Local\WoWForeverTray`, `Local\WoWForeverTrayQuit`, `--tray` and `CreateNoWindow`.
- [ ] **Step 2: Run it to make sure it fails.** Run `npm test`. Expected: the file is missing.
- [ ] **Step 3: Implement** `tray/tray.ps1` per the behaviour list.
- [ ] **Step 4: Run the tests to make sure they pass.** Then stop and ask the user before any real run.
  - With their OK, run `npm run tray`. This starts it without touching startup.
  - Manual checklist:
    - The icon appears and the first update shows a time.
    - No console window flashes.
    - **Update now** works.
    - Changing the interval rewrites `.env` and keeps credentials intact. Check the diff with the values masked.
    - `get_auction_houses` reports `on` in a fresh Claude session.
    - The server log says `paused`.
    - Quit, then confirm the server resumes within about 35 min (or check `trayActive` turns false).
    - `npm run unschedule` closes a running tray.
- [ ] **Step 5: Commit.** Message: `"Add the Windows tray companion script"`.

### Task 6: Docs

**Files:**
- Modify: `README.md` (Tools row for `get_auction_houses`, the Always-on section, Uninstall, scripts list), `docs/superpowers/specs/2026-11-14-auction-house-design.md` (always-on line → pointer to the tray spec)

- [ ] **Step 1:** Rewrite the README's Always-on section as two parts:
  - **Windows: the tray app.** What the icon is, `npm run tray` vs `npm run schedule`, the menu, the server pausing while it runs.
  - **macOS/Linux: launchd/cron.** The existing text, unchanged in substance.
- [ ] **Step 2:** Update Uninstall:
  - On Windows, use the tray's **Uninstall…** item, or `npm run unschedule`, before deleting the folder.
  - Keep the per-OS manual removal commands, adding the Startup-folder shortcut path for Windows.
- [ ] **Step 3:** In the auction-house spec's always-on line, add a one-line pointer to `2026-11-14-tray-companion-design.md`.
- [ ] **Step 4:** Run `npm test` and confirm everything passes.
- [ ] **Step 5: Commit.** Message: `"Document the Windows tray companion"`.
