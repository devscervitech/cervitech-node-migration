/**
 * Read-only estimate of soft-deleted accounts emailed by the monthly reminder.
 *
 * Before the fix in src/jobs/monthlyReminder.job.ts, the monthly inactivity
 * reminder did not exclude `deleted: true`, so every soft-deleted account with
 * an email matched its recipient filter. For each requested month this prints
 * the recorded `monthlyReminder` JobRun status and totals, and how many
 * soft-deleted accounts match that run's recipient filter today.
 *
 * Reports counts and run statuses only. It never prints account identifiers,
 * email addresses or the connection string, and it issues only read queries.
 * It connects to the API's database (src/config/database.ts) with Mongoose's
 * automatic collection and index creation disabled, so connecting cannot
 * create collections or build indexes.
 *
 * Run with the intended environment loaded:
 *   npx dotenv -e .env.dev -- npx tsx scripts/audit-monthly-reminder-deletions.ts
 *
 * Defaults to 2026-11 and 2026-12. To audit other months instead, pass one or
 * more --month=YYYY-MM arguments:
 *   npx dotenv -e .env.dev -- npx tsx scripts/audit-monthly-reminder-deletions.ts --month=2027-01
 */

import mongoose from 'mongoose';
import AppUser from '../src/models/AppUser';
import JobRun from '../src/models/JobRun';
import { APP_DATABASE_NAME, connectDatabase, readMongoUri } from '../src/config/database';

/** Must match JOB_NAME and INACTIVE_DAYS in src/jobs/monthlyReminder.job.ts. */
const JOB_NAME = 'monthlyReminder';
const INACTIVE_DAYS = 30;
const DEFAULT_MONTHS = ['2026-11', '2026-12'];

const MONTH_ARG_PREFIX = '--month=';
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const KNOWN_RUN_STATUSES = new Set(['running', 'completed', 'failed']);

type StoredRun = {
  status?: unknown;
  startedAt?: unknown;
  totalFound?: unknown;
  sent?: unknown;
  failed?: unknown;
};

/**
 * The recipient filter the monthly reminder used before the fix, restricted to
 * soft-deleted accounts: email present and non-null, `lastLoginDateTime` before
 * the cutoff or absent, and `deleted: true`.
 */
function deletedRecipientFilter(cutoff: Date) {
  return {
    email: { $exists: true, $ne: null },
    deleted: true,
    $or: [
      { lastLoginDateTime: { $lt: cutoff } },
      { lastLoginDateTime: { $exists: false } },
    ],
  };
}

/** Months from --month=YYYY-MM arguments, or the defaults. Null if any value is malformed. */
function requestedMonths(argv: string[]): string[] | null {
  const values = argv
    .filter((arg) => arg.startsWith(MONTH_ARG_PREFIX))
    .map((arg) => arg.slice(MONTH_ARG_PREFIX.length));
  if (values.length === 0) return DEFAULT_MONTHS;
  if (!values.every((value) => MONTH_KEY.test(value))) return null;
  return [...new Set(values)];
}

function formatStatus(value: unknown): string {
  if (typeof value === 'string' && KNOWN_RUN_STATUSES.has(value)) return value;
  return value === undefined || value === null ? '<missing>' : '<unrecognized>';
}

function formatCount(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'n/a';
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
  const months = requestedMonths(process.argv.slice(2));
  if (months === null) {
    console.error('Each --month value must be YYYY-MM, e.g. --month=2027-01. No connection was attempted.');
    process.exitCode = 1;
    return;
  }

  const rawUri = process.env.MONGODB_URI;
  if (!rawUri) {
    console.error(
      'MONGODB_URI is not set. Load the intended environment before running this audit. No connection was attempted.'
    );
    process.exitCode = 1;
    return;
  }

  console.log(`URI shape check (flags only): ${safeUriShape(rawUri)}`);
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

    console.log(`Monthly reminder deletion-exposure audit (read-only) of database ${APP_DATABASE_NAME}`);
    for (const monthKey of months) {
      const run = await JobRun.findOne({ job: JOB_NAME, monthKey }).lean<StoredRun>();
      if (!run) {
        console.log(`${monthKey}: no run recorded for ${monthKey}`);
        continue;
      }

      const startedAt = validDate(run.startedAt);
      console.log(
        `${monthKey}: run status ${formatStatus(run.status)}, started ${startedAt ? startedAt.toISOString() : 'n/a'}`
      );
      console.log(
        `  Recorded totals: totalFound=${formatCount(run.totalFound)}, sent=${formatCount(run.sent)}, failed=${formatCount(run.failed)}`
      );

      if (!startedAt) {
        console.log('  Soft-deleted accounts matching the run recipient filter: n/a (the run has no valid startedAt)');
        continue;
      }

      const cutoff = new Date(startedAt.getTime() - INACTIVE_DAYS * 24 * 60 * 60 * 1000);
      const deletedMatches = await AppUser.countDocuments(deletedRecipientFilter(cutoff));
      console.log(
        `  Soft-deleted accounts matching the run recipient filter (inactive since before ${cutoff.toISOString()}): ${deletedMatches} (estimate)`
      );
    }

    console.log(
      'Estimate caveat: soft-deleted counts reflect accounts that are soft-deleted now, not at run time. ' +
        'Accounts deleted after a run are counted, and accounts restored or removed since are not, ' +
        'so each count estimates, rather than lists exactly, the soft-deleted accounts that run emailed.'
    );
    console.log(
      `Audit complete: reported ${JOB_NAME} run status and totals, and soft-deleted accounts matching each run's recipient filter, for ${months.join(', ')} in ${APP_DATABASE_NAME}. ` +
        'Only read queries were issued, with automatic collection and index creation disabled. ' +
        'No account identifiers, email addresses or connection details were output.'
    );
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    `Monthly reminder deletion audit failed (${safeErrorCategory(error)}). ${safeErrorHint(error)} The URI and raw error message were not logged.`
  );
  process.exitCode = 1;
});
