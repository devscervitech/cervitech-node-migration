/** Longest accepted IANA time-zone name (the longest real ones are ~30 characters). */
export const MAX_TIME_ZONE_LENGTH = 64;

// IANA names are "Area/Location[/Sublocation]" (e.g. "America/Argentina/Salta")
// or a single word such as "UTC". This excludes UTC-offset strings like
// "+01:00", which newer Intl versions also accept but which ignore daylight
// saving time.
const IANA_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9][A-Za-z0-9_+-]*)*$/;

/** True for a time-zone name this runtime's ICU data recognises as IANA. */
export function isIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TIME_ZONE_LENGTH) return false;
  if (!IANA_NAME.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Minutes since local midnight (0–1439) at `instant` in `timeZone`. */
export function localMinutesOfDay(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value);
  return hour * 60 + minute;
}
