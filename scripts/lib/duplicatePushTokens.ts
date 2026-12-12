/**
 * PUSH-01: read-only query and summary for push tokens stored on more than one
 * AppUser. PUT /users/me/fcm-token replaces the token on the caller's account
 * but does not unlink the same token from other accounts, so several accounts
 * signed in on one device over time can all hold that device's token.
 *
 * Whether a shared token actually produces duplicate notifications depends on
 * two things, modelled separately here:
 *
 * 1. The driver, per token (PushNotificationDriver dispatch): it sends only to
 *    tokens starting with "ExponentPushToken[", and skips a token entirely
 *    when ANY account holding it has allowPushNotifications stored as false.
 *    That lookup ignores `deleted`, and a missing value does not match it.
 *
 * 2. The producer, per account. Each producer selects accounts differently:
 *    - Goal-cycle reports (runGoalCycleSummary) load the user as a Mongoose
 *      document, so schema defaults apply to missing fields: a missing
 *      allowPushNotifications reads as true, a missing isGoalOn as false and a
 *      missing deleted as false. A stored null is kept as null (no default),
 *      and other stored values go through Mongoose's Boolean casting.
 *      Only the user's latest goal (dateSet, then _id, newest first) with a
 *      DAILY or WEEKLY frequency is reported on.
 *    - Posture wake requests (runPostureWakeRequests) select with a raw query,
 *      so no defaults apply: postureMonitoringEnabled and
 *      allowPushNotifications must be stored as true, deleted must not be
 *      true, and the stored timezone must be a valid IANA zone.
 *
 * A shared token produces duplicates for a producer when the driver delivers
 * to it and two or more of its holders are eligible for that producer.
 *
 * Nothing here writes. The pipeline groups by token inside MongoDB and
 * projects the token away before returning, so the raw token never leaves the
 * database and cannot reach a log.
 */

import mongoose from 'mongoose';
import { GOAL_FREQUENCY } from '../../src/enums/goalFrequency';
import { isIanaTimeZone } from '../../src/utils/timezone';

/** Accounts with a non-empty stored token. */
export const ACCOUNTS_WITH_TOKEN_FILTER = { fcmToken: { $type: 'string', $nin: [''] } } as const;

/** Default collection of the Goal model ('Goal', pluralised by Mongoose). */
export const GOAL_COLLECTION = 'goals';

/** The prefix PushNotificationDriver requires before it sends to a token. */
const EXPO_TOKEN_PREFIX_REGEX = '^ExponentPushToken\\[';

/**
 * Requires MongoDB 5.0+ ($lookup with both localField/foreignField and a
 * pipeline). The goal lookup runs only for shared tokens and matches through
 * the { appUserId, dateSet, _id } index.
 */
export const DUPLICATE_PUSH_TOKEN_PIPELINE = [
  { $match: ACCOUNTS_WITH_TOKEN_FILTER },
  {
    $group: {
      _id: '$fcmToken',
      count: { $sum: 1 },
      // Stored values as they are: a missing field stays absent, so the
      // summary can tell "unset" from false or null.
      accounts: {
        $push: {
          userId: { $toString: '$_id' },
          deleted: '$deleted',
          allowPushNotifications: '$allowPushNotifications',
          isGoalOn: '$isGoalOn',
          postureMonitoringEnabled: '$postureMonitoringEnabled',
          timezone: '$timezone',
          lastLoginDateTime: '$lastLoginDateTime',
        },
      },
    },
  },
  { $match: { count: { $gt: 1 } } },
  // Each holder's latest goal, chosen the way getLatestGoal chooses it.
  {
    $lookup: {
      from: GOAL_COLLECTION,
      localField: 'accounts.userId',
      foreignField: 'appUserId',
      pipeline: [
        { $sort: { dateSet: -1, _id: -1 } },
        { $group: { _id: '$appUserId', frequency: { $first: '$frequency' } } },
      ],
      as: 'latestGoals',
    },
  },
  { $sort: { count: -1, _id: 1 } },
  // Drop the token itself; keep only whether the driver would send to it.
  {
    $project: {
      _id: 0,
      count: 1,
      expoToken: { $regexMatch: { input: '$_id', regex: EXPO_TOKEN_PREFIX_REGEX } },
      accounts: 1,
      latestGoals: 1,
    },
  },
];

