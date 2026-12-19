import assert from "node:assert/strict";
import { test } from "node:test";
import { nextScheduledRun } from "../apps/firefox/src/background/scheduledCron";
import { scheduledTimeZoneOverride } from "../apps/firefox/src/shared/scheduledTimeZone";

const next = (cron: string, date: string, zone = "America/Chicago") =>
  new Date(nextScheduledRun(cron, zone, Date.parse(date))).toISOString();

test("computes the next cron occurrence in the saved time zone across daylight saving", () => {
  assert.equal(next("0 9 * * MON-FRI", "2026-03-06T15:00:00Z"), "2026-03-09T14:00:00.000Z");
  assert.equal(next("*/15 * * * *", "2026-12-07T16:15:20Z"), "2026-12-07T16:30:00.000Z");
  assert.equal(next("0 9 13 * FRI", "2026-12-10T15:00:00Z"), "2026-12-11T15:00:00.000Z");
});

test("rejects invalid cron fields, impossible occurrences and invalid time zones", () => {
  for (const cron of ["@daily", "* * * * * *", "61 * * * *", "0 0 31 FEB *", "H 9 * * *"]) {
    assert.throws(() => next(cron, "2026-12-07T16:00:00Z"), /cron expression/);
  }
  assert.throws(() => next("0 9 * * *", "2026-12-07T16:00:00Z", "Invalid/Zone"), /valid time zone/);
});

test("uses an Agent time-zone override only when the user names a time zone", () => {
  assert.equal(scheduledTimeZoneOverride("每天下午两点看美卡论坛", "Asia/Shanghai"), undefined);
  assert.equal(scheduledTimeZoneOverride("Every day at 2 pm, check Beijing news", "Asia/Shanghai"), undefined);
  assert.equal(scheduledTimeZoneOverride(undefined, "Asia/Shanghai"), undefined);
  assert.equal(scheduledTimeZoneOverride("每天下午两点，按北京时间"), "Asia/Shanghai");
  assert.equal(scheduledTimeZoneOverride("每天下午两点，按北京时间", "America/Chicago"), "Asia/Shanghai");
  assert.equal(scheduledTimeZoneOverride("Run at 2 pm in Europe/London", "Asia/Shanghai"), "Europe/London");
  assert.equal(scheduledTimeZoneOverride("Every day at noon Toronto time", "America/Toronto"), "America/Toronto");
  assert.equal(scheduledTimeZoneOverride("Every day at 3 pm, UTC+05:30", "Asia/Kolkata"), "+05:30");
  assert.equal(scheduledTimeZoneOverride("At 2 pm UTC−8", "America/Chicago"), "-08:00");
  assert.equal(scheduledTimeZoneOverride("把任务改成浏览器本地时间", "Asia/Shanghai"), Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(scheduledTimeZoneOverride("每天到 https://example.com/，北京时间 9 点提醒", "Asia/Shanghai"), "Asia/Shanghai");
  assert.equal(scheduledTimeZoneOverride("Read https://example.com/Asia/Shanghai at 2 pm", "Asia/Shanghai"), undefined);
});
