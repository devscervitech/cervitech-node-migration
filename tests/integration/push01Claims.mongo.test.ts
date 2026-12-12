import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';

// PUSH-01 against a real MongoDB: overlapping goal-cycle summaries and
// overlapping wake ticks. Runs only when TEST_MONGODB_URI points at a local
// server (localhost / 127.0.0.1 / ::1); otherwise every test is skipped. Uses a
// throwaway database with a random name and drops it afterwards. Push sends are
// test doubles; nothing is sent to Expo.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx vitest run tests/integration

const push = vi.hoisted(() => ({ visible: vi.fn(), dataOnly: vi.fn() }));
vi.mock('../../src/services/pushNotificationDriver', () => ({
  PushNotificationDriver: {
    sendPushNotification: (...args: unknown[]) => push.visible(...args),
    sendDataOnlyBatch: (...args: unknown[]) => push.dataOnly(...args),
  },
}));

import AppUser from '../../src/models/AppUser';
import { Goal } from '../../src/models/Goal';
import {
  GOAL_CYCLE_CLAIM_INDEX_NAME,
  GoalCycleCompletionReport,
} from '../../src/models/GoalCycleCompletionReport';
import { runGoalCycleSummary } from '../../src/services/goalCycleSummary.service';
import { runPostureWakeRequests } from '../../src/jobs/postureWake.job';
import {
  DUPLICATE_PUSH_TOKEN_PIPELINE,
  summarizeDuplicateTokens,
} from '../../scripts/lib/duplicatePushTokens';

function localTestUri(): string | null {
  const uri = process.env.TEST_MONGODB_URI?.trim();
  if (!uri || !uri.startsWith('mongodb://')) return null;
  const hosts = uri.slice('mongodb://'.length).split('/')[0].split('@').pop() ?? '';
  const local = hosts
    .split(',')
    .every((host) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host));
  return local ? uri : null;
}

