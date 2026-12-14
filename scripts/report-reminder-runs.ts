/**
 * Read-only operational report of monthly reminder runs (run-mechanics 2.10).
 *
 * Lists every recorded `monthlyReminder` JobRun in month order with its status,
 * attempt counter, start/finish timestamps and totals, plus the month's first
 * scheduled instant. A run whose `startedAt` precedes that instant is flagged
 * `early-start` so an operator can spot a run that fired before its schedule.
 *
 * JobRun holds no account identifiers, so this reads only that collection and
 * never touches a user collection. It prints run mechanics only — never an
 * email address, username or the connection string — and issues only read
 * queries. It connects to the API's database (src/config/database.ts) with
 * Mongoose's automatic collection and index creation disabled, so connecting
 * cannot create collections or build indexes.
 *
 * Run with the intended environment loaded:
 *   npx dotenv -e .env.dev -- npx tsx scripts/report-reminder-runs.ts
 */

import mongoose from 'mongoose';
import JobRun from '../src/models/JobRun';
import { APP_DATABASE_NAME, connectDatabase, readMongoUri } from '../src/config/database';
import {
  firstScheduledInstantOfMonth,
  resolveReminderSchedule,
} from '../src/jobs/monthlyReminder.schedule';

/** Must match JOB_NAME in src/jobs/monthlyReminder.job.ts. */
const JOB_NAME = 'monthlyReminder';
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const KNOWN_RUN_STATUSES = new Set(['running', 'completed', 'failed']);

type StoredRun = {
  monthKey?: unknown;
  status?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  attempt?: unknown;
  totalFound?: unknown;
  sent?: unknown;
  failed?: unknown;
};

function formatStatus(value: unknown): string {
  if (typeof value === 'string' && KNOWN_RUN_STATUSES.has(value)) return value;
  return value === undefined || value === null ? '<missing>' : '<unrecognized>';
}

function formatCount(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'n/a';
}

/** The stored attempt counter, defaulting to 1 when absent or not a positive integer. */
function formatAttempt(value: unknown): number {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : 1;
}

/** A month key is shown only when it matches YYYY-MM, otherwise withheld. */
function formatMonthKey(value: unknown): string {
  return typeof value === 'string' && MONTH_KEY.test(value) ? value : '<unrecognized monthKey>';
}

function validDate(value: unknown): Date | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value : null;
}

function safeErrorCategory(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'UnknownError';

  const outer = error as { name?: unknown; code?: unknown; cause?: unknown };
  const parts: string[] = [];
  if (typeof outer.name === 'string') parts.push(outer.name);
  if (typeof outer.code === 'string' || typeof outer.code === 'number') {
    parts.push(`code=${outer.code}`);
  }

  if (typeof outer.cause === 'object' && outer.cause !== null) {
    const cause = outer.cause as { name?: unknown; code?: unknown };
    if (typeof cause.name === 'string') parts.push(`cause=${cause.name}`);
    if (typeof cause.code === 'string' || typeof cause.code === 'number') {
      parts.push(`causeCode=${cause.code}`);
    }
  }

  return parts.length > 0 ? parts.join(', ') : 'UnknownError';
}

function safeErrorHint(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'Check the connection setup.';
  const detail = error as { name?: unknown; message?: unknown };
  const message = typeof detail.message === 'string' ? detail.message : '';

  if (message.includes('Invalid scheme')) {
    return 'Use a URI beginning with mongodb:// or mongodb+srv://.';
  }
  if (message.includes('Protocol and host list are required')) {
    return 'The URI is missing a host; copy the full connection string from Atlas.';
  }
  if (message.includes('Username contains unescaped characters')) {
    return 'Percent-encode reserved characters in the database username.';
  }
  if (message.includes('Password contains unescaped characters')) {
    return 'Percent-encode reserved characters in the database password.';
  }
  if (message.includes('URI contained empty userinfo section')) {
    return 'The username/password section before @ is empty or malformed.';
  }
  if (message.includes('mongodb+srv URI cannot have port number')) {
    return 'Remove the port number from an mongodb+srv:// URI.';
  }
  if (message.includes('mongodb+srv URI cannot have multiple service names')) {
    return 'Use a single Atlas cluster hostname in the mongodb+srv:// URI.';
  }
  if (message.includes('Invalid connection string')) {
    return 'The URI has invalid formatting; remove copied quotes, brackets, or Markdown link syntax.';
  }
  if (detail.name === 'MongoParseError') {
    return 'Check URI punctuation, reserved characters in credentials, and query option syntax.';
  }
  return 'Check the development URI, credentials, network/VPN, and database IP allowlist.';
}