export interface TokenHolder {
  userId?: unknown;
  deleted?: unknown;
  allowPushNotifications?: unknown;
  isGoalOn?: unknown;
  postureMonitoringEnabled?: unknown;
  timezone?: unknown;
  lastLoginDateTime?: unknown;
}

export interface DuplicateTokenGroup {
  count: number;
  expoToken?: unknown;
  accounts: TokenHolder[];
  /** One entry per holder that has any goal: { _id: userId, frequency }. */
  latestGoals?: Array<{ _id?: unknown; frequency?: unknown }>;
}

export type DriverOutcome = 'delivered' | 'suppressed-by-opt-out' | 'not-expo';

/** What PushNotificationDriver does with any push addressed to this token. */
export function driverOutcome(group: DuplicateTokenGroup): DriverOutcome {
  if (group.expoToken !== true) return 'not-expo';
  // Any holder, deleted or not; only a stored false matches the driver's query.
  if (group.accounts.some((account) => account.allowPushNotifications === false)) return 'suppressed-by-opt-out';
  return 'delivered';
}

const BooleanSchemaType = mongoose.Schema.Types.Boolean as unknown as {
  convertToTrue: Set<unknown>;
  convertToFalse: Set<unknown>;
};

/**
 * A stored Boolean field as a hydrated Mongoose document reads it: the schema
 * default when missing, null kept as null, and Mongoose's Boolean casting
 * otherwise ('true'/1/'yes' → true, 'false'/0/'no' → false). A value Mongoose
 * cannot cast reads as undefined.
 */
export function hydratedBoolean(value: unknown, schemaDefault: boolean): boolean | null | undefined {
  if (value === undefined) return schemaDefault;
  if (value === null) return null;
  if (BooleanSchemaType.convertToTrue.has(value)) return true;
  if (BooleanSchemaType.convertToFalse.has(value)) return false;
  return undefined;
}

/** The latest goal's frequency for a holder, or undefined when they have no goal. */
export function latestGoalFrequency(group: DuplicateTokenGroup, account: TokenHolder): unknown {
  const userId = String(account.userId ?? '');
  return group.latestGoals?.find((goal) => String(goal._id ?? '') === userId)?.frequency;
}

const GOAL_REPORT_FREQUENCIES: unknown[] = [GOAL_FREQUENCY.DAILY, GOAL_FREQUENCY.WEEKLY];

/**
 * Would runGoalCycleSummary send this holder a goal report when a cycle
 * concludes? Mirrors its checks on the hydrated user (AppUser schema defaults:
 * deleted false, isGoalOn false, allowPushNotifications true):
 * `!user.deleted`, `user.isGoalOn === true`, `user.allowPushNotifications`
 * truthy, and a latest goal that is DAILY or WEEKLY.
 */
export function receivesGoalReport(group: DuplicateTokenGroup, account: TokenHolder): boolean {
  return (
    !hydratedBoolean(account.deleted, false) &&
    hydratedBoolean(account.isGoalOn, false) === true &&
    Boolean(hydratedBoolean(account.allowPushNotifications, true)) &&
    GOAL_REPORT_FREQUENCIES.includes(latestGoalFrequency(group, account))
  );
}

/**
 * Would runPostureWakeRequests select this holder? Mirrors its raw query (no
 * defaults): monitoring and push stored as true, not deleted, and a valid
 * stored IANA time zone. The Expo-prefix check is the group's driverOutcome.
 */
