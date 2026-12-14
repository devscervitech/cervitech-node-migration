import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

import {
  shouldAttemptRecipient,
  type RecipientRecordState,
  type RecipientDecisionOptions,
} from '../../src/jobs/monthlyReminder.recipients';

/**
 * Property test for design Correctness Property 2 (recipient selection).
 *
 * Over generated sets of per-recipient records (mixing `null`, `sent`,
 * `unknown`, fresh `claimed`, stale `claimed`, and `failed` at attempt counts
 * straddling the limit), the set selected to attempt equals exactly the
 * recipients with no record plus those `failed` under the attempt limit, and
 * never contains a `sent`, `unknown`, `claimed`, or at-limit `failed`
 * recipient. `markUnknown` is raised for exactly the stale-claim case, and a
 * resumed run that marks every selected recipient `sent` selects nothing on a
 * second pass (idempotence).
 *
 * Validates: Requirements 2.5
 */

// The fixed abandoned-claim threshold (2h) the production caller passes. A
// `claimed` record older than this is stale.
const ABANDONED_RUN_MS = 2 * 60 * 60 * 1000;

// Wide range of UTC instants for `now`: 2024-01-01 .. 2030-12-31. The record
// timestamps are generated relative to each `now`, so the absolute range only
// has to be large enough to subtract claim ages without underflow.
const MIN_MS = Date.UTC(2024, 0, 1, 0, 0, 0, 0);
const MAX_MS = Date.UTC(2030, 11, 31, 23, 59, 59, 999);

const NUM_RUNS = 200;

// A modeled recipient: a stable id plus that recipient's prior record state.
interface Recipient {
  id: number;
  record: RecipientRecordState;
}

// A generated test case: the run instant, the decision options, and the set of
// recipients with their prior records.
interface SelectionCase {
  now: Date;
  opts: RecipientDecisionOptions;
  recipients: Recipient[];
}

/**
 * An arbitrary record for one recipient, relative to `now`:
 * - `null` — never attempted.
 * - `{ status: 'sent' }` / `{ status: 'unknown' }` — terminal, never re-sent.
 * - `{ status: 'failed', attempts }` — attempts 0..8 straddle any limit in 1..5.
 * - `{ status: 'claimed', claimedAt }` — age 0..4x the threshold, so claims land
 *   both fresh (< threshold) and stale (>= threshold).
 */
function arbRecord(now: Date): fc.Arbitrary<RecipientRecordState> {
  return fc.oneof(
    fc.constant<RecipientRecordState>(null),
    fc.constant<RecipientRecordState>({ status: 'sent' }),
    fc.constant<RecipientRecordState>({ status: 'unknown' }),
    fc
      .integer({ min: 0, max: 8 })
      .map<RecipientRecordState>((attempts) => ({ status: 'failed', attempts })),
    fc
      .integer({ min: 0, max: 4 * ABANDONED_RUN_MS })
      .map<RecipientRecordState>((ageMs) => ({
        status: 'claimed',
        claimedAt: new Date(now.getTime() - ageMs),
      }))
  );
}

// Generate `now`, the per-month attempt limit (generated to avoid hard-coding
// the policy constant), and a set of recipients whose records are drawn
// relative to that `now`. abandonedRunMs stays fixed at the production value.
const arbCase: fc.Arbitrary<SelectionCase> = fc
  .record({
    nowMs: fc.integer({ min: MIN_MS, max: MAX_MS }),
    attemptLimit: fc.integer({ min: 1, max: 5 }),
  })
  .chain(({ nowMs, attemptLimit }) => {
    const now = new Date(nowMs);
    return fc.array(arbRecord(now), { maxLength: 40 }).map((records) => ({
      now,
      opts: { attemptLimit, abandonedRunMs: ABANDONED_RUN_MS },
      recipients: records.map((record, id) => ({ id, record })),
    }));
  });

// Reference predicate (independent of the implementation's branching): the set
// the design says must be selected to attempt.
function expectedAttempt(record: RecipientRecordState, attemptLimit: number): boolean {
  return (
    record === null || (record.status === 'failed' && record.attempts < attemptLimit)
  );
}

function isStaleClaim(record: RecipientRecordState, now: Date, abandonedRunMs: number): boolean {
  return (
    record !== null &&
    record.status === 'claimed' &&
    now.getTime() - record.claimedAt.getTime() >= abandonedRunMs
  );
}