function safeUriShape(uri: string): string {
  const atIndex = uri.lastIndexOf('@');
  const authority = uri.startsWith('mongodb+srv://')
    ? uri.slice('mongodb+srv://'.length, atIndex >= 0 ? atIndex : undefined)
    : uri.startsWith('mongodb://')
      ? uri.slice('mongodb://'.length, atIndex >= 0 ? atIndex : undefined)
      : '';

  return [
    `exactMongoScheme=${uri.startsWith('mongodb://') || uri.startsWith('mongodb+srv://')}`,
    `leadingWhitespace=${/^\s/.test(uri)}`,
    `leadingBOM=${uri.charCodeAt(0) === 0xfeff}`,
    `startsWithAssignment=${/^\s*MONGODB_URI\s*=/.test(uri)}`,
    `startsWithQuote=${/^["']/.test(uri)}`,
    `containsMarkdownLink=${uri.includes('](') || uri.includes('mailto:')}`,
    `containsLineBreak=${/[\r\n]/.test(uri)}`,
    `authorityHasCredentials=${authority.includes(':')}`,
  ].join(', ');
}

async function main() {
  const rawUri = process.env.MONGODB_URI;
  if (rawUri) {
    console.log(`URI shape check (flags only): ${safeUriShape(rawUri)}`);
  }

  // Same validation as API startup (trimmed, mongodb:// or mongodb+srv://).
  const { uri: mongoUri, error: uriError } = readMongoUri();
  if (uriError !== null) {
    console.error(`${uriError} No connection was attempted.`);
    process.exitCode = 1;
    return;
  }

  try {
    console.log(`Target database: ${APP_DATABASE_NAME}`);
    await connectDatabase(mongoUri, { autoCreateCollectionsAndIndexes: false });

    const schedule = resolveReminderSchedule(process.env.REMINDER_CRON_SCHEDULE);
    const runs = await JobRun.find({ job: JOB_NAME }).sort({ monthKey: 1 }).lean<StoredRun[]>();

    console.log(`Monthly reminder run report (read-only) of database ${APP_DATABASE_NAME}`);
    console.log(`Recorded ${JOB_NAME} runs: ${runs.length}`);

    for (const run of runs) {
      const monthKey = formatMonthKey(run.monthKey);
      const startedAt = validDate(run.startedAt);
      const completedAt = validDate(run.completedAt);
      const attempt = formatAttempt(run.attempt);

      // The month's first scheduled instant, derived from the stored monthKey so
      // it is independent of when the run actually started. A startedAt before
      // this instant means the run fired ahead of its schedule.
      const reference =
        typeof run.monthKey === 'string' && MONTH_KEY.test(run.monthKey)
          ? new Date(`${run.monthKey}-01T00:00:00Z`)
          : null;
      const scheduledInstant = reference ? firstScheduledInstantOfMonth(reference, schedule) : null;
      const earlyStart =
        startedAt !== null &&
        scheduledInstant !== null &&
        startedAt.getTime() < scheduledInstant.getTime();

      console.log(
        `${monthKey}: status ${formatStatus(run.status)}, attempt ${attempt}, ` +
          `startedAt ${startedAt ? startedAt.toISOString() : 'n/a'}, ` +
          `completedAt ${completedAt ? completedAt.toISOString() : 'n/a'}`
      );
      console.log(
        `  Counters: totalFound=${formatCount(run.totalFound)}, sent=${formatCount(run.sent)}, failed=${formatCount(run.failed)}`
      );
      console.log(
        `  Scheduled instant: ${scheduledInstant ? scheduledInstant.toISOString() : 'n/a'}` +
          (earlyStart ? ' — early-start (startedAt precedes the scheduled instant)' : '')
      );
    }

    console.log(
      `Report complete: listed ${runs.length} ${JOB_NAME} run(s) in ${APP_DATABASE_NAME}. ` +
        'Only read queries were issued, with automatic collection and index creation disabled. ' +
        'No account identifiers, email addresses or connection details were output.'
    );
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    `Monthly reminder run report failed (${safeErrorCategory(error)}). ${safeErrorHint(error)} The URI and raw error message were not logged.`
  );
  process.exitCode = 1;
});