const uri = localTestUri();
const dbName = `cervitech_push01_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const CYCLE_END = new Date('2026-12-08T23:59:59.999Z');
const NOW = new Date('2026-12-09T09:00:00Z'); // 10:00 in Lagos

describe.skipIf(uri === null)('PUSH-01 claims on a real MongoDB', () => {
  let userId: string;

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName, autoIndex: false, serverSelectionTimeoutMS: 3000 });
    await GoalCycleCompletionReport.createIndexes();
    await AppUser.createIndexes();
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1 && mongoose.connection.db?.databaseName === dbName) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Promise.all([
      AppUser.deleteMany({}),
      Goal.deleteMany({}),
      GoalCycleCompletionReport.deleteMany({}),
    ]);
    push.visible.mockReset().mockResolvedValue(true);
    push.dataOnly.mockReset().mockImplementation(async (batch: unknown[]) => ({
      delivered: batch.map(() => true),
      ticketIds: batch.map(() => null),
    }));
    const user = await AppUser.create({
      firstName: 'Push',
      lastName: 'Test',
      email: 'push01@example.test',
      password: 'x',
      username: 'push01',
      isGoalOn: true,
      fcmToken: 'ExponentPushToken[push01]',
      allowPushNotifications: true,
      postureMonitoringEnabled: true,
      timezone: 'Africa/Lagos',
    });
    userId = String(user._id);
  });

  it('builds the claim index as unique and partial on job-written reports', async () => {
    const index = (await GoalCycleCompletionReport.collection.indexes()).find(
      (i) => i.name === GOAL_CYCLE_CLAIM_INDEX_NAME
    );
    expect(index).toMatchObject({
      key: { goalId: 1, dateOfConcludedCycle: 1 },
      unique: true,
      partialFilterExpression: { source: 'goal-cycle-summary' },
    });
  });

  it('still accepts duplicate legacy reports, which the partial index ignores', async () => {
    const goalId = new mongoose.Types.ObjectId();
    const legacy = {
      goalId,
      dateOfConcludedCycle: CYCLE_END,
      actualAverageNeckAngle: 0,
      complianceInPercentage: 0,
    };
    await GoalCycleCompletionReport.collection.insertMany([{ ...legacy }, { ...legacy }]);
    expect(await GoalCycleCompletionReport.countDocuments({ goalId })).toBe(2);
  });

  it('two overlapping goal-cycle summaries write one report and send at most one push', async () => {
    const goal = await Goal.create({
      appUserId: userId,
      dateSet: new Date('2026-12-01T10:00:00Z'),
      targetedAverageNeckAngle: 60,
      frequency: 'DAILY',
      nextCycleEndsAt: CYCLE_END,
    });

    const concluded = await Promise.all([runGoalCycleSummary(NOW), runGoalCycleSummary(NOW)]);

    expect(concluded.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await GoalCycleCompletionReport.countDocuments({ goalId: goal._id })).toBe(1);
    expect(push.visible).toHaveBeenCalledTimes(1);
    const stored = await Goal.findById(goal._id).lean<{ nextCycleEndsAt: Date }>();
    expect(stored!.nextCycleEndsAt).toEqual(new Date('2026-12-09T23:59:59.999Z'));
  });

  it('a source-less legacy report for the due cycle: marker advances, no new report, no push', async () => {
    const goal = await Goal.create({
      appUserId: userId,
      dateSet: new Date('2026-12-01T10:00:00Z'),
      targetedAverageNeckAngle: 60,
      frequency: 'DAILY',
      nextCycleEndsAt: CYCLE_END,
    });
    await GoalCycleCompletionReport.collection.insertOne({
      goalId: goal._id,
      dateOfConcludedCycle: CYCLE_END,
      actualAverageNeckAngle: 0,
      complianceInPercentage: 0,
    });

    await expect(runGoalCycleSummary(NOW)).resolves.toBe(0);

    expect(await GoalCycleCompletionReport.countDocuments({ goalId: goal._id })).toBe(1);
    expect(push.visible).not.toHaveBeenCalled();
    const stored = await Goal.findById(goal._id).lean<{ nextCycleEndsAt: Date }>();
    expect(stored!.nextCycleEndsAt).toEqual(new Date('2026-12-09T23:59:59.999Z'));
  });

  it('a time zone changed between candidate selection and the claim cancels the wake', async () => {
    const realUpdateOne = AppUser.updateOne.bind(AppUser);
    const spy = vi.spyOn(AppUser, 'updateOne').mockImplementationOnce(((
      filter: any,
      update: any
    ) => {
      // Lands after the job's find and before its claim: 04:00 in New York.
      return AppUser.collection
        .updateOne(
          { _id: new mongoose.Types.ObjectId(userId) },
          { $set: { timezone: 'America/New_York' } }
        )
        .then(() => realUpdateOne(filter, update));
    }) as any);
    try {
      const result = await runPostureWakeRequests(NOW);
      expect(result).toEqual({ inWindow: 1, claimed: 0, accepted: 0 });
    } finally {
      spy.mockRestore();
    }
    expect(push.dataOnly).not.toHaveBeenCalled();
    const stored = await AppUser.findById(userId).lean<{ lastPostureWakeSlotAt?: Date }>();
    expect(stored!.lastPostureWakeSlotAt).toBeUndefined();
  });

  it('the duplicate-token report returns stored values and latest goals, never the token, and counts per producer', async () => {
    // Raw inserts so missing fields stay missing (Mongoose create would apply defaults).
    const [legacy, current, deletedHolder, optedOutA, optedOutB] = Array.from(
      { length: 5 },
      () => new mongoose.Types.ObjectId()
    );
    const shared = 'ExponentPushToken[shared-device]';
    const optedOutToken = 'ExponentPushToken[opted-out-device]';
    await AppUser.collection.insertMany([
      {
        _id: legacy,
        username: `legacy-${legacy}`,
        email: `${legacy}@example.test`,
        fcmToken: shared,
        isGoalOn: true,
      }, // allowPushNotifications and deleted unset
      {
        _id: current,
        username: `current-${current}`,
        email: `${current}@example.test`,
        fcmToken: shared,
        isGoalOn: true,
        allowPushNotifications: true,
        deleted: false,
      },
      {
        _id: deletedHolder,
        username: `deleted-${deletedHolder}`,
        email: `${deletedHolder}@example.test`,
        fcmToken: shared,
        isGoalOn: true,
        allowPushNotifications: true,
        deleted: true,
      },
      {
        _id: optedOutA,
        username: `opted-out-a-${optedOutA}`,
        email: `${optedOutA}@example.test`,
        fcmToken: optedOutToken,
        isGoalOn: true,
        allowPushNotifications: true,
      },
      {
        _id: optedOutB,
        username: `opted-out-b-${optedOutB}`,
        email: `${optedOutB}@example.test`,
        fcmToken: optedOutToken,
        isGoalOn: true,
        allowPushNotifications: false,
      },
    ]);
    const goal = (appUserId: mongoose.Types.ObjectId, frequency: string, dateSet: string) => ({
      appUserId: String(appUserId),
      frequency,
      dateSet: new Date(dateSet),
      targetedAverageNeckAngle: 60,
    });
    await Goal.collection.insertMany([
      goal(legacy, 'WEEKLY', '2026-11-01T00:00:00Z'),
      goal(legacy, 'DAILY', '2026-12-01T00:00:00Z'), // newest: the one the job reports on
      goal(current, 'DAILY', '2026-12-01T00:00:00Z'),
      goal(deletedHolder, 'DAILY', '2026-12-01T00:00:00Z'),
      goal(optedOutA, 'DAILY', '2026-12-01T00:00:00Z'),
      goal(optedOutB, 'DAILY', '2026-12-01T00:00:00Z'),
    ]);

    const groups = await AppUser.aggregate(DUPLICATE_PUSH_TOKEN_PIPELINE as any[]);

    expect(JSON.stringify(groups)).not.toContain('shared-device');
    expect(JSON.stringify(groups)).not.toContain('opted-out-device');
    const sharedGroup = groups.find((g) => g.count === 3)!;
    const legacyHolder = sharedGroup.accounts.find((a: any) => a.userId === String(legacy));
    expect('allowPushNotifications' in legacyHolder).toBe(false);
    expect(sharedGroup.latestGoals.find((g: any) => g._id === String(legacy)).frequency).toBe(
      'DAILY'
    );
    expect(summarizeDuplicateTokens(groups)).toMatchObject({
      sharedTokens: 2,
      deliveredSharedTokens: 1,
      suppressedSharedTokens: 1,
      goalReportDuplicateTokens: 1, // legacy + current; the deleted holder is excluded
      extraGoalReportCopies: 1,
      postureWakeDuplicateTokens: 0,
      tokensHeldByDeletedAccounts: 1,
    });
  });

  it('overlapping wake ticks send one wake request per user per slot', async () => {
    const results = await Promise.all([
      runPostureWakeRequests(NOW),
      runPostureWakeRequests(NOW),
      runPostureWakeRequests(NOW),
    ]);

    expect(results.reduce((sum, r) => sum + r.claimed, 0)).toBe(1);
    const sent = push.dataOnly.mock.calls.flatMap(([batch]) => batch as unknown[]);
    expect(sent).toEqual([
      { to: 'ExponentPushToken[push01]', data: { type: 'posture-sample-request' } },
    ]);
  });
});
