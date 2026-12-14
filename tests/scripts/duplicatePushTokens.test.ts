import { describe, expect, it } from 'vitest';
import AppUser from '../../src/models/AppUser';
import { Goal } from '../../src/models/Goal';
import {
  DUPLICATE_PUSH_TOKEN_PIPELINE,
  DuplicateTokenGroup,
  GOAL_COLLECTION,
  TokenHolder,
  byMostRecentLogin,
  driverOutcome,
  hydratedBoolean,
  receivesGoalReport,
  receivesPostureWake,
  summarizeDuplicateTokens,
} from '../../scripts/lib/duplicatePushTokens';

// PUSH-01: the testable query and counting rules behind
// scripts/audit-duplicate-push-tokens.ts. Read-only; never returns a token.

let nextId = 0;

/** A holder as the pipeline returns it: stored values only, missing fields absent. */
function holder(fields: TokenHolder = {}, latestGoal: string | null = 'DAILY') {
  const userId = `64b7f0c2a1b2c3d4e5f6${String(nextId++).padStart(4, '0')}`;
  return { account: { userId, ...fields }, latestGoal: latestGoal === null ? null : { _id: userId, frequency: latestGoal } };
}

function group(holders: ReturnType<typeof holder>[], { expoToken = true } = {}): DuplicateTokenGroup {
  return {
    count: holders.length,
    expoToken,
    accounts: holders.map((h) => h.account),
    latestGoals: holders.flatMap((h) => (h.latestGoal ? [h.latestGoal] : [])),
  };
}

/** Holder eligible for goal reports with explicit values everywhere. */
const goalUser = (fields: TokenHolder = {}, latestGoal: string | null = 'DAILY') =>
  holder({ deleted: false, allowPushNotifications: true, isGoalOn: true, ...fields }, latestGoal);

/** Holder eligible for posture wakes (and goal reports). */
const wakeUser = (fields: TokenHolder = {}) =>
  goalUser({ postureMonitoringEnabled: true, timezone: 'Africa/Lagos', ...fields });

describe('DUPLICATE_PUSH_TOKEN_PIPELINE', () => {
  it('groups inside MongoDB with read-only stages and drops the token before returning', () => {
    const stages = DUPLICATE_PUSH_TOKEN_PIPELINE.map((stage) => Object.keys(stage)[0]);
    expect(stages).toEqual(['$match', '$group', '$match', '$lookup', '$sort', '$project']);
    expect((DUPLICATE_PUSH_TOKEN_PIPELINE[1] as any).$group._id).toBe('$fcmToken');
    const project = (DUPLICATE_PUSH_TOKEN_PIPELINE[5] as any).$project;
    expect(project._id).toBe(0);
    expect(Object.keys(project).sort()).toEqual(['_id', 'accounts', 'count', 'expoToken', 'latestGoals']);
    expect(JSON.stringify((DUPLICATE_PUSH_TOKEN_PIPELINE[1] as any).$group.accounts)).not.toContain('fcmToken');
  });

  it('looks up each holder’s latest goal from the Goal model’s collection, newest first like getLatestGoal', () => {
    const lookup = (DUPLICATE_PUSH_TOKEN_PIPELINE[3] as any).$lookup;
    expect(lookup.from).toBe(Goal.collection.collectionName);
    expect(GOAL_COLLECTION).toBe('goals');
    expect(lookup).toMatchObject({ localField: 'accounts.userId', foreignField: 'appUserId', as: 'latestGoals' });
    expect(lookup.pipeline).toEqual([
      { $sort: { dateSet: -1, _id: -1 } },
      { $group: { _id: '$appUserId', frequency: { $first: '$frequency' } } },
    ]);
  });
});

describe('hydratedBoolean matches how the goal-cycle job reads the user', () => {
  const stored: Array<[string, unknown]> = [
    ['missing', undefined],
    ['true', true],
    ['false', false],
    ['null', null],
    ['"false"', 'false'],
    ['"true"', 'true'],
    ['0', 0],
    ['1', 1],
    ['"no"', 'no'],
  ];

  it.each(stored)('allowPushNotifications, isGoalOn and deleted stored as %s', (_label, value) => {
    for (const [field, schemaDefault] of [
      ['allowPushNotifications', true],
      ['isGoalOn', false],
      ['deleted', false],
    ] as const) {
      const raw: Record<string, unknown> = { _id: '64b7f0c2a1b2c3d4e5f60001', fcmToken: 'x' };
      if (value !== undefined) raw[field] = value;
      const hydrated = (AppUser.hydrate(raw) as any)[field];
      expect(hydratedBoolean(value, schemaDefault), `${field}`).toBe(hydrated);
    }
  });
});

