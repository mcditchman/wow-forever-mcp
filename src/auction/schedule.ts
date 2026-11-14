/**
 * Bookkeeping for the always-on scheduled job (`npm run schedule`), kept in the auction DB's meta table:
 * when an auction tool was last used, whether the job is on, and when it last ran. The scheduled job
 * switches itself off after IDLE_DAYS without an auction tool being used, so it can't be forgotten.
 */
export const IDLE_DAYS = 14;
const DAY = 86_400_000;
const TOUCH_EVERY_MS = 3_600_000;

export interface MetaStore {
  getMeta(k: string): string | undefined;
  setMeta(k: string, v: string): void;
}

const num = (s: MetaStore, k: string): number | undefined => {
  const v = Number(s.getMeta(k));
  return s.getMeta(k) !== undefined && Number.isFinite(v) ? v : undefined;
};
const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

/** Called on every auction tool call. Writes at most once an hour and never throws. */
export function noteToolUse(store: MetaStore, nowMs: number = Date.now()): void {
  try {
    const last = num(store, "last_tool_use");
    if (last === undefined || nowMs - last >= TOUCH_EVERY_MS || nowMs < last) store.setMeta("last_tool_use", String(nowMs));
  } catch {
    /* usage tracking must never break a tool */
  }
}

export function markScheduled(store: MetaStore, minutes: number, nowMs: number = Date.now()): void {
  store.setMeta("schedule_state", "on");
  store.setMeta("schedule_minutes", String(minutes));
  store.setMeta("scheduled_at", String(nowMs));
  store.setMeta("schedule_changed_at", String(nowMs));
}

export function markUnscheduled(store: MetaStore, how: "manual" | "idle", nowMs: number = Date.now()): void {
  store.setMeta("schedule_state", how === "idle" ? "idle-off" : "off");
  store.setMeta("schedule_changed_at", String(nowMs));
}

export function noteScheduledRun(store: MetaStore, nowMs: number = Date.now()): void {
  store.setMeta("schedule_last_run", String(nowMs));
}

/** Idle once IDLE_DAYS have passed since the later of the last auction tool use and the scheduling. */
export function idleDecision(store: MetaStore, nowMs: number = Date.now()): { idle: boolean; offAt: number } {
  const since = Math.max(num(store, "last_tool_use") ?? 0, num(store, "scheduled_at") ?? 0);
  const offAt = since + IDLE_DAYS * DAY;
  return { idle: nowMs > offAt, offAt };
}

/** The `background_job` block of get_auction_houses. */
export function scheduleStatus(store: MetaStore, nowMs: number = Date.now()): Record<string, unknown> {
  const state = store.getMeta("schedule_state");
  if (state === "on") {
    const minutes = num(store, "schedule_minutes") ?? 15;
    const lastRun = num(store, "schedule_last_run");
    const scheduledAt = num(store, "scheduled_at") ?? nowMs;
    const overdue = Math.max(3 * minutes * 60_000, 3_600_000); // a few missed runs, at least an hour
    const out: Record<string, unknown> = {
      status: "on",
      every: `${minutes} min`,
      last_run: iso(lastRun),
      switches_off_if_unused_until: iso(idleDecision(store, nowMs).offAt),
      note: `A scheduled job collects prices even when Claude is closed. It switches itself off after ${IDLE_DAYS} days without an auction tool being used. Turn it off now with: npm run unschedule`,
    };
    if (lastRun === undefined && nowMs - scheduledAt > overdue) {
      out.warning = `has not run yet (scheduled ${iso(scheduledAt)}); the task may have been removed outside npm run unschedule`;
    } else if (lastRun !== undefined && nowMs - lastRun > overdue) {
      out.warning = `has not run since ${iso(lastRun)}; the computer may have been off or asleep, or the task was removed outside npm run unschedule`;
    }
    return out;
  }
  if (state === "idle-off") {
    return {
      status: "off",
      switched_off: iso(num(store, "schedule_changed_at")),
      note: `The scheduled job switched itself off after ${IDLE_DAYS} days without an auction tool being used. Prices are collected only while this server runs; npm run schedule turns it back on.`,
    };
  }
  return {
    status: "off",
    note: "Not scheduled: prices are collected only while this server runs. npm run schedule collects even when Claude is closed.",
  };
}