describe('Property 2: recipient selection (Requirements 2.5)', () => {
  it('selection set equals exactly { no record } ∪ { failed under the limit }', () => {
    fc.assert(
      fc.property(arbCase, ({ now, opts, recipients }) => {
        for (const { record } of recipients) {
          const { attempt } = shouldAttemptRecipient(record, now, opts);
          expect(attempt).toBe(expectedAttempt(record, opts.attemptLimit));
        }
      }),
      { numRuns: NUM_RUNS }
    );
  });

  it('never re-sends: sent, unknown, claimed, and at-limit failed are never selected', () => {
    fc.assert(
      fc.property(arbCase, ({ now, opts, recipients }) => {
        for (const { record } of recipients) {
          if (record === null) {
            continue;
          }
          const { attempt } = shouldAttemptRecipient(record, now, opts);
          switch (record.status) {
            case 'sent':
            case 'unknown':
            case 'claimed': // both fresh and stale claims are never emailed
              expect(attempt).toBe(false);
              break;
            case 'failed':
              if (record.attempts >= opts.attemptLimit) {
                expect(attempt).toBe(false);
              }
              break;
          }
        }
      }),
      { numRuns: NUM_RUNS }
    );
  });

  it('markUnknown is raised iff the record is a stale claim, and then attempt is false', () => {
    fc.assert(
      fc.property(arbCase, ({ now, opts, recipients }) => {
        for (const { record } of recipients) {
          const { attempt, markUnknown } = shouldAttemptRecipient(record, now, opts);
          expect(markUnknown).toBe(isStaleClaim(record, now, opts.abandonedRunMs));
          if (markUnknown) {
            expect(attempt).toBe(false);
          }
        }
      }),
      { numRuns: NUM_RUNS }
    );
  });

  it('idempotence: marking every selected recipient `sent` leaves nothing to select on a second pass', () => {
    fc.assert(
      fc.property(arbCase, ({ now, opts, recipients }) => {
        // First pass: mark each selected recipient `sent`, leave the rest as-is.
        const updated: Recipient[] = recipients.map(({ id, record }) => {
          const { attempt } = shouldAttemptRecipient(record, now, opts);
          return attempt ? { id, record: { status: 'sent' } } : { id, record };
        });

        // Second pass over the updated set: a completed resume adds no sends.
        const reselected = updated.filter(
          ({ record }) => shouldAttemptRecipient(record, now, opts).attempt
        );
        expect(reselected).toHaveLength(0);
      }),
      { numRuns: NUM_RUNS }
    );
  });
});

describe('recipient selection — concrete examples (one per decision branch)', () => {
  const now = new Date('2026-08-20T09:00:00Z');
  const opts: RecipientDecisionOptions = { attemptLimit: 3, abandonedRunMs: ABANDONED_RUN_MS };

  it('no record → attempt, no markUnknown', () => {
    expect(shouldAttemptRecipient(null, now, opts)).toEqual({ attempt: true, markUnknown: false });
  });

  it('sent → skip', () => {
    expect(shouldAttemptRecipient({ status: 'sent' }, now, opts)).toEqual({
      attempt: false,
      markUnknown: false,
    });
  });

  it('unknown → skip', () => {
    expect(shouldAttemptRecipient({ status: 'unknown' }, now, opts)).toEqual({
      attempt: false,
      markUnknown: false,
    });
  });

  it('failed under the limit → attempt', () => {
    expect(shouldAttemptRecipient({ status: 'failed', attempts: 2 }, now, opts)).toEqual({
      attempt: true,
      markUnknown: false,
    });
  });

  it('failed at the limit → skip', () => {
    expect(shouldAttemptRecipient({ status: 'failed', attempts: 3 }, now, opts)).toEqual({
      attempt: false,
      markUnknown: false,
    });
  });

  it('fresh claim (1h old, under the 2h threshold) → skip, no markUnknown', () => {
    const claimedAt = new Date(now.getTime() - 60 * 60 * 1000);
    expect(shouldAttemptRecipient({ status: 'claimed', claimedAt }, now, opts)).toEqual({
      attempt: false,
      markUnknown: false,
    });
  });

  it('stale claim (3h old, past the 2h threshold) → skip, markUnknown', () => {
    const claimedAt = new Date(now.getTime() - 3 * 60 * 60 * 1000);
    expect(shouldAttemptRecipient({ status: 'claimed', claimedAt }, now, opts)).toEqual({
      attempt: false,
      markUnknown: true,
    });
  });

  it('claim exactly at the threshold counts as stale → markUnknown', () => {
    const claimedAt = new Date(now.getTime() - ABANDONED_RUN_MS);
    expect(shouldAttemptRecipient({ status: 'claimed', claimedAt }, now, opts)).toEqual({
      attempt: false,
      markUnknown: true,
    });
  });
});