describe('driver outcome per shared token', () => {
  it('delivers when every holder allows push', () => {
    expect(driverOutcome(group([goalUser(), goalUser()]))).toBe('delivered');
  });

  it('suppresses the whole token when one holder stored allowPushNotifications false', () => {
    expect(driverOutcome(group([goalUser(), goalUser(), goalUser({ allowPushNotifications: false })]))).toBe(
      'suppressed-by-opt-out'
    );
  });

  it('suppresses even when the opted-out holder is deleted (the driver lookup ignores deletion)', () => {
    expect(driverOutcome(group([goalUser(), goalUser({ deleted: true, allowPushNotifications: false })]))).toBe(
      'suppressed-by-opt-out'
    );
  });

  it('does not treat a missing or null preference as an opt-out', () => {
    expect(
      driverOutcome(group([goalUser({ allowPushNotifications: undefined }), goalUser({ allowPushNotifications: null })]))
    ).toBe('delivered');
  });

  it('never sends to a non-Expo token', () => {
    expect(driverOutcome(group([goalUser(), goalUser()], { expoToken: false }))).toBe('not-expo');
  });
});

describe('goal-report eligibility per holder', () => {
  const eligible = (h: ReturnType<typeof holder>) => receivesGoalReport(group([h]), h.account);

  it('counts a fully set holder with goal on and a DAILY or WEEKLY latest goal', () => {
    expect(eligible(goalUser())).toBe(true);
    expect(eligible(goalUser({}, 'WEEKLY'))).toBe(true);
  });

  it('counts a legacy holder whose allowPushNotifications and deleted are unset (schema defaults apply)', () => {
    expect(eligible(holder({ isGoalOn: true }))).toBe(true);
  });

  it('does not count a holder whose allowPushNotifications is null or false', () => {
    expect(eligible(goalUser({ allowPushNotifications: null }))).toBe(false);
    expect(eligible(goalUser({ allowPushNotifications: false }))).toBe(false);
  });

  it('does not count isGoalOn unset (defaults to false), deleted holders, or no supported latest goal', () => {
    expect(eligible(holder({ allowPushNotifications: true }))).toBe(false);
    expect(eligible(goalUser({ deleted: true }))).toBe(false);
    expect(eligible(goalUser({}, null))).toBe(false);
    expect(eligible(goalUser({}, 'MONTHLY'))).toBe(false);
  });

  it('applies Mongoose casting to stored strings', () => {
    expect(eligible(goalUser({ isGoalOn: 'true', allowPushNotifications: 'false' }))).toBe(false);
    expect(eligible(goalUser({ isGoalOn: 'true', deleted: 'false' }))).toBe(true);
  });
});

describe('posture-wake eligibility per holder', () => {
  it('needs monitoring and allowPushNotifications stored as true, no deletion and a valid IANA zone', () => {
    expect(receivesPostureWake(wakeUser().account)).toBe(true);
    expect(receivesPostureWake(wakeUser({ allowPushNotifications: undefined }).account)).toBe(false); // no default in a query
    expect(receivesPostureWake(wakeUser({ postureMonitoringEnabled: undefined }).account)).toBe(false);
    expect(receivesPostureWake(wakeUser({ deleted: true }).account)).toBe(false);
    expect(receivesPostureWake(wakeUser({ deleted: undefined }).account)).toBe(true); // $ne: true matches missing
    expect(receivesPostureWake(wakeUser({ timezone: undefined }).account)).toBe(false);
    expect(receivesPostureWake(wakeUser({ timezone: 'Mars/Olympus_Mons' }).account)).toBe(false);
  });

  it('does not depend on goals', () => {
    expect(receivesPostureWake(wakeUser({ isGoalOn: false }).account)).toBe(true);
  });
});

