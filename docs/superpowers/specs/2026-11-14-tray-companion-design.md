# Tray companion (Windows) — design

## Intent

When prices are collected in the background, the user should be able to see that it's happening. Today, always-on collection is a Task Scheduler job (`npm run schedule`) that can't be seen. The user worried it would be easy to forget. The 14-day switch-off softens that, but doesn't fix it.

The tray companion replaces that job on Windows with a small icon next to the clock:

- If the icon is there, prices are being collected.
- If the icon isn't there, nothing is collected outside Claude.

Prices are still read through the MCP server in chat. The companion only collects them and shows that collection is running.

## Goals

- A tray icon that is the collector. While it runs, it collects every N minutes. Quitting it stops collection.
- It starts at login, and the user can turn that off.
- A menu that shows:
  - when prices were last checked;
  - how new the newest prices are;
  - whether the last check failed.
- An **Update now** item.
- Settings in the menu: update interval, auction houses (Auto/All) and Start with Windows. The rest is behind "Edit settings file…".
- An **Uninstall…** item that undoes everything the companion set up.
- `get_auction_houses` reports the companion: running or not, and when it last updated.
- While the companion is running, the MCP server's own collector stands down, so the same data isn't fetched twice.

## Non-goals

- Showing prices, charts or deals in the companion. That stays in chat.
- Pop-up notifications or price alerts.
- A tray app for macOS or Linux. Those keep `npm run schedule` (launchd/cron), including the 14-day switch-off, unchanged.
- An installer, a packaged exe, or auto-update.

## Anti-goals

These would make it a failure even if it works:

- Anything heavy: a desktop framework such as Electron or Tauri, a new runtime, or a long-lived Node process sitting idle.
- Collecting in the background with no visible icon.
- Blizzard credentials shown or editable in the menu, or written to a log.
- A console window flashing up on every update.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | The tray app is the collector, and it replaces the Windows scheduled task. | One visible thing, with nothing hidden to forget. It doesn't collect while the user is logged out, which barely matters for a game played while logged in. |
| B | The tray app watches the existing scheduled task and can trigger it. | There are still two moving parts, including the hidden job the user was worried about. |

How it's built (Claude's call, accepted by the user):

- A PowerShell 5.1 script using Windows' built-in tray support (`System.Windows.Forms.NotifyIcon`). There is nothing to install, it uses a small amount of memory, and it's Windows-only.
- Electron was rejected: about 150 MB for one menu.
- A Node tray npm package was rejected: those ship prebuilt native binaries and are poorly maintained.

## Design

### Shape: thin PowerShell UI, logic in TypeScript

The PowerShell script only draws the icon and menu, runs a timer and starts Node processes. Anything with logic lives in TypeScript under `src/`, tested with `node:test` like the rest of the project:

- editing `.env`
- removing the schedule
- deleting data
- reading status

The script calls it through `node dist/…` commands. This keeps the untestable part small.

### Collection

- On a timer every `AH_POLL_MINUTES` (default 15), the tray runs a single collect: `node dist/collect.js --tray`, with no console window. It also runs one immediately at start-up, and one on **Update now**.
- Runs never overlap. **Update now** during a run does nothing; the menu shows "Updating…".
- Each run reloads `.env`, as `collect.js` already does. A houses change therefore applies from the next run, without restarting the tray.
- `--tray` makes `collect.js`:
  - record a tray heartbeat in the DB meta table (see stand-down below);
  - print one final JSON summary line on stdout, read by the tray.
- The summary covers:
  - finished-at time;
  - newest snapshot time across tracked houses;
  - counts of new, unchanged and error results;
  - the first error message.
