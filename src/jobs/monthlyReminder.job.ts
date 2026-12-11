import cron from 'node-cron';
import { Types } from 'mongoose';
import AppUser from '../models/AppUser';
import JobRun, { IJobRun } from '../models/JobRun';
import ReminderRecipientLog from '../models/ReminderRecipientLog';
import { EmailUtils } from '../utils/EmailService/emailutils';
import { TokenUtil } from '../utils/token.util';
import { resolveReminderSchedule, scheduledTimeHasPassed } from './monthlyReminder.schedule';
import {
  shouldAttemptRecipient,
  RecipientRecordState,
} from './monthlyReminder.recipients';
import { logger } from '../utils/logger';

const JOB_NAME = 'monthlyReminder';
const INACTIVE_DAYS = 30; // users inactive for 30+ days
const ABANDONED_RUN_MS = 2 * 60 * 60 * 1000; // no heartbeat for this long ⇒ the run is considered abandoned
const HEARTBEAT_EVERY = 25; // refresh the JobRun heartbeat every N processed recipients
const DEFAULT_SCHEDULE = '0 9 14 * *'; // 14th of every month at 09:00 UTC

// Per-month retry ceiling for a recipient whose send threw. Reused by the
// completed-run reclaim check (is there anything left to retry?) and by
// executeReminderRun's per-recipient decision and atomic claim filter.
export const DEFAULT_ATTEMPT_LIMIT = 3;

function attemptLimit(): number {
  const n = Number(process.env.REMINDER_ATTEMPT_LIMIT);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_ATTEMPT_LIMIT;
}

// A permanently dormant address is mailed at most this many times before the
// job gives up on it; the count resets to 0 when the user is next active
// (activity.service.ts on authenticated requests, and login), so a returning
// user starts fresh.
export const DEFAULT_MAX_EMAILS = 6;

