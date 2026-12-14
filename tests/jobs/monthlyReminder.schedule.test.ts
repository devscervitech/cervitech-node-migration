import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

import {
  firstScheduledInstantOfMonth,
  scheduledTimeHasPassed,
} from '../../src/jobs/monthlyReminder.schedule';

/**
 * Property test for design Correctness Property 1 (schedule gate).
 *
 * For all instants `now` and valid schedules `s`:
 *   scheduledTimeHasPassed(now, s) === (inst !== null && inst <= now)
 * where inst = firstScheduledInstantOfMonth(now, s). Strictly before the
 * month's first scheduled instant the gate is closed; at or after it the gate
 * is open.
 *
 * Validates: Requirements 2.1, 2.2
 */

// Curated valid cron expressions. Every entry fires at least once in every UTC
// month — each day-of-month target is <= 28 (so it exists in February too), and
// the two sub-daily entries fire on day 1 — so firstScheduledInstantOfMonth is
// non-null for any generated `now`.
const VALID_SCHEDULES = [
  '0 9 14 * *', // 14th at 09:00 UTC (the default)
  '0 0 1 * *', // 1st at 00:00 UTC (instant == month start)
  '30 6 5 * *', // 5th at 06:30 UTC
  '0 12 28 * *', // 28th at 12:00 UTC (latest day that exists every month)
  '*/5 * * * *', // every 5 minutes (instant == month start)
  '0 0 * * *', // daily at 00:00 UTC (instant == month start)
  '15 3 20 * *', // 20th at 03:15 UTC
] as const;

// Wide range of UTC instants: 2024-01-01T00:00:00Z .. 2030-12-31T23:59:59.999Z.
const MIN_MS = Date.UTC(2024, 0, 1, 0, 0, 0, 0);
const MAX_MS = Date.UTC(2030, 11, 31, 23, 59, 59, 999);

// Map an arbitrary millisecond timestamp in range to a valid Date.
const arbNow = fc.integer({ min: MIN_MS, max: MAX_MS }).map((ms) => new Date(ms));
const arbSchedule = fc.constantFrom(...VALID_SCHEDULES);

const NUM_RUNS = 200;

describe('Property 1: schedule gate (Requirements 2.1, 2.2)', () => {
  it('scheduledTimeHasPassed is true iff the month instant exists and is at/before now', () => {
    fc.assert(
      fc.property(arbNow, arbSchedule, (now, schedule) => {
        const inst = firstScheduledInstantOfMonth(now, schedule);
        const expected = inst !== null && inst.getTime() <= now.getTime();
        expect(scheduledTimeHasPassed(now, schedule)).toBe(expected);
      }),
      { numRuns: NUM_RUNS }
    );
  });

  it("the first scheduled instant, when it exists, lies within now's UTC month", () => {
    fc.assert(
      fc.property(arbNow, arbSchedule, (now, schedule) => {
        const inst = firstScheduledInstantOfMonth(now, schedule);
        if (inst !== null) {
          expect(inst.getUTCFullYear()).toBe(now.getUTCFullYear());
          expect(inst.getUTCMonth()).toBe(now.getUTCMonth());
        }
      }),
      { numRuns: NUM_RUNS }
    );
  });

  it('the gate flips exactly at the instant: false 1ms before, true at and 1ms after', () => {
    fc.assert(
      fc.property(arbNow, arbSchedule, (now, schedule) => {
        const inst = firstScheduledInstantOfMonth(now, schedule);
        if (inst === null) {
          return;
        }
        const t = inst.getTime();

        // At the instant and 1ms after, the gate is open. Both points are in the
        // same UTC month as `inst` (the instant is the earliest fire of the
        // month, so +1ms cannot cross into the next month).
        expect(scheduledTimeHasPassed(inst, schedule)).toBe(true);
        expect(scheduledTimeHasPassed(new Date(t + 1), schedule)).toBe(true);

        // 1ms before, the gate is closed — but only assert this when t-1 stays
        // inside the same UTC month. When the instant sits at the very start of
        // the month (e.g. '0 0 1 * *'), t-1 falls into the previous month, where
        // the gate reads that month's own instant and would legitimately read
        // as passed.
        const monthStartMs = Date.UTC(inst.getUTCFullYear(), inst.getUTCMonth(), 1);
        if (t > monthStartMs) {
          expect(scheduledTimeHasPassed(new Date(t - 1), schedule)).toBe(false);
        }
      }),
      { numRuns: NUM_RUNS }
    );
  });

  it('every curated schedule fires within any month, so the instant is never null', () => {
    fc.assert(
      fc.property(arbNow, arbSchedule, (now, schedule) => {
        expect(firstScheduledInstantOfMonth(now, schedule)).not.toBeNull();
      }),
      { numRuns: NUM_RUNS }
    );
  });
});

describe('schedule gate — concrete examples', () => {
  it('"0 9 14 * *" has not passed on the 2nd of the month', () => {
    expect(scheduledTimeHasPassed(new Date('2026-08-02T09:00:00Z'), '0 9 14 * *')).toBe(false);
  });

  it('"0 9 14 * *" has passed on the 20th of the month', () => {
    expect(scheduledTimeHasPassed(new Date('2026-08-20T09:00:00Z'), '0 9 14 * *')).toBe(true);
  });

  it('"0 9 31 * *" never fires in a 28-day February (instant is null)', () => {
    expect(
      firstScheduledInstantOfMonth(new Date('2026-02-10T00:00:00Z'), '0 9 31 * *')
    ).toBeNull();
  });
});