export function receivesPostureWake(account: TokenHolder): boolean {
  return (
    account.postureMonitoringEnabled === true &&
    account.allowPushNotifications === true &&
    account.deleted !== true &&
    isIanaTimeZone(account.timezone)
  );
}

export interface DuplicateTokenSummary {
  /** Distinct tokens stored on two or more accounts. */
  sharedTokens: number;
  /** Accounts holding one of those tokens. */
  accountsOnSharedTokens: number;
  /** Assignments beyond the first per shared token. */
  extraAssignments: number;
  largestGroup: number;
  /** Shared tokens the driver sends to (Expo token, no holder opted out). */
  deliveredSharedTokens: number;
  /** Shared Expo tokens the driver skips because a holder stored allowPushNotifications false. */
  suppressedSharedTokens: number;
  /** Shared tokens the driver never sends to (not an Expo token). */
  nonExpoSharedTokens: number;
  /** Delivered shared tokens with two or more goal-report holders. */
  goalReportDuplicateTokens: number;
  /** Goal reports beyond the first that reach those devices per concluded cycle. */
  extraGoalReportCopies: number;
  /** Delivered shared tokens with two or more posture-wake holders. */
  postureWakeDuplicateTokens: number;
  /** Wake requests beyond the first that reach those devices per hour slot both holders are in daytime. */
  extraPostureWakeCopies: number;
  /** Shared tokens with two or more goal-report holders that the driver suppresses today. */
  goalReportDuplicatesSuppressedByOptOut: number;
  tokensHeldByDeletedAccounts: number;
}

export function summarizeDuplicateTokens(groups: DuplicateTokenGroup[]): DuplicateTokenSummary {
  const goalHolders = (g: DuplicateTokenGroup) => g.accounts.filter((a) => receivesGoalReport(g, a)).length;
  const wakeHolders = (g: DuplicateTokenGroup) => g.accounts.filter(receivesPostureWake).length;
  const delivered = groups.filter((g) => driverOutcome(g) === 'delivered');

  return {
    sharedTokens: groups.length,
    accountsOnSharedTokens: groups.reduce((sum, g) => sum + g.count, 0),
    extraAssignments: groups.reduce((sum, g) => sum + g.count - 1, 0),
    largestGroup: groups.reduce((max, g) => Math.max(max, g.count), 0),
    deliveredSharedTokens: delivered.length,
    suppressedSharedTokens: groups.filter((g) => driverOutcome(g) === 'suppressed-by-opt-out').length,
    nonExpoSharedTokens: groups.filter((g) => driverOutcome(g) === 'not-expo').length,
    goalReportDuplicateTokens: delivered.filter((g) => goalHolders(g) > 1).length,
    extraGoalReportCopies: delivered.reduce((sum, g) => sum + Math.max(0, goalHolders(g) - 1), 0),
    postureWakeDuplicateTokens: delivered.filter((g) => wakeHolders(g) > 1).length,
    extraPostureWakeCopies: delivered.reduce((sum, g) => sum + Math.max(0, wakeHolders(g) - 1), 0),
    goalReportDuplicatesSuppressedByOptOut: groups.filter(
      (g) => driverOutcome(g) === 'suppressed-by-opt-out' && goalHolders(g) > 1
    ).length,
    tokensHeldByDeletedAccounts: groups.filter((g) => g.accounts.some((a) => a.deleted === true)).length,
  };
}

/** Most recent login first; accounts without a valid date last. */
export function byMostRecentLogin(a: TokenHolder, b: TokenHolder): number {
  const time = (account: TokenHolder) =>
    account.lastLoginDateTime instanceof Date && !Number.isNaN(account.lastLoginDateTime.getTime())
      ? account.lastLoginDateTime.getTime()
      : -Infinity;
  const [timeA, timeB] = [time(a), time(b)];
  if (timeA === timeB) return 0;
  return timeB > timeA ? 1 : -1;
}
