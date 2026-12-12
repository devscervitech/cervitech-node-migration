/**
 * PUSH-01 read-only report: push tokens stored on more than one AppUser.
 *
 * PUT /users/me/fcm-token replaces the caller's token but does not unlink that
 * token from other accounts, so accounts used on one device over time can all
 * hold its token. This report counts such assignments and, per shared token,
 * models what actually reaches the device: whether the driver sends to the
 * token at all (it skips a token when any holder opted out), and how many
 * holders each producer selects, with goal reports and posture wake requests
 * counted separately because their eligibility rules differ. The rules are
 * in scripts/lib/duplicatePushTokens.ts.
 *
 * It never prints a token: grouping happens inside MongoDB and the token is
 * projected away before results are returned. It prints internal user IDs,
 * which a review needs, and per-account flags, but no names, email addresses
 * or connection details. It issues only read queries (one count and one
 * aggregation, which looks up each shared-token holder's latest goal; needs
 * MongoDB 5.0+) and connects with automatic collection and index creation
 * disabled. It changes no token: any reassignment policy is a separate,
 * separately approved change.
 *
 * Run with the intended environment loaded:
 *   npx dotenv -e .env.dev -- npx tsx scripts/audit-duplicate-push-tokens.ts
 * Detail is printed for the first 50 shared tokens; pass --limit=N to change that.
 */

import mongoose from 'mongoose';
import AppUser from '../src/models/AppUser';
import { APP_DATABASE_NAME, connectDatabase, readMongoUri } from '../src/config/database';
import {
  ACCOUNTS_WITH_TOKEN_FILTER,
  DUPLICATE_PUSH_TOKEN_PIPELINE,
  DriverOutcome,
  DuplicateTokenGroup,
  TokenHolder,
  byMostRecentLogin,
  driverOutcome,
  latestGoalFrequency,
  receivesGoalReport,
  receivesPostureWake,
  summarizeDuplicateTokens,
} from './lib/duplicatePushTokens';
import { GOAL_FREQUENCY } from '../src/enums/goalFrequency';

const DRIVER_OUTCOME_TEXT: Record<DriverOutcome, string> = {
  delivered: 'driver sends to it',
  'suppressed-by-opt-out': 'driver skips it (a holder stored allowPushNotifications false)',
  'not-expo': 'driver never sends to it (not an Expo token)',
};

const DEFAULT_DETAIL_LIMIT = 50;
const LIMIT_ARG_PREFIX = '--limit=';
const OBJECT_ID = /^[0-9a-f]{24}$/i;

function detailLimit(argv: string[]): number | null {
  const values = argv.filter((arg) => arg.startsWith(LIMIT_ARG_PREFIX));
  if (values.length === 0) return DEFAULT_DETAIL_LIMIT;
  const raw = values[values.length - 1].slice(LIMIT_ARG_PREFIX.length);
  return /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : null;
}

function displayId(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return OBJECT_ID.test(text) ? text : '<withheld id>';
}

/** A stored flag as stored: unset and null are shown apart because producers treat them differently. */
function flag(value: unknown): string {
  if (value === true) return 'yes';
  if (value === false) return 'no';
  if (value === undefined) return 'unset';
  if (value === null) return 'null';
  return `<other ${typeof value}>`;
}

function loginDate(value: unknown): string {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : 'n/a';
}

function goalFrequency(value: unknown): string {
  if (value === undefined) return 'none';
  return (Object.values(GOAL_FREQUENCY) as unknown[]).includes(value) ? String(value) : '<other>';
}

function describeAccount(group: DuplicateTokenGroup, account: TokenHolder): string {
  return (
    `userId=${displayId(account.userId)} deleted=${flag(account.deleted)} ` +
    `allowPush=${flag(account.allowPushNotifications)} goalOn=${flag(account.isGoalOn)} ` +
    `latestGoal=${goalFrequency(latestGoalFrequency(group, account))} ` +
    `monitoring=${flag(account.postureMonitoringEnabled)} lastLogin=${loginDate(account.lastLoginDateTime)} ` +
    `goalReport=${receivesGoalReport(group, account) ? 'yes' : 'no'} ` +
    `postureWake=${receivesPostureWake(account) ? 'yes' : 'no'}`
  );
}