describe('summarizeDuplicateTokens', () => {
  const ZERO = {
    sharedTokens: 0,
    accountsOnSharedTokens: 0,
    extraAssignments: 0,
    largestGroup: 0,
    deliveredSharedTokens: 0,
    suppressedSharedTokens: 0,
    nonExpoSharedTokens: 0,
    goalReportDuplicateTokens: 0,
    extraGoalReportCopies: 0,
    postureWakeDuplicateTokens: 0,
    extraPostureWakeCopies: 0,
    goalReportDuplicatesSuppressedByOptOut: 0,
    tokensHeldByDeletedAccounts: 0,
  };

  it('is all zeros when nothing is shared', () => {
    expect(summarizeDuplicateTokens([])).toEqual(ZERO);
  });

  it('all holders allowed: counts goal-report duplicates for every goal-enabled holder beyond the first', () => {
    const summary = summarizeDuplicateTokens([group([goalUser(), goalUser({}, 'WEEKLY'), goalUser()])]);

    expect(summary).toMatchObject({
      sharedTokens: 1,
      deliveredSharedTokens: 1,
      goalReportDuplicateTokens: 1,
      extraGoalReportCopies: 2,
      postureWakeDuplicateTokens: 0,
    });
  });

  it('one opted-out holder: the token is suppressed, so no duplicate is delivered', () => {
    const summary = summarizeDuplicateTokens([
      group([goalUser(), goalUser(), goalUser({ isGoalOn: false, allowPushNotifications: false })]),
    ]);

    expect(summary).toMatchObject({
      deliveredSharedTokens: 0,
      suppressedSharedTokens: 1,
      goalReportDuplicateTokens: 0,
      extraGoalReportCopies: 0,
      goalReportDuplicatesSuppressedByOptOut: 1,
    });
  });

  it('missing preference values: unset allowPushNotifications counts for goal reports but not for wakes', () => {
    const legacy = () =>
      holder({ isGoalOn: true, postureMonitoringEnabled: true, timezone: 'Africa/Lagos' }); // allowPush and deleted unset
    const summary = summarizeDuplicateTokens([group([legacy(), legacy()])]);

    expect(summary).toMatchObject({
      deliveredSharedTokens: 1,
      goalReportDuplicateTokens: 1,
      extraGoalReportCopies: 1,
      postureWakeDuplicateTokens: 0,
      extraPostureWakeCopies: 0,
    });
  });

  it('deleted holders: never counted as recipients, but recorded', () => {
    const summary = summarizeDuplicateTokens([group([goalUser(), goalUser({ deleted: true }), wakeUser({ deleted: true })])]);

    expect(summary).toMatchObject({
      goalReportDuplicateTokens: 0,
      postureWakeDuplicateTokens: 0,
      tokensHeldByDeletedAccounts: 1,
    });
  });

  it('separates goal-report and posture-wake duplicates when their holders differ', () => {
    const summary = summarizeDuplicateTokens([
      // Two wake holders, only one of them with a goal.
      group([wakeUser(), wakeUser({ isGoalOn: false })]),
      // Two goal holders, neither monitoring.
      group([goalUser(), goalUser()]),
      // Three wake holders who all have goals.
      group([wakeUser(), wakeUser(), wakeUser()]),
    ]);

    expect(summary).toMatchObject({
      deliveredSharedTokens: 3,
      goalReportDuplicateTokens: 2,
      extraGoalReportCopies: 1 + 2,
      postureWakeDuplicateTokens: 2,
      extraPostureWakeCopies: 1 + 2,
    });
  });

  it('totals assignments across delivered, suppressed and non-Expo tokens', () => {
    const summary = summarizeDuplicateTokens([
      group([goalUser(), goalUser()]),
      group([goalUser(), goalUser({ allowPushNotifications: false })]),
      group([goalUser(), goalUser(), goalUser(), goalUser()], { expoToken: false }),
    ]);

    expect(summary).toEqual({
      ...ZERO,
      sharedTokens: 3,
      accountsOnSharedTokens: 8,
      extraAssignments: 5,
      largestGroup: 4,
      deliveredSharedTokens: 1,
      suppressedSharedTokens: 1,
      nonExpoSharedTokens: 1,
      goalReportDuplicateTokens: 1,
      extraGoalReportCopies: 1,
    });
  });
});

describe('byMostRecentLogin', () => {
  it('orders holders by most recent login, undated last', () => {
    const holders = [
      { userId: 'none' },
      { userId: 'old', lastLoginDateTime: new Date('2026-01-01T00:00:00Z') },
      { userId: 'new', lastLoginDateTime: new Date('2026-12-01T00:00:00Z') },
      { userId: 'bad', lastLoginDateTime: new Date('invalid') },
    ];
    expect([...holders].sort(byMostRecentLogin).map((h) => h.userId)).toEqual(['new', 'old', 'none', 'bad']);
  });
});
