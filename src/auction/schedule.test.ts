import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_DAYS, idleDecision, markScheduled, markUnscheduled, noteScheduledRun, noteToolUse, scheduleStatus } from "./schedule.js";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1, 12);
const metaStore = () => {
  const meta = new Map<string, string>();
  return { meta, writes: 0, getMeta: (k: string) => meta.get(k), setMeta(k: string, v: string) { this.writes++; meta.set(k, v); } };
};

test("noteToolUse records the time, at most once an hour", () => {
  const s = metaStore();
  noteToolUse(s, T0);
  noteToolUse(s, T0 + 30 * 60_000);
  assert.equal(s.meta.get("last_tool_use"), String(T0));
  assert.equal(s.writes, 1);
  noteToolUse(s, T0 + 61 * 60_000);
  assert.equal(s.meta.get("last_tool_use"), String(T0 + 61 * 60_000));
});

test("noteToolUse never throws, even if the DB write fails", () => {
  assert.doesNotThrow(() => noteToolUse({ getMeta: () => undefined, setMeta: () => { throw new Error("database is locked"); } }, T0));
});

test(`idleDecision: idle after ${IDLE_DAYS} days counted from the later of the last tool use and scheduling`, () => {
  const s = metaStore();
  markScheduled(s, 15, T0);
  assert.equal(idleDecision(s, T0 + 13 * DAY).idle, false);
  assert.equal(idleDecision(s, T0 + 14 * DAY + 1).idle, true);
  noteToolUse(s, T0 + 10 * DAY);
  const d = idleDecision(s, T0 + 20 * DAY);
  assert.equal(d.idle, false);
  assert.equal(d.offAt, T0 + 24 * DAY);
  assert.equal(idleDecision(s, T0 + 24 * DAY + 1).idle, true);
});

test("idleDecision: a job with no recorded scheduling or use is idle", () => {
  assert.equal(idleDecision(metaStore(), T0).idle, true);
});

test("scheduleStatus: on, with last run and when it switches off", () => {
  const s = metaStore();
  markScheduled(s, 15, T0);
  noteToolUse(s, T0 + DAY);
  noteScheduledRun(s, T0 + DAY + 5 * 60_000);
  const st = scheduleStatus(s, T0 + DAY + 6 * 60_000);
  assert.equal(st.status, "on");
  assert.equal(st.every, "15 min");
  assert.equal(st.last_run, new Date(T0 + DAY + 5 * 60_000).toISOString());
  assert.equal(st.switches_off_if_unused_until, new Date(T0 + 15 * DAY).toISOString());
  assert.equal(st.warning, undefined);
  assert.match(String(st.note), /npm run unschedule/);
});

test("scheduleStatus: on but not run lately gets a warning", () => {
  const s = metaStore();
  markScheduled(s, 15, T0);
  noteScheduledRun(s, T0);
  assert.match(String(scheduleStatus(s, T0 + 3 * 3_600_000).warning), /has not run since/);
  const never = metaStore();
  markScheduled(never, 15, T0);
  assert.equal(scheduleStatus(never, T0 + 10 * 60_000).warning, undefined); // first run not due yet
  assert.match(String(scheduleStatus(never, T0 + 2 * 3_600_000).warning), /has not run yet/);
});

test("scheduleStatus: switched itself off, turned off by hand, never scheduled", () => {
  const s = metaStore();
  markScheduled(s, 15, T0);
  markUnscheduled(s, "idle", T0 + 15 * DAY);
  const idle = scheduleStatus(s, T0 + 16 * DAY);
  assert.equal(idle.status, "off");
  assert.equal(idle.switched_off, new Date(T0 + 15 * DAY).toISOString());
  assert.match(String(idle.note), /switched itself off after 14 days/);
  markScheduled(s, 30, T0 + 17 * DAY);
  assert.equal(scheduleStatus(s, T0 + 17 * DAY).status, "on");
  assert.equal(scheduleStatus(s, T0 + 17 * DAY).every, "30 min");
  markUnscheduled(s, "manual", T0 + 18 * DAY);
  assert.match(String(scheduleStatus(s, T0 + 18 * DAY).note), /^Not scheduled/);
  assert.equal(scheduleStatus(metaStore(), T0).status, "off");
});