function safeErrorCategory(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'UnknownError';
  const { name, code } = error as { name?: unknown; code?: unknown };
  const parts: string[] = [];
  if (typeof name === 'string') parts.push(name);
  if (typeof code === 'string' || typeof code === 'number') parts.push(`code=${code}`);
  return parts.length > 0 ? parts.join(', ') : 'UnknownError';
}

async function main() {
  const limit = detailLimit(process.argv.slice(2));
  if (limit === null) {
    console.error('--limit must be a positive integer, e.g. --limit=200. No connection was attempted.');
    process.exitCode = 1;
    return;
  }

  const { uri: mongoUri, error: uriError } = readMongoUri();
  if (uriError !== null) {
    console.error(`${uriError} No connection was attempted.`);
    process.exitCode = 1;
    return;
  }

  try {
    console.log(`Target database: ${APP_DATABASE_NAME}`);
    await connectDatabase(mongoUri, { autoCreateCollectionsAndIndexes: false });
    console.log(`Duplicate push-token report (read-only) of database ${APP_DATABASE_NAME}`);
    console.log('Rule: the same stored fcmToken string on two or more AppUser documents. Tokens are never printed.');

    const accountsWithToken = await AppUser.countDocuments(ACCOUNTS_WITH_TOKEN_FILTER);
    const groups = await AppUser.aggregate<DuplicateTokenGroup>(DUPLICATE_PUSH_TOKEN_PIPELINE as any[]);
    const summary = summarizeDuplicateTokens(groups);

    console.log(
      `Accounts with a token: ${accountsWithToken}; shared tokens: ${summary.sharedTokens}; ` +
        `accounts on shared tokens: ${summary.accountsOnSharedTokens}; extra assignments: ${summary.extraAssignments}; ` +
        `largest group: ${summary.largestGroup}`
    );
    console.log(
      `Driver outcome for shared tokens: delivered ${summary.deliveredSharedTokens}; ` +
        `suppressed by an opted-out holder ${summary.suppressedSharedTokens}; ` +
        `not Expo tokens ${summary.nonExpoSharedTokens}; ` +
        `held by a deleted account: ${summary.tokensHeldByDeletedAccounts}`
    );
    console.log(
      `Goal-report duplicates: ${summary.goalReportDuplicateTokens} delivered shared tokens with 2+ goal-report holders ` +
        `(extra reports per concluded cycle: ${summary.extraGoalReportCopies}); ` +
        `${summary.goalReportDuplicatesSuppressedByOptOut} more would duplicate but are suppressed by an opt-out`
    );
    console.log(
      `Posture-wake duplicates: ${summary.postureWakeDuplicateTokens} delivered shared tokens with 2+ wake-eligible holders ` +
        `(extra wake requests per shared daytime hour: ${summary.extraPostureWakeCopies})`
    );
    console.log(
      'Rules: the driver skips a token if any holder stored allowPushNotifications false, and sends only to Expo tokens. ' +
        'Goal reports read the account with schema defaults (unset allowPushNotifications = allowed) and need goal on ' +
        'and a DAILY or WEEKLY latest goal. Wake requests need monitoring and allowPushNotifications stored as true, ' +
        'no deletion and a valid IANA time zone.'
    );
    if (groups.length === 0) {
      console.log('Report complete: no shared tokens found. Only read queries were issued; nothing was changed.');
      return;
    }

    const shown = groups.slice(0, limit);
    shown.forEach((group, index) => {
      const accounts = Array.isArray(group.accounts) ? [...group.accounts].sort(byMostRecentLogin) : [];
      console.log(
        `Shared token ${index + 1}: ${group.count} accounts, ${DRIVER_OUTCOME_TEXT[driverOutcome(group)]}; ` +
          `goal-report holders ${accounts.filter((a) => receivesGoalReport(group, a)).length}, ` +
          `posture-wake holders ${accounts.filter(receivesPostureWake).length} (most recent login first)`
      );
      accounts.forEach((account) => console.log(`  ${describeAccount(group, account)}`));
    });

    if (groups.length > shown.length) {
      console.log(`Detail shown for ${shown.length} of ${groups.length} shared tokens; pass --limit=N to see more.`);
    }
    console.log(
      'No token was changed. Which account should keep a shared token is a policy decision for separate approval.'
    );
    console.log('Report complete: only read queries were issued; nothing was changed.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    `Duplicate push-token report failed (${safeErrorCategory(error)}). The URI and raw error message were not logged.`
  );
  process.exitCode = 1;
});
