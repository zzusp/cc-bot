import { CronExpressionParser } from "cron-parser";
import type { ScheduleRecurrence } from "./types.ts";

// The ledger polls at minute granularity. Cron uses a wall clock; interval
// uses elapsed minutes. Both are evaluated from the persisted occurrence.
export function nextScheduleTime(recurrence: ScheduleRecurrence, after: string, anchor = after, id = ""): string {
  if (recurrence.kind === "cron") {
    if (recurrence.expression.trim().split(/\s+/).length !== 5)
      throw new Error("Cron requires five fields (minute hour day month weekday).");
    return CronExpressionParser.parse(recurrence.expression, {
      currentDate: after, tz: recurrence.timezone, hashSeed: id
    }).next().toISOString()!;
  }
  if (!Number.isSafeInteger(recurrence.minutes) || recurrence.minutes < 1)
    throw new Error("Interval must be a positive whole number of minutes.");
  const period = recurrence.minutes * 60_000;
  const start = Date.parse(anchor);
  return new Date(start + Math.max(1, Math.floor((Date.parse(after) - start) / period) + 1) * period).toISOString();
}

// Present common plans in everyday language while keeping arbitrary Cron
// expressions exact. The timezone remains visible for wall-clock schedules.
export function scheduleSummary(recurrence?: ScheduleRecurrence): string {
  if (!recurrence) return "单次";
  if (recurrence.kind === "interval") {
    const n = recurrence.minutes;
    if (n % 10080 === 0) return `每 ${n / 10080} 周`;
    if (n % 1440 === 0) return `每 ${n / 1440} 天`;
    if (n % 60 === 0) return `每 ${n / 60} 小时`;
    return `每 ${n} 分钟`;
  }
  const [minute, hour, day, month, weekday] = recurrence.expression.trim().split(/\s+/);
  const time = /^\d+$/.test(minute) && /^\d+$/.test(hour) ? hour.padStart(2,"0") + ":" + minute.padStart(2,"0") : undefined;
  const zone = recurrence.timezone;
  if (time && month === "*") {
    if (day === "*" && weekday === "*") return `每天 ${time} · ${zone}`;
    if (day === "*" && weekday === "1-5") return `周一至周五 ${time} · ${zone}`;
    if (day === "*" && /^[0-7]$/.test(weekday)) return `每周${"日一二三四五六日"[Number(weekday)]} ${time} · ${zone}`;
    if (/^\d+$/.test(day) && weekday === "*") return `每月 ${day} 日 ${time} · ${zone}`;
  }
  return `Cron ${recurrence.expression} · ${zone}`;
}
