/**
 * Recipient selection for a (possibly resumed) monthly reminder run.
 *
 * This module decides, for a single recipient, whether the current run should
 * claim and email them now, given that recipient's prior record for the month.
 * It encodes the agreed resume policy: a resumed run retries only recipients it
 * has never attempted and recipients whose recorded send failed and are still
 * under the per-month attempt limit; it never re-emails a recipient whose send
 * was already recorded `sent`, whose claim was taken but never resolved (the
 * in-flight recipient when a process died), or who has reached the attempt
 * limit. That guarantees a resume never produces a duplicate email.
 *
 * The function is total (every record shape is handled) and deterministic (its
 * output depends only on its inputs). It is pure: no database access, no I/O, no
 * model imports, no side effects. Persisting the decision (claiming a recipient,
 * marking a stale claim `unknown`) is the caller's responsibility.
 */

/**
 * A recipient's prior state for a given `(monthKey, userId)`:
 * - `null` — no record yet; this recipient has never been attempted this month.
 * - `sent` — the email was recorded as delivered to the email service.
 * - `unknown` — a prior claim went stale and was resolved as `unknown`.
 * - `failed` — the send threw; `attempts` is how many times it has been claimed.
 * - `claimed` — a claim is open (an attempt is, or was, in flight) since `claimedAt`.
 */
export type RecipientRecordState =
  | { status: 'sent' }
  | { status: 'unknown' }
  | { status: 'failed'; attempts: number }
  | { status: 'claimed'; claimedAt: Date }
  | null; // no record yet for this (monthKey, userId)

export interface RecipientDecision {
  attempt: boolean; // should this run claim + email the recipient now?
  markUnknown: boolean; // should a stale, unresolved claim be marked 'unknown' first?
}

export interface RecipientDecisionOptions {
  attemptLimit: number; // per-month max attempts (default caller passes 3)
  abandonedRunMs: number; // a 'claimed' record older than this is stale
}

/**
 * Decide whether the current run should attempt (claim + email) `record`'s
 * recipient now, and whether a stale open claim must first be resolved to
 * `unknown`.
 *
 * Resume policy in one line: retry only never-attempted and under-limit `failed`
 * recipients; never re-email a recipient recorded `sent`, `unknown`, freshly
 * `claimed`, or at the attempt limit.
 */
export function shouldAttemptRecipient(
  record: RecipientRecordState,
  now: Date,
  opts: RecipientDecisionOptions
): RecipientDecision {
  // No record yet: this recipient has never been attempted this month, so email them.
  if (record === null) {
    return { attempt: true, markUnknown: false };
  }

  switch (record.status) {
    // Already delivered to the email service: never send again this month.
    case 'sent':
      return { attempt: false, markUnknown: false };

    // A prior claim was resolved as unknown (in-flight at crash time): by the
    // resume policy this recipient is never re-emailed this month.
    case 'unknown':
      return { attempt: false, markUnknown: false };

    // A recorded send that threw: retry only while under the per-month attempt
    // limit; once the limit is reached, give up on this recipient for the month.
    case 'failed':
      return record.attempts < opts.attemptLimit
        ? { attempt: true, markUnknown: false }
        : { attempt: false, markUnknown: false };

    // An open claim: either an attempt is genuinely in flight on another instance,
    // or the process that claimed it died before resolving the record.
    case 'claimed': {
      const ageMs = now.getTime() - record.claimedAt.getTime();
      if (ageMs >= opts.abandonedRunMs) {
        // Stale claim: the claimer died before resolving. Record it `unknown` and
        // do not email — we cannot know whether the earlier send actually went out,
        // so re-sending risks a duplicate (bugfix 2.7, agreed resume policy).
        return { attempt: false, markUnknown: true };
      }
      // Fresh claim: another instance may be emailing this recipient right now, so
      // leave it alone to avoid a duplicate send.
      return { attempt: false, markUnknown: false };
    }
  }
}
