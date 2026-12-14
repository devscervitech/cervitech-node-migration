/**
 * Schedule math for the monthly reminder catch-up gate.
 *
 * Live scheduling stays on `node-cron` (see monthlyReminder.job.ts); that package
 * fires a callback on a cron expression but exposes no "when does this next fire?"
 * API. The boot catch-up needs exactly that: the first instant the schedule fires
 * within the current UTC month, so it can refuse to run before the month's
 * scheduled time has passed. The `cron` package (already a dependency) provides
 * `CronTime.getNextDateFrom`, so we use it here purely for date arithmetic. Both
 * packages parse the same standard 5-field expression identically, so the instant
 * computed here matches when the live `node-cron` schedule actually fires.
 *
 * This module is pure: no database access, no I/O, no side effects.
 */
import { CronTime } from 'cron';

export const DEFAULT_REMINDER_SCHEDULE = '0 9 14 * *'; // 14th of every month at 09:00 UTC

/**
 * Returns `expr` (trimmed) when it is a non-empty, valid cron expression, otherwise
 * falls back to {@link DEFAULT_REMINDER_SCHEDULE}. Validity is checked by attempting
 * to construct a `CronTime` and treating any throw as invalid.
 */
export function resolveReminderSchedule(expr?: string): string {
  const trimmed = expr?.trim();
  if (!trimmed) {
    return DEFAULT_REMINDER_SCHEDULE;
  }

  try {
    // Constructing CronTime parses the expression; an invalid one throws.
    new CronTime(trimmed, 'UTC');
    return trimmed;
  } catch {
    return DEFAULT_REMINDER_SCHEDULE;
  }
}

/**
 * The first instant (UTC) at which `schedule` fires within the same UTC calendar
 * month as `now`, or `null` if it never fires that month (e.g. `0 9 31 * *` in
 * February) or if `schedule` cannot be parsed.
 *
 * Assumes a valid expression; a parse failure is treated as "no instant" (null)
 * so a bad expression can never crash the catch-up gate.
 */
export function firstScheduledInstantOfMonth(now: Date, schedule: string): Date | null {
  const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);

  let next: Date;
  try {
    // getNextDateFrom finds the first fire strictly after `start`; starting one
    // millisecond before the month boundary includes a fire at the very start.
    next = new CronTime(schedule, 'UTC')
      .getNextDateFrom(new Date(monthStartMs - 1), 'UTC')
      .toJSDate();
  } catch {
    return null;
  }

  const sameMonth =
    next.getUTCFullYear() === now.getUTCFullYear() &&
    next.getUTCMonth() === now.getUTCMonth();

  return sameMonth ? next : null;
}

/**
 * True iff this month's first scheduled instant exists and is at or before `now`.
 * A parse failure yields `false` so the gate stays closed on a bad expression.
 */
export function scheduledTimeHasPassed(now: Date, schedule: string): boolean {
  const instant = firstScheduledInstantOfMonth(now, schedule);
  return instant !== null && instant.getTime() <= now.getTime();
}