function maxReminderEmails(): number {
  const n = Number(process.env.REMINDER_MAX_EMAILS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_EMAILS;
}

/**
 * Per-recipient one-click unsubscribe URL for the reminder email, or `undefined`
 * when `BACKEND_URL` is not configured (the template then falls back to a static
 * link and no `List-Unsubscribe` header is sent). The token is durable so the
 * link keeps working in mail opened long after it was sent.
 */
function reminderUnsubscribeUrl(userId: unknown, email: string): string | undefined {
  const base = process.env.BACKEND_URL?.trim();
  if (!base) return undefined;
  const token = TokenUtil.generateUnsubscribeToken(String(userId), email);
  return `${base.replace(/\/+$/, '')}/api/v1/users/unsubscribe/${token}`;
}

export type ReminderRunResult = {
  outcome: 'ran' | 'skipped';
  totalFound: number;
  sent: number;
  failed: number;
};

export function monthKeyOf(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Map a stored recipient record to the pure decision function's input shape. */
function toRecipientState(existing: {
  status: string;
  attempts?: number;
  claimedAt?: Date;
} | null): RecipientRecordState {
  if (!existing) return null;
  switch (existing.status) {
    case 'sent':
      return { status: 'sent' };
    case 'unknown':
      return { status: 'unknown' };
    case 'failed':
      return { status: 'failed', attempts: existing.attempts ?? 0 };
    default: // 'claimed'
      return { status: 'claimed', claimedAt: existing.claimedAt ?? new Date(0) };
  }
}

/**
 * Mark the owned run `failed`. Scoped to `(_id, attempt)` so a run that was
 * already superseded by an in-place reclaim (its `attempt` moved on) cannot
 * stamp `failed` over the record a newer attempt now owns.
 */
async function markRunFailed(run: IJobRun, err: unknown): Promise<void> {
  const startedAt = run.startedAt ?? new Date();
  await JobRun.updateOne(
    { _id: run._id, attempt: run.attempt },
    {
      $set: {
        status: 'failed',
        completedAt: new Date(),
        durationMs: Date.now() - startedAt.getTime(),
        errorSummary: err instanceof Error ? err.message : String(err),
      },
    }
  ).catch(() => {});
}

async function executeReminderRun(now: Date, run: IJobRun): Promise<ReminderRunResult> {
  const cutoff = new Date(now.getTime() - INACTIVE_DAYS * 24 * 60 * 60 * 1000);
  const monthKey = monthKeyOf(now);
  const limit = attemptLimit();
  const runId = run._id as Types.ObjectId;
  const runAttempt = run.attempt ?? 1;

  const inactiveUsers = await AppUser.find({
    email: { $exists: true, $ne: null },
    // Soft-deleted accounts keep their email and can no longer log in, so without
    // this they match the inactivity filter every month. `$ne: true` keeps legacy
    // documents with no `deleted` field. Same convention as pushReminders.job.ts.
    deleted: { $ne: true },
    // Consent: honour the in-app notifications toggle (the privacy policy's
    // "turn off notifications" control) and the email unsubscribe opt-out. Both
    // use `$ne: false` so legacy documents without the field are still mailed.
    allowPushNotifications: { $ne: false },
    allowReminderEmails: { $ne: false },
    // Cap repeats so a permanently dormant address is not mailed forever.
    // `$not: { $gte }` also matches documents with no counter yet (legacy and
    // never-reminded users); the counter resets to 0 when the user is seen again.
    reminderEmailCount: { $not: { $gte: maxReminderEmails() } },
    // Inactivity is measured by lastSeenAt (stamped on authenticated requests,
    // signup and login), not lastLoginDateTime: the app restores sessions from a
    // stored token and never re-logs in, so the login stamp marks daily users as
    // dormant after 30 days. `$lt` deliberately excludes a missing lastSeenAt —
    // no activity evidence means we do not email blind. The old
    // `lastLoginDateTime: { $exists: false }` arm (legacy .NET accounts) is gone
    // for the same reason; scripts/backfill-app-user-last-seen.ts gives existing
    // accounts a lastSeenAt from their real activity.
    lastSeenAt: { $lt: cutoff },
  });

  logger.info(`Found ${inactiveUsers.length} inactive users.`);

  let processed = 0;

  for (const user of inactiveUsers) {
    // The recipient's recorded state for this month drives whether we claim +
    // email them now. A resume emails only never-attempted and under-limit
    // `failed` recipients; it never re-emails `sent`, `unknown`, a fresh claim
    // held by another run, or a recipient at the attempt limit.
    const existing = await ReminderRecipientLog.findOne({
      job: JOB_NAME,
      monthKey,
      userId: user._id,
    });

    const decision = shouldAttemptRecipient(toRecipientState(existing), now, {
      attemptLimit: limit,
      abandonedRunMs: ABANDONED_RUN_MS,
    });

    if (decision.markUnknown) {
      // Stale claim from a dead process: resolve it `unknown` and never re-email
      // — we cannot know whether the earlier send went out (bugfix 2.7). Scope to
      // a still-stale `claimed` row so we don't clobber a claim another instance
      // just refreshed.
      const staleThreshold = new Date(now.getTime() - ABANDONED_RUN_MS);
      await ReminderRecipientLog.updateOne(
        { _id: existing!._id, status: 'claimed', claimedAt: { $lte: staleThreshold } },
        { $set: { status: 'unknown' } }
      );
      continue;
    }

    if (!decision.attempt) {
      // Already `sent`, `unknown`, a fresh claim held by another run, or at the limit.
      continue;
    }

    // Claim BEFORE the email call so two instances cannot both send. The filter
    // repeats the attemptable predicate (no row, or `failed` under the limit),
    // so an upsert that collides with a concurrently created row — or a row that
    // changed to a non-attemptable state under us — fails the unique
    // (job, monthKey, userId) index with 11000, which we treat as "skip".
    let claimId: Types.ObjectId;
    try {
      const claim = await ReminderRecipientLog.findOneAndUpdate(
        { job: JOB_NAME, monthKey, userId: user._id, status: 'failed', attempts: { $lt: limit } },
        {
          $set: { status: 'claimed', claimedAt: now },
          $setOnInsert: { job: JOB_NAME, monthKey, userId: user._id },
          $inc: { attempts: 1 },
        },
        { upsert: true, new: true }
      );
      claimId = claim._id as Types.ObjectId;
    } catch (err: any) {
      if (err?.code === 11000) continue; // another instance won this recipient
      throw err;
    }

    try {
      await EmailUtils.sendReminderEmail(
        user.email,
        user.username,
        reminderUnsubscribeUrl(user._id, user.email)
      );
      await ReminderRecipientLog.updateOne(
        { _id: claimId },
        { $set: { status: 'sent', sentAt: new Date() } }
      );
      // Count this send toward the dormancy cap; reset to 0 when the user logs in.
      await AppUser.updateOne({ _id: user._id }, { $inc: { reminderEmailCount: 1 } });
      logger.info(`Reminder sent to ${user.email} (${user.username})`);
    } catch (err: any) {
      // Record the failure (provider message only, bounded) and keep going so one
      // bad send never aborts the batch (bugfix 3.4).
      await ReminderRecipientLog.updateOne(
        { _id: claimId },
        { $set: { status: 'failed', lastError: String(err?.message ?? err).slice(0, 500) } }
      );
      logger.error(`Failed to send reminder to ${user.email}: ${err.message}`);
    }

    // Heartbeat so a long-but-healthy batch is not taken for abandoned. Scoped to
    // our attempt so a superseded run cannot keep a reclaimed record looking alive.
    if (++processed % HEARTBEAT_EVERY === 0) {
      await JobRun.updateOne(
        { _id: runId, attempt: runAttempt },
        { $set: { heartbeatAt: new Date() } }
      ).catch(() => {});
    }
  }

  // Finalise from the per-recipient ledger, not this attempt's local tally, so a
  // resumed month reports cumulative sent/failed rather than only what this
  // attempt did. Scope the write to our attempt (bugfix: a superseded attempt
  // must not overwrite the record a newer one owns).
  const [sent, failed] = await Promise.all([
    ReminderRecipientLog.countDocuments({ job: JOB_NAME, monthKey, status: 'sent' }),
    ReminderRecipientLog.countDocuments({ job: JOB_NAME, monthKey, status: 'failed' }),
  ]);

  await JobRun.updateOne(
    { _id: runId, attempt: runAttempt },
    {
      $set: {
        status: 'completed',
        completedAt: new Date(),
        durationMs: Date.now() - now.getTime(),
        totalFound: inactiveUsers.length,
        sent,
        failed,
        heartbeatAt: new Date(),
      },
    }
  );

  return { outcome: 'ran', totalFound: inactiveUsers.length, sent, failed };
}

/**
 * Claim the single `JobRun` record for `(JOB_NAME, monthKeyOf(now))` that
 * entitles this instance to run the month's batch. Returns the owned record, or
 * `null` when this instance should skip (the month is already handled, actively
 * running elsewhere, lost a concurrent race, or is a pre-tracking record that
 * must not be auto-resumed).
 *
 * Two layers of concurrency safety, both resting on the unique
 * `(job, monthKey)` index rather than on application code:
 * - A fresh `create` lets exactly one of several cold starts win; the losers
 *   hit a duplicate-key error and fall through to the reclaim path.
 * - Each reclaim is a single atomic `findOneAndUpdate` whose filter carries the
 *   reclaimable predicate (status + `recipientTracking: true`), so exactly one
 *   concurrent reclaimer matches and flips the record to `running`.
 *
 * Abandonment is judged from `heartbeatAt` (falling back to `startedAt` for a
 * pre-fix record), never from `startedAt` alone, so a long healthy batch that
 * keeps its heartbeat fresh is not reclaimed out from under itself. `startedAt`
 * is preserved across reclaims so the operational report can still see whether
 * the month's first attempt started before its scheduled time.
 */
export async function claimMonth(now: Date): Promise<IJobRun | null> {
  const monthKey = monthKeyOf(now);

  // 1. Fresh start: first writer owns a brand-new month record. Concurrent
  //    creates dedupe on the unique index (the losers throw 11000 below).
  try {
    const created = await JobRun.create({
      job: JOB_NAME,
      monthKey,
      status: 'running',
      startedAt: now,
      heartbeatAt: now,
      attempt: 1,
      recipientTracking: true,
    });
    return created as IJobRun;
  } catch (err: any) {
    if (err?.code !== 11000) {
      throw err; // a real error, not "the month is already claimed"
    }
  }

  // 2. The month is already claimed. Inspect the existing record to decide
  //    whether it is reclaimable for a resume.
  const existing = await JobRun.findOne({ job: JOB_NAME, monthKey });
  if (!existing) {
    // Lost a race and the record is already gone again; treat as a skip.
    logger.info(`Monthly reminder: month ${monthKey} already claimed by another instance; skipping.`);
    return null;
  }

  const threshold = new Date(now.getTime() - ABANDONED_RUN_MS);
  const lastActivity = existing.heartbeatAt ?? existing.startedAt;
  const isStaleRunning =
    existing.status === 'running' && lastActivity.getTime() <= threshold.getTime();

  // 3. Legacy guard (bugfix 2.9): a record written before per-recipient tracking
  //    cannot be resumed safely — we cannot tell who was already emailed — so a
  //    would-be-reclaimable legacy record is left untouched for a manual decision.
  if (existing.recipientTracking !== true && (existing.status === 'failed' || isStaleRunning)) {
    logger.warn(
      `Monthly reminder: month ${monthKey} has a pre-tracking JobRun (${existing.status}); not auto-resuming. ` +
        'Needs a manual decision — the system cannot tell who was already emailed.'
    );
    return null;
  }

  // 4. Reclaim in place via a single atomic conditional update. The filter
  //    repeats the reclaimable predicate so only one concurrent caller wins; a
  //    `null` result means another instance reclaimed first → skip (bugfix 2.8).
  //    `startedAt` is deliberately not reset — only the heartbeat and attempt move.
  if (existing.status === 'failed') {
    return (await JobRun.findOneAndUpdate(
      { job: JOB_NAME, monthKey, status: 'failed', recipientTracking: true },
      { $set: { status: 'running', heartbeatAt: now }, $inc: { attempt: 1 } },
      { new: true }
    )) as IJobRun | null;
  }

  if (isStaleRunning) {
    return (await JobRun.findOneAndUpdate(
      {
        job: JOB_NAME,
        monthKey,
        status: 'running',
        recipientTracking: true,
        $or: [
          { heartbeatAt: { $lte: threshold } },
          { heartbeatAt: { $exists: false }, startedAt: { $lte: threshold } },
        ],
      },
      { $set: { status: 'running', heartbeatAt: now }, $inc: { attempt: 1 } },
      { new: true }
    )) as IJobRun | null;
  }

  if (existing.status === 'completed') {
    // A legacy completed record is a normal skip (no warning): there is nothing
    // tracked to resume from.
    if (existing.recipientTracking !== true) {
      return null;
    }
    // A tracked completed month is only reclaimed when it still has recipients
    // whose send failed and are under the attempt limit (bugfix 2.6); with none,
    // the month is genuinely done (bugfix 3.1) → skip.
    const hasRetryable = await ReminderRecipientLog.exists({
      job: JOB_NAME,
      monthKey,
      status: 'failed',
      attempts: { $lt: attemptLimit() },
    });
    if (!hasRetryable) {
      return null;
    }
    return (await JobRun.findOneAndUpdate(
      { job: JOB_NAME, monthKey, status: 'completed', recipientTracking: true },
      { $set: { status: 'running', heartbeatAt: now }, $inc: { attempt: 1 } },
      { new: true }
    )) as IJobRun | null;
  }

  // Fresh `running` (heartbeat younger than the stale threshold): another instance
  // is actively running the month right now (bugfix 3.2) → skip.
  return null;
}

/**
 * One monthly reminder run, guarded by the `JobRun` ledger via {@link claimMonth}.
 * When this instance does not win the month claim, it returns `skipped` and
 * sends nothing. On a win it runs the batch and, on failure, marks the owned
 * record `failed` before rethrowing.
 */
export async function runMonthlyReminder(now: Date = new Date()): Promise<ReminderRunResult> {
  const run = await claimMonth(now);
  if (!run) {
    return { outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 };
  }

  try {
    return await executeReminderRun(now, run);
  } catch (err) {
    await markRunFailed(run, err);
    throw err;
  }
}

/**
 * Boot catch-up: makes up for a scheduled run the server was down for, and
 * resumes a run that died partway. It first gates on the schedule — before the
 * month's first scheduled instant it emails no one and writes no record
 * (bugfix 2.1) — then defers to {@link runMonthlyReminder}, whose
 * {@link claimMonth} does the fresh-start / in-place-reclaim / skip decision.
 */
export async function runMonthlyReminderCatchUp(now: Date = new Date()): Promise<ReminderRunResult> {
  const schedule = resolveReminderSchedule(process.env.REMINDER_CRON_SCHEDULE);

  if (!scheduledTimeHasPassed(now, schedule)) {
    logger.info(
      `Monthly reminder catch-up: not due yet for ${monthKeyOf(now)}; scheduled time has not passed.`
    );
    return { outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 };
  }

  return runMonthlyReminder(now);
}

export const startMonthlyReminderJob = () => {
  const schedule = process.env.REMINDER_CRON_SCHEDULE ?? DEFAULT_SCHEDULE;

  if (process.env.REMINDER_JOB_ENABLED === 'false') {
    logger.info('Monthly reminder job disabled via REMINDER_JOB_ENABLED=false.');
    return;
  }

  cron.schedule(
    schedule,
    async () => {
      logger.info('Running monthly inactivity reminder job...');
      try {
        const result = await runMonthlyReminder();
        logger.info(
          `Monthly reminder ${result.outcome}: ${result.sent} sent, ${result.failed} failed, ${result.totalFound} found.`
        );
      } catch (err: any) {
        logger.error(`Error in monthly reminder job: ${err.message}`);
      }
    },
    { timezone: 'UTC' }
  );

  logger.info(`Monthly reminder job scheduled: "${schedule}" (UTC).`);
};