- Output is appended to `.cache/collect.log`. **Open log** opens that file. Its size is capped (exact cap is the builder's call).
- Only one tray instance can run, enforced with a named mutex. Starting a second copy exits quietly.

### Menu

```
WoW Forever prices
Last checked 14:32 · newest prices 14:05
(or: Last check failed 14:32: <short error>)
(or: Updating…)
─────────────
Update now
Settings ▸  Update every ▸  5 / 15 ✓ / 30 / 60 min
            Auction houses ▸  Auto ✓ / All
            Start with Windows ✓
            Edit settings file…
Open log
Uninstall…
Quit
```

- The tooltip repeats the status line.
- If `AH_POLL_MINUTES` or `AH_HOUSES` hold a value not offered in the submenu, such as 20 minutes or a list of house ids, that value is shown as a checked extra entry, for example "20 min (from settings file)". It isn't overwritten until the user picks an entry.
- After a settings change, the menu says once that Claude picks it up the next time it starts the server.

### Settings

- **Update every / Auction houses.** These call a Node command (for example `node dist/maintenance.js set AH_POLL_MINUTES 30`) that rewrites only that key in `.env`:
  - other lines, comments and order are kept;
  - the key is added if missing, and a commented-out line for it is replaced;
  - the file is written as UTF-8 without a BOM;
  - the value is validated with the same rules as `config.ts`.
  - The tray resets its timer after an interval change.
- **Start with Windows.** This creates or deletes a shortcut in the user's Startup folder. The shortcut launches the tray hidden, with the absolute `node.exe` path recorded at install time.
- **Edit settings file…** opens `.env` in Notepad.
- Credentials are never read or shown by the tray.

### The server starts the tray (added 2026-11-15)

- On Windows the MCP server no longer collects by itself. At start it launches the tray; a second tray exits at once (the named mutex), so launching every time is safe.
- The launch goes through WMI (`Win32_Process.Create`), so the tray lives outside Claude's job object and outlives the chat. Start-Process is the fallback if WMI fails.
- Quit stops collecting until the next chat starts the tray, or sign-in with Start with Windows ticked. The user chose this over "stays off until you start it yourself".
- Only if the launch fails does the server collect itself, wrapped in the stand-down below.

### Server stand-down

This now only applies when the server collects as a fallback (above).


- Each `--tray` collect writes these tray-only meta keys at the start of the run, so a long run still counts as alive:
  - `tray_last_run`: the time;
  - `tray_interval`: the minutes from that run's `.env`.
- At the end of the run it writes `tray_last_ok`, which is true if at least one result wasn't an error.
- Before each tick, the MCP server's in-process collector checks two things:
  - is `tray_last_run` within `2 × tray_interval + 5` minutes, using the interval from the latest heartbeat?
  - is `tray_last_ok` true?
- If both hold, it skips that tick and logs once. This is my call.
- If every request in the tray's run failed (bad credentials, outage), the server keeps collecting.
- If the tray quits or dies, the server resumes on its own within that window.
- No PID files or sockets are needed for this.

### No idle switch-off for the tray

The tray collects for as long as it's running. The visible icon replaces the 14-day switch-off, which only exists because a hidden job is easy to forget. The tray never calls `markScheduled`/`markUnscheduled`, and it doesn't use `schedule_state`.

### `get_auction_houses` status

- On Windows, `background_job` describes the tray:
  - `on` when the heartbeat is fresh, with interval, last check, newest prices and, if `tray_last_ok` is false, the last error;
  - otherwise `off`, with a note saying how to start it (`npm run tray`, or Start with Windows).
- On Windows, a `schedule_state` of `on` can only come from a legacy `schtasks` job set up before this change. The status adds a line saying an old scheduled task may still exist, and that `npm run unschedule` removes it.
- macOS and Linux keep the current `scheduleStatus` unchanged. The function is split by platform rather than reused.

### Setup and npm scripts

- `npm run tray` starts the tray now, without touching startup.
- On Windows, `npm run schedule` sets up the tray instead of a scheduled task: it creates the Startup shortcut and launches the tray.
- On Windows, `npm run unschedule`:
  - removes the shortcut;
  - closes a running tray;
  - removes any legacy scheduled task.
- How it closes the tray: the tray waits on a named Win32 event (`Local\WoWForeverTrayQuit`), and `unschedule` signals it. My call; no PID hunting by command line. The tray then finishes or kills its in-flight collect and exits.
- On macOS and Linux, both commands are unchanged.
- The Windows `schtasks` creation path and its PowerShell description step are removed. They never ran for real.
- Removal of an existing `wow-forever-collect` task is kept, so old setups can be cleaned up.
- The `--scheduled` idle logic stays for macOS and Linux. A leftover Windows task would still switch itself off.

### Uninstall…

After a confirmation dialog, Uninstall…:

1. Disables the menu and stops the timer. If a collect is in flight, it waits up to 60 s for it to finish, then kills it, so the database isn't open while it's being deleted. Then it deletes the Startup shortcut.
2. Removes any legacy Task Scheduler job, using the existing `removeSchedule("win32")`.
3. Asks whether to delete saved price history. Yes runs the existing `reset-data` safety logic (`planReset`); no keeps it.
4. Shows a final note listing what is left to the user:
   - delete the project folder;
   - remove the server from Claude, with `claude mcp remove wow-forever`, or the `claude_desktop_config.json` entry.

   The tray then exits.

It does not delete the project folder (it runs from it) or edit Claude's config files.

### Docs

The README's "Always-on" and "Uninstall" sections describe:

- the tray on Windows;
- launchd/cron on macOS and Linux;
- the stand-down.

The auction-house design spec gets a pointer to this doc.

## Constraints

- Windows 10/11 with built-in Windows PowerShell 5.1. No modules, downloads or admin rights.
- Launching uses `-ExecutionPolicy Bypass` for that process only. No system setting is changed.
- Node ≥ 22.13, as now. No new npm dependencies.
- The icon is drawn at runtime or shipped as a small `.ico` in the repo. Builder's call; no external asset downloads.
- Testing must not create a real Startup shortcut or start the real tray at login without the user's explicit OK. Use dry-run modes and temp folders.

## Left to the builder

- The exact JSON shape of the `--tray` summary and the meta keys.
- How the window is hidden (`-WindowStyle Hidden` with a hidden-start shortcut, or a tiny launcher), as long as no console window flashes.
- The icon artwork, and whether the icon changes while updating or after an error.
- The log size cap and its rotation.
- How the menu formats times, for example "14:32 (12 min ago)".
