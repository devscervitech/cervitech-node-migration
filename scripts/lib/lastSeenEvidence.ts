/**
 * Pure helpers for the AppUser.lastSeenAt backfill. No database access, so the
 * activity-evidence rules can be tested directly.
 */

/** Keeps only real, valid Date values. */
function validDates(values: readonly unknown[]): Date[] {
  return values.filter((v): v is Date => v instanceof Date && !Number.isNaN(v.getTime()));
}

/**
 * The most recent moment we have evidence the user used the app, or `null`
 * when there is none. Sources: the stored lastSeenAt, last login, registration,
 * newest neck-angle reading (both the NeckAngleRecord collection and the legacy
 * embedded array), and newest goal set.
 *
 * A date in the future (device clock skew, bad legacy data) is clamped to
 * `now`. That reads as "active now", which is the safe direction: the cost is
 * at most one skipped reminder, never an unwanted email.
 */
export function latestActivity(sources: readonly unknown[], now: Date): Date | null {
  const dates = validDates(sources);
  if (dates.length === 0) return null;
  const latest = Math.max(...dates.map((d) => d.getTime()));
  return new Date(Math.min(latest, now.getTime()));
}

/** Builds a lookup from `{ _id, last }` group rows keyed by the stringified user id. */
export function latestByUser(rows: ReadonlyArray<{ _id: unknown; last: unknown }>): Map<string, Date> {
  const byUser = new Map<string, Date>();
  for (const { _id, last } of rows) {
    if (_id == null || !(last instanceof Date) || Number.isNaN(last.getTime())) continue;
    byUser.set(String(_id), last);
  }
  return byUser;
}
