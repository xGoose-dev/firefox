import { CronExpressionParser } from "cron-parser";

export function nextScheduledRun(cron: string, timezone: string, after: number): number {
  if (cron.split(/\s+/).length !== 5 || !/^[\dA-Za-z*/,\s-]+$/.test(cron) || /\bH\b/i.test(cron)) {
    throw new Error("Use a five-field cron expression, for example 0 9 * * MON-FRI.");
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new Error("Use a valid time zone, for example America/Chicago.");
  }
  try {
    return CronExpressionParser.parse(cron, { tz: timezone, currentDate: after }).next().getTime();
  } catch {
    throw new Error("This cron expression has no valid next run. Check its fields.");
  }
}
